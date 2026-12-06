'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {parseHTML}=require('linkedom');
const art=require('../product-art');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../commerce.js'),'utf8');

function thumbnails(){
 const context=vm.createContext({window:{GAERUProductArtwork:art}});
 vm.runInContext(source.slice(source.indexOf('const escapeHtml ='),source.indexOf('async function fetchCsrfToken(')),context);
 vm.runInContext(source.slice(source.indexOf('function safeProductImage('),source.indexOf('async function loadAndRenderBundles(')),context);
 vm.runInContext(source.slice(source.indexOf('function formatDisplayLabel('),source.indexOf('function formatPriceRangeHTML(')),context);
 return context;
}
test('K9 artwork follows microphone count while preserving other product artwork',()=>{
 for(const count of [1,2])for(const connector of ['Type C','Lightning'])assert.deepEqual(art.variantImage({slug:'gaeru-k9',imageUrl:'/default.webp'},{name:'K9',options:{connector,'Lựa chọn':`Bộ ${count} Micro`}}),{url:'/assets/products/k9.webp',micCount:count});
 assert.equal(art.variantImage({slug:'k9'},{name:'K9 · 1 mic · Type C'}).micCount,1);
 assert.deepEqual(art.variantImage({slug:'gaeru-m3',imageUrl:'/default.webp'},{name:'Bộ 2 Micro',imageUrl:'/variant.webp'}),{url:'/variant.webp',micCount:null});
 assert.equal(art.variantImage({slug:'gaeru-k9',imageUrl:'/default.webp'},{name:'Type C'}).micCount,null);
});
test('opening a gallery image clears K9 crop and stale responsive sources',()=>{
 const {document}=parseHTML('<img src="/old.webp" srcset="/old-480.webp 480w" sizes="480px">'),img=document.querySelector('img');
 art.updateImage(img,'/assets/products/k9.webp',{micCount:1});assert.equal(img.dataset.k9MicCount,'1');
 art.updateImage(img,'/media/products/gallery.webp');assert.equal(img.dataset.k9MicCount,undefined);assert.equal(img.getAttribute('srcset'),null);assert.equal(img.getAttribute('sizes'),null);assert.equal(img.src,'/media/products/gallery.webp');
});

test('order thumbnails use the selected K9 kit count for either connector and preserve responsive picture sources',()=>{
 const ctx=thumbnails(),product={slug:'gaeru-k9',name:'GAERU K9',imageUrl:'/assets/products/k9.webp'};
 for(const count of [1,2])for(const connector of ['Type C','Lightning']){
  const variant={name:`Chân ${connector} · Bộ ${count} Micro`,options:{'Lựa chọn':`Bộ ${count} Micro`},imageUrl:'/wrong-shared-photo.webp'};
  const {document}=parseHTML(ctx.variantThumbnailMarkup(product,variant,{width:44,height:44}));
  const img=document.querySelector('img');
  assert.equal(img.dataset.k9MicCount,String(count));assert.equal(img.getAttribute('src'),'/assets/products/k9.webp');
  assert.equal(img.getAttribute('width'),'44');assert.equal(img.getAttribute('alt'),'');
  assert.ok(document.querySelector('picture source[type="image/avif"]'));
  assert.match(img.getAttribute('srcset'),/480w/);
 }
});

test('order images show the product master plus configured variant photo, escape labels and reject unsafe URLs',()=>{
 const ctx=thumbnails(),product={slug:'gaeru-m3',imageUrl:'/assets/products/m3-home-cutout.webp'};
 const {document}=parseHTML(ctx.variantThumbnailMarkup(product,{imageUrl:'/assets/products/p01.webp'},{alt:'M3 "Type C" <label>'}));
 assert.equal(document.querySelector('img').getAttribute('src'),'/assets/products/m3-home-cutout.webp');
 assert.equal(document.querySelector('img').dataset.k9MicCount,undefined);
 assert.equal(document.querySelector('img').getAttribute('alt'),'M3 "Type C" <label>');assert.equal(document.querySelector('label'),null);
 const detail=parseHTML(ctx.variantOptionImageMarkup(product,{name:'Type C',imageUrl:'/assets/products/p01.webp'})).document;
 assert.equal(detail.querySelector('img').getAttribute('src'),'/assets/products/p01.webp');
 assert.match(detail.querySelector('.variant-option-label').textContent,/Ảnh biến thể: Type C/);
 assert.equal(ctx.variantOptionImageMarkup(product,{imageUrl:'javascript:alert(1)'}),'');
});

test('duplicate or absent classification photos are omitted for K9 and all other product families',()=>{
 const ctx=thumbnails();
 for(const slug of ['gaeru-k9','gaeru-m3','gaeru-p185','gaeru-p01','gaeru-g1-ultra','new-product']){
  const product={slug,imageUrl:'/assets/products/k9.webp'};
  for(const imageUrl of ['',null,'/assets/products/k9.webp','https://gaeru.com/assets/products/k9.webp?format=webp']){
   assert.equal(ctx.variantOptionImageMarkup(product,{name:'Bộ 1 Micro',options:{'Lựa chọn':'Bộ 1 Micro'},imageUrl}),'',slug);
  }
 }
 const product={slug:'new-product',name:'New product',imageUrl:'/assets/products/p01.webp'};
 const selected={name:'Selected option',imageUrl:'/assets/products/m3-home-cutout.webp'};
 assert.equal(art.orderImages(product,selected).main.url,product.imageUrl);
 assert.equal(art.orderImages(product,selected).selected[0].url,selected.imageUrl);
 const missing=parseHTML(ctx.variantThumbnailMarkup({slug:'new-product',name:'New product'},{})).document.querySelector('img');
 assert.equal(missing.getAttribute('src'),'/assets/brand/gaeru-logo.webp');
});

test('each selected option image and combination image is shown once with its own escaped label',()=>{
 const ctx=thumbnails(),product={slug:'new-product',name:'Fixture',imageUrl:'/assets/products/p01.webp',optionGroups:[
  {name:'Bộ micro',values:['1 Micro','2 Micro'],images:{'1 Micro':'/assets/products/k9.webp','2 Micro':'/assets/products/p185.webp'}},
  {name:'Chân <cắm>',values:['Type-C','Lightning'],images:{'Type-C':'/assets/products/m3-home-cutout.webp','Lightning':'/assets/products/p01.webp'}}
 ]};
 const variant={name:'One · Type-C',options:{'Bộ micro':'1 Micro','Chân <cắm>':'Type-C'},imageUrl:'/assets/products/g1-ultra-clean.webp'};
 const result=art.orderImages(product,variant);
 assert.deepEqual(result.selected.map(i=>i.url),['/assets/products/k9.webp','/assets/products/m3-home-cutout.webp',variant.imageUrl]);
 const doc=parseHTML(ctx.variantOptionImageMarkup(product,variant)).document;
 assert.equal(doc.querySelectorAll('img').length,3);
 assert.match(doc.textContent||doc.toString(),/Chân (?:&lt;|<)cắm/);
 assert.equal(doc.querySelector('cắm'),null);
 const choiceDoc=parseHTML(ctx.optionChoiceImageMarkup(product,'Bộ micro','1 Micro')).document;
 assert.match(choiceDoc.querySelector('img.option-choice-image').getAttribute('src'),/\/assets\/products\/k9-display-480-/);
 assert.equal(choiceDoc.querySelector('img.option-choice-image').getAttribute('sizes'),'40px');
 assert.equal(choiceDoc.querySelector('img.option-choice-image').getAttribute('width'),'40');
 assert.equal(choiceDoc.querySelector('img.option-choice-image').getAttribute('alt'),'');
 assert.ok(choiceDoc.querySelector('picture source[type="image/avif"]'));
 assert.equal(ctx.selectedOptionImageUrl(product,variant,'Chân <cắm>','Type-C'),'/assets/products/m3-home-cutout.webp');
 assert.equal(ctx.selectedOptionImageUrl(product,variant),'/assets/products/k9.webp');
 assert.equal(art.optionImage(product,'Bộ micro','not-selected'),'');
 variant.imageUrl='/assets/products/k9.webp';assert.equal(art.orderImages(product,variant).selected.length,2);
 product.optionGroups=product.optionGroups.slice(0,1);assert.equal(art.orderImages(product,variant).selected.length,1);
 product.optionGroups[0].images={'1 Micro':'javascript:alert(1)'};
 variant.imageUrl='';assert.equal(ctx.variantOptionImageMarkup(product,variant),'');
});

test('responsive artwork escapes DOM-provided srcsets before they reach card or description HTML',()=>{
 const key='/assets/products/fixture.webp',payload='/image.webp" onerror="alert(1)" data-injected="yes<svg/onload=alert(2)>',avif='/image.avif" onload="alert(3)';
 const data={[key]:[{url:payload,avifUrl:avif,width:480,sourceWidth:800}]};
 const context={window:{document:{getElementById:()=>({textContent:JSON.stringify(data)})}}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../product-art'),'utf8'),context);
 const browserArt=context.window.GAERUProductArtwork;
 for(const hero of [false,true,'thumb']){
  const markup=browserArt.picture('<img '+browserArt.attributes(key,hero)+' src="/fixture.webp">',key,hero),doc=parseHTML(markup).document;
  assert.equal(doc.querySelectorAll('img').length,1);assert.equal(doc.querySelectorAll('source').length,1);
  assert.equal(doc.querySelectorAll('[onerror],[onload],[data-injected],svg').length,0);
  assert.ok(doc.querySelector('img').getAttribute('srcset').includes(payload+'?format=webp'));
  assert.ok(doc.querySelector('source').getAttribute('srcset').includes(avif));
 }
 const normal='/api/catalog-images/00000000-0000-4000-8000-000000000001?v=fixture';
 const doc=parseHTML('<img '+art.attributes(normal,'thumb')+'>').document;
 assert.ok(doc.querySelector('img').getAttribute('srcset').includes('?v=fixture&w=160&format=webp'));
});

test('IMG-01: optionChoiceImageMarkup uses 160w WebP thumbnail renditions for catalog images, keeps safe fallbacks, and escapes payloads',()=>{
 const ctx=thumbnails();
 const uuid='08d05a02-f04e-4dc6-a9a1-136624c9185b';
 const catalogUrl=`/api/catalog-images/${uuid}`;
 const product={
  slug:'gaeru-k9',
  optionGroups:[{
   name:'Loại Chân Cắm',
   values:['Chân Lightning','StaticNonManifest','ExternalBlocked','Unsafe','Breakout'],
   images:{
    'Chân Lightning':catalogUrl,
    'StaticNonManifest':'/media/products/custom-thumb.png',
    'ExternalBlocked':'https://cdn.example/x.webp',
    'Unsafe':'javascript:alert(1)',
    'Breakout':'/assets/products/x.webp" onerror="alert(1)'
   }
  }]
 };
 const catDoc=parseHTML(ctx.optionChoiceImageMarkup(product,'Loại Chân Cắm','Chân Lightning')).document;
 const catImg=catDoc.querySelector('img.option-choice-image');
 assert.equal(catImg.getAttribute('src'),`${catalogUrl}?w=160&format=webp`);
 assert.equal(catImg.getAttribute('srcset'),`${catalogUrl}?w=160&format=webp 160w`);
 assert.equal(catImg.getAttribute('sizes'),'40px');
 assert.equal(catImg.getAttribute('width'),'40');
 assert.equal(catImg.getAttribute('height'),'40');
 assert.equal(catImg.getAttribute('alt'),'');
 assert.equal(catImg.getAttribute('loading'),'lazy');
 assert.equal(catImg.getAttribute('decoding'),'async');
 assert.equal(catDoc.querySelector('source[type="image/avif"]'),null);

 const nonManDoc=parseHTML(ctx.optionChoiceImageMarkup(product,'Loại Chân Cắm','StaticNonManifest')).document;
 assert.equal(nonManDoc.querySelector('img').getAttribute('src'),'/media/products/custom-thumb.png');
 assert.equal(nonManDoc.querySelector('img').getAttribute('srcset'),null);

 assert.equal(ctx.optionChoiceImageMarkup(product,'Loại Chân Cắm','ExternalBlocked'),'');
 assert.equal(ctx.optionChoiceImageMarkup(product,'Loại Chân Cắm','Unsafe'),'');
 assert.equal(ctx.optionChoiceImageMarkup(product,'Loại Chân Cắm','Breakout'),'');
});

test('IMG-02: stageImage prioritizes explicit K9 SKU artwork without crop, preserves default K9 crop when absent, rejects unsafe URLs, and keeps order thumbnails intact',()=>{
 const ctx=thumbnails();
 const k9Product={
  slug:'gaeru-k9',
  name:'GAERU K9',
  imageUrl:'/api/catalog-images/00000000-0000-4000-8000-000000000000',
  optionGroups:[
   {name:'Loại Chân Cắm',values:['Chân Lightning','Chân Type C'],images:{'Chân Lightning':'/api/catalog-images/00000000-0000-4000-8000-000000000010'}},
   {name:'Lựa chọn',values:['Bộ 1 Micro','Bộ 2 Micro'],images:{}}
  ]
 };
 const k9Explicit1={id:'v1',sku:'K9IP1M',name:'Chân Lightning · Bộ 1 Micro',options:{'Loại Chân Cắm':'Chân Lightning','Lựa chọn':'Bộ 1 Micro'},imageUrl:'/api/catalog-images/00000000-0000-4000-8000-000000000011'};
 const k9Explicit2={id:'v2',sku:'K9IP2M',name:'Chân Lightning · Bộ 2 Micro',options:{'Loại Chân Cắm':'Chân Lightning','Lựa chọn':'Bộ 2 Micro'},imageUrl:'/api/catalog-images/00000000-0000-4000-8000-000000000012'};
 const k9DefaultOnly={id:'v3',sku:'K9TC1M',name:'Chân Type C · Bộ 1 Micro',options:{'Loại Chân Cắm':'Chân Type C','Lựa chọn':'Bộ 1 Micro'},imageUrl:''};
 const k9Inherited={id:'v4',sku:'K9TC2M',name:'Chân Type C · Bộ 2 Micro',options:{'Loại Chân Cắm':'Chân Type C','Lựa chọn':'Bộ 2 Micro'},imageUrl:k9Product.imageUrl};
 const k9Unsafe={id:'v5',sku:'K9BAD',name:'Chân Type C · Bộ 1 Micro',options:{'Loại Chân Cắm':'Chân Type C','Lựa chọn':'Bộ 1 Micro'},imageUrl:'javascript:alert(1)'};

 // T04 & T05: Explicit off-gallery K9 SKU images win over option images & k9.webp crop
 const s1=ctx.resolveSafeStageArtwork(k9Product,k9Explicit1);
 assert.equal(s1.url,k9Explicit1.imageUrl);
 assert.equal(s1.source,'sku');
 assert.equal(s1.micCount,null);

 const s2=ctx.resolveSafeStageArtwork(k9Product,k9Explicit2);
 assert.equal(s2.url,k9Explicit2.imageUrl);
 assert.equal(s2.source,'sku');
 assert.equal(s2.micCount,null);

 // T06 & T07: Switching to default K9 SKU without explicit/option image restores crop, switching back clears crop
 const {document}=parseHTML('<picture><img src="/assets/products/k9.webp"></picture>');
 const img=document.querySelector('img');
 const sDef=ctx.resolveSafeStageArtwork(k9Product,k9DefaultOnly);
 assert.equal(sDef.url,'/assets/products/k9.webp');
 assert.equal(sDef.micCount,1);
 art.updateImage(img,sDef.url,{micCount:sDef.micCount});
 assert.equal(img.dataset.k9MicCount,'1');
 art.updateImage(img,s1.url,{micCount:s1.micCount});
 assert.equal(img.dataset.k9MicCount,undefined);

 // Inherited product.imageUrl is NOT treated as explicit SKU image -> falls back to K9 2-mic crop
 assert.equal(art.explicitSkuImage(k9Product,k9Inherited),'');
 const sInh=ctx.resolveSafeStageArtwork(k9Product,k9Inherited);
 assert.equal(sInh.url,'/assets/products/k9.webp');
 assert.equal(sInh.micCount,2);

 // T09: Incomplete selection (variant=null) never leaks any SKU image
 const sNone=ctx.resolveSafeStageArtwork(k9Product,null);
 assert.equal(sNone.url,k9Product.imageUrl);
 assert.equal(sNone.micCount,null);

 // T12: Malicious variant.imageUrl is rejected cleanly
 const sBad=ctx.resolveSafeStageArtwork(k9Product,k9Unsafe);
 assert.equal(sBad.url,'/assets/products/k9.webp');
 assert.equal(sBad.micCount,1);
});

test('IMG-02B & IMG-01B: quick-choose fallback preserves fallbackMicCount without infinite retry, resets qcPreferredOpt on picker change, and boot warmup includes option_groups images',()=>{
 const commerceSrc=source;
 const qcCss=fs.readFileSync(require.resolve('../quick-purchase.css'),'utf8');
 const warmupSrc=fs.readFileSync(require.resolve('../src/lib/cache-warmup.js'),'utf8');

 // IMG-02B: applyQcStage accepts fallbackMicCount, syncs thumb aria on fallback, and picker resets qcPreferredOpt
 assert.match(commerceSrc,/const applyQcStage = \(url, altText, micCount = null, fallbackUrl = "", fallbackMicCount = null\)/);
 assert.match(commerceSrc,/art\.fallbackUrl \? art\.fallbackMicCount : null/);
 assert.match(commerceSrc,/setStageMicCount\(stageImg, fallbackMicCount\)/);
 assert.match(commerceSrc,/picker\.onchange = \(\) => \{\s*qcPreferredOpt = null;/);
 assert.match(qcCss,/\.quick-cart-premium \.qc-stage-img\[data-k9-mic-count="1"\]\s*\{[^}]*clip-path:\s*inset\(0 50% 0 0\)/);

 // Simulate runtime DOM fallback & stale-token guard on stage image
 const {document}=parseHTML('<div id="qc"><img class="qc-stage-img" src=""><button data-qc-thumb="/assets/products/k9.webp" aria-pressed="false"></button></div>');
 const stageImg=document.querySelector('.qc-stage-img');
 const thumbBtn=document.querySelector('[data-qc-thumb]');
 let qcStageToken=0;
 const setStageMicCount=(img,mc)=>{if(mc===1||mc===2)img.dataset.k9MicCount=String(mc);else delete img.dataset.k9MicCount;};
 const applyStage=(url,mc,fbUrl,fbMc)=>{
  const token=String(++qcStageToken);
  stageImg.dataset.stageToken=token;
  delete stageImg.dataset.fallbackTried;
  setStageMicCount(stageImg,mc);
  stageImg.onerror=fbUrl&&fbUrl!==url?()=>{
   if(stageImg.dataset.stageToken!==token||stageImg.dataset.fallbackTried==='1')return;
   stageImg.dataset.fallbackTried='1';
   stageImg.onerror=null;
   setStageMicCount(stageImg,fbMc);
   stageImg.src=fbUrl;
   thumbBtn.setAttribute('aria-pressed',String(fbMc!==1&&thumbBtn.dataset.qcThumb===fbUrl));
  }:null;
  stageImg.src=url;
 };

 // I02-04: 1-mic K9 SKU image 404 -> falls back to k9.webp with k9MicCount="1" and one-shot guard
 applyStage('/api/catalog-images/00000000-0000-4000-8000-000000000011',null,'/assets/products/k9.webp',1);
 assert.equal(stageImg.dataset.k9MicCount,undefined);
 const firstOnError=stageImg.onerror;
 firstOnError();
 assert.equal(stageImg.src,'/assets/products/k9.webp');
 assert.equal(stageImg.dataset.k9MicCount,'1');
 assert.equal(stageImg.onerror,null);
 assert.equal(thumbBtn.getAttribute('aria-pressed'),'false');
 // Calling stale error handler again is a no-op
 firstOnError();
 assert.equal(stageImg.dataset.fallbackTried,'1');

 // I02-07: Rapid switch before old SKU errors -> old onerror cannot overwrite new SKU
 applyStage('/api/catalog-images/00000000-0000-4000-8000-000000000011',null,'/assets/products/k9.webp',1);
 const staleHandler=stageImg.onerror;
 applyStage('/api/catalog-images/00000000-0000-4000-8000-000000000012',null,'/assets/products/k9.webp',2);
 staleHandler();
 assert.equal(stageImg.src,'/api/catalog-images/00000000-0000-4000-8000-000000000012');
 assert.equal(stageImg.dataset.k9MicCount,undefined);

 // IMG-01B: cache-warmup includes optionGroups images both in URL extraction and SQL EXISTS guard
 assert.match(warmupSrc,/p\.optionGroups/);
 assert.match(warmupSrc,/m\.option_groups/);
 assert.match(warmupSrc,/warmPublicImage\(row,\s*supportedServeWidths\)/);
});
