#!/bin/bash
# 24/7 Full System & Network Self-Healing Watchdog for Xiaomi Mi 6
# Author: Antigravity Assistant

LOG_FILE="/var/log/network_watchdog.log"
# Load site-specific LAN/Wi-Fi settings from root-owned config outside Git (GAERU-FIND-P10-002)
[ -r /etc/default/network-watchdog ] && . /etc/default/network-watchdog
GATEWAY="${GATEWAY:-}"
DNS="${DNS:-1.1.1.1}"
SSID="${SSID:-}"
WIFI_UUID="${WIFI_UUID:-}"
FAIL_COUNT=0
MAX_FAILS=3
HTTP_FAIL_COUNT=0
HTTP_MAX_FAILS=3
CHECK_INTERVAL=20

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

run_t() {
  local secs="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"
  else
    "$@"
  fi
}

# Ensure log doesn't grow unbounded (> 2MB)
rotate_log() {
  if [ -f "$LOG_FILE" ]; then
    local sz=$(stat -c%s "$LOG_FILE" 2>/dev/null || echo 0)
    if [ "$sz" -gt 2097152 ]; then
      tail -n 2000 "$LOG_FILE" > "$LOG_FILE.tmp.$$" && mv -f "$LOG_FILE.tmp.$$" "$LOG_FILE"
    fi
  fi
}

reconnect_wifi() {
  run_t 15 nmcli dev wifi rescan ifname wlan1 >/dev/null 2>&1 || true
  if [ -n "$WIFI_UUID" ]; then
    run_t 20 nmcli connection up uuid "$WIFI_UUID" >> "$LOG_FILE" 2>&1 || true
  elif [ -n "$SSID" ]; then
    run_t 20 nmcli connection up id "$SSID" >> "$LOG_FILE" 2>&1 || true
  fi
  [ "$(cat /sys/class/net/wlan1/operstate 2>/dev/null)" = "up" ] && iw dev wlan1 set power_save off 2>/dev/null || true
  [ "$(cat /sys/class/net/wlan0/operstate 2>/dev/null)" = "up" ] && iw dev wlan0 set power_save off 2>/dev/null || true
}

is_release_operation_active() {
  local lock_file="${1:-/run/gaeru-deploy.lock}"
  [ -e "$lock_file" ] || return 1
  # Keep the lifecycle's stable lock inode. Existence does not mean it is held.
  if command -v flock >/dev/null 2>&1; then
    if flock -n "$lock_file" true; then return 1; fi
  fi
  # A missing lock tool or check failure must not race an active deployment.
  return 0
}

ensure_upstart() {
  local svc="$1"
  is_release_operation_active && return 0
  [ -f "/etc/init/${svc}.conf" ] || return 0
  local ov="/etc/init/${svc}.override"
  if [ -f "$ov" ] && grep -qE '^[[:space:]]*manual[[:space:]]*$' "$ov"; then
    return 0
  fi
  if ! run_t 10 initctl status "$svc" 2>/dev/null | grep -q "start/running"; then
    log "[AUTO-HEAL] $svc is stopped! Restarting now..."
    run_t 25 start "$svc" >> "$LOG_FILE" 2>&1 || true
  fi
}

log "System & Network Watchdog started 24/7 (Monitoring Network, PG19, Node26, Dashboard, GPU-AI, Cloudflared, Battery, Cron, Thermal HW Tuning)"

# Ensure power save is off on active interfaces and apply full boot hardware tuning once
[ "$(cat /sys/class/net/wlan1/operstate 2>/dev/null)" = "up" ] && iw dev wlan1 set power_save off 2>/dev/null || true
[ "$(cat /sys/class/net/wlan0/operstate 2>/dev/null)" = "up" ] && iw dev wlan0 set power_save off 2>/dev/null || true
/usr/local/bin/hw_tune.sh --boot >/dev/null 2>&1 || true

while true; do
  rotate_log

  # 1. Wi-Fi Connectivity Check
  if { [ -n "$GATEWAY" ] && ping -c 1 -W 2 "$GATEWAY" >/dev/null 2>&1; } || ping -c 1 -W 2 "$DNS" >/dev/null 2>&1; then
    if [ $FAIL_COUNT -gt 0 ]; then
      log "Network connectivity recovered! Fail count reset."
      FAIL_COUNT=0
    fi
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
    log "Network ping check FAILED ($FAIL_COUNT/$MAX_FAILS)"

    if [ $FAIL_COUNT -ge $MAX_FAILS ]; then
      log "Auto-reconnect triggered: attempting to reconnect to $SSID..."
      reconnect_wifi
      sleep 5

      if { [ -n "$GATEWAY" ] && ping -c 1 -W 3 "$GATEWAY" >/dev/null 2>&1; } || ping -c 1 -W 3 "$DNS" >/dev/null 2>&1; then
        log "Reconnection to $SSID successful!"
        FAIL_COUNT=0
      else
        log "Soft reconnect failed. Recycling Wi-Fi radio..."
        run_t 10 nmcli radio wifi off 2>/dev/null || true
        sleep 2
        run_t 10 nmcli radio wifi on 2>/dev/null || true
        sleep 5
        reconnect_wifi
        FAIL_COUNT=0
      fi
    fi
  fi

  # 2. Ubuntu 26 PostgreSQL 19 Service Check
  ensure_upstart postgresql-chroot

  # 3. Ubuntu 26 Node.js (gaeru) Service Check (respect deploy lock, AUTOSTART=yes & manual override)
  GAERU_APP_ENV="/storage/apps/gaeru/app.env"
  if ! is_release_operation_active && [ -f "$GAERU_APP_ENV" ] && grep -q '^AUTOSTART=yes' "$GAERU_APP_ENV" && \
     ! { [ -f /etc/init/node-app.override ] && grep -qE '^[[:space:]]*manual[[:space:]]*$' /etc/init/node-app.override; }; then
    if ! run_t 10 initctl status node-app APP=gaeru 2>/dev/null | grep -q "start/running"; then
      log "[AUTO-HEAL] node-app (gaeru) is stopped! Restarting now..."
      run_t 30 start node-app APP=gaeru >> "$LOG_FILE" 2>&1 || true
      HTTP_FAIL_COUNT=0
    else
      if curl -fsS --max-time 5 http://127.0.0.1:3000/health >/dev/null 2>&1; then
        if [ "$HTTP_FAIL_COUNT" -gt 0 ]; then
          log "node-app HTTP health check recovered! HTTP fail count reset."
          HTTP_FAIL_COUNT=0
        fi
      else
        HTTP_FAIL_COUNT=$((HTTP_FAIL_COUNT + 1))
        log "node-app HTTP health check FAILED ($HTTP_FAIL_COUNT/$HTTP_MAX_FAILS)"
        if [ "$HTTP_FAIL_COUNT" -ge "$HTTP_MAX_FAILS" ]; then
          log "[AUTO-HEAL] node-app HTTP health check failed 3x! Restarting node-app (gaeru)..."
          run_t 30 restart node-app APP=gaeru >> "$LOG_FILE" 2>&1 || {
            run_t 15 stop node-app APP=gaeru >> "$LOG_FILE" 2>&1 || true
            run_t 30 start node-app APP=gaeru >> "$LOG_FILE" 2>&1 || true
          }
          HTTP_FAIL_COUNT=0
        fi
      fi
    fi
  fi

  # 4. Web Admin Dashboard (8080) & GPU AI Engine (3100) Check (Nginx disabled permanently)
  ensure_upstart server-dashboard
  ensure_upstart gaeru-gpu-ai

  # 5. Cloudflare Tunnel Check (respect admin-disabled state matching gaeru-healthcheck.sh)
  CF_DISABLED=0
  if [ -f /etc/init/cloudflared.override ] && grep -Eq '^[[:space:]]*manual[[:space:]]*$' /etc/init/cloudflared.override; then
    CF_DISABLED=1
  elif [ -f /etc/default/cloudflared ] && grep -Eq '^[[:space:]]*AUTOSTART[[:space:]]*=[[:space:]]*["'\'']?(no|false|0)["'\'']?[[:space:]]*$' /etc/default/cloudflared; then
    CF_DISABLED=1
  elif [ -d /etc/rc2.d ] && ! ls /etc/rc2.d/S*cloudflared >/dev/null 2>&1 && ls /etc/rc2.d/K*cloudflared >/dev/null 2>&1; then
    CF_DISABLED=1
  fi
  if [ "$CF_DISABLED" -eq 0 ] && ! is_release_operation_active && ! pgrep -f "cloudflared.*tunnel run" >/dev/null 2>&1; then
    log "[AUTO-HEAL] cloudflared is not running! Starting cloudflared..."
    run_t 20 /etc/init.d/cloudflared start >> "$LOG_FILE" 2>&1 || true
  fi

  # 6. Battery Limiter & Cron Check
  ensure_upstart battery-limiter
  ensure_upstart cron

  # 7. Fast Thermal Guard & 24/7 Anti-Sleep Lock (lightweight --thermal path)
  /usr/local/bin/hw_tune.sh --thermal >/dev/null 2>&1 || true

  sleep "$CHECK_INTERVAL"
done
