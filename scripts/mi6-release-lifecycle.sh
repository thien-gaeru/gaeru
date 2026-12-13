#!/bin/bash
# Embedded by the PowerShell entry points; do not load this from an older release.
# Every recovery operation checks its own result: EXIT handlers disable implicit errexit.

GAERU_MUTATED=0
GAERU_COMMITTED=0
GAERU_DEPS_MOVED=0
GAERU_RECOVERY_DIR=""
GAERU_STAGE=""
GAERU_LOCKED=0
NODE_CONF_PATH="/etc/init/node-app.conf"
# Mi6's device administrator owns the storage mount; it is a trusted publisher,
# distinct from the web runtime UID 33. Do not transfer ownership of that mount.
GAERU_STORAGE_ADMIN_UID=32011
declare -A GAERU_SECURED_DIRECTORIES=()

gaeru_child_path() {
  local parent candidate
  parent=$(realpath -m -- "$1") || return 1
  candidate=$(realpath -m -- "$2") || return 1
  case "$candidate" in "$parent"/*) [ "$candidate" != "$parent" ] ;; *) return 1 ;; esac
}

# Resolve only Mi6's known storage alias. A nested symlink is never a deployment
# path, even when its target happens to remain inside the deployment tree.
gaeru_deploy_path() {
  local requested="$1" canonical expected
  case "$requested" in /*) ;; *) return 1 ;; esac
  case "$requested/" in *'/../'*|*'/./'*|*'//'*) return 1 ;; esac
  canonical=$(realpath -m -- "$requested") || return 1
  if [ "$canonical" != "$requested" ]; then
    case "$requested" in
      /storage|/storage/*)
        [ "$(readlink -- /storage)" = /userdata/storage ] || return 1
        expected="/userdata/storage${requested#/storage}"
        [ "$canonical" = "$expected" ] || return 1
        ;;
      *) return 1 ;;
    esac
  fi
  printf '%s\n' "$canonical"
}

gaeru_assert_external_directory() {
  local directory="$1" identity owner mode trusted_owner=0
  [ -d "$directory" ] && [ ! -L "$directory" ] || return 1
  identity=$(stat -c '%u %a' -- "$directory") || return 1
  read -r owner mode <<< "$identity"
  case "$directory" in /storage|/userdata/storage) trusted_owner="$GAERU_STORAGE_ADMIN_UID" ;; esac
  { [ "$owner" = 0 ] || [ "$owner" = "$trusted_owner" ]; } && (( (8#$mode & 0022) == 0 )) || {
    echo "ERROR: Deployment ancestor must have a trusted owner and no group/other write: $directory" >&2
    return 1
  }
}

gaeru_initialize_deploy_paths() {
  if [ "${GAERU_PATH_APP_INPUT:-}" = "$APP_DIR" ] && [ "${GAERU_PATH_RELEASES_INPUT:-}" = "$RELEASES_ROOT" ]; then return 0; fi
  GAERU_PATH_APP=$(gaeru_deploy_path "$APP_DIR") || return 1
  GAERU_PATH_RELEASES=$(gaeru_deploy_path "$RELEASES_ROOT") || return 1
  GAERU_PATH_APP_INPUT="$APP_DIR"
  GAERU_PATH_RELEASES_INPUT="$RELEASES_ROOT"
  GAERU_SECURED_DIRECTORIES=()
}

# Secure from the filesystem root down. A directory's name is pinned by its
# already-protected parent before chown/chmod or child creation can follow it.
# Outside the two deployment roots and their application container we only assert permissions;
# operating-system directories and other applications are never normalized.
gaeru_secure_directory() {
  local directory="$1" app app_parent releases current=/ part managed=0
  local -a parts
  gaeru_initialize_deploy_paths || return 1
  app="$GAERU_PATH_APP"
  app_parent="${app%/*}"
  releases="$GAERU_PATH_RELEASES"
  case "$directory/" in /*) ;; *) return 1 ;; esac
  case "$directory/" in *'/../'*|*'/./'*|*'//'*) return 1 ;; esac
  # The only substituted prefix is a root-owned alias verified above. Every
  # following component is inspected after its parent is protected below.
  if [ "$APP_DIR" != "$app" ] || [ "$RELEASES_ROOT" != "$releases" ]; then
    case "$directory" in /storage|/storage/*) directory="/userdata/storage${directory#/storage}" ;; esac
  fi
  case "$directory/" in "$app_parent/"|"$app/"*|"$releases/"*) ;; *) return 1 ;; esac
  [ "${GAERU_SECURED_DIRECTORIES[$directory]:-}" != 1 ] || return 0
  gaeru_assert_external_directory / || return 1
  IFS=/ read -r -a parts <<< "${directory#/}"
  for part in "${parts[@]}"; do
    current="${current%/}/$part"
    if [ "$current" = "$app_parent" ] || [ "$current" = "$releases" ]; then managed=1; fi
    [ "${GAERU_SECURED_DIRECTORIES[$current]:-}" != 1 ] || continue
    if [ "$managed" -eq 0 ]; then
      gaeru_assert_external_directory "$current" || return 1
    else
      [ ! -L "$current" ] || return 1
      if [ ! -e "$current" ]; then mkdir -- "$current" || return 1; fi
      [ -d "$current" ] || return 1
      chown root:www-data "$current" || return 1
      if [ "$current" = "$app_parent" ]; then
        # Other applications still need their existing traversal access.
        chmod u+rwx,g+rx,go-w "$current" || return 1
      else
        chmod u+rwx,g+rx,go-w,o-rwx "$current" || return 1
      fi
    fi
    # Only this publisher removes protected directories. Source parents remain
    # pinned for the whole locked transaction; .git is replaced, so never cache it.
    case "$current/" in */.git/*) ;; *) GAERU_SECURED_DIRECTORIES[$current]=1 ;; esac
  done
}

gaeru_secure_regular_files() {
  local filename counts count
  [ "$#" -gt 0 ] || return 0
  for filename in "$@"; do [ -f "$filename" ] && [ ! -L "$filename" ] || return 1; done
  # A writable runtime hardlink must not share a metadata/source inode.
  counts=$(stat -c %h -- "$@") || return 1
  while IFS= read -r count; do [ "$count" = 1 ] || return 1; done <<< "$counts"
  chown root:www-data "$@" || return 1
  chmod u+rw,g+rX,go-w,o-rwx,u-s,g-s "$@" || return 1
}

gaeru_secure_tree_children() {
  local directory="$1" entry
  local -a files=()
  # The directory is already protected. Its children cannot be renamed by the
  # runtime while each child directory is secured before it is enumerated.
  for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
    [ -e "$entry" ] || { [ ! -L "$entry" ] || return 1; continue; }
    [ ! -L "$entry" ] || return 1
    if [ -d "$entry" ]; then
      chown root:www-data "$entry" || return 1
      chmod u+rwx,g+rx,go-w,o-rwx "$entry" || return 1
      gaeru_secure_tree_children "$entry" || return 1
    else
      files+=("$entry")
      if [ "${#files[@]}" -ge 128 ]; then gaeru_secure_regular_files "${files[@]}" || return 1; files=(); fi
    fi
  done
  [ -z "${files[*]:-}" ] || gaeru_secure_regular_files "${files[@]}" || return 1
}

gaeru_secure_tree() {
  gaeru_secure_directory "$1" || return 1
  gaeru_secure_tree_children "$1" || return 1
}

gaeru_remove_private_dir() {
  [ -n "${1:-}" ] || return 0
  gaeru_child_path "$RELEASES_ROOT" "$1" || return 1
  [ ! -L "$1" ] || return 1
  rm -rf -- "$1" || return 1
}

gaeru_lock() {
  [ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] || return 1
  [ -d "$RELEASES_ROOT" ] && [ ! -L "$RELEASES_ROOT" ] || return 1
  gaeru_secure_directory "$APP_DIR" || return 1
  gaeru_secure_directory "$RELEASES_ROOT" || return 1
  command -v flock >/dev/null 2>&1 || { echo 'ERROR: flock is required' >&2; return 1; }
  exec 9>"$DEPLOY_LOCK" || return 1
  flock -n 9 || { echo 'ERROR: Another release operation holds the deployment lock' >&2; return 1; }
  GAERU_LOCKED=1
  # Keep the inode: unlinking an advisory lock allows a second independent lock.
  printf '%s\n' "$$" >&9 || return 1
}

gaeru_validate_file_list() {
  local name
  while IFS= read -r name; do
    case "$name" in
      ''|/*|.|./*|*/./*|*/.|*//*|..|../*|*/../*|*/..|.git|.git/*|node_modules|node_modules/*|media|media/*|logs|logs/*|backups|backups/*|current|current/*|.env|app.env|.local-data|.local-data/*)
        echo "ERROR: Unsafe or runtime-owned release path: $name" >&2; return 1 ;;
    esac
  done < "$1"
}

gaeru_real_parents() {
  local base="$1" name="$2"
  if [ "$name" != "${name%/*}" ]; then
    gaeru_secure_directory "$base/${name%/*}" || return 1
  else
    gaeru_secure_directory "$base" || return 1
  fi
}

gaeru_copy_files() {
  local from="$1" to="$2" list="$3" name
  local -a files=()
  gaeru_validate_file_list "$list" || return 1
  while IFS= read -r name; do
    gaeru_real_parents "$from" "$name" && gaeru_real_parents "$to" "$name" || return 1
    files+=("$from/$name")
    if [ "${#files[@]}" -ge 128 ]; then gaeru_secure_regular_files "${files[@]}" || return 1; files=(); fi
    [ ! -L "$to/$name" ] && [ ! -d "$to/$name" ] || return 1
  done < "$list"
  [ -z "${files[*]:-}" ] || gaeru_secure_regular_files "${files[@]}" || return 1
  (set -o pipefail; tr '\n' '\0' < "$list" | tar -C "$from" --null --no-recursion -T - -cf - | tar --no-same-owner --unlink-first -C "$to" -xf -) || return 1
  files=()
  while IFS= read -r name; do
    files+=("$to/$name")
    if [ "${#files[@]}" -ge 128 ]; then gaeru_secure_regular_files "${files[@]}" || return 1; files=(); fi
  done < "$list"
  [ -z "${files[*]:-}" ] || gaeru_secure_regular_files "${files[@]}" || return 1
}

gaeru_delete_difference() {
  local remove_list="$1" keep_list="$2" name
  gaeru_validate_file_list "$remove_list" && gaeru_validate_file_list "$keep_list" || return 1
  comm -23 "$remove_list" "$keep_list" > "$GAERU_RECOVERY_DIR/remove-list" || return 1
  while IFS= read -r name; do
    gaeru_real_parents "$APP_DIR" "$name" || return 1
    [ ! -d "$APP_DIR/$name" ] || return 1
    rm -f -- "$APP_DIR/$name" || return 1
  done < "$GAERU_RECOVERY_DIR/remove-list"
}

gaeru_git_identity() {
  local directory="$1" expected="$2" actual
  [ -d "$directory/.git" ] && [ ! -L "$directory/.git" ] || return 1
  gaeru_secure_tree "$directory/.git" || return 1
  actual=$(git -c core.fsmonitor=false -C "$directory" rev-parse HEAD) || return 1
  [ "$actual" = "$expected" ] || return 1
  git -c core.fsmonitor=false -C "$directory" diff --quiet HEAD -- || return 1
}

gaeru_run_node() {
  if command -v node >/dev/null 2>&1; then node "$@"; else env -u LD_PRELOAD chroot /storage/ubuntu /usr/local/bin/node "$@"; fi
}

gaeru_validate_dependencies() {
  local directory="$1" expected="$2" stamp
  local lockfile="${3:-$(dirname "$directory")/package-lock.json}"
  [ -d "$directory" ] && [ ! -L "$directory" ] || return 1
  [ -f "$directory/.gaeru-lock-sha256" ] && [ ! -L "$directory/.gaeru-lock-sha256" ] || return 1
  stamp=$(cat "$directory/.gaeru-lock-sha256") || return 1
  [ "$stamp" = "$expected" ] || return 1
  [ "$(sha256sum "$lockfile" | awk '{print $1}')" = "$expected" ] || return 1
  env -u LD_PRELOAD chroot /storage/ubuntu runuser -u www-data -- /usr/bin/env -u LANGUAGE -u NODE_OPTIONS -u NODE_PATH HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
    node - "$directory" "$lockfile" <<'GAERU_DEPENDENCY_CHECK'
const fs = require('node:fs');
const path = require('node:path');
const [root, lockfile] = process.argv.slice(2);
const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
if (lock.lockfileVersion !== 3 || !lock.packages?.['']) throw Error('Unsupported dependency lockfile');
const installed = new Set();
function checkPackage(directory, key) {
  const expected = Object.hasOwn(lock.packages, key) && lock.packages[key];
  if (!expected || expected.dev || expected.link) throw Error(`Unexpected production dependency: ${key}`);
  const manifestPath = path.join(directory, 'package.json');
  if (!fs.lstatSync(manifestPath).isFile()) throw Error(`Invalid manifest: ${key}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const name = expected.name || key.split('node_modules/').at(-1);
  if (manifest.name !== name || manifest.version !== expected.version) throw Error(`Lockfile mismatch: ${key}`);
  installed.add(key);
  const nested = path.join(directory, 'node_modules');
  if (fs.existsSync(nested)) {
    if (!fs.lstatSync(nested).isDirectory()) throw Error(`Invalid dependency directory: ${key}`);
    checkModules(nested, `${key}/node_modules`);
  }
}
function checkModules(directory, prefix) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    if (item.name === '.bin' || item.name === '.package-lock.json' || item.name === '.gaeru-lock-sha256') continue;
    if (!item.isDirectory()) throw Error(`Invalid module entry: ${prefix}/${item.name}`);
    const fullPath = path.join(directory, item.name);
    const key = `${prefix}/${item.name}`;
    if (!item.name.startsWith('@')) checkPackage(fullPath, key);
    else for (const member of fs.readdirSync(fullPath, { withFileTypes: true })) {
      if (!member.isDirectory()) throw Error(`Invalid module entry: ${key}/${member.name}`);
      checkPackage(path.join(fullPath, member.name), `${key}/${member.name}`);
    }
  }
}
checkModules(root, 'node_modules');
for (const [key, entry] of Object.entries(lock.packages)) {
  if (key && !entry.dev && !entry.optional && !installed.has(key)) throw Error(`Missing production dependency: ${key}`);
}
require(path.join(root, 'express'));
require(path.join(root, 'pg'));
GAERU_DEPENDENCY_CHECK
}

gaeru_assert_schema_compatibility() {
  local target="$1" label_sha="${2:-$EXPECTED_SHA}" mode="${3:-${RELOAD_MODE:-restart}}"
  local chroot_target="$1" chroot_app="$APP_DIR" chroot_release="${RELEASE_DIR:-}"
  local checkers=() candidate="" existing="" dup=0 checker=""
  case "$chroot_target" in /userdata/storage|/userdata/storage/*) chroot_target="/storage${chroot_target#/userdata/storage}" ;; esac
  case "$chroot_app" in /userdata/storage|/userdata/storage/*) chroot_app="/storage${chroot_app#/userdata/storage}" ;; esac
  case "$chroot_release" in /userdata/storage|/userdata/storage/*) chroot_release="/storage${chroot_release#/userdata/storage}" ;; esac
  if [ ! -f "$target/release-schema-contract.json" ] || [ -L "$target/release-schema-contract.json" ]; then
    echo "ERROR: Target release $label_sha is missing release-schema-contract.json; refusing schema-blind deploy/rollback" >&2
    return 1
  fi
  # Run ALL distinct available schema verifiers (active runtime, staged release, and target)
  # so a legacy target release cannot self-approve against newer schema constraints.
  if [ -f "$APP_DIR/src/schema-contract.js" ] && [ ! -L "$APP_DIR/src/schema-contract.js" ]; then
    checkers+=("$chroot_app/src/schema-contract.js")
  fi
  if [ -n "${RELEASE_DIR:-}" ] && [ -f "$RELEASE_DIR/src/schema-contract.js" ] && [ ! -L "$RELEASE_DIR/src/schema-contract.js" ]; then
    candidate="$chroot_release/src/schema-contract.js"
    dup=0
    for existing in "${checkers[@]}"; do [ "$existing" = "$candidate" ] && dup=1; done
    [ "$dup" -eq 0 ] && checkers+=("$candidate")
  fi
  if [ -f "$target/src/schema-contract.js" ] && [ ! -L "$target/src/schema-contract.js" ]; then
    candidate="$chroot_target/src/schema-contract.js"
    dup=0
    for existing in "${checkers[@]}"; do [ "$existing" = "$candidate" ] && dup=1; done
    [ "$dup" -eq 0 ] && checkers+=("$candidate")
  fi
  if [ "${#checkers[@]}" -eq 0 ]; then
    echo "ERROR: Schema contract verifier src/schema-contract.js is missing; refusing deploy/rollback" >&2
    return 1
  fi
  for checker in "${checkers[@]}"; do
    env -u LD_PRELOAD chroot /storage/ubuntu runuser -u www-data -- /usr/bin/env -u LANGUAGE -u NODE_OPTIONS -u NODE_PATH HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
      node "$checker" --release-dir "$chroot_target" --app-dir "$chroot_app" --reload-mode "$mode" || {
      echo "ERROR: Schema compatibility gate rejected release $label_sha" >&2
      return 1
    }
  done
}

gaeru_prepare_transaction() {
  local target actual
  target=$(realpath -m -- "$RELEASE_DIR") || return 1
  gaeru_child_path "$RELEASES_ROOT" "$target" || return 1
  [ -d "$target" ] && [ ! -L "$RELEASE_DIR" ] || return 1
  gaeru_git_identity "$target" "$EXPECTED_SHA" || return 1
  gaeru_secure_tree "$APP_DIR/.git" || return 1
  GAERU_PREVIOUS_SHA=$(git -c core.fsmonitor=false -C "$APP_DIR" rev-parse HEAD) || return 1
  gaeru_git_identity "$APP_DIR" "$GAERU_PREVIOUS_SHA" || return 1
  GAERU_OLD_LOCK_SHA=$(sha256sum "$APP_DIR/package-lock.json" | awk '{print $1}') || return 1
  GAERU_NEW_LOCK_SHA=$(sha256sum "$target/package-lock.json" | awk '{print $1}') || return 1
  gaeru_validate_dependencies "$APP_DIR/node_modules" "$GAERU_OLD_LOCK_SHA" || { echo 'ERROR: Existing dependencies do not match the production lock; rebuild with npm ci --omit=dev before release' >&2; return 1; }
  gaeru_assert_schema_compatibility "$target" || return 1
  if [ ! -f "$APP_DIR/release-schema-contract.json" ] || [ -L "$APP_DIR/release-schema-contract.json" ]; then
    echo "WARNING: Active release $GAERU_PREVIOUS_SHA is missing release-schema-contract.json; automatic rollback will fail closed if activation fails after DDL" >&2
    if [ "${GAERU_REQUIRE_PREVIOUS_MANIFEST:-0}" = "1" ]; then
      echo "ERROR: GAERU_REQUIRE_PREVIOUS_MANIFEST=1 rejected deploy over active release $GAERU_PREVIOUS_SHA without release-schema-contract.json" >&2
      return 1
    fi
  fi
  GAERU_RECOVERY_DIR=$(mktemp -d "$RELEASES_ROOT/.gaeru-recovery.XXXXXX") || return 1
  chmod 0700 "$GAERU_RECOVERY_DIR" || return 1
  GAERU_OLD_LIST="$GAERU_RECOVERY_DIR/old-files"
  GAERU_NEW_LIST="$GAERU_RECOVERY_DIR/new-files"
  git -c core.fsmonitor=false -C "$APP_DIR" ls-files | LC_ALL=C sort > "$GAERU_OLD_LIST" || return 1
  git -c core.fsmonitor=false -C "$target" ls-files | LC_ALL=C sort > "$GAERU_NEW_LIST" || return 1
  gaeru_validate_file_list "$GAERU_OLD_LIST" && gaeru_validate_file_list "$GAERU_NEW_LIST" || return 1
  mkdir -p "$GAERU_RECOVERY_DIR/source" || return 1
  gaeru_copy_files "$APP_DIR" "$GAERU_RECOVERY_DIR/source" "$GAERU_OLD_LIST" || return 1
  cp -a "$APP_DIR/.git" "$GAERU_RECOVERY_DIR/source/.git" || return 1
  gaeru_secure_tree "$GAERU_RECOVERY_DIR/source/.git" || return 1
  GAERU_PREVIOUS_LINK=$(readlink "$APP_DIR/current" 2>/dev/null || true)
  : > "$GAERU_RECOVERY_DIR/host-files" || return 1
  gaeru_track_host_file "$NODE_CONF_PATH" '' || return 1
  trap gaeru_release_exit EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

gaeru_stage_dependencies() {
  [ "$GAERU_OLD_LOCK_SHA" != "$GAERU_NEW_LOCK_SHA" ] || return 0
  GAERU_STAGE=$(mktemp -d "$RELEASES_ROOT/.gaeru-deps-stage.XXXXXX") || return 1
  cp -f "$RELEASE_DIR/package.json" "$RELEASE_DIR/package-lock.json" "$GAERU_STAGE/" || return 1
  chmod 0750 "$GAERU_STAGE" || return 1
  chown root:www-data "$GAERU_STAGE" || return 1
  local cache="$RELEASES_ROOT/.node_modules_cache/$GAERU_NEW_LOCK_SHA"
  if gaeru_validate_dependencies "$cache" "$GAERU_NEW_LOCK_SHA" "$RELEASE_DIR/package-lock.json"; then
    # Copy into staging, never into active node_modules or over its only backup.
    cp -a "$cache" "$GAERU_STAGE/node_modules" || return 1
  else
    chmod 0750 "$GAERU_STAGE" || return 1
    : > "$GAERU_STAGE/.npm-global-empty" || return 1
    chown -R www-data:www-data "$GAERU_STAGE" || return 1
    env -u LD_PRELOAD chroot /storage/ubuntu runuser -u www-data -- /usr/bin/env -i LANG=C.UTF-8 HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin \
      bash -euo pipefail -c 'cd "$1" && npm ci --omit=dev --ignore-scripts --userconfig=/dev/null --globalconfig="$1/.npm-global-empty" --no-audit --no-fund' _ "$GAERU_STAGE" || return 1
    printf '%s\n' "$GAERU_NEW_LOCK_SHA" > "$GAERU_STAGE/node_modules/.gaeru-lock-sha256" || return 1
  fi
  gaeru_validate_dependencies "$GAERU_STAGE/node_modules" "$GAERU_NEW_LOCK_SHA" || return 1
  [ "$(stat -c %d "$APP_DIR")" = "$(stat -c %d "$GAERU_RECOVERY_DIR")" ] || return 1
}

gaeru_host_path_allowed() {
  case "$1" in
    /etc/init/node-app.conf|/usr/local/sbin/gaeru-*.sh|/usr/local/bin/network_watchdog.sh|/usr/local/sbin/gaeru-healthcheck.sh|/usr/local/sbin/gaeru-screen.py|/usr/local/bin/hw_tune.sh|/usr/local/bin/battery_limiter.py|/userdata/storage/admin/pty_helper.py|/userdata/storage/admin/server.js|/userdata/storage/admin/public/*|/storage/gpu-ai-build/*|/storage/ubuntu/usr/local/lib/libHybrisOpenCL.so|/storage/ubuntu/usr/local/bin/gaeru-gpu-ai) return 0 ;;
    *) return 1 ;;
  esac
}

gaeru_track_host_file() {
  local destination="$1" service="${2:-}" index backup present=0 canonical expected
  gaeru_host_path_allowed "$destination" || return 1
  [ ! -L "$destination" ] || return 1
  # Mi6 has one trusted root alias. Keep its suffix exact so additional symlink
  # parents cannot redirect a host write elsewhere, even inside /userdata/storage.
  canonical=$(realpath -m -- "$destination") || return 1
  if [ "$canonical" != "$destination" ]; then
    case "$destination" in
      /storage/*)
        [ "$(realpath -m -- /storage)" = /userdata/storage ] || return 1
        expected="/userdata/storage/${destination#/storage/}"
        [ "$canonical" = "$expected" ] || return 1
        ;;
      *) return 1 ;;
    esac
  fi
  grep -Fq "|$destination|" "$GAERU_RECOVERY_DIR/host-files" && return 0
  index=$(wc -l < "$GAERU_RECOVERY_DIR/host-files") || return 1
  backup="$GAERU_RECOVERY_DIR/host-$index"
  if [ -e "$destination" ]; then [ -f "$destination" ] || return 1; cp -a "$destination" "$backup" || return 1; present=1; fi
  printf '%s|%s|%s|%s\n' "$present" "$destination" "$backup" "$service" >> "$GAERU_RECOVERY_DIR/host-files" || return 1
}

gaeru_apply_release() {
  GAERU_MUTATED=1
  gaeru_copy_files "$RELEASE_DIR" "$APP_DIR" "$GAERU_NEW_LIST" || return 1
  gaeru_delete_difference "$GAERU_OLD_LIST" "$GAERU_NEW_LIST" || return 1
  rm -rf -- "$APP_DIR/.git" || return 1
  cp -a "$RELEASE_DIR/.git" "$APP_DIR/.git" || return 1
  gaeru_secure_tree "$APP_DIR/.git" || return 1
  while IFS= read -r name; do chown -h root:www-data "$APP_DIR/$name" || return 1; done < "$GAERU_NEW_LIST"
  if [ -n "$GAERU_STAGE" ]; then
    [ ! -e "$GAERU_RECOVERY_DIR/node_modules" ] || return 1
    mv "$APP_DIR/node_modules" "$GAERU_RECOVERY_DIR/node_modules" || return 1
    GAERU_DEPS_MOVED=1
    mv "$GAERU_STAGE/node_modules" "$APP_DIR/node_modules" || return 1
  fi
  if [ -f "$RELEASE_DIR/scripts/node-app.conf" ]; then
    tr -d '\r' < "$RELEASE_DIR/scripts/node-app.conf" > "${NODE_CONF_PATH}.gaeru-new.$$" || return 1
    chmod 0644 "${NODE_CONF_PATH}.gaeru-new.$$" || return 1
    chown root:root "${NODE_CONF_PATH}.gaeru-new.$$" || return 1
    mv -f "${NODE_CONF_PATH}.gaeru-new.$$" "$NODE_CONF_PATH" || return 1
  fi
  ln -sfn "$RELEASE_DIR" "$APP_DIR/current" || return 1
  gaeru_git_identity "$APP_DIR" "$EXPECTED_SHA" || return 1
  gaeru_validate_dependencies "$APP_DIR/node_modules" "$GAERU_NEW_LOCK_SHA" || return 1
}

gaeru_verify_workers() {
  gaeru_run_node -e '
    const fs=require("fs"),[file,expected,min,rolling]=process.argv.slice(1);
    const d=JSON.parse(fs.readFileSync(file,"utf8")),w=d.workers||[];
    if(rolling==="1"&&(!(d.reloadSeq>Number(min))||d.status!=="succeeded"))process.exit(1);
    if(!d.numWorkers||w.length!==d.numWorkers||w.some(x=>!x.alive||!x.ready||x.releaseSha!==expected||!x.pid))process.exit(1);
    for(const x of w)process.kill(x.pid,0);
  ' "$APP_DIR/logs/cluster-reload-status.json" "$1" "${2:-0}" "${3:-0}" || return 1
}

gaeru_verify_ready() {
  local body code attempt
  for attempt in $(seq 1 30); do
    body=$(curl -fsS --max-time 3 http://127.0.0.1:3000/api/health 2>/dev/null) || body=''
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:3000/readyz 2>/dev/null) || code=000
    if [ "$code" = 200 ] && gaeru_verify_workers "$1" "${2:-0}" "${3:-0}" && printf '%s' "$body" | gaeru_run_node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8"));process.exit(d.status==="ok"?0:1)'; then return 0; fi
    sleep 2 || return 1
  done
  return 1
}

gaeru_restart_runtime() {
  local state
  if ! initctl stop node-app APP=gaeru; then
    state=$(initctl status node-app APP=gaeru) || return 1
    case "$state" in *stop/waiting*) ;; *) return 1 ;; esac
  fi
  rm -f -- "$APP_DIR/logs/cluster-reload-status.json" || return 1
  initctl start node-app APP=gaeru || return 1
}

gaeru_activate_release() {
  local mode="${1:-restart}" master sequence
  if [ "$mode" = hup ] && cmp -s "$GAERU_RECOVERY_DIR/source/src/cluster-master.js" "$APP_DIR/src/cluster-master.js" && cmp -s "$GAERU_RECOVERY_DIR/source/src/cluster.js" "$APP_DIR/src/cluster.js" && cmp -s "$GAERU_RECOVERY_DIR/host-0" "$NODE_CONF_PATH"; then
    master=$(pgrep -f 'node src/cluster(-master)?\.js' | head -n 1) || return 1
    [ -n "$master" ] || return 1
    sequence=$(gaeru_run_node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).reloadSeq||0)}catch{console.log(0)}' "$APP_DIR/logs/cluster-reload-status.json") || return 1
    kill -HUP "$master" || return 1
    gaeru_verify_ready "$EXPECTED_SHA" "$sequence" 1 || return 1
  else
    gaeru_restart_runtime || return 1
    gaeru_verify_ready "$EXPECTED_SHA" 0 0 || return 1
  fi
}

gaeru_restore_transaction() {
  local present destination backup service name services='' preflight_dir='' preflight_rc=0
  echo "RECOVERY: restoring $GAERU_PREVIOUS_SHA from $GAERU_RECOVERY_DIR" >&2
  if [ ! -f "$GAERU_RECOVERY_DIR/source/release-schema-contract.json" ] || [ -L "$GAERU_RECOVERY_DIR/source/release-schema-contract.json" ]; then
    echo "RECOVERY_SCHEMA_INCOMPATIBLE: Previous release $GAERU_PREVIOUS_SHA is missing release-schema-contract.json; refusing schema-blind auto-recovery" >&2
    return 1
  fi
  # Preflight previous release schema compatibility BEFORE mutating APP_DIR or node_modules.
  # Stage only manifest/schema probe files into a www-data-readable dir while keeping GAERU_RECOVERY_DIR 0700.
  preflight_dir=$(mktemp -d "$RELEASES_ROOT/.gaeru-preflight.XXXXXX") || return 1
  chmod 0750 "$preflight_dir" && chown root:www-data "$preflight_dir" || { rm -rf -- "$preflight_dir"; return 1; }
  cp "$GAERU_RECOVERY_DIR/source/release-schema-contract.json" "$preflight_dir/release-schema-contract.json" || { rm -rf -- "$preflight_dir"; return 1; }
  chmod 0640 "$preflight_dir/release-schema-contract.json" && chown root:www-data "$preflight_dir/release-schema-contract.json" || { rm -rf -- "$preflight_dir"; return 1; }
  if [ -f "$GAERU_RECOVERY_DIR/source/src/schema-contract.js" ] && [ ! -L "$GAERU_RECOVERY_DIR/source/src/schema-contract.js" ]; then
    mkdir -p "$preflight_dir/src" && chmod 0750 "$preflight_dir/src" && chown root:www-data "$preflight_dir/src" || { rm -rf -- "$preflight_dir"; return 1; }
    cp "$GAERU_RECOVERY_DIR/source/src/schema-contract.js" "$preflight_dir/src/schema-contract.js" && chmod 0640 "$preflight_dir/src/schema-contract.js" && chown root:www-data "$preflight_dir/src/schema-contract.js" || { rm -rf -- "$preflight_dir"; return 1; }
  fi
  for name in db/remove-orders-is-test-20261207.sql db/checkout-attempt-lifetime.sql; do
    if [ -f "$GAERU_RECOVERY_DIR/source/$name" ] && [ ! -L "$GAERU_RECOVERY_DIR/source/$name" ]; then
      mkdir -p "$preflight_dir/db" && chmod 0750 "$preflight_dir/db" && chown root:www-data "$preflight_dir/db" || { rm -rf -- "$preflight_dir"; return 1; }
      cp "$GAERU_RECOVERY_DIR/source/$name" "$preflight_dir/$name" && chmod 0640 "$preflight_dir/$name" && chown root:www-data "$preflight_dir/$name" || { rm -rf -- "$preflight_dir"; return 1; }
    fi
  done
  gaeru_assert_schema_compatibility "$preflight_dir" "$GAERU_PREVIOUS_SHA" restart || preflight_rc=$?
  rm -rf -- "$preflight_dir" || true
  if [ "$preflight_rc" -ne 0 ]; then
    echo "RECOVERY_SCHEMA_INCOMPATIBLE: Previous release $GAERU_PREVIOUS_SHA is incompatible with current database schema; refusing to restore" >&2
    return 1
  fi
  gaeru_copy_files "$GAERU_RECOVERY_DIR/source" "$APP_DIR" "$GAERU_OLD_LIST" || return 1
  gaeru_delete_difference "$GAERU_NEW_LIST" "$GAERU_OLD_LIST" || return 1
  rm -rf -- "$APP_DIR/.git" || return 1
  cp -a "$GAERU_RECOVERY_DIR/source/.git" "$APP_DIR/.git" || return 1
  # tar --no-same-owner runs as root; restore the service-readable group too.
  # Release files can be 0640, so root:root would make a verified recovery unusable.
  gaeru_secure_tree "$APP_DIR/.git" || return 1
  while IFS= read -r name; do chown -h root:www-data "$APP_DIR/$name" || return 1; done < "$GAERU_OLD_LIST"
  # Presence is authoritative: a signal can arrive after mv but before a shell assignment.
  if [ -d "$GAERU_RECOVERY_DIR/node_modules" ]; then
    gaeru_child_path "$RELEASES_ROOT" "$GAERU_RECOVERY_DIR/node_modules" || return 1
    [ -d "$GAERU_RECOVERY_DIR/node_modules" ] && [ ! -L "$GAERU_RECOVERY_DIR/node_modules" ] || return 1
    # Rename failed target aside first; never delete the only working old directory.
    if [ -e "$APP_DIR/node_modules" ]; then
      [ ! -e "$GAERU_RECOVERY_DIR/failed-node_modules" ] || return 1
      mv "$APP_DIR/node_modules" "$GAERU_RECOVERY_DIR/failed-node_modules" || return 1
    fi
    mv "$GAERU_RECOVERY_DIR/node_modules" "$APP_DIR/node_modules" || return 1
    GAERU_DEPS_MOVED=0
  fi
  while IFS='|' read -r present destination backup service; do
    gaeru_host_path_allowed "$destination" || return 1
    [ ! -L "$destination" ] || return 1
    if [ "$present" = 1 ]; then
      cp -a "$backup" "${destination}.gaeru-restore.$$" || return 1
      mv -f "${destination}.gaeru-restore.$$" "$destination" || return 1
    else rm -f -- "$destination" || return 1; fi
    if [ -n "$service" ]; then services="$services $service"; fi
  done < "$GAERU_RECOVERY_DIR/host-files"
  for service in $services; do initctl restart "$service" || return 1; done
  if [ -n "$GAERU_PREVIOUS_LINK" ]; then ln -sfn "$GAERU_PREVIOUS_LINK" "$APP_DIR/current" || return 1; else rm -f -- "$APP_DIR/current" || return 1; fi
  gaeru_git_identity "$APP_DIR" "$GAERU_PREVIOUS_SHA" || return 1
  gaeru_validate_dependencies "$APP_DIR/node_modules" "$GAERU_OLD_LOCK_SHA" || return 1
  gaeru_restart_runtime || return 1
  gaeru_verify_ready "$GAERU_PREVIOUS_SHA" 0 0 || return 1
  echo "RECOVERY_VERIFIED=$GAERU_PREVIOUS_SHA" >&2
}

gaeru_commit_transaction() {
  gaeru_git_identity "$APP_DIR" "$EXPECTED_SHA" || return 1
  gaeru_validate_dependencies "$APP_DIR/node_modules" "$GAERU_NEW_LOCK_SHA" || return 1
  gaeru_verify_ready "$EXPECTED_SHA" 0 0 || return 1
  GAERU_COMMITTED=1
}

gaeru_release_exit() {
  local original=$? recovered=0
  trap - EXIT INT TERM
  if [ "$GAERU_MUTATED" -eq 1 ] && [ "$GAERU_COMMITTED" -ne 1 ]; then
    if gaeru_restore_transaction; then recovered=1; else
      echo "RECOVERY_FAILED: preserve $GAERU_RECOVERY_DIR and $GAERU_STAGE for manual recovery; no recovery assets were deleted" >&2
    fi
  fi
  if [ "$GAERU_COMMITTED" -eq 1 ]; then
    gaeru_remove_private_dir "$GAERU_STAGE" || true
    gaeru_remove_private_dir "$GAERU_RECOVERY_DIR" || true
  elif [ "$GAERU_MUTATED" -eq 0 ]; then
    gaeru_remove_private_dir "$GAERU_STAGE" || true
    gaeru_remove_private_dir "$GAERU_RECOVERY_DIR" || true
  fi
  # Failure evidence and source snapshots remain even after verified recovery.
  if [ "$GAERU_MUTATED" -eq 1 ] && [ "$GAERU_COMMITTED" -ne 1 ] && [ "$original" -eq 0 ]; then original=1; fi
  exit "$original"
}
