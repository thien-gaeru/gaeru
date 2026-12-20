if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.head && !window.GAERUAnalytics && !document.querySelector?.('script[src*="google-analytics.js"]')) {
  const gaScript = document.createElement('script');
  gaScript.src = '/google-analytics.js';
  gaScript.defer = true;
  document.head.appendChild(gaScript);
}

const headerRoot = document.querySelector("#site-header");
const footerRoot = document.querySelector("#site-footer");
const escapeShellHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));
const anonymousEmptyCartMarkup = `
  <div class="mini-cart-empty">
    <p class="cart-signin-message"><a href="/tai-khoan">Đăng nhập</a> để xem tài khoản và đơn hàng của bạn.</p>
    <nav class="cart-profile-links" aria-label="Hồ sơ của bạn">
      <h3>Hồ sơ của bạn</h3>
      <a href="/tai-khoan#customer-orders"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4.3 7.6 7.7 4.3 7.7-4.3M12 12v9M8 5.3l8 4.5"/></svg><span>Đơn hàng</span></a>
      <a href="/cua-hang?saved=1"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12v17l-6-4-6 4v-17Z"/></svg><span>Mục đã lưu</span></a>
      <a href="/tai-khoan#register"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6.8 18a5.7 5.7 0 0 1 10.4 0"/></svg><span>Tạo tài khoản</span></a>
    </nav>
  </div>`;

Object.defineProperty(window,'GAERUEmptyCartMarkup',{get(){const customer=window.GAERUCustomerSession?.customer;if(!customer)return anonymousEmptyCartMarkup;return `<div class="mini-cart-empty"><p class="cart-signin-message">Xin chào, <a href="/tai-khoan">${escapeShellHtml(customer.fullName)}</a>.</p><nav class="cart-profile-links" aria-label="Hồ sơ của bạn"><h3>Hồ sơ của bạn</h3><a href="account.html#customer-orders">Đơn hàng của bạn</a><a href="/tai-khoan">Tài khoản & địa chỉ</a><a href="/care">GAERU Care+</a></nav></div>`;}});
document.addEventListener('gaeru:customer-updated',()=>{claimDeviceCartForSession();const root=document.querySelector('[data-mini-cart]');if(root?.querySelector('.mini-cart-empty'))root.innerHTML=window.GAERUEmptyCartMarkup;});

// Isolate the guest's device entries as soon as login resolves, including on
// the account page where the commerce bundle is not loaded.
window.GAERUDeviceCart=Object.freeze({
  claim(owner) {
    if(!owner || owner==="guest") return;
    const oldKey="gaeru-store-cart-v2",prefix="gaeru-store-cart-v3:";
    const legacy=localStorage.getItem(oldKey);
    if(legacy) {
      localStorage.setItem(prefix+owner+":legacy",legacy);
      localStorage.removeItem(oldKey);
    }
    const guestKeys=[];
    for(let i=0;i<localStorage.length;i++){
      const key=localStorage.key(i);
      if(key?.startsWith(prefix+"guest:op:")) guestKeys.push(key);
    }
    for(const key of guestKeys){
      const value=localStorage.getItem(key);
      if(value!==null){localStorage.setItem(prefix+owner+":"+key.slice(prefix.length),value);localStorage.removeItem(key);}
    }
  }
});
const claimDeviceCartForSession=()=>{
  try {window.GAERUDeviceCart.claim(window.GAERUCustomerSession?.customer?.id);} catch {}
};

claimDeviceCartForSession();

if (headerRoot) {
  headerRoot.innerHTML = `
    <header class="site-header">
      <div class="nav-wrap">
        <a class="wordmark" href="/" aria-label="GAERU — Trang chủ"><span class="brand-window"><picture><source srcset="/assets/brand/gaeru-logo.avif" type="image/avif"><source srcset="/assets/brand/gaeru-logo.webp?format=webp" type="image/webp"><img class="brand-logo" src="/assets/brand/gaeru-logo.png" alt="GAERU" width="375" height="375" decoding="async"></picture></span></a>
        <button class="menu-toggle icon-button" type="button" aria-expanded="false" aria-controls="menu-panel" aria-label="Mở menu" data-open-label="Mở menu" data-close-label="Đóng menu">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path class="menu-icon-top" d="M4 8h16"/><path class="menu-icon-bottom" d="M4 16h16"/></svg>
        </button>
        <nav class="primary-nav" aria-label="Điều hướng chính">
          <button class="menu-nav-trigger" type="button" aria-expanded="false" aria-controls="menu-panel" style="display:inline-flex;align-items:center;gap:4px">Sản phẩm <span aria-hidden="true"><svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m2.5 4.5 3.5 3.5 3.5-3.5"/></svg></span></button>
          <a href="/cau-chuyen">Câu chuyện</a>
          <a href="/care">GAERU Care+</a>
          <a href="/ho-tro">Hỗ trợ</a>
        </nav>
        <div class="nav-actions">
          <button class="search-toggle icon-button" type="button" aria-label="Tìm kiếm" aria-expanded="false" aria-controls="search-panel">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="5.4"/><path d="m14 14 5.5 5.5"/></svg>
          </button>
          <button class="icon-button bag-link" type="button" aria-label="Giỏ hàng, 0 sản phẩm" aria-expanded="false" aria-controls="cart-panel">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 8h14l1 13H4L5 8Z"/><path d="M8 8V6a4 4 0 0 1 8 0v2"/></svg>
            <span class="cart-count" hidden>0</span>
          </button>
          <a class="account-link" href="/tai-khoan">Tài khoản</a>
        </div>
      </div>
    </header>`;
  headerRoot.insertAdjacentHTML("beforeend", `
    <button class="panel-scrim" type="button" aria-label="Đóng bảng điều hướng" hidden></button>
    <section class="nav-panel menu-panel" id="menu-panel" role="dialog" aria-modal="true" aria-labelledby="menu-title" hidden>
      <div class="panel-inner menu-inner">
        <button class="panel-close menu-panel-close" type="button" aria-label="Đóng menu">×</button>
        <nav class="menu-link-list" aria-label="Danh mục GAERU">
          <a class="menu-store-link" id="menu-title" href="/cua-hang">Cửa hàng <span aria-hidden="true">›</span></a>
          <div data-menu-products aria-live="polite"></div><p data-menu-products-status role="status" hidden></p>
          <a class="mobile-menu-link" href="/ho-tro">Hỗ trợ</a>
          <a class="mobile-menu-link" href="/care">GAERU Care+</a>
          <a class="mobile-menu-link" href="account.html">Tài khoản</a>
        </nav>
      </div>
    </section>
    <section class="nav-panel search-panel" id="search-panel" aria-labelledby="search-title" data-close-label="Đóng tìm kiếm" hidden>
      <div class="panel-inner search-inner">
        <form class="search-form" action="/cua-hang" method="get" role="search">
          <label class="visually-hidden" for="search-query">Tìm sản phẩm GAERU</label>
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg>
          <input id="search-query" type="search" name="q" placeholder="Tìm kiếm" autocomplete="off" aria-controls="search-results">
        </form>
        <div class="search-suggestions">
          <h2 id="search-title">Liên kết nhanh</h2>
          <div class="search-quicklinks" data-search-quicklinks>
            <a href="/cua-hang">Mua sắm trực tuyến</a>
            <a href="/cua-hang?category=accessory">Phụ kiện</a>
            <a href="/cua-hang?q=GAERU%20K9">GAERU K9</a>
            <a href="/cua-hang?q=micro%20kh%C3%B4ng%20d%C3%A2y">Micro không dây</a>
            <a href="/ho-tro">Hỗ trợ GAERU</a>
          </div>
          <div class="search-results" id="search-results" aria-live="polite"></div>
        </div>
      </div>
    </section>
    <section class="nav-panel cart-panel" id="cart-panel" aria-labelledby="cart-panel-title" data-close-label="Đóng giỏ hàng" hidden>
      <div class="panel-inner cart-panel-inner">
        <div class="cart-panel-heading is-empty"><h2 id="cart-panel-title">Giỏ hàng của bạn trống.</h2><span class="cart-panel-count" data-cart-panel-count hidden>0 sản phẩm</span></div>
        <div class="mini-cart-content" data-mini-cart aria-live="polite"></div>
        <div class="mini-cart-footer" data-mini-cart-footer hidden>
          <p class="mini-cart-total"><span>Tạm tính</span><strong data-mini-cart-total></strong></p>
          <a class="button button-blue" href="/gio-hang">Xem giỏ hàng</a>
          <a class="mini-checkout" href="/thanh-toan">Tiến hành thanh toán <span aria-hidden="true">›</span></a>
        </div>
      </div>
    </section>`);
  headerRoot.querySelector("[data-mini-cart]").innerHTML = window.GAERUEmptyCartMarkup;
  const syncFallbackCartBadge = () => {
    if (window.GAERUStore) return;
    try {
      const owner=window.GAERUCustomerSession?.customer?.id||"guest",prefix="gaeru-store-cart-v3:"+owner;
      const parsed=owner==="guest" ? JSON.parse(localStorage.getItem("gaeru-store-cart-v2")||"[]") : JSON.parse(localStorage.getItem(prefix+":snapshot")||"{}").items;
      const quantities=new Map((Array.isArray(parsed)?parsed:[]).map(i=>[i.variantId,i.quantity]));
      const keys=[];
      for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k?.startsWith(prefix+":op:")) keys.push(k);}
      const operations=keys.map(k=>JSON.parse(localStorage.getItem(k)||"{}"))
        .sort((a,b)=>String(a.order).localeCompare(String(b.order)) || String(a.id).localeCompare(String(b.id)));
      for(const op of operations){
        for(const item of op.items||[]){
          const previous=quantities.get(item.variantId)||0;
          quantities.set(item.variantId,Math.min(99,Math.max(0,op.kind==="legacy"?Math.max(previous,item.quantity):previous+item.quantity)));
        }
      }
      // Before commerce.js opens, a newly claimed guest basket may still await server import.
      if(owner!=="guest"){
        const rawLegacy=JSON.parse(localStorage.getItem(prefix+":legacy")||"[]");
        const legacy=new Map((Array.isArray(rawLegacy)?rawLegacy:[]).map(i=>[i.variantId,i.quantity]));
        const guest=new Map(legacy),staged=[];
        for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k?.startsWith(prefix+":guest:op:")) staged.push(JSON.parse(localStorage.getItem(k)||"{}"));}
        staged.sort((a,b)=>String(a.order).localeCompare(String(b.order))||String(a.id).localeCompare(String(b.id)));
        for(const op of staged)for(const item of op.items||[]) guest.set(item.variantId,Math.max(0,Math.min(99,(guest.get(item.variantId)||0)+item.quantity)));
        for(const [id,q] of guest){
          const mirrored=Math.min(legacy.get(id)||0,q);
          quantities.set(id,Math.min(99,Math.max(quantities.get(id)||0,mirrored)+q-mirrored));
        }
      }
      const qty=[...quantities.values()].reduce((a,b)=>a+b,0);
      const badge = headerRoot.querySelector(".cart-count");
      const link = headerRoot.querySelector(".bag-link");
      if (badge) {
        badge.textContent = String(qty);
        badge.hidden = qty === 0;
      }
      if (link) link.setAttribute("aria-label", `Giỏ hàng, ${qty} sản phẩm`);
    } catch (_) {}
  };
  syncFallbackCartBadge();
  document.addEventListener("gaeru:cart-updated", syncFallbackCartBadge);
  document.addEventListener("gaeru:customer-updated",syncFallbackCartBadge);
  window.addEventListener("storage", (e) => {
    if (e.key === null || e.key === "gaeru-store-cart-v2" || e.key?.startsWith("gaeru-store-cart-v3:")) syncFallbackCartBadge();
  });
}

document.querySelectorAll('link[rel="stylesheet"][data-deferred-css]').forEach((link) => { const activate = () => { if (!link.hasAttribute("data-deferred-css")) return; link.media = "all"; link.removeAttribute("data-deferred-css"); }; if (link.sheet) activate(); else { link.addEventListener("load", activate, { once: true }); setTimeout(activate, 1500); } });
async function withStorefrontRequestDeadline(ms, work) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), ms);
  try {
    const result = await work(controller.signal);
    if (!controller.signal.aborted) return result;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(deadline);
  }
  throw new Error('Yêu cầu quá thời gian chờ. Vui lòng thử lại.');
}

function fetchMenuCatalog() {
  return withStorefrontRequestDeadline(8000, async signal => {
    const response = await fetch('/api/products', {cache:'no-store', signal});
    if (!response.ok) throw new Error('Catalog unavailable');
    return response.json();
  });
}

let menuProductsRequest = null;
let menuProductsFetchedAt = 0;
async function refreshMenuProducts({fresh=false}={}) {
  const target = document.querySelector('[data-menu-products]');
  const footer=document.querySelector('[data-footer-products]');
  if ((!target&&!footer) || menuProductsRequest) return menuProductsRequest;
  if (fresh && Date.now() - menuProductsFetchedAt < 60000) return;
  const status = document.querySelector('[data-menu-products-status]');
  menuProductsRequest = (async () => {
    try {
      const embedded = !fresh && document.querySelector('#store-bootstrap');
      let data;
      if (embedded) {
        data = await Promise.resolve().then(() => JSON.parse(embedded.textContent));
      } else if (!fresh && Array.isArray(window.GAERUStore?.products) && window.GAERUStore.products.length) {
        data = {products: window.GAERUStore.products};
      } else if (!fresh) {
        if (!window.__gaeruProductsPromise) {
          window.__gaeruProductsPromise = fetchMenuCatalog().catch(error => {
            delete window.__gaeruProductsPromise;
            throw error;
          });
        }
        data = await window.__gaeruProductsPromise;
      } else {
        data = await fetchMenuCatalog();
        window.__gaeruProductsPromise = Promise.resolve(data);
      }
      const {products}=data;
      if (!Array.isArray(products)) throw new Error('Invalid catalog');
      const links = products.filter(product => product.active !== false && product.slug && product.name)
        .map(product => `<a href="/san-pham/${encodeURIComponent(product.slug)}">${escapeShellHtml(product.name)}</a>`).join('');
      if (target&&target.innerHTML !== links) target.innerHTML = links;
      if (status) { status.textContent = ''; status.hidden = true; }
      if (fresh) menuProductsFetchedAt = Date.now();
      window.GAERUFooterProducts?.render(document.querySelector('[data-footer-products]'),products);
    } catch {
      if (status) {
        status.hidden = false;
        status.textContent = 'Chưa tải được danh mục. Bạn có thể mở cửa hàng.';
      }
    } finally { menuProductsRequest = null; }
  })();
  return menuProductsRequest;
}


if (footerRoot) {
  if (!footerRoot.querySelector('.site-footer')) {
    footerRoot.innerHTML = `

    <footer class="site-footer">
      <div class="footer-main">
        <div class="footer-brand">
          <a class="wordmark" href="/"><span class="brand-window"><picture><source srcset="/assets/brand/gaeru-logo.avif" type="image/avif"><source srcset="/assets/brand/gaeru-logo.webp?format=webp" type="image/webp"><img class="brand-logo" src="/assets/brand/gaeru-logo.png" alt="GAERU" width="375" height="375" loading="lazy" decoding="async"></picture></span></a>
          <p>Nhỏ gọn để bắt đầu.<br>Tự do để sáng tạo.</p>
        </div>
        <details class="footer-column" open>
          <summary>Khám phá GAERU</summary>
          <div class="footer-links" data-footer-products data-footer-signature="[[&quot;gaeru-m3&quot;,&quot;GAERU M3&quot;],[&quot;gaeru-k9&quot;,&quot;GAERU K9&quot;],[&quot;gaeru-p185&quot;,&quot;GAERU P185&quot;],[&quot;gaeru-p01&quot;,&quot;GAERU P01&quot;],[&quot;gaeru-g1-ultra&quot;,&quot;GAERU G1 ULTRA&quot;]]"><a href="/cua-hang">Cửa hàng</a><a href="/san-pham/gaeru-m3">GAERU M3</a><a href="/san-pham/gaeru-k9">GAERU K9</a><a href="/san-pham/gaeru-p185">GAERU P185</a><a href="/san-pham/gaeru-p01">GAERU P01</a><a href="/san-pham/gaeru-g1-ultra">GAERU G1 ULTRA</a></div>
        </details>
        <details class="footer-column" open>
          <summary>Hỗ trợ &amp; tài khoản</summary>
          <div class="footer-links">
            <a href="/care">GAERU Care+</a>
            <a href="/ho-tro#guide">Hướng dẫn</a>
            <a href="/ho-tro">Trung tâm hỗ trợ</a>
            <a href="/tra-cuu-don-hang">Tra cứu đơn hàng</a>
            <a href="/tai-khoan">Tài khoản</a>
          </div>
        </details>
        <details class="footer-column" open>
          <summary>Về GAERU</summary>
          <div class="footer-links">
            <a href="/cau-chuyen">Câu chuyện GAERU</a>
            <a href="/tin-tuc">Tin tức &amp; kinh nghiệm</a>
            <a href="/dang-ky-bao-hanh">Kích hoạt bảo hành</a>
          </div>
        </details>
        <div class="footer-column footer-newsletter-column">
          <span class="footer-column-heading">Bản tin GAERU</span>
          <p class="footer-newsletter-note">Cập nhật sản phẩm &amp; ưu đãi mới nhất.</p>
          <form class="footer-newsletter-compact-form" data-newsletter-form data-source="web_footer">
            <div class="footer-newsletter-field">
              <input type="email" name="email" class="footer-newsletter-compact-input" placeholder="Nhập địa chỉ email" aria-label="Địa chỉ email nhận bản tin GAERU" required maxlength="254" autocomplete="email">
              <button type="submit" class="footer-newsletter-compact-submit" aria-label="Đăng ký nhận tin">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
              </button>
            </div>
            <label class="footer-newsletter-consent">
              <input type="checkbox" name="consent" required>
              <span>Tôi đồng ý nhận email từ GAERU.</span>
            </label>
            <div class="footer-newsletter-feedback" data-newsletter-feedback role="status" aria-live="polite"></div>
          </form>
        </div>
      </div>
      <div class="footer-help">
        <p>Cần hỗ trợ? <button type="button" class="chat-product-button footer-chat-link" data-product-chat="">Chat ngay ↗</button>, email <a href="mailto:business@gaeru.com">business@gaeru.com</a> hoặc gọi <a href="tel:0829191080">082 919 1080</a>. Giờ hỗ trợ: Thứ Hai–Thứ Sáu 10:00–17:00, cuối tuần và ngày lễ 10:00–16:00.</p>
      </div>
      <div class="footer-bottom">
        <span class="footer-region">Việt Nam</span>
        <div class="footer-legal">
          <span>Bản quyền GAERU © 2026 · GAERU</span>
          <nav aria-label="Chính sách và pháp lý">
            <a href="/phap-ly">Quy chế và các chính sách hoạt động của nền tảng số</a>
            <a href="/chinh-sach/quyen-rieng-tu">Chính sách quyền riêng tư</a>
            <a href="/chinh-sach/dieu-khoan">Điều khoản sử dụng</a>
            <a href="/chinh-sach/gia">Chính sách giá</a>
            <a href="/chinh-sach/thanh-toan">Chính sách thanh toán</a>
            <a href="/chinh-sach/giao-hang-doi-tra">Bán hàng và hoàn tiền</a>
            <a href="/chinh-sach/gaeru-xu">Chính sách GAERU Xu</a>
            <a href="/khieu-nai">Giải quyết khiếu nại</a>
            <a href="/so-do-trang-web">Sơ đồ trang web</a>
          </nav>
        </div>
        <div class="footer-compliance">
          <p class="footer-business-info">
            HỘ KINH DOANH GAERU · Mã số đăng ký &amp; Mã số thuế: 036095002305 do Phòng Kinh tế UBND Xã Rạng Đông cấp ngày 05/01/2024.<br>
            Địa chỉ: Thôn 2, Xã Rạng Đông, Tỉnh Ninh Bình · Hotline: 082 919 1080 · Email: business@gaeru.com<br>
            Website bán hàng trực tiếp của HỘ KINH DOANH GAERU. Thông tin và chính sách được công bố theo Nghị định 248/2026/NĐ-CP.
          </p>
          <a class="footer-moit-badge" href="https://online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492" target="_blank" rel="noopener noreferrer" title="Đã xác nhận với Bộ Công Thương" aria-label="Đã xác nhận thông báo với Bộ Công Thương (mở cổng online.gov.vn)"><picture><source srcset="/assets/brand/DaThongBao.avif" type="image/avif"><source srcset="/assets/brand/DaThongBao.webp" type="image/webp"><img src="/assets/brand/DaThongBao.png" alt="Đã xác nhận với Bộ Công Thương" width="230" height="86" decoding="async"></picture></a>
        </div>
      </div>
    </footer>`;
  }
  const footerAccordion = window.matchMedia("(max-width: 760px)");
  const syncFooterAccordion = () => {
    footerRoot.querySelectorAll("details.footer-column").forEach((column) => {
      column.open = !footerAccordion.matches;
    });
  };
  syncFooterAccordion();
  footerAccordion.addEventListener("change", syncFooterAccordion);
}


const policyCommerceUrl = document.body?.dataset?.policyCommerce;
let policyCatalogUsed = false;
if (!policyCommerceUrl) refreshMenuProducts();
const lazyCartUrl=policyCommerceUrl || (!document.querySelector('script[src^="commerce.js"],script[src^="/commerce.js"]') ? "/commerce.js" : null);
if(lazyCartUrl){
  let cartScript;
  document.addEventListener('gaeru:cart-panel-open', () => {
    if (window.GAERUStore || cartScript) return;
    const cart = document.querySelector('[data-mini-cart]');
    if (cart) cart.textContent = 'Đang tải giỏ hàng…';
    cartScript = document.createElement('script');
    cartScript.src = lazyCartUrl;
    cartScript.onerror = () => {
      cartScript.remove();
      cartScript = null;
      if (cart) {
        const link = document.createElement('a');
        link.href = '/gio-hang';
        link.textContent = 'Mở trang giỏ hàng';
        cart.replaceChildren(link);
      }
    };
    document.head.append(cartScript);
  });
}
if(policyCommerceUrl){
  const footerProducts = document.querySelector('[data-footer-products]');
  if (footerProducts && typeof IntersectionObserver === 'function') {
    const footerObserver = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      footerObserver.disconnect();
      policyCatalogUsed = true;
      refreshMenuProducts();
    });
    footerObserver.observe(footerProducts);
  }
}
let newsletterOwner = window.GAERUCustomerSession?.customer?.id ?? null;
let newsletterSessionVersion = 0;
document.addEventListener('gaeru:customer-updated', () => {
  const owner = window.GAERUCustomerSession?.customer?.id ?? null;
  if (owner === newsletterOwner) return;
  newsletterOwner = owner;
  newsletterSessionVersion++;
  for (const form of document.querySelectorAll('[data-newsletter-form]')) {
    form.reset();
    const feedback = form.querySelector('[data-newsletter-feedback]');
    if (feedback) feedback.textContent = '';
  }
});

document.addEventListener("submit", async (e) => {
  const form = e.target.closest("[data-newsletter-form]");
  if (!form) return;
  e.preventDefault();
  const input = form.querySelector("input[name=email]");
  const consent = form.querySelector("input[name=consent]");
  const feedback = form.querySelector("[data-newsletter-feedback]");
  const btn = form.querySelector("button[type=submit]");
  if (!input || !consent || !feedback) return;
  if (!consent.checked) {
    feedback.innerHTML = '<span style="color:#d32f2f;">Vui lòng tích đồng ý nhận tin trước khi đăng ký.</span>';
    return;
  }
  const sessionVersion = newsletterSessionVersion;
  if (btn.disabled) return;
  btn.disabled = true;
  feedback.innerHTML = '<span style="color:#86868b;">Đang gửi thông tin đăng ký...</span>';
  try {
    const data = await withStorefrontRequestDeadline(10000, async signal => {
      const res = await fetch("/api/marketing-email/subscribe", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: input.value.trim(),
          consent: true,
          source: form.dataset.source || "web_footer"
        })
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || "Không thể đăng ký lúc này. Vui lòng thử lại sau.");
      return result;
    });
    if (sessionVersion !== newsletterSessionVersion) return;
    feedback.innerHTML = '<span style="color:#2e7d32;font-weight:600;">' + escapeShellHtml(data.message || "Vui lòng kiểm tra hộp thư để xác nhận đăng ký.") + '</span>';
    form.reset();
  } catch (err) {
    if (sessionVersion !== newsletterSessionVersion) return;
    feedback.innerHTML = '<span style="color:#d32f2f;">' + escapeShellHtml(err.message) + '</span>';
  } finally {
    btn.disabled = false;
  }
});

const menuToggle = document.querySelector(".menu-toggle");
const menuNavTrigger = document.querySelector(".menu-nav-trigger");
const searchToggle = document.querySelector(".search-toggle");
const bagToggle = document.querySelector(".bag-link");
const panelScrim = document.querySelector(".panel-scrim");
let activePanel = null;
let panelOrigin = null;
let savedBodyOverflow = "";
let inertElements = [];
let closeTimer;
let closingPanel;

function panelTabStops(panel) {
  const controls = [...panel.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled)')];
  if (panel.dataset.closeLabel && menuToggle) controls.unshift(menuToggle);
  return controls.filter((element) => typeof element.getClientRects === 'function'
    ? element.getClientRects().length > 0
    : !element.closest('[hidden]') && element.style.display !== 'none');
}

function closeActivePanel({ restoreFocus = true, immediate = false } = {}) {
  if (!activePanel) return;
  const panel = activePanel;
  const trigger = panelOrigin;
  activePanel = null;
  panelOrigin = null;
  clearTimeout(closeTimer);
  if (closingPanel) closingPanel.hidden = true;
  closingPanel = null;
  panel.inert = true;
  panel.classList.remove("is-open");
  panelScrim.classList.remove("is-visible");
  document.body.classList.remove("panel-active");
  if (panel.dataset.closeLabel) {
    headerRoot.removeAttribute('role');
    headerRoot.removeAttribute('aria-modal');
    headerRoot.removeAttribute('aria-labelledby');
    menuToggle?.setAttribute('aria-controls', 'menu-panel');
  }
  document.body.style.overflow = savedBodyOverflow;
  inertElements.forEach(([element, wasInert]) => { element.inert = wasInert; });
  inertElements = [];
  if (trigger) {
    trigger.setAttribute("aria-expanded", "false");
    if (trigger.dataset.openLabel) trigger.setAttribute("aria-label", trigger.dataset.openLabel);
  }
  if (menuToggle && menuToggle !== trigger) {
    menuToggle.setAttribute("aria-expanded", "false");
    menuToggle.setAttribute("aria-label", menuToggle.dataset.openLabel || "Mở menu");
  }
  if (panel.id === "search-panel") {
    searchPanelClosedExplicitly = true;
    cancelShellSearch();
    const qInput = panel.querySelector("#search-query");
    const qResults = panel.querySelector("#search-results");
    const qQuicklinks = panel.querySelector("[data-search-quicklinks]");
    if (qInput) qInput.value = "";
    if (qResults) qResults.innerHTML = "";
    if (qQuicklinks) qQuicklinks.hidden = false;
  }
  if (immediate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    panel.hidden = true;
    panelScrim.hidden = true;
  } else {
    closingPanel = panel;
    closeTimer = window.setTimeout(() => {
      closingPanel = null;
      if (activePanel !== panel) panel.hidden = true;
      if (!activePanel) panelScrim.hidden = true;
    }, 380);
  }
  if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
}

function openPanel(panel, trigger) {
  if (!panel || !trigger) return;
  if (activePanel === panel) {
    closeActivePanel();
    return;
  }
  const switchingPanels = Boolean(activePanel && activePanel !== panel);
  closeActivePanel({ restoreFocus: false, immediate: true });
  clearTimeout(closeTimer);
  if (closingPanel) closingPanel.hidden = true;
  closingPanel = null;
  if (panel.id === "menu-panel") {
    policyCatalogUsed = true;
    refreshMenuProducts({fresh: true});
  }
  if (panel.id === "search-panel") {
    searchPanelClosedExplicitly = false;
  }
  panelOrigin = trigger;
  activePanel = panel;
  savedBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  document.body.classList.add("panel-active");
  [document.querySelector("main"), document.querySelector("#site-footer")].filter(Boolean).forEach((element) => {
    inertElements.push([element, element.inert]);
    element.inert = true;
  });
  trigger.setAttribute("aria-expanded", "true");
  if (trigger.dataset.closeLabel) {
    trigger.setAttribute("aria-label", trigger.dataset.closeLabel);
  }
  if (panel.dataset.closeLabel) {
    headerRoot.setAttribute('role', 'dialog');
    headerRoot.setAttribute('aria-modal', 'true');
    headerRoot.setAttribute('aria-labelledby', panel.getAttribute('aria-labelledby'));
    menuToggle?.setAttribute('aria-controls', panel.id);
  }
  if (menuToggle && menuToggle !== trigger) {
    menuToggle.setAttribute("aria-expanded", "true");
    menuToggle.setAttribute("aria-label", panel.dataset.closeLabel || "Đóng");
  }
  panelScrim.hidden = false;
  panel.inert = false;
  panel.hidden = false;
  if (switchingPanels) panelScrim.classList.add("is-visible");
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      if (activePanel !== panel) return;
      panel.classList.add("is-open");
      panelScrim.classList.add("is-visible");
      const tabStops = panelTabStops(panel);
      const searchBox = panel.id === "search-panel" ? panel.querySelector("input[type=search]") : null;
      const focusTarget = tabStops.includes(searchBox) ? searchBox : tabStops[0];
      focusTarget?.focus({ preventScroll: true });
    });
  });
  if (panel.id === "cart-panel") {
    document.dispatchEvent(new CustomEvent("gaeru:cart-panel-open"));
  }
}

menuToggle?.addEventListener("click", () => {
  if (activePanel) {
    closeActivePanel();
  } else {
    openPanel(document.querySelector("#menu-panel"), menuToggle);
  }
});
menuNavTrigger?.addEventListener("click", () => openPanel(document.querySelector("#menu-panel"), menuNavTrigger));
searchToggle?.addEventListener("click", () => openPanel(document.querySelector("#search-panel"), searchToggle));
bagToggle?.addEventListener("click", () => openPanel(document.querySelector("#cart-panel"), bagToggle));
document.addEventListener("gaeru:open-cart", () => openPanel(document.querySelector("#cart-panel"), bagToggle));
panelScrim?.addEventListener("click", () => closeActivePanel());
document.querySelectorAll(".panel-close").forEach((button) => button.addEventListener("click", () => closeActivePanel()));

document.querySelectorAll(".nav-panel").forEach((panel) => panel.addEventListener("click", (event) => {
  if (event.target === panel) {
    closeActivePanel();
    return;
  }
  const link = event.target.closest("a");
  if (link) closeActivePanel({ restoreFocus: false });
}));

document.addEventListener("keydown", (event) => {
  if (!activePanel) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeActivePanel();
  }
  if (event.key !== "Tab") return;
  const tabStops = panelTabStops(activePanel);
  if (!tabStops.length) return;
  const current = tabStops.indexOf(document.activeElement);
  const next = event.shiftKey
    ? (current > 0 ? current - 1 : tabStops.length - 1)
    : (current + 1) % tabStops.length;
  event.preventDefault();
  tabStops[next].focus();
});

const searchInput = document.querySelector("#search-query");
const searchResults = document.querySelector("#search-results");
const searchQuicklinks = document.querySelector("[data-search-quicklinks]");
const searchPanel = document.querySelector("#search-panel");
let searchRenderTimer;
let searchRenderGeneration = 0;
let searchPanelClosedExplicitly = false;

// Tầng Tìm kiếm Tức thì (Client-Side Edge Index: single-flight, tự cập nhật lại kết quả khi tải xong)
let edgeSearchIndex = null;
let edgeSearchState = "idle"; // 'idle' | 'loading' | 'ready' | 'error'
let edgeSearchPromise = null;
function loadSearchIndex({ force = false } = {}) {
  if (edgeSearchState === "ready" && Array.isArray(edgeSearchIndex) && !force) {
    return Promise.resolve(edgeSearchIndex);
  }
  if (edgeSearchPromise) return edgeSearchPromise;
  edgeSearchState = "loading";
  let reqPromise;
  reqPromise = (async () => {
    try {
      const data = await withStorefrontRequestDeadline(8000, async signal => {
        const response = await fetch('/api/search-index.json', {cache:'default', signal});
        return response.ok ? response.json() : null;
      });
      if (Array.isArray(data)) {
        edgeSearchIndex = data;
        edgeSearchState = "ready";
        return data;
      }
      edgeSearchState = "error";
      return null;
    } catch {
      // Keep other search sources available and allow explicit retry or next open.
      edgeSearchState = "error";
      return null;
    } finally {
      if (edgeSearchPromise === reqPromise) edgeSearchPromise = null;
      if (typeof refreshActiveSearchFromSource === "function") {
        refreshActiveSearchFromSource();
      }
    }
  })();
  edgeSearchPromise = reqPromise;
  return reqPromise;
}
searchInput?.addEventListener("focus", () => {
  searchPanelClosedExplicitly = false;
  void loadSearchIndex();
});
searchToggle?.addEventListener("click", () => {
  searchPanelClosedExplicitly = false;
  void loadSearchIndex();
});

const SHELL_SEARCH_CATEGORY_ALIASES = {
  audio: "micro microphone mic thu am",
  video: "gimbal quay video chong rung livestream vlog",
  accessory: "phu kien gay selfie chup hinh tripod chan do vlog livestream"
};
function normalizeShellSearchText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/\bmicro[\s-]*usb\b/g, "microusb")
    .replace(/\b(?:usb|type)[\s-]*c\b/g, "usbc")
    .replace(/\busb[\s-]*a\b/g, "usba")
    .replace(/\b3[\s.]*5\s*mm\b/g, "35mm")
    .replace(/\b(?:mic|microphone)\b/g, "micro")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Search aliases describe verified connector labels and device port generations,
// never treating a remote's charging port as a microphone receiver port.
const shellSearchPortTokens = new Set(["usbc", "usba", "microusb", "lightning", "35mm"]);
function shellSearchSku(value) { return normalizeShellSearchText(value).replace(/\s/g, ""); }
function isAdapterSearchProduct(product) {
  const label = normalizeShellSearchText([product?.slug, product?.name, product?.cardTitle].join(" "));
  return /\b(?:dau chuyen|adapter|bo chuyen)\b/.test(label);
}
function parseQueryMicCount(needle) {
  const cleaned = String(needle || "").replace(/\biphone\s*(?:1[0-9]|[78]|x[rs]?|se)\b/g, " ");
  const patterns = [
    /\b(?:bo\s+)?([12])\s+micro\b/,
    /\bmicro\s+([12])\s+bo\b/,
    /\b([12])\s+bo\s+micro\b/,
    /\bbo\s+micro\s+([12])\b/
  ];
  for (const rx of patterns) {
    const m = rx.exec(cleaned);
    if (m) return Number(m[1]);
  }
  return null;
}
function extractExplicitVariantMicCount(variant, isMic) {
  const text = normalizeShellSearchText([variant?.name, ...Object.values(variant?.options || {})].join(" "));
  const fromText = parseQueryMicCount(text);
  if (fromText !== null) return fromText;
  if (isMic && variant?.sku) {
    const skuMatch = /([12])m(?:$|[^a-z0-9])/i.exec(String(variant.sku).trim());
    if (skuMatch) return Number(skuMatch[1]);
  }
  return null;
}
function inferProductDefaultMicCount(product, variants, isMic) {
  if (!isMic) return null;
  if (variants.some((v) => extractExplicitVariantMicCount(v, true) !== null)) return null;
  const text = normalizeShellSearchText([product?.name, product?.cardTitle, product?.description, product?.desc, product?.cardSummary, product?.descriptor].join(" "));
  const hasOne = /\b(?:bo\s+)?1\s+micro\b|\bmicro\s+1\s+bo\b|\b1\s+bo\s+micro\b/.test(text);
  const hasTwo = /\b(?:bo\s+)?2\s+micro\b|\bmicro\s+2\s+bo\b|\b2\s+bo\s+micro\b/.test(text);
  if (hasTwo && !hasOne) return 2;
  if (hasOne && !hasTwo) return 1;
  return null;
}
function collectSegmentPorts(segment, isAdapterSide) {
  const ports = [];
  if (!segment) return ports;
  if (/\busbc\b/.test(segment)) ports.push("usbc");
  if (/\blightning\b/.test(segment)) ports.push("lightning");
  if (/\bmicrousb\b/.test(segment)) ports.push("microusb");
  if (/\busba\b/.test(segment) || (isAdapterSide && /\busb\b/.test(segment))) ports.push("usba");
  if (/\b35mm\b/.test(segment)) ports.push("35mm");
  return ports;
}
function parseDevicePortIntent(needle) {
  if (!/\biphone\b/.test(needle)) return null;
  if (/\biphone\s*(?:15|16|17|18|19)\b/.test(needle)) {
    return {
      kind: "iphone_usbc",
      preferredPort: "usbc",
      guidance: "iPhone 15 trở lên dùng cổng USB-C: ưu tiên micro đầu thu USB-C cắm trực tiếp (GAERU K9 / M3 chân Type-C). Nên kiểm tra ghi âm thực tế trên máy và ứng dụng bạn dùng."
    };
  }
  if (/\biphone\s*(?:14|13|12|11|x|xr|xs|se|8|7)\b/.test(needle)) {
    return {
      kind: "iphone_lightning",
      preferredPort: "lightning",
      guidance: "iPhone 14 trở xuống dùng cổng Lightning: ưu tiên GAERU K9 đầu thu Lightning cắm trực tiếp. Các bộ Type-C (như K9 hoặc M3 bản kèm đầu chuyển Lightning) cần dùng kèm adapter."
    };
  }
  return {
    kind: "iphone_any",
    preferredPort: "both",
    guidance: "Chọn đúng cổng theo đời iPhone: iPhone 14 trở xuống chọn đầu thu Lightning (GAERU K9 chân Lightning); iPhone 15 trở lên chọn đầu thu USB-C (GAERU K9 / M3 chân Type-C)."
  };
}
function inspectProductConnectors(product) {
  const variants = (product?.variants || []).filter((variant) => variant.active !== false);
  const isAdapter = isAdapterSearchProduct(product);
  const isMic = product?.category === "audio" && !isAdapter;
  const productDefaultMicCount = inferProductDefaultMicCount(product, variants, isMic);
  let hasNativeLightning = false;
  let hasAdapterLightning = false;
  let hasNativeUsbC = false;
  let hasAdapterUsbC = false;
  const portSegments = [];
  const variantMetas = [];
  for (const variant of variants) {
    const options = Object.entries(variant.options || {});
    const connectorOptions = options
      .filter(([key]) => /\b(?:cong|chan|phan loai)\b/.test(normalizeShellSearchText(key)))
      .map(([, value]) => value);
    const normVarName = normalizeShellSearchText(variant.name);
    const audioName = product?.category === "audio" && !/\b(?:sac|remote)\b/.test(normVarName) ? variant.name : "";
    const connText = normalizeShellSearchText([audioName, ...connectorOptions].join(" "));
    if (connText) portSegments.push(connText);
    const splitParts = connText ? connText.split(/\b(?:chuyen|adapter|sang)\b/) : [""];
    const nativeSegment = isAdapter ? "" : splitParts[0];
    const adapterSegment = isAdapter ? connText : splitParts.slice(1).join(" ");
    const nativePorts = collectSegmentPorts(nativeSegment, false);
    const adapterPorts = collectSegmentPorts(adapterSegment, true);
    if (nativePorts.includes("lightning")) hasNativeLightning = true;
    if (adapterPorts.includes("lightning")) hasAdapterLightning = true;
    if (nativePorts.includes("usbc")) hasNativeUsbC = true;
    if (adapterPorts.includes("usbc")) hasAdapterUsbC = true;
    const explicitMicCount = extractExplicitVariantMicCount(variant, isMic);
    const micCount = explicitMicCount !== null ? explicitMicCount : productDefaultMicCount;
    const inStock = (variant.stockQuantity !== undefined || variant.stock !== undefined)
      ? Number(variant.stockQuantity ?? variant.stock) > 0
      : (variant.inStock !== undefined ? Boolean(variant.inStock) : (product?.inStock !== false));
    variantMetas.push({
      variant,
      sku: shellSearchSku(variant.sku || ""),
      nativePorts,
      adapterPorts,
      micCount,
      inStock,
      portText: connText,
      text: normalizeShellSearchText([variant.name, variant.sku, ...Object.values(variant.options || {})].join(" "))
    });
  }
  return {
    variants,
    variantMetas,
    isAdapter,
    isMic,
    hasNativeLightning,
    hasAdapterLightning,
    hasNativeUsbC,
    hasAdapterUsbC,
    portText: portSegments.join(" ")
  };
}
function matchesHaystackToken(hay, hayWords, token) {
  if (!token) return true;
  if (token.length <= 2) return hayWords.includes(token);
  return hayWords.some((word) => word.startsWith(token)) || (token.length >= 4 && hay.includes(token));
}

function matchesRequiredVariant(vMeta, { exactSku = "", requiredPorts = [], requiredMicCount = null, allowAdapter = true, freeTokens = [], productHay = "" } = {}) {
  if (exactSku && vMeta.sku !== exactSku) return false;
  if (requiredMicCount !== null && vMeta.micCount !== requiredMicCount) return false;
  for (const port of requiredPorts) {
    const hasNative = vMeta.nativePorts.includes(port);
    const hasAdapter = allowAdapter && vMeta.adapterPorts.includes(port);
    if (!hasNative && !hasAdapter) return false;
  }
  if (freeTokens.length) {
    const combined = `${productHay} ${vMeta.text}`.trim();
    const combinedWords = combined ? combined.split(" ") : [];
    if (!freeTokens.every((token) => matchesHaystackToken(combined, combinedWords, token))) return false;
  }
  return true;
}
function compareVariantCompatibility(a, b, preferredPort) {
  const rank = (m) => {
    if (preferredPort === "lightning") return m.nativePorts.includes("lightning") ? 2 : m.adapterPorts.includes("lightning") ? 1 : 0;
    if (preferredPort === "usbc") return m.nativePorts.includes("usbc") ? 2 : m.adapterPorts.includes("usbc") ? 1 : 0;
    if (preferredPort === "both") {
      if (m.nativePorts.includes("lightning") || m.nativePorts.includes("usbc")) return 2;
      if (m.adapterPorts.includes("lightning") || m.adapterPorts.includes("usbc")) return 1;
      return 0;
    }
    return 1;
  };
  return (rank(b) - rank(a)) || (Number(b.inStock) - Number(a.inStock));
}
function findExactSkuMatch(product, query) {
  const skuNeedle = shellSearchSku(query);
  if (!skuNeedle) return null;
  const variants = (product?.variants || []).filter((variant) => variant.active !== false);
  return variants.find((variant) => variant.sku && shellSearchSku(variant.sku) === skuNeedle) || null;
}
const DEVICE_STOP_TOKEN_RE = /^(?:iphone|14|15|16|17|18|19|13|12|11|10|x|xr|xs|se|8|7|pro|max|plus|mini|cho|dung|cua|va|voi|tren|dien|thoai)$/;
const EXPLICIT_MIC_PHRASE_RE = /\b(?:micro|thu am|dau thu|cai ao|loc am|chong on|dau chuyen|adapter|bo chuyen|k9|m3|g1|g4|g5|g6)\b/;
const EXPLICIT_VIDEO_PHRASE_RE = /\b(?:gimbal|p01|theo doi chu the|xoay 360|chong rung|quay video|quay phim)\b/;
const EXPLICIT_ACCESSORY_PHRASE_RE = /\b(?:tripod|p185|gay selfie|gay chup|chan do|chan dung|chan may|gia do|remote|phu kien)\b/;
const NON_AUDIO_CROSS_TOKENS = new Set(["gimbal", "p01", "tripod", "p185", "selfie", "gay", "remote", "chan", "do", "dung", "may", "gia", "chong", "rung", "xoay", "360", "theo", "doi", "chu", "the", "quay", "video", "phim", "chup", "hinh", "phu", "kien"]);
const AUDIO_CROSS_TOKENS = new Set(["micro", "thu", "am", "dau", "cai", "ao", "loc", "chong", "on", "chuyen", "adapter", "bo", "k9", "m3", "g1", "g4", "g5", "g6"]);

function classifySearchIntent(query) {
  const needle = normalizeShellSearchText(query);
  const tokens = needle ? needle.split(" ") : [];
  const device = parseDevicePortIntent(needle);
  const explicitPorts = tokens.filter((t) => shellSearchPortTokens.has(t));
  const requiredMicCount = parseQueryMicCount(needle);
  const hasExplicitVideo = EXPLICIT_VIDEO_PHRASE_RE.test(needle);
  const hasExplicitAccessory = EXPLICIT_ACCESSORY_PHRASE_RE.test(needle);
  const hasExplicitMic = (
    tokens.includes("micro") ||
    requiredMicCount !== null ||
    EXPLICIT_MIC_PHRASE_RE.test(needle)
  );
  const hasExplicitNonAudio = hasExplicitVideo || hasExplicitAccessory;
  const nonDeviceTokens = device
    ? tokens.filter((t) => !DEVICE_STOP_TOKEN_RE.test(t))
    : tokens;

  let productKind = "unknown";
  if (hasExplicitMic && hasExplicitNonAudio) {
    productKind = "mixed";
  } else if (hasExplicitMic || (!hasExplicitNonAudio && explicitPorts.length > 0)) {
    productKind = "mic";
  } else if (hasExplicitVideo) {
    productKind = "video";
  } else if (hasExplicitAccessory) {
    productKind = "accessory";
  }

  const audioPortConstraint = (
    (productKind === "mic" || productKind === "mixed") &&
    (Boolean(device) || explicitPorts.length > 0 || requiredMicCount !== null)
  );

  return {
    needle,
    tokens,
    device,
    nonDeviceTokens,
    explicitPorts,
    requiredMicCount,
    hasExplicitMic,
    hasExplicitVideo,
    hasExplicitAccessory,
    productKind,
    audioPortConstraint
  };
}

function inspectCompatibleMicGroup(list, query, intent, shared) {
  const { exactSkuBySlug, variantNotesBySlug, matchedVariantsBySlug, bestVariantBySlug } = shared;
  const deviceIntent = intent.device;
  const requiredMicCount = intent.requiredMicCount;
  const scoredMics = [];
  const accessories = [];
  const explicitPorts = intent.explicitPorts;
  const requiredPorts = [...new Set([
    ...(deviceIntent.preferredPort === "lightning" ? ["lightning"] : deviceIntent.preferredPort === "usbc" ? ["usbc"] : []),
    ...explicitPorts
  ])];
  const freeTokens = intent.nonDeviceTokens.filter((t) => {
    if (shellSearchPortTokens.has(t)) return false;
    if (requiredMicCount !== null && (t === "bo" || t === String(requiredMicCount) || t === "micro")) return false;
    if (intent.productKind === "mixed" && NON_AUDIO_CROSS_TOKENS.has(t)) return false;
    return true;
  });

  list.forEach((product, order) => {
    const meta = inspectProductConnectors(product);
    const exactVar = findExactSkuMatch(product, query);
    if (exactVar) exactSkuBySlug.set(product.slug, exactVar);
    const productHay = normalizeShellSearchText([
      product.name, product.cardTitle, product.slug, product.sku, product.description, product.desc,
      product.cardSummary, product.category, product.descriptor, ...(Array.isArray(product.tags) ? product.tags : []),
      SHELL_SEARCH_CATEGORY_ALIASES[product.category] || ""
    ].join(" "));
    if (meta.isAdapter) {
      if (requiredMicCount === null && (deviceIntent.preferredPort === "lightning" || deviceIntent.preferredPort === "both") && meta.hasAdapterLightning && !freeTokens.some((t) => t !== "micro" && !productHay.includes(t))) {
        accessories.push(product);
      }
      return;
    }
    if (!meta.isMic || !meta.variantMetas.length) return;
    const matchedMetas = meta.variantMetas
      .filter((vMeta) => {
        if (deviceIntent.preferredPort === "both") {
          const hasIphonePort = vMeta.nativePorts.includes("lightning") || vMeta.nativePorts.includes("usbc") || vMeta.adapterPorts.includes("lightning");
          if (!hasIphonePort) return false;
        }
        return matchesRequiredVariant(vMeta, {
          requiredPorts,
          requiredMicCount,
          allowAdapter: deviceIntent.preferredPort !== "usbc",
          freeTokens,
          productHay
        });
      })
      .sort((a, b) => compareVariantCompatibility(a, b, deviceIntent.preferredPort));
    if (!matchedMetas.length) return;
    matchedVariantsBySlug.set(product.slug, matchedMetas.map((m) => m.variant));
    bestVariantBySlug.set(product.slug, matchedMetas[0].variant);
    const hasNativeL = matchedMetas.some((m) => m.nativePorts.includes("lightning"));
    const hasAdapterL = matchedMetas.some((m) => m.adapterPorts.includes("lightning"));
    const hasNativeC = matchedMetas.some((m) => m.nativePorts.includes("usbc"));
    const allOutOfStock = matchedMetas.every((m) => !m.inStock);
    const stockSuffix = allOutOfStock ? " · Tạm hết hàng" : "";
    let score = 0;
    if (deviceIntent.preferredPort === "lightning") {
      if (hasNativeL) {
        score = 300;
        variantNotesBySlug.set(product.slug, (hasAdapterL ? "Ưu tiên: có đầu thu Lightning cắm trực tiếp (cũng có bộ Type-C kèm đầu chuyển)" : "Ưu tiên: có đầu thu Lightning cắm trực tiếp") + stockSuffix);
      } else if (hasAdapterL) {
        score = 150;
        variantNotesBySlug.set(product.slug, "Lưu ý: cần chọn phiên bản kèm đầu chuyển Lightning (adapter)" + stockSuffix);
      } else {
        return;
      }
    } else if (deviceIntent.preferredPort === "usbc") {
      if (hasNativeC) {
        score = 300;
        variantNotesBySlug.set(product.slug, "Đầu thu USB-C cắm trực tiếp cho iPhone 15+" + stockSuffix);
      } else {
        return;
      }
    } else {
      if (hasNativeL && hasNativeC) {
        score = 320;
        variantNotesBySlug.set(product.slug, "Có cả phiên bản đầu thu Lightning (iPhone ≤ 14) và USB-C (iPhone 15+)" + stockSuffix);
      } else if (hasNativeC) {
        score = 220;
        variantNotesBySlug.set(product.slug, (hasAdapterL ? "Đầu thu USB-C (iPhone 15+); bản kèm đầu chuyển dùng cho Lightning" : "Đầu thu USB-C cho iPhone 15+") + stockSuffix);
      } else if (hasNativeL) {
        score = 210;
        variantNotesBySlug.set(product.slug, "Đầu thu Lightning cho iPhone 14 trở xuống" + stockSuffix);
      } else {
        return;
      }
    }
    if (allOutOfStock) score -= 20;
    scoredMics.push({ product, order, score });
  });
  scoredMics.sort((a, b) => b.score - a.score || a.order - b.order);
  return {
    products: scoredMics.map((entry) => entry.product),
    accessories
  };
}

function inspectGeneralCatalogGroup(list, query, intent, shared, { nonAudioOnly = false } = {}) {
  const { exactSkuBySlug, matchedVariantsBySlug, bestVariantBySlug } = shared;
  const { needle, tokens, explicitPorts: requestedPorts, requiredMicCount } = intent;
  const skuNeedle = shellSearchSku(query);
  const asksForMic = tokens.includes("micro");
  const hasHardVariantConstraint = !nonAudioOnly && (requestedPorts.length > 0 || requiredMicCount !== null);
  const wantsAdapterVariant = /\b(?:chuyen|adapter)\b/.test(needle) || requestedPorts.length > 1;
  const freeConstraintTokens = tokens.filter((t) => {
    if (shellSearchPortTokens.has(t)) return false;
    if (requiredMicCount !== null && (t === "bo" || t === String(requiredMicCount) || t === "micro")) return false;
    return true;
  });

  const nonAudioTokens = intent.nonDeviceTokens.filter((t) => {
    if (intent.productKind === "mixed") {
      if (AUDIO_CROSS_TOKENS.has(t) || shellSearchPortTokens.has(t)) return false;
      if (requiredMicCount !== null && (t === "bo" || t === String(requiredMicCount))) return false;
    }
    return true;
  });

  const matched = list.map((product, order) => {
    const meta = inspectProductConnectors(product);
    const isNonAudioClampDevice = (product.category === "video" || product.category === "accessory") && !meta.isMic && !meta.isAdapter;
    if (nonAudioOnly && !isNonAudioClampDevice) {
      return { product, order, matches: false, score: 0, isAdapter: meta.isAdapter };
    }
    const exactVar = findExactSkuMatch(product, query);
    if (exactVar) {
      exactSkuBySlug.set(product.slug, exactVar);
      matchedVariantsBySlug.set(product.slug, [exactVar]);
      bestVariantBySlug.set(product.slug, exactVar);
    }
    const skuValues = [product.sku, ...meta.variants.map((variant) => variant.sku)];
    // The lightweight index exposes all SKUs in tags; older cached indexes
    // remain searchable until refreshed with variant metadata.
    const tags = Array.isArray(product.tags) ? product.tags : [];
    const exactSku = Boolean(exactVar) || [...skuValues, ...tags].some((value) => value && shellSearchSku(value) === skuNeedle);
    const productHay = normalizeShellSearchText([product.name, product.cardTitle, product.slug, product.sku, product.description, product.desc, product.cardSummary, product.category, product.descriptor, ...tags, SHELL_SEARCH_CATEGORY_ALIASES[product.category] || ""].join(" "));
    let matches = false;
    if (exactSku) {
      matches = true;
    } else if (hasHardVariantConstraint) {
      if (meta.variantMetas.length > 0) {
        const matchedMetas = meta.variantMetas
          .filter((vMeta) => matchesRequiredVariant(vMeta, {
            requiredPorts: requestedPorts,
            requiredMicCount,
            allowAdapter: true,
            freeTokens: freeConstraintTokens,
            productHay
          }))
          .sort((a, b) => compareVariantCompatibility(a, b, requestedPorts[0] || ""));
        if (matchedMetas.length > 0) {
          matches = true;
          const pureNativeExact = !wantsAdapterVariant && requestedPorts.length === 1 && requiredMicCount !== null
            ? matchedMetas.filter((m) => m.nativePorts.includes(requestedPorts[0]) && m.adapterPorts.length === 0)
            : [];
          const resolvedMetas = pureNativeExact.length === 1 ? pureNativeExact : matchedMetas;
          matchedVariantsBySlug.set(product.slug, resolvedMetas.map((m) => m.variant));
          bestVariantBySlug.set(product.slug, resolvedMetas[0].variant);
        }
      } else if (!requestedPorts.length && requiredMicCount !== null) {
        // Without variant metadata, never assert port compatibility; only match unambiguous product-level mic kits
        const inferred = inferProductDefaultMicCount(product, [], meta.isMic);
        matches = inferred === requiredMicCount && freeConstraintTokens.every((token) => productHay.includes(token));
      }
    } else {
      const variantText = meta.variants.map((variant) => [variant.name, variant.sku, ...Object.values(variant.options || {})].join(" ")).join(" ");
      const hay = normalizeShellSearchText(`${productHay} ${variantText}`);
      const hayWords = hay ? hay.split(" ") : [];
      const portWords = meta.portText ? meta.portText.split(" ") : [];
      const effectiveTokens = (intent.device && isNonAudioClampDevice) ? nonAudioTokens : tokens;
      if (intent.device && isNonAudioClampDevice && effectiveTokens.length === 0) {
        // Clamp-mounted video/accessory devices are compatible across iPhone generations without connector adapters.
        matches = true;
      } else {
        matches = effectiveTokens.length > 0 && effectiveTokens.every((token) => (
          shellSearchPortTokens.has(token)
            ? portWords.includes(token)
            : matchesHaystackToken(hay, hayWords, token)
        ));
      }
    }
    const title = normalizeShellSearchText(product.name);
    let score = exactSku ? 1000 : title === needle ? 200 : title.startsWith(needle) ? 100 : 0;
    if (intent.productKind === "video" && product.category === "video") score += 40;
    if (intent.productKind === "accessory" && product.category === "accessory") score += 40;
    if (asksForMic && !exactSku) {
      if (meta.isMic) score += 50;
      else if (meta.isAdapter) score -= 50;
    }
    return { product, order, matches, score, isAdapter: meta.isAdapter };
  }).filter((entry) => entry.matches).sort((a, b) => b.score - a.score || a.order - b.order);

  const accessories = asksForMic && !nonAudioOnly ? matched.filter((entry) => entry.isAdapter).map((entry) => entry.product) : [];
  return {
    products: matched.map((entry) => entry.product),
    accessories
  };
}

function inspectCatalogSearch(catalog, query) {
  const list = Array.isArray(catalog) ? catalog : [];
  const intent = classifySearchIntent(query);
  const shared = {
    exactSkuBySlug: new Map(),
    variantNotesBySlug: new Map(),
    matchedVariantsBySlug: new Map(),
    bestVariantBySlug: new Map()
  };
  if (!intent.needle) {
    return {
      products: list,
      accessories: [],
      guidance: "",
      deviceIntent: null,
      intent,
      ...shared
    };
  }

  if (intent.productKind === "mic" && intent.device) {
    const micRes = inspectCompatibleMicGroup(list, query, intent, shared);
    return {
      products: micRes.products,
      accessories: micRes.accessories,
      guidance: intent.device.guidance,
      deviceIntent: intent.device,
      intent,
      ...shared
    };
  }

  if ((intent.productKind === "mixed" || intent.productKind === "unknown") && intent.device) {
    const nonAudioRes = inspectGeneralCatalogGroup(list, query, intent, shared, { nonAudioOnly: true });
    const micRes = inspectCompatibleMicGroup(list, query, intent, shared);
    const seen = new Set();
    const combined = [];
    const primaryOrder = intent.productKind === "mixed"
      ? [...nonAudioRes.products, ...micRes.products]
      : [...micRes.products, ...nonAudioRes.products];
    for (const product of primaryOrder) {
      if (product && !seen.has(product.slug)) {
        seen.add(product.slug);
        combined.push(product);
      }
    }
    const guidance = (micRes.products.length > 0 && nonAudioRes.products.length > 0)
      ? ("Thiết bị quay/giá đỡ kẹp thân máy tương thích mọi đời iPhone. Riêng micro thu âm: " + intent.device.guidance)
      : (micRes.products.length > 0 ? intent.device.guidance : "");
    return {
      products: combined,
      accessories: micRes.accessories,
      guidance,
      deviceIntent: micRes.products.length > 0 ? intent.device : null,
      intent,
      ...shared
    };
  }

  const generalRes = inspectGeneralCatalogGroup(list, query, intent, shared);
  return {
    products: generalRes.products,
    accessories: generalRes.accessories,
    guidance: "",
    deviceIntent: null,
    intent,
    ...shared
  };
}
function searchCatalogProducts(catalog, query) {
  return inspectCatalogSearch(catalog, query).products;
}
function resolveSearchDisplayVariant(product, inspection) {
  const slug = product?.slug;
  if (!slug || !inspection) return null;
  const exact = inspection.exactSkuBySlug?.get?.(slug);
  if (exact?.sku && exact.active !== false) {
    return { variant: exact, kind: "exact" };
  }
  if (isAdapterSearchProduct(product)) return null;
  const candidates = (inspection.matchedVariantsBySlug?.get?.(slug) || [])
    .filter((variant) => variant?.sku && variant.active !== false);
  const unique = new Map(candidates.map((variant) => [shellSearchSku(variant.sku), variant]));
  if (unique.size !== 1) return null;
  const candidate = [...unique.values()][0];
  const best = inspection.bestVariantBySlug?.get?.(slug);
  if (!best?.sku || shellSearchSku(best.sku) !== shellSearchSku(candidate.sku)) return null;
  if (Array.isArray(product.variants) && product.variants.length > 0) {
    const belongs = product.variants.some((variant) => variant?.active !== false && shellSearchSku(variant?.sku) === shellSearchSku(candidate.sku));
    if (!belongs) return null;
  }
  return { variant: candidate, kind: "compatible" };
}
function searchProductHref(product, inspection) {
  const base = "/san-pham/" + encodeURIComponent(product.slug);
  const match = resolveSearchDisplayVariant(product, inspection);
  return match?.variant?.sku
    ? base + "?sku=" + encodeURIComponent(match.variant.sku)
    : base;
}
window.GAERUCatalogSearch = Object.freeze({
  normalize: normalizeShellSearchText,
  classifyIntent: classifySearchIntent,
  search: searchCatalogProducts,
  inspect: inspectCatalogSearch,
  findExactSkuMatch,
  resolveDisplayVariant: resolveSearchDisplayVariant,
  productHref: searchProductHref,
  parseMicCount: parseQueryMicCount,
  isAdapter: isAdapterSearchProduct,
  hasPortQuery: (query) => normalizeShellSearchText(query).split(" ").some((token) => shellSearchPortTokens.has(token)),
  hasDevicePortQuery: (query) => Boolean(classifySearchIntent(query).audioPortConstraint),
  hasExactSku: (catalog, query) => catalog.some((product) => [product.sku, ...(product.variants || []).filter((variant) => variant.active !== false).map((variant) => variant.sku)].some((sku) => sku && shellSearchSku(sku) === shellSearchSku(query)))
});

function filterSearchProducts(query) {
  const needle = normalizeShellSearchText(query);
  if (!needle) return [];
  const catalog = window.GAERUStore?.products;
  if (Array.isArray(catalog) && catalog.length) return searchCatalogProducts(catalog, query);
  if (edgeSearchIndex && Array.isArray(edgeSearchIndex)) {
    return searchCatalogProducts(edgeSearchIndex, query);
  }
  return window.GAERUStore?.searchProducts(query) ?? [];
}

function inspectShellSearch(query) {
  const catalog = window.GAERUStore?.products;
  if (Array.isArray(catalog) && catalog.length) return inspectCatalogSearch(catalog, query);
  if (edgeSearchIndex && Array.isArray(edgeSearchIndex)) return inspectCatalogSearch(edgeSearchIndex, query);
  return inspectCatalogSearch(window.GAERUStore?.searchProducts(query) ?? [], query);
}

let semanticSearchTimer;
let shellSemanticSearchRequest = null;

function cancelShellSearch({ keepRenderTimer = false } = {}) {
  if (!keepRenderTimer) clearTimeout(searchRenderTimer);
  clearTimeout(semanticSearchTimer);
  const request = shellSemanticSearchRequest;
  shellSemanticSearchRequest = null;
  if (request) {
    clearTimeout(request.deadline);
    request.controller?.abort();
  }
}

function shortSearchSummary(product) {
  const raw = String(product?.cardSummary || product?.desc || product?.description || '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return raw.length > 140 ? raw.slice(0, 137).trimEnd() + '…' : raw;
}

function formatSearchVnd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return new Intl.NumberFormat('vi-VN').format(n) + ' ₫';
  } catch (_) {
    return n + ' ₫';
  }
}

function renderSearchResultRows(matches, articles = [], isSemantic = false, inspection = null) {
  let html = '';
  const variantNotesBySlug = inspection?.variantNotesBySlug;
  const separateAccessories = inspection?.accessories?.length
    ? new Set(inspection.accessories.map((item) => item.slug))
    : null;
  const primaryMatches = separateAccessories
    ? matches.filter((product) => !separateAccessories.has(product.slug))
    : matches;
  const accessoryMatches = separateAccessories
    ? inspection.accessories
    : [];

  if (inspection?.guidance) {
    html += '<p class="search-guidance-note" role="note">' + escapeShellHtml(inspection.guidance) + '</p>';
  }
  if (primaryMatches.length > 0) {
    html += '<p class="search-results-label">' + (isSemantic ? 'Gợi ý thông minh GAERU AI' : 'Sản phẩm phù hợp') + '</p>' + primaryMatches.map((product) => {
      const note = variantNotesBySlug?.get?.(product.slug);
      const match = resolveSearchDisplayVariant(product, inspection);
      const isOos = Boolean(match?.variant) && (
        match.variant.inStock === false ||
        (match.variant.stockQuantity != null && Number(match.variant.stockQuantity) <= 0)
      );
      const stockLabel = match
        ? (isOos
            ? (!/hết hàng/i.test(String(note || '')) ? 'Tạm hết hàng' : '')
            : (match.variant.stockQuantity != null || match.variant.inStock === true ? 'Còn hàng' : ''))
        : '';
      const priceLabel = match ? formatSearchVnd(match.variant.effectivePriceVnd ?? match.variant.priceVnd) : '';
      const hasMultipleVariants = (inspection?.matchedVariantsBySlug?.get?.(product.slug)?.length || 0) > 1
        || (Array.isArray(product.variants) && product.variants.filter((v) => v.active !== false).length > 1);
      const fallbackSummary = note || shortSearchSummary(product);
      const subtitle = match
        ? [
            (match.kind === 'exact' ? 'SKU ' : 'Phiên bản phù hợp · ') + match.variant.sku,
            match.variant.name || '',
            priceLabel,
            stockLabel,
            note || ''
          ].filter(Boolean).join(' · ')
        : (hasMultipleVariants && !/^Chọn phiên bản/i.test(fallbackSummary)
            ? ['Chọn phiên bản', fallbackSummary].filter(Boolean).join(' · ')
            : fallbackSummary);
      const href = searchProductHref(product, inspection);
      return (
        '<a class="search-result" href="' + escapeShellHtml(href) + '">' +
          (product.imageUrl ? '<img src="' + escapeShellHtml(product.imageUrl) + '" alt="" width="62" height="56" loading="lazy" decoding="async">' : '') +
          '<span><strong>' + escapeShellHtml(product.name) + '</strong><small>' + escapeShellHtml(subtitle) + '</small></span>' +
          '<b aria-hidden="true">›</b>' +
        '</a>'
      );
    }).join('');
  }
  if (accessoryMatches.length > 0) {
    html += '<p class="search-results-label">Phụ kiện chuyển đổi riêng</p>' + accessoryMatches.slice(0, 2).map((product) => {
      const href = searchProductHref(product, inspection);
      return (
        '<a class="search-result" href="' + escapeShellHtml(href) + '">' +
          (product.imageUrl ? '<img src="' + escapeShellHtml(product.imageUrl) + '" alt="" width="62" height="56" loading="lazy" decoding="async">' : '') +
          '<span><strong>' + escapeShellHtml(product.name) + '</strong><small>' + escapeShellHtml(shortSearchSummary(product)) + '</small></span>' +
          '<b aria-hidden="true">›</b>' +
        '</a>'
      );
    }).join('');
  }
  if (Array.isArray(articles) && articles.length > 0) {
    html += '<p class="search-results-label">Hướng dẫn &amp; Bài viết liên quan</p>' + articles.slice(0, 3).map((art) => (
      '<a class="search-result search-result-article" href="' + escapeShellHtml(art.url || ('/tin-tuc/' + encodeURIComponent(art.slug || ''))) + '">' +
        '<span><strong>' + escapeShellHtml(art.title || '') + '</strong><small>' + escapeShellHtml(art.excerpt || '') + '</small></span>' +
        '<b aria-hidden="true">›</b>' +
      '</a>'
    )).join('');
  }
  return html;
}

function resolveReadySearchSource(query) {
  const loadedCatalog = window.GAERUStore?.products;
  if (Array.isArray(loadedCatalog) && loadedCatalog.length > 0) {
    return { ready: true, data: loadedCatalog, kind: "store" };
  }
  if (edgeSearchState === "ready" && Array.isArray(edgeSearchIndex)) {
    if (edgeSearchIndex.length > 0) {
      return { ready: true, data: edgeSearchIndex, kind: "index" };
    }
    const legacy = typeof window.GAERUStore?.searchProducts === "function" ? window.GAERUStore.searchProducts(query) : [];
    if (Array.isArray(legacy) && legacy.length > 0) {
      return { ready: true, data: legacy, kind: "legacy-store" };
    }
    return { ready: true, data: edgeSearchIndex, kind: "index" };
  }
  const legacyImmediate = typeof window.GAERUStore?.searchProducts === "function" ? window.GAERUStore.searchProducts(query) : [];
  if (Array.isArray(legacyImmediate) && legacyImmediate.length > 0) {
    return { ready: true, data: legacyImmediate, kind: "legacy-store" };
  }
  return { ready: false, state: edgeSearchState };
}

function isSearchActiveForRefresh() {
  if (!searchInput || !searchResults) return false;
  if (searchPanelClosedExplicitly) return false;
  if (searchPanel && activePanel && activePanel !== searchPanel) return false;
  return Boolean(searchInput.value.trim());
}

function renderSearchForCurrentQuery({ allowAutoLoad = true } = {}) {
  if (!searchInput || !searchResults || !searchQuicklinks) return;
  const query = searchInput.value.trim();
  if (!query) {
    cancelShellSearch();
    searchRenderGeneration++;
    searchResults.innerHTML = "";
    searchQuicklinks.hidden = false;
    return;
  }

  cancelShellSearch({ keepRenderTimer: true });
  const renderGen = ++searchRenderGeneration;
  const source = resolveReadySearchSource(query);
  searchQuicklinks.hidden = true;

  if (!source.ready) {
    if (source.state === "idle" && allowAutoLoad) {
      void loadSearchIndex();
    }
    if (edgeSearchState === "loading") {
      searchResults.innerHTML = '<p class="search-no-results" role="status">Đang tải danh mục sản phẩm…</p>';
      return;
    }
    searchResults.innerHTML =
      '<p class="search-no-results" role="status">Chưa thể tải danh mục tìm kiếm. Vui lòng thử lại hoặc xem tại Cửa hàng.</p>' +
      '<button type="button" class="search-result search-retry-btn" data-search-retry><span><strong>Thử lại tải danh mục</strong><small>Tải lại dữ liệu sản phẩm cho từ khóa hiện tại</small></span><b aria-hidden="true">↻</b></button>' +
      '<a class="search-result" href="/cua-hang?q=' + escapeShellHtml(encodeURIComponent(query)) + '"><span><strong>Tìm tại Cửa hàng</strong><small>Mở danh mục sản phẩm đầy đủ</small></span><b aria-hidden="true">›</b></a>';
    return;
  }

  const inspection = inspectCatalogSearch(source.data, query);
  const matches = inspection.products.slice(0, 4);
  const intent = inspection.intent || classifySearchIntent(query);
  const structuredQuery =
    Boolean(intent.audioPortConstraint) ||
    window.GAERUCatalogSearch.hasExactSku(source.data, query);
  const hasResults = matches.length > 0 || inspection.accessories.length > 0;
  const shouldSemantic = query.length >= 4 && matches.length < 2 && !structuredQuery;
  const noResultsMarkup = '<p class="search-no-results" role="status">Không tìm thấy sản phẩm phù hợp. Thử “micro” hoặc “gimbal”.</p>';

  if (hasResults) {
    searchResults.innerHTML = renderSearchResultRows(matches, [], false, inspection);
  } else if (shouldSemantic) {
    searchResults.innerHTML = '<p class="search-no-results" role="status">Đang tìm gợi ý thông minh GAERU AI…</p>';
  } else {
    searchResults.innerHTML = noResultsMarkup;
  }

  // Tier 3.1: Semantic storefront search rescue for natural-language queries or sparse lexical hits
  if (!shouldSemantic) return;
  semanticSearchTimer = window.setTimeout(() => {
    if (searchRenderGeneration !== renderGen || searchInput.value.trim() !== query) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const request = { controller, deadline: null };
    shellSemanticSearchRequest = request;
    const isCurrent = () => (
      shellSemanticSearchRequest === request &&
      searchRenderGeneration === renderGen &&
      searchInput.value.trim() === query &&
      !searchPanelClosedExplicitly
    );
    const showFailure = () => {
      if (!isCurrent()) return;
      shellSemanticSearchRequest = null;
      clearTimeout(request.deadline);
      // Existing lexical links remain usable, including keyboard focus.
      if (!hasResults) {
        searchResults.innerHTML = '<p class="search-no-results" role="status">Chưa thể tải gợi ý tìm kiếm. Vui lòng thử lại hoặc chọn liên kết mua sắm bên dưới.</p><a class="search-result" href="/cua-hang">Mua sắm trực tuyến</a>';
      }
    };
    request.deadline = window.setTimeout(() => {
      showFailure();
      controller?.abort();
    }, 8000);
    fetch('/api/search/semantic?q=' + encodeURIComponent(query) + '&limit=4', {
      cache: 'default',
      signal: controller ? controller.signal : undefined
    })
      .then((r) => {
        if (!r.ok) throw new Error('Search unavailable');
        return r.json();
      })
      .then((data) => {
        if (!isCurrent()) return;
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            (!Array.isArray(data.products) && !Array.isArray(data.articles))) {
          throw new Error('Invalid search response');
        }
        const seenSlugs = new Set(matches.map((m) => m.slug));
        const mergedProducts = [...matches];
        for (const p of (Array.isArray(data.products) ? data.products : [])) {
          if (p && p.slug && !seenSlugs.has(p.slug) && mergedProducts.length < 4) {
            seenSlugs.add(p.slug);
            mergedProducts.push(p);
          }
        }
        const articles = Array.isArray(data.articles) ? data.articles : [];
        if (mergedProducts.length > 0 || inspection.accessories.length > 0 || articles.length > 0) {
          searchResults.innerHTML = renderSearchResultRows(mergedProducts, articles, matches.length === 0 && Boolean(data.semantic), inspection);
        } else if (!hasResults) {
          searchResults.innerHTML = noResultsMarkup;
        }
      })
      .catch(showFailure)
      .finally(() => {
        clearTimeout(request.deadline);
        if (shellSemanticSearchRequest === request) shellSemanticSearchRequest = null;
      });
  }, 220);
}

function refreshActiveSearchFromSource() {
  if (!isSearchActiveForRefresh()) return;
  renderSearchForCurrentQuery({ allowAutoLoad: false });
}

searchResults?.addEventListener("click", (event) => {
  const retryBtn = event.target?.closest?.("[data-search-retry]");
  if (!retryBtn) return;
  event.preventDefault();
  event.stopPropagation();
  searchPanelClosedExplicitly = false;
  if (searchInput?.value.trim()) {
    searchResults.innerHTML = '<p class="search-no-results" role="status">Đang tải danh mục sản phẩm…</p>';
  }
  void loadSearchIndex({ force: true });
});

searchInput?.addEventListener("input", () => {
  searchPanelClosedExplicitly = false;
  cancelShellSearch();
  searchRenderTimer = window.setTimeout(() => {
    renderSearchForCurrentQuery({ allowAutoLoad: true });
  }, 50);
});

// Tầng Trình duyệt: Speculative Preloading (0ms)
(function initSpeculationRules() {
  if (typeof document === 'undefined') return;
  const isSupported = typeof HTMLScriptElement !== 'undefined' && HTMLScriptElement.supports && HTMLScriptElement.supports('speculationrules');
  if (isSupported && !document.querySelector('script[type="speculationrules"]')) {
    const spec = document.createElement('script');
    spec.type = 'speculationrules';
    spec.textContent = JSON.stringify({
      prerender: [{
        where: {
          and: [
            { href_matches: "/*" },
            { not: { href_matches: "/tai-khoan*" } },
            { not: { href_matches: "/gio-hang*" } },
            { not: { href_matches: "/thanh-toan*" } },
            { not: { href_matches: "/ket-qua-thanh-toan*" } },
            { not: { href_matches: "/account.html*" } },
            { not: { href_matches: "/cart.html*" } },
            { not: { href_matches: "/checkout.html*" } },
            { not: { href_matches: "/payment-result.html*" } },
            { not: { href_matches: "/admin*" } },
            { not: { href_matches: "/gaeru_ceo*" } },
            { not: { href_matches: "/api/*" } }
          ]
        },
        eagerness: "moderate"
      }]
    });
    document.head.appendChild(spec);
  }

  if (isSupported) return;
  const prefetchedUrls = new Set();
  document.addEventListener('pointerenter', (e) => {
    if (prefetchedUrls.size >= 12) return;
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || !a.href || prefetchedUrls.has(a.href)) return;
    try {
      const url = new URL(a.href, location.origin);
      if (url.origin !== location.origin) return;
      if (/^\/(?:tai-khoan|gio-hang|thanh-toan|ket-qua-thanh-toan|account\.html|cart\.html|checkout\.html|payment-result\.html|admin|gaeru_ceo|api)/.test(url.pathname)) return;
      prefetchedUrls.add(a.href);
      const link = document.createElement('link');
      link.rel = 'prefetch';
      link.href = a.href;
      document.head.appendChild(link);
    } catch (_) {}
  }, { capture: true, passive: true });
})();

function initializeMotion() {
  document.body.classList.add("motion-ready");

  const progress = document.createElement("div");
  progress.className = "scroll-progress";
  progress.setAttribute("aria-hidden", "true");
  document.body.prepend(progress);

  const revealTargets = [
    ".home-showcase-grid > section",
    ".section-heading",
    ".filter-row",
    ".product-card",
    ".story-copy",
    ".story-art",
    ".home-m3-copy",
    ".home-m3-art",
    ".care-intro",
    ".care-card",
    ".news-heading",
    ".news-card",
    ".closing-banner > *",
    ".page-intro > *",
    ".store-welcome > *",
    ".store-section-heading",
    ".catalog-card",
    ".store-story",
    ".store-benefit-grid > a",
    ".store-quick",
    ".story-page-intro",
    ".story-complete-products > article",
    ".story-product-feature",
    ".discover-highlights > div",
    ".discover-section",
    ".discover-features > *",
    ".discover-uses > *",
    ".m3-discover-images > figure",
    ".discover-split-grid",
    ".product-feature-intro",
    ".product-feature-chapter",
    ".product-feature-specs",
    ".support-topic",
    ".support-feature",
    ".product-detail-art",
    ".cart-item",
    ".cart-summary",
    ".account-copy > *",
    ".account-shortcuts > *"
  ].join(",");

  let revealObserver;
  const computeRevealDelay = (element, fallbackIndex) => {
    if (element.matches?.(".home-m3-copy, .story-copy")) {
      const tile = element.closest(".home-showcase-grid > section");
      const siblings = tile?.parentElement ? [...tile.parentElement.children] : [];
      const col = siblings.indexOf(tile) % 2;
      return `${Math.max(0, col) * 85}ms`;
    }
    if (element.matches?.(".home-m3-art, .story-art")) {
      const tile = element.closest(".home-showcase-grid > section");
      const siblings = tile?.parentElement ? [...tile.parentElement.children] : [];
      const col = siblings.indexOf(tile) % 2;
      return `${Math.max(0, col) * 85 + 95}ms`;
    }
    if (element.parentElement?.classList?.contains("home-showcase-grid")) {
      const siblings = [...element.parentElement.children];
      const col = siblings.indexOf(element) % 2;
      return `${Math.max(0, col) * 85}ms`;
    }
    const parent = element.parentElement;
    if (parent) {
      const peers = [...parent.children].filter((child) => child.matches?.(revealTargets));
      const pos = peers.indexOf(element);
      if (pos >= 0) return `${Math.min(pos % 4, 3) * 75}ms`;
    }
    return `${Math.min(fallbackIndex % 4, 3) * 70}ms`;
  };

  const reveal = (root) => {
    const targets = [...(root.matches?.(revealTargets) ? [root] : []), ...(root.querySelectorAll?.(revealTargets) ?? [])];
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    const pending = [];
    for (let index = 0; index < targets.length; index++) {
      const element = targets[index];
      if (element.dataset.revealReady) continue;
      const delay = computeRevealDelay(element, index);
      const rect = revealObserver ? element.getBoundingClientRect?.() : null;
      pending.push({ element, delay, visible: !revealObserver || Boolean(rect && rect.top < vh * 0.92 && rect.bottom > 0) });
    }
    for (const item of pending) {
      const { element, delay, visible } = item;
      element.dataset.revealReady = "true";
      element.style.setProperty("--reveal-delay", delay);
      if (visible) {
        element.classList.add("is-visible");
      } else {
        element.classList.remove("is-visible");
        revealObserver.observe(element);
      }
    }
  };

  if ("IntersectionObserver" in window && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    revealObserver = new IntersectionObserver((entries, observer) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const target = entry.target;
        target.classList.add("is-visible");
        observer.unobserve(target);
        const rail = target.closest?.(".product-grid, .news-strip, .catalog-grid, .store-help-grid, .store-benefit-grid");
        if (rail) {
          [...rail.querySelectorAll("[data-reveal-ready]:not(.is-visible)")].forEach((peer, idx) => {
            peer.style.setProperty("--reveal-delay", `${Math.min(idx + 1, 5) * 75}ms`);
            peer.classList.add("is-visible");
            observer.unobserve(peer);
          });
        }
      });
    }, { threshold: 0.06, rootMargin: "0px 0px 32px 0px" });
  }

  reveal(document);
  const content = document.querySelector("main");
  if (content && "MutationObserver" in window) {
    new MutationObserver((records) => {
      records.forEach((record) => {
        record.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) reveal(node);
        });
      });
    }).observe(content, { childList: true, subtree: true });
  }

  let framePending = false;
  let measurePending = false;
  let cachedMaxScroll = 0;
  let cachedHeroHeight = 0;
  let heroEl = document.querySelector(".hero");
  let heroArtEl = document.querySelector(".hero-art img, .hero-art .k9-loop");
  let lastProgress = -1;
  let lastHeroOffset = -1;

  const measureScrollMetrics = () => {
    cachedMaxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    heroEl = document.querySelector(".hero");
    heroArtEl = document.querySelector(".hero-art img, .hero-art .k9-loop");
    cachedHeroHeight = heroEl ? heroEl.offsetHeight : 0;
  };
  const scheduleMeasureScrollMetrics = () => {
    if (measurePending) return;
    measurePending = true;
    requestAnimationFrame(() => {
      measurePending = false;
      measureScrollMetrics();
    });
  };

  const updateScrollEffects = () => {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => {
      const y = window.scrollY;
      const progressValue = cachedMaxScroll > 0 ? Math.min(1, Math.max(0, y / cachedMaxScroll)) : 0;
      if (Math.abs(progressValue - lastProgress) > 0.001) {
        progress.style.transform = `scaleX(${progressValue})`;
        lastProgress = progressValue;
      }
      if (heroArtEl && heroArtEl.isConnected && cachedHeroHeight > 0 && y <= cachedHeroHeight + 120) {
        const travel = Math.max(0, Math.min(1, y / cachedHeroHeight));
        const px = Math.round(travel * 240) / 10;
        if (px !== lastHeroOffset) {
          heroArtEl.style.transform = `translate3d(0, ${px}px, 0) scale(.94)`;
          lastHeroOffset = px;
        }
      }
      framePending = false;
    });
  };
  measureScrollMetrics();
  window.addEventListener("scroll", updateScrollEffects, { passive: true });
  window.addEventListener("resize", () => { scheduleMeasureScrollMetrics(); updateScrollEffects(); }, { passive: true });
  if ("ResizeObserver" in window && document.body) {
    new ResizeObserver(scheduleMeasureScrollMetrics).observe(document.body);
  }
  updateScrollEffects();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeMotion, { once: true });
} else {
  initializeMotion();
}

document.addEventListener('gaeru:products-loaded',()=>{
  window.GAERUFooterProducts?.render(document.querySelector('[data-footer-products]'),window.GAERUStore?.products);
  if (typeof refreshActiveSearchFromSource === "function") {
    refreshActiveSearchFromSource();
  }
});

// Kênh lắng nghe Realtime SSE (/api/realtime) chỉ kết nối trên trang thương mại đang hiển thị (tránh mở socket thừa cho 100% khách đọc tĩnh)
(function initRealtimeSSE() {
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return;
  const hasLocation = typeof window.location?.pathname === 'string' && window.location.pathname.length > 0;
  const pathname = hasLocation ? window.location.pathname : '';
  const needsLiveStock = !hasLocation || /^\/(?:san-pham\/|gio-hang|thanh-toan|product\.html|cart\.html|checkout\.html)/i.test(pathname);
  if (!needsLiveStock) return;

  let evtSource = null;
  let reconnectTimer = null;
  let backoffMs = 5000;

  function disconnect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (evtSource) {
      try { evtSource.close(); } catch (_) {}
      evtSource = null;
    }
  }

  function connect() {
    if (document.visibilityState === 'hidden') return;
    if (evtSource && evtSource.readyState !== 2) return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      evtSource = new EventSource('/api/realtime');

      evtSource.onopen = () => {
        backoffMs = 5000;
      };

      evtSource.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload?.type === 'CACHE_INVALIDATED') {
            const tags = Array.isArray(payload.tags) ? payload.tags : [];

            if (tags.some(t => ['catalog', 'product:list', 'products', 'promotions', 'search-index', '*'].includes(t))) {
              edgeSearchIndex = null;
              edgeSearchState = "idle";
              if (typeof refreshMenuProducts === 'function' && (!document.body?.dataset?.policyCommerce || policyCatalogUsed)) {
                refreshMenuProducts({ fresh: true });
              }
              if (typeof isSearchActiveForRefresh === 'function' && isSearchActiveForRefresh()) {
                void loadSearchIndex({ force: true });
              }
            }

            window.dispatchEvent(new CustomEvent('gaeru:cache-invalidated', { detail: payload }));
          }
        } catch (_) {}
      };

      evtSource.onerror = () => {
        if (evtSource) {
          evtSource.close();
          evtSource = null;
        }
        if (document.visibilityState === 'hidden') return;
        if (!reconnectTimer) {
          const delay = backoffMs;
          backoffMs = Math.min(60000, backoffMs * 2);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect();
          }, delay);
        }
      };
    } catch (_) {}
  }

  const start = () => {
    if (document.visibilityState !== 'hidden') connect();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') disconnect();
    else connect();
  });
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('pageshow', (e) => {
    if (e?.persisted) start();
  });
})();
