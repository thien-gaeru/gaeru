#!/bin/bash
# Real Linux DAC proof. Run on the host that will perform deployment tar copies:
# bash test/fixtures/ops-deployment-native-proof.sh scripts/mi6-release-lifecycle.sh
# Every operated path is inside one fresh private /var/tmp fixture.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Requires Linux root' >&2; exit 1; }
[ "$(id -u www-data)" = 33 ] || { echo 'Requires runtime www-data UID 33' >&2; exit 1; }
command -v runuser >/dev/null
HELPER=$(realpath -- "${1:?Pass the lifecycle helper path}")
FIXTURE_ROOT=$(mktemp -d /var/tmp/gaeru-deployment-dac.XXXXXX)
cleanup() {
  case "$FIXTURE_ROOT" in /var/tmp/gaeru-deployment-dac.*) ;; *) return 1 ;; esac
  [ ! -L "$FIXTURE_ROOT" ] && [ "$(realpath -- "$FIXTURE_ROOT")" = "$FIXTURE_ROOT" ] || return 1
  rm -rf -- "$FIXTURE_ROOT"
}
trap cleanup EXIT
# Remap the helper's one literal storage-anchor allowlist to this fixture.
# Ownership checks and every managed-directory operation remain unchanged.
source <(tr -d '\r' < "$HELPER" | sed "s@/storage|/userdata/storage)@$FIXTURE_ROOT/storage)@")
eval "$(declare -f gaeru_assert_external_directory | sed '1s/gaeru_assert_external_directory/gaeru_assert_external_directory_real/')"
gaeru_assert_external_directory() {
  # /var/tmp is sticky and its fixture child belongs to root. UID 33 cannot
  # replace that child. Every other ancestor uses the real helper assertion.
  if [ "$1" = /var/tmp ]; then
    [ "$(stat -c '%u %a' /var/tmp)" = '0 1777' ]
  else gaeru_assert_external_directory_real "$1"; fi
}
APP_DIR="$FIXTURE_ROOT/storage/apps/gaeru"
RELEASES_ROOT="$FIXTURE_ROOT/storage/releases"
FROM="$RELEASES_ROOT/target"
LIST="$FIXTURE_ROOT/files"
mkdir -p "$APP_DIR"/{src/deep,.git,media,logs,node_modules} "$FROM/src/deep" "$FIXTURE_ROOT/storage/apps/sibling"
printf previous > "$APP_DIR/src/deep/app.js"
printf metadata > "$APP_DIR/.git/config"
printf published > "$FROM/src/deep/app.js"
printf 'src/deep/app.js\n' > "$LIST"
for runtime in .env app.env media/keep logs/keep node_modules/keep; do printf runtime > "$APP_DIR/$runtime"; done
printf sibling > "$FIXTURE_ROOT/storage/apps/sibling/keep"
chown 32011:32011 "$FIXTURE_ROOT/storage"
chown 33:33 "$FIXTURE_ROOT/storage/apps"
chown -R 33:33 "$APP_DIR/src" "$APP_DIR/.git" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" "$APP_DIR/.env" "$APP_DIR/app.env" "$FIXTURE_ROOT/storage/apps/sibling"
chmod -R 0777 "$APP_DIR/src" "$APP_DIR/.git" "$FROM/src"
chmod 0660 "$APP_DIR/.env" "$APP_DIR/app.env"
chmod 0755 "$FIXTURE_ROOT" "$FIXTURE_ROOT/storage" "$FIXTURE_ROOT/storage/apps"
before=$(stat -c '%u:%g:%a' "$APP_DIR/.env" "$APP_DIR/app.env" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" "$FIXTURE_ROOT/storage/apps/sibling" "$FIXTURE_ROOT/storage")

# Reproduce Windows metadata with unsafe permissions, then use the deployment
# extraction flags. No Git process may read staged metadata before normalization.
mkdir -p "$FIXTURE_ROOT/archive-input/.git" "$RELEASES_ROOT/stage"
printf staged-metadata > "$FIXTURE_ROOT/archive-input/.git/config"
chmod -R 0777 "$FIXTURE_ROOT/archive-input/.git"
chmod 0700 "$RELEASES_ROOT/stage"
tar -cf "$FIXTURE_ROOT/metadata.tar" -C "$FIXTURE_ROOT/archive-input" .git
(umask 077; tar --no-same-owner --no-same-permissions -xf "$FIXTURE_ROOT/metadata.tar" -C "$RELEASES_ROOT/stage")
for entry in "$RELEASES_ROOT/stage/.git" "$RELEASES_ROOT/stage/.git/config"; do
  mode=$(stat -c %a "$entry")
  (( (8#$mode & 0022) == 0 ))
done
gaeru_secure_tree "$RELEASES_ROOT/stage"
if runuser -u www-data -- sh -c 'printf attack >> "$1/.git/config"' _ "$RELEASES_ROOT/stage" 2>/dev/null; then exit 90; fi
echo 'PASS: extracted Windows metadata is never group/other writable; staged Git metadata denies runtime writes'

gaeru_secure_tree "$APP_DIR/.git"
tar() {
  if runuser -u www-data -- sh -c 'mv "$1/src" "$1/src-attack"' _ "$APP_DIR" 2>/dev/null; then return 91; fi
  if runuser -u www-data -- sh -c 'mv "$1/src/deep" "$1/src/deep-attack"' _ "$APP_DIR" 2>/dev/null; then return 92; fi
  if runuser -u www-data -- sh -c 'printf attack >> "$1/.git/config"' _ "$APP_DIR" 2>/dev/null; then return 93; fi
  if runuser -u www-data -- sh -c 'mv "$1/src" "$1/src-attack"' _ "$FROM" 2>/dev/null; then return 94; fi
  command tar "$@"
}
gaeru_copy_files "$FROM" "$APP_DIR" "$LIST"
echo 'PASS: runtime source/destination renames and Git-config writes fail while privileged tar is running'
after=$(stat -c '%u:%g:%a' "$APP_DIR/.env" "$APP_DIR/app.env" "$APP_DIR/media" "$APP_DIR/logs" "$APP_DIR/node_modules" "$FIXTURE_ROOT/storage/apps/sibling" "$FIXTURE_ROOT/storage")
[ "$before" = "$after" ]
runuser -u www-data -- sh -c 'for item in .env app.env media/keep logs/keep node_modules/keep; do printf writable >> "$1/$item" || exit 1; done' _ "$APP_DIR"
[ "$(stat -c %u "$FIXTURE_ROOT/storage/apps")" = 0 ]
[ "$(stat -c %u "$APP_DIR/src/deep")" = 0 ]
[ "$(cat "$APP_DIR/src/deep/app.js")" = published ]
echo 'PASS: runtime data remains writable with identical owner/mode; storage owner and sibling app remain unchanged'
