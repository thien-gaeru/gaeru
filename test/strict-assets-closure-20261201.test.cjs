'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),fsp=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {createHash}=require('node:crypto'),{Module,createRequire}=require('node:module');
const express=require('express');
const sourceFile=path.resolve(__dirname,'../src/persistent-assets.js');
const source=fs.readFileSync(sourceFile,'utf8'),sourceRequire=createRequire(sourceFile);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const originalEnvironment={MEDIA_ROOT:process.env.MEDIA_ROOT,MEDIA_CACHE_ENABLED:process.env.MEDIA_CACHE_ENABLED};
test.beforeEach(()=>{delete process.env.MEDIA_ROOT;process.env.MEDIA_CACHE_ENABLED='true';});
test.after(()=>{for(const [key,value]of Object.entries(originalEnvironment))if(value===undefined)delete process.env[key];else process.env[key]=value;});

function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'gaeru-safe-assets-'))),assets=path.join(root,'assets');
 fs.mkdirSync(assets);const caches=[],servers=[];
 // Compile byte-for-byte application source against a private on-disk asset tree.
 // Observe the real cache factory result; no application branch or helper is replaced.
 const filename=path.join(root,'src/persistent-assets.js'),loaded=new Module(filename,module);
 loaded.filename=filename;loaded.paths=module.paths;
 loaded.require=id=>id==='../responsive-images.json'?{}:id==='./lib/object-cache'?{
  createObjectCache(...args){const cache=sourceRequire(id).createObjectCache(...args);caches.push(cache);return cache;}
 }:sourceRequire(id);
 loaded._compile(source,filename);
 const write=(relative,bytes)=>{const filename=path.join(assets,relative);fs.mkdirSync(path.dirname(filename),{recursive:true});fs.writeFileSync(filename,bytes);return filename;};
 async function serve(pool=null){
  const app=express();app.use('/assets',loaded.exports.serveAssets(pool));
  app.use('/assets',express.static(assets));
  app.use((error,_request,response,_next)=>response.status(500).type('text/plain').send('Asset unavailable'));
  const server=app.listen(0,'127.0.0.1');servers.push(server);await new Promise(resolve=>server.once('listening',resolve));
  return'http://127.0.0.1:'+server.address().port+'/assets/';
 }
 t.after(async()=>{
  for(const server of servers){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  const temporary=fs.realpathSync(os.tmpdir());assert.ok(path.isAbsolute(root)&&root.startsWith(temporary+path.sep));
  assert.match(path.basename(root),/^gaeru-safe-assets-/);fs.rmSync(root,{recursive:true,force:true});
 });
 return{root,assets,caches,write,serve,warm:loaded.exports.warmStaticAssets};
}
async function get(url){const response=await fetch(url,{headers:{Accept:'image/webp'}});return{response,bytes:Buffer.from(await response.arrayBuffer())};}

test('synchronous stream setup or pipe failure closes the actual local descriptor and does not fall through to static',async t=>{
 for(const phase of ['create','pipe'])await t.test(phase,async t=>{
  const f=fixture(t),file=f.write('products/fault.png','PRIVATE_FIXTURE_IMAGE'),url=(await f.serve())+'products/fault.png';
  const actualOpen=fsp.open;let captured,raised=0,createdStream;
  fsp.open=async function(filename,...args){
   const handle=await actualOpen.call(this,filename,...args);
   if(String(filename).replaceAll('\\','/').endsWith('/fault.png')){
    captured=handle;const actualCreate=handle.createReadStream.bind(handle);
    handle.createReadStream=options=>{
     if(phase==='create'){raised++;throw Object.assign(Error('Synthetic stream setup EIO'),{code:'EIO'});}
     createdStream=actualCreate(options);createdStream.pipe=()=>{raised++;throw Object.assign(Error('Synthetic stream pipe EIO'),{code:'EIO'});};return createdStream;
    };
   }
   return handle;
  };
  try{
   const result=await get(url);assert.equal(raised,1);assert.equal(result.response.status,404);
   assert.equal(result.bytes.includes(Buffer.from('PRIVATE_FIXTURE_IMAGE')),false);
   assert.match(result.response.headers.get('cache-control'),/no-store/);
   assert.equal(captured.fd,-1);if(createdStream)assert.equal(createdStream.destroyed,true);
   assert.equal(fs.readFileSync(file,'utf8'),'PRIVATE_FIXTURE_IMAGE','The test must not alter the asset content');
  }finally{fsp.open=actualOpen;if(captured&&captured.fd!==-1)await captured.close().catch(()=>{});}
 });
});

test('startup local warmup reads actual asset bytes into the real bounded cache without querying a database',async t=>{
 const f=fixture(t),bytes=Buffer.from('WARMUP_LOCAL_BYTES'),filename=f.write('products/m3-description/12.webp',bytes);
 let queries=0;const pool={__gaeruCacheHooked:true,async query(){queries++;throw Error('Unconfigured local warmup must not query the database');}};
 await f.serve(pool);assert.equal(f.caches.length,1);assert.equal(f.caches[0].stats().entries,0);
 await f.warm(pool);
 assert.equal(queries,0);assert.deepEqual(f.caches[0].peek('local:products/m3-description/12.webp'),bytes);
 assert.deepEqual(f.caches[0].stats(),{bytes:bytes.length,entries:1,pending:0});
 fs.unlinkSync(filename);assert.deepEqual(f.caches[0].peek('local:products/m3-description/12.webp'),bytes,'Warmup retains the bytes in RAM independently of the file');
});

test('startup warmup skips unhooked pools and cache-disabled configurations without opening local assets',async t=>{
 const f=fixture(t);f.write('products/m3-description/12.webp','NOT_READ');
 const pool={__gaeruCacheHooked:false,async query(){throw Error('No DB expected');}};await f.serve(pool);
 const actualOpen=fsp.open;let opens=0;
 fsp.open=function(...args){opens++;return actualOpen.apply(this,args);};
 try{
  await f.warm(pool);assert.equal(f.caches[0].stats().entries,0);assert.equal(opens,0,'An unhooked pool must return before any asset open');
  pool.__gaeruCacheHooked=true;process.env.MEDIA_CACHE_ENABLED='false';await f.warm(pool);assert.equal(f.caches[0].stats().entries,0);assert.equal(opens,0,'Disabled cache must return before any asset open');
 }finally{fsp.open=actualOpen;}
});

function snapshotPool(bytes,overrides={}){
 const sha256=digest(bytes),row={path:'products/fallback.png',storage_key:'site-assets/'+sha256+'.png',byte_size:bytes.length,sha256,mime_type:'image/png',...overrides};
 const calls=[];return{calls,row,async query(sql,params){calls.push({sql,params});assert.match(sql,/SELECT \* FROM site_asset_snapshots WHERE path=\$1/);assert.deepEqual(params,['products/fallback.png']);return{rows:[row]};}};
}
function missingMedia(f){const root=path.join(f.root,'private-media');fs.mkdirSync(path.join(root,'site-assets'),{recursive:true});process.env.MEDIA_ROOT=root;return root;}

test('missing snapshot storage falls back to exact local bytes and then serves the verified cached bytes',async t=>{
 const f=fixture(t),bytes=Buffer.from('EXACT_LOCAL_SNAPSHOT_BYTES'),filename=f.write('products/fallback.png',bytes);missingMedia(f);
 const pool=snapshotPool(bytes),url=(await f.serve(pool))+'products/fallback.png';
 const first=await get(url);assert.equal(first.response.status,200);assert.deepEqual(first.bytes,bytes);
 assert.equal(first.response.headers.get('etag'),'"'+digest(bytes)+'"');assert.equal(first.response.headers.get('x-gaeru-asset-backend'),'media-root');
 assert.equal(pool.calls.length,1);assert.deepEqual(f.caches[0].peek(pool.row.storage_key),bytes);
 fs.writeFileSync(filename,'CHANGED_FILE_AFTER_CACHE');const second=await get(url);assert.equal(second.response.status,200);assert.deepEqual(second.bytes,bytes);
 assert.equal(pool.calls.length,1,'Snapshot metadata and verified fallback bytes are cached');
});

test('local fallback cannot substitute different bytes for the snapshot hash or declared size',async t=>{
 for(const mismatch of ['hash','size'])await t.test(mismatch,async t=>{
  const f=fixture(t),bytes=Buffer.from('LOCAL_BYTES_NOT_TO_DISCLOSE');f.write('products/fallback.png',bytes);missingMedia(f);
  const pool=snapshotPool(bytes,mismatch==='hash'?{sha256:'0'.repeat(64)}:{byte_size:bytes.length+1});
  const result=await get((await f.serve(pool))+'products/fallback.png');assert.equal(result.response.status,500);
  assert.equal(result.bytes.toString(),'Asset unavailable');assert.equal(result.bytes.includes(bytes),false);
  assert.equal(f.caches[0].stats().entries,0,'Unverified fallback bytes must not enter the media cache');
 });
});

test('a missing snapshot file and missing local fallback return unavailable without populating cache',async t=>{
 const f=fixture(t);missingMedia(f);const pool=snapshotPool(Buffer.from('UNAVAILABLE_SNAPSHOT'));
 const result=await get((await f.serve(pool))+'products/fallback.png');assert.equal(result.response.status,503);
 assert.match(result.response.headers.get('cache-control'),/no-store/);assert.equal(f.caches[0].stats().entries,0);
});

test('the upload compatibility handler counts legacy req.file in the shared cap before reading any buffer',async()=>{
 const {admin}=require('../src/product-workspace').createProductWorkspace({async query(){throw Error('No DB call is permitted for an oversized upload');}});
 const route=admin.stack.find(item=>item.route&&Array.isArray(item.route.path)&&item.route.path.includes('/catalog-images')&&item.route.methods.post);
 const handler=route.route.stack.at(-1).handle;let bufferReads=0,status,body;
 const unreadable=()=>Object.defineProperty({},'buffer',{get(){bufferReads++;throw Error('Oversized file batch must be rejected before buffer access');}});
 const request={files:{images:Array.from({length:10},unreadable)},file:unreadable(),body:{},query:{}};
 const response={status(code){status=code;return this;},json(value){body=value;return this;}};
 await handler(request,response,error=>{throw error;});
 assert.equal(status,400);assert.equal(body.error,'Tối đa 10 file ảnh mỗi lần tải lên.');assert.equal(bufferReads,0);
});
