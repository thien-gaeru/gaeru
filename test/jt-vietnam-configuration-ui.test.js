'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {parseHTML}=require('linkedom');
test('J&T is absent from configuration even with a stale admin response',async()=>{
  const {document}=parseHTML('<html><body><section id="system-configuration"></section><section id="shipping-configuration"></section></body></html>');
  const records={chat_ai:{version:0,data:{enabled:false}},shipping_jt:{version:2,data:{accountId:'FIXTURE',partnerCode:'90000000000000001',environment:'sandbox',secretConfigured:true,customerPasswordConfigured:true,pickupProvince:'Hà Nội',pickupArea:'Phường Ba Đình'}}};
  const admin={user:{role:'owner',source:'bootstrap'},showGlobal(){},async request(path){return path.endsWith('/owner/shipping')?{carriers:[{id:'jt',name:'J&T Express',supported:true,accountVerified:true,verified:false,checkoutReady:false,enabled:false,environment:'sandbox'}]}:{records,services:{},callbacks:{}};}};
  const context={window:{GAERUAdmin:admin},document,setTimeout:fn=>fn()};
  vm.runInNewContext(fs.readFileSync(require.resolve('../admin/configuration.js'),'utf8'),context);
  await context.window.GAERUConfiguration.load();
  await context.window.GAERUConfiguration.mountShipping();
  assert.equal(document.getElementById('config-panel-shipping_jt'), null);
  assert.ok(document.getElementById('config-panel-shipping_spx'));
  assert.ok(document.getElementById('config-panel-shipping_viettel'));
});
