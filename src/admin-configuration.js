
const {Router}=require('express');
const {z}=require('zod');
const {rateLimit}=require('express-rate-limit');
const {resolveEncryptionKeys,openWithKeyFallback,sealWithPrimaryKey}=require('./audit-fixes/encryption-key');
const {withTransaction}=require('./db');
const {requireCsrf}=require('./security');
const {appendAudit}=require('./audit');
const {invalidateTags,cacheEvents}=require('./cache');
const {LRUCache}=require('lru-cache');
const configRecordCaches=new WeakMap();
const trackedConfigPools=new Set();
function clearAllConfigRecordCaches(){for(const ref of [...trackedConfigPools]){const p=ref.deref();if(!p)trackedConfigPools.delete(ref);else configRecordCaches.delete(p);}}
try{cacheEvents.on('invalidated',(payload)=>{const tags=payload?.tags;if(!Array.isArray(tags)||tags.length===0||tags.some(t=>t==='*'||t==='settings'||t==='store-config'))clearAllConfigRecordCaches();});}catch(_){}
function isCacheableConfigRead(pool,config,strict){if(strict||!pool||typeof pool!=='object'||'release' in pool)return false;const isTest=((config?.NODE_ENV||process.env.NODE_ENV)==='test')||Boolean(process.env.NODE_TEST_CONTEXT);if(isTest&&config?.ENABLE_L1_CONFIG_CACHE!==true)return false;return true;}
function getPoolRecordCache(pool){let c=configRecordCaches.get(pool);if(!c){c=new LRUCache({max:64,ttl:30000});configRecordCaches.set(pool,c);if(typeof WeakRef==='function')trackedConfigPools.add(new WeakRef(pool));}return c;}
const names=['payment_cod','payment_bank_transfer','payment_momo','misa','shopee','tiktok','lazada','shipping_viettel','shipping_spx','oauth'];
const secretApps=new Set(['misa','shopee','tiktok','lazada','shipping_viettel','shipping_spx']);
const aiProfile=z.object({model:z.string().trim().max(120).regex(/^[a-zA-Z0-9._-]*$/),apiKey:z.string().trim().min(1).max(2000).optional()}).strict();
const shippingSchema=z.object({accountId:z.string().trim().max(160),partnerCode:z.string().trim().max(160),pickupName:z.string().trim().max(160),pickupPhone:z.string().trim().max(30),pickupAddress:z.string().trim().max(500),webhookSecret:z.string().trim().min(32).max(500).optional(),webhookAuthMode:z.enum(['hmac','token']).optional(),secret:z.string().trim().min(1).max(2000).optional()}).strict();
const schemas={shipping_viettel:shippingSchema,shipping_spx:shippingSchema,
 chat_ai:z.object({enabled:z.boolean(),provider:z.enum(['openai','gemini','claude']),profiles:z.object({openai:aiProfile,gemini:aiProfile,claude:aiProfile}).strict()}).strict(),
 operations:z.object({ordersEnabled:z.boolean()}).strict(),
 profile:z.object({fullName:z.string().trim().max(160),company:z.string().trim().max(200),position:z.string().trim().max(100),taxCode:z.string().trim().max(30),address:z.string().trim().max(500)}).strict(),
 security:z.object({idleMinutes:z.number().int().min(5).max(60),absoluteHours:z.number().int().min(1).max(8)}).strict().refine(v=>v.idleMinutes<=v.absoluteHours*60),
 payment_cod:z.object({instructions:z.string().trim().max(500),maxAmountVnd:z.number().int().min(100000).max(2000000000),enabled:z.boolean()}).strict(),
 payment_bank_transfer:z.object({
  bankName:z.string().trim().max(120),
  accountNumber:z.string().trim().transform(v=>v.replace(/[\s.-]/g,'')),
  accountHolder:z.string().trim().max(160),
  branch:z.string().trim().max(160),
  transferSyntax:z.string().trim().min(3).max(160),
  webhookSecret:z.string().trim().max(500).optional().refine(v=>!v||v.length>=24,'Mã bí mật Webhook cần tối thiểu 24 ký tự hoặc để trống nếu chỉ đối soát thủ công.'),
  webhookRequireHmac:z.boolean().optional(),
  enabled:z.boolean()
}).strict().superRefine((data,ctx)=>{
  if(data.enabled){
    if(data.bankName.length<2)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Tên ngân hàng thụ hưởng cần từ 2 ký tự trở lên.'});
    if(!/^[0-9A-Za-z]{6,30}$/.test(data.accountNumber))ctx.addIssue({code:z.ZodIssueCode.custom,message:'Số tài khoản ngân hàng từ 6 đến 30 ký tự số/chữ.'});
    if(data.accountHolder.length<2)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Tên chủ tài khoản thụ hưởng cần từ 2 ký tự trở lên.'});
  }else{
    if(data.accountNumber.length>0&&!/^[0-9A-Za-z]{6,30}$/.test(data.accountNumber)){
      ctx.addIssue({code:z.ZodIssueCode.custom,message:'Số tài khoản ngân hàng từ 6 đến 30 ký tự số/chữ.'});
    }
  }
}),
 payment_momo:z.object({partnerCode:z.string().trim().min(2).max(50).regex(/^[A-Za-z0-9_-]+$/),accessKey:z.string().trim().min(2).max(160).regex(/^[A-Za-z0-9_-]+$/),secretKey:z.string().min(8).max(500).optional(),environment:z.enum(['sandbox','production']),requestType:z.enum(['captureWallet','payWithMethod']).optional(),enabled:z.boolean()}).strict(),
 misa:z.object({
  appId:z.string().trim().min(1).max(160),
  storeId:z.string().trim().max(160),
  secret:z.string().min(1).max(2000).optional(),
  taxCode:z.string().trim().max(30).default(''),
  templateCode:z.string().trim().max(50).default(''),
  series:z.string().trim().max(50).default(''),
  environment:z.enum(['sandbox','production']).default('sandbox'),
  autoIssue:z.boolean().default(false),
  enabled:z.boolean().default(false)
 }).strict(),
 shopee:z.object({partnerId:z.string().trim().regex(/^\d{1,30}$/),shopId:z.string().trim().regex(/^\d{1,30}$/),secret:z.string().min(1).max(2000).optional(),accessToken:z.string().trim().min(1).max(4000).optional(),refreshToken:z.string().trim().min(1).max(4000).optional(),tokenExpiresAt:z.string().datetime({offset:true}).nullable().optional()}).strict(),
 tiktok:z.object({appKey:z.string().trim().min(1).max(160),shopId:z.string().trim().max(160),secret:z.string().min(1).max(2000).optional(),accessToken:z.string().trim().min(1).max(4000).optional(),refreshToken:z.string().trim().min(1).max(4000).optional(),tokenExpiresAt:z.string().datetime({offset:true}).nullable().optional(),shopCipher:z.string().trim().max(500).optional()}).strict(),
 lazada:z.object({appKey:z.string().trim().min(1).max(160),sellerId:z.string().trim().max(160),secret:z.string().min(1).max(2000).optional(),accessToken:z.string().trim().min(1).max(4000).optional(),refreshToken:z.string().trim().min(1).max(4000).optional(),tokenExpiresAt:z.string().datetime({offset:true}).nullable().optional()}).strict(),
 oauth:z.object({googleClientId:z.string().trim().max(300).default(''),enabled:z.boolean().default(true)}).strict()
};
function fail(message,status=400){return Object.assign(Error(message),{status});}
function resolveConfigKeys(config){return resolveEncryptionKeys(config);}
async function readRecord(pool,config,id,{strict=false}={}){const canCache=isCacheableConfigRead(pool,config,strict);if(canCache){const cached=getPoolRecordCache(pool).get(id);if(cached)return structuredClone(cached);}const row=(await pool.query('SELECT setting_value FROM store_settings WHERE setting_key=$1',['private_admin:'+id])).rows[0];if(!row){const empty={version:0,data:{}};if(canCache)getPoolRecordCache(pool).set(id,empty);return structuredClone(empty);}const record=row.setting_value;try{const parsed={version:record.version,data:JSON.parse(openWithKeyFallback(record.cipher,resolveConfigKeys(config)))};if(canCache)getPoolRecordCache(pool).set(id,parsed);return structuredClone(parsed);}catch(err){if(strict)throw err;throw fail('Không thể giải mã cấu hình đã lưu. Kiểm tra khóa mã hóa.',503);}}
async function writeRecord(client,config,id,data,version,actor){const keys=resolveConfigKeys(config);await client.query("INSERT INTO store_settings(setting_key,setting_value) VALUES($1,$2) ON CONFLICT DO NOTHING",['private_admin:'+id,JSON.stringify({version:0,cipher:sealWithPrimaryKey('{}',keys)})]);const current=(await client.query('SELECT setting_value FROM store_settings WHERE setting_key=$1 FOR UPDATE',['private_admin:'+id])).rows[0].setting_value;if(current.version!==version)throw fail('Dữ liệu đã thay đổi. Tải lại trước khi lưu.',409);await client.query('UPDATE store_settings SET setting_value=$2,updated_at=now() WHERE setting_key=$1',['private_admin:'+id,JSON.stringify({version:version+1,cipher:sealWithPrimaryKey(JSON.stringify(data),keys)})]);await appendAudit(client,{actor,action:'settings.private.update',entityType:'configuration',entityId:id,metadata:{fields:Object.keys(data),version:version+1}});clearAllConfigRecordCaches();return {version:version+1,data};}
function publicRecord(id,record){const data={...record.data};if(id==='chat_ai'){data.profiles=Object.fromEntries(['openai','gemini','claude'].map(provider=>{const profile=data.profiles?.[provider]||{};return [provider,{model:profile.model||'',secretConfigured:Boolean(profile.apiKey)}];}));}else if(id==='vnpay'){data.secretConfigured=Boolean(data.hashSecret);delete data.hashSecret;}else if(id==='payment_momo'){data.secretConfigured=Boolean(data.secretKey);delete data.secretKey;data.requestType=data.requestType==='payWithMethod'?'payWithMethod':'captureWallet';}else if(id==='payment_zalopay'){data.secretConfigured=Boolean(data.key1&&data.key2);delete data.key1;delete data.key2;}else if(id==='payment_cod'&&!record.version){Object.assign(data,{enabled:true,maxAmountVnd:50000000,instructions:'Thanh toán tiền mặt trực tiếp cho bưu tá khi nhận hàng.'});}else if(id==='payment_bank_transfer'){data.secretConfigured=Boolean(data.webhookSecret);delete data.webhookSecret;if(!record.version){Object.assign(data,{bankName:'',accountNumber:'',accountHolder:'',branch:'',transferSyntax:'GAERU {MA_DON}',webhookSecret:'',enabled:false});}}else if(id==='misa'&&!record.version){Object.assign(data,{taxCode:'',templateCode:'1/001',series:'C26TGA',environment:'sandbox',autoIssue:true,enabled:false});}else if(id==='oauth'&&!record.version){Object.assign(data,{googleClientId:process.env.GOOGLE_CLIENT_ID||'',enabled:true});}else if(secretApps.has(id)){data.secretConfigured=Boolean(data.secret);delete data.secret;if(id.startsWith('shipping_')){data.webhookSecretConfigured=Boolean(data.webhookSecret);delete data.webhookSecret;}if(['shopee','tiktok','lazada'].includes(id)){data.tokenConfigured=Boolean(data.accessToken);data.refreshTokenConfigured=Boolean(data.refreshToken);delete data.accessToken;delete data.refreshToken;delete data.verificationFingerprint;}}return {version:record.version,data};}
async function getVnpay(pool,config,{forCallback=false}={}){const record=await readRecord(pool,config,'vnpay');if(!record.version)return config.vnpay||null;const v=record.data;if(!v.enabled&&!forCallback)return null;if(!config.PUBLIC_BASE_URL||!v.hashSecret)return null;return {tmnCode:v.tmnCode,hashSecret:v.hashSecret,paymentUrl:v.environment==='sandbox'?'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html':'https://pay.vnpay.vn/vpcpay.html',returnUrl:new URL('/api/payments/vnpay/return',config.PUBLIC_BASE_URL).toString()};}
async function getOrdersEnabled(pool,config){const record=await readRecord(pool,config,'operations');return record.version?record.data.ordersEnabled===true:Boolean(config.STORE_ORDERS_ENABLED);}
async function readRecordsBatch(pool,config,ids){const keys=ids.map(id=>'private_admin:'+id);const rows=(await pool.query('SELECT setting_key,setting_value FROM store_settings WHERE setting_key = ANY($1::text[])',[keys])).rows||[];const byKey=new Map(rows.map(r=>[r.setting_key,r.setting_value]));const encKeys=resolveConfigKeys(config);const out={};for(const id of ids){const record=byKey.get('private_admin:'+id);if(!record){out[id]={version:0,data:{}};continue;}try{out[id]={version:record.version,data:JSON.parse(openWithKeyFallback(record.cipher,encKeys))};}catch{throw fail('Không thể giải mã cấu hình đã lưu. Kiểm tra khóa mã hóa.',503);}}return out;}
function createAdminConfiguration(pool,config){const router=Router();router.use('/owner/configuration',(req,res,next)=>req.admin?.role==='owner'&&req.admin?.source==='bootstrap'?next():res.status(403).json({error:'Chỉ chủ doanh nghiệp được quản lý cấu hình hệ thống.'}));
router.get('/owner/configuration',async(req,res,next)=>{try{const allIds=['profile','security','operations','chat_ai',...names];const rawRecords=await readRecordsBatch(pool,config,allIds);const records={};for(const id of allIds)records[id]=publicRecord(id,rawRecords[id]);const ordersEnabled=rawRecords.operations?.version?rawRecords.operations.data.ordersEnabled===true:Boolean(config.STORE_ORDERS_ENABLED);if(!records.chat_ai.version)records.chat_ai.data={enabled:Boolean(config.OPENAI_API_KEY),provider:'openai',profiles:{openai:{model:config.OPENAI_CHAT_MODEL||'gpt-4.1-mini',secretConfigured:Boolean(config.OPENAI_API_KEY)},gemini:{model:'',secretConfigured:false},claude:{model:'',secretConfigured:false}}};if(!records.operations.version)records.operations.data.ordersEnabled=Boolean(config.STORE_ORDERS_ENABLED);res.json({records,services:{mediaAudit:require('./media-storage-audit').auditStatus(),mediaStorage:require('./lib/filesystem-media').status(),bankTransferConfigured:Boolean(records.payment_bank_transfer?.version&&records.payment_bank_transfer?.data?.enabled),momoConfigured:Boolean(records.payment_momo?.version&&records.payment_momo?.data?.enabled&&records.payment_momo?.data?.secretConfigured),misaConfigured:Boolean(records.misa?.version&&records.misa?.data?.enabled&&records.misa?.data?.secretConfigured),turnstileConfigured:Boolean(config.TURNSTILE_SITE_KEY&&config.TURNSTILE_SECRET_KEY),smtpConfigured:Boolean(config.smtp),googleConfigured:Boolean(records.oauth?.data?.googleClientId||config.GOOGLE_CLIENT_ID||process.env.GOOGLE_CLIENT_ID),openaiConfigured:Boolean(config.OPENAI_API_KEY),ordersEnabled},callbacks:{momoReturn:config.PUBLIC_BASE_URL?new URL('/api/payments/momo/return',config.PUBLIC_BASE_URL).toString():'',momoIpn:config.PUBLIC_BASE_URL?new URL('/api/payments/momo/ipn',config.PUBLIC_BASE_URL).toString():'',bankTransferWebhook:config.PUBLIC_BASE_URL?new URL('/api/payments/bank_transfer/webhook',config.PUBLIC_BASE_URL).toString():''}});}catch(e){next(e);}});
router.post('/owner/configuration/chat_ai/test',requireCsrf,rateLimit({...require('./security-hardening').sharedStore(pool,config,'owner-cfg-chat'),windowMs:900000,limit:8,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Đã kiểm tra nhiều lần. Vui lòng chờ trước khi thử lại.'}}),async(req,res,next)=>{
 let stage='owner_verification',tested;try{
  const settings=await config.accountSecurity.authorize(req,async(_a,client)=>{
   stage='configuration';const record=await readRecord(client,config,'chat_ai');
   if(record.version!==req.body.version)throw fail('Cấu hình vừa thay đổi. Tải lại trước khi kiểm tra.',409);
   const provider=record.data.provider,profile=record.data.profiles?.[provider];
   if((req.body.expectedProvider!==undefined&&req.body.expectedProvider!==provider)||(req.body.expectedModel!==undefined&&req.body.expectedModel!==profile?.model))throw fail('Nhà cung cấp hoặc model đang chọn chưa được lưu. Lưu cấu hình trước khi kiểm tra.',409);
   if(!profile?.apiKey||!profile.model)throw fail('Lưu model và khóa API trước khi kiểm tra.');
   return {provider,...profile,enabled:true};
  });
  tested={provider:settings.provider,model:settings.model};stage='provider';const result=await require('./chat-ai-provider').generate({settings,product:{name:'Kiểm tra kết nối GAERU',description:'Đây là yêu cầu thử kết nối, không có dữ liệu khách hàng.'},question:'Chào GAERU',decision:true,bypassCache:true});
  res.json({compatible:true,provider:settings.provider,model:settings.model,checkedAt:new Date().toISOString(),message:'Kết nối thành công. Model trả lời được định dạng chat AI của GAERU.'});
 }catch(e){if(stage==='provider'){const failure=e.aiDiagnostic?e:require('./ai-diagnostics').aiError(tested,'UNKNOWN');return res.status(503).json({error:failure.message,diagnostic:failure.aiDiagnostic,stage});}if(stage==='owner_verification'&&[400,403].includes(e.status))return res.status(e.status).json({error:'Xác thực chưa hợp lệ. Nhập mật khẩu hiện tại và mã xác thực mới, chưa sử dụng.',stage});if(stage==='configuration'&&[400,409].includes(e.status))return res.status(e.status).json({error:e.message,stage});next(e);}
});
router.post('/owner/configuration/misa/test',requireCsrf,rateLimit({...require('./security-hardening').sharedStore(pool,config,'owner-cfg-misa'),windowMs:900000,limit:10,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Đã kiểm tra nhiều lần. Vui lòng chờ trước khi thử lại.'}}),async(req,res,next)=>{
 let stage='owner_verification';try{
  const settings=await config.accountSecurity.authorize(req,async(_a,client)=>{
   stage='configuration';const record=await readRecord(client,config,'misa');
   if(record.version!==req.body.version)throw fail('Cấu hình vừa thay đổi. Tải lại trước khi kiểm tra.',409);
   if(!record.data?.secret||!record.data?.appId||!record.data?.storeId)throw fail('Lưu App ID, Store ID và khóa bí mật MISA eShop trước khi kiểm tra.');
   return record.data;
  });
  stage='provider';const {probeConnection}=require('./misa-einvoice');const result=await probeConnection(settings,{fetcher:config.misaFetcher||fetch});
  res.json({compatible:true,environment:settings.environment||'sandbox',storeId:settings.storeId,checkedAt:new Date().toISOString(),message:result.message});
 }catch(e){if(stage==='provider'){return res.status(e.status===501?501:503).json({compatible:false,error:e.message||'Không thể kết nối đến máy chủ MISA eShop. Kiểm tra thông tin kết nối và thử lại.',stage});}if(stage==='owner_verification'&&[400,403].includes(e.status))return res.status(e.status).json({error:'Xác thực chưa hợp lệ. Nhập mật khẩu hiện tại và mã xác thực mới, chưa sử dụng.',stage});if(stage==='configuration'&&[400,409].includes(e.status))return res.status(e.status).json({error:e.message,stage});next(e);}
});
router.put('/owner/configuration/:id',requireCsrf,rateLimit({...require('./security-hardening').sharedStore(pool,config,'owner-cfg-save'),windowMs:900000,limit:30,standardHeaders:'draft-8',legacyHeaders:false}),async(req,res,next)=>{try{const id=req.params.id;if(!Object.hasOwn(schemas,id))throw fail('Không tìm thấy cấu hình.',404);const version=z.number().int().min(0).parse(req.body.version);const parsed=schemas[id].parse(req.body.data);const save=async(_a,client)=>{const previous=await readRecord(client,config,id);const data={...previous.data,...parsed};if(['vnpay','payment_momo','payment_zalopay'].includes(id)){const provider=id==='vnpay'?'vnpay':id.slice(8);await require('./payment-channels').assertPaymentConfigurationChange(client,provider,previous.data,data);if(config.NODE_ENV==='production'&&data.enabled&&data.environment==='sandbox')throw fail('Chỉ bật cổng thanh toán chính thức trên website đang hoạt động.',400);}if(id==='chat_ai'){data.profiles=Object.fromEntries(['openai','gemini','claude'].map(provider=>[provider,{...(!previous.version&&provider==='openai'&&config.OPENAI_API_KEY?{apiKey:config.OPENAI_API_KEY}:{}),...previous.data.profiles?.[provider],...parsed.profiles[provider]}]));if(data.enabled&&(!data.profiles[data.provider].apiKey||!data.profiles[data.provider].model))throw fail('Nhập model và API key cho AI đang chọn.');}if(id==='payment_bank_transfer'&&!data.webhookSecret&&previous.data?.webhookSecret)data.webhookSecret=previous.data.webhookSecret;
if(id==='vnpay'&&!data.hashSecret)throw fail('Nhập khóa bí mật cho lần cấu hình đầu tiên.');if(id==='payment_momo'&&!data.secretKey)throw fail('Nhập Secret Key MoMo cho lần cấu hình đầu tiên.');if(id==='payment_zalopay'&&(!data.key1||!data.key2))throw fail('Nhập Key 1 và Key 2 ZaloPay cho lần cấu hình đầu tiên.');if(secretApps.has(id)&&!data.secret)throw fail('Nhập khóa bí mật cho lần cấu hình đầu tiên.');if(id==='operations'&&data.ordersEnabled){const rates=(await client.query("SELECT setting_value FROM store_settings WHERE setting_key='shipping_rates'")).rows[0]?.setting_value;if(!rates||typeof rates!=='object'||!Object.keys(rates).length)throw fail('Thiết lập ít nhất một tỉnh/thành và phí giao hàng trước khi bật nhận đơn.');}if(id==='vnpay'){await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:vnpay-config'))");if(config.NODE_ENV==='production'&&data.enabled&&data.environment==='sandbox')throw fail('Chỉ bật VNPAY chính thức trên website đang hoạt động. Dùng môi trường riêng để thử sandbox.');if(!config.PUBLIC_BASE_URL)throw fail('Cần cấu hình PUBLIC_BASE_URL trên máy chủ trước.');}const saved=await writeRecord(client,config,id,data,version,req.admin);if(['vnpay','payment_cod','payment_bank_transfer','payment_momo','payment_zalopay'].includes(id)){const chId=id==='vnpay'?'vnpay':id.slice(8);await client.query('INSERT INTO payment_channel_connections(channel_id,config_version,enabled,verified_at,updated_at) VALUES($1,$2,$3,NULL,now()) ON CONFLICT(channel_id) DO UPDATE SET config_version=$2,enabled=$3,verified_at=NULL,updated_at=now()',[chId,saved.version,Boolean(data.enabled)]);}return saved;};let result;if(id==='profile')result=await withTransaction(pool,c=>save(null,c));else result=await config.accountSecurity.authorize(req,save);invalidateTags(['store-config','settings',...(id==='operations'||id==='vnpay'||id.startsWith('payment_')?['catalog','payment-channels']:[])],{immediate:true});if(id.startsWith('shipping_')){try{require('./shipping-management').invalidateShippingQuoteCache();}catch(_){}let verification;try{verification=await require('./shipping-choice').verifyAndRecord(pool,config,id.slice(9),result.version,{fetcher:config.shippingFetcher,actor:req.admin});}catch(error){verification={verified:false,message:error.status&&error.status<600?error.message:'Chưa xác minh được kết nối. Thử lại sau.'};}return res.json({...publicRecord(id,result),verification,message:'Đã lưu cấu hình. '+verification.message});}res.json({...publicRecord(id,result),message:id==='chat_ai'?'Đã lưu Chat AI. Dùng Kiểm tra chat AI để xác minh model và khóa kết nối.':id==='operations'?'Đã lưu trạng thái tiếp nhận đơn trực tuyến.':id==='profile'?'Đã lưu hồ sơ chủ doanh nghiệp.':id==='security'?'Đã lưu chính sách phiên; áp dụng từ yêu cầu tiếp theo.':id==='vnpay'?'Đã lưu cấu hình VNPAY. Dùng Kiểm tra kết nối để xác minh với nhà cung cấp.':id==='payment_cod'?'Đã lưu cấu hình thanh toán COD.':id==='payment_bank_transfer'?'Đã lưu thông tin chuyển khoản ngân hàng.':id==='payment_momo'?'Đã lưu cấu hình MoMo. Dùng Kiểm tra kết nối để xác minh với nhà cung cấp.':id==='payment_zalopay'?'Đã lưu cấu hình ZaloPay. Dùng Kiểm tra kết nối để xác minh với nhà cung cấp.':id==='misa'?'Đã lưu cấu hình MISA. Phát hành đang khóa cho đến khi giao thức và quyền API được nghiệm thu.':'Đã lưu thông tin ứng dụng. Chưa cấp quyền cửa hàng và chưa đồng bộ dữ liệu.'});}catch(e){
  if(e instanceof z.ZodError){
    const issue=e.issues?.[0];
    const field=issue?.path?.[0]||issue?.path?.[1];
    let msg=issue?.message;
    if(!msg||msg.startsWith('String must')||msg.startsWith('Expected')||msg.startsWith('Invalid')||msg==='Required'){
      if(field==='tmnCode')msg='Mã website VNPAY (TmnCode) cần đúng 8 ký tự chữ hoặc số.';
      
      else if(field==='partnerCode')msg='Partner Code của MoMo cần từ 2 đến 50 ký tự chữ, số, gạch ngang (-) hoặc gạch dưới (_).';
      else if(field==='accessKey')msg='Access Key của MoMo cần từ 2 đến 160 ký tự chữ, số, gạch ngang (-) hoặc gạch dưới (_).';
      else if(field==='appId')msg='App ID của ZaloPay cần là dãy số do ZaloPay cấp (VD: 2554).';
      else if(field==='maxAmountVnd')msg='Hạn mức COD cần từ 100.000₫ đến 2.000.000.000₫.';
      else if(field==='accountNumber')msg='Số tài khoản ngân hàng từ 6 đến 30 ký tự số/chữ.';
      else if(field==='bankName')msg='Tên ngân hàng thụ hưởng cần từ 2 ký tự trở lên.';
      else if(field==='transferSyntax')msg='Cú pháp chuyển khoản cần từ 3 ký tự trở lên.';
      else msg='Kiểm tra lại định dạng và độ dài các trường cấu hình.';
    }
    return res.status(400).json({error:msg,field,issues:e.issues});
  }
  if(e.status&&e.status>=400&&e.status<500){
    return res.status(e.status).json({error:e.message||'Yêu cầu không hợp lệ.',code:e.code,status:e.status});
  }
  next(e);
}});return router;}
module.exports={createAdminConfiguration,readRecord,writeRecord,getVnpay,getOrdersEnabled,schemas,publicRecord};
