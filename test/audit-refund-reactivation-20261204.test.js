'use strict';
// Synthetic end-to-end regressions for refund and account reactivation boundaries.
process.env.NODE_ENV='test';
const {createRequire}=require('node:module');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const fromSource=createRequire(path.join(root,'package.json'));
const test=require('node:test'), assert=require('node:assert/strict');
const express=fromSource('express'), bcrypt=fromSource('bcryptjs');
const session=fromSource('express-session');
const {PGlite}=fromSource('@electric-sql/pglite');
const {migrateDatabase}=fromSource('./src/migrate');
const {createFinanceApi}=fromSource('./src/finance-api');
const {createOrderWorkflow}=fromSource('./src/order-workflow');
const {createStoreApi}=fromSource('./src/store-api');
const {createCustomerAuthRouter,startCustomerSession}=fromSource('./src/customer-auth');
const {createCustomerOAuthRouter}=fromSource('./src/customer-oauth');
const {signTestGoogleIdToken,createTestGoogleOAuthClient}=require('./helpers/google-id-token');
const actor={username:'synthetic-auditor',role:'owner',source:'bootstrap',permissions:['payments.write','orders.write','customers.write','finance.read']};
async function fixture(t){
 const db=await PGlite.create();let queue=Promise.resolve();
 async function lock(){const before=queue;let release;queue=new Promise(r=>{release=r;});await before;return release;}
 async function raw(sql,args){const result=!args&&sql.includes(';')?(await db.exec(sql)).at(-1):await db.query(sql,args);return {...result,rows:result?.rows||[],rowCount:result?.affectedRows??result?.rows?.length??0};}
 const pool={async query(sql,args){const release=await lock();try{return await raw(sql,args);}finally{release();}},async connect(){const release=await lock();return {query:raw,release};}};
 await migrateDatabase(pool);
 const app=express();app.use(express.json());app.use(session({secret:'synthetic-regression-secret-32-characters',resave:false,saveUninitialized:false}));
 app.use((req,_res,next)=>{req.admin=actor;req.session.admin=actor;req.session.csrfToken='synthetic-audit';next();});
 app.use('/api/gaeru_ceo',createFinanceApi(pool));
 app.use('/api',createStoreApi(pool,{config:{NODE_ENV:'test'}}));
 app.use('/auth',createCustomerAuthRouter(pool,{isTest:true,config:{NODE_ENV:'test'},mailer:null}));
 app.use('/oauth',createCustomerOAuthRouter(pool,{config:{NODE_ENV:'test',GOOGLE_CLIENT_ID:'test-google-client-id.apps.googleusercontent.com'},oauthClient:createTestGoogleOAuthClient(),startCustomerSession}));
 app.use((err,_req,res,_next)=>res.status(err.status||500).json({error:err.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 t.after(async()=>{await new Promise(r=>server.close(r));await db.close();});
 const base='http://127.0.0.1:'+server.address().port;
 let cookie='';
 const api=async(url,method='GET',body)=>{const response=await fetch(base+url,{method,headers:{'Content-Type':'application/json','X-CSRF-Token':'synthetic-audit',Cookie:cookie},body:JSON.stringify(body)});if(response.headers.get('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];return {status:response.status,body:await response.json()};};
 return {pool,api};
}

const {randomUUID}=require('node:crypto');
const {getOrderRefundLedger}=fromSource('./src/momo-refunds');
const {checkCustomerPhoneStatus,restoreCustomerFromTrash}=fromSource('./src/customer-lifecycle');
const {lockExpiredJunkAccounts,restoreCustomer}=fromSource('./src/account-retention');
const {withTransaction}=fromSource('./src/db');
async function order(f,received=0,status='pending') {
 const row=(await f.pool.query(`INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,status,payment_status,subtotal_vnd,shipping_fee_vnd,total_vnd) VALUES($1,'Synthetic Buyer','partial@example.invalid','0912345678','Synthetic Address','Ha Noi','bank_transfer','pending',$2,500000,0,500000) RETURNING *`,['FIX-'+randomUUID(),status])).rows[0];
 if(received){const response=await f.api('/api/gaeru_ceo/finance/customer-payments','POST',{orderId:row.id,amountVnd:received,method:'bank_transfer',reference:'FIXTURE-RECEIPT',requestKey:'fixture-'+randomUUID()});assert.equal(response.status,201,JSON.stringify(response));}
 return row;
}
const manual=(amount)=>({status:'cancelled',manualRefund:{amountVnd:amount,method:'bank_transfer',reference:'SYNTHETIC-REFUND-100K',confirmedSent:true}});
const workflow=createOrderWorkflow({config:{NODE_ENV:'test'}});
test('partial prepaid cancellation refunds exactly actual receipts and records one durable settlement',async t=>{
 const f=await fixture(t),row=await order(f,100000);
 for(const amount of [99999,100001,500000])await assert.rejects(()=>workflow.updateOrder(f.pool,row.id,manual(amount),actor),e=>e.status===409);
 const cancelled=await workflow.updateOrder(f.pool,row.id,manual(100000),actor);assert.equal(cancelled.status,'cancelled');
 await workflow.updateOrder(f.pool,row.id,manual(100000),actor);
 const refunds=(await f.pool.query('SELECT amount_vnd,reference FROM order_cancellation_refunds WHERE order_id=$1',[row.id])).rows;
 assert.deepEqual(refunds,[{amount_vnd:100000,reference:'SYNTHETIC-REFUND-100K'}]);
 const ledger=await getOrderRefundLedger(f.pool,{...row,status:'cancelled'});assert.equal(ledger.grossRefundableVnd,0);assert.equal(ledger.manualSettledVnd,100000);
 const summary=await f.api('/api/gaeru_ceo/finance/summary');assert.equal(summary.status,200);assert.equal(Number(summary.body.summary.salesPaidVnd),0);assert.equal(Number(summary.body.summary.salesOutstandingVnd),0);
});
test('cancellation rejects fabricated refund on unpaid order and preserves paid legacy proof requirement',async t=>{
 const f=await fixture(t),unpaid=await order(f);
 await assert.rejects(()=>workflow.updateOrder(f.pool,unpaid.id,manual(500000),actor),e=>e.status===409);
 assert.equal((await workflow.updateOrder(f.pool,unpaid.id,{status:'cancelled'},actor)).status,'cancelled');
 const legacy=await order(f,0,'paid');
 await assert.rejects(()=>workflow.updateOrder(f.pool,legacy.id,{status:'cancelled'},actor),e=>e.status===409);
 await assert.rejects(()=>workflow.updateOrder(f.pool,legacy.id,manual(100000),actor),e=>e.status===409);
 assert.equal((await workflow.updateOrder(f.pool,legacy.id,manual(500000),actor)).status,'cancelled');
 const proof=(await f.pool.query('SELECT amount_vnd,legacy_paid_attestation FROM order_cancellation_refunds WHERE order_id=$1',[legacy.id])).rows[0];
 assert.equal(Number(proof.amount_vnd),500000);assert.equal(proof.legacy_paid_attestation,true);
});
test('refund cancellation rejects insufficient permission and rolls back receipt metadata when later validation fails',async t=>{
 const f=await fixture(t),row=await order(f,100000);
 const staff={username:'restricted',role:'staff',permissions:['orders.write']};
 await assert.rejects(()=>workflow.updateOrder(f.pool,row.id,manual(100000),staff),e=>e.status===403);
 const failingWorkflow=createOrderWorkflow({config:{NODE_ENV:'test'},audit:async()=>{throw new Error('fixture audit failure');}});
 await assert.rejects(()=>failingWorkflow.updateOrder(f.pool,row.id,manual(100000),actor),/fixture audit failure/);
 assert.equal(Number((await f.pool.query('SELECT COUNT(*) AS n FROM order_cancellation_refunds WHERE order_id=$1',[row.id])).rows[0].n),0);
 assert.equal((await f.pool.query('SELECT status FROM orders WHERE id=$1',[row.id])).rows[0].status,'pending');
});
test('fully collected cancellation is exact; paid and receipt inconsistencies fail closed',async t=>{
 const f=await fixture(t),paid=await order(f,500000);
 await assert.rejects(()=>workflow.updateOrder(f.pool,paid.id,manual(500001),actor),e=>e.status===409);
 assert.equal((await workflow.updateOrder(f.pool,paid.id,manual(500000),actor)).status,'cancelled');
 const inconsistent=await order(f,100000);
 await f.pool.query("UPDATE orders SET payment_status='paid' WHERE id=$1",[inconsistent.id]);
 for(const amount of [100000,500000])await assert.rejects(()=>workflow.updateOrder(f.pool,inconsistent.id,manual(amount),actor),e=>e.status===409);
 const overpaid=await order(f,100000);
 await f.pool.query("INSERT INTO sales_receipts(order_id,amount_vnd,method,reference,request_key,request_hash,created_by) VALUES($1,500000,'bank_transfer','SYNTHETIC-OVERPAID',$2,'synthetic','fixture')",[overpaid.id,randomUUID()]);
 await assert.rejects(()=>workflow.updateOrder(f.pool,overpaid.id,manual(600000),actor),e=>e.status===409);
});
async function customer(f,phone='0123456789',deleted=false){
 const password='Synthetic-pass-783!',hash=await bcrypt.hash(password,4),email=randomUUID()+'@example.invalid';
 const row=(await f.pool.query(`INSERT INTO customers(full_name,email,phone,password_hash,active,lock_reason,locked_at,phone_invalid_at,created_at,deleted_at) VALUES('Synthetic Customer',$1,$2,$3,false,'invalid_phone_timeout',now(),now()-interval '2 days',now()-interval '2 days',CASE WHEN $4 THEN now() ELSE NULL END) RETURNING *`,[email,phone,hash,deleted])).rows[0];return {...row,password};
}
test('admin unlock grants one bounded phone grace, allows login/me and still relocks after expiry',async t=>{
 const f=await fixture(t),row=await customer(f);
 const unlocked=await f.api('/api/gaeru_ceo/customers/'+row.id,'PATCH',{active:true});assert.equal(unlocked.status,200);
 const after=(await f.pool.query('SELECT * FROM customers WHERE id=$1',[row.id])).rows[0];
 const state=checkCustomerPhoneStatus(after);assert.equal(state.isWarning,true);assert.equal(state.isExpired,false);assert.ok(state.remainingMs>11*3600000&&state.remainingMs<=12*3600000);
 const login=await f.api('/auth/login','POST',{email:row.email,password:row.password});assert.equal(login.status,200,JSON.stringify(login));
 const me=await f.api('/auth/me');assert.equal(me.body.authenticated,true);assert.equal(me.body.customer.phoneWarning,true);
 await f.pool.query("UPDATE customers SET phone_invalid_at=now()-interval '1 hour' WHERE id=$1",[row.id]);
 const beforeRepeat=(await f.pool.query('SELECT phone_invalid_at FROM customers WHERE id=$1',[row.id])).rows[0].phone_invalid_at;
 assert.equal((await f.api('/api/gaeru_ceo/customers/'+row.id,'PATCH',{active:true})).status,200);
 assert.equal(new Date((await f.pool.query('SELECT phone_invalid_at FROM customers WHERE id=$1',[row.id])).rows[0].phone_invalid_at).getTime(),new Date(beforeRepeat).getTime());
 await f.pool.query("UPDATE customers SET phone_invalid_at=now()-interval '13 hours' WHERE id=$1",[row.id]);
 assert.equal((await f.api('/auth/login','POST',{email:row.email,password:row.password})).status,403);
 assert.equal((await f.pool.query('SELECT active FROM customers WHERE id=$1',[row.id])).rows[0].active,false);
});
test('valid and empty phones do not get warnings; trash restoration grants invalid phone grace once',async t=>{
 const f=await fixture(t);
 for(const phone of ['0912345678','']){
  const row=await customer(f,phone);assert.equal((await f.api('/api/gaeru_ceo/customers/'+row.id,'PATCH',{active:true})).status,200);
  const actual=(await f.pool.query('SELECT * FROM customers WHERE id=$1',[row.id])).rows[0];assert.equal(actual.phone_invalid_at,null);assert.equal(checkCustomerPhoneStatus(actual).isWarning,false);
 }
 const trashed=await customer(f,'0123456789',true);
 await restoreCustomerFromTrash(f.pool,trashed.id,actor);
 const after=(await f.pool.query('SELECT * FROM customers WHERE id=$1',[trashed.id])).rows[0];assert.equal(checkCustomerPhoneStatus(after).isWarning,true);assert.equal(after.active,true);assert.equal(after.deleted_at,null);
 await restoreCustomerFromTrash(f.pool,trashed.id,actor);
 const repeated=(await f.pool.query('SELECT phone_invalid_at FROM customers WHERE id=$1',[trashed.id])).rows[0];assert.equal(new Date(repeated.phone_invalid_at).getTime(),new Date(after.phone_invalid_at).getTime());
 assert.equal((await f.api('/auth/login','POST',{email:trashed.email,password:trashed.password})).status,200);
});
test('Google login and retention worker honor the same unlock grace and its expiry',async t=>{
 const f=await fixture(t),row=await customer(f),subject='synthetic-google-'+randomUUID();
 await f.pool.query('UPDATE customers SET google_id=$2,email_verified_at=now() WHERE id=$1',[row.id,subject]);
 assert.equal((await f.api('/api/gaeru_ceo/customers/'+row.id,'PATCH',{active:true})).status,200);
 assert.equal(await lockExpiredJunkAccounts(f.pool),0);
 const credential=signTestGoogleIdToken({aud:'test-google-client-id.apps.googleusercontent.com',iss:'https://accounts.google.com',sub:subject,email:row.email,email_verified:true,name:row.full_name});
 const login=await f.api('/oauth/google','POST',{credential});assert.equal(login.status,200,JSON.stringify(login));assert.equal(login.body.customer.phoneWarning,true);
 await f.pool.query("UPDATE customers SET phone_invalid_at=now()-interval '13 hours' WHERE id=$1",[row.id]);
 const expired=await f.api('/oauth/google','POST',{credential});assert.equal(expired.status,403,JSON.stringify(expired));
 assert.equal((await f.pool.query('SELECT active FROM customers WHERE id=$1',[row.id])).rows[0].active,false);
 assert.equal((await f.api('/api/gaeru_ceo/customers/'+row.id,'PATCH',{active:true})).status,200);
 assert.equal(await lockExpiredJunkAccounts(f.pool),0);
 await f.pool.query("UPDATE customers SET phone_invalid_at=now()-interval '13 hours' WHERE id=$1",[row.id]);
 assert.equal(await lockExpiredJunkAccounts(f.pool),1);
});
test('retention restore preserves its authorization rules and starts one invalid-phone grace',async t=>{
 const f=await fixture(t),row=await customer(f,'0123456789',true);
 await f.pool.query('UPDATE customers SET deletion_recoverable=true WHERE id=$1',[row.id]);
 await assert.rejects(()=>withTransaction(f.pool,c=>restoreCustomer(c,row.id)),e=>e.status===403);
 assert.equal(await withTransaction(f.pool,c=>restoreCustomer(c,row.id,{admin:actor})),true);
 const actual=(await f.pool.query('SELECT * FROM customers WHERE id=$1',[row.id])).rows[0];assert.equal(checkCustomerPhoneStatus(actual).isWarning,true);
 assert.equal(await withTransaction(f.pool,c=>restoreCustomer(c,row.id,{admin:actor})),false);
 const repeated=(await f.pool.query('SELECT phone_invalid_at FROM customers WHERE id=$1',[row.id])).rows[0];assert.equal(new Date(repeated.phone_invalid_at).getTime(),new Date(actual.phone_invalid_at).getTime());
});
