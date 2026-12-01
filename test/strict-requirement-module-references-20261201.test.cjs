'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
test('candidate requirement module references identify maintained files while remaining proposed requirements',()=>{
 const root=path.resolve(__dirname,'..'),document=JSON.parse(fs.readFileSync(path.join(root,'docs/quality/candidate-requirements.json')));
 assert.equal(document.status,'PROPOSED_PENDING_OWNER_APPROVAL');assert(document.requirements.length>0);
 const ids=new Set();
 for(const requirement of document.requirements){
  assert(!ids.has(requirement.id),'requirement IDs must remain unique');ids.add(requirement.id);
  assert(Array.isArray(requirement.modules),requirement.id+' needs an explicit module list');
  if(requirement.modules.length===0){
   // Operational targets are defined by the acceptance profile, rather than a
   // fictitious application module. They must still bind a maintained source.
   assert(requirement.sources.some(reference=>{const name=reference.replace(/:\d+$/,'');return !path.isAbsolute(name)&&!name.split(/[\\/]/).includes('..')&&fs.existsSync(path.join(root,name))&&fs.statSync(path.join(root,name)).isFile();}),requirement.id+' needs a maintained policy/document source');
  }
  for(const name of requirement.modules){
   assert.equal(typeof name,'string');assert(!path.isAbsolute(name));assert(!name.split(/[\\/]/).includes('..'));
   const file=path.resolve(root,name),relative=path.relative(root,file);assert(relative&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative));
   assert(fs.statSync(file).isFile(),requirement.id+' refers to a missing maintained module: '+name);
  }
 }
 // File-reference validity does not establish mandatory scope, test coverage or
 // owner acceptance. Keep the source document's proposed state above explicit.
});
