'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');

for(const cliArg of ['', 'status', 'stop', 'restart', 'reload']) {
 test('watchdog helper import leaves caller and operational state untouched with argv '+JSON.stringify(cliArg),t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gaeru-watchdog-import-'));
  t.after(()=>{
   const actual=fs.realpathSync(root),temporary=fs.realpathSync(os.tmpdir());
   assert.ok(actual.startsWith(temporary+path.sep+'gaeru-watchdog-import-'));
   fs.rmSync(actual,{recursive:true,force:true});
  });
  fs.mkdirSync(path.join(root,'scripts'));fs.mkdirSync(path.join(root,'node_modules/dotenv'),{recursive:true});
  fs.copyFileSync(path.join(__dirname,'../scripts/watchdog-supervisor.js'),path.join(root,'scripts/watchdog-supervisor.js'));
  fs.writeFileSync(path.join(root,'node_modules/dotenv/index.js'),"require('node:fs').writeFileSync('dotenv-loaded','unexpected import'); module.exports={config(){}};");
  const script=`
const fs=require('node:fs');
const childProcess=require('node:child_process');
childProcess.execFileSync=childProcess.spawn=()=>{throw Error('Import must not launch host commands');};
const originalKill=process.kill.bind(process);
process.kill=(pid,signal)=>{if(signal!==0)throw Error('Import must not signal another process');return originalKill(pid,signal);};
process.argv=['node','consumer',${JSON.stringify(cliArg)}];
const before=[process.stdout.listenerCount('error'),process.stderr.listenerCount('error')];
const loaded=require(${JSON.stringify(path.join(root,'scripts/watchdog-supervisor.js'))});
console.log('AFTER_IMPORT:'+JSON.stringify({exports:Object.keys(loaded).sort(),before,after:[process.stdout.listenerCount('error'),process.stderr.listenerCount('error')]}));
`;
  function run() {
   const env={PATH:process.env.PATH,HOME:root,USERPROFILE:root,PORT:'0'};
   if(process.env.SystemRoot)env.SystemRoot=process.env.SystemRoot;
   const result=spawnSync(process.execPath,['-e',script],{cwd:root,env,encoding:'utf8',timeout:5000,windowsHide:true});
   assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(result.signal,null);
   const line=result.stdout.trim();assert.ok(line.startsWith('AFTER_IMPORT:'),result.stdout);
   const observed=JSON.parse(line.slice('AFTER_IMPORT:'.length));
   assert.deepEqual(observed.exports,['shutdownGracefully','terminateProcessGracefully']);
   assert.deepEqual(observed.after,observed.before,'import must not attach process-stream handlers');
   assert.equal(result.stderr,'');
   assert.equal(fs.existsSync(path.join(root,'dotenv-loaded')),false,'import must not load environment configuration');
  }
  run();assert.equal(fs.existsSync(path.join(root,'logs')),false,'import must not create operational logs');
  fs.mkdirSync(path.join(root,'logs'));
  const values={'supervisor.pid':String(process.pid),'stop.signal':'keep-stop','reload.signal':'keep-reload'};
  for(const [name,value] of Object.entries(values))fs.writeFileSync(path.join(root,'logs',name),value);
  run();
  assert.deepEqual(fs.readdirSync(path.join(root,'logs')).sort(),Object.keys(values).sort());
  for(const [name,value] of Object.entries(values))assert.equal(fs.readFileSync(path.join(root,'logs',name),'utf8'),value);
 });
}
