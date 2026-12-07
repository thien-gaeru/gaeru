const {Router}=require('express');
const {z}=require('zod');
const bcrypt=require('bcryptjs');
const {randomBytes,createHash}=require('node:crypto');
const {rateLimit}=require('express-rate-limit');
const nodemailer=require('nodemailer');
const {requireCsrf}=require('./security');
const {withTransaction}=require('./db');
const {appendAudit}=require('./audit');
const {isValidVietnamMobile,normalizeVietnamPhone,isDisposableEmail}=require('./customer-lifecycle');
const hash=value=>createHash('sha256').update(String(value||'')).digest('hex');
const schema=z.object({email:z.string().trim().email().max(254).transform(v=>v.toLowerCase()),phone:z.string().trim().regex(/^\+?[0-9().\-\s]{8,25}$/).transform(v=>v.replace(/[().\-\s]/g,'')).refine(v=>/^\+?\d{8,15}$/.test(v)),password:z.string().min(1).max(200)}).strict();
const fail=(status,message)=>Object.assign(Error(message),{status});
function createContactChangeApi(pool,{smtpConfig=null,mailer,config=null}={}){
 if(mailer===undefined&&smtpConfig)mailer=nodemailer.createTransport(require('./smtp-security').smtpOptions(smtpConfig));
 const router=Router();
 const {sharedStore}=require('./security-hardening');
 router.use(async(req,res,next)=>{try{const id=req.session?.customer?.id;if(!id)return res.status(401).json({error:'Đăng nhập tài khoản để xác nhận thay đổi thông tin.'});const found=(await pool.query('SELECT id FROM customers WHERE id=$1 AND active=true AND deleted_at IS NULL',[id])).rows[0];if(!found)return res.status(401).json({error:'Tài khoản không còn hoạt động.'});req.customerId=id;next();}catch(e){next(e);}});
 router.post('/request',requireCsrf,rateLimit({...sharedStore(pool,config||{NODE_ENV:process.env.NODE_ENV},'contact-change'),windowMs:60*60*1000,limit:5,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Bạn đã gửi nhiều yêu cầu đổi thông tin. Vui lòng thử lại sau.'}}),async(req,res,next)=>{
  const parsed=schema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Kiểm tra email, số điện thoại và mật khẩu hiện tại.'});
  if(!mailer||!smtpConfig?.publicBaseUrl)return res.status(503).json({error:'Chưa cấu hình dịch vụ email để xác nhận thay đổi.'});
  const a=parsed.data;let requestId;
  try{
   const owner=(await pool.query('SELECT id,email,phone,password_hash FROM customers WHERE id=$1 AND active=true AND deleted_at IS NULL',[req.customerId])).rows[0];
   if(!owner||!owner.password_hash||!require('./audit-fixes/password-rules').withinBcryptLimit(a.password)||!await bcrypt.compare(a.password,owner.password_hash))throw fail(403,owner&&!owner.password_hash?'Tài khoản Google chưa thiết lập mật khẩu riêng; vui lòng tạo mật khẩu trước khi đổi liên hệ.':'Mật khẩu hiện tại không đúng.');
   const emailChanged=owner.email!==a.email;
   const rawPhoneChanged=owner.phone!==a.phone;
   if(rawPhoneChanged&&!isValidVietnamMobile(a.phone))throw fail(400,'Số điện thoại mới phải là số di động Việt Nam hợp lệ (10 chữ số, đầu số 03, 05, 07, 08 hoặc 09).');
   if(emailChanged&&isDisposableEmail(a.email))throw fail(400,'Không hỗ trợ địa chỉ email tạm thời hoặc dùng một lần.');
   const targetPhone=rawPhoneChanged?normalizeVietnamPhone(a.phone):owner.phone;
   if(owner.email===a.email&&owner.phone===targetPhone)return res.json({unchanged:true,message:'Email và số điện thoại không thay đổi.'});
   const oldToken=randomBytes(32).toString('base64url'),newToken=owner.email===a.email?null:randomBytes(32).toString('base64url');
   requestId=await withTransaction(pool,async client=>{
    const current=(await client.query('SELECT email,phone,password_hash FROM customers WHERE id=$1 AND active=true AND deleted_at IS NULL FOR UPDATE',[req.customerId])).rows[0];
    if(!current||current.email!==owner.email||current.phone!==owner.phone||current.password_hash!==owner.password_hash)throw fail(409,'Thông tin vừa thay đổi. Hãy tải lại trang.');
    if((await client.query('SELECT id FROM customers WHERE email=$1 AND id<>$2',[a.email,req.customerId])).rows.length)throw fail(409,'Email này không thể sử dụng cho tài khoản.');
    await client.query('UPDATE customer_contact_changes SET cancelled_at=now() WHERE customer_id=$1 AND applied_at IS NULL AND cancelled_at IS NULL',[req.customerId]);
    return(await client.query(`INSERT INTO customer_contact_changes(customer_id,old_email,new_email,old_phone,new_phone,credential_fingerprint,old_token_hash,new_token_hash,new_confirmed,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 minutes') RETURNING id`,[req.customerId,owner.email,a.email,owner.phone,targetPhone,hash(owner.password_hash),hash(oldToken),newToken?hash(newToken):null,!newToken])).rows[0].id;
   });
   const send=async(to,token,step)=>{
    const link=new URL('/tai-khoan',smtpConfig.publicBaseUrl);link.searchParams.set('contactVerify',token);
    const {prepareOutboundMail}=require('./smtp-delivery');
    const bodyText=`${step}\nYêu cầu đổi thông tin tài khoản GAERU sang email ${a.email}, số điện thoại ${targetPhone}. Hãy đăng nhập đúng tài khoản và mở liên kết sau để xác nhận. Liên kết dùng một lần, hiệu lực 30 phút:\n${link}\n\nNếu không phải bạn yêu cầu, không mở liên kết và liên hệ GAERU.`;
    await mailer.sendMail(prepareOutboundMail({smtp:smtpConfig},{to,subject:'GAERU · Xác nhận thay đổi thông tin tài khoản',text:bodyText},{messageIdPrefix:'contact',heading:'Xác nhận thay đổi thông tin liên hệ',badge:'BẢO MẬT LIÊN HỆ',badgeTone:'amber',preheader:'Xác nhận đổi email/số điện thoại tài khoản GAERU (hiệu lực 30 phút).',leadText:`${step} Hãy đăng nhập đúng tài khoản GAERU và bấm xác nhận để hoàn tất cập nhật thông tin liên hệ mới.`,htmlBodyText:'',summaryRows:[{label:'Email mới dự kiến',value:a.email},{label:'Số điện thoại mới',value:targetPhone},{label:'Hiệu lực liên kết',value:'30 phút · Dùng một lần'}],warningNote:'Nếu không phải bạn thực hiện yêu cầu này, tuyệt đối không bấm xác nhận và hãy liên hệ GAERU ngay qua business@gaeru.com.',actionUrl:link.toString(),actionLabel:'Xác nhận thay đổi liên hệ',showActionFallback:true}));
   };
   await send(owner.email,oldToken,'Xác nhận từ email hiện tại.');
   if(newToken)await send(a.email,newToken,'Xác minh hộp thư email mới.');
   res.json({pending:true,message:newToken?'Đã gửi liên kết đến email hiện tại và email mới. Xác nhận cả hai trong 30 phút để áp dụng thay đổi.':'Đã gửi liên kết đến email hiện tại. Số điện thoại chỉ được đổi sau khi bạn xác nhận trong 30 phút.'});
  }catch(error){
   if(requestId)await pool.query('UPDATE customer_contact_changes SET cancelled_at=now() WHERE id=$1 AND applied_at IS NULL',[requestId]);
   if(error.status)return res.status(error.status).json({error:error.message});
   if(error.code==='EAUTH'||error.responseCode===535)return res.status(503).json({error:'Dịch vụ email từ chối xác thực. Chưa thay đổi email hoặc số điện thoại.'});
   if(requestId)return res.status(503).json({error:'Chưa gửi đủ email xác nhận. Thông tin cũ được giữ nguyên; vui lòng thử lại sau.'});
   next(error);
  }
 });
 router.post('/complete',requireCsrf,async(req,res,next)=>{
  const parsed=z.object({token:z.string().min(32).max(128)}).strict().safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Liên kết xác nhận không hợp lệ.'});
  try{
   const tokenHash=hash(parsed.data.token);
   const result=await withTransaction(pool,async client=>{
    const {lockCustomer}=require('./account-retention');
    const locked=await lockCustomer(client,req.customerId);
    if(!locked||!locked.active||locked.deleted_at)throw fail(401,'Tài khoản không còn hoạt động.');
    const current={id:locked.id,fullName:locked.full_name,email:locked.email,phone:locked.phone,password_hash:locked.password_hash,email_verified_at:locked.email_verified_at};
    const row=(await client.query('SELECT * FROM customer_contact_changes WHERE customer_id=$1 AND (old_token_hash=$2 OR new_token_hash=$2) AND applied_at IS NULL AND cancelled_at IS NULL AND expires_at>now() FOR UPDATE',[req.customerId,tokenHash])).rows[0];
    if(!row||row.old_email!==current.email||row.old_phone!==current.phone||row.credential_fingerprint!==hash(current.password_hash))throw fail(400,'Liên kết đã dùng, hết hạn hoặc không thuộc tài khoản này.');
    const old=tokenHash===row.old_token_hash;
    if(old?row.old_confirmed:row.new_confirmed)throw fail(400,'Liên kết này đã được xác nhận.');
    const oldConfirmed=row.old_confirmed||old,newConfirmed=row.new_confirmed||!old;
    await client.query('UPDATE customer_contact_changes SET old_confirmed=$2,new_confirmed=$3 WHERE id=$1',[row.id,oldConfirmed,newConfirmed]);
    if(!oldConfirmed||!newConfirmed)return {pending:true,message:'Đã ghi nhận xác nhận. Hãy mở liên kết trong hộp thư còn lại để hoàn tất thay đổi.'};
    const emailChanged=row.old_email!==row.new_email;
    const phoneChanged=row.old_phone!==row.new_phone;
    if(phoneChanged&&!isValidVietnamMobile(row.new_phone))throw fail(400,'Số điện thoại mới không đúng định dạng di động Việt Nam hợp lệ.');
    const finalPhone=phoneChanged?normalizeVietnamPhone(row.new_phone):row.new_phone;
    const phoneIsValid=isValidVietnamMobile(finalPhone);
    const customer=(await client.query('UPDATE customers SET email=$2,phone=$3,email_verified_at=now(),reg_email_failed_at=NULL,phone_invalid_at=CASE WHEN $5::boolean THEN NULL ELSE phone_invalid_at END,google_id=CASE WHEN $4::boolean THEN NULL ELSE google_id END,updated_at=now() WHERE id=$1 RETURNING id,full_name AS "fullName",email,phone,true AS "emailVerified"',[req.customerId,row.new_email,finalPhone,emailChanged,phoneIsValid])).rows[0];
    if(emailChanged){await client.query("DELETE FROM auth_identities WHERE customer_id=$1 AND provider='google'",[req.customerId]);}
    await client.query('UPDATE customer_contact_changes SET applied_at=now() WHERE id=$1',[row.id]);
    await client.query('DELETE FROM customer_password_reset_tokens WHERE customer_id=$1',[req.customerId]);
    await client.query('DELETE FROM customer_email_verification_tokens WHERE customer_id=$1',[req.customerId]);
    await client.query('INSERT INTO account_security(account_key) VALUES($1) ON CONFLICT DO NOTHING',['customer:'+req.customerId]);
    const secRow=(await client.query('UPDATE account_security SET version=version+1,updated_at=now() WHERE account_key=$1 RETURNING version',['customer:'+req.customerId])).rows[0];
    await appendAudit(client,{actor:{username:req.customerId,source:'customer'},action:'customer.contact.confirmed',entityType:'customer',entityId:req.customerId,metadata:{emailChanged:row.old_email!==row.new_email,phoneChanged:row.old_phone!==row.new_phone}});
    return {customer,securityVersion:secRow?.version||1,message:'Đã xác nhận và cập nhật thông tin tài khoản.'};
   });
   if(result.customer){
    const shoppingChatOwner=req.session?.shoppingChatOwner||null;
    const abandonedCartIds=req.session?.abandonedCartIds||null;
    await new Promise((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
    if(shoppingChatOwner)req.session.shoppingChatOwner=shoppingChatOwner;
    if(abandonedCartIds)req.session.abandonedCartIds=abandonedCartIds;
    req.session.customer=result.customer;
    req.session.securityVersion=result.securityVersion;
    req.session.csrfToken=randomBytes(32).toString('hex');
    await new Promise((resolve,reject)=>req.session.save(err=>err?reject(err):resolve()));
    return res.json({customer:result.customer,message:result.message,csrfToken:req.session.csrfToken});
   }
   res.json(result);
  }catch(error){if(error.status)return res.status(error.status).json({error:error.message});if(error.code==='23505')return res.status(409).json({error:'Email không còn khả dụng. Vui lòng tạo yêu cầu thay đổi mới.'});next(error);}
 });
 return router;
}
module.exports={createContactChangeApi};
