#!/bin/bash
set -u
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
unset LD_PRELOAD

LOG=/var/log/gaeru-health.log
EVENTLOG=/var/log/gaeru-health-events.log
STATEFILE=/var/run/gaeru-health-state
ALERT_OUTBOX_DIR="${GAERU_ALERT_OUTBOX_DIR:-/var/lib/gaeru-health}"
ALERT_TS_FILE="$ALERT_OUTBOX_DIR/last-send-ts"
INTERVAL="${GAERU_HEALTH_INTERVAL:-60}"
ALERT_WEBHOOK_URL="${GAERU_ALERT_WEBHOOK_URL:-}"
ALERT_COOLDOWN_SEC="${GAERU_ALERT_COOLDOWN_SEC:-300}"
ALERT_RETRY_SEC="${GAERU_ALERT_RETRY_SEC:-60}"
case "$ALERT_COOLDOWN_SEC" in ''|*[!0-9]*) ALERT_COOLDOWN_SEC=300 ;; esac
case "$ALERT_RETRY_SEC" in ''|*[!0-9]*) ALERT_RETRY_SEC=60 ;; esac
[ "$ALERT_COOLDOWN_SEC" -le 86400 ] 2>/dev/null || ALERT_COOLDOWN_SEC=300
if ! [ "$ALERT_RETRY_SEC" -ge 1 ] 2>/dev/null || ! [ "$ALERT_RETRY_SEC" -le 300 ] 2>/dev/null; then ALERT_RETRY_SEC=60; fi

send_alert_webhook() {
    local status="$1" message="$2" now last_ts payload http_code
    [ -n "$ALERT_WEBHOOK_URL" ] || return 0
    now="$(date +%s)"
    last_ts="$(cat "$ALERT_TS_FILE" 2>/dev/null || echo 0)"
    case "$last_ts" in ''|*[!0-9]*) last_ts=0 ;; esac
    if [ "$status" = "ALERT" ] && [ $((now - last_ts)) -lt "$ALERT_COOLDOWN_SEC" ]; then
        return 2 # Deferred, never acknowledge an unsent notification.
    fi
    payload="$(printf '{"service":"gaeru-mi6","status":"%s","message":"%s","ts":"%s"}' \
        "$status" "$(printf '%s' "$message" | tr '\r\n\t' '   ' | sed 's/\\/\\\\/g; s/"/\\"/g')" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')")"
    if http_code=$(curl -fsS -m 5 -X POST -H 'Content-Type: application/json' -d "$payload" -o /dev/null -w '%{http_code}' "$ALERT_WEBHOOK_URL" 2>/dev/null); then
        case "$http_code" in 2[0-9][0-9]) ;; *) return 1 ;; esac
        printf '%s\n' "$now" > "$ALERT_TS_FILE.tmp.$$" && mv -f -- "$ALERT_TS_FILE.tmp.$$" "$ALERT_TS_FILE" || return 1
        return 0
    fi
    return 1
}

# The observed health state and webhook delivery are independent. Persist each
# transition before recording it as queued; a restart may resend but cannot
# silently acknowledge an event that never reached the webhook.
queue_alert_webhook() {
    local status="$1" message="$2" dir="$ALERT_OUTBOX_DIR"
    [ -n "$ALERT_WEBHOOK_URL" ] || return 0
    command -v flock >/dev/null 2>&1 || return 1
    mkdir -p -- "$dir" && chmod 700 -- "$dir" || return 1
    (
        flock -w 1 8 || exit 1
        local latest now next_ts pending_status pending_message result failures delay sent=0
        latest="$(cat "$dir/last-state" 2>/dev/null || true)"
        if [ "$status" != "$latest" ]; then
            {
                if [ -f "$dir/pending" ]; then cat -- "$dir/pending" || exit 1; fi
                printf '%s\t%s\n' "$status" "$(printf '%s' "$message" | tr '\r\n\t' '   ')"
            } > "$dir/pending.tmp.$$" && mv -f -- "$dir/pending.tmp.$$" "$dir/pending" || exit 1
            printf '%s\n' "$status" > "$dir/last-state.tmp.$$" && mv -f -- "$dir/last-state.tmp.$$" "$dir/last-state" || exit 1
        fi
        now="$(date +%s)"
        next_ts="$(cat "$dir/retry-at" 2>/dev/null || echo 0)"
        case "$next_ts" in ''|*[!0-9]*) next_ts=0 ;; esac
        [ "$now" -ge "$next_ts" ] || exit 0
        # Bound work per observation even if a recovered endpoint has a backlog.
        while [ "$sent" -lt 3 ] && [ -s "$dir/pending" ]; do
            IFS=$'\t' read -r pending_status pending_message < "$dir/pending" || exit 1
            case "$pending_status" in OK|ALERT) ;; *) exit 1 ;; esac
            if send_alert_webhook "$pending_status" "$pending_message"; then
                sed '1d' "$dir/pending" > "$dir/pending.tmp.$$" && mv -f -- "$dir/pending.tmp.$$" "$dir/pending" || exit 1
                printf '0\n' > "$dir/failures"
                printf '0\n' > "$dir/retry-at"
                sent=$((sent + 1))
            else
                result=$?
                if [ "$result" -eq 2 ]; then
                    next_ts=$(( $(cat "$ALERT_TS_FILE" 2>/dev/null || echo 0) + ALERT_COOLDOWN_SEC ))
                else
                    failures="$(cat "$dir/failures" 2>/dev/null || echo 0)"
                    case "$failures" in ''|*[!0-9]*) failures=0 ;; esac
                    [ "$failures" -lt 6 ] || failures=6
                    delay=$((ALERT_RETRY_SEC * (1 << failures)))
                    [ "$delay" -le 300 ] || delay=300
                    printf '%s\n' "$((failures + 1))" > "$dir/failures"
                    next_ts=$((now + delay))
                fi
                printf '%s\n' "$next_ts" > "$dir/retry-at.tmp.$$" && mv -f -- "$dir/retry-at.tmp.$$" "$dir/retry-at" || exit 1
                break
            fi
        done
    ) 8>"$dir/outbox.lock"
}

has_job() {
    initctl status "$1" 2>/dev/null | grep -q 'start/running'
}

has_any_port() {
    ss -lnt 2>/dev/null | awk -v want="$1" \
      '$1 == "LISTEN" {n=split($4,a,":"); if (a[n] == want) ok=1} END {exit !ok}'
}

is_upstart_manual() {
    local svc="$1"
    [ -f "/etc/init/${svc}.override" ] && grep -Eq '^[[:space:]]*manual[[:space:]]*$' "/etc/init/${svc}.override"
}

is_env_autostart_disabled() {
    local env_file="$1"
    [ -f "$env_file" ] && grep -Eq '^[[:space:]]*AUTOSTART[[:space:]]*=[[:space:]]*["'\'']?(no|false|0)["'\'']?[[:space:]]*$' "$env_file"
}

is_service_disabled() {
    local svc="$1"
    if is_upstart_manual "$svc"; then
        return 0
    fi
    case "$svc" in
        node-app|node-app-gaeru)
            is_upstart_manual "node-app" && return 0
            is_env_autostart_disabled "/storage/apps/gaeru/app.env" && return 0
            is_env_autostart_disabled "/userdata/storage/apps/gaeru/app.env" && return 0
            ;;
        cloudflared)
            is_env_autostart_disabled "/etc/default/cloudflared" && return 0
            if [ -d /etc/rc2.d ] && ! ls /etc/rc2.d/S*cloudflared >/dev/null 2>&1 && ls /etc/rc2.d/K*cloudflared >/dev/null 2>&1; then
                return 0
            fi
            ;;
        *)
            is_env_autostart_disabled "/etc/default/${svc}" && return 0
            ;;
    esac
    return 1
}

log_skip_restart() {
    local msg
    msg="$(date -u '+%Y-%m-%dT%H:%M:%SZ') skip_restart service=$1 reason=admin_disabled"
    printf '%s\n' "$msg" >> "$LOG"
    if [ "${GAERU_HEALTH_QUIET:-0}" != "1" ]; then
        printf '%s\n' "$msg"
    fi
}

is_release_operation_active() {
    local lock_file="${1:-/run/gaeru-deploy.lock}"
    [ -e "$lock_file" ] || return 1
    # The release lifecycle keeps the lock inode after exit. Only an active
    # holder suppresses automatic recovery; an idle lock file is not a deploy.
    if command -v flock >/dev/null 2>&1; then
        if flock -n "$lock_file" true; then return 1; fi
    fi
    # Fail conservatively if lock ownership cannot be checked on an older host.
    return 0
}

check_once() {
    local problems="" http mem disk root_disk load1 batt temp max_c c_val value f prev state line n3000 n8080 n3100 deploying=0 node_app_disabled=0
    is_release_operation_active && deploying=1

    if [ "$deploying" -eq 0 ]; then
        if ! has_job postgresql-chroot; then
            if is_service_disabled postgresql-chroot; then
                log_skip_restart postgresql-chroot
            else
                initctl start postgresql-chroot 2>/dev/null || true
                sleep 2
                has_job postgresql-chroot || problems="${problems}${problems:+,}job_postgresql-chroot"
            fi
        fi

        if is_service_disabled node-app; then
            node_app_disabled=1
        fi
        if ! has_any_port 3000; then
            if [ "$node_app_disabled" -eq 1 ]; then
                log_skip_restart "node-app APP=gaeru"
            else
                initctl start node-app APP=gaeru 2>/dev/null || true
                sleep 3
                has_any_port 3000 || problems="${problems}${problems:+,}port_3000"
            fi
        fi

        if ! has_any_port 8080; then
            if is_service_disabled server-dashboard; then
                log_skip_restart server-dashboard
            else
                initctl start server-dashboard 2>/dev/null || true
                sleep 2
                has_any_port 8080 || problems="${problems}${problems:+,}port_8080"
            fi
        fi

        if ! has_any_port 3100; then
            if is_service_disabled gaeru-gpu-ai; then
                log_skip_restart gaeru-gpu-ai
            else
                initctl start gaeru-gpu-ai 2>/dev/null || true
                sleep 2
                has_any_port 3100 || problems="${problems}${problems:+,}port_3100"
            fi
        fi

        if ! pgrep -f "cloudflared.*tunnel run" >/dev/null 2>&1; then
            if is_service_disabled cloudflared; then
                log_skip_restart cloudflared
            else
                /etc/init.d/cloudflared start >/dev/null 2>&1 || true
                sleep 2
                pgrep -f "cloudflared.*tunnel run" >/dev/null 2>&1 || problems="${problems}${problems:+,}cloudflared"
            fi
        fi

        http=$(curl -sS -m 8 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/readyz 2>/dev/null || echo 000)
        [ -n "$http" ] || http=000
        api_http=$(curl -sS -m 8 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/api/health 2>/dev/null || echo 000)
        [ -n "$api_http" ] || api_http=000
        if [ "$node_app_disabled" -eq 0 ] && [ "$http" != "200" ]; then
            problems="${problems}${problems:+,}web_readyz_${http}"
        fi
        if [ "$node_app_disabled" -eq 0 ] && [ "$api_http" != "200" ]; then
            problems="${problems}${problems:+,}api_health_${api_http}"
        fi
    else
        http=$(curl -sS -m 4 -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/readyz 2>/dev/null || echo 000)
        [ -n "$http" ] || http=000
    fi

    mem=$(awk '/^MemTotal:/ {total=$2} /^MemAvailable:/ {avail=$2; found=1} \
      END {if (found && total > 0) printf "%.0f", (total-avail)*100/total; else print "NA"}' /proc/meminfo)
    disk=$(df -P /userdata 2>/dev/null | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
    [ -n "$disk" ] || disk=NA
    case "$disk" in
        ''|*[!0-9]*) ;;
        *) if [ "$disk" -ge 90 ]; then problems="${problems}${problems:+,}disk_high"; fi ;;
    esac
    root_disk=$(df -P / 2>/dev/null | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
    [ -n "$root_disk" ] || root_disk=NA
    case "$root_disk" in
        ''|*[!0-9]*) ;;
        *) if [ "$root_disk" -ge 90 ]; then problems="${problems}${problems:+,}root_disk_high"; fi ;;
    esac

    load1=$(awk '{print $1}' /proc/loadavg)
    batt=NA
    for f in /sys/class/power_supply/battery/capacity /sys/class/power_supply/BAT0/capacity /sys/class/power_supply/bms/capacity; do
        if [ -r "$f" ]; then
            value=$(cat "$f" 2>/dev/null || true)
            case "$value" in
                ''|*[!0-9]*) ;;
                *) batt=$value; break ;;
            esac
        fi
    done

    max_c=0
    for f in /sys/class/thermal/thermal_zone*/temp; do
        [ -r "$f" ] || continue
        value=$(cat "$f" 2>/dev/null || true)
        case "$value" in
            ''|*[!0-9]*) continue ;;
        esac
        c_val=0
        if [ "$value" -ge 1000 ] && [ "$value" -le 120000 ]; then
            c_val=$((value / 1000))
        elif [ "$value" -ge 200 ] && [ "$value" -lt 1000 ]; then
            c_val=$((value / 10))
        fi
        if [ "$c_val" -gt "$max_c" ]; then
            max_c=$c_val
        fi
    done
    temp=NA
    if [ "$max_c" -gt 0 ]; then temp=$max_c; fi

    n3000=down
    n8080=down
    n3100=down
    if has_any_port 3000; then n3000=up; fi
    if has_any_port 8080; then n8080=up; fi
    if has_any_port 3100; then n3100=up; fi

    state=OK
    [ -z "$problems" ] || state=ALERT
    line="$(date -u '+%Y-%m-%dT%H:%M:%SZ') status=$state issues=${problems:-none} http=$http ram_used_pct=$mem disk_used_pct=$disk root_used_pct=$root_disk load1=$load1 battery_pct=$batt thermal_max_C=$temp node3000=$n3000 node8080=$n8080 gpu3100=$n3100"
    printf '%s\n' "$line" >> "$LOG"
    if [ "${GAERU_HEALTH_QUIET:-0}" != "1" ]; then
        printf '%s\n' "$line"
    fi

    prev=$(cat "$STATEFILE" 2>/dev/null || true)
    if [ "$state" != "$prev" ]; then
        printf '%s\n' "$line" >> "$EVENTLOG"
        if command -v logger >/dev/null 2>&1; then
            logger -t gaeru-health "$line" 2>/dev/null || true
        fi
        printf '%s\n' "$state" > "$STATEFILE"
    fi
    if ! queue_alert_webhook "$state" "$line"; then
        printf '%s alert_outbox_error notification_not_acknowledged\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" >> "$LOG"
    fi
}

case "${1:---once}" in
    --once) check_once ;;
    --loop)
        trap 'exit 0' TERM INT
        export GAERU_HEALTH_QUIET=1
        while :; do
            check_once
            sleep "$INTERVAL"
        done
        ;;
    *) echo 'Usage: gaeru-healthcheck.sh [--once|--loop]' >&2; exit 2 ;;
esac
