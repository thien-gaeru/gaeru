const { rateLimit } = require('express-rate-limit');
const { sendPublicImage, getCachedImageRow } = require('./lib/image-renditions');
const {Router}=require('express'),{z}=require('zod'),multer=require('multer');
const {requireCsrf}=require('./security'),{requirePermission}=require('./staff-access'),{withTransaction}=require('./db'),{appendAudit}=require('./audit');
const inventory=require('./inventory');
const { readStoredImage } = require('./lib/stored-images');
const MAX_BATCH_UPLOAD_FILES = 10;
const MAX_BATCH_UPLOAD_BYTES = 32 * 1024 * 1024;
const BATCH_UPLOAD_LIMIT_MESSAGE = `Tối đa ${MAX_BATCH_UPLOAD_FILES} file ảnh mỗi lần tải lên.`;
const batchBytes = Symbol('catalog batch bytes');
const batchStorage = {
  _handleFile(req, file, done) {
    let size = 0;
    let oversized = false;
    const chunks = [];
    file.stream.on('data', chunk => {
      req[batchBytes] = (req[batchBytes] || 0) + chunk.length;
      if (req[batchBytes] > MAX_BATCH_UPLOAD_BYTES) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    });
    file.stream.once('end', () => {
      if (oversized) {
        return done(Object.assign(new Error('Tổng kích thước ảnh mỗi lượt tối đa 32 MiB.'), { code: 'CATALOG_BATCH_BYTES' }));
      }
      done(null, { buffer: Buffer.concat(chunks, size), size });
    });
  },
  _removeFile(_req, file, done) {
    delete file.buffer;
    done(null);
  }
};
// Only images attached to published products reach this function.
// Storage objects use immutable keys; a format migration changes the pointer and MIME.
async function sendPublicCatalogImage(req, res, row) {
  return sendPublicImage(req, res, row, 'catalog-image');
}

function isValidMarketplaceUrl(val, provider) {
  if (!val || typeof val !== 'string') return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  let parsed;
  try {
    parsed = new URL(trimmed.startsWith('http://') || trimmed.startsWith('https://') ? trimmed : 'https://' + trimmed);
  } catch (_) {
    return false;
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (provider === 'shopee') {
    return (
      host === 'shopee.vn' || host.endsWith('.shopee.vn') ||
      host === 'shopee.com' || host.endsWith('.shopee.com') ||
      host === 'shp.ee' || host.endsWith('.shp.ee') ||
      host === 'shope.ee' || host.endsWith('.shope.ee')
    );
  }
  if (provider === 'tiktok') {
    return (
      host === 'tiktok.com' || host.endsWith('.tiktok.com') ||
      host === 'tiktokshop.com' || host.endsWith('.tiktokshop.com')
    );
  }
  return false;
}

function parseSquareFlag(v) { return v === true || v === 'true' || v === '1'; }
function boundedBackgroundOptions(src = {}) {
  const rawCanvas = Number(src.canvasSize);
  const canvasSize = Number.isFinite(rawCanvas) && rawCanvas > 0 ? Math.min(4096, Math.max(128, Math.round(rawCanvas))) : 1000;
  const rawPadding = Number(src.paddingRatio);
  const paddingRatio = Number.isFinite(rawPadding) ? Math.min(0.4, Math.max(0, rawPadding)) : 0.08;
  return {
    whiteThreshold: src.threshold || src.whiteThreshold,
    tolerance: src.tolerance,
    minHoleArea: src.minHoleArea,
    canvasSize,
    paddingRatio
  };
}
function normalizeMarketplaceUrl(val) {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('http://')) return 'https://' + trimmed.slice(7);
  return trimmed.startsWith('https://') ? trimmed : 'https://' + trimmed;
}

function marketplaceUrlField(provider, message) {
  return z.string().trim().max(1000).nullish()
    .transform(v => normalizeMarketplaceUrl(v))
    .refine(v => isValidMarketplaceUrl(v, provider), { message })
    .default('');
}

const uuid=z.string().uuid(),image=z.string().regex(/^(?:\/assets\/products\/(?:[a-zA-Z0-9._-]+|(?:m3-description\/(?:1|2|3|4|6|7|8|9|10|11|12)|k9-description\/[1-8])\.(?:png|webp))|\/api\/catalog-images\/[0-9a-f-]{36})$/).refine(v=>v.startsWith('/assets/')||uuid.safeParse(v.split('/').at(-1)).success);
const group=z.object({name:z.string().trim().min(1).max(50),values:z.array(z.string().trim().min(1).max(80)).min(1).max(20),images:z.record(z.string().min(1).max(80),image).optional()}).strict().superRefine((g,ctx)=>{
 for(const value of Object.keys(g.images||{}))if(!g.values.includes(value))ctx.addIssue({code:z.ZodIssueCode.custom,path:['images',value],message:'Ảnh lựa chọn phải thuộc một giá trị trong nhóm phân loại.'});
});
function mergeGroupImages(previous,incoming){
 return incoming.map(g=>{
  const saved=(Array.isArray(previous)?previous:[]).find(old=>old.name===g.name);
  const images=Object.hasOwn(g,'images')?g.images:saved?.images;
  if(!images||typeof images!=='object'||Array.isArray(images))return g;
  return {...g,images:Object.fromEntries(Object.entries(images).filter(([value,url])=>g.values.includes(value)&&image.safeParse(url).success))};
 });
}
const media=z.object({type:z.enum(["image","video"]),url:z.string(),alt:z.string().trim().min(3).max(250),caption:z.string().max(300).default(""),afterParagraph:z.number().int().nonnegative().safe().nullable().default(null)}).strict().refine(m=>m.type==="image"?image.safeParse(m.url).success:/^\/api\/catalog-videos\/[0-9a-f-]{36}$/.test(m.url)&&uuid.safeParse(m.url.split("/").at(-1)).success);
const schema=z.object({inTrash:z.literal(true).optional(),descriptionMedia:z.array(media).max(12).default([]),id:uuid.optional(),updatedAt:z.string().optional(),version:z.number().int().positive().optional(),product:z.object({name:z.string().trim().min(2).max(160),slug:z.string().min(2).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),category:z.enum(['audio','video','accessory']),descriptor:z.string().trim().max(160),cardTitle:z.string().trim().max(100).default(''),cardSummary:z.string().trim().max(240).default(''),description:z.string().trim(),imageUrl:image,imageAlt:z.string().max(250),active:z.boolean(),sortOrder:z.number().int().min(-1000).max(10000),shopeeUrl:marketplaceUrlField('shopee','Đường dẫn Shopee không hợp lệ.'),tiktokShopUrl:marketplaceUrlField('tiktok','Đường dẫn TikTok Shop không hợp lệ.')}).strict(),gallery:z.array(image).min(1).max(9),groups:z.array(group).max(3),variants:z.array(z.object({id:uuid.optional(),updatedAt:z.string().optional(),version:z.number().int().positive().optional(),sku:z.string().min(1).max(80).regex(/^[a-zA-Z0-9._-]+$/),name:z.string().min(1).max(160),options:z.record(z.string().min(1).max(50),z.string().min(1).max(80)),priceVnd:z.number().int().min(0).max(20000000),stockQuantity:z.number().int().min(0).max(1000000),active:z.boolean(),imageUrl:z.union([image,z.literal('')])}).strict()).max(100)}).strict();
const fail=(message,status=409)=>Object.assign(Error(message),{status});
const signature=o=>JSON.stringify(Object.entries(o).sort(([a],[b])=>a.localeCompare(b)));
async function read(client,id,inTrash=false){const product=(await client.query('SELECT deleted_at,deleted_variant_state,id,name,slug,category,descriptor,description,card_title AS "cardTitle",card_summary AS "cardSummary",image_url AS "imageUrl",image_alt AS "imageAlt",active,sort_order AS "sortOrder",COALESCE(shopee_url,\'\') AS "shopeeUrl",COALESCE(tiktok_shop_url,\'\') AS "tiktokShopUrl",updated_at AS "updatedAt",edit_version AS version FROM products WHERE id=$1 AND (deleted_at IS NOT NULL)=$2',[id,inTrash])).rows[0];if(!product)return null;product.updatedAt=new Date(product.updatedAt).toISOString();const variants=(await client.query('SELECT id,sku,name,options,price_vnd AS "priceVnd",stock_quantity AS "stockQuantity",active,image_url AS "imageUrl",updated_at AS "updatedAt",edit_version AS version FROM product_variants WHERE product_id=$1 ORDER BY name,id',[id])).rows.map(v=>({...v,updatedAt:new Date(v.updatedAt).toISOString()}));if(inTrash){const states=new Map(product.deleted_variant_state.map(v=>[v.id,v.active]));for(const v of variants)if(states.has(v.id))v.active=states.get(v.id)===true;}const meta=(await client.query('SELECT gallery,option_groups AS groups,description_media AS "descriptionMedia" FROM product_presentations WHERE product_id=$1',[id])).rows[0];const {deleted_at,deleted_variant_state,id:productId,updatedAt:productDate,version,...fields}=product;return {...(inTrash?{inTrash:true}:{}),id,updatedAt:product.updatedAt,version,product:fields,variants,gallery:meta?.gallery?.length?meta.gallery:[product.imageUrl],groups:meta?.groups||[],descriptionMedia:meta?.descriptionMedia||[]};}
const catalogImagePublicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 1800,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const catalogImageAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

const catalogImageUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

function createProductWorkspace(pool, config = {}){const admin=Router(),publicApi=Router(),publicMedia=Router();
 const sharedUploadLimiter = rateLimit({ ...require('./security-hardening').sharedStore(pool, config, 'catalog-image-upload'), windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: "draft-7", legacyHeaders: false });
 // Explicitly approved homepage artwork; other unreferenced catalog objects stay private.
 publicApi.get('/site-media/g1-home',(_req,res)=>res.redirect(301,'/assets/products/g1-ultra-874bf1d3db77.webp'));

async function serveCatalogImage(req,res,next){if(!uuid.safeParse(req.params.id).success)return res.sendStatus(404);try{const url='/api/catalog-images/'+req.params.id;const row=await getCachedImageRow(pool,'catalog:'+req.params.id,async()=>(await pool.query(`SELECT content,mime_type FROM catalog_images WHERE id=$1 AND EXISTS(SELECT 1 FROM products p LEFT JOIN product_presentations m ON m.product_id=p.id WHERE p.active=true AND p.deleted_at IS NULL AND (p.image_url=$2 OR m.gallery @> $3::jsonb OR m.description_media @> $4::jsonb OR EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.active=true AND v.image_url=$2) OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.option_groups)='array' THEN m.option_groups ELSE '[]'::jsonb END) AS g(value) CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(g.value->'images')='object' THEN g.value->'images' ELSE '{}'::jsonb END) AS choice(value_name,image_url) WHERE choice.image_url=$2 AND jsonb_typeof(g.value->'values')='array' AND g.value->'values' ? choice.value_name AND EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND v.active=true AND v.options->>(g.value->>'name')=choice.value_name))))`,[req.params.id,url,JSON.stringify([url]),JSON.stringify([{type:"image",url}])])).rows[0]);if(!row)return res.sendStatus(404);await sendPublicCatalogImage(req,res,row);}catch(e){next(e);}}
 publicApi.get('/catalog-images/:id',catalogImagePublicLimiter,serveCatalogImage);
 publicMedia.get('/products/:filename',catalogImagePublicLimiter,async(req,res,next)=>{if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:webp|png|jpg)$/.test(req.params.filename))return res.sendStatus(404);try{const key='products/'+req.params.filename;const row=await getCachedImageRow(pool,'media-alias:'+key,async()=>(await pool.query("SELECT id FROM catalog_images WHERE CASE WHEN substring(content from 1 for 12)=convert_to('GAERU_FS_V1:','UTF8') THEN convert_from(substring(content from 13),'UTF8')::jsonb->>'key' ELSE NULL END=$1 LIMIT 1",[key])).rows[0]);if(!row)return res.sendStatus(404);req.params.id=row.id;return serveCatalogImage(req,res,next);}catch(e){next(e);}});
 admin.use('/product-workspace',requirePermission('catalog.read'));
 admin.get('/product-workspace/:id',async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return res.sendStatus(404);try{const data=await read(pool,req.params.id,req.query.trash==='1');if(!data)return res.status(404).json({error:'Không tìm thấy sản phẩm.'});res.set('Cache-Control','no-store').json(data);}catch(e){next(e);}});
 admin.get('/catalog-images/:id',catalogImageAdminLimiter,requirePermission('catalog.read'),async(req,res,next)=>{if(!uuid.safeParse(req.params.id).success)return res.sendStatus(404);try{const row=(await pool.query('SELECT content,mime_type FROM catalog_images WHERE id=$1',[req.params.id])).rows[0];if(!row)return res.sendStatus(404);res.type(row.mime_type).set('Cache-Control','no-store').send(await readStoredImage(row.content));}catch(e){next(e);}});
 admin.post('/catalog-images/:id/remove-background',sharedUploadLimiter,requirePermission('catalog.write'),requireCsrf,async(req,res,next)=>{
  try{
   const id=uuid.parse(req.params.id),source=(await pool.query('SELECT content,mime_type FROM catalog_images WHERE id=$1',[id])).rows[0];if(!source)return res.sendStatus(404);
   const parseSquare=v=>v===true||v==='true'||v==='1';
   const autoCenterSquare=req.body?.autoCenterSquare!==undefined?parseSquare(req.body.autoCenterSquare):(req.query?.autoCenterSquare!==undefined?parseSquare(req.query.autoCenterSquare):false);
   const canvasSize = boundedBackgroundOptions({ canvasSize: req.body?.canvasSize ?? req.query?.canvasSize }).canvasSize;
   const paddingRatio = boundedBackgroundOptions({ paddingRatio: req.body?.paddingRatio ?? req.query?.paddingRatio }).paddingRatio;
   const enableShadow=req.body?.enableShadow!==undefined?parseSquare(req.body.enableShadow):(req.query?.enableShadow!==undefined?parseSquare(req.query.enableShadow):true);
   const bgOpts={whiteThreshold:req.body?.threshold||req.body?.whiteThreshold||req.query?.threshold||req.query?.whiteThreshold,tolerance:req.body?.tolerance||req.query?.tolerance,minHoleArea:req.body?.minHoleArea||req.query?.minHoleArea,autoCenterSquare,canvasSize,paddingRatio,enableShadow};
   const buffer=await readStoredImage(source.content),cutout=await require('./lib/image-optimizer').optimizeImage(buffer,source.mime_type,{removeBackground:true,...bgOpts});
   if(!cutout.backgroundRemoved)return res.status(409).json({error:'Chưa nhận diện được nền trắng hoặc chủ thể đủ tách biệt để tách nền tự động. Ảnh được giữ nguyên; vui lòng thử ảnh rõ nét hơn hoặc giữ nền gốc.'});
   const saved=await require('./lib/stored-media').storeUpload('products',buffer,source.mime_type,pool,{optimizedResult:cutout});
   const image=(await pool.query('INSERT INTO catalog_images(content,mime_type) VALUES($1,$2) RETURNING id',[saved.content,saved.mimeType])).rows[0];
   let thumbUrl=null;
   if(saved.thumbBuffer){
     const thumbSaved=await require('./lib/stored-media').storeUpload('products',saved.thumbBuffer,'image/webp',pool,{removeBackground:false});
     const thumbRow=(await pool.query('INSERT INTO catalog_images(content,mime_type) VALUES($1,$2) RETURNING id',[thumbSaved.content,thumbSaved.mimeType])).rows[0];
     thumbUrl='/api/catalog-images/'+thumbRow.id;
   }
   await appendAudit(pool,{actor:req.admin,action:'catalog.image.remove_background',entityType:'catalog_image',entityId:image.id,metadata:{sourceId:id,thumbUrl}});
   res.status(201).json({imageUrl:'/api/catalog-images/'+image.id,thumbUrl,backgroundRemoved:true});
  }catch(error){next(error);}
 });
 const uploadBatch = multer({
   storage: batchStorage,
   limits: { fileSize: 10 * 1024 * 1024, files: MAX_BATCH_UPLOAD_FILES, fields: 20 },
   fileFilter: (_req, file, cb) => {
     if (/image\/(jpeg|png|webp)/.test(file.mimetype) || /\.(png|jpe?g|webp)$/i.test(file.originalname)) {
       cb(null, true);
     } else {
       cb(Object.assign(new Error('Chỉ chấp nhận định dạng ảnh JPG, PNG hoặc WebP!'), { status: 400 }));
     }
   }
 }).fields([{ name: 'image', maxCount: MAX_BATCH_UPLOAD_FILES }, { name: 'images', maxCount: MAX_BATCH_UPLOAD_FILES }]);

 async function handleBatchUpload(req, res, next) {
   const rawImages = Array.isArray(req.files?.images) ? req.files.images : [];
   const rawImage = Array.isArray(req.files?.image) ? req.files.image : [];
   if (rawImages.length + rawImage.length + (req.file ? 1 : 0) > MAX_BATCH_UPLOAD_FILES) {
     return res.status(400).json({ error: BATCH_UPLOAD_LIMIT_MESSAGE });
   }
   const files = [...rawImages, ...rawImage, ...(req.file ? [req.file] : [])];
   if (!files.length) {
     return res.status(400).json({ error: 'Vui lòng chọn ít nhất một file ảnh.' });
   }
   const totalFiles = Math.min(files.length, MAX_BATCH_UPLOAD_FILES);
   if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BATCH_UPLOAD_BYTES) {
     return res.status(413).json({ error: 'Tổng kích thước ảnh mỗi lượt tối đa 32 MiB.' });
   }
   for (let idx = 0; idx < totalFiles; idx++) {
     const f = files[idx];
     const b = f.buffer;
     const valid = Boolean(b && (
       (f.mimetype === 'image/png' && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
       (f.mimetype === 'image/jpeg' && b[0] === 255 && b[1] === 216 && b[2] === 255) ||
       (f.mimetype === 'image/webp' && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP')
     ));
     if (!valid) {
       return res.status(400).json({ error: 'Tệp ảnh không hợp lệ.' });
     }
   }

   try {
     const parseSquare = v => v === true || v === 'true' || v === '1';
     const autoCenterSquare = req.query?.autoCenterSquare !== undefined ? parseSquare(req.query.autoCenterSquare) : (req.body?.autoCenterSquare !== undefined ? parseSquare(req.body.autoCenterSquare) : true);
     const canvasSize = boundedBackgroundOptions({ canvasSize: req.query?.canvasSize || req.body?.canvasSize }).canvasSize;
     const paddingRatio = boundedBackgroundOptions({ paddingRatio: req.query?.paddingRatio ?? req.body?.paddingRatio }).paddingRatio;
     const enableShadow = req.query?.enableShadow !== undefined ? parseSquare(req.query.enableShadow) : (req.body?.enableShadow !== undefined ? parseSquare(req.body.enableShadow) : true);
     const removeBackground = req.query?.background !== 'keep' && req.body?.background !== 'keep';

     const bgOpts = {
       whiteThreshold: req.query.threshold || req.query.whiteThreshold || req.body?.threshold || req.body?.whiteThreshold,
       tolerance: req.query.tolerance || req.body?.tolerance,
       minHoleArea: req.query.minHoleArea || req.body?.minHoleArea,
       autoCenterSquare,
       canvasSize,
       paddingRatio,
       enableShadow
     };

     // Product catalog images are stored exclusively in MEDIA_ROOT / PostgreSQL via stored-media.js.
     // No local public/uploads directory write.

     const { storeUpload, removeUploadedMedia, metadata } = require('./lib/stored-media');
      const prepared = new Array(totalFiles);
      const stored = [];
      let cursor = 0;
      let failed = false;
      const concurrency = process.arch === 'arm64' ? 1 : Math.min(3, totalFiles);
      const workers = Array.from({ length: concurrency }, async () => {
        try {
          while (!failed && cursor < totalFiles) {
            const i = cursor++;
            const file = files[i];
            let main;
            try {
              main = await storeUpload('products', file.buffer, file.mimetype, pool, { removeBackground, ...bgOpts });
            } finally {
              file.buffer = null;
            }
            stored.push(main.content);
            let thumb;
            if (main.thumbBuffer) {
              thumb = await storeUpload('products', main.thumbBuffer, 'image/webp', pool, { removeBackground: false });
              delete main.thumbBuffer;
              stored.push(thumb.content);
            }
            prepared[i] = { main, thumb, originalName: file.originalname || `image-${i + 1}` };
          }
        } catch (err) {
          failed = true;
          throw err;
        }
      });
      const outcome = (await Promise.allSettled(workers)).find(result => result.status === 'rejected');
      let results;
      try {
        if (outcome) throw outcome.reason;
        results = await withTransaction(pool, async db => {
          async function save(image) {
            const row = (await db.query(
              'INSERT INTO catalog_images(content,mime_type) VALUES($1,$2) RETURNING id',
              [image.content, image.mimeType]
            )).rows[0];
            return '/api/catalog-images/' + row.id;
          }
          const published = [];
          for (const { main, thumb, originalName } of prepared) {
            const imageUrl = await save(main);
            const thumbUrl = thumb ? await save(thumb) : null;
            published.push({ originalName, imageUrl, thumbUrl, backgroundRemoved: Boolean(main.backgroundRemoved) });
          }
          return published;
        });
      } catch (batchErr) {
        await Promise.allSettled(stored.map(async content => {
          const key = metadata(content)?.key;
          if (!key) return;
          // A disconnect during COMMIT can leave a published row. Keep its file.
          const published = (await pool.query('SELECT 1 FROM catalog_images WHERE content=$1 LIMIT 1', [content])).rows.length;
          if (published) return;
          const original = (await pool.query(
            'DELETE FROM media_upload_originals WHERE derivative_key=$1 RETURNING original_key', [key]
          )).rows[0];
          if (original) await require('./lib/file-library-storage').remove(original.original_key);
          await removeUploadedMedia(content);
        }));
        throw batchErr;
      }

     await appendAudit(pool, {
       actor: req.admin,
       action: 'catalog.image.batch_upload',
       entityType: 'catalog_image',
       metadata: { count: results.length, imageUrls: results.map((r) => r?.imageUrl).filter(Boolean) }
     }).catch(() => {});

     if (files.length === 1 && !req.path.includes('batch') && !req.path.includes('upload-batch-products')) {
       return res.status(201).json({
         imageUrl: results[0].imageUrl,
         ...(results[0].thumbUrl ? { thumbUrl: results[0].thumbUrl } : {}),
         backgroundRemoved: results[0].backgroundRemoved,
         success: true,
         count: 1,
         data: results
       });
     }

     return res.status(201).json({
       success: true,
       count: results.length,
       data: results,
       imageUrl: results[0]?.imageUrl,
       ...(results[0]?.thumbUrl ? { thumbUrl: results[0].thumbUrl } : {})
     });
   } catch (e) {
     if (e.status === 400) return res.status(400).json({ error: e.message });
     return next(e);
   }
 }

 admin.post(['/catalog-images', '/uploads/image', '/catalog-images/batch', '/upload-batch-products'],
   sharedUploadLimiter,
   requirePermission('catalog.write'),
   requireCsrf,
   (req, res, next) => uploadBatch(req, res, e => e
      ? res.status(e.code === 'CATALOG_BATCH_BYTES' ? 413 : 400).json({
         error: e.code === 'LIMIT_FILE_COUNT' ? BATCH_UPLOAD_LIMIT_MESSAGE : (e.message || 'Chọn ảnh PNG, JPG hoặc WebP tối đa 10 MB.')
       })
     : next()),
   handleBatchUpload);

 admin.post('/product-workspace',requirePermission('catalog.write'),requireCsrf,async(req,res,next)=>{const parsed=schema.safeParse(req.body);if(!parsed.success){const issues=parsed.error.issues||[];const first=issues[0];let msg='Kiểm tra thông tin, ảnh, SKU, giá và số lượng biến thể.';if(first){const p=first.path.join('.');if(p==='product.name')msg='Tên sản phẩm cần từ 2 đến 160 ký tự.';else if(p==='product.slug')msg='Đường dẫn sản phẩm chỉ được dùng chữ thường không dấu, số và dấu gạch nối (ví dụ: gaeru-k9).';else if(p==='gallery'||p.startsWith('gallery'))msg='Vui lòng thêm ít nhất một ảnh sản phẩm (tối đa 9 ảnh).';else if(p.includes('sku'))msg='Mã SKU không được để trống và chỉ gồm chữ, số, dấu gạch nối (ví dụ: K9-01).';else if(p.includes('priceVnd'))msg='Giá bán biến thể phải là số nguyên từ 0₫ đến 20.000.000₫.';else if(p.includes('stockQuantity'))msg='Số lượng tồn kho phải là số nguyên từ 0 đến 1.000.000.';else if(p==='product.description')msg='Mô tả chi tiết sản phẩm phải là văn bản.';else if(p==='product.cardTitle')msg='Tiêu đề thẻ sản phẩm tối đa 100 ký tự.';else if(p==='product.cardSummary')msg='Thông điệp giới thiệu tối đa 240 ký tự.';else if(first.message&&!first.message.startsWith('Required')&&!first.message.startsWith('Expected')&&!first.message.startsWith('Invalid'))msg=first.message;}return res.status(400).json({error:msg,issues});}const a=parsed.data;if(a.inTrash&&(!a.id||a.product.active))return res.status(400).json({error:'Sản phẩm đã xóa chỉ được lưu trong khu vực đã xóa. Dùng Khôi phục hoặc Kích hoạt lại để đưa ra danh mục.'});
 try{const names=a.groups.map(g=>g.name.toLocaleLowerCase());if(new Set(names).size!==names.length)throw fail('Tên nhóm phân loại không được trùng.',400);for(const g of a.groups)if(new Set(g.values.map(v=>v.toLocaleLowerCase())).size!==g.values.length)throw fail('Lựa chọn trong một nhóm không được trùng.',400);
 const ids=a.variants.filter(v=>v.id).map(v=>v.id);if(new Set(ids).size!==ids.length)throw fail('Mỗi biến thể đã lưu chỉ được xuất hiện một lần.',400);
 if(new Set(a.variants.map(v=>v.sku)).size!==a.variants.length)throw fail('SKU của mỗi biến thể phải khác nhau.',400);
 if(a.groups.length){const seen=new Set();for(const v of a.variants){if(Object.keys(v.options).length!==a.groups.length||a.groups.some(g=>!g.values.includes(v.options[g.name])))throw fail('Mỗi biến thể cần lựa chọn hợp lệ trong từng nhóm.',400);const key=signature(v.options);if(seen.has(key))throw fail('Một tổ hợp lựa chọn chỉ có một biến thể.',400);seen.add(key);}}
 if(a.product.active&&!a.variants.some(v=>v.active))throw fail('Cần ít nhất một biến thể đang bán trước khi xuất bản.',400);
 if(!a.gallery.includes(a.product.imageUrl))throw fail('Ảnh chính cần nằm trong bộ ảnh sản phẩm.',400);
 const id=await withTransaction(pool,async client=>{let id=a.id;let current=[];if(id){const row=(await client.query('SELECT id,updated_at,edit_version FROM products WHERE id=$1 AND (deleted_at IS NOT NULL)=$2 FOR UPDATE',[id,a.inTrash===true])).rows[0];if(!row)throw fail('Không tìm thấy sản phẩm.',404);if(row.edit_version!==a.version)throw fail('Sản phẩm vừa được chỉnh sửa. Tải lại để tránh ghi đè.');const previousGroups=(await client.query('SELECT option_groups FROM product_presentations WHERE product_id=$1',[id])).rows[0]?.option_groups||[];a.groups=mergeGroupImages(previousGroups,a.groups);current=(await client.query('SELECT id,stock_quantity,updated_at,edit_version FROM product_variants WHERE product_id=$1 ORDER BY id FOR UPDATE',[id])).rows;if(current.some(v=>!a.variants.some(n=>n.id===v.id)))throw fail('Hãy tạm ẩn biến thể đã lưu thay vì bỏ khỏi danh sách.');}
 for(const v of a.variants){if(v.id){const old=current.find(r=>r.id===v.id);if(!old)throw fail('Biến thể không thuộc sản phẩm này.',400);if(old.edit_version!==v.version)throw fail('Biến thể hoặc tồn kho vừa thay đổi. Tải lại trước khi lưu.');if(v.stockQuantity!==old.stock_quantity&&!req.admin.permissions.includes('inventory.approve'))throw fail('Bạn không có quyền điều chỉnh tồn kho.',403);}else if(v.stockQuantity&&!req.admin.permissions.includes('inventory.approve'))throw fail('Bạn không có quyền khai báo tồn đầu kỳ.',403);}
 for(const m of a.descriptionMedia.filter(m=>m.type==="video"))if(!(await client.query("SELECT id FROM catalog_videos WHERE id=$1",[m.url.split("/").at(-1)])).rows.length)throw fail("Video không tồn tại.",400);
 const images=new Set([...a.descriptionMedia.filter(m=>m.type==="image").map(m=>m.url),...a.gallery,...a.groups.flatMap(g=>Object.values(g.images||{})),...a.variants.map(v=>v.imageUrl).filter(Boolean)]);for(const url of images)if(url.startsWith('/api/catalog-images/')){if(!(await client.query('SELECT id FROM catalog_images WHERE id=$1',[url.split('/').at(-1)])).rows.length)throw fail('Ảnh đã chọn không tồn tại.',400);}
 const p=a.product,values=[p.slug,p.name,p.category,p.descriptor,p.description,p.imageUrl,p.imageAlt,p.active,p.sortOrder,p.cardTitle,p.cardSummary,p.shopeeUrl||'',p.tiktokShopUrl||''];if(id)await client.query('UPDATE products SET slug=$2,name=$3,category=$4,descriptor=$5,description=$6,image_url=$7,image_alt=$8,active=$9,sort_order=$10,card_title=$11,card_summary=$12,shopee_url=$13,tiktok_shop_url=$14,updated_at=now() WHERE id=$1',[id,...values]);else id=(await client.query('INSERT INTO products(slug,name,category,descriptor,description,image_url,image_alt,active,sort_order,card_title,card_summary,shopee_url,tiktok_shop_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id',values)).rows[0].id;
 for(const v of a.variants){if(v.id){await inventory.setVariantStock(client,{variantId:v.id,quantity:v.stockQuantity,actor:req.admin});await client.query('UPDATE product_variants SET sku=$2,name=$3,options=$4,price_vnd=$5,active=$6,image_url=$7,updated_at=now() WHERE id=$1',[v.id,v.sku,v.name,v.options,v.priceVnd,a.inTrash?false:v.active,v.imageUrl]);}else{const row=(await client.query('INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active,image_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',[id,v.sku,v.name,v.options,v.priceVnd,v.stockQuantity,a.inTrash?false:v.active,v.imageUrl])).rows[0];await inventory.initializeVariantStock(client,{variantId:row.id,quantity:v.stockQuantity,actor:req.admin});v.id=row.id;}}
 if(a.inTrash)await client.query('UPDATE products SET deleted_variant_state=$2 WHERE id=$1',[id,JSON.stringify(a.variants.map(v=>({id:v.id,active:v.active})))]);await client.query('INSERT INTO product_presentations(product_id,gallery,option_groups,description_media) VALUES($1,$2,$3,$4) ON CONFLICT(product_id) DO UPDATE SET gallery=$2,option_groups=$3,description_media=$4',[id,JSON.stringify(a.gallery),JSON.stringify(a.groups),JSON.stringify(a.descriptionMedia)]);await appendAudit(client,{actor:req.admin,action:a.id?'catalog.workspace.update':'catalog.workspace.create',entityType:'product',entityId:id,metadata:{variants:a.variants.length,images:a.gallery.length,published:p.active}});return id;});require('./cache').flushAllCache();res.status(a.id?200:201).json(await read(pool,id,a.inTrash===true));
 }catch(e){if(e.status)return res.status(e.status).json({error:e.message});if(e.code==='23505'){const isSlug=String(e.constraint||'').includes('slug')||String(e.detail||'').includes('slug');const isSku=String(e.constraint||'').includes('sku')||String(e.detail||'').includes('sku');if(isSlug)return res.status(409).json({error:'Đường dẫn sản phẩm (slug) đã tồn tại. Vui lòng đổi đường dẫn khác.',field:'product.slug'});if(isSku)return res.status(409).json({error:'Mã SKU đã tồn tại trên hệ thống. Vui lòng đổi mã SKU.',field:'sku'});return res.status(409).json({error:'SKU hoặc đường dẫn sản phẩm đã tồn tại. Kiểm tra lại trước khi lưu.'});}next(e);}});
 return {admin,publicApi,publicMedia};
}
module.exports={createProductWorkspace,schema,mergeGroupImages,isValidMarketplaceUrl,normalizeMarketplaceUrl,marketplaceUrlField};
