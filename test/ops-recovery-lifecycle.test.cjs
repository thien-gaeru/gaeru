'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process'),crypto=require('node:crypto');
const ROOT=path.resolve(__dirname,'..');
const BASH=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/bash';
const posix=p=>process.platform==='win32'?p.replace(/\\/g,'/').replace(/^([A-Za-z]):/,(_,d)=>'/'+d.toLowerCase()):p;
const quote=s=>"'"+s.replace(/'/g,"'\\''")+"'";
// Match original absolute prefixes once: inserted fixture paths must never be remapped.
function mapHostPaths(source,root){return source.replace(/(?<![A-Za-z0-9_.-])\/(storage|etc\/init|usr\/local|userdata|run)(?=[/"'\s:]|$)/g,(_,prefix)=>`${root}/${prefix}`);}
function git(dir,...args){return cp.execFileSync('git',['-c',`safe.directory=${dir.replace(/\\/g,'/')}`,'-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();}
function write(p,s){fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s);}
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gaeru-ops-lifecycle-'));t.after(()=>{const real=fs.realpathSync(dir),temp=fs.realpathSync(os.tmpdir());assert.ok(real.startsWith(temp+path.sep));fs.rmSync(real,{recursive:true,force:true});});
 const active=path.join(dir,'storage/apps/gaeru'),releases=path.join(dir,'storage/releases'),target=path.join(releases,'target');
 fs.mkdirSync(target,{recursive:true});fs.mkdirSync(path.join(dir,'etc/init'),{recursive:true});fs.mkdirSync(path.join(dir,'run'),{recursive:true});
 for(const [p,s] of Object.entries({'src/app.js':'one','src/only-old.js':'old-only','src/cluster-master.js':'master','src/cluster.js':'cluster','src/schema-contract.js':'// stub','release-schema-contract.json':'{"contractVersion":1,"ordersTestFlag":{"supportedStates":["present_empty","absent"],"requireNoLegacyTestOrders":true},"migrationEpoch":"orders-test-flag-contract-v1"}','scripts/node-app.conf':'config','package.json':'{"name":"fixture","version":"1.0.0"}','package-lock.json':'{"version":"one"}'}))write(path.join(target,p),s);
 git(target,'init','--quiet');git(target,'add','.');git(target,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','old');const old=git(target,'rev-parse','HEAD');fs.cpSync(target,active,{recursive:true});
 write(path.join(target,'src/app.js'),'two');fs.unlinkSync(path.join(target,'src/only-old.js'));write(path.join(target,'src/only-new.js'),'new-only');write(path.join(target,'package-lock.json'),'{"version":"two"}');git(target,'add','.');git(target,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','new');const sha=git(target,'rev-parse','HEAD');
 const oldHash=crypto.createHash('sha256').update('{"version":"one"}').digest('hex'),newHash=crypto.createHash('sha256').update('{"version":"two"}').digest('hex');
 write(path.join(active,'node_modules/.gaeru-lock-sha256'),oldHash+'\n');write(path.join(active,'node_modules/fixture-dep/version'),'one');write(path.join(active,'media/customer.bin'),'private-media');write(path.join(active,'.env'),'private-fixture');write(path.join(active,'logs/keep'),'log');write(path.join(dir,'etc/init/node-app.conf'),'config');
 const cache=path.join(releases,'.node_modules_cache',newHash);write(path.join(cache,'.gaeru-lock-sha256'),newHash+'\n');write(path.join(cache,'fixture-dep/version'),'two');
 return{dir,active,releases,target,old,sha,oldHash,newHash,cache};
}
function run(f,scenario,entry='helper'){
 const root=posix(f.dir);
 const helper=mapHostPaths(fs.readFileSync(path.join(ROOT,'scripts/mi6-release-lifecycle.sh'),'utf8'),root);
 const stubs=`
SCENARIO=${quote(scenario)}
TRIGGERED=0
sleep(){ return 0; }
chown(){ printf '%s\n' "$*" >> ${quote(root+'/chown-calls')}; return 0; }
chmod(){ printf '%s\n' "$*" >> ${quote(root+'/chmod-calls')}; return 0; }
# Host ancestry is outside this mocked fixture. These tests prove lifecycle
# control flow only; Linux DAC and hostile-runtime proof live in the hardening tests.
gaeru_assert_external_directory(){ return 0; }
# Git Bash may emulate ln with a directory copy without symlink privileges. Link state is a stub here.
ln(){ printf '%s' "\${2:-}" > "\${3:-}"; }
flock(){ return 0; }
pgrep(){ printf 123; }
kill(){ if [ "$SCENARIO" = hup-failure ]; then return 9; fi; return 0; }
env(){
  if [[ " $* " == *" node - "* ]] && [ "\${GAERU_STAGE:-}" != '' ] && [[ " $* " == *" $GAERU_STAGE/node_modules "* ]]; then
    grep -Fq "0750 $GAERU_STAGE" ${quote(root+'/chmod-calls')} || return 66
    grep -Eq "(root|www-data):www-data $GAERU_STAGE" ${quote(root+'/chown-calls')} || return 67
  fi
  if [ "$SCENARIO" = cache-invalid ] && [[ " $* " == *" node - ${posix(f.cache)} "* ]]; then return 65; fi
  if [ "$SCENARIO" = schema-incompatible ] && [[ " $* " == *"/schema-contract.js "* ]]; then return 72; fi
  if [ "$SCENARIO" = active-verifier-blocks-legacy-rollback ] && [[ " $* " == *"${posix(f.active)}/src/schema-contract.js "* ]]; then return 74; fi
  if [ "$SCENARIO" = recovery-schema-incompatible ] && [[ " $* " == *"/schema-contract.js "* ]] && [[ " $* " == *"--release-dir ${posix(f.releases)}/.gaeru-preflight."* || " $* " == *"--release-dir ${posix(f.active)} "* ]]; then return 73; fi
  if printf '%s' "$*" | grep -q 'npm ci'; then
    if [ "$SCENARIO" = npm-failure ]; then return 42; fi
    mkdir -p "$GAERU_STAGE/node_modules/fixture-dep" || return 1
    printf two > "$GAERU_STAGE/node_modules/fixture-dep/version" || return 1
  fi
  return 0
}
cp(){
 if [ "$SCENARIO" = cache-copy-failure ] && [ "\${1:-}" = -a ] && [ "\${2:-}" = "${posix(f.cache)}" ]; then return 28; fi
 command cp "$@"
}
mv(){
 if [ "$SCENARIO" = swap-failure ] && [ "\${1:-}" = "\${GAERU_STAGE:-}/node_modules" ] && [ "\${2:-}" = "$APP_DIR/node_modules" ]; then return 18; fi
 if [ "$SCENARIO" = recovery-move-failure ] && [ "\${1:-}" = "$GAERU_RECOVERY_DIR/node_modules" ]; then return 19; fi
 command mv "$@" || return $?
 if [ "$SCENARIO" = interrupt-after-old-move ] && [ "\${2:-}" = "$GAERU_RECOVERY_DIR/node_modules" ]; then trap - INT; exit 130; fi
}
initctl(){
 printf '%s\n' "$*" >> ${quote(root+'/init-calls')}
 if [ "$1" = stop ] && [ "$SCENARIO" = already-stopped ]; then return 1; fi
 if [ "$1" = stop ] && [ "$SCENARIO" = denied-stop ]; then return 1; fi
 if [ "$1" = status ]; then
   if [ "$SCENARIO" = already-stopped ]; then printf 'node-app stop/waiting'; else printf 'node-app start/running, process 123'; fi
 fi
 return 0
}
gaeru_verify_ready(){
 if [ "$1" = "$EXPECTED_SHA" ] && { [ "$SCENARIO" = stale-worker ] || [ "$SCENARIO" = health-failure ] || [ "$SCENARIO" = recovery-move-failure ] || [ "$SCENARIO" = recovery-schema-incompatible ] || [ "$SCENARIO" = recovery-missing-manifest ]; }; then return 1; fi
 if [ "$SCENARIO" = recovery-health-failure ]; then return 1; fi
 return 0
}
`;
 let body='gaeru_lock\ngaeru_prepare_transaction\ngaeru_stage_dependencies\ngaeru_apply_release\ngaeru_activate_release '+(scenario==='hup-failure'?'hup':'restart')+'\n';
 if(scenario==='host-after-activation-failure')body+='gaeru_track_host_file "$NODE_CONF_PATH" ""\nprintf changed > "$NODE_CONF_PATH"\nfalse\n';
 body+='gaeru_commit_transaction\n';
 if(entry!=='helper'){
  const wrapper=fs.readFileSync(path.join(ROOT,'scripts',entry),'utf8').replace(/\r\n/g,'\n');
  body=wrapper.split(entry==='rollback-mi6.ps1'?"$remote = @'\n":"$remoteTemplate = @'\n")[1].split("\n'@")[0];
  body=mapHostPaths(body,root);
  body=body.replace('RELEASE_DIR="$RELEASES_ROOT/$TARGET_SHA"','RELEASE_DIR='+quote(posix(f.target)));
  body=body.replace('__LIFECYCLE_HELPERS__',helper+'\n'+stubs).replaceAll('__TARGET_SHA__',f.sha);
 }else body=helper+'\n'+stubs+'\n'+body;
 if(scenario==='npm-failure')fs.renameSync(f.cache,f.cache+'-disabled');
 const script=`#!/bin/bash\nset -Eeuo pipefail\nexport LC_ALL=C\nAPP_DIR=${quote(posix(f.active))}\nRELEASES_ROOT=${quote(posix(f.releases))}\nRELEASE_DIR=${quote(posix(f.target))}\nEXPECTED_SHA=${quote(f.sha)}\nDEPLOY_LOCK=${quote(root+'/run/lock')}\n${body}\n`;
 const file=path.join(f.dir,'run.sh');fs.writeFileSync(file,script);const result=cp.spawnSync(BASH,[posix(file)],{encoding:'utf8',timeout:process.platform==='win32'?45000:15000,windowsHide:true});return{...result,file};
}
function consistent(f,expected){assert.equal(fs.readFileSync(path.join(f.active,'src/app.js'),'utf8'),expected);assert.equal(fs.readFileSync(path.join(f.active,'node_modules/fixture-dep/version'),'utf8'),expected);assert.equal(fs.existsSync(path.join(f.active,'src/only-new.js')),expected==='two');assert.equal(fs.existsSync(path.join(f.active,'src/only-old.js')),expected==='one');assert.equal(fs.readFileSync(path.join(f.active,'media/customer.bin'),'utf8'),'private-media');assert.equal(fs.readFileSync(path.join(f.active,'.env'),'utf8'),'private-fixture');}
function recoveryOwnership(f){
 const calls=fs.readFileSync(path.join(f.dir,'chown-calls'),'utf8').trim().split('\n');
 // This file exists only in the old release: apply cannot produce its chown call.
 assert.ok(calls.includes('-h root:www-data '+posix(f.active)+'/src/only-old.js'),'recovery must make restored old-only files readable by www-data');
 assert.ok(calls.filter(s=>s==='root:www-data '+posix(f.active)+'/.git').length>=2,'Git metadata needs publisher ownership again after the recovery copy');
}

test('release fixture path mapping is single-pass under Linux /tmp and nested host prefixes',()=>{
 const root='/tmp/gaeru-ops-fixture';
 const original='"/storage/ubuntu/usr/local/bin/node" /usr/local/sbin/helper /etc/init/node-app.conf /userdata/file /run/lock HOME=/tmp';
 const expected=`"${root}/storage/ubuntu/usr/local/bin/node" ${root}/usr/local/sbin/helper ${root}/etc/init/node-app.conf ${root}/userdata/file ${root}/run/lock HOME=/tmp`;
 assert.equal(mapHostPaths(original,root),expected);
 assert.equal(mapHostPaths('/storage/ubuntu/usr/local/bin/node',root),root+'/storage/ubuntu/usr/local/bin/node');
 assert.equal(mapHostPaths('/tmp/already-local /custom/storage/file /storage-suffix',root),'/tmp/already-local /custom/storage/file /storage-suffix');
});

test('host tracker permits only the trusted storage root alias and rejects nested redirection',t=>{
 const helper=fs.readFileSync(path.join(ROOT,'scripts/mi6-release-lifecycle.sh'),'utf8');
 const extract=name=>{const start=helper.indexOf(name+'() {');assert.notEqual(start,-1);const end=helper.indexOf('\n}\n',start);assert.ok(end>start);return helper.slice(start,end+3);};
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gaeru-host-alias-'));
 t.after(()=>{const real=fs.realpathSync(dir),temp=fs.realpathSync(os.tmpdir());assert.ok(real.startsWith(temp+path.sep));fs.rmSync(real,{recursive:true,force:true});});
 const cases=[
  {name:'direct path',target:'/storage/gpu-ai-build/a.cpp',root:'/storage',canonical:'/storage/gpu-ai-build/a.cpp',pass:true},
  {name:'trusted root alias',target:'/storage/gpu-ai-build/a.cpp',root:'/userdata/storage',canonical:'/userdata/storage/gpu-ai-build/a.cpp',pass:true},
  {name:'wrong root alias',target:'/storage/gpu-ai-build/a.cpp',root:'/other/storage',canonical:'/other/storage/gpu-ai-build/a.cpp',pass:false},
  {name:'additional nested symlink',target:'/storage/gpu-ai-build/a.cpp',root:'/userdata/storage',canonical:'/userdata/storage/redirected/a.cpp',pass:false},
  {name:'alias exception never covers other roots',target:'/etc/init/node-app.conf',root:'/userdata/storage',canonical:'/userdata/storage/etc/init/node-app.conf',pass:false}
 ];
 for(const row of cases){
  const ledger=path.join(dir,'host-files');fs.writeFileSync(ledger,'');
  const script=`set -euo pipefail\nGAERU_RECOVERY_DIR=${quote(posix(dir))}\nTARGET=${quote(row.target)}\n`+
   `realpath(){ if [ "\${!#}" = "$TARGET" ]; then printf '%s' ${quote(row.canonical)}; elif [ "\${!#}" = /storage ]; then printf '%s' ${quote(row.root)}; else return 99; fi; }\n`+
   // Simulated host destinations are absent: this tests canonicalization, never reads host files.
   `[(){ if [[ "$#" = 3 && "$1" = '!' && "$2" = -L && "$3" = "$TARGET" ]]; then return 0; fi; if [[ "$#" = 2 && "$1" = -e && "$2" = "$TARGET" ]]; then return 1; fi; builtin [ "$@"; }\n`+
   `cp(){ printf 'UNEXPECTED_HOST_COPY' >&2; return 99; }\n`+
   extract('gaeru_host_path_allowed')+'\n'+extract('gaeru_track_host_file')+'\ngaeru_track_host_file "$TARGET" ""\n';
  const run=cp.spawnSync(BASH,['-s'],{input:script,encoding:'utf8',timeout:5000,windowsHide:true});
  assert.equal(run.error,undefined,row.name+': '+run.stderr);assert.equal(run.status===0,row.pass,row.name+': '+run.stderr);
  assert.doesNotMatch(run.stderr,/UNEXPECTED_HOST_COPY/);assert.equal(fs.readFileSync(ledger,'utf8').length>0,row.pass,row.name);
 }
});

for(const scenario of ['success','cache-invalid','cache-copy-failure','npm-failure','swap-failure','hup-failure','stale-worker','health-failure','host-after-activation-failure','interrupt-after-old-move','already-stopped']){
 test('release lifecycle: '+scenario,t=>{assert.ok(fs.existsSync(BASH),'Bash is required for operational release tests');const f=fixture(t),r=run(f,scenario);assert.equal(r.error,undefined,r.stderr);if(['success','already-stopped','cache-invalid'].includes(scenario)){assert.equal(r.status,0,r.stderr);consistent(f,'two');}else{assert.notEqual(r.status,0,r.stdout);consistent(f,'one');if(!['cache-copy-failure','npm-failure'].includes(scenario)){assert.match(r.stderr,/RECOVERY_VERIFIED=/,r.stderr);recoveryOwnership(f);}}if(scenario==='host-after-activation-failure')assert.equal(fs.readFileSync(path.join(f.dir,'etc/init/node-app.conf'),'utf8'),'config');});
}
for(const scenario of ['recovery-move-failure','recovery-health-failure','denied-stop']){
 test('release lifecycle preserves recovery assets: '+scenario,t=>{const f=fixture(t),r=run(f,scenario);assert.notEqual(r.status,0);assert.match(r.stderr,/RECOVERY_FAILED: preserve/,r.stderr);const backups=fs.readdirSync(f.releases).filter(n=>n.startsWith('.gaeru-recovery.'));assert.equal(backups.length,1);assert.equal(fs.readFileSync(path.join(f.releases,backups[0],'source/src/app.js'),'utf8'),'one');if(scenario==='recovery-move-failure')assert.equal(fs.readFileSync(path.join(f.releases,backups[0],'node_modules/fixture-dep/version'),'utf8'),'one');});
}
test('manual rollback renders the same embedded lifecycle and verifies source/dependency identity',t=>{const f=fixture(t),r=run(f,'success','rollback-mi6.ps1');assert.equal(r.status,0,r.stderr);consistent(f,'two');assert.match(r.stdout,/ROLLBACK_VERIFIED=/);});
test('DEP-01: schema compatibility gate blocks deploy and rollback before mutating APP_DIR when manifest missing or incompatible',t=>{
  const f1=fixture(t);
  fs.unlinkSync(path.join(f1.target,'release-schema-contract.json'));
  git(f1.target,'add','-A');git(f1.target,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','drop-manifest');
  f1.sha=git(f1.target,'rev-parse','HEAD');
  const r1=run(f1,'success','rollback-mi6.ps1');
  assert.notEqual(r1.status,0);assert.match(r1.stderr,/missing release-schema-contract\.json/i);consistent(f1,'one');
  const f2=fixture(t);
  const r2=run(f2,'schema-incompatible','rollback-mi6.ps1');
  assert.notEqual(r2.status,0);assert.match(r2.stderr,/Schema compatibility gate rejected/i);consistent(f2,'one');
  // CHECKOUT-ROLLBACK-01: active runtime verifier must run and block an incompatible legacy rollback even if the target verifier would pass
  const f3=fixture(t);
  const r3=run(f3,'active-verifier-blocks-legacy-rollback','rollback-mi6.ps1');
  assert.notEqual(r3.status,0);assert.match(r3.stderr,/Schema compatibility gate rejected/i);consistent(f3,'one');
});
test('REL-01: auto-recovery fails closed and preserves recovery assets if previous release lacks manifest or fails post-DDL schema gate',t=>{
  // Scenario C1: activation fails after DDL; previous release fails schema compatibility check BEFORE mutating APP_DIR back or restarting
  const f1=fixture(t);
  const r1=run(f1,'recovery-schema-incompatible');
  assert.notEqual(r1.status,0);
  assert.match(r1.stderr,/RECOVERY_SCHEMA_INCOMPATIBLE/);
  assert.match(r1.stderr,/RECOVERY_FAILED: preserve/);
  assert.equal(fs.readFileSync(path.join(f1.active,'src/app.js'),'utf8'),'two','incompatible auto-recovery must not overwrite APP_DIR back to previous source');
  assert.equal(fs.readdirSync(f1.releases).filter(n=>n.startsWith('.gaeru-preflight.')).length,0,'preflight dir must be cleaned up');
  const initCalls1=fs.readFileSync(path.join(f1.dir,'init-calls'),'utf8').trim().split('\n');
  // Restart should only have happened once (for the failed new release), NOT a second time for the incompatible previous release
  assert.equal(initCalls1.filter(c=>c.startsWith('start ')).length,1,'must not restart incompatible previous release');
  const backups1=fs.readdirSync(f1.releases).filter(n=>n.startsWith('.gaeru-recovery.'));
  assert.equal(backups1.length,1);

  // Scenario C2: previous active release pre-dated release-schema-contract.json; activation fails -> auto-recovery refuses before mutating APP_DIR back
  const f2=fixture(t);
  git(f2.active,'rm','--quiet','release-schema-contract.json');
  git(f2.active,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','legacy-no-manifest');
  const r2=run(f2,'recovery-missing-manifest');
  assert.notEqual(r2.status,0);
  assert.match(r2.stderr,/RECOVERY_SCHEMA_INCOMPATIBLE:.*missing release-schema-contract\.json/);
  assert.match(r2.stderr,/RECOVERY_FAILED: preserve/);
  const backups2=fs.readdirSync(f2.releases).filter(n=>n.startsWith('.gaeru-recovery.'));
  assert.equal(backups2.length,1);
});

test('OPS-03: pre-deploy warns on missing active manifest, fails closed under GAERU_REQUIRE_PREVIOUS_MANIFEST=1, and rehearses post-DDL compatible rollback',t=>{
  // 1. Default mode emits pre-deploy warning when active release lacks release-schema-contract.json
  const fWarn=fixture(t);
  git(fWarn.active,'rm','--quiet','release-schema-contract.json');
  git(fWarn.active,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','legacy-no-manifest');
  const rWarn=run(fWarn,'success');
  assert.equal(rWarn.status,0,rWarn.stderr);
  assert.match(rWarn.stderr,/WARNING: Active release .* missing release-schema-contract\.json/);
  consistent(fWarn,'two');

  // 2. Strict mode GAERU_REQUIRE_PREVIOUS_MANIFEST=1 fails closed BEFORE mutating APP_DIR
  const fStrict=fixture(t);
  git(fStrict.active,'rm','--quiet','release-schema-contract.json');
  git(fStrict.active,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','legacy-no-manifest');
  const prevEnv=process.env.GAERU_REQUIRE_PREVIOUS_MANIFEST;
  process.env.GAERU_REQUIRE_PREVIOUS_MANIFEST='1';
  let rStrict;
  try { rStrict=run(fStrict,'success'); } finally {
    if (prevEnv === undefined) delete process.env.GAERU_REQUIRE_PREVIOUS_MANIFEST;
    else process.env.GAERU_REQUIRE_PREVIOUS_MANIFEST=prevEnv;
  }
  assert.notEqual(rStrict.status,0);
  assert.match(rStrict.stderr,/GAERU_REQUIRE_PREVIOUS_MANIFEST=1 rejected deploy/);
  consistent(fStrict,'one');

  // 3. Post-DDL compatible rollback rehearsal: new release adds additive migration file,
  // activation fails health check -> auto-recovery verifies previous manifest compatibility and boots previous release cleanly
  const fRehearse=fixture(t);
  write(path.join(fRehearse.target,'db/additive-rehearsal-20261207.sql'),'-- additive rehearsal migration\n');
  git(fRehearse.target,'add','.');
  git(fRehearse.target,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--quiet','-m','additive-ddl');
  fRehearse.sha=git(fRehearse.target,'rev-parse','HEAD');
  const rRehearse=run(fRehearse,'health-failure');
  assert.notEqual(rRehearse.status,0);
  assert.match(rRehearse.stderr,/RECOVERY_VERIFIED=/,rRehearse.stderr);
  consistent(fRehearse,'one');
  assert.equal(fs.existsSync(path.join(fRehearse.active,'db/additive-rehearsal-20261207.sql')),false);
  recoveryOwnership(fRehearse);
});
