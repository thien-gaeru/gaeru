'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const {createPglitePool}=require('./helpers/pglite-pool');
const {withTransaction}=require('../src/db');
const {writeRecord}=require('../src/admin-configuration');
const {DEFAULT_POLICY,earnPoints,redeemPoints,refundPoints,previewEarnClawback,getPendingRefundLockedEarnPoints}=require('../src/loyalty-api');
const {queryMomoRefundStatus,initiateMomoRefund}=require('../src/momo-refunds');
const {appendAudit}=require('../src/audit');

test('partial MoMo refunds retain the correct earned Xu and reverse only cumulative deltas', {timeout:120000},async t=>{
 const pool=await createPglitePool({t});let sequence=120000000;
 const config={NODE_ENV:'test',AUTH_ENCRYPTION_KEY:randomBytes(32).toString('hex'),SESSION_SECRET:'test-fixture-not-production'};
 await writeRecord(pool,config,'payment_momo',{partnerCode:'MOMO_FIXTURE',accessKey:'fixture-access',secretKey:'synthetic-not-live',environment:'sandbox',requestType:'payWithMethod',enabled:true},0,{username:'fixture',role:'owner'});
 const policy=async rate=>pool.query("INSERT INTO store_settings(setting_key,setting_value) VALUES('loyalty_policy',$1) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value",[JSON.stringify({version:1,tiers:DEFAULT_POLICY.tiers.map(row=>({...row,earnBasisPoints:rate}))})]);
 async function customer(){return (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash) VALUES('Khách kiểm thử Xu',$1,'0900000031','synthetic') RETURNING id",[randomUUID()+'@example.invalid'])).rows[0].id;}
 async function order(customerId,amount=20000){
  const row=(await pool.query(`INSERT INTO orders(order_number,customer_id,customer_name,email,phone,address,city,payment_method,status,payment_status,subtotal_vnd,total_vnd)
   VALUES($1,$2,'Khách kiểm thử','fixture@example.invalid','0900000031','Địa chỉ kiểm thử','Hà Nội','momo','completed','paid',$3,$3) RETURNING id,order_number,total_vnd`,['QA-'+randomUUID().toUpperCase(),customerId,amount])).rows[0];
  row.customerId=customerId;row.transId=String(++sequence);
  row.attemptId=(await pool.query(`INSERT INTO payment_attempts(order_id,provider,transaction_ref,provider_transaction_id,amount_vnd,status,expires_at)
   VALUES($1,'momo',$2,$3,$4,'paid',now()+interval '15 minutes') RETURNING id`,[row.id,row.order_number,row.transId,amount])).rows[0].id;return row;
 }
 const earn=(row,extra={})=>withTransaction(pool,c=>earnPoints(c,{customerId:row.customerId,orderId:row.id,orderTotalVnd:row.total_vnd,...extra}));
 const state=async id=>(await pool.query('SELECT points_balance,lifetime_earned,clawback_debt_points FROM customer_loyalty WHERE customer_id=$1',[id])).rows[0];
 async function refund(row,amount){
  const item=(await pool.query(`INSERT INTO momo_refunds(order_id,payment_attempt_id,order_number,refund_order_id,request_id,original_trans_id,amount_vnd,status,environment,created_by)
   VALUES($1,$2,$3,$4,$5,$6,$7,'pending','sandbox','fixture') RETURNING id,refund_order_id`,[row.id,row.attemptId,row.order_number,'RF-'+randomUUID(),randomUUID(),row.transId,amount])).rows[0];
  const refundTransId=++sequence;
  const reconcile=()=>queryMomoRefundStatus(pool,config,item.id,{fetcher:async(_url,options)=>{
   const body=JSON.parse(options.body);return new Response(JSON.stringify({partnerCode:body.partnerCode,requestId:body.requestId,resultCode:0,message:'Synthetic refund',refundTrans:[{orderId:item.refund_order_id,amount,resultCode:0,transId:refundTransId,createdTime:Date.now()}]}),{status:200,headers:{'content-type':'application/json'}});
  }});
  await reconcile();return {item,reconcile};
 }
 await t.test('refund before and after earning produce identical balances',async()=>{
  await policy(100);const states=[];
  for(const before of [true,false]){const id=await customer(),row=await order(id);if(!before)await earn(row);await refund(row,10000);if(before)await earn(row);states.push(await state(id));}
  assert.deepEqual(states[0],states[1]);assert.deepEqual(states[0],{points_balance:100,lifetime_earned:100,clawback_debt_points:0});
 });
 await t.test('successive partials, policy changes, callback replays and final full refund preserve ledger invariants',async()=>{
  await policy(100);const id=await customer(),row=await order(id);await earn(row);
  await policy(5000);await refund(row,5000);assert.equal((await state(id)).points_balance,150);
  const second=await refund(row,5000);assert.equal((await state(id)).points_balance,100);
  const before=await state(id);await second.reconcile();assert.deepEqual(await state(id),before);
  const preview=await previewEarnClawback(pool,{customerId:id,orderId:row.id});assert.equal(preview.earnToRevoke,100);
  await refund(row,10000);assert.deepEqual(await state(id),{points_balance:0,lifetime_earned:0,clawback_debt_points:0});
  const markers=(await pool.query("SELECT event_key FROM customer_loyalty_ledger WHERE order_id=$1 AND event_key LIKE 'refund-earn%'",[row.id])).rows;
  assert.equal(markers.length,3);assert.ok(markers.some(r=>r.event_key==='refund-earn:'+row.id));
 });
 await t.test('saved integer rate preserves exact rounding rather than prorating rounded earnings',async()=>{
  await policy(3);const states=[];
  for(const before of [true,false]){const id=await customer(),row=await order(id,19999);if(!before)await earn(row);await refund(row,9999);if(before)await earn(row);states.push(await state(id));}
  assert.deepEqual(states[0],states[1]);assert.equal(states[0].points_balance,3);
 });
 await t.test('explicit legacy ratio snapshot preserves the existing floating point contract',async()=>{
  await policy(3);const states=[];
  for(const before of [true,false]){const id=await customer(),row=await order(id,19999);if(!before)await earn(row,{pointsRatio:0.0003});await refund(row,9999);if(before)await earn(row,{pointsRatio:0.0003});states.push(await state(id));}
  assert.deepEqual(states[0],states[1]);assert.equal(states[0].points_balance,2);
 });
 await t.test('spent earnings create only the partial debt, replay once, and pending refunds lock only remaining earn',async()=>{
  await policy(100);const id=await customer(),row=await order(id);await earn(row);
  const spend=await order(id);await withTransaction(pool,c=>redeemPoints(c,{customerId:id,orderId:spend.id,pointsToRedeem:200,orderTotalVnd:20000}));
  const partial=await refund(row,10000);const before=await state(id);
  assert.deepEqual(before,{points_balance:0,lifetime_earned:100,clawback_debt_points:100});
  await partial.reconcile();assert.deepEqual(await state(id),before);
  const hold=(await pool.query(`INSERT INTO momo_refunds(order_id,order_number,refund_order_id,request_id,original_trans_id,amount_vnd,status,environment,created_by)
   VALUES($1,$2,$3,$4,$5,1000,'pending','sandbox','fixture') RETURNING id`,[row.id,row.order_number,'RF-'+randomUUID(),randomUUID(),row.transId])).rows[0];
  assert.equal(await getPendingRefundLockedEarnPoints(pool,id),100);await pool.query("UPDATE momo_refunds SET status='failed' WHERE id=$1",[hold.id]);
  await refund(row,10000);assert.deepEqual(await state(id),{points_balance:0,lifetime_earned:0,clawback_debt_points:200});
  const next=await order(id,30000);await earn(next);assert.deepEqual(await state(id),{points_balance:100,lifetime_earned:300,clawback_debt_points:0});
 });
 await t.test('legacy no-snapshot earnings use the original net earning base without current policy',async()=>{
  await policy(100);const id=await customer(),row=await order(id);await refund(row,10000);
  await pool.query("INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,tier,expires_at) VALUES($1,100,100,'bronze',now()+interval '12 months')",[id]);
  await pool.query("INSERT INTO customer_loyalty_ledger(customer_id,order_id,type,points,balance_after,reason,event_key) VALUES($1,$2,'earn',100,100,'Legacy net-base fixture',$3)",[id,row.id,'earn:'+row.id]);
  await policy(5000);const before=await state(id);
  const result=await withTransaction(pool,c=>refundPoints(c,{customerId:id,orderId:row.id,revokeEarnOnly:true,retainedEarnBaseVnd:10000}));
  assert.equal(result.revokedEarn,0);assert.deepEqual(await state(id),before);
 });
 async function legacyEarn(row,rate=null,rateKind=null,issued=5){
  await pool.query("INSERT INTO customer_loyalty(customer_id,points_balance,lifetime_earned,tier,expires_at) VALUES($1,$2,$2,'bronze',now()+interval '12 months')",[row.customerId,issued]);
  await pool.query("INSERT INTO customer_loyalty_ledger(customer_id,order_id,type,points,balance_after,reason,event_key) VALUES($1,$2,'earn',$4,$4,'Historical fixture',$3)",[row.customerId,row.id,'earn:'+row.id,issued]);
  if(rate!==null)await appendAudit(pool,{actor:{username:'fixture',role:'owner'},action:'loyalty.earn',entityType:'customer',entityId:row.customerId,metadata:{orderId:row.id,points:issued,earnBasisPoints:rate,...(rateKind?{calculationSnapshot:{version:1,kind:'earn',earnBaseVnd:row.total_vnd,rateKind}}:{})}});
 }
 await t.test('ambiguous rounding is recovered from historical earning audit rather than prorated rounded points',async()=>{
  await policy(5000);const id=await customer(),row=await order(id,19999);await legacyEarn(row,3,'basis_points');
  await refund(row,9999);assert.deepEqual(await state(id),{points_balance:3,lifetime_earned:3,clawback_debt_points:0});
 });
 await t.test('unprovable historical rounding blocks before reserving a refund or calling the provider',async()=>{
  const id=await customer(),row=await order(id,19999);await legacyEarn(row);const before=await state(id);let calls=0;
  await assert.rejects(initiateMomoRefund(pool,config,{orderNumber:row.order_number,amountVnd:9999,requestKey:randomUUID(),actor:{username:'fixture',role:'owner'},fetcher:async()=>{calls++;throw Error('must not call provider');}}),error=>error.status===409&&error.code==='LOYALTY_EARNING_SNAPSHOT_REQUIRED');
  assert.equal(calls,0);assert.deepEqual(await state(id),before);assert.equal((await pool.query('SELECT count(*)::int n FROM momo_refunds WHERE order_id=$1',[row.id])).rows[0].n,0);
 });
 await t.test('untyped historical rates cannot guess integer versus floating rounding',async()=>{
  for(const [base,issued,rate,remaining]of[[19999,5,3,10000],[20000,5800,2900,200]]){
   const id=await customer(),row=await order(id,base);await legacyEarn(row,rate,null,issued);const before=await state(id);
   await assert.rejects(withTransaction(pool,c=>refundPoints(c,{customerId:id,orderId:row.id,revokeEarnOnly:true,retainedEarnBaseVnd:remaining})),error=>error.code==='LOYALTY_EARNING_SNAPSHOT_REQUIRED');assert.deepEqual(await state(id),before);
  }
 });
 await t.test('an old writer cannot apply a second full reversal after a partial marker',async()=>{
  await policy(100);const id=await customer(),row=await order(id);await earn(row);await refund(row,10000);const before=await state(id);
  await assert.rejects(withTransaction(pool,async c=>{
   await c.query('UPDATE customer_loyalty SET points_balance=0,lifetime_earned=0 WHERE customer_id=$1',[id]);
   await c.query("INSERT INTO customer_loyalty_ledger(customer_id,order_id,type,points,balance_after,reason,event_key) VALUES($1,$2,'refund',-100,0,'Old writer fixture',$3)",[id,row.id,'refund-earn:'+row.id]);
  }),error=>error.code==='23514'&&error.constraint==='partial_loyalty_reversal_writer');
  assert.deepEqual(await state(id),before);await refund(row,10000);assert.equal((await state(id)).points_balance,0);
 });
});
