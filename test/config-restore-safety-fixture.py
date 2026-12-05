"""Exercise the actual helper only against private synthetic target roots."""
import io
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile

REPO = Path(__file__).resolve().parents[1]
HELPER = REPO/'scripts/mi6-backup/gaeru-source-recovery.sh'

def helper(command, archive, destination, success=True):
    result = subprocess.run(['bash', str(HELPER), command, str(archive), str(destination)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    assert (result.returncode == 0) == success, (command, result.returncode, result.stdout, result.stderr)
    return result

def package(filename, entries):
    with tarfile.open(str(filename), 'w:gz') as archive:
        for name, data, kind in entries:
            item = tarfile.TarInfo(name); item.mode = 0o7777; item.uid = 65534; item.gid = 65534
            if kind == 'directory': item.type = tarfile.DIRTYPE
            elif kind in ('symlink', 'hardlink'):
                item.type = tarfile.SYMTYPE if kind == 'symlink' else tarfile.LNKTYPE
                item.linkname = '/not-a-real-target'
            else: item.size = len(data)
            archive.addfile(item, io.BytesIO(data) if kind == 'file' else None)

with tempfile.TemporaryDirectory(prefix='gaeru-config-restore-') as temporary:
    base = Path(temporary)
    safe = [
        ('etc/init/node-app.conf', b'synthetic upstart only', 'file'),
        ('etc/cron.d/gaeru-backups', b'# synthetic cron only\n', 'file'),
        ('usr/local/sbin/gaeru-healthcheck.sh', b'#!/bin/sh\nexit 0\n', 'file'),
        ('etc/cloudflared', b'', 'directory'),
        ('etc/cloudflared/config.yml', b'synthetic secret', 'file'),
        ('userdata/storage/admin/public/index.html', b'synthetic admin', 'file'),
    ]
    good = base/'safe.tar.gz'; package(good, safe)
    target = base/'target'; target.mkdir()
    helper('validate-config-targets', good, target)
    assert not list(target.iterdir()), 'validation must not create ancestors'
    helper('install-configs', good, target)
    for name, data, kind in safe:
        actual = target/name; info = actual.stat()
        assert info.st_uid == os.geteuid() and info.st_gid == os.getegid()
        assert not info.st_mode & 0o7022, name
        if kind == 'file':
            assert actual.read_bytes() == data
            assert info.st_nlink == 1
    assert stat.S_IMODE((target/'usr/local/sbin/gaeru-healthcheck.sh').stat().st_mode) == 0o755
    assert stat.S_IMODE((target/'etc/cloudflared/config.yml').stat().st_mode) == 0o600
    helper('install-configs', good, target)  # replacement is safe and repeatable
    print('PASS actual installer: allowlisted files, normalized ownership/mode, no side effects on preflight, repeated install')

    for label, entry in [
        ('cron', ('etc/cron.d/attacker', b'never run', 'file')),
        ('admin-prefix', ('userdata/storage/admin-evil/exec.py', b'never run', 'file')),
        ('executable', ('usr/local/sbin/attacker', b'never run', 'file')),
        ('traversal', ('etc/cloudflared/../../cron.d/attacker', b'never run', 'file')),
        ('symlink', ('etc/cloudflared/link', b'', 'symlink')),
        ('hardlink', ('etc/cloudflared/link', b'', 'hardlink')),
        ('file-as-directory', ('etc/init/node-app.conf', b'', 'directory')),
    ]:
        bad = base/(label+'.tar.gz'); package(bad, safe+[entry])
        empty = base/('empty-'+label); empty.mkdir()
        helper('validate-config-targets', bad, empty, success=False)
        helper('install-configs', bad, empty, success=False)
        assert not list(empty.iterdir())
        print('PASS unapproved '+label+' rejected before target writes')

    def unsafe_target(label, setup):
        destination = base/label; destination.mkdir()
        setup(destination)
        before = {str(p.relative_to(destination)): p.lstat() for p in destination.rglob('*')}
        helper('validate-config-targets', good, destination, success=False)
        helper('install-configs', good, destination, success=False)
        after = {str(p.relative_to(destination)): p.lstat() for p in destination.rglob('*')}
        assert before.keys() == after.keys()
        assert not (destination/'etc/init/node-app.conf').exists()
        print('PASS unsafe '+label+' rejected before any earlier allowlisted file is written')
    outside = base/'outside'; outside.mkdir()
    def symlink_parent(destination):
        (destination/'etc').mkdir(); (destination/'etc/cloudflared').symlink_to(outside, target_is_directory=True)
    unsafe_target('symlink-parent', symlink_parent)
    assert not list(outside.iterdir())
    def symlink_leaf(destination):
        (destination/'etc/cron.d').mkdir(parents=True)
        (destination/'etc/cron.d/gaeru-backups').symlink_to(base/'must-not-write')
    unsafe_target('symlink-leaf', symlink_leaf)
    def hardlink_leaf(destination):
        (destination/'etc/cron.d').mkdir(parents=True)
        original = base/'hardlink-original'; original.write_bytes(b'unchanged')
        os.link(str(original), str(destination/'etc/cron.d/gaeru-backups'))
    unsafe_target('hardlink-leaf', hardlink_leaf)
    assert (base/'hardlink-original').read_bytes() == b'unchanged'
    def writable_parent(destination):
        (destination/'usr/local/sbin').mkdir(parents=True)
        (destination/'usr/local').chmod(0o777)
    unsafe_target('writable-parent', writable_parent)
    def writable_leaf(destination):
        (destination/'etc/cron.d').mkdir(parents=True)
        leaf = destination/'etc/cron.d/gaeru-backups'; leaf.write_bytes(b'unchanged'); leaf.chmod(0o666)
    unsafe_target('writable-leaf', writable_leaf)
    if os.geteuid() == 0:
        def wrong_owner(destination):
            (destination/'usr/local/sbin').mkdir(parents=True)
            os.chown(str(destination/'usr/local'), 65534, 65534)
        unsafe_target('wrong-owner', wrong_owner)
    result = subprocess.run(['bash', str(HELPER), 'config-paths'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    assert result.returncode == 0, result.stderr
    captured = result.stdout.splitlines()
    assert 'etc/cron.d' not in captured and 'etc/cron.d/gaeru-backups' in captured
    producer = (REPO/'scripts/mi6-backup/gaeru-media-backup.sh').read_text()
    assert 'gaeru-source-recovery.sh" config-paths' in producer
    print('PASS producer and restore share exact allowlist; arbitrary cron directory capture removed')
