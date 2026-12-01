'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),manifest=JSON.parse(fs.readFileSync(path.join(root,'infra/mi6/admin/package.json'))),lock=JSON.parse(fs.readFileSync(path.join(root,'infra/mi6/admin/package-lock.json')));
const {generateSbom,parseIntegrity}=require('../scripts/generate-sbom');
test('Mi6 admin exact dependency versions have official HTTPS tarball and strong locked content identity',()=>{
 for(const [name,version]of Object.entries(manifest.dependencies)){
  assert.match(version,/^\d+\.\d+\.\d+$/,'admin dependencies remain exact version pins');
  const entry=lock.packages['node_modules/'+name];assert.equal(entry.version,version);
  assert.equal(typeof entry.resolved,'string',name+' needs a resolved archive identity');
  const url=new URL(entry.resolved);assert.equal(url.protocol,'https:');assert.equal(url.hostname,'registry.npmjs.org');assert.equal(url.username,'');assert.equal(url.password,'');assert.equal(url.search,'');assert.equal(url.hash,'');
  const sri=parseIntegrity(entry.integrity);assert(sri.some(x=>x.alg==='SHA-512'&&/^[0-9a-f]{128}$/.test(x.content)),name+' needs a well-formed SHA-512 archive digest');
 }
});
test('generated source SBOM retains the admin archive hashes and complete declared reference graph',()=>{
 const bom=generateSbom({rootDir:root,timestamp:'2026-12-01T00:00:00.000Z'}),refs=new Set([bom.metadata.component['bom-ref'],...bom.components.map(x=>x['bom-ref'])]);
 for(const [name,version]of Object.entries(manifest.dependencies)){
  const component=bom.components.find(x=>x.name===name&&x.version===version&&x['bom-ref'].startsWith('mi6-admin:'));
  assert(component,name+' must be represented');assert(component.hashes?.some(x=>x.alg==='SHA-512'),name+' archive identity must survive SBOM generation');assert.deepEqual(component.hashes,parseIntegrity(lock.packages['node_modules/'+name].integrity));
 }
 for(const edge of bom.dependencies){assert(refs.has(edge.ref));for(const dependency of edge.dependsOn)assert(refs.has(dependency));}
});
