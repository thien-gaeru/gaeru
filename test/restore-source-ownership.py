"""Real Linux DAC fixture; host paths are substituted into a private temp root."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
assert os.geteuid()==0
source=(Path(__file__).resolve().parents[1]/'scripts/mi6-backup/gaeru-full-restore.sh').read_text()
body=re.search(r'^assert_restore_source_parent\(\) \{[\s\S]*?^\}',source,re.M).group(0)
with tempfile.TemporaryDirectory(prefix='gaeru-restore-dac-') as tmp:
    root=Path(tmp);root.chmod(0o755)
    app=root/'userdata/storage/apps/gaeru';app.mkdir(parents=True)
    parent=app.parent;stage=parent/'.gaeru-source-stage.fixture';stage.mkdir()
    for directory in (root/'userdata',root/'userdata/storage',parent,app,stage):
        os.chown(directory,0,33);directory.chmod(0o750)
    # Only absolute namespace boundaries are redirected. Ownership and mode
    # checks, stat, shell arithmetic, and OS permission enforcement remain real.
    actual=body.replace('directory=/\n','directory="$FIXTURE_BASE"\n').replace('/userdata/storage','$FIXTURE_BASE/userdata/storage')
    script='set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n'+actual+'\nassert_restore_source_parent "$1"\n'
    def guard(ok):
        result=subprocess.run(['bash','-c',script,'_',str(app)],env={**os.environ,'FIXTURE_BASE':str(root)},capture_output=True,text=True)
        assert (result.returncode==0)==ok,result.stderr
    guard(True)
    parent.chmod(0o770);guard(False);parent.chmod(0o750)
    os.chown(parent,33,33);guard(False);os.chown(parent,0,33)
    os.chown(root/'userdata/storage',32011,33);guard(True)
    def runtime_identity():
        os.setgroups([]);os.setgid(33);os.setuid(33)
    attack='import os,sys\nfor item in sys.argv[1:]:\n try: os.rename(item,item+"-stolen")\n except PermissionError: continue\n raise AssertionError("runtime renamed protected release")\n'
    result=subprocess.run(['python3','-c',attack,str(app),str(stage)],preexec_fn=runtime_identity,capture_output=True,text=True)
    assert result.returncode==0,result.stderr
    assert app.is_dir() and stage.is_dir()
    print('PASS actual ancestor guard: rejects group-write and runtime owner; accepts trusted mount UID32011')
    print('PASS real UID33 cannot rename active or staged release under protected parent')
