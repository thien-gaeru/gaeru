const test=require('node:test'),assert=require('node:assert/strict');
const createSession=require('../customer-session');
test('empty bag changes from login prompt to escaped customer identity and back on logout',()=>{const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');const source=fs.readFileSync(path.join(__dirname,'../store-shell.js'),'utf8').split('\nif (headerRoot)')[0];const listeners={};const bag={innerHTML:'',querySelector:selector=>selector==='.mini-cart-empty'?{}:null};const document={querySelector:selector=>selector==='[data-mini-cart]'?bag:null,addEventListener:(name,fn)=>listeners[name]=fn};const window={};window.GAERUCustomerSession=createSession({fetch:()=>{},notify:()=>listeners['gaeru:customer-updated']?.()});vm.runInNewContext(source,{document,window});assert.match(window.GAERUEmptyCartMarkup,/Đăng nhập/);window.GAERUCustomerSession.set({id:'one',fullName:'<script>Customer</script>'});assert.doesNotMatch(bag.innerHTML,/>Đăng nhập</);assert.doesNotMatch(bag.innerHTML,/Tạo tài khoản/);assert.match(bag.innerHTML,/&lt;script&gt;Customer&lt;\/script&gt;/);assert.match(bag.innerHTML,/account.html#customer-orders/);window.GAERUCustomerSession.set(null);assert.match(bag.innerHTML,/Đăng nhập/);});
test('customer session immediately publishes login, profile changes and logout without sharing private credentials',()=>{let updates=0,signals=0;const session=createSession({fetch:()=>{},notify:()=>updates++,broadcast:()=>signals++});session.set({id:'one',fullName:'Khách GAERU',email:'one@example.test',phone:'0900000000',password:'NEVER STORE',csrfToken:'SECRET'});assert.equal(session.customer.fullName,'Khách GAERU');assert.equal(session.customer.password,undefined);assert.equal(session.customer.csrfToken,undefined);session.set({...session.customer,fullName:'Tên mới'});assert.equal(updates,2);session.set(null);assert.equal(session.customer,null);assert.equal(signals,3);});
test('late anonymous session response cannot overwrite a completed login',async()=>{let resolve;const session=createSession({fetch:()=>new Promise(r=>resolve=r)});const pending=session.refresh();session.set({id:'one',fullName:'Logged in'});resolve({ok:true,json:async()=>({authenticated:false})});await pending;assert.equal(session.customer.id,'one');});
test('cross-tab refresh reads authenticated state from the server and does not rebroadcast',async()=>{let remote={authenticated:true,customer:{id:'one',fullName:'Customer'}},signals=0;const session=createSession({fetch:async()=>({ok:true,json:async()=>remote}),broadcast:()=>signals++});await session.refresh();assert.equal(session.customer.id,'one');remote={authenticated:false};await session.refresh();assert.equal(session.customer,null);assert.equal(signals,0);});
test('transient network errors preserve known state and newest refresh wins',async()=>{let fail=true;const pending=[];const session=createSession({fetch:()=>fail?Promise.reject(Error('offline')):new Promise(r=>pending.push(r))});session.set({id:'one',fullName:'Customer'});await session.refresh();assert.equal(session.customer.id,'one');fail=false;const old=session.refresh(),recent=session.refresh({supersede:true});pending[1]({ok:true,json:async()=>({authenticated:false})});await recent;pending[0]({ok:true,json:async()=>({authenticated:true,customer:{id:'old'}})});await old;assert.equal(session.customer,null);});

test('concurrent routine refreshes share the same request',async()=>{
  let count=0;
  let resolve;
  const session=createSession({fetch:()=>{count++;return new Promise(r=>resolve=r);}});
  const first=session.refresh();
  const second=session.refresh();
  assert.equal(first,second);
  assert.equal(count,1);
  resolve({ok:true,json:async()=>({authenticated:false})});
  await second;
});

test('legacy session deadline covers the response body and retains the known session on timeout',async()=>{
  const {readFileSync}=require('node:fs');
  const {runInNewContext}=require('node:vm');
  let deadline;
  const context={
    module:{exports:{}},
    AbortController,
    setTimeout:fn=>{deadline=fn;return 1;},
    clearTimeout:()=>{deadline=null;},
  };
  runInNewContext(readFileSync(require.resolve('../customer-session'),'utf8'),context);
  let releaseBody;
  let received;
  const session=context.module.exports({fetch:async (_url,{signal})=>{
    received=signal;
    return {ok:true,json:()=>new Promise(resolve=>{releaseBody=resolve;})};
  }});
  session.set({id:'existing'});
  const pending=session.refresh();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(session.refresh(),pending);
  assert.equal(typeof releaseBody,'function');
  deadline();
  assert.equal(received.aborted,true);
  releaseBody({authenticated:false});
  await pending;
  assert.equal(session.customer.id,'existing');
  assert.equal(deadline,null);
});
