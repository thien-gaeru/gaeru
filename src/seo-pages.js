'use strict';
const fs=require('node:fs'),path=require('node:path'),{Router}=require('express'),{rateLimit}=require('express-rate-limit'),{parseHTML}=require('linkedom');
const {loadProducts}=require('./store-api'),{decoratePublicProductImages}=require('./lib/public-image-urls');
const {resolveVariantDisplayName,isStorefrontMarketplaceUrl}=require('./lib/variant-label');
const {normalizePublicBase,normalizeBrandText}=require('./primary-domain'),{readHtmlTemplate,setSafeTitle,escapeHtml}=require('./clean-routes');
const artwork=require('../product-art'),description=require('../product-description');
const newsGuide=require('../news-guide');
const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paragraph=value=>normalizeBrandText(String(value)).split(/(https:\/\/[^\s<>"']*[^\s<>"'.,;:!?)])/g).map((part,index)=>index%2?'<a href="'+escape(part)+'" target="_blank" rel="noopener noreferrer">'+escape(part)+'</a>':escape(part)).join('').replace(/\n/g,'<br>');
const VND_NUMBER_FORMATTER = new Intl.NumberFormat('vi-VN');
const money = n => VND_NUMBER_FORMATTER.format(n) + ' ₫';
const productUrl=p=>'/san-pham/'+encodeURIComponent(p.slug),postUrl=p=>'/tin-tuc/'+encodeURIComponent(p.slug);
const safeUrl=value=>{const v=typeof value==='string'&&value.startsWith('assets/')?'/'+value:value;return typeof v==='string'&&/^\/(?!\/)[a-zA-Z0-9/_?.=&%+-]+$/.test(v)?v:'/assets/brand/gaeru-logo.webp';};
const plain=s=>normalizeBrandText(String(s||'')).replace(/\*\*/g,'').replace(/\s+/g,' ').trim();
const cleanAlt=p=>{const raw=String(p?.imageAlt||'').trim();return (!raw||/^(?:new|image|img|photo|untitled)$/i.test(raw))?(p?.name||'GAERU'):raw;};
function price(p){const values=p.variants.filter(v=>v.active).map(v=>v.priceVnd);if(!values.length)return 'Chưa có phiên bản đang bán';const low=Math.min(...values),high=Math.max(...values);return low===high?money(low):'Từ '+money(low)+' đến '+money(high);}
function productCard(p,home=false,index=99){
 const url=productUrl(p),amount=escape(price(p)),lazyAttr=(!home&&index<3)?'':' loading="lazy"',art='<img class="product-image" src="'+escape(safeUrl(artwork.image(p)))+'" alt="'+escape(cleanAlt(p))+'"'+lazyAttr+' decoding="async" width="480" height="400">';
 const copy='<p class="eyebrow">'+escape(p.descriptor)+'</p><'+(home?'h3':'h2')+'>'+escape(p.cardTitle||p.name)+'</'+(home?'h3':'h2')+'><p class="'+(home?'product-summary':'catalog-description')+'">'+escape(p.cardSummary)+'</p>';
 const available=p.variants.some(v=>v.active&&v.stockQuantity>0);
 const stockLabel=!p.variants.some(v=>v.active)?'Chưa mở bán':!available?'Hết hàng':'';
 const ctaLabel=available?(home?'Mua ngay':'Mua Ngay'):'Xem chi tiết';
 if(!home)return '<article class="catalog-card is-visible" data-href="'+url+'">'+copy+'<a class="catalog-card-image" href="'+url+'" aria-label="Xem chi tiết '+escape(p.cardTitle||p.name)+'">'+art+'</a><div class="catalog-actions"><p class="catalog-price price">'+amount+'</p>'+(stockLabel?'<p class="catalog-availability">'+stockLabel+'</p>':'')+'<a class="button button-blue" href="'+url+'">'+ctaLabel+'</a></div></article>';
 return '<article class="product-card is-visible" id="'+escape(p.slug)+'" data-category="'+escape(p.category)+'" data-href="'+url+'"><div class="product-copy">'+copy+'<p class="price">'+amount+'</p></div>'+art+'<div class="card-actions"><button type="button" class="button button-blue" data-choose-cart="'+escape(p.slug)+'" '+(available?'':'disabled')+'>'+(available?'Thêm vào giỏ hàng':stockLabel)+'</button><a class="button button-outline" href="'+url+'">'+ctaLabel+'</a></div></article>';
}
function newsVersion(p){const ts=p.updatedAt||p.publishedAt;return ts?'?v='+Math.floor(new Date(ts).getTime()/1000):'';}
function newsCards(rows,eager=false,{allLazy=false}={}) {
  return rows.map((p,i)=>{
    const isLazy = allLazy || (!eager && i>=3);
    const priority = allLazy ? ' fetchpriority="low"' : (i===0?' fetchpriority="high"':(i>=3?' fetchpriority="low"':''));
    return '<a class="news-card is-visible" href="'+postUrl(p)+'"><img src="/api/news-images/'+escape(p.coverId)+newsVersion(p)+'" alt="'+escape(normalizeBrandText(p.imageAlt))+'"'+(isLazy?' loading="lazy"':'')+(eager||i<3?'':'')+priority+' decoding="async" width="480" height="300"><div><time datetime="'+escape(new Date(p.publishedAt).toISOString())+'">'+escape(new Date(p.publishedAt).toLocaleDateString('vi-VN'))+'</time><h3>'+escape(normalizeBrandText(p.title))+'</h3><p>'+escape(normalizeBrandText(p.excerpt))+'</p><span>Đọc bài viết ↗</span></div></a>';
  }).join('');
}
const RECOMMEND_PRODUCTS = {
  'gaeru-m3': {
    slug: 'gaeru-m3',
    name: 'GAERU M3',
    descriptor: 'Micro thu âm không dây có hộp sạc cao cấp',
    badge: 'Bán chạy nhất · Đề xuất biên tập viên',
    imageUrl: '/assets/products/m3-home-cutout.webp',
    highlights: ['Hộp sạc hiển thị pin', 'Thu âm 360° đa hướng', 'Khử ồn AI thông minh']
  },
  'gaeru-k9': {
    slug: 'gaeru-k9',
    name: 'GAERU K9',
    descriptor: 'Micro không dây cài áo hỗ trợ giảm ồn tạp âm',
    badge: 'Nhỏ gọn dễ dùng · Tiết kiệm chi phí',
    imageUrl: '/assets/products/k9.webp',
    highlights: ['Cắm là thu ngay', 'Không cần Bluetooth/app', 'Khoảng cách thu sóng 20m']
  },
  'gaeru-p01': {
    slug: 'gaeru-p01',
    name: 'GAERU P01',
    descriptor: 'Gimbal AI tự động quay theo người',
    badge: 'Gimbal thông minh · Xoay 360° rảnh tay',
    imageUrl: '/assets/products/p01.webp',
    highlights: ['Nhận diện khuôn mặt & dáng người AI', 'Tự xoay theo người không cần app', 'Pin dùng 6–8 tiếng']
  },
  'gaeru-p185': {
    slug: 'gaeru-p185',
    name: 'GAERU P185',
    descriptor: 'Gậy chụp hình selfie 4 chân kéo dài tối đa 176 cm',
    badge: 'Gậy 4 chân xoay 360° · Kéo dài tối đa 176 cm',
    imageUrl: '/assets/products/p185-cutout-1cc9dfde9fa3.webp',
    highlights: ['Kéo dài tối đa 176 cm', '4 chân đỡ hợp kim siêu vững', 'Remote Bluetooth điều khiển từ xa']
  },
  'gaeru-g1-ultra': {
    slug: 'gaeru-g1-ultra',
    name: 'GAERU G1 ULTRA',
    descriptor: 'Micro thu âm chuyên nghiệp kết nối đa thiết bị',
    badge: 'Flagship chuyên nghiệp · Đa thiết bị',
    imageUrl: '/assets/products/g1-ultra-clean.webp',
    highlights: ['Kết nối máy ảnh, điện thoại & PC', 'Màn hình OLED & tai nghe kiểm âm', 'Hỗ trợ nhạc nền Bluetooth']
  }
};
function enrichArticleProductPrice(baseProd, products) {
  if (!baseProd) return baseProd;
  const live = Array.isArray(products) ? products.find(item => item && item.slug === baseProd.slug) : null;
  if (!live || !Array.isArray(live.variants)) return { ...baseProd, priceText: '' };
  const values = live.variants.filter(v => v && v.active && Number.isFinite(Number(v.priceVnd))).map(v => Number(v.priceVnd));
  if (!values.length) return { ...baseProd, priceText: '' };
  const low = Math.min(...values), high = Math.max(...values);
  return { ...baseProd, name: live.name || baseProd.name, priceText: low === high ? money(low) : 'Từ ' + money(low) };
}
function matchArticleProduct(post, products) {
  const slug = String(post?.slug || '').toLowerCase();
  const title = String(post?.title || '').toLowerCase();
  const st = slug + ' ' + title;
  const full = (st + ' ' + String(post?.excerpt || '') + ' ' + String(post?.body || '')).toLowerCase();
  let chosen = RECOMMEND_PRODUCTS['gaeru-m3'];
  if (st.includes('p185')) chosen = RECOMMEND_PRODUCTS['gaeru-p185'];
  else if (st.includes('p01')) chosen = RECOMMEND_PRODUCTS['gaeru-p01'];
  else if (st.includes('g1-ultra') || st.includes('g1 ultra') || st.includes('g1')) chosen = RECOMMEND_PRODUCTS['gaeru-g1-ultra'];
  else if (st.includes('k9')) chosen = RECOMMEND_PRODUCTS['gaeru-k9'];
  else if (st.includes('m3')) chosen = RECOMMEND_PRODUCTS['gaeru-m3'];
  else if (st.includes('tripod') || st.includes('gậy') || st.includes('selfie') || st.includes('chân đỡ')) chosen = RECOMMEND_PRODUCTS['gaeru-p185'];
  else if (st.includes('gimbal') || st.includes('quay theo') || st.includes('vùng theo dõi') || st.includes('khung hình') || st.includes('theo dõi')) chosen = RECOMMEND_PRODUCTS['gaeru-p01'];
  else if (st.includes('32-bit') || st.includes('auracast') || st.includes('le audio') || st.includes('kiểm âm') || st.includes('máy ảnh') || st.includes('phòng thu') || st.includes('podcast') || st.includes('đa thiết bị')) chosen = RECOMMEND_PRODUCTS['gaeru-g1-ultra'];
  else if (st.includes('hai người') || st.includes('cặp đôi') || st.includes('2 micro') || st.includes('tiết kiệm') || st.includes('nhập môn')) chosen = RECOMMEND_PRODUCTS['gaeru-k9'];
  else if (full.includes('p185') || full.includes('gậy chụp hình') || full.includes('gậy selfie')) chosen = RECOMMEND_PRODUCTS['gaeru-p185'];
  else if (full.includes('p01') || full.includes('gimbal') || full.includes('xoay 360')) chosen = RECOMMEND_PRODUCTS['gaeru-p01'];
  else if (full.includes('g1 ultra') || full.includes('máy ảnh') || full.includes('kiểm âm trực tiếp') || full.includes('32-bit float')) chosen = RECOMMEND_PRODUCTS['gaeru-g1-ultra'];
  else if (full.includes('k9') || full.includes('2 micro')) chosen = RECOMMEND_PRODUCTS['gaeru-k9'];
  else if (full.includes('m3') || full.includes('hộp sạc') || full.includes('chống ồn') || full.includes('dsp') || full.includes('lọc âm') || full.includes('tạp âm')) chosen = RECOMMEND_PRODUCTS['gaeru-m3'];
  return enrichArticleProductPrice(chosen, products);
}
function renderArticleProductRecommendation(prod) {
  const priceTag = prod.priceText ? ' <span class="recommend-price">(' + escape(prod.priceText) + ')</span>' : '';
  return '<div class="article-product-recommend">' +
    '<div class="recommend-info">' +
      '<span class="recommend-badge">GỢI Ý THIẾT BỊ</span>' +
      '<span>Phù hợp cho chủ đề này: <strong>' + escape(prod.name) + '</strong>' + priceTag + '</span>' +
    '</div>' +
    '<div class="recommend-actions">' +
      '<a class="button button-outline" href="/san-pham/' + escape(prod.slug) + '">Xem chi tiết</a>' +
      '<a class="button button-blue" href="/san-pham/' + escape(prod.slug) + '#product-detail">Mua ngay ↗</a>' +
    '</div>' +
  '</div>';
}
function renderArticleConclusionCta(prod) {
  const priceTag = prod.priceText ? ' <span class="cta-price">(' + escape(prod.priceText) + ')</span>' : '';
  return '<div class="article-bottom-cta">' +
    '<div class="cta-info">' +
      '<span class="cta-badge">GỢI Ý THIẾT BỊ PHÙ HỢP</span>' +
      '<p class="cta-title">Trải nghiệm sáng tạo nội dung cùng <strong>' + escape(prod.name) + '</strong>' + priceTag + '</p>' +
    '</div>' +
    '<div class="cta-actions">' +
      '<a class="button button-outline" href="/san-pham/' + escape(prod.slug) + '">Xem chi tiết sản phẩm</a>' +
      '<a class="button button-blue" href="/san-pham/' + escape(prod.slug) + '#product-detail">Mua ngay chính hãng ↗</a>' +
    '</div>' +
  '</div>';
}
function articleBody(p,relatedRows=[],products=[]){
  const relatedHtml=relatedRows.length?'<section class="news-related-section"><h2 class="news-related-title">Bài viết liên quan</h2><div class="news-grid news-related-grid">'+newsCards(relatedRows)+'</div></section>':'';
  if(newsGuide.isGuide(p)){
    const cover='<img class="news-cover" src="/api/news-images/'+escape(p.coverId)+newsVersion(p)+'" alt="'+escape(p.imageAlt)+'" sizes="'+newsGuide.coverSizes+'" width="1200" height="750" fetchpriority="high" decoding="async">';
    return newsGuide.render(p,cover)+relatedHtml;
  }
  const prod = matchArticleProduct(p, products);
  const midCard = renderArticleProductRecommendation(prod);
  const bottomCta = renderArticleConclusionCta(prod);
  const paragraphs = normalizeBrandText(p.body).split(/\n\s*\n/).filter(Boolean);
  const insertIndex = paragraphs.length >= 4 ? 3 : (paragraphs.length >= 3 ? 2 : paragraphs.length);
  let bodyHtml = '';
  for (let i = 0; i < paragraphs.length; i++) {
    bodyHtml += '<p>' + paragraph(paragraphs[i]) + '</p>';
    if (i + 1 === insertIndex) {
      bodyHtml += midCard;
    }
  }
  bodyHtml += bottomCta;
  return '<header><p class="eyebrow">TIN TỨC GAERU</p><h1>'+escape(normalizeBrandText(p.title))+'</h1><time datetime="'+escape(new Date(p.publishedAt).toISOString())+'">'+escape(new Date(p.publishedAt).toLocaleDateString('vi-VN'))+'</time><p class="news-intro">'+escape(normalizeBrandText(p.excerpt))+'</p></header><img class="news-cover" src="/api/news-images/'+escape(p.coverId)+newsVersion(p)+'" alt="'+escape(normalizeBrandText(p.imageAlt))+'" width="1200" height="750" fetchpriority="high" decoding="async"><div class="news-body">'+bodyHtml+'</div>'+relatedHtml+'<a class="text-link" href="/tin-tuc">Xem các bài viết khác ↗</a>';
}
function isTrustedMarketplaceUrl(url, provider) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.startsWith('http') ? url : 'https://' + url);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (provider === 'shopee') return host === 'shopee.vn' || host.endsWith('.shopee.vn') || host === 'shopee.com' || host.endsWith('.shopee.com') || host === 'shp.ee' || host.endsWith('.shp.ee') || host === 'shope.ee' || host.endsWith('.shope.ee');
    if (provider === 'tiktok') return host === 'tiktok.com' || host.endsWith('.tiktok.com') || host === 'tiktokshop.com' || host.endsWith('.tiktokshop.com');
    return false;
  } catch (_) { return false; }
}

function productBody(p,allProducts=[]){const rawShopee=p.shopeeUrl?(p.shopeeUrl.startsWith('http')?p.shopeeUrl:'https://'+p.shopeeUrl):'';const rawTiktok=p.tiktokShopUrl?(p.tiktokShopUrl.startsWith('http')?p.tiktokShopUrl:'https://'+p.tiktokShopUrl):'';const shopeeUrl=isTrustedMarketplaceUrl(rawShopee,'shopee')?rawShopee:'';const tiktokShopUrl=isTrustedMarketplaceUrl(rawTiktok,'tiktok')?rawTiktok:'';const normMkt=u=>u?(u.startsWith('http')?u:'https://'+u):'';const shopeeShared=Boolean(shopeeUrl&&Array.isArray(allProducts)&&allProducts.filter(item=>item&&normMkt(item.shopeeUrl)===shopeeUrl).length>1);const tiktokShared=Boolean(tiktokShopUrl&&Array.isArray(allProducts)&&allProducts.filter(item=>item&&normMkt(item.tiktokShopUrl)===tiktokShopUrl).length>1);const shopeeIsStorefront=shopeeUrl?isStorefrontMarketplaceUrl(shopeeUrl,'shopee',shopeeShared):false;const tiktokIsStorefront=tiktokShopUrl?isStorefrontMarketplaceUrl(tiktokShopUrl,'tiktok',tiktokShared):false;const allStorefront=(!shopeeUrl||shopeeIsStorefront)&&(!tiktokShopUrl||tiktokIsStorefront);const dividerText=allStorefront?'Hoặc ghé gian hàng GAERU tại':'Hoặc đặt mua chính hãng tại';const shopeeLabel=shopeeIsStorefront?'Ghé gian hàng Shopee':'Mua ở Shopee';const tiktokLabel=tiktokIsStorefront?'Ghé gian hàng TikTok':'Mua ở TikTok Shop';const marketplaceHtml=(shopeeUrl||tiktokShopUrl)?'<div class="product-marketplace-actions" aria-label="'+(allStorefront?'Ghé gian hàng GAERU trên sàn thương mại điện tử':'Đặt mua qua sàn thương mại điện tử')+'"><div class="marketplace-divider"><span>'+dividerText+'</span></div><div class="marketplace-buttons">'+(shopeeUrl?'<a class="button button-marketplace button-shopee" href="'+escape(shopeeUrl)+'" target="_blank" rel="noopener noreferrer"'+(shopeeIsStorefront?' aria-label="Ghé gian hàng GAERU trên Shopee"':'')+'><svg class="marketplace-icon shopee-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M19.467 7.424A3.01 3.01 0 0 0 16.5 5.002H15V4a3 3 0 0 0-6 0v1.002H7.5a3.01 3.01 0 0 0-2.967 2.422L3.05 18.25A2 2 0 0 0 5.016 20.5h13.968a2 2 0 0 0 1.966-2.25l-1.483-10.826ZM10.5 4a1.5 1.5 0 0 1 3 0v1.002h-3V4Zm-3 3.002h1.5v1.5a.75.75 0 0 0 1.5 0v-1.5h3v1.5a.75.75 0 0 0 1.5 0v-1.5H16.5a1.505 1.505 0 0 1 1.483 1.21l1.322 9.645a.5.5 0 0 1-.492.563H5.187a.5.5 0 0 1-.492-.563l1.322-9.645A1.505 1.505 0 0 1 7.5 7.002Zm5.714 5.344a.75.75 0 0 0-.964.44c-.31.815-.815 1.134-1.41 1.134-.73 0-1.2-.42-1.2-1.04 0-.825.962-1.205 2.1-1.458.12-.027.24-.055.362-.085a.75.75 0 1 0-.36-1.456c-.097.024-.194.047-.291.068-1.57.348-3.31 1.055-3.31 2.931 0 1.58 1.233 2.54 2.7 2.54 1.348 0 2.274-.755 2.813-1.63a.75.75 0 0 0-.44-.944Z"/></svg><span>'+shopeeLabel+'</span></a>':'')+(tiktokShopUrl?'<a class="button button-marketplace button-tiktok" href="'+escape(tiktokShopUrl)+'" target="_blank" rel="noopener noreferrer"'+(tiktokIsStorefront?' aria-label="Ghé gian hàng GAERU trên TikTok Shop"':'')+'><svg class="marketplace-icon tiktok-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="#25F4EE" d="M19.321 5.562a5.122 5.122 0 0 1-.443-.258 6.228 6.228 0 0 1-1.137-.966c-.349-.387-.714-.852-.892-1.338h-2.147v13.435a2.53 2.53 0 0 1-2.529 2.529 2.53 2.53 0 0 1-2.529-2.529 2.53 2.53 0 0 1 2.529-2.529c.348 0 .678.071.979.198v-3.136a5.67 5.67 0 0 0-.979-.086 5.666 5.666 0 0 0-5.666 5.666 5.666 5.666 0 0 0 5.666 5.666 5.666 5.666 0 0 0 5.666-5.666V8.918a8.963 8.963 0 0 0 5.257 1.677V7.459a5.792 5.792 0 0 1-3.775-1.897z"/><path fill="#FE2C55" d="M20.485 6.687c-.38-.073-.78-.124-1.164-.124a5.79 5.79 0 0 1-3.619-1.258 5.76 5.76 0 0 1-1.428-1.743h-2.147v13.435a2.53 2.53 0 0 1-2.529 2.529 2.53 2.53 0 0 1-2.529-2.529 2.53 2.53 0 0 1 2.529-2.529c.348 0 .678.071.979.198v-3.136a5.67 5.67 0 0 0-.979-.086 5.666 5.666 0 0 0-5.666 5.666 5.666 5.666 0 0 0 5.666-5.666V8.918a8.963 8.963 0 0 0 5.257 1.677V7.459c-.43 0-.853-.081-1.265-.245a5.77 5.77 0 0 1-2.434-1.527z"/><path fill="#FFFFFF" d="M19.589 6.686a4.793 4.793 0 0 1-3.77-4.245V2h-3.445v13.672a2.896 2.896 0 0 1-5.201 1.743 2.897 2.897 0 0 1 2.317-4.639c.33 0 .647.055.943.157V9.42a6.36 6.36 0 0 0-.943-.073 6.34 6.34 0 0 0-6.34 6.341 6.34 6.34 0 0 0 6.34 6.34 6.341 6.341 0 0 0 6.34-6.34V9.043a8.163 8.163 0 0 0 4.758 1.517V7.114a4.82 4.82 0 0 1-1-.428Z"/></svg><span>'+tiktokLabel+'</span></a>':'')+'</div></div>':'';return '<header class="product-purchase-heading section-wrap"><p class="eyebrow">'+escape(p.descriptor)+'</p><h1>Mua '+escape(p.name)+'</h1><p class="product-purchase-intro">'+escape(p.cardSummary)+'</p><div class="purchase-intro-links"><a class="text-link" href="#product-information">Thông tin chi tiết ↓</a></div></header><section class="product-detail section-wrap"><div class="product-detail-art is-visible"><img data-product-main-image src="'+escape(safeUrl(p.imageUrl))+'" alt="'+escape(cleanAlt(p))+'" width="800" height="800" fetchpriority="high"></div><div class="product-detail-copy is-visible"><h2>Phiên bản '+escape(p.name)+'</h2><p class="detail-price">'+escape(price(p))+'</p><ul>'+p.variants.filter(v=>v.active).map(v=>'<li><strong>'+escape(resolveVariantDisplayName(v))+'</strong> · '+money(v.priceVnd)+' · '+(v.stockQuantity>0?'Còn hàng':'Hết hàng')+(v.stockQuantity>0?' · <a href="/checkout.html?variant='+encodeURIComponent(v.id)+'">Mua ngay</a>':'')+'</li>').join('')+'</ul>'+description.warrantyNotice(p)+'<p>Xem phí giao hàng khi thanh toán.</p>'+marketplaceHtml+'<a class="text-link" href="/ho-tro">Nhận hỗ trợ GAERU</a></div></section><section class="section-wrap product-information" id="product-information">'+(description.informationHeader(p.slug)||'<p class="eyebrow">TÌM HIỂU SẢN PHẨM</p><h2>'+escape(p.name)+'</h2>')+normalizeBrandText(description.render(p))+'</section>';}
const postCardFields='slug,title,excerpt,cover_id AS "coverId",image_alt AS "imageAlt",published_at AS "publishedAt",updated_at AS "updatedAt"';
const postFields=postCardFields+',body';
function createSeoPages(pool,base='https://gaeru.com'){
 const origin=new URL(normalizePublicBase(base||'https://gaeru.com')).origin,router=Router({caseSensitive:true,strict:true}),limit=rateLimit({windowMs:60000,limit:120,standardHeaders:'draft-8',legacyHeaders:false});
 router.get('/index.html',(req,res)=>{
  const qs=new URLSearchParams();
  for(const [k,v] of Object.entries(req.query||{})){
   if(Array.isArray(v)){
    for(const item of v){if(typeof item==='string')qs.append(k,item);}
   }else if(typeof v==='string'){
    qs.append(k,v);
   }
  }
  const search=qs.toString();
  return res.redirect(301,search?'/?'+search:'/');
 });
 router.get(['/','/shop.html','/product.html','/news.html','/news-article.html','/story.html','/support.html'],limit,async(req,res,next)=>{
  res.set('Cache-Control','no-cache');
  try{
   const file=({'/':'index.html','/shop.html':'shop.html','/product.html':'product.html','/news.html':'news.html','/news-article.html':'news-article.html','/story.html':'story.html','/support.html':'support.html'})[req.path];if(!file)return next();const {document:doc}=parseHTML(readHtmlTemplate(file));let rawDocTitle=setSafeTitle(doc,doc.title);
   if(req.path==='/')await require('./home-banner').applyHomeBanner(doc,pool);
   let canonical=origin+(req.path==='/'?'/':req.path),structured=null,status=200,errorHtml=null,socialImage=origin+'/assets/brand/gaeru-og-1200x630.jpg';
   const setMeta=(selector,attrs)=>{let node=doc.head.querySelector(selector);if(!node){node=doc.createElement(selector.startsWith('link')?'link':'meta');doc.head.append(node);}for(const [k,v]of Object.entries(attrs))node.setAttribute(k,v);};
   let rawDocDesc=normalizeBrandText(doc.head.querySelector('meta[name="description"]')?.getAttribute('content')||'');
   const setDescription=text=>{rawDocDesc=normalizeBrandText(String(text??''));setMeta('meta[name="description"]',{name:'description',content:escapeHtml(rawDocDesc)});};
   const {renderStorefrontErrorHtml}=require('./error-pages');
   const fail=message=>{status=404;errorHtml=renderStorefrontErrorHtml({status:404,title:message,extraLinks:[{href:'/tin-tuc',label:'Tin tức GAERU'}]});res.set('X-Robots-Tag','noindex');};
   if(['/','/shop.html','/product.html','/support.html'].includes(req.path)){
    const products=decoratePublicProductImages(await loadProducts(pool));
    if(req.path==='/'){
     require('./brand-story').applyP185(doc,products);
     for(const cta of doc.querySelectorAll('.home-showcase-grid .home-m3-actions a.button-outline[href^="/san-pham/"]')){
      const slug=decodeURIComponent((cta.getAttribute('href')||'').split('/').pop().split('?')[0]);
      const prod=products.find(item=>item.slug===slug);
      const available=Boolean(prod&&(prod.variants||[]).some(v=>v.active&&v.stockQuantity>0));
      cta.textContent=available?'Mua':'Xem chi tiết';
      if(prod)cta.setAttribute('aria-label',available?'Mua '+prod.name:'Xem chi tiết '+prod.name+' (Hết hàng)');
     }
    }
    const bootstrap=doc.createElement('script');bootstrap.type='application/json';bootstrap.id='store-bootstrap';bootstrap.textContent=JSON.stringify({products}).replace(/</g,'\\u003c');doc.head.append(bootstrap);
    if(req.path==='/support.html'){
     const supportNav=doc.querySelector('.support-products');
     if(supportNav&&products.length){
      supportNav.innerHTML='<h2 class="visually-hidden">Sản phẩm GAERU đang bán</h2>'+products.map((p,i)=>'<a class="support-product" href="/huong-dan/'+encodeURIComponent(p.slug)+'" data-support-searchable data-support-terms="'+escape((p.category||'')+' '+(p.descriptor||''))+'"><span class="support-product-image"><img src="'+escape(safeUrl(artwork.image(p)))+'" alt="'+escape(cleanAlt(p))+'" width="240" height="200" decoding="async"'+(i===0?' fetchpriority="high"':'')+'></span><span class="support-product-name">'+escape(p.name)+'</span><span class="support-product-link">Hướng dẫn sử dụng <span aria-hidden="true">›</span></span></a>').join('');
     }
    }else if(req.path==='/product.html'){
     const id=typeof req.query.id==='string'?req.query.id:'';const p=products.find(p=>p.slug===id||p.slug==='gaeru-'+id);
     if(!p)fail('Không tìm thấy sản phẩm');else if(p.slug!==id)return res.redirect(301,productUrl(p));else{
      canonical=origin+productUrl(p);const descriptor=plain(p.descriptor||'Thiết bị sáng tạo GAERU').toLocaleLowerCase('vi').replace(/\bai\b/g,'AI'),seoLabel=descriptor.charAt(0).toLocaleUpperCase('vi')+descriptor.slice(1);rawDocTitle=setSafeTitle(doc,p.name+' — '+seoLabel);setDescription(plain(p.name+'. '+seoLabel+'. Giá '+price(p)+'. Chọn phiên bản, kết nối và hướng dẫn sử dụng tại GAERU.'));socialImage=new URL(safeUrl(p.imageUrl),origin).href;doc.querySelector('#breadcrumb-product').textContent=p.name;const root=doc.querySelector('#product-detail');root.innerHTML=productBody(p,products);root.dataset.ssr='true';
      const activeVariants=p.variants.filter(v=>v.active);
      const buildOffer=(v,offerUrl)=>({'@type':'Offer',sku:v.sku,name:resolveVariantDisplayName(v),url:offerUrl,priceCurrency:'VND',price:v.priceVnd,availability:'https://schema.org/'+(v.stockQuantity>0?'InStock':'OutOfStock'),...(v.promotion?.endsAt?{priceValidUntil:new Date(v.promotion.endsAt).toISOString()}:{})});
      if(activeVariants.length>1){
       const variantImage=v=>new URL(safeUrl(artwork.variantImage?.(p,v)?.url||v.imageUrl||p.imageUrl),origin).href;
       structured={
        '@context':'https://schema.org',
        '@type':'ProductGroup',
        productGroupID:p.slug,
        name:p.name,
        description:plain(p.description),
        image:[socialImage],
        url:canonical,
        brand:{'@type':'Brand',name:'GAERU'},
        variesBy:['https://schema.org/model'],
        hasVariant:activeVariants.map(v=>{
         const vName=resolveVariantDisplayName(v);
         const vUrl=canonical+'?sku='+encodeURIComponent(v.sku);
         return {
          '@type':'Product',
          sku:v.sku,
          name:p.name+(vName?' — '+vName:''),
          description:plain(p.cardSummary||p.descriptor||p.description),
          image:[variantImage(v)],
          url:vUrl,
          brand:{'@type':'Brand',name:'GAERU'},
          offers:buildOffer(v,vUrl)
         };
        })
       };
      }else{
       structured={'@context':'https://schema.org','@type':'Product',...(activeVariants[0]?.sku?{sku:activeVariants[0].sku}:{}),name:p.name,description:plain(p.description),image:[socialImage],url:canonical,brand:{'@type':'Brand',name:'GAERU'},offers:activeVariants.map(v=>buildOffer(v,canonical))};
      }
     }
    }else{
     rawDocTitle=setSafeTitle(doc,req.path==='/'?'GAERU — Micro không dây, gimbal theo dõi và thiết bị sáng tạo':'Cửa hàng GAERU — Micro không dây, gimbal và phụ kiện');setDescription(req.path==='/'?'Khám phá micro không dây GAERU K9, M3, G1 ULTRA và gimbal P01. Xem giá, phiên bản, hướng dẫn sử dụng và dịch vụ GAERU Care+.':'Mua micro không dây GAERU và gimbal theo dõi P01. So sánh giá, cổng kết nối, số lượng mic và tình trạng hàng để chọn thiết bị phù hợp.');
     let shown=products;if(req.path==='/shop.html'){
      const category=typeof req.query.category==='string'?req.query.category:'';if(['audio','video','accessory'].includes(category))shown=shown.filter(p=>p.category===category||(category==='video'&&p.slug==='gaeru-p185'));
      const q=typeof req.query.q==='string'?req.query.q.trim().slice(0,120).toLocaleLowerCase('vi'):'';if(q)shown=shown.filter(p=>(p.name+' '+p.descriptor+' '+p.description+' '+p.variants.map(v=>v.sku+' '+v.name).join(' ')).toLocaleLowerCase('vi').includes(q));
      const nav=doc.querySelector('[data-store-products]');if(nav)nav.innerHTML=products.map(p=>'<a class="store-category" href="'+productUrl(p)+'"><span class="category-art"><img src="'+escape(safeUrl(artwork.image(p)))+'" alt="" width="144" height="120" decoding="async"></span><span>'+escape(p.name)+'</span></a>').join('');doc.querySelector('#catalog-count').textContent=shown.length+' sản phẩm';
     }
     const root=doc.querySelector(req.path==='/'?'.product-grid':'#catalog-grid');root.innerHTML=shown.map((p,i)=>productCard(p,req.path==='/',i)).join('')||'<p>Chưa có sản phẩm phù hợp.</p>';root.dataset.ssr='true';structured={'@context':'https://schema.org','@type':'ItemList',itemListElement:shown.map((p,index)=>({'@type':'ListItem',position:index+1,name:p.name,url:origin+productUrl(p)}))};
    }
   }
   if(req.path==='/story.html'){const products=decoratePublicProductImages(await loadProducts(pool));doc.querySelector('main').innerHTML=require('./brand-story').storyMarkup(products);rawDocTitle=setSafeTitle(doc,'Câu chuyện GAERU — Thiết bị cho cách bạn sáng tạo');}
   if(['/','/news.html'].includes(req.path)){
    const page=req.path==='/news.html'?Number(req.query.page||1):1;if(!Number.isInteger(page)||page<1||page>10000)return res.status(400).set('Cache-Control','no-store').set('X-Robots-Tag','noindex').type('html').send(renderStorefrontErrorHtml({status:400,title:'Trang không hợp lệ',message:'Số trang tin tức bạn yêu cầu không hợp lệ. Vui lòng quay lại trang Tin tức GAERU.',extraLinks:[{href:'/tin-tuc',label:'Tin tức GAERU'}]}));
    const rows=(await pool.query(`SELECT ${postCardFields} FROM news_posts WHERE status='published' ORDER BY published_at DESC,id LIMIT 13 OFFSET $1`,[(page-1)*12])).rows,more=rows.length>12,posts=rows.slice(0,12);
    if(page>1&&!posts.length)fail('Không tìm thấy trang tin');else{const root=doc.querySelector(req.path==='/'?'[data-news-strip]':'[data-news-list]');root.innerHTML=newsCards(posts,false,{allLazy:req.path==='/'});root.dataset.ssr='true';root.dataset.ssrPage=page;root.dataset.hasMore=String(more);doc.querySelector('[data-news-status]').textContent=posts.length?'':'Các bài viết mới sẽ xuất hiện tại đây.';if(req.path==='/news.html'){canonical=origin+'/news.html'+(page>1?'?page='+page:'');if(page>1)rawDocTitle=setSafeTitle(doc,'Tin tức · Trang '+page+' — GAERU');const nav=doc.createElement('nav');nav.setAttribute('aria-label','Phân trang tin tức');nav.setAttribute('data-ssr-pagination','');nav.innerHTML=(page>1?'<a href="/news.html'+(page>2?'?page='+(page-1):'')+'">← Trang trước</a> ':'')+(more?'<a href="/news.html?page='+(page+1)+'">Trang tiếp →</a>':'');root.after(nav);}}
   }
   if(req.path==='/news-article.html'){
    doc.querySelector('script[src*="news-guide.js"]')?.remove();
    const slug=typeof req.query.slug==='string'?req.query.slug:'';const p=/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)&&slug.length<=120?(await pool.query(`SELECT ${postFields} FROM news_posts WHERE slug=$1 AND status='published'`,[slug])).rows[0]:null;
    if(!p)fail('Không tìm thấy bài viết');else{const liveProducts=await loadProducts(pool).catch(()=>[]);p.title=normalizeBrandText(p.title);p.excerpt=normalizeBrandText(p.excerpt);p.body=normalizeBrandText(p.body);p.imageAlt=normalizeBrandText(p.imageAlt);canonical=origin+postUrl(p);socialImage=origin+'/api/news-images/'+p.coverId;rawDocTitle=setSafeTitle(doc,p.title+' — GAERU');setDescription(p.excerpt);let keyword='';if(slug.includes('tiktok'))keyword='%tiktok%';else if(slug.includes('video-marketing')||slug.includes('storytelling')||slug.includes('trieu-view')||slug.includes('phong-cach'))keyword='%video%';else if(slug.includes('k9'))keyword='%k9%';else if(slug.includes('m3'))keyword='%m3%';else if(slug.includes('p01'))keyword='%p01%';else if(slug.includes('p185'))keyword='%p185%';else if(slug.includes('affiliate')||slug.includes('hoa-hong')||slug.includes('doi-tac'))keyword='%affiliate%';else if(slug.includes('ky-nang')||slug.includes('thiet-bi')||slug.includes('gimbal')||slug.includes('anh-sang'))keyword='%ky-nang%';else if(slug.includes('tap-am')||slug.includes('tieng-on')||slug.includes('khu-on')||slug.includes('loc-am')||slug.includes('dsp')||slug.includes('deadcat')||slug.includes('chong-on'))keyword='noise';let relatedRows=[];if(keyword==='noise'){relatedRows=(await pool.query(`SELECT ${postCardFields} FROM news_posts WHERE status='published' AND slug<>$1 AND (slug LIKE '%tap-am%' OR slug LIKE '%tieng-on%' OR slug LIKE '%chong-on%' OR slug LIKE '%deadcat%' OR slug LIKE '%dsp%') ORDER BY published_at DESC,id LIMIT 3`,[slug])).rows;}else if(keyword){relatedRows=(await pool.query(`SELECT ${postCardFields} FROM news_posts WHERE status='published' AND slug<>$1 AND (slug LIKE $2 OR title ILIKE $2) ORDER BY published_at DESC,id LIMIT 3`,[slug,keyword])).rows;}if(relatedRows.length<3){const excludeSlugs=[slug,...relatedRows.map(r=>r.slug)];const fillers=(await pool.query(`SELECT ${postCardFields} FROM news_posts WHERE status='published' AND slug NOT IN (${excludeSlugs.map((_,i)=>`$${i+1}`).join(',')}) ORDER BY published_at DESC,id LIMIT ${3-relatedRows.length}`,excludeSlugs)).rows;relatedRows=[...relatedRows,...fillers];}const root=doc.querySelector('[data-news-article]');root.innerHTML=articleBody(p,relatedRows,liveProducts);root.dataset.ssr='true';structured={'@context':'https://schema.org','@type':'NewsArticle',headline:p.title,description:p.excerpt,image:[origin+'/api/news-images/'+p.coverId],datePublished:new Date(p.publishedAt).toISOString(),dateModified:new Date(p.updatedAt).toISOString(),mainEntityOfPage:canonical,author:{'@type':'Organization',name:'GAERU'},publisher:{'@type':'Organization',name:'GAERU'}};}
   }
   if(status===200){canonical=new URL(require('../clean-urls').clean(canonical,origin),origin).href;doc.head.querySelectorAll('link[rel="canonical"]').forEach(n=>n.remove());setMeta('link[rel="canonical"]',{rel:'canonical',href:canonical});setMeta('meta[property="og:url"]',{property:'og:url',content:canonical});setMeta('meta[property="og:title"]',{property:'og:title',content:escapeHtml(rawDocTitle)});if(doc.head.querySelector('meta[name="description"]'))setDescription(rawDocDesc);setMeta('meta[property="og:description"]',{property:'og:description',content:escapeHtml(rawDocDesc)});setMeta('meta[property="og:image"]',{property:'og:image',content:socialImage});setMeta('meta[property="og:locale"]',{property:'og:locale',content:'vi_VN'});setMeta('meta[name="twitter:card"]',{name:'twitter:card',content:'summary_large_image'});setMeta('meta[name="twitter:title"]',{name:'twitter:title',content:escapeHtml(rawDocTitle)});setMeta('meta[name="twitter:description"]',{name:'twitter:description',content:escapeHtml(rawDocDesc)});setMeta('meta[name="twitter:image"]',{name:'twitter:image',content:socialImage});}
   if(structured){const script=doc.createElement('script');script.type='application/ld+json';script.textContent=JSON.stringify(structured).replace(/</g,'\\u003c');doc.head.append(script);}
   for(const a of doc.querySelectorAll('a[href="index.html"],a[href="/index.html"]'))a.setAttribute('href','/');
   if(status!==200&&errorHtml)return res.status(status).type('html').send(normalizeBrandText(errorHtml));
   res.status(status).type('html').send(normalizeBrandText('<!doctype html>'+doc.documentElement.outerHTML));
  }catch(error){console.error('Public SSR temporarily unavailable',{name:error.name||'Error',code:error.code||'INTERNAL_ERROR'});res.set('Cache-Control','no-store').set('Retry-After','60').set('X-Robots-Tag','noindex').status(503).type('html').send(require('./error-pages').renderStorefrontErrorHtml({status:503,title:'Tạm thời chưa tải được nội dung',message:'Hệ thống đang bận hoặc đang đồng bộ dữ liệu. Vui lòng thử lại sau hoặc gọi GAERU 082 919 1080 để được tư vấn.'}));}
 });return router;
}
module.exports={createSeoPages,productBody,newsCards,articleBody,productCard,matchArticleProduct,renderArticleProductRecommendation};
