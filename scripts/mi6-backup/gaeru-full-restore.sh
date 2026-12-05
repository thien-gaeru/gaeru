#!/bin/bash
# GAERU 1-Command Bare-Metal Disaster Recovery & Verification Tool (Xiaomi Mi 6 / Linux ARM64)
# Supports pulling encrypted backups from Google Drive (gdrive:GAERU_Backups),
# failing closed on missing/mismatched SHA-256 companions, and restoring DB, Media+Code, and Mail.
set -euo pipefail
unset LD_PRELOAD 2>/dev/null || true
export LANG=C.UTF-8 LC_ALL=C.UTF-8
unset LANGUAGE 2>/dev/null || true
umask 077
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_RECOVERY_HELPER="${SCRIPT_DIR}/gaeru-source-recovery.sh"

PG_DIR="/userdata/storage/gaeru-pg-backups"
MEDIA_DIR="/userdata/storage/gaeru-media-backups"
CHROOT="/userdata/storage/ubuntu"
CHROOT_STORAGE="/storage/ubuntu"
GAERU_APP_DIR="/storage/apps/gaeru"

DEPLOY_LOCK="/run/gaeru-deploy.lock"
DEPLOY_LOCK_OWNED=0
GAERU_TMP_CLEANUP_FILES=()
GAERU_TMP_CLEANUP_DIRS=()
cleanup_temp_files() {
  local f d
  for f in "${GAERU_TMP_CLEANUP_FILES[@]:-}"; do
    [ -n "$f" ] && rm -f -- "$f" 2>/dev/null || true
  done
  for d in "${GAERU_TMP_CLEANUP_DIRS[@]:-}"; do
    [ -n "$d" ] && rm -rf -- "$d" 2>/dev/null || true
  done
}
cleanup_deploy_lock() {
  if [ "$DEPLOY_LOCK_OWNED" -eq 1 ]; then
    # Keep the inode shared with deploy/healthcheck users; release only our FD.
    exec 9>&-
    DEPLOY_LOCK_OWNED=0
  fi
}
RESTART_ON_EXIT=0
RESTORE_MODE="restore"
MEDIA_MUTATION_STARTED=0
NM_SWAP_PENDING=0
NM_HAD_OLD=0
NM_ACTIVE=""
NM_RECOVERY=""
SOURCE_STAGE=""
SOURCE_STAGE_ID=""
SOURCE_ACTIVE=""
SOURCE_SWAP_PENDING=0

assert_restore_source_parent() {
  local target="$1" directory part identity owner mode trusted_owner
  [ "$target" = /userdata/storage/apps/gaeru ] || die "Unexpected source restore root"
  directory=/
  # Same external ownership boundary as mi6-release-lifecycle.sh. The storage
  # administrator may own the mount; source parent/app remain root controlled.
  for part in '' userdata storage apps gaeru; do
    [ -z "$part" ] || directory="${directory%/}/$part"
    if [ "$directory" = "$target" ] && [ ! -e "$directory" ] && [ ! -L "$directory" ]; then continue; fi
    [ -d "$directory" ] && [ ! -L "$directory" ] || die "Unsafe source restore ancestor: $directory"
    identity=$(stat -c '%u %a' -- "$directory") || die "Cannot verify source restore ancestor: $directory"
    read -r owner mode <<< "$identity"
    trusted_owner=0
    [ "$directory" != /userdata/storage ] || trusted_owner=32011
    { [ "$owner" = 0 ] || [ "$owner" = "$trusted_owner" ]; } && (( (8#$mode & 0022) == 0 )) ||
      die "Source restore ancestor must have a trusted owner and no group/other write: $directory"
  done
}

rollback_media_source() {
  [ "${SOURCE_SWAP_PENDING:-0}" -eq 1 ] || return 0
  # Check inode identity, not an assignment after rename: EXIT/TERM can run
  # immediately after the atomic exchange and before its caller resumes.
  if [ "$(stat -c '%d:%i' "$SOURCE_ACTIVE" 2>/dev/null || true)" = "$SOURCE_STAGE_ID" ]; then
    if [ -d "$SOURCE_STAGE" ]; then
      bash "$SOURCE_RECOVERY_HELPER" exchange "$SOURCE_STAGE" "$SOURCE_ACTIVE" || return 1
    else
      mv -- "$SOURCE_ACTIVE" "$SOURCE_STAGE" || return 1
    fi
  fi
  SOURCE_SWAP_PENDING=0
}

rollback_media_dependencies() {
  [ "$NM_SWAP_PENDING" -eq 1 ] || return 0
  if [ -d "$NM_RECOVERY/previous" ]; then
    if [ -e "$NM_ACTIVE" ]; then
      mv -- "$NM_ACTIVE" "$NM_RECOVERY/failed-new" || return 1
    fi
    mv -- "$NM_RECOVERY/previous" "$NM_ACTIVE" || return 1
  elif [ "$NM_HAD_OLD" -eq 0 ] && [ -e "$NM_ACTIVE" ]; then
    mv -- "$NM_ACTIVE" "$NM_RECOVERY/failed-new" || return 1
  fi
  NM_SWAP_PENDING=0
}

finish_restore() {
  local result=$?
  local allow_dependency_rollback=1
  trap - EXIT
  trap '' INT TERM
  if [ "$RESTORE_MODE" = "media-code" ] && [ "$result" -ne 0 ]; then
    if [ "$MEDIA_MUTATION_STARTED" -eq 1 ]; then
      RESTART_ON_EXIT=0
      # A fail-closed helper may call die/exit. Contain that exit so plaintext
      # and lock cleanup still run; do not swap dependencies beneath a live app.
      if ! ( stop_gaeru_app ); then
        result=1
        allow_dependency_rollback=0
        printf 'Application stop is unconfirmed; dependency recovery remains pending at %s\n' "$NM_RECOVERY" >&2
      fi
    fi
    if [ "$allow_dependency_rollback" -eq 1 ] && ! rollback_media_dependencies; then
      printf 'Dependency recovery failed; retained recovery files at %s\n' "$NM_RECOVERY" >&2
    fi
    if [ "$allow_dependency_rollback" -eq 1 ] && [ "${SOURCE_SWAP_PENDING:-0}" -eq 1 ]; then
      if ! rollback_media_source; then
        printf 'Source recovery failed; preserve both %s and %s for recovery.\n' "$SOURCE_ACTIVE" "$SOURCE_STAGE" >&2
      fi
    fi
    # Code/config extraction is not transactional. Never restart mixed code and
    # dependencies after a partial restore; the operator must finish recovery.
    if [ "$MEDIA_MUTATION_STARTED" -eq 1 ]; then
      if [ "$allow_dependency_rollback" -eq 1 ]; then
        printf 'Media/code restore incomplete; node-app remains stopped. Recovery files: %s\n' "$NM_RECOVERY" >&2
      else
        printf 'Media/code restore incomplete; confirm application shutdown manually. Recovery files: %s\n' "$NM_RECOVERY" >&2
      fi
    fi
  fi
  if [ "$RESTART_ON_EXIT" -eq 1 ]; then
    if [ "$result" -ne 0 ]; then
      if [ "$RESTORE_MODE" = "db" ]; then
        printf '[%s] Restore did not complete (exit=%s); rolled back database transaction and restoring previous node-app service.\n' "$(date -Is)" "$result" >&2
      else
        printf '[%s] Restore (%s) did not complete (exit=%s); restarting node-app service.\n' "$(date -Is)" "$RESTORE_MODE" "$result" >&2
      fi
    fi
    initctl status node-app APP=gaeru 2>/dev/null | grep -q 'start/running' ||
      initctl start node-app APP=gaeru >&2 || result=1
  fi
  cleanup_temp_files
  # Never remove the only retained old release if shutdown/rollback failed.
  if [ "${SOURCE_SWAP_PENDING:-0}" -eq 0 ] && [ -n "${SOURCE_STAGE:-}" ] && [ -d "$SOURCE_STAGE" ]; then
    rm -rf -- "$SOURCE_STAGE"
  fi
  cleanup_deploy_lock
  exit "$result"
}
trap finish_restore EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

acquire_deploy_lock() {
  [ "$DEPLOY_LOCK_OWNED" -eq 1 ] && return 0
  mkdir -p "$(dirname "$DEPLOY_LOCK")" 2>/dev/null || true
  exec 9>>"$DEPLOY_LOCK"
  command -v flock >/dev/null 2>&1 || die "flock is required for exclusive restore operations"
  flock -n 9 || die "Another deploy or restore operation is holding $DEPLOY_LOCK"
  printf '%s\n' "$$" >&9
  DEPLOY_LOCK_OWNED=1
}

gaeru_app_pids() {
  # node-app.conf runs `node "$ENTRY"` from the app directory. Its command
  # line can therefore be relative; comparing cwd inode also handles chroot
  # bind mounts whose /proc path differs from the host's /storage alias.
  python3 - "$GAERU_APP_DIR" <<'PYAPP'
import errno
import os
import sys

app = os.path.realpath(sys.argv[1])
logical_app = os.path.normpath(sys.argv[1])

def node_entry(arguments):
    # Managed Upstart launches normally have no command-line switches. Keep
    # direct script launches with switches and -- compatible, without treating
    # eval/print source or preload option values as the entry script.
    value_options = {
        '-r', '--require', '--import', '--loader', '--experimental-loader',
        '-C', '--conditions', '--title', '--input-type', '--icu-data-dir',
        '--openssl-config', '--env-file', '--env-file-if-exists', '--watch-path',
        '--snapshot-blob', '--max-old-space-size', '--max-semi-space-size',
        '--stack-size', '--inspect-port', '--debug-port', '--cpu-prof-dir',
        '--cpu-prof-name', '--cpu-prof-interval', '--heap-prof-dir',
        '--heap-prof-name', '--heap-prof-interval', '--diagnostic-dir',
        '--report-directory', '--report-filename', '--report-signal',
        '--redirect-warnings', '--trace-event-categories', '--trace-event-file-pattern',
        '--v8-pool-size'
    }
    index = 1
    unknown_switch = False
    while index < len(arguments):
        value = os.fsdecode(arguments[index])
        if not value:
            return '', []
        if value == '--':
            return (os.fsdecode(arguments[index + 1]) if index + 1 < len(arguments) else ''), []
        option = value.split('=', 1)[0]
        if option in ('-e', '--eval', '-p', '--print') or (not value.startswith('--') and value[:2] in ('-e', '-p')):
            return '', []
        if value.startswith('-'):
            if option not in value_options and '=' not in value:
                unknown_switch = True
            index += 2 if option in value_options and '=' not in value else 1
            continue
        return value, arguments[index + 1:] if unknown_switch else []
    return '', []

try:
    info = os.stat(app)
    identity = (info.st_dev, info.st_ino)
except OSError as error:
    if error.errno != errno.ENOENT:
        raise
    identity = None

for pid in os.listdir('/proc'):
    if not pid.isdigit():
        continue
    base = '/proc/' + pid
    node_process = False
    try:
        executable = os.path.basename(os.readlink(base + '/exe'))
        if executable.endswith(' (deleted)'):
            executable = executable[:-10]
        if executable not in ('node', 'nodejs'):
            continue
        node_process = True
        cwd = os.stat(base + '/cwd')
        same_cwd = identity is not None and (cwd.st_dev, cwd.st_ino) == identity
        with open(base + '/cmdline', 'rb') as stream:
            arguments = stream.read().split(b'\0')
        entry, uncertain_arguments = node_entry(arguments)
        resolved_entry = os.path.realpath(entry if os.path.isabs(entry) else os.path.join(base + '/cwd', entry)) if entry else ''
        direct_entry = resolved_entry.startswith(app + '/src/')
        managed_identity = False
        if not same_cwd and not direct_entry:
            # An orphan can retain its old cwd inode after a directory swap.
            # node-app.conf exports these two stable identity fields. Other
            # environment values are never decoded or logged.
            app_tag, home_tag = b'', b''
            with open(base + '/environ', 'rb') as stream:
                for item in stream.read().split(b'\0'):
                    key, separator, env_value = item.partition(b'=')
                    if separator and key == b'APP':
                        app_tag = env_value
                    elif separator and key == b'HOME':
                        home_tag = env_value
            managed_identity = app_tag == b'gaeru' and os.fsdecode(home_tag) in (logical_app, app)
        if not same_cwd and not direct_entry and not managed_identity:
            for argument in uncertain_arguments:
                candidate = os.fsdecode(argument)
                resolved = os.path.realpath(candidate if os.path.isabs(candidate) else os.path.join(base + '/cwd', candidate)) if candidate else ''
                if resolved.startswith(app + '/src/'):
                    raise RuntimeError('Ambiguous Node command line references GAERU; cannot verify quiescence')
        if same_cwd or direct_entry or managed_identity:
            print(pid)
    except OSError as error:
        # A process may exit between enumeration and inspection. Other errors
        # mean quiescence could not be verified and must not become "absent".
        if error.errno not in (errno.ENOENT, errno.ESRCH):
            raise
        if node_process and os.path.exists(base):
            try:
                with open(base + '/stat') as stream:
                    state = stream.read().rsplit(')', 1)[1].split()[0]
            except IOError as changed:
                if changed.errno not in (errno.ENOENT, errno.ESRCH):
                    raise
            else:
                if state not in ('Z', 'X'):
                    raise error
PYAPP
}

gaeru_app_running() {
  local processes
  if ! processes=$(gaeru_app_pids); then
    die "Cannot verify whether GAERU processes have stopped"
  fi
  [ -n "$processes" ]
}

gaeru_service_stopped() {
  local state
  if state=$(initctl status node-app APP=gaeru 2>&1); then
    case "$state" in
      *'stop/waiting'*) return 0 ;;
      *) return 1 ;;
    esac
  else
    case "$state" in
      *'Unknown instance:'*|*'Unknown job:'*) return 0 ;;
      *) die "Cannot verify that node-app APP=gaeru is stopped" ;;
    esac
  fi
}

stop_gaeru_app() {
  say "Stopping node-app (APP=gaeru)..."
  initctl stop node-app APP=gaeru 2>/dev/null || true
  local w=0 processes pid
  while [ "$w" -lt 20 ] && gaeru_app_running; do
    sleep 0.5
    w=$((w + 1))
  done
  if gaeru_app_running; then
    if ! processes=$(gaeru_app_pids); then
      die "Cannot identify remaining GAERU processes"
    fi
    for pid in $processes; do
      kill -TERM -- "$pid" 2>/dev/null || true
    done
    w=0
    while [ "$w" -lt 20 ] && gaeru_app_running; do
      sleep 0.5
      w=$((w + 1))
    done
  fi
  if gaeru_app_running; then
    die "GAERU processes are still running; refusing to restore live data"
  fi
  gaeru_service_stopped || die "node-app APP=gaeru has not stopped; refusing to restore live data"
  return 0
}

start_gaeru_app() {
  local timeout="${GAERU_RESTORE_READY_TIMEOUT:-120}" deadline
  [[ "$timeout" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$timeout" -le 300 ] ||
    die "GAERU_RESTORE_READY_TIMEOUT must be between 1 and 300 seconds"
  say "Starting node-app (APP=gaeru)..."
  initctl start node-app APP=gaeru || return $?
  deadline=$((SECONDS + timeout))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if initctl status node-app APP=gaeru | grep -q 'start/running' &&
      curl --noproxy '*' --fail --silent --max-time 2 http://127.0.0.1:3000/readyz |
        python3 -c 'import json,sys; body=json.load(sys.stdin); sys.exit(not (body.get("isReady") is True and body.get("db") == "ok"))' 2>/dev/null &&
      curl --noproxy '*' --fail --silent --max-time 2 http://127.0.0.1:3000/api/health |
        python3 -c 'import json,sys; sys.exit(json.load(sys.stdin).get("status") != "ok")' 2>/dev/null; then
      say "node-app passed readiness and API health probes."
      return 0
    fi
    sleep 1
  done
  die "node-app APP=gaeru did not pass readiness and API health probes within ${timeout}s"
}

say() { printf '[%s] %s\n' "$(date -Is)" "$*"; }
die() { printf '[%s] ERROR: %s\n' "$(date -Is)" "$*" >&2; exit 1; }

resolve_chroot() {
  if [ -d "$CHROOT/usr" ]; then
    printf '%s' "$CHROOT"
  elif [ -d "$CHROOT_STORAGE/usr" ]; then
    printf '%s' "$CHROOT_STORAGE"
  else
    die "Ubuntu chroot directory not found at $CHROOT or $CHROOT_STORAGE"
  fi
}

assert_sha256_companion() {
  local target="$1"
  local sha="${target}.sha256"
  [ -f "$sha" ] || die "Missing mandatory SHA-256 companion: $sha"
  python3 - "$target" "$sha" <<'PYCHECKSUM' || die "SHA-256 checksum mismatch or invalid companion: $target"
import hashlib, os, re, sys
target, companion = sys.argv[1:]
with open(companion, 'rb') as stream:
    line = stream.read(4097).decode('utf8')
match = re.fullmatch(r'([a-fA-F0-9]{64}) [ *]([^\r\n]+)\n?', line)
if not match or match.group(2) != os.path.basename(target):
    raise ValueError('Checksum companion must identify exactly the restore input basename')
digest = hashlib.sha256()
with open(target, 'rb') as stream:
    for chunk in iter(lambda: stream.read(1024 * 1024), b''): digest.update(chunk)
if digest.hexdigest() != match.group(1).lower(): raise ValueError('Checksum mismatch')
PYCHECKSUM
}

verify_gpg_envelope() {
  local gpg_file="$1"
  [ -s "$gpg_file" ] || die "Empty or missing GPG archive: $gpg_file"
  assert_sha256_companion "$gpg_file"
  command -v gpg >/dev/null 2>&1 || die "gpg is required to verify OpenPGP envelope: $gpg_file"
  (
    set +o pipefail
    if gpg --batch --no-tty --help 2>/dev/null | grep -q -- '--pinentry-mode'; then
      gpg --batch --no-tty --pinentry-mode cancel --list-only --list-packets "$gpg_file" 2>/dev/null
    else
      gpg --batch --no-tty --list-only --list-packets "$gpg_file" 2>/dev/null
    fi | grep -qE 'pubkey enc packet|encrypted data packet'
  ) || die "File is not a valid OpenPGP encrypted archive: $gpg_file"
}

verify_backup_signature() {
  local target="$1"
  local sig_file="${target}.sig"
  local keyring="${GAERU_BACKUP_TRUSTED_KEYRING:-/etc/gaeru-backup-signers.gpg}" verify_home result=0
  # Encryption to our public key and an archive-supplied checksum/manifest do
  # not authenticate the sender. No unsigned or emergency bypass is supported.
  [ -s "$sig_file" ] || die "Missing mandatory detached backup signature: $sig_file"
  command -v gpgv >/dev/null 2>&1 || die "gpgv is required to authenticate recovery input"
  python3 - "$keyring" <<'PYTRUST' || die "Recovery signer keyring is not independently trusted"
import os, stat, sys
path = sys.argv[1]
if not os.path.isabs(path) or os.path.normpath(path) != path:
    raise ValueError('Signer keyring must be an absolute canonical path')
parts = path.split('/')[1:]
current = '/'
for index, part in enumerate([''] + parts):
    if part: current = os.path.join(current, part)
    info = os.lstat(current)
    if info.st_uid != 0 or stat.S_ISLNK(info.st_mode) or info.st_mode & 0o022:
        raise ValueError('Signer keyring and ancestors must be root-controlled and not writable by group/other')
    if index == len(parts):
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size == 0:
            raise ValueError('Signer keyring must be a nonempty regular file with one link')
    elif not stat.S_ISDIR(info.st_mode):
        raise ValueError('Signer keyring ancestor is not a directory')
PYTRUST
  verify_home=$(mktemp -d) || die "Cannot create private signature verification directory"
  chmod 700 "$verify_home"
  # Explicit keyring + empty homedir excludes the invoking user's default keys
  # and all keys carried inside the archive. Provision this public-only keyring
  # independently after checking the signing-key fingerprint out of band.
  gpgv --homedir "$verify_home" --keyring "$keyring" -- "$sig_file" "$target" >&2 || result=$?
  rm -rf -- "$verify_home"
  [ "$result" -eq 0 ] || die "Detached signature is invalid or not made by an approved recovery signer"
}

snapshot_restore_input() {
  local input="$1" private_parent="$2" snapshot_dir snapshot
  [ -s "$input" ] && [ -f "$input" ] || die "Restore input is missing or not a regular file: $input"
  [ -s "${input}.sig" ] && [ -f "${input}.sig" ] || die "Missing mandatory detached backup signature: ${input}.sig"
  snapshot_dir=$(mktemp -d "${private_parent}/input.XXXXXX") || die "Cannot create private restore snapshot"
  chmod 700 "$snapshot_dir" || die "Cannot protect private restore snapshot"
  snapshot="${snapshot_dir}/$(basename -- "$input")"
  cp -- "$input" "$snapshot" || die "Cannot snapshot restore input"
  cp -- "${input}.sig" "${snapshot}.sig" || die "Cannot snapshot restore signature"
  if [ -f "${input}.sha256" ]; then
    cp -- "${input}.sha256" "${snapshot}.sha256" || die "Cannot snapshot restore checksum"
  fi
  verify_restore_input "$snapshot"
  printf '%s' "$snapshot"
}

verify_restore_input() {
  local input="$1"
  [ -s "$input" ] || die "Restore input is missing or empty: $input"
  verify_backup_signature "$input"
  if [[ "$input" == *.gpg ]] || [ -f "${input}.sha256" ]; then
    assert_sha256_companion "$input"
  fi
}

stream_restore_input() {
  local input="$1"
  if [[ "$input" == *.gpg ]]; then
    command -v gpg >/dev/null 2>&1 || die "gpg is required to decrypt $input"
    gpg --batch --no-tty --decrypt -- "$input"
  else
    cat -- "$input"
  fi
}

# Media validation requires a seekable private copy. Its caller supplies an
# output path on memory-backed storage. Always consume the private snapshot
# authenticated here; never reopen the caller-controlled input after verification.
prepare_restore_input() {
  local input="$1"
  local tmp_out="$2"
  input=$(snapshot_restore_input "$input" "$(dirname "$tmp_out")") || die "Restore snapshot authentication failed"
  if [[ "$input" == *.gpg ]]; then
    command -v gpg >/dev/null 2>&1 || die "gpg is required to decrypt $input (decrypt on PC before transferring if phone lacks private key)"
    gpg --batch --yes --no-tty --decrypt --output "$tmp_out" "$input" >&2 || \
      die "Failed to decrypt $input (private recovery key must be unlocked or decrypt on PC first)"
    [ -s "$tmp_out" ] || die "Decrypted output is empty for $input"
    printf '%s' "$tmp_out"
  else
    printf '%s' "$input"
  fi
}

usage() {
  cat <<'EOF'
GAERU Full Server Disaster Recovery Tool
Usage:
  gaeru-full-restore.sh --verify
      Verify SHA-256 + OpenPGP envelope integrity of newest PG and Media/Codebase backups.
  gaeru-full-restore.sh --pull-from-gdrive
      Download newest encrypted PG and Media backups from Google Drive (gdrive:GAERU_Backups).
  gaeru-full-restore.sh --restore-db <path/to/decrypted.dump|archive.dump.gpg>
      Restore PostgreSQL database gaeru_store cleanly (stops Node app first).
  gaeru-full-restore.sh --restore-media-code <path/to/decrypted.tar.gz|archive.tar.gz.gpg>
      Restore authenticated source/media and allowlisted host configuration.
      Both restore modes require <input>.sig from an independently approved signer.
      Default public-only trust keyring: /etc/gaeru-backup-signers.gpg (root-controlled).
EOF
}

verify_all() {
  /usr/local/sbin/ubuntu-mount.sh
  say "=== 1. Verifying Latest Encrypted PostgreSQL Backups ==="
  local pg_file pg_sql_file
  pg_file=$(ls -1t "$PG_DIR"/gaeru_store-20*.dump.gpg 2>/dev/null | head -n 1 || true)
  [ -n "$pg_file" ] || die "No encrypted PostgreSQL .dump.gpg found in $PG_DIR"
  verify_gpg_envelope "$pg_file"
  say "PG Custom Dump OK: $(basename "$pg_file") ($(stat -c%s "$pg_file") bytes)"

  pg_sql_file=$(ls -1t "$PG_DIR"/gaeru_store-20*.sql.gz.gpg 2>/dev/null | head -n 1 || true)
  [ -n "$pg_sql_file" ] || die "No encrypted PostgreSQL .sql.gz.gpg found in $PG_DIR"
  verify_gpg_envelope "$pg_sql_file"
  say "PG SQL Dump OK: $(basename "$pg_sql_file") ($(stat -c%s "$pg_sql_file") bytes)"

  say "=== 2. Verifying Latest Encrypted Media + Codebase + Config Backup ==="
  local media_file
  media_file=$(ls -1t "$MEDIA_DIR"/gaeru-media-config-*.tar.gz.gpg 2>/dev/null | head -n 1 || true)
  [ -n "$media_file" ] || die "No encrypted Media/Config .tar.gz.gpg found in $MEDIA_DIR"
  verify_gpg_envelope "$media_file"
  say "Media+Codebase Backup OK: $(basename "$media_file") ($(stat -c%s "$media_file") bytes)"
  say "=== ALL ACTIVE ENCRYPTED BACKUP LAYERS VERIFIED INTACT (iCloud+ Mail active) ==="
}

select_latest_complete_pg_set() {
  local chroot_dir="$1"
  local listing
  listing=$(env -u LD_PRELOAD chroot "$chroot_dir" /usr/bin/rclone --config /etc/gaeru-rclone/rclone.conf \
    lsf --files-only --format "tps" --separator "|" "gdrive:GAERU_Backups/pg" 2>/dev/null || true)
  # Pick the newest timestamp <STAMP> that has a COMPLETE non-empty pair of BOTH:
  #   gaeru_store-<STAMP>.dump.gpg (+ .sha256) AND gaeru_store-<STAMP>.sql.gz.gpg (+ .sha256)
  # Automatically falls back to the next older complete set if the newest upload is partial.
  printf '%s\n' "$listing" \
    | awk -F'|' '
        $3 + 0 > 0 { ts[$2] = $1; present[$2] = 1 }
        END {
          for (f in present) {
            if (f ~ /^gaeru_store-20.*\.dump\.gpg$/) {
              stamp = f
              sub(/^gaeru_store-/, "", stamp)
              sub(/\.dump\.gpg$/, "", stamp)
              dump_f = "gaeru_store-" stamp ".dump.gpg"
              sql_f = "gaeru_store-" stamp ".sql.gz.gpg"
              glob_f = "gaeru_store-globals-" stamp ".sql.gz.gpg"
              if (present[dump_f] && present[dump_f ".sha256"] && present[sql_f] && present[sql_f ".sha256"]) {
                g = (present[glob_f] && present[glob_f ".sha256"]) ? glob_f : ""
                print ts[dump_f] "|" stamp "|" dump_f "|" sql_f "|" g
              }
            }
          }
        }
      ' \
    | sort -r \
    | head -n 1 || true
}

select_latest_complete_media() {
  local chroot_dir="$1"
  local listing
  listing=$(env -u LD_PRELOAD chroot "$chroot_dir" /usr/bin/rclone --config /etc/gaeru-rclone/rclone.conf \
    lsf --files-only --format "tps" --separator "|" "gdrive:GAERU_Backups/media" 2>/dev/null || true)
  printf '%s\n' "$listing" \
    | awk -F'|' '
        $3 + 0 > 0 { ts[$2] = $1; present[$2] = 1 }
        END {
          for (f in present) {
            if (f ~ /^gaeru-media-config-.*\.tar\.gz\.gpg$/ && present[f ".sha256"]) {
              print ts[f] "|" f
            }
          }
        }
      ' \
    | sort -r \
    | head -n 1 || true
}

format_age_summary() {
  local iso_ts="$1"
  local now_s file_s diff_s hours days
  now_s=$(date +%s)
  file_s=$(date -d "$iso_ts" +%s 2>/dev/null || echo 0)
  if [ "$file_s" -le 0 ] || [ "$now_s" -lt "$file_s" ]; then
    printf 'unknown age'
    return
  fi
  diff_s=$((now_s - file_s))
  hours=$((diff_s / 3600))
  days=$((hours / 24))
  if [ "$days" -gt 0 ]; then
    printf '%dd %dh (%dh)' "$days" "$((hours % 24))" "$hours"
  else
    printf '%dh' "$hours"
  fi
}

pull_remote_pair() {
  local chroot_dir="$1"
  local remote_sub="$2"
  local local_chroot_dir="$3"
  local filename="$4"
  env -u LD_PRELOAD chroot "$chroot_dir" /usr/bin/rclone --config /etc/gaeru-rclone/rclone.conf \
    copy "gdrive:GAERU_Backups/${remote_sub}" "$local_chroot_dir" \
    --filter "+ ${filename}" \
    --filter "+ ${filename}.sha256" \
    --filter "- *" \
    --transfers 2
}

pull_from_gdrive() {
  local chroot_dir
  /usr/local/sbin/ubuntu-mount.sh
  chroot_dir=$(resolve_chroot)
  [ -d "$chroot_dir" ] || die "Missing chroot"
  mkdir -p "$PG_DIR" "$MEDIA_DIR"
  chmod 700 "$PG_DIR" "$MEDIA_DIR"
  say "Inspecting newest complete encrypted backups on Google Drive (gdrive:GAERU_Backups)..."

  local pg_set media_entry
  pg_set=$(select_latest_complete_pg_set "$chroot_dir")
  media_entry=$(select_latest_complete_media "$chroot_dir")

  [ -n "$pg_set" ] || die "No complete PostgreSQL backup set (.dump.gpg + .sql.gz.gpg + .sha256) found on gdrive:GAERU_Backups/pg"
  [ -n "$media_entry" ] || die "No complete Media+Config backup (.tar.gz.gpg + .sha256) found on gdrive:GAERU_Backups/media"

  local pg_ts pg_stamp pg_dump_file pg_sql_file pg_globals_file media_ts media_file
  IFS='|' read -r pg_ts pg_stamp pg_dump_file pg_sql_file pg_globals_file <<< "$pg_set"
  media_ts="${media_entry%%|*}"; media_file="${media_entry#*|}"

  say "Selected complete PG set [${pg_stamp}]: ${pg_dump_file} + ${pg_sql_file} (timestamp=${pg_ts}, age=$(format_age_summary "$pg_ts"))"
  say "Selected complete Media/Code: ${media_file} (timestamp=${media_ts}, age=$(format_age_summary "$media_ts"))"

  pull_remote_pair "$chroot_dir" "pg" "/storage/gaeru-pg-backups" "$pg_dump_file"
  pull_remote_pair "$chroot_dir" "pg" "/storage/gaeru-pg-backups" "$pg_sql_file"
  if [ -n "$pg_globals_file" ]; then
    pull_remote_pair "$chroot_dir" "pg" "/storage/gaeru-pg-backups" "$pg_globals_file"
  fi
  pull_remote_pair "$chroot_dir" "media" "/storage/gaeru-media-backups" "$media_file"
  verify_all
}

restore_db() {
  local raw_input="${1:-}"
  if [ -z "$raw_input" ]; then
    raw_input=$(ls -1t "$PG_DIR"/gaeru_store-20*.dump.gpg 2>/dev/null | head -n 1 || true)
  fi
  [ -n "$raw_input" ] || die "Specify dump file (.dump or .dump.gpg)"
  [ -s "${raw_input}.sig" ] || die "Missing mandatory detached backup signature: ${raw_input}.sig"

  RESTORE_MODE="db"
  local tmp_dir
  tmp_dir=$(create_media_tmp_dir)
  chmod 700 "$tmp_dir"
  GAERU_TMP_CLEANUP_DIRS+=("$tmp_dir")
  raw_input=$(snapshot_restore_input "$raw_input" "$tmp_dir")

  /usr/local/sbin/ubuntu-mount.sh
  local chroot_dir
  chroot_dir=$(resolve_chroot)

  acquire_deploy_lock
  say "Verifying the complete dump before restore: $raw_input"
  stream_restore_input "$raw_input" |
    chroot "$chroot_dir" /usr/bin/env -u LANGUAGE LANG=C.UTF-8 LC_ALL=C.UTF-8 /usr/bin/pg_restore --file=/dev/null
  if initctl status node-app APP=gaeru 2>/dev/null | grep -q 'start/running'; then
    RESTART_ON_EXIT=1
  fi
  stop_gaeru_app
  say "Restoring database gaeru_store from $raw_input ..."
  # Emit COMMIT only after the decryptor and the complete pg_restore stream
  # succeed. Either failure, a SQL error, or interruption rolls back the SQL.
  {
    printf 'BEGIN;\n' &&
    stream_restore_input "$raw_input" |
      chroot "$chroot_dir" /usr/bin/env -u LANGUAGE LANG=C.UTF-8 LC_ALL=C.UTF-8 /usr/bin/pg_restore --clean --if-exists --no-owner --no-privileges --file=- &&
    cat <<'EOSQL'
RESET search_path;
GRANT ALL PRIVILEGES ON SCHEMA public TO webuser;
-- The app runs its migrations as webuser. Grants alone do not confer the
-- ownership required by ALTER TABLE and CREATE OR REPLACE FUNCTION.
DO $ownership$
DECLARE
  object record;
BEGIN
  FOR object IN
    SELECT c.relname, CASE c.relkind
      WHEN 'S' THEN 'SEQUENCE'
      WHEN 'v' THEN 'VIEW'
      WHEN 'm' THEN 'MATERIALIZED VIEW'
      WHEN 'f' THEN 'FOREIGN TABLE'
      ELSE 'TABLE'
    END AS kind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public'
      AND c.relowner=current_user::regrole
      AND c.relkind IN ('r','p','S','v','m','f')
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e'
      )
    ORDER BY (c.relkind='S'), c.relname
  LOOP
    EXECUTE format('ALTER %s public.%I OWNER TO webuser', object.kind, object.relname);
  END LOOP;
  FOR object IN
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public'
      AND p.proowner=current_user::regrole
      AND NOT EXISTS (
        SELECT 1 FROM pg_depend d
        WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e'
      )
  LOOP
    EXECUTE format('ALTER ROUTINE public.%I(%s) OWNER TO webuser', object.proname, object.arguments);
  END LOOP;
END
$ownership$;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO webuser;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO webuser;
GRANT pg_read_all_stats TO webuser;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO webuser;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO webuser;
SELECT count(*) FROM public.products;
SELECT count(*) FROM public.orders;
SELECT count(*) FROM public.media_upload_originals;
COMMIT;
EOSQL
  } | chroot "$chroot_dir" runuser -u postgres -- /usr/bin/env -u LANGUAGE LANG=C.UTF-8 LC_ALL=C.UTF-8 psql -X -v ON_ERROR_STOP=1 -d gaeru_store
  RESTART_ON_EXIT=0
  say "Database restore committed. Verifying application readiness..."
  start_gaeru_app
  say "Database restore completed successfully."
}

prepare_media_archive() {
  # Inspect actual tar member names/types, not line-oriented `tar -tv` output.
  # Old backups contain the deployment-only current link. Drop that exact link
  # without following it; every other link/special node still fails closed.
  command -v python3 >/dev/null 2>&1 || die "python3 is required to validate media archives"
  python3 - "$1" "$2" <<'PYMEDIA'
import copy
import sys
import tarfile

current = 'userdata/storage/apps/gaeru/current'
with tarfile.open(sys.argv[1], 'r:gz') as source:
    entries = []
    seen = set()
    for member in source:
        if (getattr(member, 'sparse', None) is not None or
                any(key.startswith('GNU.sparse.') for key in member.pax_headers)):
            raise ValueError('Sparse archive members are not supported')
        name = member.name.rstrip('/')
        while name.startswith('./'):
            name = name[2:]
        if (not name or name.startswith('/') or '\\' in name or
                any(part in ('', '.', '..') for part in name.split('/'))):
            raise ValueError('Unsafe archive path: ' + repr(member.name))
        if name in seen:
            raise ValueError('Duplicate archive path: ' + repr(name))
        seen.add(name)
        if name == current and member.issym():
            continue
        if name == current or name.startswith(current + '/'):
            raise ValueError('Invalid runtime current entry: ' + repr(name))
        for runtime in ('node_modules', '.git'):
            reserved = 'userdata/storage/apps/gaeru/' + runtime
            if name == reserved or name.startswith(reserved + '/'):
                raise ValueError('Excluded runtime/metadata entry: ' + repr(name))
        if not (member.isfile() or member.isdir()):
            raise ValueError('Unsafe link or special archive member: ' + repr(name))
        safe = copy.copy(member)
        safe.name = name
        safe.mode &= 0o777
        # Never forward PAX/GNU metadata that another tar implementation could
        # interpret as an alternate extraction name or sparse-file layout.
        safe.pax_headers = {}
        safe.type = tarfile.REGTYPE if member.isfile() else tarfile.DIRTYPE
        safe.linkname = ''
        entries.append((member, safe))
    with tarfile.open(sys.argv[2], 'w:gz') as target:
        for original, safe in entries:
            stream = source.extractfile(original) if original.isfile() else None
            try:
                target.addfile(safe, stream)
            finally:
                if stream is not None:
                    stream.close()
PYMEDIA
}

install_media_dependencies() {
  local stage_dir="$1" active="$2"
  [ ! -L "$active" ] || die "Refusing symlink node_modules target: $active"
  [ ! -e "$active" ] || [ -d "$active" ] || die "Refusing non-directory node_modules target: $active"
  NM_ACTIVE="$active"
  NM_RECOVERY=$(mktemp -d "$(dirname "$active")/.gaeru-deps-recovery.XXXXXX")
  chmod 700 "$NM_RECOVERY"
  NM_HAD_OLD=0
  [ ! -e "$active" ] || NM_HAD_OLD=1
  # Set before either rename so EXIT/TERM can use filesystem state even when a
  # signal arrives immediately after mv returns but before the next assignment.
  NM_SWAP_PENDING=1
  if [ "$NM_HAD_OLD" -eq 1 ]; then
    mv -- "$active" "$NM_RECOVERY/previous"
  fi
  mv -- "$stage_dir/node_modules" "$active"
}

create_media_tmp_dir() {
  local device rest base
  [ -r /proc/swaps ] || die "Cannot verify swap before staging decrypted media."
  while read -r device rest; do
    [ -n "$device" ] && [ "$device" != Filename ] || continue
    base="${device##*/}"
    [[ "$base" =~ ^zram[0-9]+$ ]] && [ -d "/sys/block/$base" ] ||
      die "Disk-backed swap is active. Disable it before staging decrypted media."
    if [ -e "/sys/block/$base/backing_dev" ]; then
      [ "$(<"/sys/block/$base/backing_dev")" = none ] ||
        die "ZRAM uses a backing device. Disable writeback before staging decrypted media."
    fi
  done < /proc/swaps
  for base in /dev/shm /run; do
    if [ -d "$base" ] && [ ! -L "$base" ] && [ "$(stat -f -c %T "$base")" = tmpfs ]; then
      mktemp -d "${base}/.gaeru-restore-media.XXXXXX"
      return
    fi
  done
  die "No verified tmpfs is available for decrypted media staging."
}

restore_media_code() {
  local raw_input="${1:-}"
  if [ -z "$raw_input" ]; then
    raw_input=$(ls -1t "$MEDIA_DIR"/gaeru-media-config-*.tar.gz.gpg 2>/dev/null | head -n 1 || true)
  fi
  [ -n "$raw_input" ] || die "Specify Media/Config archive (.tar.gz or .tar.gz.gpg)"
  [ -s "${raw_input}.sig" ] || die "Missing mandatory detached backup signature: ${raw_input}.sig"

  RESTORE_MODE="media-code"
  local tmp_dir
  tmp_dir=$(create_media_tmp_dir)
  chmod 700 "$tmp_dir"
  GAERU_TMP_CLEANUP_DIRS+=("$tmp_dir")
  [ -f "$SOURCE_RECOVERY_HELPER" ] && [ ! -L "$SOURCE_RECOVERY_HELPER" ] || die "Missing trusted source recovery helper; install gaeru-source-recovery.sh beside this script."
  # Restoring /usr/local/sbin must not replace the helper executing this recovery.
  cp -- "$SOURCE_RECOVERY_HELPER" "$tmp_dir/source-recovery.sh"
  SOURCE_RECOVERY_HELPER="$tmp_dir/source-recovery.sh"
  local tmp_plain="${tmp_dir}/restore-media.tar.gz"
  GAERU_TMP_CLEANUP_FILES+=("$tmp_plain")
  local archive
  archive=$(prepare_restore_input "$raw_input" "$tmp_plain")

  acquire_deploy_lock
  say "Testing archive integrity: $archive"
  gzip -t "$archive"
  local safe_archive="${tmp_dir}/validated-media.tar.gz"
  prepare_media_archive "$archive" "$safe_archive"
  archive="$safe_archive"
  # Validate every tracked blob, Git tree and commit before service shutdown or
  # live writes. Never overlay old code onto a newer checkout/.git directory.
  SOURCE_ACTIVE=/userdata/storage/apps/gaeru
  assert_restore_source_parent "$SOURCE_ACTIVE"
  [ ! -L "$SOURCE_ACTIVE" ] || die "Refusing symlink application root"
  [ "$(realpath -m "$(dirname "$SOURCE_ACTIVE")")" = "$(dirname "$SOURCE_ACTIVE")" ] || die "Refusing redirected application parent"
  SOURCE_STAGE=$(mktemp -d /userdata/storage/apps/.gaeru-source-stage.XXXXXX)
  local config_archive="${tmp_dir}/validated-config.tar.gz" expected_sha
  expected_sha=$(bash "$SOURCE_RECOVERY_HELPER" stage "$archive" "$SOURCE_STAGE" "$config_archive")
  # Resolve/install dependencies before stopping the app. npm failure leaves
  # the running release untouched; staging contains no archived Git metadata.
  /usr/local/sbin/ubuntu-mount.sh
  local chroot_dir lock_sha="" stage_dir=""
  chroot_dir=$(resolve_chroot)
  lock_sha=$(sha256sum "$SOURCE_STAGE/package-lock.json" | awk '{print $1}')
  # Restore can target older releases or an incomplete installation. Stage a new
  # production-only tree rather than trusting the dependency tree being replaced.
  stage_dir=$(mktemp -d /userdata/storage/apps/.gaeru-npm-stage.XXXXXX)
  GAERU_TMP_CLEANUP_DIRS+=("$stage_dir")
  cp "$SOURCE_STAGE/package.json" "$SOURCE_STAGE/package-lock.json" "$stage_dir/"
  : > "$stage_dir/.npm-global-empty"
  chown -R 33:33 "$stage_dir"
  local chroot_stage="${stage_dir#/userdata}"
  say "Staging ARM64 Node.js production dependencies (npm ci --omit=dev) matching package-lock.json..."
  env -u LD_PRELOAD chroot "$chroot_dir" runuser -u www-data -- /usr/bin/env -i LANG=C.UTF-8 HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
    bash -euo pipefail -c 'cd "$1" && npm ci --omit=dev --ignore-scripts --userconfig=/dev/null --globalconfig="$1/.npm-global-empty" --no-audit --no-fund && node -e "require(\"express\"); require(\"pg\");"' _ "$chroot_stage"
  printf '%s\n' "$lock_sha" > "$stage_dir/node_modules/.gaeru-lock-sha256"
  mv -- "$stage_dir/node_modules" "$SOURCE_STAGE/node_modules"
  chown -h -R root:33 "$SOURCE_STAGE/node_modules"
  find -P "$SOURCE_STAGE/node_modules" -type d -exec chmod u+rwx,g+rx,go-w,o-rwx {} +
  find -P "$SOURCE_STAGE/node_modules" -type f -exec chmod u+rw,g+r,go-w,o-rwx {} +
  bash "$SOURCE_RECOVERY_HELPER" verify "$SOURCE_STAGE" "$expected_sha"
  bash "$SOURCE_RECOVERY_HELPER" validate-config-targets "$config_archive" /
  if initctl status node-app APP=gaeru 2>/dev/null | grep -q 'start/running'; then
    RESTART_ON_EXIT=1
  fi
  stop_gaeru_app
  MEDIA_MUTATION_STARTED=1
  say "Restoring validated external configurations and switching exact source release $expected_sha..."
  bash "$SOURCE_RECOVERY_HELPER" install-configs "$config_archive" /
  SOURCE_STAGE_ID=$(stat -c '%d:%i' "$SOURCE_STAGE")
  SOURCE_SWAP_PENDING=1
  bash "$SOURCE_RECOVERY_HELPER" exchange "$SOURCE_STAGE" "$SOURCE_ACTIVE"
  bash "$SOURCE_RECOVERY_HELPER" verify "$SOURCE_ACTIVE" "$expected_sha"
  env -u LD_PRELOAD chroot "$chroot_dir" runuser -u www-data -- /usr/bin/env -u LANGUAGE PATH=/usr/local/bin:/usr/bin:/bin \
    bash -euo pipefail -c "cd /storage/apps/gaeru && node -e \"require('./src/config'); require('express'); require('pg');\""
  start_gaeru_app
  bash "$SOURCE_RECOVERY_HELPER" verify "$SOURCE_ACTIVE" "$expected_sha"
  RESTART_ON_EXIT=0
  SOURCE_SWAP_PENDING=0
  NM_SWAP_PENDING=0
  [ -z "$NM_RECOVERY" ] || rm -rf -- "$NM_RECOVERY"
  cleanup_deploy_lock
  say "Media + Codebase + System Configs restored cleanly at verified Git commit $expected_sha."
}

case "${1:---help}" in
  --verify|--verify-only) verify_all ;;
  --pull-from-gdrive) pull_from_gdrive ;;
  --restore-db) shift; restore_db "${1:-}" ;;
  --restore-media-code) shift; restore_media_code "${1:-}" ;;
  *) usage; exit 1 ;;
esac
