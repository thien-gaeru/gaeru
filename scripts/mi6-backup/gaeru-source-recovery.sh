#!/bin/bash
# Source-only recovery metadata; never import archived Git hooks or configuration.
set -euo pipefail
exec python3 - "$@" <<'PYRECOVERY'
import base64
import ctypes
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys
import tarfile
import zlib

PREFIX = 'userdata/storage/apps/gaeru/'
MANIFEST = 'gaeru-recovery/source-v1.json'
ORIGIN = 'https://github.com/thien-gaeru/gaeru.git'
RUNTIME_DIRS = ('media', 'public/uploads', 'certs')

def fail(message):
    raise ValueError(message)

def safe_name(name):
    if not isinstance(name, str) or not name or name.startswith('/') or '\\' in name or any(ord(c) < 32 for c in name) or any(p in ('', '.', '..') for p in name.split('/')):
        fail('Unsafe recovery path')
    return name

def runtime(name):
    if name == 'public/uploads/.gitkeep': return False
    return name in ('.env', 'app.env') or name.startswith(('app.env.', '.env.')) and name != '.env.example' or any(name == p or name.startswith(p + '/') for p in RUNTIME_DIRS)

def source_name(name):
    safe_name(name)
    if runtime(name) or name.split('/')[0] in ('.git', 'node_modules', 'current', 'logs', 'backups', '.local-data'):
        fail('Runtime path cannot be tracked recovery source: ' + name)
    return name

def object_id(kind, data):
    return hashlib.sha1(kind.encode() + b' ' + str(len(data)).encode() + b'\0' + data).hexdigest()

def git(directory, *args, data=None):
    env = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
    return subprocess.check_output(['git', '-c', 'safe.directory=' + str(directory), '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', str(directory)] + [str(arg) for arg in args], input=data, env=env, stderr=subprocess.PIPE)

def file_hash(filename):
    before = os.lstat(str(filename))
    if not stat.S_ISREG(before.st_mode): fail('Source must be a regular file: ' + str(filename))
    sha = hashlib.sha256()
    blob = hashlib.sha1(b'blob ' + str(before.st_size).encode() + b'\0')
    with open(str(filename), 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha.update(chunk); blob.update(chunk)
    return before.st_size, sha.hexdigest(), blob.hexdigest()

def manifest(app):
    app = Path(app)
    if not app.exists(): fail('Source checkout does not exist')
    app = app.resolve()
    commit = git(app, 'rev-parse', 'HEAD').decode().strip()
    raw = git(app, 'cat-file', 'commit', commit)
    entries = []
    for record in git(app, 'ls-tree', '-rz', '--full-tree', commit).split(b'\0'):
        if not record: continue
        info, name = record.split(b'\t', 1)
        mode, kind, oid = info.decode().split()
        name = source_name(name.decode('utf8'))
        if kind != 'blob' or mode not in ('100644', '100755'): fail('Only regular tracked files are supported')
        size, digest, actual_oid = file_hash(app / name)
        if actual_oid != oid: fail('Tracked source differs from HEAD: ' + name)
        entries.append(dict(path=name, mode=mode, oid=oid, sha256=digest, size=size))
    if git(app, 'diff', '--no-ext-diff', '--name-only', 'HEAD', '--').strip(): fail('Tracked source must be clean before backup')
    return dict(version=1, commit=commit, commit_object=base64.b64encode(raw).decode(), origin=ORIGIN, files=entries)

def tree_objects(entries):
    root = {}
    for item in entries:
        parts = item['path'].split('/')
        node = root
        for part in parts[:-1]:
            if part in node and not isinstance(node[part], dict): fail('Conflicting source paths')
            node = node.setdefault(part, {})
        if parts[-1] in node: fail('Duplicate source path')
        node[parts[-1]] = (item['mode'], item['oid'])
    objects = {}
    def visit(node):
        data = b''
        for name, entry in sorted(node.items(), key=lambda pair: (pair[0] + ('/' if isinstance(pair[1], dict) else '')).encode()):
            mode, oid = ('40000', visit(entry)) if isinstance(entry, dict) else entry
            data += mode.encode() + b' ' + name.encode() + b'\0' + bytes.fromhex(oid)
        oid = object_id('tree', data); objects[oid] = data
        return oid
    return visit(root), objects

def read_metadata(archive):
    members = {}
    for member in archive.getmembers():
        name = member.name.rstrip('/')
        while name.startswith('./'): name = name[2:]
        safe_name(name)
        if name in members or not (member.isfile() or member.isdir()): fail('Duplicate or nonregular archive member')
        if any(name == PREFIX + p or name.startswith(PREFIX + p + '/') for p in ('.git','node_modules','current')): fail('Archived runtime metadata is forbidden')
        members[name] = member
    item = members.get(MANIFEST)
    if not item or not item.isfile():
        fail('Missing source identity manifest. Legacy backups cannot restore code safely. Use a new manifest-backed backup, or recover data separately after provisioning and verifying the exact source commit; do not overlay this archive onto an existing checkout.')
    if item.size > 16 * 1024 * 1024: fail('Oversized source manifest')
    # Python 3.5 json.loads requires text, not the binary tar member stream.
    metadata = json.loads(archive.extractfile(item).read().decode('utf8'))
    if metadata.get('version') != 1 or metadata.get('origin') != ORIGIN: fail('Unsupported source identity manifest')
    commit = metadata.get('commit', '')
    if not re.fullmatch('[a-f0-9]{40}', commit): fail('Invalid source commit')
    raw = base64.b64decode(metadata['commit_object'], validate=True)
    if object_id('commit', raw) != commit: fail('Commit object does not match recorded SHA')
    entries = metadata.get('files')
    if not isinstance(entries, list) or not entries: fail('Empty source manifest')
    seen = set()
    for entry in entries:
        name = source_name(entry['path'])
        if name in seen: fail('Duplicate source identity path')
        seen.add(name)
        if entry.get('mode') not in ('100644', '100755') or not re.fullmatch('[a-f0-9]{40}', entry.get('oid','')) or not re.fullmatch('[a-f0-9]{64}', entry.get('sha256','')): fail('Invalid source identity entry')
        member = members.get(PREFIX + name)
        if not member or not member.isfile() or member.size != entry.get('size'): fail('Missing or wrong-size source: ' + name)
        sha = hashlib.sha256(); blob = hashlib.sha1(b'blob ' + str(member.size).encode() + b'\0')
        stream = archive.extractfile(member)
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            sha.update(chunk); blob.update(chunk)
        if sha.hexdigest() != entry['sha256'] or blob.hexdigest() != entry['oid']: fail('Source content mismatch: ' + name)
    tree, objects = tree_objects(entries)
    if raw.split(b'\n', 1)[0] != b'tree ' + tree.encode(): fail('Source manifest does not match committed Git tree')
    if not {'package.json', 'package-lock.json'}.issubset(seen): fail('Missing production package identity')
    return metadata, raw, objects, members

def write_object(stage, kind, data):
    oid = object_id(kind, data)
    dest = stage / '.git' / 'objects' / oid[:2] / oid[2:]
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(zlib.compress(kind.encode() + b' ' + str(len(data)).encode() + b'\0' + data))
    return oid

def stage_source(filename, destination, configs):
    stage = Path(destination)
    if stage.is_symlink() or not stage.is_dir() or any(stage.iterdir()): fail('Source staging directory must be empty and real')
    with tarfile.open(str(filename), 'r:gz') as archive:
        metadata, raw, trees, members = read_metadata(archive)  # all validation precedes any staging write
        for name in members:
            if name in (MANIFEST, 'gaeru-recovery', PREFIX.rstrip('/')) or name.startswith(PREFIX): continue
            if not name.startswith(('etc/', 'usr/local/', 'userdata/storage/admin')): fail('Unexpected configuration archive namespace')
        git(stage, 'init', '--quiet', '--template=')
        git(stage, 'symbolic-ref', 'HEAD', 'refs/heads/gaeru')
        for key, value in [('core.autocrlf','false'),('core.filemode','true'),('core.hooksPath','/dev/null'),('remote.origin.url',ORIGIN),('remote.origin.fetch','+refs/heads/*:refs/remotes/origin/*')]: git(stage, 'config', key, value)
        tracked = set()
        for entry in metadata['files']:
            name = entry['path']; tracked.add(name)
            data = archive.extractfile(members[PREFIX + name]).read()
            if write_object(stage, 'blob', data) != entry['oid'] or hashlib.sha256(data).hexdigest() != entry['sha256']: fail('Source changed during staging')
            target = stage / name; target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data); target.chmod(0o750 if entry['mode'] == '100755' else 0o640)
            if os.geteuid() == 0: os.chown(str(target),0,33)
        for data in trees.values(): write_object(stage, 'tree', data)
        write_object(stage, 'commit', raw)
        # This exact commit is a shallow root; parent objects/history are not
        # imported from the backup. Future deployment can fetch normal history.
        (stage / '.git' / 'shallow').write_text(metadata['commit'] + '\n')
        git(stage, 'update-ref', 'refs/heads/gaeru', metadata['commit'])
        git(stage, 'read-tree', metadata['commit'])
        git(stage, 'diff', '--no-ext-diff', '--exit-code', 'HEAD', '--')
        with tarfile.open(str(configs), 'w:gz') as output:
            for name, member in members.items():
                if name == MANIFEST or name == 'gaeru-recovery' or name == PREFIX.rstrip('/'): continue
                if name.startswith(PREFIX):
                    rel = name[len(PREFIX):]
                    if rel in tracked or not runtime(rel): continue
                    target = stage / rel
                    if member.isdir(): target.mkdir(parents=True, exist_ok=True)
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with target.open('wb') as stream:
                            reader=archive.extractfile(member)
                            for chunk in iter(lambda: reader.read(1024*1024), b''): stream.write(chunk)
                    # Runtime ownership is restored only for the runtime allowlist.
                    target.chmod(member.mode & 0o777)
                    if os.geteuid() == 0: os.chown(str(target), member.uid, member.gid)
                else:
                    if not name.startswith(('etc/', 'usr/local/', 'userdata/storage/admin')): fail('Unexpected configuration archive namespace')
                    output.addfile(member, archive.extractfile(member) if member.isfile() else None)
        # Source + Git metadata are immutable to UID 33; media remains writable.
        for directory, dirs, files in os.walk(str(stage)):
            relative = Path(directory).relative_to(stage).as_posix()
            prefix = '' if relative == '.' else relative + '/'
            dirs[:] = [d for d in dirs if not runtime(prefix + d)]
            os.chmod(directory, 0o750)
            if os.geteuid() == 0: os.chown(directory, 0, 33)
            for name in files:
                rel=prefix+name
                if runtime(rel): continue
                target=Path(directory)/name
                if os.geteuid() == 0: os.chown(str(target), 0, 33)
                target.chmod(0o750 if target.stat().st_mode & 0o111 else 0o640)
        # Upstart needs root-owned app.env. Runtime directories are fresh even
        # when omitted by backup (logs deliberately are not a restore input).
        for name in ('.env', 'app.env'):
            target=stage/name
            if target.exists():
                target.chmod(0o640)
                if os.geteuid() == 0: os.chown(str(target),0,33)
        (stage/'logs').mkdir(exist_ok=True)
        (stage/'logs').chmod(0o750)
        if os.geteuid() == 0: os.chown(str(stage/'logs'),33,33)
        print(metadata['commit'])

def exchange(left, right):
    left, right = Path(left).absolute(), Path(right).absolute()
    if left.parent != right.parent or left.is_symlink() or right.is_symlink() or not left.is_dir() or (right.exists() and not right.is_dir()): fail('Release swap requires real sibling directories')
    if not right.exists(): os.rename(str(left), str(right)); return
    if left.stat().st_dev != right.stat().st_dev: fail('Release swap must stay on one filesystem')
    libc=ctypes.CDLL(None, use_errno=True)
    # Mi6's host libc can predate the renameat2 wrapper while its kernel already
    # supports the syscall. Linux arm64 uses asm-generic 276; x86_64 uses 316.
    # Unknown architectures fail closed; never emulate exchange with two moves.
    rename=getattr(libc,'renameat2',None)
    if rename is not None:
        result=rename(-100,os.fsencode(str(left)),-100,os.fsencode(str(right)),2)
    else:
        number={'aarch64':276,'x86_64':316}.get(platform.machine())
        if number is None: fail('Atomic directory exchange is unavailable on this architecture; live release was not changed')
        result=libc.syscall(ctypes.c_long(number),ctypes.c_int(-100),ctypes.c_char_p(os.fsencode(str(left))),ctypes.c_int(-100),ctypes.c_char_p(os.fsencode(str(right))),ctypes.c_uint(2))
    if result != 0: raise OSError(ctypes.get_errno(),'Atomic release exchange failed; kernel/filesystem must support RENAME_EXCHANGE')

def verify(app, expected):
    app=Path(app)
    if app.is_symlink() or not (app/'.git').is_dir() or (app/'.git').is_symlink(): fail('Invalid restored source root')
    if git(app,'rev-parse','HEAD').decode().strip() != expected: fail('Restored source HEAD mismatch')
    if git(app,'diff','--no-ext-diff','--name-only','HEAD','--').strip(): fail('Restored tracked source differs from commit')
    # Build systems never need untracked executable source from a backup.
    extra=git(app,'ls-files','--others','--exclude-standard','-z').split(b'\0')
    if any(name and not runtime(name.decode()) for name in extra): fail('Unexpected untracked restored source')

try:
    if sys.version_info < (3, 5): fail('Python 3.5 or newer is required for verified source recovery')
    command=sys.argv[1]
    if command == 'manifest':
        result=manifest(sys.argv[2]); Path(sys.argv[3]).write_text(json.dumps(result,separators=(',',':'))+'\n')
    elif command == 'stage': stage_source(*sys.argv[2:5])
    elif command == 'exchange': exchange(*sys.argv[2:4])
    elif command == 'verify': verify(*sys.argv[2:4])
    else: fail('Expected manifest, stage, exchange or verify')
except Exception as error:
    print('SOURCE_RECOVERY_FAILED: '+str(error),file=sys.stderr);sys.exit(1)
PYRECOVERY
