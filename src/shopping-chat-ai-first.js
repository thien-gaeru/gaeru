const {randomUUID}=require('node:crypto');
const {withTransaction}=require('./db');
const {getRelevantWebKnowledge}=require('./chat-web-knowledge');

let activeWakeup=null;
const AI_CHAT_WORKER_IPC_KEY = Symbol.for('gaeru.aiChatWorker.ipcRegistered');
if (typeof process.on === 'function' && !process[AI_CHAT_WORKER_IPC_KEY]) {
  process[AI_CHAT_WORKER_IPC_KEY] = true;
  process.on('message', (msg) => {
    if (msg?.type === 'AI_CHAT_WORKER_KICK' && typeof activeWakeup === 'function') {
      setImmediate(activeWakeup);
    }
  });
}
function kickAIChatWorker(){
  if(typeof activeWakeup==='function') {
    setImmediate(activeWakeup);
    return;
  }
  if (typeof process.send === 'function') {
    try { process.send({ type: 'AI_CHAT_WORKER_KICK' }); } catch (_) {}
  }
}

function requestsHuman(text){
  const value=String(text).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/đ/g,'d').toLowerCase();
  if(/(?:khong|dung|khoi|ngung|thoi)\s+(?:can|muon|chuyen|ket noi|noi chuyen|lam phien|gap).{0,20}(?:nhan vien|nguoi that|tu van vien)/.test(value))return false;
  return /(?:gap|chuyen|ket noi|noi chuyen|lien he|goi).{0,35}(?:nhan vien|nguoi that|tu van vien)|(?:human|live agent)|khong muon.{0,12}(?:ai|bot)/.test(value);
}
const MAX_RESUME_RETRIES=2;
function enqueueAfterCommit(onCommit,fn){
  if(Array.isArray(onCommit)){onCommit.push(fn);return;}
  // When no explicit post-commit collector is provided by a direct caller, avoid emitting
  // uncommitted SSE events mid-transaction; callers inside routes/workers pass onCommit.
}
function flushAfterCommit(onCommit){
  if(!Array.isArray(onCommit))return;
  for(const fn of onCommit){try{fn();}catch(_){}}
}

async function handoff(client,id,reason,answer,{onCommit}={}){
  const row=(await client.query('SELECT handling_mode,status FROM shopping_chat_threads WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row||row.status!=='open'||row.handling_mode==='human')return false;
  await client.query("UPDATE shopping_chat_threads SET handling_mode='human',handoff_offered_at=NULL,handoff_started_at=now(),handoff_reason=$2,awaiting_admin=true,version=version+1,updated_at=now() WHERE id=$1",[id,reason]);
  const body=(answer?answer+'\n\n':'')+'Đã chuyển hội thoại cho nhân viên GAERU. Bạn có thể tiếp tục để lại thông tin tại đây.';
  await client.query("INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'ai',$2,$3)",[id,body,randomUUID()]);
  enqueueAfterCommit(onCommit,()=>{require('./realtime-sse').publishChatEvent(id,'chat:message',{threadId:id,sender:'ai',body});});
  await client.query("INSERT INTO shopping_chat_email_outbox(thread_id,account_key,bucket,kind) SELECT $1,account_key,floor(extract(epoch FROM now())/300)::bigint,'handoff' FROM shopping_chat_email_preferences WHERE enabled=true ON CONFLICT DO NOTHING",[id]);
  enqueueAfterCommit(onCommit,()=>{require('./shopping-chat-email').nudgeChatEmailWorker?.();});
  if(!Array.isArray(onCommit)){try{require('./shopping-chat-email').nudgeChatEmailWorker?.();}catch(_){}}
  return true;
}
async function offerHandoff(client,id,reason,answer,{onCommit}={}){
  const row=(await client.query('SELECT handling_mode,status,handoff_offered_at FROM shopping_chat_threads WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row||row.status!=='open'||row.handling_mode==='human'||row.handoff_offered_at)return false;
  await client.query('UPDATE shopping_chat_threads SET handoff_offered_at=now(),handoff_reason=$2,awaiting_admin=false,version=version+1,updated_at=now() WHERE id=$1',[id,reason]);
  const body=answer||'AI chưa thể tiếp tục trả lời. Chọn Gặp nhân viên để được hỗ trợ.';
  await client.query("INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'ai',$2,$3)",[id,body,randomUUID()]);
  enqueueAfterCommit(onCommit,()=>{require('./realtime-sse').publishChatEvent(id,'chat:message',{threadId:id,sender:'ai',body});});
  return true;
}
async function loadActionableCustomerMessage(client, threadId, messageId) {
  const msg = (await client.query(
    `SELECT id, body, sender
     FROM shopping_chat_messages
     WHERE thread_id = $1 AND id = $2 AND sender = 'customer'`,
    [threadId, messageId]
  )).rows[0];
  if (!msg) return null;
  // Supersede this message if a newer customer message, any admin reply, or any real AI job reply
  // (identified by request_key matching shopping_chat_ai_jobs.id) arrived after it.
  // System handoff/resume notices use random UUIDs not present in shopping_chat_ai_jobs, so they
  // do NOT block AI from answering a queued pending question after resumeAI().
  const superseded = (await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM shopping_chat_messages m
       WHERE m.thread_id = $1
         AND (
           (m.id > $2 AND m.sender IN ('customer', 'admin'))
           OR (
             m.sender = 'ai'
             AND EXISTS (
               SELECT 1 FROM shopping_chat_ai_jobs j
               WHERE j.id = m.request_key
                 AND j.thread_id = $1
                 AND (m.id > $2 OR j.message_id = $2)
             )
           )
         )
     ) AS superseded`,
    [threadId, messageId]
  )).rows[0]?.superseded;
  return superseded ? null : msg;
}

async function resumeAI(client,id,reason='staff_timeout',{onCommit,maxRetries=MAX_RESUME_RETRIES}={}){
  const boundedMaxRetries=Math.max(0,Math.min(10,Number.isFinite(Number(maxRetries))?Number(maxRetries):MAX_RESUME_RETRIES));
  // Canonical lock order: shopping_chat_threads -> shopping_chat_ai_jobs
  const row=(await client.query('SELECT handling_mode,status,handoff_started_at FROM shopping_chat_threads WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row||row.status!=='open'||row.handling_mode!=='human')return false;
  const staffReplied=(await client.query("SELECT EXISTS(SELECT 1 FROM shopping_chat_messages WHERE thread_id=$1 AND sender='admin' AND created_at>=COALESCE($2::timestamptz,'epoch'::timestamptz)) AS replied",[id,row.handoff_started_at])).rows[0]?.replied;
  if(staffReplied)return false;
  // Find latest unanswered substantive customer question so AI actually answers it upon resume.
  const pendingQuestion=(await client.query(
    `SELECT m.id, m.body
     FROM shopping_chat_messages m
     WHERE m.thread_id = $1
       AND m.sender = 'customer'
       AND NOT EXISTS (
         SELECT 1 FROM shopping_chat_messages a
         WHERE a.thread_id = $1 AND a.sender = 'admin' AND a.id > m.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM shopping_chat_messages r
         JOIN shopping_chat_ai_jobs j ON j.id = r.request_key AND j.thread_id = $1
         WHERE r.thread_id = $1 AND r.sender = 'ai' AND (r.id > m.id OR j.message_id = m.id)
       )
     ORDER BY m.id DESC
     LIMIT 1`,
    [id]
  )).rows[0]||null;
  const candidateEligible=Boolean(
    pendingQuestion &&
    String(pendingQuestion.body||'').trim().length>0 &&
    !requestsHuman(pendingQuestion.body)
  );
  await client.query("UPDATE shopping_chat_threads SET handling_mode='ai',handoff_offered_at=NULL,handoff_started_at=NULL,handoff_reason=$2,awaiting_admin=false,version=version+1,updated_at=now() WHERE id=$1",[id,reason]);
  let queued=false;
  if(candidateEligible){
    // CHAT-RESUME-02: Only retry skipped/failed jobs or jobs that ended via handoff_offered
    // (never answered/handed_off/unknown jobs), enforce bounded retry_count, bump attempt_generation
    // to fence stale workers, and verify RETURNING before claiming the question is being processed.
    const upsertRes=await client.query(
      `INSERT INTO shopping_chat_ai_jobs(thread_id,message_id,status,started_at,outcome,attempt_generation,retry_count)
       VALUES($1,$2,'pending',NULL,NULL,1,0)
       ON CONFLICT (message_id) DO UPDATE
         SET status='pending',
             started_at=NULL,
             outcome=NULL,
             attempt_generation=shopping_chat_ai_jobs.attempt_generation+1,
             retry_count=shopping_chat_ai_jobs.retry_count+1
         WHERE (
           shopping_chat_ai_jobs.status IN ('skipped','failed')
           OR (shopping_chat_ai_jobs.status='done' AND shopping_chat_ai_jobs.outcome='handoff_offered')
         )
           AND shopping_chat_ai_jobs.retry_count < $3
           AND NOT EXISTS (
             SELECT 1 FROM shopping_chat_messages r
             WHERE r.thread_id = shopping_chat_ai_jobs.thread_id
               AND r.sender = 'ai'
               AND r.request_key = shopping_chat_ai_jobs.id
           )
       RETURNING id, status`,
      [id,pendingQuestion.id,boundedMaxRetries]
    );
    if(upsertRes.rows.length>0){
      queued=true;
    }else{
      const activeRes=await client.query(
        `SELECT id, status FROM shopping_chat_ai_jobs
         WHERE message_id = $1 AND status IN ('pending', 'running')`,
        [pendingQuestion.id]
      );
      queued=activeRes.rows.length>0;
    }
  }
  const body=queued
    ?'Sau 5 phút chưa có nhân viên phản hồi, trợ lý GAERU AI đã tự động kích hoạt lại và đang xử lý câu hỏi đang chờ của bạn. Bạn cũng có thể gọi 082.919.1080 nếu cần gặp trực tiếp.'
    :'Sau 5 phút chưa có nhân viên phản hồi, trợ lý GAERU AI đã tự động kích hoạt lại. Bạn hãy gửi câu hỏi cần tư vấn tại đây (hoặc gọi 082.919.1080 nếu cần gặp trực tiếp).';
  await client.query("INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'ai',$2,$3)",[id,body,randomUUID()]);
  enqueueAfterCommit(onCommit,()=>{require('./realtime-sse').publishChatEvent(id,'chat:message',{threadId:id,sender:'ai',body});});
  return true;
}
async function resumeTimedOutHumanThreads(pool){
  if (typeof pool?.query === 'function') {
    const hasCandidate = (await pool.query(
      "SELECT EXISTS (SELECT 1 FROM shopping_chat_threads WHERE status='open' AND handling_mode='human' AND handoff_started_at IS NOT NULL AND handoff_started_at <= now() - interval '300 seconds') AS has_candidate"
    ).catch(() => null))?.rows?.[0]?.has_candidate;
    if (hasCandidate === false) return 0;
  }
  let count=0;
  const onCommit=[];
  await withTransaction(pool,async c=>{
    const rows=(await c.query(`
      SELECT t.id
      FROM shopping_chat_threads t
      WHERE t.status='open'
        AND t.handling_mode='human'
        AND t.handoff_started_at IS NOT NULL
        AND t.handoff_started_at <= now() - interval '300 seconds'
        AND NOT EXISTS (
          SELECT 1 FROM shopping_chat_messages m
          WHERE m.thread_id = t.id
            AND m.sender = 'admin'
            AND m.created_at >= t.handoff_started_at
        )
      FOR UPDATE SKIP LOCKED
      LIMIT 10
    `)).rows;
    for(const r of rows){
      if(await resumeAI(c,r.id,'staff_timeout',{onCommit})){
        count++;
      }
    }
  });
  flushAfterCommit(onCommit);
  if(count>0)kickAIChatWorker();
  return count;
}
async function processAIChat(pool,config,{decisionFn,transport}={}){
  if (typeof pool?.query === 'function') {
    const hasWork = (await pool.query(
      "SELECT EXISTS (SELECT 1 FROM shopping_chat_ai_jobs WHERE status='pending' OR (status='running' AND started_at < now() - interval '45 seconds')) AS has_work"
    ).catch(() => null))?.rows?.[0]?.has_work;
    if (hasWork === false) return false;
  }
  // Recover stale running jobs strictly in canonical lock order: shopping_chat_threads -> shopping_chat_ai_jobs
  const staleCandidates=(await pool.query(
    "SELECT id, thread_id, attempt_generation FROM shopping_chat_ai_jobs WHERE status='running' AND started_at < now() - interval '45 seconds' ORDER BY started_at ASC LIMIT 20"
  )).rows;
  for(const stale of staleCandidates){
    const staleOnCommit=[];
    await withTransaction(pool,async c=>{
      await c.query('SELECT id FROM shopping_chat_threads WHERE id=$1 FOR UPDATE',[stale.thread_id]);
      const marked=(await c.query(
        "UPDATE shopping_chat_ai_jobs SET status='failed', outcome='failed' WHERE id=$1 AND status='running' AND attempt_generation=$2 AND started_at < now() - interval '45 seconds' RETURNING id",
        [stale.id,stale.attempt_generation]
      )).rows[0];
      if(marked){
        await offerHandoff(c,stale.thread_id,'ai_interrupted','AI hiện chưa thể tiếp tục trả lời. Chọn Gặp nhân viên để được hỗ trợ.',{onCommit:staleOnCommit});
      }
    });
    flushAfterCommit(staleOnCommit);
  }
  const job=await withTransaction(pool,async c=>{
    const row=(await c.query("SELECT * FROM shopping_chat_ai_jobs WHERE status='pending' ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1")).rows[0];
    if(!row)return null;
    const thread=(await c.query('SELECT * FROM shopping_chat_threads WHERE id=$1',[row.thread_id])).rows[0];
    const targetMsg=await loadActionableCustomerMessage(c,row.thread_id,row.message_id);
    if(!thread||thread.status!=='open'||thread.handling_mode!=='ai'||(thread.handoff_offered_at&&!requestsHuman(targetMsg?.body))||!targetMsg){
      await c.query("UPDATE shopping_chat_ai_jobs SET status='skipped', outcome='skipped' WHERE id=$1",[row.id]);return {skipped:true};
    }
    const claimed=(await c.query(
      "UPDATE shopping_chat_ai_jobs SET status='running', started_at=now(), outcome=NULL, attempt_generation=attempt_generation+1 WHERE id=$1 RETURNING attempt_generation",
      [row.id]
    )).rows[0];
    return {...row,attempt_generation:claimed.attempt_generation,thread,question:targetMsg.body};
  });
  if(!job)return false;if(job.skipped)return true;
  let result,reason='outside_capability',loadedCatalog=[],loadedHistory=[];
  try{
    if(requestsHuman(job.question)){reason='customer_request';result={handoff:true,answer:''};}
    else{
      const [usageRes,catalog,historyRes]=await Promise.all([
        pool.query("SELECT count(*)::int AS total FROM shopping_chat_ai_jobs WHERE thread_id=$1 AND status IN ('done','running') AND created_at>now()-interval '1 hour'",[job.thread_id]),
        require('./store-api').loadProducts(pool),
        pool.query('SELECT sender,body FROM shopping_chat_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT 10',[job.thread_id])
      ]);
      loadedCatalog=catalog;
      loadedHistory=historyRes.rows.reverse();
      const usage=usageRes.rows[0].total;
      if(usage>40){reason='ai_limit';result={handoff:true,answer:'AI đã đạt giới hạn xử lý của phiên này.'};}
      else{
        const facts=p=>({id:p.id,slug:p.slug,category:p.category,descriptor:p.descriptor,name:p.name,shopeeUrl:p.shopeeUrl||'',tiktokShopUrl:p.tiktokShopUrl||'',description:String(p.description||'').slice(0,job.thread.product_id?2400:480),variants:(p.variants||[]).slice(0,12).map(v=>({id:v.id,name:v.name,sku:v.sku,options:v.options||null,priceVnd:v.priceVnd,originalPriceVnd:v.originalPriceVnd,activePromotion:v.activePromotion||v.promotion||null,stockQuantity:v.stockQuantity,active:v.active!==false,available:Number(v.stockQuantity)>0}))});
        const selected=catalog.find(p=>p.id===job.thread.product_id);
        if(job.thread.product_id&&!selected)throw Error('Product unavailable');
        const webKnowledge=decisionFn
          ? await getRelevantWebKnowledge(pool,{question:job.question,selectedProduct:selected,transport})
          : null;
        const product=selected
          ?{...facts(selected),...(webKnowledge?{webKnowledge}:{}),contact:{email:'business@gaeru.com',phone:'082 919 1080'}}
          :{name:'Hỗ trợ GAERU',products:catalog.slice(0,20).map(facts),...(webKnowledge?{webKnowledge}:{}),contact:{email:'business@gaeru.com',phone:'082 919 1080'}};
        const history=loadedHistory;
        if(decisionFn){
          result=await decisionFn({config,product,question:{current:job.question,recentMessages:history},decision:true,...(transport?{transport}:{})});
        }else{
          result=await require('./gaeru-ai-customer').answerCustomerChat({pool,config,thread:job.thread,question:job.question,history,product});
        }
        if(typeof result?.handoff!=='boolean'||typeof result.answer!=='string'||(!result.handoff&&!result.answer.trim()))throw Error('Invalid AI decision');
      }
    }
  }catch{
    try{
      result=await require('./gaeru-ai-customer').generateGaeruAiResponse({pool,thread:job.thread,question:job.question,catalog:loadedCatalog,history:loadedHistory});
      reason='gaeru_ai_resolved';
    }catch(_){
      reason='ai_unavailable';result={handoff:true,answer:'AI hiện chưa thể trả lời chính xác câu hỏi này.'};
    }
  }
  let handedOffToHuman=false;
  const onCommit=[];
  await withTransaction(pool,async c=>{
    // Canonical lock order: shopping_chat_threads -> shopping_chat_ai_jobs
    const row=(await c.query('SELECT status,handling_mode FROM shopping_chat_threads WHERE id=$1 FOR UPDATE',[job.thread_id])).rows[0];
    const lockedJob=(await c.query('SELECT id,status,attempt_generation FROM shopping_chat_ai_jobs WHERE id=$1 FOR UPDATE',[job.id])).rows[0];
    // CHAT-RESUME-02 (CR-09): Fence stale workers whose attempt_generation was superseded or whose lease failed/requeued.
    if(!lockedJob||lockedJob.status!=='running'||Number(lockedJob.attempt_generation)!==Number(job.attempt_generation)){
      return;
    }
    const stillActionable=await loadActionableCustomerMessage(c,job.thread_id,job.message_id);
    if(row?.status!=='open'||row.handling_mode!=='ai'||!stillActionable){
      await c.query("UPDATE shopping_chat_ai_jobs SET status='skipped', outcome='skipped' WHERE id=$1 AND attempt_generation=$2",[job.id,job.attempt_generation]);
      return;
    }
    if(result.handoff){
      if(reason==='customer_request'){
        handedOffToHuman=await handoff(c,job.thread_id,reason,result.answer.slice(0,2400),{onCommit});
        await c.query("UPDATE shopping_chat_ai_jobs SET status='done', outcome='handed_off' WHERE id=$1 AND attempt_generation=$2",[job.id,job.attempt_generation]);
      }else{
        await offerHandoff(c,job.thread_id,reason,result.answer.slice(0,2400),{onCommit});
        await c.query("UPDATE shopping_chat_ai_jobs SET status='done', outcome='handoff_offered' WHERE id=$1 AND attempt_generation=$2",[job.id,job.attempt_generation]);
      }
    }else{
      const aiBody=result.answer.slice(0,3000);
      const insertedReply=(await c.query(
        "INSERT INTO shopping_chat_messages(thread_id,sender,body,request_key) VALUES($1,'ai',$2,$3) ON CONFLICT DO NOTHING RETURNING id",
        [job.thread_id,aiBody,job.id]
      )).rows[0];
      if(insertedReply){
        await c.query('UPDATE shopping_chat_threads SET awaiting_admin=false,version=version+1,updated_at=now() WHERE id=$1',[job.thread_id]);
        enqueueAfterCommit(onCommit,()=>{require('./realtime-sse').publishChatEvent(job.thread_id,'chat:message',{threadId:job.thread_id,sender:'ai',body:aiBody});});
      }
      await c.query("UPDATE shopping_chat_ai_jobs SET status='done', outcome='answered' WHERE id=$1 AND attempt_generation=$2",[job.id,job.attempt_generation]);
    }
  });
  flushAfterCommit(onCommit);
  if(handedOffToHuman){
    try{
      require('./admin-notifications').notifyAdminPushBackground(pool,config,{
        requiredPermissions:['customers.read'],
        title:'💬 Chat mua sắm · Khách cần gặp nhân viên',
        body:`${job.thread?.product_name||'Hội thoại mua sắm'}: ${String(job.question||'').slice(0,120)}`,
        target:'shopping-chat',
        tag:'shopping-chat:'+job.thread_id
      });
    }catch(_){}
  }
  return true;
}
function startAIChatWorker(pool,config,{intervalMs}={}){
  const isTestEnv=process.env.NODE_ENV==='test'||Boolean(process.env.NODE_TEST_CONTEXT);
  const pollMs=Number.isFinite(Number(intervalMs))&&Number(intervalMs)>0?Number(intervalMs):(isTestEnv?3000:20000);
  const resumeCheckIntervalMs=isTestEnv?0:30000;
  let stopped=false,running=false,pendingKick=false,lastResumeCheckAt=0;
  async function run(kicked=false){
    if(stopped)return;
    if(running){pendingKick=true;return;}
    running=true;
    try{
      do{
        pendingKick=false;
        const now=Date.now();
        if(!kicked&&(resumeCheckIntervalMs===0||now-lastResumeCheckAt>=resumeCheckIntervalMs)){
          lastResumeCheckAt=now;
          await resumeTimedOutHumanThreads(pool).catch(()=>{});
        }
        kicked=false;
        for(let i=0;i<12&&!stopped;i++){
          if(!await processAIChat(pool,config))break;
        }
      }while(pendingKick&&!stopped);
    }catch{
      console.error('AI chat queue temporarily unavailable');
    }finally{
      running=false;
    }
  }
  activeWakeup=()=>void run(true);
  const timer=setInterval(()=>void run(false),pollMs);
  timer.unref?.();
  void run(false);
  return()=>{
    stopped=true;
    if(activeWakeup)activeWakeup=null;
    clearInterval(timer);
  };
}
module.exports={requestsHuman,handoff,offerHandoff,resumeAI,resumeTimedOutHumanThreads,processAIChat,startAIChatWorker,kickAIChatWorker};
