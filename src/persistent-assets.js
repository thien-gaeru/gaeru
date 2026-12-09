'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),{constants}=require('node:fs'),{createHash,randomUUID}=require('node:crypto');
const sharp=require('sharp');
const disk=require('./lib/file-library-storage'),filesystem=require('./lib/filesystem-media');
const {createObjectCache}=require('./lib/object-cache');
const {qualifiesForSelectiveAvif,encodeAvif,SAVINGS_RATIO}=require('./lib/selective-avif');
const types={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.avif':'image/avif','.ico':'image/x-icon','.mp4':'video/mp4','.vtt':'text/vtt; charset=utf-8'};
const valid=relative=>typeof relative==='string'&&/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(relative)&&!relative.split('/').some(p=>p==='.'||p==='..')&&Object.hasOwn(types,path.posix.extname(relative).toLowerCase());
// These extra public files are served from the release tree, but are not part
// of the persistent snapshot/image-conversion allowlist in valid().
const publicLocalTypes=Object.freeze({...types,'.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.pdf':'application/pdf','.webm':'video/webm'});
function publicLocalType(relative){
 if(relative==='data/vietnam-addresses.json')return 'application/json; charset=utf-8';
 return publicLocalTypes[path.posix.extname(relative).toLowerCase()]||null;
}
function publicLocalPathAllowed(relative){
 return !relative.includes('\0')&&!relative.includes('\\')&&!path.isAbsolute(relative)&&!relative.split('/').some(part=>!part||part.startsWith('.'));
}
function localStaticCacheControl(relative){
 return /-[0-9a-f]{8,32}\.(?:webp|png|jpe?g|woff2?|avif)$/i.test(relative)&&process.env.MEDIA_CACHE_ENABLED!=='false'?'public, max-age=31536000, immutable':'public, max-age=0, must-revalidate';
}

const ASSETS_ROOT=path.resolve(__dirname,'..','assets');
function resolveSafeAssetPath(relPath){
 if(typeof relPath!=='string'||!relPath||relPath.includes('\0')||relPath.includes('\\')||path.isAbsolute(relPath))return null;
 const resolved=path.resolve(ASSETS_ROOT,relPath);
 if(!resolved.startsWith(ASSETS_ROOT+path.sep))return null;
 return resolved;
}

const MAX_LOCAL_ASSET_BYTES=25*1024*1024;
const unsafeLocalAsset=()=>Object.assign(Error('SITE_ASSET_UNSAFE'),{code:'SITE_ASSET_UNSAFE',status:404});
const sameFile=(left,right)=>left.dev===right.dev&&left.ino===right.ino;
const samePath=(left,right)=>process.platform==='win32'?left.toLowerCase()===right.toLowerCase():left===right;
function containedLocalAsset(root,relative){
 if(typeof relative!=='string'||!relative||relative.includes('\0')||relative.includes('\\')||path.isAbsolute(relative))throw unsafeLocalAsset();
 const base=path.resolve(root),filename=path.resolve(base,relative);
 if(!filename.startsWith(base+path.sep))throw unsafeLocalAsset();
 return filename;
}
function regularLocalAsset(stat,{maxBytes=MAX_LOCAL_ASSET_BYTES,allowEmpty=false}={}){
 if(!stat.isFile()||!Number.isSafeInteger(stat.size)||stat.size<(allowEmpty?0:1)||stat.size>maxBytes)throw unsafeLocalAsset();
 return stat;
}
async function openLocalAsset(relative,root=ASSETS_ROOT,options={}){
 const filename=containedLocalAsset(root,relative),parsed=path.parse(filename),parts=filename.slice(parsed.root.length).split(path.sep).filter(Boolean);
 let handle;
 if(process.platform==='linux'){
  // Node has no openat API. Linux procfs anchors each component to an open parent
  // descriptor; O_NOFOLLOW rejects links without a realpath-then-open race. Keep
  // all parent handles until the leaf is open, and fail closed if procfs is absent.
  if(!constants.O_DIRECTORY||!constants.O_NOFOLLOW)throw unsafeLocalAsset();
  const directories=[],flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
  try{
   let directory=await fs.open(parsed.root,flags);directories.push(directory);
   for(const part of parts.slice(0,-1)){
    directory=await fs.open('/proc/self/fd/'+directory.fd+'/'+part,flags);directories.push(directory);
   }
   handle=await fs.open('/proc/self/fd/'+directory.fd+'/'+parts.at(-1),constants.O_RDONLY|constants.O_NOFOLLOW|(constants.O_NONBLOCK||0));
   return {handle,stat:regularLocalAsset(await handle.stat(),options)};
  }catch(error){
   if(handle)await handle.close().catch(()=>{});
   // Do not retry an unanchored path when procfs/NOFOLLOW cannot open it.
   if(['ELOOP','ENOTDIR'].includes(error.code))throw unsafeLocalAsset();
   throw error;
  }finally{await Promise.allSettled(directories.map(directory=>directory.close()));}
 }
 // Portable fallback: reject every link, then recheck ancestry and leaf identity
 // against the opened handle before reading. Source ancestry must remain protected
 // from untrusted writers; this is not a portable replacement for openat semantics.
 const ancestors=[];let current=parsed.root;
 try{
  for(const part of [null,...parts.slice(0,-1)]){
   if(part!==null)current=path.join(current,part);
   const stat=await fs.lstat(current);
   if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(path.resolve(await fs.realpath(current)),current))throw unsafeLocalAsset();
   ancestors.push({filename:current,stat});
  }
  const before=await fs.lstat(filename);
  if(before.isSymbolicLink())throw unsafeLocalAsset();
  regularLocalAsset(before,options);
  handle=await fs.open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW||0)|(constants.O_NONBLOCK||0));
  const stat=regularLocalAsset(await handle.stat(),options);
  if(!sameFile(before,stat))throw unsafeLocalAsset();
  for(const ancestor of ancestors){
   const after=await fs.lstat(ancestor.filename);
   if(!after.isDirectory()||after.isSymbolicLink()||!sameFile(ancestor.stat,after)||!samePath(path.resolve(await fs.realpath(ancestor.filename)),ancestor.filename))throw unsafeLocalAsset();
  }
  const after=await fs.lstat(filename);
  if(after.isSymbolicLink()||!sameFile(after,stat))throw unsafeLocalAsset();
  return {handle,stat};
 }catch(error){if(handle)await handle.close().catch(()=>{});throw error;}
}
async function readLocalAsset(relative,root=ASSETS_ROOT){
 const {handle}=await openLocalAsset(relative,root);
 try{return await handle.readFile();}finally{await handle.close();}
}


async function streamLocalAsset(req,res,relative,mime,cacheControl){
 const opened=await openLocalAsset(relative,ASSETS_ROOT,{maxBytes:Number.MAX_SAFE_INTEGER,allowEmpty:true});let stream;
 try{
  if(res.destroyed||res.writableEnded){await opened.handle.close();return res;}
  const stat=opened.stat,total=stat.size,etag='W/"'+total.toString(16)+'-'+Math.trunc(stat.mtimeMs).toString(16)+'"';
  res.type(mime).set({'Cache-Control':cacheControl,'ETag':etag,'Last-Modified':stat.mtime.toUTCString(),'Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff','X-GAERU-Asset-Backend':'local-fallback'});
  if(req.fresh){await opened.handle.close();return res.status(304).end();}
  if(req.method==='HEAD'||total===0){await opened.handle.close();return res.set('Content-Length',String(total)).end();}
  let start=0,end=total-1,partial=false;
  const range=req.headers.range,ifRange=req.headers['if-range'];
  // If-Range requires a strong tag or a sufficiently recent HTTP date. Local
  // metadata tags intentionally remain weak, like the previous static handler.
  const rangeAllowed=!ifRange||!ifRange.includes('"')&&Number.isFinite(Date.parse(ifRange))&&Date.parse(ifRange)>=Math.floor(stat.mtimeMs/1000)*1000;
  if(range&&rangeAllowed){
   const match=/^bytes=(\d*)-(\d*)$/.exec(range);let first,last;
   if(match&&(match[1]||match[2])){
    if(!match[1]){const suffix=Number(match[2]);if(Number.isSafeInteger(suffix)&&suffix>0){first=Math.max(0,total-suffix);last=total-1;}}
    else{first=Number(match[1]);last=match[2]?Number(match[2]):total-1;if(Number.isSafeInteger(last))last=Math.min(last,total-1);else first=undefined;}
   }
   if(!Number.isSafeInteger(first)||first<0||first>=total||!Number.isSafeInteger(last)||last<first){await opened.handle.close();return res.status(416).set('Content-Range','bytes */'+total).end();}
   start=first;end=last;partial=true;
  }
  stream=opened.handle.createReadStream({start,end,autoClose:true});
  stream.on('error',()=>{opened.handle.close().catch(()=>{});if(!res.headersSent)res.sendStatus(500);else res.destroy();});
  res.on('close',()=>{if(!stream.destroyed)stream.destroy();});
  if(partial)res.status(206).set('Content-Range',`bytes ${start}-${end}/${total}`);
  res.set('Content-Length',String(end-start+1));
  return stream.pipe(res);
 }catch(error){if(stream&&!stream.destroyed)stream.destroy();await opened.handle.close().catch(()=>{});throw error;}
}

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const widths=[480,800,1200,1600];
const snapshotCaches=new WeakMap();
const assetCaches=new WeakMap();
const verifiedVideoFiles=new Map();
let snapshotEpoch=0;
let last={state:'not-configured',files:0};
const IS_ARM64 = process.arch === 'arm64';
const MAX_SNAPSHOT_CACHE_BYTES = IS_ARM64 ? 8 * 1024 * 1024 : 16 * 1024 * 1024;
const MAX_SINGLE_SNAPSHOT_BYTES = 4 * 1024 * 1024;
function estimateSnapshotRowBytes(row){
 if(!row||typeof row!=='object')return 256;
 let b=256;
 if(Buffer.isBuffer(row.content))b+=row.content.length;
 else if(typeof row.content==='string')b+=Buffer.byteLength(row.content,'utf8');
 if(typeof row.sha256==='string')b+=row.sha256.length;
 if(typeof row.mime_type==='string')b+=row.mime_type.length;
 return b;
}
function clearAssetSnapshotCache(pool,{all=false}={}){
 if(all){snapshotEpoch++;preAvifCache.clear();preWebpCache.clear();verifiedVideoFiles.clear();}
 if(pool&&typeof pool==='object'){
  const state=snapshotCaches.get(pool);
  if(state)snapshotCaches.delete(pool);
 }
}
async function getCachedSnapshotRow(pool,relative,loader){
 if(!pool||process.env.MEDIA_CACHE_ENABLED==='false')return loader();
 let state=snapshotCaches.get(pool);
 if(!state){state={rows:new Map(),pending:new Map(),bytes:0,epoch:snapshotEpoch};snapshotCaches.set(pool,state);}
 else if(state.epoch!==snapshotEpoch){state.rows.clear();state.pending.clear();state.bytes=0;state.epoch=snapshotEpoch;}
 const now=Date.now(),hit=state.rows.get(relative);
 if(hit&&hit.until>now){state.rows.delete(relative);state.rows.set(relative,hit);return hit.row;}
 if(hit){state.bytes=Math.max(0,state.bytes-(hit.bytes||0));state.rows.delete(relative);}
 if(state.pending.has(relative))return state.pending.get(relative);
 const epoch = snapshotEpoch;
 const task=Promise.resolve().then(loader).then(row=>{
  if(row && snapshotCaches.get(pool)===state && epoch===snapshotEpoch && state.pending.get(relative)===task){
   const rowBytes=estimateSnapshotRowBytes(row);
   if(rowBytes<=MAX_SINGLE_SNAPSHOT_BYTES){
    if(state.rows.has(relative)){const prev=state.rows.get(relative);state.bytes=Math.max(0,state.bytes-(prev?.bytes||0));state.rows.delete(relative);}
    while((state.rows.size>=512||state.bytes+rowBytes>MAX_SNAPSHOT_CACHE_BYTES)&&state.rows.size>0){
     const oldestKey=state.rows.keys().next().value;
     const oldest=state.rows.get(oldestKey);
     state.bytes=Math.max(0,state.bytes-(oldest?.bytes||0));
     state.rows.delete(oldestKey);
    }
    state.rows.set(relative,{row,until:Date.now()+600000,bytes:rowBytes});
    state.bytes+=rowBytes;
   }
  }
  return row;
 }).finally(()=>{if(state.pending.get(relative)===task)state.pending.delete(relative);});
 state.pending.set(relative,task);
 return task;
}
let responsiveMap = null;
function getResponsiveMap() {
  if (!responsiveMap) {
    try { responsiveMap = require('../responsive-images.json'); } catch (_) { responsiveMap = {}; }
  }
  return responsiveMap;
}

// GAERU IMG-03 / A08: In-memory byte-capped LRU cache for pre-generated AVIF (16 MiB max) to prevent unbounded RSS growth
class ByteCappedLruCache {
  constructor(maxBytes = 16 * 1024 * 1024) {
    this.maxBytes = maxBytes;
    this.currentBytes = 0;
    this.map = new Map();
  }
  get(key) {
    const item = this.map.get(key);
    if (!item) return null;
    this.map.delete(key);
    this.map.set(key, item);
    return item.value;
  }
  has(key) {
    return this.map.has(key);
  }
  set(key, value) {
    const bytes = (value?.buffer?.length || 0) + 128;
    if (bytes > this.maxBytes) return;
    if (this.map.has(key)) {
      this.currentBytes -= this.map.get(key).bytes;
      this.map.delete(key);
    }
    while (this.currentBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      const oldest = this.map.get(oldestKey);
      this.currentBytes -= oldest.bytes;
      this.map.delete(oldestKey);
    }
    this.map.set(key, { value, bytes });
    this.currentBytes += bytes;
  }
  clear() {
    this.map.clear();
    this.currentBytes = 0;
  }
}
const preAvifCache = new ByteCappedLruCache(IS_ARM64 ? 6 * 1024 * 1024 : 16 * 1024 * 1024);
const preWebpCache = new ByteCappedLruCache(IS_ARM64 ? 8 * 1024 * 1024 : 12 * 1024 * 1024);

async function getPreGeneratedWebp(relative, width = null) {
  if (!width) return null;
  const cacheKey = relative + ':w=' + width;
  if (preWebpCache.has(cacheKey)) {
    return preWebpCache.get(cacheKey);
  }
  let buffer = null;
  const map = getResponsiveMap();
  const variants = map['/assets/' + relative];
  const match = variants?.find(v => v.width === width || v.url.includes('-display-' + width + '-'));
  if (match?.url) {
    try {
      buffer = await readLocalAsset(match.url.replace(/^\/assets\//, ''));
    } catch (_) {}
  }
  if (!buffer && relative && relative.endsWith('.webp')) {
    try {
      buffer = await readLocalAsset(relative.replace(/\.webp$/, '-w' + width + '.webp'));
    } catch (_) {}
  }
  if (buffer) {
    const entry = {
      buffer,
      etag: '"' + hash(buffer) + '-w' + width + '"'
    };
    preWebpCache.set(cacheKey, entry);
    return entry;
  }
  return null;
}

async function getPreGeneratedAvif(relative, width = null) {
  const cacheKey = relative + (width ? ':w=' + width : '');
  if (preAvifCache.has(cacheKey)) {
    return preAvifCache.get(cacheKey);
  }
  let buffer = null;
  if (width) {
    const map = getResponsiveMap();
    const variants = map['/assets/' + relative];
    const match = variants?.find(v => v.width === width || v.url.includes('-display-' + width + '-'));
    if (match?.avifUrl) {
      try {
        buffer = await readLocalAsset(match.avifUrl.replace(/^\/assets\//, ''));
      } catch (_) {}
    }
    if (!buffer && relative && relative.endsWith('.webp')) {
      try {
        buffer = await readLocalAsset(relative.replace(/\.webp$/, '-w' + width + '.avif'));
      } catch (_) {}
    }
    if (!buffer) return null;
  } else if (relative && relative.endsWith('.webp')) {
    try {
      buffer = await readLocalAsset(relative.replace(/\.webp$/, '.avif'));
    } catch (_) {}
  }
  if (buffer) {
    const entry = {
      buffer,
      etag: '"' + hash(buffer) + (width ? '-w' + width : '') + '-avif"'
    };
    preAvifCache.set(cacheKey, entry);
    return entry;
  }
  return null;
}

async function readVerifiedSnapshot(row, relative) {
  let bytes;
  try { bytes = await disk.read(row.storage_key); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    bytes = await readLocalAsset(relative);
  }
  if (bytes.length !== Number(row.byte_size) || hash(bytes) !== row.sha256) throw Error('SITE_ASSET_INTEGRITY');
  return bytes;
}

function videoIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function verifyVideoSnapshot(handle, row) {
  const stat = await handle.stat({ bigint: true });
  const identity = videoIdentity(stat);
  if (Number(stat.size) !== Number(row.byte_size)) throw Error('SITE_ASSET_INTEGRITY');
  if (verifiedVideoFiles.get(identity) === row.sha256) return;
  const digest = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  for (let offset = 0; offset < Number(stat.size);) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(stat.size) - offset), offset);
    if (!bytesRead) throw Error('SITE_ASSET_INTEGRITY');
    digest.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (digest.digest('hex') !== row.sha256 || videoIdentity(await handle.stat({ bigint: true })) !== identity) {
    throw Error('SITE_ASSET_INTEGRITY');
  }
  if (verifiedVideoFiles.size >= 128) verifiedVideoFiles.delete(verifiedVideoFiles.keys().next().value);
  verifiedVideoFiles.set(identity, row.sha256);
}

async function warmStaticAssets(pool){
 if(!pool||!pool.__gaeruCacheHooked||process.env.MEDIA_CACHE_ENABLED==='false')return;
 const cache=assetCaches.get(pool);
 if(!cache)return;
 const m3Paths=[12,1,2,3,4,6,7,8,10,11,9].map(n=>'products/m3-description/'+n+'.webp');
 const k9Paths=[1,2,3,4,5,6,7,8].map(n=>'products/k9-description/'+n+'.webp');
 const hotSnapshots=[
  'brand/gaeru-email-logo.png',
  'brand/gaeru-logo.webp',
  'brand/momo-logo.webp',
  'brand/momo-logo.png',
  'products/k9.webp',
  'products/k9-display-480-f7433a67675b.webp',
  'products/k9-display-800-19cce68491be.webp',
  'products/k9-display-1200-f877678d28f9.webp',
  'products/m3-home-cutout.webp',
  'products/m3-home-cutout-display-480-95e9e4d1416c.webp',
  'products/m3-home-cutout-display-800-2d66fc21b488.webp',
  'products/m3-home-cutout-display-1200-44fa9ac360ff.webp',
  'products/p01.webp',
  'products/p01-display-480-3006d4ac291d.webp',
  'products/p01-display-800-b1693527696c.webp',
  'products/g1-ultra-874bf1d3db77.webp',
  'products/g1-ultra-874bf1d3db77-display-480-19288308445b.webp',
  'products/g1-ultra-874bf1d3db77-display-800-a5a917ef6f29.webp',
  'products/g1-ultra-874bf1d3db77-display-1200-2cdd248bb3fc.webp',
  'products/p185-cutout-1cc9dfde9fa3.webp',
  'products/p185-cutout-display-480-0992b5f5e3ed.webp',
  'products/p185-cutout-display-800-5b0e6749a14c.webp',
  'products/p185-cutout-display-1200-532b0dc167e2.webp'
 ];
 // GAERU F-05: Startup warmup only prefetches existing bytes into RAM cache; no runtime Sharp/AVIF re-encoding at boot.
 if(filesystem.configured()){
  for(const rel of hotSnapshots){
   try{
    const row=await getCachedSnapshotRow(pool,rel,async()=>(await pool.query('SELECT * FROM site_asset_snapshots WHERE path=$1',[rel])).rows[0]);
    if(row){
     await cache.get(row.storage_key,()=>readVerifiedSnapshot(row,rel));
    }
    await getPreGeneratedAvif(rel,null);
   }catch{}
  }
 }
 for(const rel of ['products/k9.webp','products/m3-home-cutout.webp','products/p01.webp','products/g1-ultra-874bf1d3db77.webp','products/p185-cutout-1cc9dfde9fa3.webp']){
  try{
   await getPreGeneratedAvif(rel,480);
   await getPreGeneratedAvif(rel,800);
   await getPreGeneratedAvif(rel,1200);
  }catch{}
 }
 for(const rel of [...m3Paths,...k9Paths]){
  try{
   if(filesystem.configured()){
    const row=await getCachedSnapshotRow(pool,rel,async()=>(await pool.query('SELECT * FROM site_asset_snapshots WHERE path=$1',[rel])).rows[0]);
    if(!row)continue;
    await cache.get(row.storage_key,()=>readVerifiedSnapshot(row,rel));
   }else{
    const raw=await readLocalAsset(rel);
    await cache.get('local:'+rel,()=>raw);
   }
   await getPreGeneratedAvif(rel,null);
   await getPreGeneratedAvif(rel,480);
   await getPreGeneratedAvif(rel,800);
  }catch{}
 }
}
async function syncAssets(pool,{source=path.join(__dirname,'..','assets')}={}){
 if(!filesystem.configured())return last={state:'not-configured',files:0};
 const dir=await disk.directory('site-assets','',true);let count=0,total=0;
 const snapshots=[];
 async function scan(current,prefix=''){
  for(const entry of await fs.readdir(current,{withFileTypes:true})){
   if(entry.isSymbolicLink())throw Error('SITE_ASSET_SYMLINK');
   const relative=prefix+entry.name,location=path.join(current,entry.name);
   if(entry.isDirectory()){await scan(location,relative+'/');continue;}
   if(!entry.isFile()||!valid(relative))continue;
   if(++count>10000)throw Error('SITE_ASSET_LIMIT');
   const stat=await fs.lstat(location);if(!stat.isFile()||stat.size<1||stat.size>25*1024*1024)throw Error('SITE_ASSET_SIZE');
   const {handle}=await openLocalAsset(relative,source);let bytes;try{bytes=await handle.readFile();}finally{await handle.close();}
   const sha256=hash(bytes),name=sha256+path.extname(relative).toLowerCase(),key='site-assets/'+name,target=path.join(dir,name);
   let exists=false;try{const actual=await disk.read(key);if(actual.length!==bytes.length||hash(actual)!==sha256)throw Error('SITE_ASSET_INTEGRITY');exists=true;}catch(e){if(e.code!=='ENOENT')throw e;}
   if(!exists){const temporary=path.join(dir,'.'+randomUUID()+'.copying'),file=await fs.open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW||0),0o600);try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}try{await fs.link(temporary,target);}catch(e){if(e.code!=='EEXIST')throw e;}finally{await fs.unlink(temporary);}const actual=await disk.read(key);if(actual.length!==bytes.length||hash(actual)!==sha256)throw Error('SITE_ASSET_INTEGRITY');}
   snapshots.push({ path: relative, storage_key: key, mime_type: types[path.extname(relative).toLowerCase()], byte_size: bytes.length, sha256 });
   total+=bytes.length;
  }
 }
 try{
  await scan(source);
  // Publish only after every content-addressed object has been validated.
  const publication = await pool.query(`
    INSERT INTO site_asset_snapshots(path,storage_key,mime_type,byte_size,sha256)
    SELECT path,storage_key,mime_type,byte_size,sha256
      FROM jsonb_to_recordset($1::jsonb) AS s(path text,storage_key text,mime_type text,byte_size integer,sha256 text)
    ON CONFLICT(path) DO UPDATE SET storage_key=EXCLUDED.storage_key,mime_type=EXCLUDED.mime_type,
      byte_size=EXCLUDED.byte_size,sha256=EXCLUDED.sha256,updated_at=now()
    WHERE site_asset_snapshots.sha256<>EXCLUDED.sha256
  `, [JSON.stringify(snapshots)]);
  const updated = Number(publication.rowCount || 0);
  clearAssetSnapshotCache(pool,{all:true});
  if(updated>0){try{require('./cache').invalidateTags(['catalog'],{immediate:true});}catch(_){}}
  return last={state:'verified',files:count,bytes:total,updated};
 }catch(e){clearAssetSnapshotCache(pool,{all:true});last={state:'failed',files:count};throw e;}
}
function serveAssets(pool){const configuredBytes=Number.parseInt(process.env.ASSET_CACHE_MAX_BYTES||'',10);const assetCacheMaxBytes=Number.isFinite(configuredBytes)&&configuredBytes>=4*1024*1024?configuredBytes:(IS_ARM64?48*1024*1024:96*1024*1024);const cache=createObjectCache({maxBytes:assetCacheMaxBytes,maxEntryBytes:IS_ARM64?6*1024*1024:12*1024*1024,ttl:3600000,maxPending:64});if(pool&&typeof pool==='object')assetCaches.set(pool,cache);return async(req,res,next)=>{
 if(!['GET','HEAD'].includes(req.method))return next();
 let relative;try{relative=decodeURIComponent(req.path).replace(/^\//,'');}catch{return res.sendStatus(400);}
 if(!publicLocalPathAllowed(relative))return res.set('Cache-Control','no-store').sendStatus(404);
 if(!valid(relative)){
  const supplementalMime=publicLocalType(relative);
  if(!supplementalMime){
   if(path.posix.extname(relative).toLowerCase()==='.json')return res.set('Cache-Control','no-store').sendStatus(404);
   return next();
  }
  // Never fall through to generic static delivery after classifying a public
  // asset; it could otherwise follow the same blocked parent/leaf link again.
  try{return await streamLocalAsset(req,res,relative,supplementalMime,localStaticCacheControl(relative));}
  catch{return res.set('Cache-Control','no-store').sendStatus(404);}
 }
 const requestedWidth=req.query?.w;
 const width=requestedWidth===undefined?null:widths.find(v=>String(v)===requestedWidth);
 if(requestedWidth!==undefined&&!width)return res.status(400).json({error:'Kích thước ảnh không được hỗ trợ.'});
 const mime=types[path.posix.extname(relative).toLowerCase()],isImage=Boolean(mime?.startsWith('image/'));
 const explicitFormat=mime==='image/avif'||req.query?.format==='avif'||req.query?.format==='webp';
 const cacheControl=/-[0-9a-f]{12}\.[a-z0-9]+$/i.test(relative)&&process.env.MEDIA_CACHE_ENABLED!=='false'?'public, max-age=31536000, immutable':(process.env.MEDIA_CACHE_ENABLED!=='false'?'public, max-age=300, stale-while-revalidate=86400, must-revalidate':'public, max-age=0, must-revalidate'); if(isImage&&!explicitFormat)res.vary('Accept');
  if (isImage && mime !== 'image/avif' && qualifiesForSelectiveAvif(req)) {
    const preAvifEntry = await getPreGeneratedAvif(relative, width);
    if (preAvifEntry) {
      res.type('image/avif').set({
        'Cache-Control': cacheControl,
        'ETag': preAvifEntry.etag,
        'X-GAERU-Asset-Backend': filesystem.configured() ? 'media-root' : 'local-fallback',
        'X-GAERU-AVIF-Source': 'avif-ultra-pregen',
        'X-Content-Type-Options': 'nosniff'
      });
      if (req.fresh) return res.status(304).end();
      return res.send(preAvifEntry.buffer);
    }
  }
  if(!filesystem.configured()){
   try{
    if(width&&isImage){
     const preWebp = await getPreGeneratedWebp(relative, width);
     if(preWebp){
      res.type('image/webp').set({'Cache-Control':cacheControl,'ETag':preWebp.etag,'X-Content-Type-Options':'nosniff'});
      if(req.fresh)return res.status(304).end();
      return res.send(preWebp.buffer);
     }
     const cachedWebp=cache.peek('local:'+relative+':w='+width);
     if(cachedWebp){
      const etag='"'+hash(cachedWebp)+'"';
      res.type('image/webp').set({'Cache-Control':cacheControl,'ETag':etag,'X-Content-Type-Options':'nosniff'});
      if(req.fresh)return res.status(304).end();
      return res.send(cachedWebp);
     }
     const raw=await readLocalAsset(relative);
     const etag='"'+hash(raw)+'"';
     res.type(mime||'application/octet-stream').set({'Cache-Control':cacheControl,'ETag':etag,'X-Content-Type-Options':'nosniff'});
     if(req.fresh)return res.status(304).end();
     return res.send(raw);
    }
    return await streamLocalAsset(req,res,relative,mime,localStaticCacheControl(relative));
   }catch{return res.set('Cache-Control','no-store').sendStatus(404);}
  }
  const serveLocalFallback=async()=>{
    if(mime==='video/mp4')return streamLocalAsset(req,res,relative,mime,cacheControl);
    const raw=await readLocalAsset(relative);
    if(width&&isImage){
      const preWebp = await getPreGeneratedWebp(relative, width);
      if(preWebp){
        res.type('image/webp').set({'Cache-Control':cacheControl,'ETag':preWebp.etag,'X-GAERU-Asset-Backend':'local-fallback','X-Content-Type-Options':'nosniff'});
        if(req.fresh)return res.status(304).end();
        return res.send(preWebp.buffer);
      }
      res.type(mime||'application/octet-stream').set({'Cache-Control':cacheControl,'ETag':'"'+hash(raw)+'"','X-GAERU-Asset-Backend':'local-fallback','X-Content-Type-Options':'nosniff'});
      if(req.fresh)return res.status(304).end();
      return res.send(raw);
    }
    res.type(mime||'application/octet-stream').set({'Cache-Control':cacheControl,'ETag':'"'+hash(raw)+'"','X-GAERU-Asset-Backend':'local-fallback','X-Content-Type-Options':'nosniff'});
    if(req.fresh)return res.status(304).end();
    return res.send(raw);
  };
  try{
    const row=await getCachedSnapshotRow(pool,relative,async()=>(await pool.query('SELECT * FROM site_asset_snapshots WHERE path=$1',[relative])).rows[0]);
    if(!row){
      try{return await serveLocalFallback();}catch(_){return res.set('Cache-Control','no-store').sendStatus(404);}
    }
    if(width&&row.mime_type.startsWith('image/')){
      const preWebp=await getPreGeneratedWebp(relative,width);
      if(preWebp){
        res.type('image/webp').set({'Cache-Control':cacheControl,'ETag':preWebp.etag,'X-GAERU-Asset-Backend':'media-root','X-Content-Type-Options':'nosniff'});
        if(req.fresh)return res.status(304).end();
        return res.send(preWebp.buffer);
      }
    }
    // Stream large video/MP4 assets directly from disk (with exact Range support) instead of buffering 6MB+ into RAM per chunk
    if (row.mime_type === 'video/mp4') {
      let opened = null;
      let backend = 'media-root';
      try {
        opened = await disk.openRead(row.storage_key);
      } catch (err) {
        if (err.code === 'ENOENT') {
          opened = await openLocalAsset(relative,ASSETS_ROOT,{maxBytes:Number.MAX_SAFE_INTEGER});
          backend = 'local-fallback';
        } else {
          throw err;
        }
      }
      // The request can disconnect while the snapshot query or file open is
      // pending, before a stream close listener exists. Close that late handle.
      if (res.destroyed || res.writableEnded) {
        await opened.handle.close().catch(() => {});
        return res;
      }
      const totalSize = opened.stat.size;
      try { await verifyVideoSnapshot(opened.handle, row); }
      catch (error) {
        await opened.handle.close().catch(() => {});
        throw error;
      }
      if (res.destroyed || res.writableEnded) {
        await opened.handle.close().catch(() => {});
        return res;
      }
      const tag = '"' + row.sha256 + '"';
      res.type(row.mime_type).set({
        'Cache-Control': cacheControl,
        'ETag': tag,
        'Accept-Ranges': 'bytes',
        'X-GAERU-Asset-Backend': backend,
        'X-Content-Type-Options': 'nosniff'
      });
      if (req.fresh) {
        await opened.handle.close().catch(() => {});
        return res.status(304).end();
      }
      if (req.method === 'HEAD') {
        await opened.handle.close().catch(() => {});
        return res.set('Content-Length', String(totalSize)).end();
      }
      const range = req.headers.range;
      let start = 0, end = totalSize - 1, isPartial = false;
      if (req.method === 'GET' && range && (!req.headers['if-range'] || req.headers['if-range'] === tag)) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        let s, e;
        if (match && (match[1] || match[2])) {
          if (!match[1]) {
            const suffix = Number(match[2]);
            if (Number.isSafeInteger(suffix) && suffix > 0) { s = Math.max(0, totalSize - suffix); e = totalSize - 1; }
          } else {
            s = Number(match[1]);
            e = match[2] ? Number(match[2]) : totalSize - 1;
            if (!Number.isSafeInteger(e)) s = undefined;
            else e = Math.min(e, totalSize - 1);
          }
        }
        if (!Number.isSafeInteger(s) || s < 0 || s >= totalSize || !Number.isSafeInteger(e) || e < s) {
          await opened.handle.close().catch(() => {});
          return res.status(416).set('Content-Range', 'bytes */' + totalSize).end();
        }
        start = s; end = e; isPartial = true;
      }
      const stream = opened.handle.createReadStream({ start, end, autoClose: true });
      stream.on('error', () => {
        opened.handle.close().catch(() => {});
        if (!res.headersSent) res.sendStatus(500);
        else res.destroy();
      });
      res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
      if (isPartial) {
        res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${totalSize}`, 'Content-Length': String(end - start + 1) });
      } else {
        res.set('Content-Length', String(totalSize));
      }
      return stream.pipe(res);
    }
    const bytes=await cache.get(row.storage_key,()=>readVerifiedSnapshot(row,relative));
  if(width&&row.mime_type.startsWith('image/')){
   const resized=cache.peek(row.storage_key+':w='+width);
   if(resized){
    if(qualifiesForSelectiveAvif(req,resized.length)){
     const avifResized=cache.peek(row.storage_key+':w='+width+':avif');
     if(avifResized&&avifResized.length<=resized.length*SAVINGS_RATIO){
      const avifEtag='"'+row.sha256+'-w'+width+'-avif"';
      res.type('image/avif').set({'Cache-Control':cacheControl,'ETag':avifEtag,'X-GAERU-Asset-Backend':'media-root','X-Content-Type-Options':'nosniff'});
      if(req.fresh)return res.status(304).end();
      return res.send(avifResized);
     }
    }
    const etag='"'+row.sha256+'-w'+width+'"';
    res.type('image/webp').set({'Cache-Control':cacheControl,'ETag':etag,'X-GAERU-Asset-Backend':'media-root','X-Content-Type-Options':'nosniff'});
    if(req.fresh)return res.status(304).end();
    return res.send(resized);
   }
  }
  if(!width&&row.mime_type.startsWith('image/')&&qualifiesForSelectiveAvif(req,bytes.length)){
   const avifBytes=cache.peek(row.storage_key+':avif');
   if(avifBytes&&avifBytes.length<=bytes.length*SAVINGS_RATIO){
    const etag='"'+row.sha256+'-avif"';
    res.type('image/avif').set({'Cache-Control':cacheControl,'ETag':etag,'X-GAERU-Asset-Backend':'media-root','X-Content-Type-Options':'nosniff'});
    if(req.fresh)return res.status(304).end();
    return res.send(avifBytes);
   }
  }
  res.type(row.mime_type).set({'Cache-Control':cacheControl,'ETag':'"'+row.sha256+'"','X-GAERU-Asset-Backend':'media-root','X-Content-Type-Options':'nosniff'});if(req.fresh)return res.status(304).end();
  if(row.mime_type==='video/mp4'){
   res.set('Accept-Ranges','bytes');
   const range=req.headers.range,tag='"'+row.sha256+'"';
   if(req.method==='GET'&&range&&(!req.headers['if-range']||req.headers['if-range']===tag)){
    const match=/^bytes=(\d*)-(\d*)$/.exec(range);
    let start,end;
    if(match&&(match[1]||match[2])){
     if(!match[1]){const suffix=Number(match[2]);if(Number.isSafeInteger(suffix)&&suffix>0){start=Math.max(0,bytes.length-suffix);end=bytes.length-1;}}
     else{start=Number(match[1]);end=match[2]?Number(match[2]):bytes.length-1;if(!Number.isSafeInteger(end))start=undefined;end=Math.min(end,bytes.length-1);}
    }
    if(!Number.isSafeInteger(start)||start<0||start>=bytes.length||!Number.isSafeInteger(end)||end<start)return res.status(416).set('Content-Range','bytes */'+bytes.length).end();
    return res.status(206).set('Content-Range',`bytes ${start}-${end}/${bytes.length}`).send(bytes.subarray(start,end+1));
   }
   if(req.method==='HEAD')return res.set('Content-Length',String(bytes.length)).end();
  }
  return res.send(bytes);
 }catch(e){
   if(e.code==='ENOENT'||e.code==='ECONNREFUSED'){
     try{return await serveLocalFallback();}catch(_){return res.set('Cache-Control','no-store').status(503).send('Ảnh lưu trữ tạm thời chưa sẵn sàng.');}
   }
   next(e);
 }
};}
module.exports={syncAssets,serveAssets,valid,resolveSafeAssetPath,clearAssetSnapshotCache,warmStaticAssets,status:()=>last};
