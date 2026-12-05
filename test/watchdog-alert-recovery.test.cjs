'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');
const health = fs.readFileSync(path.join(root, 'infra/mi6/sbin/gaeru-healthcheck.sh'), 'utf8');
const watchdog = fs.readFileSync(path.join(root, 'scripts/network_watchdog.sh'), 'utf8');
const linux = { skip: process.platform !== 'linux' ? 'Linux flock and Bash fixtures required' : false };
function bash(t, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-alert-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync('bash', ['-s', '--', dir], { input: 'set -eu\nFIXTURE="$1"\ncd "$FIXTURE"\n' + source, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}
function fn(source, name) {
  const found = source.match(new RegExp('^' + name + '\\(\\) \\{[\\s\\S]*?^\\}', 'm'));
  assert.ok(found, name + ' helper exists');
  return found[0];
}
const setup = health.slice(health.indexOf('send_alert_webhook()'), health.lastIndexOf('\ncase "${1:---once}"')) + `
LOG="$FIXTURE/health.log"; EVENTLOG="$FIXTURE/events.log"; STATEFILE="$FIXTURE/observed"
ALERT_OUTBOX_DIR="$FIXTURE/outbox"; ALERT_TS_FILE="$ALERT_OUTBOX_DIR/last-send-ts"
ALERT_WEBHOOK_URL=https://fixture.invalid/alert; ALERT_COOLDOWN_SEC=300; ALERT_RETRY_SEC=5; WEBHOOK_HTTP=200
GAERU_HEALTH_QUIET=1; NOW=1000; HEALTH=503; ONLINE=0
date() { if [ "$1" = +%s ]; then printf '%s\n' "$NOW"; else command date "$@"; fi; }
is_release_operation_active() { return 1; }
has_job() { return 0; }; has_any_port() { return 0; }; is_service_disabled() { return 1; }
pgrep() { return 0; }; logger() { return 0; }
curl() {
  case "$*" in
    *'-X POST'*) printf 'attempt\n' >> "$FIXTURE/attempts"; [ "$ONLINE" = 1 ] || return 7
      if [ "$WEBHOOK_HTTP" = 200 ]; then printf '%s\n' "$*" >> "$FIXTURE/delivered"; fi
      printf '%s' "$WEBHOOK_HTTP"; return 0 ;;
    *) printf '%s' "$HEALTH" ;;
  esac
}
`;
test('network watchdog permits absent and idle lock, but suppresses held and uncheckable lock', linux, t => {
  bash(t, fn(watchdog, 'is_release_operation_active') + '\n' + fn(watchdog, 'ensure_upstart').replaceAll('/etc/init/', '$FIXTURE/init/') + `
mkdir init; touch init/cron.conf; LOG_FILE="$FIXTURE/watchdog.log"
log() { :; }
run_t() { shift; if [ "$1" = initctl ]; then printf 'cron stop/waiting'; else printf 'start\n' >> "$FIXTURE/starts"; fi; }
eval "$(declare -f is_release_operation_active | sed '1s/is_release_operation_active/is_release_operation_active_real/')"
is_release_operation_active() { is_release_operation_active_real "$FIXTURE/deploy.lock"; }
ensure_upstart cron; test "$(wc -l < starts)" = 1
touch deploy.lock; ensure_upstart cron; test "$(wc -l < starts)" = 2; test -f deploy.lock
exec 9>deploy.lock; flock -x 9
ensure_upstart cron; test "$(wc -l < starts)" = 2
flock -u 9; exec 9>&-
command() { if [ "$*" = '-v flock' ]; then return 1; fi; builtin command "$@"; }
ensure_upstart cron; test "$(wc -l < starts)" = 2
`);
  assert.equal((watchdog.match(/is_release_operation_active/g) || []).length, 4, 'all three recovery branches use the held-lock helper');
  assert.doesNotMatch(watchdog, /\[ !? ?-e \/run\/gaeru-deploy\.lock \]/);
});
test('failed alert remains pending, respects retry delay and survives process state reset', linux, t => {
  bash(t, setup + `
check_once; test "$(cat "$STATEFILE")" = ALERT; test "$(wc -l < attempts)" = 1; test ! -e delivered
ONLINE=1; NOW=1001; check_once; test "$(wc -l < attempts)" = 1
# Start another shell process with no volatile observed state and the same durable outbox.
rm "$STATEFILE"; NOW=1005
export FIXTURE LOG EVENTLOG STATEFILE ALERT_OUTBOX_DIR ALERT_TS_FILE ALERT_WEBHOOK_URL ALERT_COOLDOWN_SEC ALERT_RETRY_SEC GAERU_HEALTH_QUIET NOW HEALTH ONLINE WEBHOOK_HTTP
export -f check_once queue_alert_webhook send_alert_webhook is_release_operation_active has_job has_any_port is_service_disabled pgrep logger curl date
bash -c 'check_once'
test "$(wc -l < attempts)" = 2; test "$(wc -l < delivered)" = 1
NOW=1010; check_once; test "$(wc -l < delivered)" = 1
test ! -s "$ALERT_OUTBOX_DIR/pending"
`);
});
test('cooldown retains new incident and recovery in order without false acknowledgement', linux, t => {
  bash(t, setup + `
ONLINE=1; check_once
HEALTH=200; NOW=1001; check_once
HEALTH=503; NOW=1002; check_once
test "$(wc -l < delivered)" = 2; test -s "$ALERT_OUTBOX_DIR/pending"
HEALTH=200; NOW=1003; check_once; test "$(wc -l < delivered)" = 2
NOW=1301; check_once
test "$(wc -l < delivered)" = 4; test ! -s "$ALERT_OUTBOX_DIR/pending"
sed -n 3p delivered | grep -q '"status":"ALERT"'
sed -n 4p delivered | grep -q '"status":"OK"'
`);
});
test('failed recovery notification is retried; backoff bounds requests during sustained outage', linux, t => {
  bash(t, setup + `
ONLINE=1; check_once
ONLINE=0; HEALTH=200; NOW=1001; check_once; test "$(wc -l < attempts)" = 2
NOW=1006; check_once; test "$(wc -l < attempts)" = 3
NOW=1007; check_once; test "$(wc -l < attempts)" = 3
ONLINE=1; NOW=1016; check_once; test "$(wc -l < delivered)" = 2
tail -n1 delivered | grep -q '"status":"OK"'; test ! -s "$ALERT_OUTBOX_DIR/pending"
`);
});
test('disabled webhook keeps health observations without creating a pending queue', linux, t => {
  bash(t, setup + `
ALERT_WEBHOOK_URL=''; check_once; test "$(cat "$STATEFILE")" = ALERT
test ! -e attempts; test ! -e "$ALERT_OUTBOX_DIR"
`);
});
test('a redirect response does not acknowledge or discard the notification', linux, t => {
  bash(t, setup + `
ONLINE=1; WEBHOOK_HTTP=302; check_once
test ! -e delivered; test -s "$ALERT_OUTBOX_DIR/pending"
WEBHOOK_HTTP=200; NOW=1005; check_once
test "$(wc -l < delivered)" = 1; test ! -s "$ALERT_OUTBOX_DIR/pending"
`);
});
