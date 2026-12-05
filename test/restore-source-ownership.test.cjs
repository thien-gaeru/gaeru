'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
test('source restore rejects unsafe ancestors and UID 33 cannot rename active/staged releases',{
 skip:process.platform!=='linux'||process.getuid?.()!==0?'Requires isolated Linux root fixture to exercise UID 33 DAC':false,
 timeout:30000
},()=>{
 const result=spawnSync('python3',[path.join(__dirname,'restore-source-ownership.py')],{encoding:'utf8',timeout:25000});
 assert.equal(result.status,0,result.stdout+'\n'+result.stderr);console.log(result.stdout.trim());
});
