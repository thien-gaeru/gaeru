(function(root,factory){const api=factory();if(typeof module==='object'&&module.exports)module.exports=api;else root.GAERUDescription=api;})(typeof window==='object'?window:globalThis,function(){
const editorialProducts=new Map([
  ['gaeru-p01','GAERU P01'],
  ['gaeru-g1-ultra','GAERU G1 ULTRA']
]);
// Confirmed by GAERU for every currently sold version of these models.
const productOrigins = new Map([['gaeru-k9', 'Trung Quốc'], ['gaeru-p185', 'Trung Quốc']]);
function warrantyNotice(product) {
  const months = product.warrantyMonths;
  if (months !== 0 && months !== 12) return '<p class="product-policy"><a href="/chinh-sach/giao-hang-doi-tra#bao-hanh">Xem chính sách bảo hành và đổi, trả theo nhóm hàng</a></p>';
  const coverage = months === 12
    ? 'Thiết bị được bảo hành 12 tháng đối với lỗi kỹ thuật từ nhà sản xuất.'
    : 'Phụ kiện này nằm ngoài chương trình bảo hành 12 tháng.';
  return '<p class="product-policy">' + coverage + ' <a href="/chinh-sach/giao-hang-doi-tra#doi-tra">Gửi yêu cầu đổi, trả trong 7 ngày kể từ khi ký nhận nếu hàng lỗi, giao sai, giao thiếu hoặc hư hỏng do vận chuyển.</a></p>';
}
function informationHeader(slug){
  const name=editorialProducts.get(slug);
  return name ? '<header><p class="eyebrow">TÌM HIỂU SẢN PHẨM</p><h2>'+name+'. <span>Chi tiết cho lựa chọn của bạn.</span></h2></header>' : '';
}
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const inline=text=>esc(text).replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>');const paragraphs=text=>String(text||'').split(/\n\s*\n/).map(s=>s.trim()).filter(Boolean);const sameMedia=(a,b)=>{if(!Array.isArray(a)||!Array.isArray(b)||a.length!==b.length)return false;return a.every((item,i)=>{const o=b[i];return item&&o&&item.type===o.type&&item.url===o.url&&item.alt===o.alt&&(item.caption||'')===(o.caption||'')&&(item.afterParagraph??null)===(o.afterParagraph??null);});};function render(product){
const origin = productOrigins.get(product.slug);
const originRow = origin ? '<div><dt>Xuất xứ</dt><dd>' + esc(origin) + '</dd></div>' : '';
const editorial=typeof module==='object'&&module.exports?require('./product-stories'):window.GAERUProductStories;const art=typeof module==='object'&&module.exports?require('./product-art'):(typeof window==='object'?window.GAERUProductArtwork:null);const prepared=editorial?.render(product, originRow);if(prepared)return prepared;if(product.slug==='gaeru-m3'){const story=typeof module==='object'&&module.exports?require('./m3-description'):window.renderM3,defaults=story.content();if((!product.descriptionMedia?.length&&story.isLegacyDescription(product.description))||(product.description===defaults.description&&sameMedia(product.descriptionMedia,defaults.descriptionMedia)))return story();}if(product.slug==='gaeru-k9'){const story=typeof module==='object'&&module.exports?require('./k9-description'):window.renderK9,defaults=story?.content?.();if(defaults&&product.description===defaults.description)return story(originRow);}const parts=paragraphs(product.description),media=product.descriptionMedia||[];function at(index){return media.filter(m=>{const position=m.afterParagraph==null?parts.length:Math.min(parts.length,m.afterParagraph);return position===index;}).map(m=>{const attrs=m.type==='image'?(art?.attributes?.(m.url)||''):'';const imgHtml=m.type==='image'?`<img loading="lazy" decoding="async" src="${esc(m.url)}"${attrs?' '+attrs:''} alt="${esc(m.alt)}">`:'';return `<figure class="description-figure">${m.type==='image'?(art?.picture?.(imgHtml,m.url)||imgHtml):`<video controls playsinline preload="metadata" src="${esc(m.url)}" aria-label="${esc(m.alt)}"></video>`}${m.caption?`<figcaption>${esc(m.caption)}</figcaption>`:''}</figure>`;}).join('');}if(editorialProducts.has(product.slug)){
 const chapters=parts.map((part,i)=>{const [title,...copy]=part.split('\n');const text=copy.join('\n');if(title==='Thông số và thông tin sản phẩm')return `<details class="product-story-specs"><summary id="product-specs">${inline(title)}</summary><div>${inline(text).replace(/\n/g,'<br>')}</div>${at(i+1)}</details>`;return `<section class="product-story-chapter ${i===0?'product-story-intro':''}"><div class="product-story-copy"><h3>${inline(title)}</h3>${text?`<p>${inline(text).replace(/\n/g,'<br>')}</p>`:''}</div><div class="product-story-art">${at(i+1)}</div></section>`;}).join('');
 return '<div class="product-description-media product-editorial-story">'+at(0)+chapters+'</div>';
 }
 const firstSpecs = parts.findIndex(part => part.toLowerCase().startsWith('thông số'));
 const originSection = originRow && firstSpecs === -1
   ? '<section class="product-feature-specs" id="product-specs"><h3>Thông số sản phẩm</h3><dl>' + originRow + '</dl></section>'
   : '';
 return '<div class="product-description-media">'+at(0)+parts.map((part,i)=>{const isSpecs=i===firstSpecs;return '<p class="detail-description'+(isSpecs?' product-feature-specs':'')+'"'+(isSpecs?' id="product-specs"':'')+'>'+inline(part)+(isSpecs&&origin ? '<br><strong>Xuất xứ:</strong> '+esc(origin) : '')+'</p>'+at(i+1);}).join('')+originSection+'</div>';}return{render,paragraphs,informationHeader,warrantyNotice};});
