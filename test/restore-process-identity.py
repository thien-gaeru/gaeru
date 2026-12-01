#!/usr/bin/env python3
"""Run process-identity regressions against the exact embedded restore scanner.

This is a deterministic metadata model. It never reads real /proc, sends signals,
starts services, invokes the restore entrypoint, or calls a network/provider API.
Native PID/mount/chroot and supervisor acceptance remain separate checks.
"""
from pathlib import Path
from types import SimpleNamespace
from collections import OrderedDict
import argparse
import builtins
import contextlib
import datetime
import errno
import hashlib
import io
import json
import posixpath
import re
import sys


LOGICAL_APP = '/storage/apps/gaeru'
FIRST_PID = '424242'
SECOND_PID = '424243'
SENTINEL = 'REVIEW_NON_SECRET_SENTINEL'


def declared_cases():
    app = LOGICAL_APP
    single = [
        ('relative-entry/current-cwd', {'argv': ['node', 'src/server.js'], 'cwd': app}, 'IDENTIFIED'),
        ('absolute-entry/foreign-cwd/no-managed-tags', {'argv': ['node', app + '/src/server.js'], 'tags': False}, 'IDENTIFIED'),
        ('deleted-node-exe/current-cwd', {'argv': ['node', 'src/server.js'], 'cwd': app, 'deletedExe': True}, 'IDENTIFIED'),
        ('recreated-app-cwd/relative-entry/managed-tags', {'argv': ['node', 'src/server.js'], 'cwd': app + '-old'}, 'IDENTIFIED'),
        ('missing-app-path/old-cwd/relative-entry/managed-tags', {'argv': ['node', 'src/server.js'], 'cwd': app + '-old', 'appMissing': True}, 'IDENTIFIED'),
        ('absolute-entry/option-with-equals/no-managed-tags', {'argv': ['node', '--max-old-space-size=64', app + '/src/server.js'], 'tags': False}, 'IDENTIFIED'),
        ('absolute-entry/end-of-options/no-managed-tags', {'argv': ['node', '--', app + '/src/server.js'], 'tags': False}, 'IDENTIFIED'),
        ('absolute-logical-entry/canonical-app-alias/no-managed-tags', {'argv': ['node', app + '/src/server.js'], 'tags': False, 'canonical': '/userdata/storage/apps/gaeru'}, 'IDENTIFIED'),
        ('unrelated-node/other-app', {'argv': ['node', 'other.js'], 'tags': 'other'}, 'ABSENT'),
        ('non-node-exe/gaeru-looking-argv', {'argv': ['python3', app + '/src/server.js'], 'exe': '/usr/bin/python3'}, 'ABSENT'),
        ('unreadable-executable', {'argv': ['node', 'src/server.js'], 'exeDenied': True}, 'BLOCKED'),
        ('live-cwd-unavailable', {'argv': ['node', 'src/server.js'], 'cwdMissing': True, 'state': 'S'}, 'BLOCKED'),
        ('zombie-cwd-unavailable', {'argv': ['node', 'src/server.js'], 'cwdMissing': True, 'state': 'Z'}, 'ABSENT'),
        ('foreign-main/require-app-preload-value', {'argv': ['node', '--require', app + '/src/preload.js', '/other/server.js'], 'tags': False}, 'ABSENT'),
        ('foreign-main/require-equals-app-preload', {'argv': ['node', '--require=' + app + '/src/preload.js', '/other/server.js'], 'tags': False}, 'ABSENT'),
        ('foreign-main/import-app-preload-value', {'argv': ['node', '--import', app + '/src/preload.mjs', '/other/server.js'], 'tags': False}, 'ABSENT'),
        ('foreign-main/short-attached-preload', {'argv': ['node', '-r' + app + '/src/preload.js', '/other/server.js'], 'tags': False}, 'ABSENT'),
        ('foreign-eval/app-path-mention', {'argv': ['node', '--eval', 'console.log("' + app + '/src/server.js")'], 'tags': False}, 'ABSENT'),
        ('foreign-print/app-path-mention', {'argv': ['node', '-p', '"' + app + '/src/server.js"'], 'tags': False}, 'ABSENT'),
        ('foreign-print-attached/app-path-mention', {'argv': ['node', '-p"' + app + '/src/server.js"'], 'tags': False}, 'ABSENT'),
        ('foreign-node/app-only/no-home', {'argv': ['node', 'other.js'], 'tags': 'app-only'}, 'ABSENT'),
        ('foreign-node/home-only/no-app', {'argv': ['node', 'other.js'], 'tags': 'home-only'}, 'ABSENT'),
        ('environ-permission-denied/live', {'argv': ['node', 'other.js'], 'tags': False, 'envDenied': True}, 'BLOCKED'),
        ('environ-enoent/process-gone', {'argv': ['node', 'other.js'], 'tags': False, 'envMissing': True, 'exists': False}, 'ABSENT'),
        ('environ-enoent/process-still-live', {'argv': ['node', 'src/server.js'], 'cwd': app + '-old', 'envMissing': True, 'state': 'S'}, 'BLOCKED'),
        ('environ-enoent/zombie', {'argv': ['node', 'other.js'], 'tags': False, 'envMissing': True, 'state': 'Z'}, 'ABSENT'),
        ('cmdline-enoent/process-still-live', {'argv': ['node', 'src/server.js'], 'cwd': app, 'cmdMissing': True, 'state': 'S'}, 'BLOCKED'),
        ('cmdline-enoent/process-gone', {'argv': ['node', 'src/server.js'], 'cwd': app, 'cmdMissing': True, 'exists': False}, 'ABSENT'),
        ('absolute-entry/v8-pool-size-space-value/no-managed-tags', {'argv': ['node', '--v8-pool-size', '2', app + '/src/server.js'], 'tags': False}, 'IDENTIFIED'),
        ('unknown-value-option/app-entry/ambiguous-blocked', {'argv': ['node', '--unclassified-option', 'value', app + '/src/server.js'], 'tags': False}, 'BLOCKED'),
        ('unrelated-node/sibling-app-prefix-not-gaeru', {'argv': ['node', app + '-sibling/src/server.js'], 'tags': False}, 'ABSENT'),
        ('relative-direct-entry/from-other-cwd', {'argv': ['node', '../gaeru/src/server.js'], 'cwd': app + '-other', 'tags': False}, 'IDENTIFIED'),
    ]
    cases = [
        {'name': name, 'processes': OrderedDict([(FIRST_PID, record)]),
         'expected': expected, 'expectedPids': [FIRST_PID] if expected == 'IDENTIFIED' else []}
        for name, record, expected in single
    ]
    for name, tags in [('two-process/no-managed-tag-carryover', False),
                       ('two-process/no-home-tag-carryover', 'app-only')]:
        cases.append({'name': name, 'processes': OrderedDict([
            (FIRST_PID, {'argv': ['node', 'src/server.js'], 'cwd': app + '-old'}),
            (SECOND_PID, {'argv': ['node', 'other.js'], 'tags': tags}),
        ]), 'expected': 'IDENTIFIED', 'expectedPids': [FIRST_PID]})
    return cases


def run_case(compiled, case):
    records = case['processes']
    first_record = next(iter(records.values()))
    canonical = first_record.get('canonical', LOGICAL_APP)
    reads = []

    def record_for(path):
        hit = re.match(r'^/proc/([0-9]+)(?:/(.*))?$', path)
        if not hit or hit.group(1) not in records:
            raise AssertionError('Unexpected fixture path: ' + path)
        return hit.group(1), records[hit.group(1)], hit.group(2)

    def realpath(path):
        if path.startswith('/proc/'):
            unused_pid, record, tail = record_for(path)
            if not tail or not tail.startswith('cwd/'):
                raise AssertionError('Unexpected realpath fixture: ' + path)
            path = posixpath.join(record.get('cwd', '/other'), tail[4:])
        path = posixpath.normpath(path)
        if path == LOGICAL_APP or path.startswith(LOGICAL_APP + '/'):
            return canonical + path[len(LOGICAL_APP):]
        return path

    def stat(path):
        if path == canonical:
            if first_record.get('appMissing'):
                raise FileNotFoundError(errno.ENOENT, 'missing app path', path)
            return SimpleNamespace(st_dev=1, st_ino=100)
        unused_pid, record, tail = record_for(path)
        if tail != 'cwd':
            raise AssertionError('Unexpected stat fixture: ' + path)
        if record.get('cwdMissing'):
            raise FileNotFoundError(errno.ENOENT, 'cwd unavailable', path)
        inode = 100 if record.get('cwd') == LOGICAL_APP else 99 if record.get('cwd') == LOGICAL_APP + '-old' else 200
        return SimpleNamespace(st_dev=1, st_ino=inode)

    def readlink(path):
        unused_pid, record, tail = record_for(path)
        if tail != 'exe':
            raise AssertionError('Unexpected readlink fixture: ' + path)
        if record.get('exeDenied'):
            raise PermissionError(errno.EACCES, 'permission denied', path)
        return record.get('exe', '/usr/local/bin/node') + (' (deleted)' if record.get('deletedExe') else '')

    def listdir(path):
        if path != '/proc':
            raise AssertionError('Unexpected listdir fixture: ' + path)
        return list(records)

    def exists(path):
        unused_pid, record, tail = record_for(path)
        if tail is not None:
            raise AssertionError('Unexpected exists fixture: ' + path)
        return record.get('exists', True)

    def open_file(path, mode='r', *unused_args, **unused_kwargs):
        reads.append(path)
        pid, record, tail = record_for(path)
        if tail == 'cmdline':
            if record.get('cmdMissing'):
                raise FileNotFoundError(errno.ENOENT, 'cmdline unavailable', path)
            return io.BytesIO(('\0'.join(record['argv']) + '\0').encode())
        if tail == 'stat':
            return io.StringIO(pid + ' (node) ' + record.get('state', 'S') + ' 1 1 1\n')
        if tail == 'environ':
            if record.get('envDenied'):
                raise PermissionError(errno.EACCES, 'permission denied', path)
            if record.get('envMissing'):
                raise FileNotFoundError(errno.ENOENT, 'environ unavailable', path)
            tags = record.get('tags', True)
            if tags is True:
                value = b'APP=gaeru\0HOME=/storage/apps/gaeru\0'
            elif tags == 'other':
                value = b'APP=other\0HOME=/other\0'
            elif tags == 'app-only':
                value = b'APP=gaeru\0'
            elif tags == 'home-only':
                value = b'HOME=/storage/apps/gaeru\0'
            else:
                value = b''
            return io.BytesIO(value + ('IGNORED_FIELD=' + SENTINEL + '\0').encode())
        raise AssertionError('Unexpected file fixture: ' + path)

    fake_os = SimpleNamespace(
        path=SimpleNamespace(realpath=realpath, basename=posixpath.basename, exists=exists,
                             normpath=posixpath.normpath, isabs=posixpath.isabs, join=posixpath.join),
        stat=stat, readlink=readlink, listdir=listdir,
        fsdecode=lambda value: value.decode() if isinstance(value, bytes) else value)
    fake_sys = SimpleNamespace(argv=['scanner', LOGICAL_APP])

    def importing(module, *unused_args, **unused_kwargs):
        if module == 'os':
            return fake_os
        if module == 'sys':
            return fake_sys
        if module == 'errno':
            return errno
        raise AssertionError('Unexpected scanner import: ' + module)

    model_builtins = dict(vars(builtins))
    model_builtins.update(__import__=importing, open=open_file)
    stdout = io.StringIO()
    error = None
    try:
        with contextlib.redirect_stdout(stdout):
            exec(compiled, {'__builtins__': model_builtins})
    except Exception as exc:
        error = {'type': type(exc).__name__, 'message': str(exc)}
    emitted = stdout.getvalue()
    pids = emitted.split()
    only_numeric_lines = all(re.match(r'^[1-9][0-9]*$', pid) for pid in pids) and emitted == ''.join(pid + '\n' for pid in pids)
    private_output = SENTINEL in emitted or 'HOME=' in emitted or 'APP=' in emitted
    observed = 'BLOCKED' if error else 'IDENTIFIED' if pids else 'ABSENT'
    # Only OS/RuntimError failure paths count as intentional failclosed. A model
    # fixture AssertionError, missing fake API or implementation TypeError must
    # not be credited as a successful BLOCKED security case.
    intentional_block = bool(error and error['type'] in {
        'FileNotFoundError', 'ProcessLookupError', 'PermissionError', 'OSError', 'RuntimeError'})
    matched = (observed == case['expected'] and only_numeric_lines and not private_output
               and (intentional_block if observed == 'BLOCKED' else pids == case['expectedPids']))
    return {
        'case': case['name'], 'expected': case['expected'], 'expectedPids': case['expectedPids'],
        'observed': observed, 'observedPids': pids, 'matchesExpectation': matched,
        'stdoutOnlyNumericPidLines': only_numeric_lines, 'environmentOutputLeak': private_output,
        'environmentReadPids': [path.split('/')[2] for path in reads if path.endswith('/environ')],
        'error': error,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path, help='Restore script whose embedded Python is exercised')
    parser.add_argument('--report', type=Path, help='Optional JSON evidence output; parent must already exist')
    args = parser.parse_args()
    raw = args.source.read_bytes()
    normalized = raw.decode('utf-8').replace('\r\n', '\n')
    marker = "<<'PYAPP'\n"
    if normalized.count(marker) != 1:
        parser.error('source must contain exactly one declared PYAPP scanner block')
    remainder = normalized.split(marker, 1)[1]
    if '\nPYAPP' not in remainder:
        parser.error('source scanner block has no terminator')
    embedded = remainder.split('\nPYAPP', 1)[0]
    compiled = compile(embedded, str(args.source) + ':PYAPP:model', 'exec')
    cases = [run_case(compiled, case) for case in declared_cases()]
    failures = [case['case'] for case in cases if not case['matchesExpectation']]
    result = {
        'atUTC': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'sourcePath': str(args.source.resolve()),
        'sourceRawSha256': hashlib.sha256(raw).hexdigest(),
        'sourceNormalizedLfSha256': hashlib.sha256(normalized.encode()).hexdigest(),
        'embeddedPythonSha256': hashlib.sha256(embedded.encode()).hexdigest(),
        'modelSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'sourceStillSame': args.source.read_bytes() == raw,
        'caseCount': len(cases), 'passes': len(cases) - len(failures), 'failures': failures,
        'status': 'PASS' if not failures else 'FAIL', 'cases': cases,
        'scope': 'Exact embedded scanner on deterministic fake metadata; no real /proc, signals, service, app, Git, DB or network calls',
        'limits': 'Regression model, not Linux kernel/PID-namespace/Upstart acceptance, full restore safety, PID-reuse protection or whole-project STRICT_PASS. Source is trusted project code exercised with fake APIs, not a security boundary against hostile Python.',
    }
    if args.report:
        args.report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({key: result[key] for key in [
        'status', 'sourceRawSha256', 'caseCount', 'passes', 'failures', 'sourceStillSame']}))
    return 0 if result['status'] == 'PASS' and result['sourceStillSame'] else 1


if __name__ == '__main__':
    sys.exit(main())
