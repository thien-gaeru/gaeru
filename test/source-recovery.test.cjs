'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
test('Linux source recovery preserves exact Git identity across old-new-old and rejects invalid backups before mutation',{
 skip:process.platform!=='linux'?'Requires Linux renameat2 and native Git/Python fixtures':false,
 timeout:120000
},()=>{
 const result=spawnSync('python3',[path.join(__dirname,'source-recovery-fixture.py')],{encoding:'utf8',timeout:110000});
 assert.equal(result.status,0,result.stdout+'\n'+result.stderr);assert.equal(result.signal,null);
 console.log(result.stdout.trim());
});
