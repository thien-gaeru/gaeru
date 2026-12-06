(function(root,factory){const api=factory(typeof module==='object'&&module.exports?require('./responsive-images.json'):JSON.parse(root.document?.getElementById('responsive-artwork')?.textContent||'{}'));if(typeof module==='object'&&module.exports)module.exports=api;else root.GAERUProductArtwork=api;})(typeof window==='object'?window:globalThis,function(variants){
 const curated={'gaeru-p185':'/assets/products/p185-cutout-1cc9dfde9fa3.webp','gaeru-m3':'/assets/products/m3-home-cutout.webp','gaeru-k9':'/assets/products/k9.webp','gaeru-p01':'/assets/products/p01.webp','gaeru-g1-ultra':'/assets/products/g1-ultra-874bf1d3db77.webp'};
 function image(product){return curated[product.slug]||product.imageUrl||'/assets/brand/gaeru-logo.webp';}
 function variantImage(product,variant){
  const fallback={url:variant?.imageUrl||product.imageUrl,micCount:null};
  if(!['gaeru-k9','k9'].includes(product.slug))return fallback;
  const labels=[...Object.values(variant?.options||{}),variant?.name||''];
  for(const label of labels){const match=String(label).match(/(?:^|\s)([12])\s*(?:micro|mic)(?=\s|$|[-·])/iu);if(match)return {url:curated['gaeru-k9'],micCount:Number(match[1])};}
  return fallback;
 }
 const normalizeArtKey=value=>String(value||'').replace(/^https?:\/\/(?:www\.)?gaeru\.com(?=\/)/i,'').replace(/^assets\//,'/assets/').split(/[?#]/)[0];
 function explicitSkuImage(product,variant){
  const raw=typeof variant?.imageUrl==='string'?variant.imageUrl.trim():'';
  if(!raw)return '';
  const k=normalizeArtKey(raw);
  if(!k||k==='/assets/brand/gaeru-logo.webp')return '';
  const inherited=new Set([product?.imageUrl,curated[product?.slug]].filter(Boolean).map(normalizeArtKey));
  return inherited.has(k)?'':raw;
 }
 function stageImage(product,variant,{preferredGroup='',preferredValue=''}={}){
  if(!product)return {url:'/assets/brand/gaeru-logo.webp',source:'placeholder',micCount:null};
  const skuUrl=explicitSkuImage(product,variant);
  if(skuUrl)return {url:skuUrl,source:'sku',micCount:null};
  if(preferredGroup&&preferredValue){
   const prefUrl=optionImage(product,preferredGroup,preferredValue);
   if(prefUrl)return {url:prefUrl,source:'option',micCount:null};
  }
  if(variant?.options){
   for(const g of product.optionGroups||[]){
    const val=variant.options[g.name];
    if(!val)continue;
    const optUrl=optionImage(product,g.name,val);
    if(optUrl)return {url:optUrl,source:'option',micCount:null};
   }
  }
  if(variant){
   const vi=variantImage(product,variant);
   if(vi?.url)return {url:vi.url,source:vi.micCount?'k9-default':'variant-default',micCount:vi.micCount??null};
  }
  return {url:product.imageUrl||image(product),source:'product-default',micCount:null};
 }
 function orderImages(product,variant){
  const artwork=variantImage(product,variant);
  const main={url:artwork.micCount===1||artwork.micCount===2?artwork.url:(product.imageUrl||image(product)),micCount:artwork.micCount};
  if(main.url==='/assets/brand/gaeru-logo.webp'&&variant?.imageUrl)main.url=variant.imageUrl;
  const key=value=>String(value||'').replace(/^https?:\/\/(?:www\.)?gaeru\.com(?=\/)/i,'').replace(/^assets\//,'/assets/').split(/[?#]/)[0];
  const seen=new Set([main.url,product.imageUrl].filter(Boolean).map(key)),selected=[];
  const add=(url,details)=>{if(typeof url!=='string'||!url||seen.has(key(url)))return;seen.add(key(url));selected.push({url,...details});};
  for(const g of product.optionGroups||[]){
   const value=variant?.options?.[g.name];
   const url=optionImage(product,g.name,value);
   if(url)add(url,{kind:'option',group:g.name,value});
  }
  add(variant?.imageUrl,{kind:'variant'});
  return {main,selected};
 }
 function optionImage(product,name,value){
  const g=(product.optionGroups||[]).find(group=>group.name===name);
  return g&&Array.isArray(g.values)&&g.values.includes(value)&&g.images&&Object.hasOwn(g.images,value)&&typeof g.images[value]==='string'?g.images[value]:'';
 }
 const escapeAttribute=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const isCatalogImageUrl=url=>typeof url==='string'&&/^\/api\/catalog-images\/[0-9a-f-]{36}(?:\?v=[a-zA-Z0-9-]+)?$/.test(url);
 function thumbSrc(url){if(isCatalogImageUrl(url))return url+(url.includes('?')?'&':'?')+'w=160&format=webp';const rows=variants[url];if(rows&&rows[0]?.url)return rows[0].url+'?format=webp';return url;}
 const sizeFor=hero=>hero==='choice'?'40px':(hero==='thumb'?'74px':(hero?'(max-width: 760px) calc(100vw - 40px), (max-width: 1120px) 640px, 900px':'(max-width: 760px) calc(100vw - 40px), (max-width: 1120px) 460px, 560px'));
 function sourceSet(url,hero=false){const small=hero==='thumb'||hero==='choice';const rows=variants[url];if(rows)return (small?rows.slice(0,1):rows).map(v=>v.url+'?format=webp '+v.width+'w').join(', ')+(small?'':', '+url+'?format=webp '+rows[0].sourceWidth+'w');if(/^\/assets\/products\/m3-description\/(?:1|2|3|4|6|7|8|9|10|11|12)\.webp$/.test(url))return [480,800].map(w=>url+'?w='+w+'&format=webp '+w+'w').join(', ')+', '+url+'?format=webp 842w';if(isCatalogImageUrl(url))return (small?[160]:[480,800,1200,1600]).map(w=>url+(url.includes('?')?'&':'?')+(w===160?'w=160&format=webp':'format=webp&w='+w)+' '+w+'w').join(', ');return '';}
 function avifSourceSet(url,hero=false){const small=hero==='thumb'||hero==='choice';const rows=variants[url];if(rows)return [...(small?rows.slice(0,1):rows).filter(v=>v.avifUrl).map(v=>v.avifUrl+' '+v.width+'w'),...(small?[]:[url.replace(/\.webp$/i,'.avif')+' '+rows[0].sourceWidth+'w'])].join(', ');if(/^\/assets\/products\/m3-description\/(?:1|2|3|4|6|7|8|9|10|11|12)\.webp$/.test(url)){const base=url.slice(0,-5);return [480,800].map(w=>base+'-w'+w+'.avif '+w+'w').concat(base+'.avif 842w').join(', ');}if(isCatalogImageUrl(url))return hero==='choice'?'':(small?[160]:[480,800,1200,1600]).map(w=>url+(url.includes('?')?'&':'?')+(w===160?'w=160&format=avif':'format=avif&w='+w)+' '+w+'w').join(', ');if(/^\/assets\/(?:products|news|brand)\/[a-zA-Z0-9/_-]+\.webp$/i.test(url))return url.slice(0,-5)+'.avif';return '';}
 function attributes(url,hero=false){const srcset=sourceSet(url,hero);if(!srcset)return '';return 'srcset="'+escapeAttribute(srcset)+'" sizes="'+sizeFor(hero)+'"';}
 function picture(imgHtml,url,hero=false){const avif=avifSourceSet(url,hero);if(!avif)return imgHtml;const sizesAttr=sourceSet(url,hero)?' sizes="'+sizeFor(hero)+'"':'';return '<picture><source type="image/avif" srcset="'+escapeAttribute(avif)+'"'+sizesAttr+'>'+imgHtml+'</picture>';}
 function updateImage(img,url,{micCount=null}={}){if(!img)return;if(micCount===1||micCount===2)img.dataset.k9MicCount=String(micCount);else delete img.dataset.k9MicCount;const srcset=sourceSet(url),avif=avifSourceSet(url),pic=img.parentElement?.tagName==='PICTURE'?img.parentElement:null;let avifSource=pic?.querySelector('source[type="image/avif"]')||null;if(srcset){img.setAttribute('srcset',srcset);if(!img.hasAttribute('sizes'))img.setAttribute('sizes',sizeFor(true));}else{img.removeAttribute('srcset');img.removeAttribute('sizes');}if(avif&&pic){if(!avifSource){avifSource=img.ownerDocument.createElement('source');avifSource.setAttribute('type','image/avif');pic.insertBefore(avifSource,img);}avifSource.setAttribute('srcset',avif);if(srcset)avifSource.setAttribute('sizes',img.getAttribute('sizes')||sizeFor(true));else avifSource.removeAttribute('sizes');}else if(avifSource){avifSource.remove();}img.src=url;}
 function mountStory(win=window){const doc=win.document,root=doc.querySelector('[data-audio-art]');if(!root||root.dataset.mounted)return;root.dataset.mounted='true';const img=root.querySelector('img'),button=root.querySelector('button'),motion=win.matchMedia('(prefers-reduced-motion: reduce)');let timer=null,visible=false,paused=false,index=0;const frames=[['/assets/products/k9.webp','Micro GAERU K9'],['/assets/products/m3-home-cutout.webp','Bộ micro GAERU M3 cùng hộp sạc']];
 function paint(){updateImage(img,frames[index][0]);img.alt=frames[index][1];button.textContent=paused?'▶':'Ⅱ';button.setAttribute('aria-pressed',String(paused));button.setAttribute('aria-label',paused?'Tiếp tục đổi ảnh sản phẩm':'Tạm dừng đổi ảnh sản phẩm');button.hidden=motion.matches;}
 function sync(){if(motion.matches){index=0;paint();}const run=visible&&!paused&&!motion.matches&&!doc.hidden;if(!run&&timer!==null){win.clearInterval(timer);timer=null;}if(run&&timer===null)timer=win.setInterval(()=>{index=(index+1)%frames.length;paint();},4200);}
 const observer=win.IntersectionObserver?new win.IntersectionObserver(rows=>{visible=rows.some(r=>r.isIntersecting);sync();},{threshold:.15}):null;observer?.observe(root);button.addEventListener('click',()=>{paused=!paused;paint();sync();});doc.addEventListener('visibilitychange',sync);motion.addEventListener?.('change',sync);paint();return {destroy(){if(timer!==null)win.clearInterval(timer);observer?.disconnect();doc.removeEventListener('visibilitychange',sync);motion.removeEventListener?.('change',sync);delete root.dataset.mounted;}};
 }
 return {image,variantImage,explicitSkuImage,stageImage,orderImages,optionImage,thumbSrc,mountStory,attributes,picture,updateImage};
});
