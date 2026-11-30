'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {Module,createRequire}=require('node:module');
const {spawnSync}=require('node:child_process');
const express=require('express');
const SOURCE=path.resolve(__dirname,'../src/persistent-assets.js');
const source=fs.readFileSync(SOURCE,'utf8');
const sourceRequire=createRequire(SOURCE);
const previousMediaRoot=process.env.MEDIA_ROOT,previousCacheEnabled=process.env.MEDIA_CACHE_ENABLED;
test.beforeEach(()=>{delete process.env.MEDIA_ROOT;process.env.MEDIA_CACHE_ENABLED='true';});
test.after(()=>{if(previousMediaRoot===undefined)delete process.env.MEDIA_ROOT;else process.env.MEDIA_ROOT=previousMediaRoot;if(previousCacheEnabled===undefined)delete process.env.MEDIA_CACHE_ENABLED;else process.env.MEDIA_CACHE_ENABLED=previousCacheEnabled;});

function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gaeru-safe-assets-')));
 const assets=path.join(root,'assets'),outside=path.join(root,'synthetic-outside');
 fs.mkdirSync(path.join(assets,'products'),{recursive:true});fs.mkdirSync(outside);
 const manifest={},servers=[];
 // Compile the exact production module with a private assets directory. Internal
 // libraries are real; only its responsive manifest is a per-test local fixture.
 const filename=path.join(root,'src/persistent-assets.js'),loaded=new Module(filename,module);
 loaded.filename=filename;loaded.paths=module.paths;
 loaded.require=id=>id==='../responsive-images.json'?manifest:sourceRequire(id);
 loaded._compile(source,filename);
 const write=(relative,bytes)=>{const file=path.join(assets,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,bytes);return file;};
 async function serve(pool=null,{onResponse,onHandled}={}){
  const app=express(),middleware=loaded.exports.serveAssets(pool);
  app.use((request,response,next)=>{onResponse?.(request,response);next();});
  app.use('/assets',(request,response,next)=>Promise.resolve(middleware(request,response,next)).finally(()=>onHandled?.()));
  // This mirrors the fallback that previously reopened an unsafe path after next().
  app.use('/assets',express.static(assets));
  const server=app.listen(0,'127.0.0.1');servers.push(server);
  await new Promise(resolve=>server.once('listening',resolve));
  return 'http://127.0.0.1:'+server.address().port+'/assets/';
 }
 t.after(async()=>{
  for(const server of servers){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}
  assert.ok(root.startsWith(fs.realpathSync(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});
 });
 return {root,assets,outside,manifest,write,serve};
}
function symlink(t,target,link,type='file'){
 try{fs.symlinkSync(target,link,process.platform==='win32'&&type==='dir'?'junction':type);return true;}
 catch(error){if(process.platform==='win32'&&['EPERM','EACCES','ENOTSUP'].includes(error.code)){t.skip('Windows account cannot create this real symlink; native Linux case is required');return false;}throw error;}
}
async function get(base,relative,options){const response=await fetch(base+relative,options);return {response,body:Buffer.from(await response.arrayBuffer())};}

test('local assets keep full, HEAD, conditional, suffix and bounded Range responses without buffering video',async t=>{
 const f=fixture(t);f.write('products/video.mp4','0123456789');f.write('products/plain.png','LOCAL_IMAGE');
 const base=await f.serve();
 const full=await get(base,'products/video.mp4');assert.equal(full.response.status,200);assert.equal(full.body.toString(),'0123456789');
 assert.equal(full.response.headers.get('accept-ranges'),'bytes');assert.equal(full.response.headers.get('x-content-type-options'),'nosniff');
 const head=await get(base,'products/video.mp4',{method:'HEAD'});assert.equal(head.response.status,200);assert.equal(head.body.length,0);assert.equal(head.response.headers.get('content-length'),'10');
 const notModified=await get(base,'products/video.mp4',{headers:{'Cache-Control':'max-age=0','If-None-Match':full.response.headers.get('etag')}});assert.equal(notModified.response.status,304);assert.equal(notModified.body.length,0);
 const since=await get(base,'products/video.mp4',{headers:{'Cache-Control':'max-age=0','If-Modified-Since':full.response.headers.get('last-modified')}});assert.equal(since.response.status,304);
 for(const [range,expected]of [['bytes=2-4','234'],['bytes=-3','789'],['bytes=7-','789']]){
  const result=await get(base,'products/video.mp4',{headers:{Range:range}});assert.equal(result.response.status,206);assert.equal(result.body.toString(),expected);
 }
 const invalid=await get(base,'products/video.mp4',{headers:{Range:'bytes=99-100'}});assert.equal(invalid.response.status,416);assert.equal(invalid.response.headers.get('content-range'),'bytes */10');
 const stale=await get(base,'products/video.mp4',{headers:{Range:'bytes=2-4','If-Range':'"stale"'}});assert.equal(stale.response.status,200);assert.equal(stale.body.toString(),'0123456789');
 const weak=await get(base,'products/video.mp4',{headers:{Range:'bytes=2-4','If-Range':full.response.headers.get('etag')}});assert.equal(weak.response.status,200);
 const image=await get(base,'products/plain.png');assert.equal(image.response.status,200);assert.equal(image.body.toString(),'LOCAL_IMAGE');assert.match(image.response.headers.get('cache-control'),/max-age=0/);
});
test('pregenerated WebP and AVIF manifest paths retain negotiation and conditional responses',async t=>{
 const f=fixture(t);f.write('products/base.webp','BASE');f.write('products/display.webp','WEBP_RENDITION');f.write('products/display.avif','AVIF_RENDITION');
 f.manifest['/assets/products/base.webp']=[{width:480,url:'/assets/products/display.webp',avifUrl:'/assets/products/display.avif'}];
 const base=await f.serve();const webp=await get(base,'products/base.webp?w=480',{headers:{Accept:'image/webp'}});
 assert.equal(webp.response.status,200);assert.equal(webp.body.toString(),'WEBP_RENDITION');assert.match(webp.response.headers.get('content-type'),/^image\/webp/);
 const avif=await get(base,'products/base.webp?w=480',{headers:{Accept:'image/avif'}});assert.equal(avif.response.status,200);assert.equal(avif.body.toString(),'AVIF_RENDITION');assert.match(avif.response.headers.get('content-type'),/^image\/avif/);
 const cached=await get(base,'products/base.webp?w=480',{headers:{'Cache-Control':'max-age=0',Accept:'image/avif','If-None-Match':avif.response.headers.get('etag')}});assert.equal(cached.response.status,304);
});
test('plain and width requests reject a leaf symlink before generic static fallback can reopen it',async t=>{
 const f=fixture(t),secret=path.join(f.outside,'secret.png');fs.writeFileSync(secret,'SYNTHETIC_OUTSIDE');
 if(!symlink(t,secret,path.join(f.assets,'products/linked.png')))return;
 const base=await f.serve();
 for(const suffix of ['','?w=480']){const result=await get(base,'products/linked.png'+suffix);assert.equal(result.response.status,404);assert.equal(result.body.includes(Buffer.from('SYNTHETIC_OUTSIDE')),false);}
});
test('parent and assets-root links are rejected for plain HTTP requests',async t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.outside,'secret.png'),'SYNTHETIC_OUTSIDE');
 if(!symlink(t,f.outside,path.join(f.assets,'products/linked'),'dir'))return;
 const base=await f.serve();let result=await get(base,'products/linked/secret.png');assert.equal(result.response.status,404);assert.equal(result.body.includes(Buffer.from('SYNTHETIC_OUTSIDE')),false);
 fs.renameSync(f.assets,path.join(f.root,'original-assets'));fs.mkdirSync(path.join(f.outside,'products'));fs.writeFileSync(path.join(f.outside,'products','secret.png'),'SYNTHETIC_OUTSIDE');
 if(!symlink(t,f.outside,f.assets,'dir'))return;
 result=await get(base,'products/secret.png');assert.equal(result.response.status,404);assert.equal(result.body.includes(Buffer.from('SYNTHETIC_OUTSIDE')),false);
});
test('unsafe pregenerated manifests cannot read outside assets or through links',async t=>{
 const f=fixture(t);f.write('products/base.webp','SAFE_BASE');fs.writeFileSync(path.join(f.outside,'secret.webp'),'SYNTHETIC_OUTSIDE');
 f.manifest['/assets/products/base.webp']=[{width:480,url:'/assets/../synthetic-outside/secret.webp'}];
 const base=await f.serve();const result=await get(base,'products/base.webp?w=480');assert.equal(result.response.status,200);assert.equal(result.body.toString(),'SAFE_BASE');
});
test('missing, oversized buffered reads, directory and malformed paths fail closed without static fallback',async t=>{
 const f=fixture(t);f.write('products/oversize.png','x');fs.truncateSync(path.join(f.assets,'products/oversize.png'),25*1024*1024+1);fs.mkdirSync(path.join(f.assets,'products/directory.png'));
 const base=await f.serve();
 for(const relative of ['products/missing.png','products/missing.png?w=480','products/oversize.png?w=480','products/directory.png']){const result=await get(base,relative);assert.equal(result.response.status,404);assert.match(result.response.headers.get('cache-control'),/no-store/);}
 const largeHead=await get(base,'products/oversize.png',{method:'HEAD'});assert.equal(largeHead.response.status,200);assert.equal(largeHead.response.headers.get('content-length'),String(25*1024*1024+1));
 const invalid=await get(base,'products/missing.png?w=999');assert.equal(invalid.response.status,400);
});
test('local image width cache policy respects enabled and disabled cache configuration',async t=>{
 const f=fixture(t);f.write('products/plain.png','SAFE');f.write('products/empty.vtt','');const base=await f.serve();
 const enabled=await get(base,'products/plain.png?w=480');assert.equal(enabled.response.status,200);assert.match(enabled.response.headers.get('cache-control'),/max-age=300/);
 process.env.MEDIA_CACHE_ENABLED='false';const disabled=await get(base,'products/plain.png?w=480');assert.equal(disabled.response.status,200);assert.match(disabled.response.headers.get('cache-control'),/max-age=0/);assert.equal(disabled.response.headers.get('cache-control').includes('immutable'),false);
 const empty=await get(base,'products/empty.vtt');assert.equal(empty.response.status,200);assert.equal(empty.body.length,0);assert.equal(empty.response.headers.get('content-length'),'0');
});
test('media-root row-missing video fallback still streams through the protected local descriptor',async t=>{
 const f=fixture(t);f.write('products/video.mp4','0123456789');process.env.MEDIA_ROOT=path.join(f.root,'synthetic-media');
 const base=await f.serve({query:async()=>({rows:[]})});const result=await get(base,'products/video.mp4',{headers:{Range:'bytes=3-5'}});assert.equal(result.response.status,206);assert.equal(result.body.toString(),'345');
});
test('leaf replacement between validation and opening is rejected instead of reading the new link',async t=>{
 const f=fixture(t),file=f.write('products/race.png','SAFE_OLD'),secret=path.join(f.outside,'secret.png');fs.writeFileSync(secret,'SYNTHETIC_OUTSIDE');
 const probe=path.join(f.assets,'products/probe.png');if(!symlink(t,secret,probe))return;fs.unlinkSync(probe);
 const base=await f.serve(),originalOpen=fsp.open;let replaced=false;
 fsp.open=async function(filename,...args){
  if(!replaced&&String(filename).replaceAll('\\','/').endsWith('/race.png')){replaced=true;fs.renameSync(file,file+'.original');fs.symlinkSync(secret,file,'file');}
  return originalOpen.call(this,filename,...args);
 };
 try{const result=await get(base,'products/race.png');assert.equal(replaced,true);assert.equal(result.response.status,404);assert.equal(result.body.includes(Buffer.from('SYNTHETIC_OUTSIDE')),false);}finally{fsp.open=originalOpen;}
});
test('Linux descriptor anchor survives a parent replacement without following the replacement symlink',async t=>{
 if(process.platform!=='linux'){t.skip('Requires native Linux procfs descriptor-relative opening');return;}
 const f=fixture(t);f.write('products/race/file.png','SAFE_OLD');fs.writeFileSync(path.join(f.outside,'file.png'),'SYNTHETIC_OUTSIDE');
 const base=await f.serve(),originalOpen=fsp.open;let replaced=false;
 fsp.open=async function(filename,...args){
  const handle=await originalOpen.call(this,filename,...args);
  if(!replaced&&String(filename).startsWith('/proc/self/fd/')&&String(filename).endsWith('/race')){replaced=true;fs.renameSync(path.join(f.assets,'products/race'),path.join(f.assets,'products/race-original'));fs.symlinkSync(f.outside,path.join(f.assets,'products/race'),'dir');}
  return handle;
 };
 try{const result=await get(base,'products/race/file.png');assert.equal(replaced,true);assert.equal(result.response.status,200);assert.equal(result.body.toString(),'SAFE_OLD');}finally{fsp.open=originalOpen;}
});
test('Linux procfs failure fails closed without an unanchored/static retry',async t=>{
 if(process.platform!=='linux'){t.skip('Requires native Linux procfs descriptor-relative opening');return;}
 const f=fixture(t);f.write('products/plain.png','SAFE');const base=await f.serve(),originalOpen=fsp.open;let blocked=0;
 fsp.open=async function(filename,...args){if(String(filename).startsWith('/proc/self/fd/')){blocked++;throw Object.assign(Error('synthetic procfs unavailable'),{code:'ENOENT'});}return originalOpen.call(this,filename,...args);};
 try{const result=await get(base,'products/plain.png');assert.ok(blocked>0);assert.equal(result.response.status,404);}finally{fsp.open=originalOpen;}
});
test('Linux FIFO is rejected without blocking before fstat validates the leaf type',async t=>{
 if(process.platform!=='linux'){t.skip('Requires a real native Linux FIFO');return;}
 const f=fixture(t),fifo=path.join(f.assets,'products/pipe.png');const made=spawnSync('mkfifo',[fifo],{encoding:'utf8',timeout:5000});assert.equal(made.status,0,made.stderr);
 const base=await f.serve();const result=await get(base,'products/pipe.png',{signal:AbortSignal.timeout(3000)});assert.equal(result.response.status,404);
});
test('Linux failed opens, HEAD, invalid ranges and aborted streams keep descriptor use bounded',async t=>{
 if(process.platform!=='linux'){t.skip('Requires /proc/self/fd and real Linux descriptor lifecycle');return;}
 const f=fixture(t);f.write('products/plain.png','SAFE');f.write('products/video.mp4','x');fs.truncateSync(path.join(f.assets,'products/video.mp4'),8*1024*1024);
 fs.writeFileSync(path.join(f.outside,'secret.png'),'SYNTHETIC_OUTSIDE');fs.symlinkSync(path.join(f.outside,'secret.png'),path.join(f.assets,'products/link.png'));
 const base=await f.serve();await get(base,'products/plain.png');const before=fs.readdirSync('/proc/self/fd').length;
 for(let i=0;i<20;i++){
  assert.equal((await get(base,'products/link.png')).response.status,404);
  assert.equal((await get(base,'products/video.mp4',{method:'HEAD'})).response.status,200);
  assert.equal((await get(base,'products/video.mp4',{headers:{Range:'bytes=999999999-'}})).response.status,416);
  await new Promise((resolve,reject)=>{const request=http.get(base+'products/video.mp4',response=>{response.once('data',()=>{response.destroy();request.destroy();});response.once('close',resolve);response.once('error',()=>{});});request.once('error',error=>{if(error.code==='ECONNRESET')resolve();else reject(error);});});
 }
 await new Promise(resolve=>setTimeout(resolve,40));const after=fs.readdirSync('/proc/self/fd').length;assert.ok(after<=before+6,`descriptor leak: before=${before}, after=${after}`);
});
test('supplemental public asset types stream with MIME, HEAD, cache and range metadata without expanding snapshot scope',async t=>{
 const f=fixture(t),types=[['fonts/font.woff','font/woff'],['fonts/font.woff2','font/woff2'],['fonts/font.ttf','font/ttf'],['brand/icon.svg','image/svg+xml'],['documents/guide.pdf','application/pdf'],['videos/clip.webm','video/webm'],['data/vietnam-addresses.json','application/json'],['root.png','image/png']];
 const {valid}=sourceRequire(SOURCE);
 for(const [relative]of types){assert.equal(valid(relative),false);f.write(relative,'PUBLIC_'+relative);}
 assert.equal(valid('products/example.png'),true);
 const base=await f.serve();
 for(const [relative,mime]of types){
  const full=await get(base,relative);assert.equal(full.response.status,200,relative);assert.equal(full.body.toString(),'PUBLIC_'+relative);assert.ok(full.response.headers.get('content-type').startsWith(mime),relative);assert.equal(full.response.headers.get('x-content-type-options'),'nosniff');
  const head=await get(base,relative,{method:'HEAD'});assert.equal(head.response.status,200);assert.equal(head.body.length,0);assert.equal(head.response.headers.get('content-length'),String(Buffer.byteLength('PUBLIC_'+relative)));
 }
 const font=await get(base,'fonts/font.woff');const conditional=await get(base,'fonts/font.woff',{headers:{'Cache-Control':'max-age=0','If-None-Match':font.response.headers.get('etag')}});assert.equal(conditional.response.status,304);
 const range=await get(base,'documents/guide.pdf',{headers:{Range:'bytes=0-5'}});assert.equal(range.response.status,206);assert.equal(range.body.toString(),'PUBLIC');
 f.write('fonts/font-abcdef123456.woff2','HASHED_FONT');const immutable=await get(base,'fonts/font-abcdef123456.woff2');assert.match(immutable.response.headers.get('cache-control'),/immutable/);
 process.env.MEDIA_CACHE_ENABLED='false';const uncached=await get(base,'fonts/font-abcdef123456.woff2');assert.match(uncached.response.headers.get('cache-control'),/max-age=0/);assert.equal(uncached.response.headers.get('cache-control').includes('immutable'),false);
});
test('supplemental public types and exact address JSON reject parent links before generic static fallback',async t=>{
 const f=fixture(t);for(const extension of ['svg','woff','woff2','ttf','pdf','webm'])fs.writeFileSync(path.join(f.outside,'secret.'+extension),'SYNTHETIC_OUTSIDE');
 fs.writeFileSync(path.join(f.outside,'vietnam-addresses.json'),'SYNTHETIC_OUTSIDE');
 if(!symlink(t,f.outside,path.join(f.assets,'products/linked'),'dir'))return;
 if(!symlink(t,f.outside,path.join(f.assets,'data'),'dir'))return;
 const base=await f.serve();
 for(const relative of [...['svg','woff','woff2','ttf','pdf','webm'].map(ext=>'products/linked/secret.'+ext),'data/vietnam-addresses.json']){
  const result=await get(base,relative);assert.equal(result.response.status,404,relative);assert.equal(result.body.includes(Buffer.from('SYNTHETIC_OUTSIDE')),false);assert.match(result.response.headers.get('cache-control'),/no-store/);
 }
});
test('supplemental delivery keeps hidden files and other JSON private and does not accept backslash aliases',async t=>{
 const f=fixture(t);f.write('data/private.json','NONPUBLIC_JSON');f.write('.hidden/private.svg','NONPUBLIC_SVG');f.write('products/.hidden.png','NONPUBLIC_PNG');f.write('brand/public.svg','PUBLIC');const base=await f.serve();
 for(const relative of ['data/private.json','.hidden/private.svg','products/.hidden.png','products/.hidden.png?w=480','brand%5cpublic.svg']){const result=await get(base,relative);assert.equal(result.response.status,404);assert.equal(result.body.includes(Buffer.from('NONPUBLIC')),false);}
});
test('media-root video closes a late local descriptor when the client aborts while the snapshot query is pending',async t=>{
 const f=fixture(t);f.write('products/video.mp4','x');fs.truncateSync(path.join(f.assets,'products/video.mp4'),8*1024*1024);fs.mkdirSync(path.join(f.root,'media'));process.env.MEDIA_ROOT=path.join(f.root,'media');
 let release,queried,responseClosed,handled;
 const queryStarted=new Promise(resolve=>queried=resolve),queryWait=new Promise(resolve=>release=resolve),closed=new Promise(resolve=>responseClosed=resolve),finished=new Promise(resolve=>handled=resolve);
 const pool={query:async()=>{queried();await queryWait;return {rows:[{mime_type:'video/mp4',storage_key:'site-assets/'+'a'.repeat(64)+'.mp4',byte_size:8*1024*1024,sha256:'a'.repeat(64)}]};}};
 const originalOpen=fsp.open,opened=[];
 fsp.open=async function(filename,...args){const handle=await originalOpen.call(this,filename,...args);if(String(filename).replaceAll('\\','/').endsWith('/video.mp4'))opened.push(handle);return handle;};
 try{
  const base=await f.serve(pool,{onResponse:(_request,response)=>response.once('close',responseClosed),onHandled:handled});
  const request=http.get(base+'products/video.mp4',response=>response.resume());request.on('error',()=>{});
  await queryStarted;request.destroy();await closed;release();await finished;
  assert.ok(opened.length>0,'synthetic missing-object path reaches the actual local video descriptor');
  assert.equal(opened.filter(handle=>handle.fd>=0).length,0,'client disconnected before the stream close listener existed');
 }finally{fsp.open=originalOpen;release();for(const handle of opened)await handle.close().catch(()=>{});}
});
