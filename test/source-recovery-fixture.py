"""Synthetic isolated recovery integration. Never reads host configs or secrets."""
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

REPO=Path(__file__).resolve().parents[1]
HELPER=REPO/'scripts/mi6-backup/gaeru-source-recovery.sh'
LIFECYCLE=REPO/'scripts/mi6-release-lifecycle.sh'
PREFIX='userdata/storage/apps/gaeru/'

def command(args, cwd=None, success=True):
    env={k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL='/dev/null',GIT_TERMINAL_PROMPT='0')
    result=subprocess.run([str(a) for a in args],cwd=str(cwd) if cwd is not None else None,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,universal_newlines=True)
    if success: assert result.returncode==0,(args,result.returncode,result.stdout,result.stderr)
    else: assert result.returncode!=0,(args,result.returncode,result.stdout,result.stderr)
    return result

def git(directory,*args):
    return command(['git','-c','safe.directory='+str(directory),'-c','core.hooksPath=/dev/null','-C',directory,*args]).stdout.strip()

def helper(*args,success=True):
    return command(['bash',HELPER,*args],success=success)

def package(root,metadata,filename,patch=None):
    entries={PREFIX+f['path']:(root/f['path']).read_bytes() for f in metadata['files']}
    entries[PREFIX+'.env']=b'SYNTHETIC_ONLY=true\n'
    entries[PREFIX+'app.env']=b'ENTRY=src/cluster-master.js\n'
    entries[PREFIX+'media/fixture.txt']=b'synthetic-old-media'
    entries[PREFIX+'rogue-untracked.js']=b'this must never become release code'
    entries['etc/init/node-app.conf']=b'synthetic config only'
    entries['gaeru-recovery/source-v1.json']=json.dumps(metadata).encode()
    if patch: patch(entries)
    with tarfile.open(str(filename),'w:gz') as archive:
        for name,data in entries.items():
            item=tarfile.TarInfo(name);item.size=len(data);item.mode=0o600
            item.uid=os.getuid();item.gid=os.getgid()
            archive.addfile(item,io.BytesIO(data))

with tempfile.TemporaryDirectory(prefix='gaeru-source-recovery-') as tmp:
    base=Path(tmp);history=base/'history';history.mkdir()
    git(history,'init','-q');git(history,'symbolic-ref','HEAD','refs/heads/gaeru')
    git(history,'config','user.name','Synthetic recovery test')
    git(history,'config','user.email','fixture@example.invalid')
    (history/'src').mkdir();(history/'src/app.js').write_text('old version\n')
    (history/'src/old-only.js').write_text('old-only\n')
    (history/'public/uploads').mkdir(parents=True)
    (history/'public/uploads/.gitkeep').write_bytes(b'')
    (history/'package.json').write_text('{"name":"synthetic","version":"1.0.0"}\n')
    (history/'package-lock.json').write_text('{"name":"synthetic","lockfileVersion":3,"packages":{}}\n')
    (history/'.gitignore').write_text('node_modules/\n.env\napp.env\nmedia/\nlogs/\n')
    git(history,'add','.');git(history,'commit','-qm','old');old=git(history,'rev-parse','HEAD')
    manifest=base/'source.json';helper('manifest',history,manifest);metadata=json.loads(manifest.read_text())
    assert metadata['commit']==old
    backup=base/'old.tar.gz';package(history,metadata,backup)
    (history/'src/app.js').write_text('new version\n');(history/'src/old-only.js').unlink();(history/'src/new-only.js').write_text('new-only\n')
    git(history,'add','-A');git(history,'commit','-qm','new');new=git(history,'rev-parse','HEAD')
    active=base/'gaeru';git(base,'clone','-q','--no-hardlinks',str(history),str(active))
    (active/'media').mkdir();(active/'media/newer.txt').write_text('newer media retained in old release')
    (active/'rogue-live.js').write_text('not from trusted source')
    stage=base/'.gaeru-source-stage.fixture';stage.mkdir();configs=base/'configs.tar.gz'
    helper('stage',backup,stage,configs);helper('verify',stage,old)
    assert git(stage,'rev-parse','HEAD')==old
    assert not (stage/'.git/hooks').exists()
    assert git(stage,'config','remote.origin.url')=='https://github.com/thien-gaeru/gaeru.git'
    assert (stage/'src/old-only.js').exists() and not (stage/'src/new-only.js').exists()
    assert not (stage/'rogue-untracked.js').exists()
    assert (stage/'.env').read_text()=='SYNTHETIC_ONLY=true\n'
    assert (stage/'public/uploads/.gitkeep').exists()
    helper('exchange',stage,active);helper('verify',active,old)
    # Exercise the actual syscall branch with only the libc symbol lookup
    # hidden, as on older Mi6 host libc. The native kernel exchange remains real.
    helper_text=HELPER.read_text().replace('\r\n','\n')
    python_body=helper_text.split("<<'PYRECOVERY'\n",1)[1].rsplit('\nPYRECOVERY',1)[0]
    fallback=base/'forced-old-libc.py'
    fallback.write_text(python_body.replace("rename=getattr(libc,'renameat2',None)","rename=None"))
    command(['python3',fallback,'exchange',stage,active]);assert git(active,'rev-parse','HEAD')==new
    command(['python3',fallback,'exchange',stage,active]);helper('verify',active,old)
    print('PASS real Linux syscall fallback without libc renameat2 wrapper')
    assert git(active,'rev-parse','HEAD')==old and git(stage,'rev-parse','HEAD')==new
    assert not (active/'rogue-live.js').exists() and not (active/'src/new-only.js').exists()
    assert (active/'src/app.js').read_text()=='old version\n'
    assert (active/'media/fixture.txt').read_text()=='synthetic-old-media'
    assert (stage/'media/newer.txt').exists()  # previous whole tree retained until validation
    # The actual next-deployment identity preflight must accept the restored repo.
    # Only its privilege-changing ownership helper is replaced in this unprivileged fixture.
    lifecycle=LIFECYCLE.read_text().replace('\r\n','\n')
    identity=re.search(r'^gaeru_git_identity\(\) \{[\s\S]*?^\}',lifecycle,re.M).group(0)
    command(['bash','-c','set -euo pipefail\ngaeru_secure_tree() { :; }\n'+identity+'\ngaeru_git_identity "$1" "$2"','_',active,old])
    git(active,'fsck','--full')
    # Rollback uses the same atomic exchange and restores both code and Git HEAD.
    helper('exchange',stage,active);assert git(active,'rev-parse','HEAD')==new
    helper('exchange',stage,active);helper('verify',active,old)
    # Normal fetch/checkout after a restored shallow root remains possible.
    git(active,'fetch','-q',str(history),'refs/heads/gaeru');git(active,'checkout','-q','--detach','FETCH_HEAD')
    assert git(active,'rev-parse','HEAD')==new and (active/'src/new-only.js').exists()
    assert not (active/'src/old-only.js').exists() and not git(active,'diff','--name-only','HEAD','--')
    print('PASS exact old->new->old restore, atomic rollback, removed newer/untracked files, lifecycle preflight, next fetch/checkout')

    # Every invalid archive is checked before writing even the staging directory.
    original=base/'old-source';git(base,'clone','-q','--no-hardlinks',str(history),str(original));git(original,'checkout','-q','--detach',old)
    def missing(entries): del entries['gaeru-recovery/source-v1.json']
    def tampered_source(entries): entries[PREFIX+'src/app.js']=b'bad version\n'
    def tampered_manifest(entries):
        value=json.loads(entries['gaeru-recovery/source-v1.json'].decode('utf8'));value['commit']='0'*40
        entries['gaeru-recovery/source-v1.json']=json.dumps(value).encode()
    def tampered_tree(entries):
        import hashlib
        value=json.loads(entries['gaeru-recovery/source-v1.json'].decode('utf8'))
        body=b'bad version\n';entries[PREFIX+'src/app.js']=body
        row=next(x for x in value['files'] if x['path']=='src/app.js')
        row['sha256']=hashlib.sha256(body).hexdigest();row['size']=len(body)
        row['oid']=hashlib.sha1(b'blob '+str(len(body)).encode()+b'\0'+body).hexdigest()
        entries['gaeru-recovery/source-v1.json']=json.dumps(value).encode()
    def archived_git(entries): entries[PREFIX+'.git/hooks/post-checkout']=b'never execute'
    def malicious_cron(entries): entries['etc/cron.d/attacker']=b'* * * * * root arbitrary-command\n'
    def admin_prefix(entries): entries['userdata/storage/admin-evil/run.py']=b'arbitrary command'
    def privileged_file(entries): entries['usr/local/sbin/attacker']=b'arbitrary command'
    for label,patch in [('legacy-missing',missing),('content-tamper',tampered_source),('commit-tamper',tampered_manifest),('tree-tamper',tampered_tree),('archived-hook',archived_git),('unapproved-cron',malicious_cron),('admin-prefix',admin_prefix),('privileged-file',privileged_file)]:
        corrupt=base/(label+'.tar.gz');package(original,metadata,corrupt,patch)
        empty=base/('empty-'+label);empty.mkdir();output=base/(label+'-config.tar.gz')
        before=git(active,'rev-parse','HEAD');result=helper('stage',corrupt,empty,output,success=False)
        assert not list(empty.iterdir()) and not output.exists()
        assert git(active,'rev-parse','HEAD')==before
        if label=='legacy-missing': assert 'Legacy backups cannot restore code safely' in result.stderr
        print('PASS '+label+' rejected before staging/live writes')
    (original/'src/app.js').write_text('modified deployment')
    helper('manifest',original,base/'must-not-exist.json',success=False)
    assert not (base/'must-not-exist.json').exists()
    print('PASS dirty tracked backup source rejected')
