'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {parseHTML}=require('linkedom');
const {calculateBundlePricing}=require('../src/product-bundles');
const source=fs.readFileSync(require.resolve('../commerce.js'),'utf8').replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/,'');
const primary='11111111-1111-4111-8111-111111111111',secondary='22222222-2222-4222-8222-222222222222';
function fixture({stock=2,cart=[],fresh,fetchError=false,selected=primary}={}){
 const {document,window}=parseHTML('<html><body><select id="product-variant"></select><section data-product-bundles-wrap></section></body></html>');
 const bundle={id:'33333333-3333-4333-8333-333333333333',title:'Combo kiểm chứng',active:true,discountType:'fixed',discountValue:20000,originalComboTotal:200000,discountedComboTotal:180000,
  primaryItems:[{variantId:primary,productName:'Micro kiểm thử',productSlug:'fixture',variantName:'Type-C',priceVnd:100000,minQuantity:1,stockQuantity:10,imageUrl:'/assets/products/k9.webp'}],
  bundledItems:[{variantId:secondary,productName:'Cáp kiểm thử',productSlug:'fixture',variantName:'USB',priceVnd:50000,minQuantity:2,stockQuantity:stock,imageUrl:'/assets/products/k9.webp'}]};
 const memory=new Map([['gaeru-store-cart-v2',JSON.stringify(cart)]]),calls=[];
 const storage={getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,String(v)),removeItem:k=>memory.delete(k),key:i=>[...memory.keys()][i]||null,get length(){return memory.size;}};
 const context={document,window:{document,Event:window.Event,CustomEvent:window.CustomEvent,addEventListener(){}},localStorage:storage,sessionStorage:storage,
  crypto:require('node:crypto').webcrypto,TextEncoder,Headers,FormData,URL,URLSearchParams,Intl,console,Event:window.Event,CustomEvent:window.CustomEvent,
  setTimeout:()=>0,clearTimeout(){},setInterval:()=>0,clearInterval(){},location:{origin:'http://127.0.0.1',search:'',pathname:'/san-pham/fixture'},navigator:{},
  fetch:async(...args)=>{calls.push(args);if(fetchError)throw Error('Fixture network unavailable');return {ok:true,json:async()=>({bundles:fresh===null?[]:[fresh||structuredClone(bundle)]})};}};
 vm.createContext(context);vm.runInContext(source,context);
 Object.assign(context,{bundle,primary,secondary,stock});
 vm.runInContext(`products=[{name:'Micro kiểm thử',slug:'fixture',active:true,imageUrl:'/assets/products/k9.webp',variants:[{id:primary,name:'Type-C',active:true,priceVnd:100000,stockQuantity:10},{id:secondary,name:'USB',active:true,priceVnd:50000,stockQuantity:stock}]}];window.__currentBundles=[bundle];`,context);
 Object.defineProperty(document.querySelector('#product-variant'),'value',{value:selected,writable:true});
 vm.runInContext(`renderBundlesHtml(document.querySelector('[data-product-bundles-wrap]'),[bundle],document.querySelector('#product-variant').value);updateAllBundleCards(document.querySelector('#product-variant').value);`,context);
 const card=document.querySelector('[data-bundle-id]'),button=card.querySelector('[data-add-bundle]');context.button=button;
 return {context,bundle,card,button,calls,read:()=>JSON.parse(vm.runInContext('JSON.stringify(readCart())',context)),click:()=>vm.runInContext('addBundleToCart(button)',context),feedback:()=>card.querySelector('[data-bundle-feedback]').textContent};
}
test('insufficient combo minimum is visible and cannot partially mutate the cart',async()=>{
 for(const stock of [0,1]){
  const f=fixture({stock});assert.equal(f.button.disabled,true);assert.match(f.card.textContent,/Số lượng: 2/);assert.match(f.feedback(),/cần thêm 2/);assert.equal(f.card.querySelector('.bundle-badge').textContent,'Chưa thể thêm');
  await f.click();assert.deepEqual(f.read(),[]);assert.equal(f.calls.length,0);
 }
});
test('a valid combo adds exact quantities and receives the advertised discount',async()=>{
 const f=fixture();assert.equal(f.button.disabled,false);await f.click();
 const cart=f.read();assert.equal(cart.find(i=>i.variantId===primary).quantity,1);assert.equal(cart.find(i=>i.variantId===secondary).quantity,2);
 assert.match(f.feedback(),/Đã thêm combo/);assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],'/api/products/fixture/bundles');
 const priced=calculateBundlePricing(cart.map(i=>({...i,priceVnd:i.variantId===primary?100000:50000})),[{...f.bundle,items:[...f.bundle.primaryItems.map(i=>({...i,isPrimary:true})),...f.bundle.bundledItems.map(i=>({...i,isPrimary:false}))]}]);
 assert.equal(priced.bundleDiscountVnd,20000);assert.equal(priced.finalTotalVnd,180000);
});
test('existing quantities and cart limit99 reject the whole addition without adding the primary',async()=>{
 for(const options of [{stock:2,cart:[{variantId:secondary,quantity:1}]},{stock:100,cart:[{variantId:secondary,quantity:98}]}]){
  const f=fixture(options);await f.click();assert.equal(f.button.disabled,true);assert.deepEqual(f.read(),options.cart);assert.equal(f.calls.length,0);
 }
});
test('a selected SKU outside the offer never falls back to another primary SKU',async()=>{
 const f=fixture({selected:'44444444-4444-4444-8444-444444444444'});assert.equal(f.button.disabled,true);await f.click();assert.deepEqual(f.read(),[]);assert.match(f.feedback(),/không áp dụng combo/);
});
test('live stock reduction and expiry are checked again before any cart write',async()=>{
 const initial=fixture().bundle;
 const fresh=structuredClone(initial);fresh.bundledItems[0].stockQuantity=1;
 for(const value of [fresh,null]){
  const f=fixture({fresh:value});await f.click();assert.deepEqual(f.read(),[]);assert.equal(f.calls.length,1);assert.equal(f.button.disabled,true);assert.doesNotMatch(f.feedback(),/Đã thêm combo/);
 }
});
test('changed minimum must be shown and confirmed by a new click',async()=>{
 const fresh=structuredClone(fixture({stock:4}).bundle);fresh.bundledItems[0].minQuantity=3;
 const f=fixture({stock:4,fresh});await f.click();assert.deepEqual(f.read(),[]);assert.match(f.feedback(),/Số lượng combo đã thay đổi/);assert.match(f.card.textContent,/Số lượng: 3/);
 await f.click();assert.equal(f.read().find(i=>i.variantId===secondary).quantity,3);assert.match(f.feedback(),/Đã thêm combo/);
});
test('refresh failures keep cart unchanged and allow a retry',async()=>{
 const f=fixture({fetchError:true});await f.click();assert.deepEqual(f.read(),[]);assert.equal(f.button.disabled,false);assert.match(f.feedback(),/Chưa thể kiểm tra combo/);assert.doesNotMatch(f.feedback(),/Đã thêm combo/);
});
test('an in-flight refresh keeps the button locked and cannot add the combo twice',async()=>{
 const f=fixture();let resolve;
 f.context.fetch=(...args)=>{f.calls.push(args);return new Promise(r=>{resolve=r;});};
 const pending=f.click();assert.equal(f.button.disabled,true);await f.click();assert.equal(f.calls.length,1);
 resolve({ok:true,json:async()=>({bundles:[structuredClone(f.bundle)]})});await pending;
 assert.equal(f.read().find(i=>i.variantId===primary).quantity,1);assert.equal(f.read().find(i=>i.variantId===secondary).quantity,2);
});
test('an optional available accessory remains usable with the correct partial-set discount',async()=>{
 const initial=fixture().bundle,third='55555555-5555-4555-8555-555555555555';
 initial.bundledItems.push({variantId:third,productName:'Đầu chuyển',variantName:'USB khác',minQuantity:1,stockQuantity:10,priceVnd:10000,imageUrl:'/assets/products/k9.webp'});
 const f=fixture({fresh:structuredClone(initial)});f.context.third=third;f.context.expanded=initial;
 vm.runInContext(`products[0].variants.push({id:third,name:'USB khác',active:true,priceVnd:10000,stockQuantity:10});window.__currentBundles=[expanded];renderBundlesHtml(document.querySelector('[data-product-bundles-wrap]'),[expanded],primary);`,f.context);
 const card=f.context.document.querySelector('[data-bundle-id]'),first=card.querySelector('[data-bundle-accessory="'+secondary+'"]');first.removeAttribute('checked');
 vm.runInContext('updateAllBundleCards(primary)',f.context);const button=card.querySelector('[data-add-bundle]');f.context.button=button;
 assert.equal(button.disabled,false);assert.equal(card.querySelector('.bundle-badge').textContent.replace(/\s/g,''),'-10.000₫');
 await f.click();const cart=f.read();assert.ok(!cart.some(i=>i.variantId===secondary));assert.equal(cart.find(i=>i.variantId===third).quantity,1);
 const pricing=calculateBundlePricing(cart.map(i=>({...i,priceVnd:i.variantId===primary?100000:10000})),[{...initial,items:[...initial.primaryItems.map(i=>({...i,isPrimary:true})),...initial.bundledItems.map(i=>({...i,isPrimary:false}))]}]);
 assert.equal(pricing.bundleDiscountVnd,10000);
});
test('public bundle discovery hides offers without any supplyable minimum selection',async()=>{
 const {getApplicableBundles}=require('../src/product-bundles');
 const bundleId='33333333-3333-4333-8333-333333333333';let stock=1,primaryStock=10;
 const pool={async query(sql){
  if(sql.includes('SELECT DISTINCT b.*'))return {rows:[{id:bundleId,title:'Combo QA',discount_type:'fixed',discount_value:20000,active:true}]};
  if(sql.includes('SELECT bi.bundle_id'))return {rows:[{bundle_id:bundleId,variant_id:primary,is_primary:true,min_quantity:1,stock_quantity:primaryStock,price_vnd:100000,product_name:'Micro',variant_name:'Type-C'},
   {bundle_id:bundleId,variant_id:secondary,is_primary:false,min_quantity:2,stock_quantity:stock,price_vnd:50000,product_name:'Cáp',variant_name:'USB'}]};
  return {rows:[]};
 }};
 assert.deepEqual(await getApplicableBundles(pool,{variantId:primary}),[]);
 stock=2;assert.equal((await getApplicableBundles(pool,{variantId:primary})).length,1);
 primaryStock=0;assert.deepEqual(await getApplicableBundles(pool,{variantId:primary}),[]);
});
