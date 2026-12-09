const {Router}=require('express');
const {rateLimit}=require('express-rate-limit');
const {z}=require('zod');
const {requirePermission}=require('./staff-access');
const {withTransaction}=require('./db');
const {appendAudit}=require('./audit');
const dns=require('node:dns').promises;
const mxResolver=new dns.Resolver({timeout:3000,tries:1});
const domainResolver={resolveMx:domain=>mxResolver.resolveMx(domain),lookup:domain=>dns.lookup(domain)};
const reasons={recipient_rejected:'Email người mua bị máy chủ từ chối',domain_missing:'Tên miền email không tồn tại',delivery_failed:'Gửi email không thành công; cần kiểm tra cấu hình hoặc liên hệ người mua',delivery_unknown:'Chưa xác định kết quả gửi email',delivery_delayed:'Email chưa gửi sau 15 phút'};
async function inspectDomain(email,resolver=domainResolver){
 const domain=email.split('@').at(-1);
 try{const mx=await resolver.resolveMx(domain);if(mx.some(r=>r.exchange&&r.exchange!=='.'))return 'valid';if(mx.length)return 'missing';}
 catch(e){if(e.code==='ENOTFOUND')return 'missing';if(e.code!=='ENODATA')return 'unknown';}
 try{await resolver.lookup(domain);return 'valid';}catch(e){return e.code==='ENOTFOUND'?'missing':'unknown';}
}
async function screenNextEmail(pool,{resolver=dns}={}){
 const row=(await pool.query("SELECT j.id,o.email FROM order_email_outbox j JOIN orders o ON o.id=j.order_id WHERE j.kind='receipt' AND j.status='pending' AND j.next_attempt_at<=now() ORDER BY j.created_at,j.id LIMIT 1")).rows[0];
 if(row&&await inspectDomain(row.email,resolver)==='missing')await pool.query("UPDATE order_email_outbox SET status='failed',finished_at=now(),result='Tên miền email không tồn tại' WHERE id=$1 AND status='pending'",[row.id]);
}
async function classify(pool){
 const {rows: released}=await pool.query(`UPDATE order_reviews r
 SET resolved_at=now(),updated_at=now(),resolution='Tự đóng cờ kỹ thuật do chậm gửi email'
 FROM order_email_outbox j WHERE j.order_id=r.order_id AND j.kind='receipt'
 AND j.status IN ('pending','sending','sent') AND r.reason='delivery_delayed'
 AND r.resolved_at IS NULL AND r.resolution IS NULL RETURNING r.order_id`);
 const {rows: flagged}=await pool.query(`INSERT INTO order_reviews(order_id,reason)
 SELECT j.order_id,CASE WHEN j.result='Tên miền email không tồn tại' THEN 'domain_missing' WHEN j.result='SMTP từ chối' THEN 'recipient_rejected' WHEN j.status='unknown' THEN 'delivery_unknown' ELSE 'delivery_failed' END
 FROM order_email_outbox j JOIN orders o ON o.id=j.order_id WHERE j.kind='receipt' AND j.status IN ('failed','unknown')
 ON CONFLICT(order_id) DO UPDATE SET reason=EXCLUDED.reason,updated_at=now(),resolved_at=NULL,resolution=NULL
 WHERE order_reviews.reason='delivery_delayed' AND (order_reviews.resolution IS NULL OR
 order_reviews.resolution='Tự đóng cờ kỹ thuật do chậm gửi email') RETURNING order_id`);
 if(released.length||flagged.length){
  require('./cache').invalidateTags(['orders'],{immediate:true});
  require('./realtime-sse').publishAdminEvent('notification:refresh',{type:'order_review'});
 }
}
async function guardContact(client,customer){
 const phone=customer.phone.replace(/\D/g,'');
 // A stable lock serializes simultaneous submissions for the same contact.
 for(const key of ['email:'+customer.email.toLowerCase(),'phone:'+phone].sort())await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',['order-limit:'+key]);
 const {rows}=await client.query("SELECT count(*)::int AS n FROM orders WHERE created_at>now()-interval '15 minutes' AND (lower(email)=$1 OR regexp_replace(phone,'[^0-9]','','g')=$2)",[customer.email.toLowerCase(),phone]);
 if(rows[0].n>3)throw Object.assign(Error('Thông tin liên hệ này đã đặt nhiều đơn liên tiếp. Vui lòng chờ 15 phút hoặc gọi GAERU để xác nhận.'),{status:429});
}
function reviewRouter(pool,config){
 const r=Router(),limit=rateLimit({windowMs:60000,limit:60,standardHeaders:'draft-8',legacyHeaders:false});
 r.get('/orders/review/count',limit,requirePermission('orders.read'),async(_req,res,next)=>{
  try{
   const {rows}=await pool.query('SELECT count(*)::int AS n FROM order_reviews WHERE resolved_at IS NULL');
   res.set('Cache-Control','no-store').json({total:rows[0].n});
  }catch(error){next(error);}
 });
 r.get('/orders/review',limit,requirePermission('orders.read'),async(req,res,next)=>{
  const query=z.object({
   limit:z.coerce.number().int().min(1).max(100).default(100),
   cursor:z.string().max(256).optional()
  }).safeParse(req.query);
  if(!query.success)return res.status(400).json({error:'Phân trang không hợp lệ.'});
  const {limit:pageSize,cursor}=query.data;
  let after=null;
  if(cursor){
   try{
    after=z.tuple([z.iso.datetime({offset:true}),z.string().uuid()]).parse(JSON.parse(Buffer.from(cursor,'base64url').toString('utf8')));
   }catch{return res.status(400).json({error:'Mốc phân trang không hợp lệ.'});}
  }
  try{
   const result=await pool.query(`
    SELECT o.id,o.order_number AS "orderNumber",o.customer_name AS "customerName",o.email,o.phone,o.address,o.city,o.status,o.payment_status AS "paymentStatus",
      o.total_vnd AS "totalVnd",r.reason,r.created_at AS "flaggedAt",
      to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
      (SELECT jsonb_agg(jsonb_build_object('productName',i.product_name,'variantName',i.variant_name,'quantity',i.quantity)) FROM order_items i WHERE i.order_id=o.id) AS items
    FROM order_reviews r JOIN orders o ON o.id=r.order_id
    WHERE r.resolved_at IS NULL AND ($2::timestamptz IS NULL OR (r.created_at,o.id)<($2::timestamptz,$3::uuid))
    ORDER BY r.created_at DESC,o.id DESC LIMIT $1`,[pageSize+1,after?.[0]||null,after?.[1]||null]);
   const rows=result.rows.slice(0,pageSize),last=rows.at(-1);
   const nextCursor=result.rows.length>pageSize?Buffer.from(JSON.stringify([last.cursor_at,last.id])).toString('base64url'):null;
   const total=(await pool.query('SELECT count(*)::int AS n FROM order_reviews WHERE resolved_at IS NULL')).rows[0].n;
   const {adminNotificationRecipients}=require('./smtp-delivery');
   const recipientList=await adminNotificationRecipients(pool,config);
   res.set('Cache-Control','no-store').json({
    orders:rows.map(({cursor_at,...order})=>({...order,reasonText:reasons[order.reason]||order.reason})),total,nextCursor,
    notifications:{recipient:recipientList[0]||null,recipients:recipientList,smtpConfigured:Boolean(config.smtp),counts:(await pool.query('SELECT status,count(*)::int AS total FROM order_admin_email_outbox GROUP BY status')).rows}
   });
  }catch(error){next(error);}
 });
 r.post('/orders/:id/review',limit,requirePermission('orders.write'),async(req,res,next)=>{const p=z.object({resolution:z.string().trim().min(5).max(1000)}).strict().safeParse(req.body);if(!z.string().uuid().safeParse(req.params.id).success||!p.success)return res.status(400).json({error:'Nhập kết quả gọi xác nhận (ít nhất 5 ký tự).'});try{const changed=await withTransaction(pool,async c=>{const row=(await c.query('UPDATE order_reviews SET resolved_at=now(),resolution=$2,updated_at=now() WHERE order_id=$1 AND resolved_at IS NULL RETURNING order_id',[req.params.id,p.data.resolution])).rows[0];if(row)await appendAudit(c,{actor:req.admin,action:'order.review.resolve',entityType:'order',entityId:row.order_id,metadata:{resolution:p.data.resolution}});return row;});if(!changed)return res.status(404).json({error:'Đơn không còn trong khu vực chờ xác minh.'});try{require('./cache').invalidateTags(['orders',`order:${req.params.id}`],{immediate:true});}catch(_){}try{const sse=require('./realtime-sse');sse.publishAdminEvent('order:update',{orderId:req.params.id,reviewResolved:true});sse.publishAdminEvent('notification:refresh',{type:'order_review'});}catch(_){}res.json({message:'Đã lưu kết quả gọi và đưa đơn trở lại danh sách xử lý. Trạng thái thanh toán không thay đổi.'});}catch(e){next(e);}});
 return r;
}
const {adminNotificationRecipients,sendAdminNotification,failureStatus,retryDelaySeconds}=require('./smtp-delivery');
async function notifyAdmin(pool,config,mailer){
 if(!mailer||!config.smtp?.from)return false;
 await pool.query("UPDATE order_admin_email_outbox SET status='unknown',finished_at=now(),result='Tiến trình gián đoạn; kiểm tra trước khi gửi lại' WHERE status='sending' AND attempted_at<now()-interval '2 minutes'");
 const targets=await adminNotificationRecipients(pool,config);if(!targets.length)return false;
 const job=await withTransaction(pool,async c=>{const row=(await c.query("SELECT j.id,j.attempts,o.order_number,o.customer_name,o.phone,o.email,o.total_vnd,o.payment_method FROM order_admin_email_outbox j JOIN orders o ON o.id=j.order_id WHERE j.status='pending' AND j.next_attempt_at<=now() ORDER BY o.created_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1")).rows[0];if(!row)return null;await c.query("UPDATE order_admin_email_outbox SET status='sending',recipient=$2,attempts=attempts+1,attempted_at=now() WHERE id=$1",[row.id,targets.join(', ')]);return {...row,attempts:row.attempts+1};});
 if(!job)return false;
 if(job.skipped)return true;
 const base=require('./primary-domain').normalizePublicBase(config.PUBLIC_BASE_URL||config.smtp.publicBaseUrl);
 try{const delivery=await sendAdminNotification(mailer,pool,config,{subject:'GAERU · Đơn mới '+job.order_number,text:'Có đơn hàng mới '+job.order_number+'\nNgười mua: '+job.customer_name+'\nĐiện thoại: '+job.phone+'\nEmail: '+job.email+'\nTổng: '+new Intl.NumberFormat('vi-VN').format(job.total_vnd)+' ₫\nPhương thức: '+job.payment_method+'\nKiểm tra đơn và mục Đơn hàng rác / chờ xác minh trước khi giao:\n'+base+'/gaeru_ceo#orders',badge:'ĐƠN HÀNG MỚI',badgeTone:'green',preheader:`${job.order_number} · ${job.customer_name} · ${new Intl.NumberFormat('vi-VN').format(job.total_vnd)} ₫`,leadText:'Hệ thống vừa tiếp nhận một đơn hàng mới. Vui lòng rà soát thông tin người mua và hàng chờ xác minh trước khi bàn giao vận chuyển.',htmlBodyText:'',summaryRows:[{label:'Mã đơn hàng',value:job.order_number},{label:'Người mua',value:job.customer_name},{label:'Số điện thoại',value:job.phone},{label:'Email',value:job.email},{label:'Phương thức thanh toán',value:String(job.payment_method||'').toUpperCase()},{label:'Tổng giá trị',value:new Intl.NumberFormat('vi-VN').format(job.total_vnd)+' ₫',emphasis:true,accent:true}],actionUrl:base+'/gaeru_ceo#orders',actionLabel:'Kiểm tra đơn hàng',messageId:'<admin-order-'+job.id+'@gaeru.com>'});await pool.query("UPDATE order_admin_email_outbox SET status=$2,finished_at=now(),result=$3 WHERE id=$1 AND status='sending'",[job.id,delivery.accepted?'sent':delivery.rejected?'failed':'unknown',delivery.accepted?'SMTP đã tiếp nhận':'Kiểm tra gửi email quản trị']);}
 catch(e){const state=failureStatus(e,job.attempts,5);const retry=state==='pending';const delaySec=retryDelaySeconds(job.attempts);await pool.query("UPDATE order_admin_email_outbox SET status=$2,next_attempt_at=now()+($4::text||' seconds')::interval,finished_at=CASE WHEN $2='pending' THEN NULL ELSE now() END,result=$3 WHERE id=$1 AND status='sending'",[job.id,state,retry?'Chờ thử lại kết nối SMTP':state==='failed'?'SMTP từ chối hoặc đã hết số lần thử kết nối':'Kiểm tra kết quả trước khi gửi lại',delaySec]);}
 return true;
}
module.exports={inspectDomain,screenNextEmail,classify,guardContact,reviewRouter,notifyAdmin};
