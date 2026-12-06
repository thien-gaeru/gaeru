'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {once} = require('node:events');
const {parseHTML} = require('linkedom');
const root = path.join(__dirname, '..');
const commerce = fs.readFileSync(path.join(root, 'commerce.js'), 'utf8');
const shell = fs.readFileSync(path.join(root, 'store-shell.js'), 'utf8');
function catalogContext() {
  const context = vm.createContext({window:{}, URL});
  vm.runInContext(shell.slice(shell.indexOf('const SHELL_SEARCH_CATEGORY_ALIASES'), shell.indexOf('let semanticSearchTimer;')), context);
  vm.runInContext(commerce.slice(0, commerce.indexOf('async function fetchCsrfToken')), context);
  vm.runInContext(commerce.slice(commerce.indexOf('function getPriceLabel('), commerce.indexOf('function renderHomeProducts(')), context);
  vm.runInContext(commerce.slice(commerce.indexOf('function safeProductImage('), commerce.indexOf('async function loadAndRenderBundles(')), context);
  return context;
}
const catalog = [
  {slug:'gaeru-p185',name:'GAERU P185',category:'accessory',description:'Gậy selfie, remote sạc Type-C',variants:[{sku:'P185',name:'Tiêu chuẩn',active:true,options:{}}]},
  {slug:'gaeru-k9',name:'GAERU K9',category:'audio',variants:[{sku:'K9TC2M',name:'Chân Type C · Bộ 2 Micro',active:true,options:{'Loại Chân Cắm':'Chân Type C','Lựa chọn':'Bộ 2 Micro'}},{sku:'K9IP1M',name:'Chân Lightning · Bộ 1 Micro',active:true,options:{'Loại Chân Cắm':'Chân Lightning','Lựa chọn':'Bộ 1 Micro'}}]},
  {slug:'gaeru-m3',name:'GAERU M3',category:'audio',description:'Bộ 2 micro',variants:[{sku:'M3-01',name:'Type C',active:true,options:{'Cổng kết nối':'Type C'}},{sku:'M3-G4',name:'Type C + đầu chuyển Lightning',active:true,options:{'Cổng kết nối':'Type C + đầu chuyển Lightning'}}]},
  {slug:'dau-chuyen-doi-micro-gaeru',name:'Đầu chuyển đổi',category:'audio',variants:[{sku:'G4',name:'Phiên bản tiêu chuẩn',active:true,options:{'Phân loại':'Cổng Type C sang Lightning'}}]}
];
test('header and shop normalize connector aliases, accents and word order, rank exact SKU and avoid charging-port matches', () => {
  const ctx = catalogContext(); ctx.catalog = catalog;
  vm.runInContext('products = catalog', ctx);
  const search = ctx.window.GAERUCatalogSearch.search;
  const ids = q => Array.from(search(catalog,q), p=>p.slug);
  for(const q of ['USBC','USB-C','Type-C','Type C']) assert.deepEqual(ids(q), ['gaeru-k9','gaeru-m3','dau-chuyen-doi-micro-gaeru'], q);
  for(const q of ['bộ 2 micro','bo 2 mic','micro 2 bo']) assert.deepEqual(ids(q), ['gaeru-k9','gaeru-m3'], q);
  assert.equal(ids('K9TC2M')[0], 'gaeru-k9');
  assert.deepEqual(ids('micro iPhone'), ['gaeru-k9','gaeru-m3'], 'iPhone query returns verified mic group without charging-port false positives');
  assert.deepEqual(ids('micro iPhone 14'), ['gaeru-k9','gaeru-m3'], 'iPhone 14 ranks native Lightning K9 before adapter-based M3');
  assert.deepEqual(ids('micro iPhone 15'), ['gaeru-k9','gaeru-m3'], 'iPhone 15 returns USB-C mics and excludes P185 charging port');
  assert.deepEqual(ids('micro Android'), []);
  assert.deepEqual(ids('micro Type-C'), ['gaeru-k9','gaeru-m3','dau-chuyen-doi-micro-gaeru']);
  assert.deepEqual(Array.from(vm.runInContext('searchProducts("USB-C")',ctx),p=>p.slug),ids('USB-C'));
  const lightweight = catalog.map(p=>({name:p.name,slug:p.slug,category:p.category,desc:p.description,variants:p.variants.map(v=>({sku:v.sku,name:v.name,options:v.options}))}));
  for(const q of ['USBC','bộ 2 micro','K9TC2M','micro iPhone 14','micro iPhone 15']) assert.deepEqual(Array.from(search(lightweight,q),p=>p.slug),ids(q));
  assert.deepEqual(ids('Micro USB'), [], 'Micro USB must not match Type C');
  const inactive = [{name:'Hidden',slug:'hidden',category:'audio',variants:[{sku:'HIDDEN',name:'Lightning',active:false}]}];
  assert.deepEqual(Array.from(search(inactive,'Lightning')),[]);
});
test('stock-aware cards retain product details, identify each CTA and recover when inventory returns', () => {
  const ctx=catalogContext();
  const p={...catalog[1],imageUrl:'/assets/products/k9.webp',cardTitle:'GAERU K9',variants:[{...catalog[1].variants[0],priceVnd:100000,stockQuantity:0}]};
  for(const compact of [false,true]) {
    const doc=parseHTML(ctx.productCard(p,compact)).document;
    assert.match(doc.textContent || doc.toString(),/Hết hàng/);
    const details=doc.querySelector('a.button');
    assert.equal(details.textContent,'Xem chi tiết');
    assert.match(details.getAttribute('aria-label'),/GAERU K9/);
    assert.ok(details.getAttribute('aria-label').includes(details.textContent));
    assert.equal(details.getAttribute('href'),'/san-pham/gaeru-k9');
    if(compact) assert.ok(doc.querySelector('[data-choose-cart]').hasAttribute('disabled'));
  }
  p.variants[0].stockQuantity=2;
  const doc=parseHTML(ctx.productCard(p,true)).document;
  assert.equal(doc.querySelector('[data-choose-cart]').hasAttribute('disabled'),false);
  assert.equal(doc.querySelector('a.button').textContent,'Mua ngay');
  assert.ok(doc.querySelector('a.button').getAttribute('aria-label').includes('Mua ngay'));
  assert.match(doc.querySelector('[data-choose-cart]').getAttribute('aria-label'),/GAERU K9/);
  assert.equal(ctx.variantDisplayLabel(catalog[3].variants[0]),'Cổng Type C sang Lightning');
  assert.equal(ctx.variantDisplayLabel(catalog[1].variants[0]),'Chân Type C · Bộ 2 Micro');
});
test('rendered cart retains a generic variant connector label in its visible row and quantity name', () => {
  const ctx=catalogContext();
  const {document}=parseHTML('<html><body><h1 data-cart-page-heading></h1><main id="cart-content"></main></body></html>');
  Object.assign(ctx,{document,readCart:()=>[],updateCartShipping:()=>{},cartRows:()=>[{variantId:'g4',quantity:1,product:{...catalog[3],imageUrl:'/assets/products/k9.webp'},variant:{...catalog[3].variants[0],stockQuantity:5,priceVnd:80000}}]});
  vm.runInContext(commerce.slice(commerce.indexOf('let cartQuoteRevision ='), commerce.indexOf('async function ensureCheckoutDependencies(')),ctx);
  ctx.renderCart();
  assert.match(document.querySelector('.cart-item-info p').textContent,/Cổng Type C sang Lightning/);
  assert.match(document.querySelector('label[for="quantity-g4"]').textContent,/Cổng Type C sang Lightning/);
  assert.doesNotMatch(document.querySelector('#cart-content').textContent,/Phiên bản tiêu chuẩn/);
});
test('checkout helper uses a verified content hash while account code and personalized HTML remain no-store', async t => {
  const session=require('express-session');
  const {createApp}=require('../src/app');
  const cache=require('../src/lib/static-asset-cache');cache._clearCacheForTest();
  t.after(()=>cache._clearCacheForTest());
  const app=createApp({pool:{query:async()=>({rows:[]})},sessionStore:new session.MemoryStore(),config:{NODE_ENV:'test',SESSION_SECRET:'pdf-cache-regression-secret-at-least-32-characters'}});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base='http://127.0.0.1:'+server.address().port;
  const hash=cache.getAssetHash12(root,'checkout-flow.js');assert.match(hash,/^[a-f0-9]{12}$/);
  const response=await fetch(base+'/checkout-flow.js?v='+hash);
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'public, max-age=31536000, immutable');
  assert.match(await response.text(),/GAERUCheckout/);
  const etag=response.headers.get('etag');
  assert.equal((await fetch(base+'/checkout-flow.js?v='+hash,{headers:{'If-None-Match':etag}})).status,304);
  assert.equal((await fetch(base+'/checkout-flow.js?v=old')).headers.get('cache-control'),'public, max-age=0, must-revalidate');
  for(const url of ['/account.js','/account-security.js','/thanh-toan','/gio-hang','/tai-khoan']) {
    const r=await fetch(base+url);assert.equal(r.status,200,url);assert.equal(r.headers.get('cache-control'),'no-store',url);
  }
  const html=await(await fetch(base+'/thanh-toan')).text();
  assert.ok(html.includes('/checkout-flow.js?v='+hash));
});
