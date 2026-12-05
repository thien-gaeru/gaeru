'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
test('Linux configuration recovery rejects unapproved archive paths and unsafe targets before mutation',{
 skip:process.platform!=='linux'?'Requires Linux dir_fd and O_NOFOLLOW':false,
 timeout:120000
},()=>{
 const result=spawnSync('python3',[path.join(__dirname,'config-restore-safety-fixture.py')],{encoding:'utf8',timeout:110000});
 assert.equal(result.status,0,result.stdout+'\n'+result.stderr);assert.equal(result.signal,null);
 console.log(result.stdout.trim());
});
