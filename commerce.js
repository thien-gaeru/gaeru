const cartStorageKey = "gaeru-store-cart-v2";
let products = [];
let csrfToken = "";
let csrfFetchPromise = null;
let storeSettings = {
  shippingNote: "Phí giao hàng được tính theo tỉnh/thành phố đã chọn.",
  shippingRates: {}
};

const formatPrice = (price) => `${new Intl.NumberFormat("vi-VN").format(price)} ₫`;
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));
const normalizeSearchText = (value) => String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/\bmicro[\s-]*usb\b/g, "microusb").replace(/\b(?:usb|type)[\s-]*c\b/g, "usbc").replace(/\busb[\s-]*a\b/g, "usba").replace(/\b(?:mic|microphone)\b/g, "micro").replace(/[^a-z0-9]+/g, " ").trim();
const normalizeExternalUrl = (url) => { if (!url) return ""; const trimmed = String(url).trim(); if (!trimmed) return ""; try { const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : "https://" + trimmed); if (u.protocol !== "https:" && u.protocol !== "http:") return ""; if (u.username || u.password) return ""; const h = u.hostname.toLowerCase(); const ok = h === "shopee.vn" || h.endsWith(".shopee.vn") || h === "shopee.com" || h.endsWith(".shopee.com") || h === "shp.ee" || h.endsWith(".shp.ee") || h === "shope.ee" || h.endsWith(".shope.ee") || h === "tiktok.com" || h.endsWith(".tiktok.com") || h === "tiktokshop.com" || h.endsWith(".tiktokshop.com"); if (!ok) return ""; if (u.protocol === "http:") u.protocol = "https:"; return u.href; } catch (_) { return ""; } };

function searchProducts(query) {
  if (window.GAERUCatalogSearch) return window.GAERUCatalogSearch.search(products, query);
  const normalized = normalizeSearchText(query);
  if (!normalized) return products;
  return products.filter((product) =>
    normalized.split(" ").every((token) => normalizeSearchText(`${product.name} ${product.slug} ${product.description} ${product.category} ${product.descriptor} ${(product.variants || []).filter(variant => variant.active !== false).map(variant => `${variant.name} ${variant.sku} ${Object.values(variant.options || {}).join(" ")}`).join(" ")}`).includes(token))
  );
}

async function fetchCsrfToken(forceRefresh = false) {
  if (!forceRefresh && csrfToken) return csrfToken;
  if (!csrfFetchPromise) {
    csrfFetchPromise = fetch("/api/csrf", { credentials: "same-origin" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Không thể khởi tạo phiên bảo mật.");
        csrfToken = data.csrfToken ?? "";
        return csrfToken;
      })
      .finally(() => { csrfFetchPromise = null; });
  }
  return csrfFetchPromise;
}

async function apiRequest(url, options = {}, _retriedCsrf = false) {
  const {checkoutCsrf,...fetchOptions}=options;
  const isMutating = Boolean(options.method && options.method !== "GET");
  if (isMutating && !checkoutCsrf) await fetchCsrfToken(false);
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (isMutating) headers.set("X-CSRF-Token", checkoutCsrf || csrfToken);
  const response = await fetch(url, { ...fetchOptions, headers, credentials: "same-origin" });
  if (response.status === 403 && isMutating && !checkoutCsrf && !_retriedCsrf) {
    csrfToken = "";
    await fetchCsrfToken(true);
    return apiRequest(url, options, true);
  }
  if (response.status === 204) return null;
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `Không thể hoàn tất yêu cầu (${response.status}).`);
    error.status = response.status;
    if (result.code) error.code = result.code;
    if (result.pricing) error.pricing = result.pricing;
    if (result.orderNotCreated === true) error.orderNotCreated = true;
    throw error;
  }
  return result;
}

const cartPrefix = "gaeru-store-cart-v3:";
const cartStart = new WeakMap();
function cartOwner() { return window.GAERUCustomerSession?.customer?.id || "guest"; }
function storedCartValue(key, fallback) {
  const raw = localStorage.getItem(key);
  return raw ? JSON.parse(raw) : fallback;
}
function validCartItems(value) {
  return Array.isArray(value) ? value.filter(i=>i && typeof i.variantId==="string" && Number.isInteger(i.quantity) && i.quantity>0 && i.quantity<=99) : [];
}
function cartOperations(owner) {
  const head = cartPrefix + owner + ":op:";
  const records = [];
  for (let i=0; i<localStorage.length; i++) {
    const key=localStorage.key(i);
    if (!key?.startsWith(head)) continue;
    const op=storedCartValue(key,null);
    if (op && Array.isArray(op.items)) records.push({key,op});
  }
  return records.sort((a,b)=>String(a.op.order).localeCompare(String(b.op.order)) || a.key.localeCompare(b.key));
}
function applyCartOperation(map, op) {
  for (const item of op.items) {
    const before=map.get(item.variantId)||0;
    const after=op.kind==="legacy" ? Math.max(before,item.quantity) : before+item.quantity;
    if (after>0) map.set(item.variantId,Math.min(99,after)); else map.delete(item.variantId);
  }
}
function cartFrom(items,records) {
  const map=new Map(items.map(i=>[i.variantId,i.quantity]));
  records.forEach(({op})=>applyCartOperation(map,op));
  return [...map].map(([variantId,quantity])=>({variantId,quantity}));
}
function readCart() {
  try {
    const owner=cartOwner();
    const base=owner==="guest" ? storedCartValue(cartStorageKey,[]) : storedCartValue(cartPrefix+owner+":snapshot",{}).items;
    const cart=cartFrom(validCartItems(base),cartOperations(owner));
    cartStart.set(cart,{owner,items:cart.map(i=>({...i}))});
    return cart;
  } catch (error) {
    console.error("Không thể đọc giỏ hàng GAERU:",error);
    return [];
  }
}
function quantityChanges(before,after) {
  const diff=new Map(before.map(i=>[i.variantId,-i.quantity]));
  for (const i of after) diff.set(i.variantId,(diff.get(i.variantId)||0)+i.quantity);
  return [...diff].filter(([,q])=>q!==0).map(([variantId,quantity])=>({variantId,quantity}));
}
async function cartHash(value) {
  const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
}
function saveCartOperation(owner,op) {
  localStorage.setItem(cartPrefix+owner+":op:"+op.order+":"+op.id,JSON.stringify(op));
}
async function adoptGuestCart(owner) {
  const hasShell=Boolean(window.GAERUDeviceCart);
  if(hasShell) window.GAERUDeviceCart.claim(owner);
  const legacyKey=hasShell ? cartPrefix+owner+":legacy" : cartStorageKey;
  const guestScope=hasShell ? owner+":guest" : "guest";
  const handoffKey=cartPrefix+owner+":handoff";
  let transfer=storedCartValue(handoffKey,null);
  if(!transfer) {
    const raw=localStorage.getItem(legacyKey);
    const legacy=validCartItems(raw ? JSON.parse(raw) : []);
    const records=cartOperations(guestScope);
    if(!legacy.length && !records.length) return;
    const old=new Map(legacy.map(i=>[i.variantId,i.quantity]));
    const mirrored=[],fresh=[];
    for(const item of cartFrom(legacy,records)){
      const oldQty=Math.min(old.get(item.variantId)||0,item.quantity);
      if(oldQty) mirrored.push({variantId:item.variantId,quantity:oldQty});
      if(item.quantity>oldQty) fresh.push({variantId:item.variantId,quantity:item.quantity-oldQty});
    }
    const signature=await cartHash(JSON.stringify([owner,legacy,records.map(r=>r.op.id)]));
    if(cartOwner()!==owner) return;
    const operations=[];
    for(const [kind,items,order] of [["legacy",mirrored,"0000000000000"],["import",fresh,"0000000000001"]]){
      // Keep old, unusually large carts transferable under the per-operation limit.
      for(let offset=0;offset<items.length;offset+=100) operations.push({
        kind,items:items.slice(offset,offset+100),order,id:kind+"-"+signature+"-"+(offset/100)
      });
    }
    transfer={raw,keys:records.map(r=>r.key),operations};
    localStorage.setItem(handoffKey,JSON.stringify(transfer));
  }
  // Replay the saved transfer even if the tab stopped midway through local cleanup.
  for(const op of transfer.operations) saveCartOperation(owner,op);
  if(transfer.raw && localStorage.getItem(legacyKey)===transfer.raw) localStorage.removeItem(legacyKey);
  for(const key of transfer.keys) localStorage.removeItem(key);
  localStorage.removeItem(handoffKey);
}
let cartSyncJob=null,cartSyncAgain=false,cartRetryTimer;
function announceCartChange(){
  document.dispatchEvent(new CustomEvent("gaeru:cart-updated"));
}
async function flushCart(owner) {
  if (owner!==cartOwner()||owner==="guest") return;
  const oldCart=JSON.stringify(readCart());
  await adoptGuestCart(owner);
  let more=true;
  while (more && owner===cartOwner()) {
    const pending=cartOperations(owner),batch=pending.slice(0,25);
    const operations=batch.map(({op})=>({id:op.id,kind:op.kind,items:op.items}));
    const result=await apiRequest("/api/customer/cart/sync",{
      method:"POST",body:JSON.stringify({customerId:owner,operations}),gaeruBackground:true,
      ...(typeof AbortSignal!=="undefined" && AbortSignal.timeout ? {signal:AbortSignal.timeout(15000)} : {})
    });
    if (result.customerId!==owner || !Array.isArray(result.items)) throw Error("Chưa đồng bộ được giỏ hàng.");
    const key=cartPrefix+owner+":snapshot",previous=storedCartValue(key,{});
    if ((previous.revision??-1)<=result.revision) {
      const value=JSON.stringify({revision:result.revision,items:result.items});
      if(localStorage.getItem(key)!==value)localStorage.setItem(key,value);
    }
    for(const row of batch)localStorage.removeItem(row.key);
    more=pending.length>batch.length;
    if(owner===cartOwner()) announceCartChange();
  }
  if(owner===cartOwner() && oldCart!==JSON.stringify(readCart()) && document.querySelector("#checkout-content")
      && !document.querySelector("#checkout-content .order-success") && !new URLSearchParams(location.search).has("variant")) {
    const form=document.querySelector("#checkout-form");
    if(!form || !form.querySelector('[data-user-dirty="1"]')) await renderCheckout();
  }
}
function mergeCartWithServer() {
  if (cartOwner()==="guest") return Promise.resolve();
  if (cartSyncJob) {cartSyncAgain=true;return cartSyncJob;}
  const owner=cartOwner();
  const run=()=>flushCart(owner);
  const job=Promise.resolve().then(()=>globalThis.navigator?.locks?.request
    ? navigator.locks.request("gaeru-cart-sync-v3",run) : run());
  cartSyncJob=job.catch(error=>{
    console.warn("Chưa đồng bộ được giỏ hàng:",error.message);
    clearTimeout(cartRetryTimer);
    if(cartOwner()===owner && error.status!==401 && error.status!==403 && error.status!==409)
      cartRetryTimer=setTimeout(()=>mergeCartWithServer(),10000);
  }).finally(()=>{
    cartSyncJob=null;
    if(cartSyncAgain){cartSyncAgain=false;void mergeCartWithServer();}
  });
  return cartSyncJob;
}
function syncCartToServer(){return mergeCartWithServer();}
function writeCart(cart) {
  try {
    const owner=cartOwner(),start=cartStart.get(cart);
    if (start && start.owner!==owner) throw Error("Tài khoản đã thay đổi.");
    const items=quantityChanges(start?.items || readCart(),cart);
    if (!items.length) return true;
    const op={id:crypto.randomUUID(),order:String(Date.now()).padStart(13,"0"),kind:"change",items};
    saveCartOperation(owner,op);
    announceCartChange();
    if(owner!=="guest") void mergeCartWithServer();
    return true;
  } catch (error) {
    console.error("Không thể lưu giỏ hàng GAERU:",error);
    const feedback=document.querySelector("[data-cart-feedback]");
    if (feedback) feedback.textContent="Không thể lưu giỏ hàng trên thiết bị này.";
    return false;
  }
}

function safeCheckoutPaymentUrl(value) {
  const rawPayUrl = String(value).trim();
  let safePayUrl = null;
  if (/^\/(?!\/)[^\s\\]*$/.test(rawPayUrl)) {
    safePayUrl = rawPayUrl;
  } else {
    try {
      const baseOrigin = (typeof location !== "undefined" && location.origin && location.origin !== "null") ? location.origin : "https://gaeru.com";
      const parsed = new URL(rawPayUrl, baseOrigin);
      const allowedHosts = new Set([
        "payment.momo.vn", "test-payment.momo.vn",
      ]);
      if ((parsed.origin === baseOrigin && (parsed.protocol === "http:" || parsed.protocol === "https:")) ||
    (parsed.protocol === "https:" && allowedHosts.has(parsed.hostname.toLowerCase()))) {
        safePayUrl = parsed.toString();
      }
    } catch (_) {}
  }
  return safePayUrl;
}
function pendingOrderKey(owner=cartOwner()) { return "gaeru-pending-checkout:"+owner; }
function pendingOrder(owner=cartOwner()) {
  try { return JSON.parse(sessionStorage.getItem(pendingOrderKey(owner)) || "null"); } catch { return null; }
}
function readValidPendingOrder(owner=cartOwner()) {
  const record=pendingOrder(owner);
  if(!record || !/^[a-f0-9]{64}$/.test(record.key) || !/^gaeru-checkout-v1:[a-f0-9]{64}$/.test(record.storageKey) || !Array.isArray(record.items)) return null;
  return record;
}
function clearPendingOrderIfMatch(owner, key) {
  try {
    if (!key || pendingOrder(owner)?.key === key) sessionStorage.removeItem(pendingOrderKey(owner));
  } catch {}
}
function completePendingGeneration(storageKey, generation) {
  if (!storageKey) return false;
  try {
    const current = localStorage.getItem(storageKey) || "initial";
    if (current !== generation) return true;
    localStorage.setItem(storageKey, crypto.randomUUID());
    return (localStorage.getItem(storageKey) || "initial") !== generation;
  } catch { return false; }
}
const closedAttemptStorageMessage = "Lượt cũ đã đóng. Trình duyệt chưa lưu được lượt mới. Vui lòng cho phép lưu dữ liệu trang rồi kiểm tra lại.";
function acknowledgeAbandonedAttempt(owner, record) {
  if (cartOwner() !== owner || pendingOrder(owner)?.key !== record.key) return false;
  if (!completePendingGeneration(record.storageKey, record.generation)) return false;
  clearPendingOrderIfMatch(owner, record.key);
  return pendingOrder(owner)?.key !== record.key;
}
async function checkPendingOrderStatus(key) {
  try {
    return await apiRequest("/api/orders/checkout-attempt", {
      headers: { "X-Idempotency-Key": key },
      cache: "no-store",
      gaeruBackground: true
    });
  } catch {
    return { status: "unavailable" };
  }
}
function postOrderCart(owner,key,items,direct) {
  if(direct || owner!==cartOwner()) return;
  if(owner!=="guest") { void mergeCartWithServer(); return; }
  const receiptKey=cartPrefix+"guest:op:paid:order-"+key;
  if(!localStorage.getItem(receiptKey)){
    const op={kind:"change",id:"order-"+key,order:String(Date.now()).padStart(13,"0"),
      items:items.map(i=>({variantId:i.variantId,quantity:-i.quantity}))};
    localStorage.setItem(receiptKey,JSON.stringify(op));
  }
  announceCartChange();
}
function renderPendingOrderStatusPanel(root, state, onRecheck) {
  const isInProgress = state?.status === "in_progress";
  const msg = isInProgress
    ? "Lần đặt hàng trước của bạn đang được máy chủ xử lý. Vui lòng kiểm tra lại để tránh tạo trùng đơn."
    : state?.status === "needs_review"
    ? "Cần đối chiếu kết quả lượt đặt trước. Vui lòng tra cứu đơn hàng hoặc liên hệ GAERU trước khi gửi lại."
    : state?.status === "abandoned"
    ? closedAttemptStorageMessage
    : "Chưa liên hệ được máy chủ để xác nhận kết quả lần đặt hàng trước. Hãy kiểm tra lại trước khi gửi đơn.";
  root.innerHTML = `<div class="order-success checkout-pending-panel" role="status"><h2>Đang chờ xác nhận lần đặt trước</h2><p>${escapeHtml(msg)}</p><div class="order-success-actions"><button type="button" class="button button-blue" data-pending-recheck>Kiểm tra lại</button></div></div>`;
  const btn = root.querySelector("[data-pending-recheck]");
  if (btn) btn.onclick = () => {
    btn.disabled = true;
    void onRecheck();
  };
}
function bindVietQrCard(root, { orderNumber, trackingToken, bankTransfer, fallbackAmountVnd, rows }) {
  const qrCard = root.querySelector("[data-vietqr-card]");
  const countdownBadge = root.querySelector("[data-vietqr-countdown]");
  const qrDeadline = Date.now() + 30 * 60 * 1000;
  const copyTextFallback = (text) => {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).catch(() => false).then((v) => v !== false);
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand("copy");
      ta.remove();
      return Promise.resolve(Boolean(ok));
    } catch (_) {
      return Promise.resolve(false);
    }
  };
  qrCard?.addEventListener("click", (ev) => {
    const copyBtn = ev.target.closest?.("[data-copy-value]");
    if (copyBtn) {
      const val = copyBtn.dataset.copyValue || "";
      void copyTextFallback(val).then(copied => {
        copyBtn.textContent = copied ? "✓ Đã chép" : "Không sao chép được";
        copyBtn.classList?.toggle("is-copied", copied);
        clearTimeout(copyBtn._copyTimer);
        copyBtn._copyTimer = setTimeout(() => {
          copyBtn.textContent = "Sao chép";
          copyBtn.classList?.remove("is-copied");
        }, 2000);
        window.GAERUNotify?.toast?.(
          copied ? "Đã sao chép vào bộ nhớ tạm" : "Chọn thông tin trên màn hình để sao chép thủ công.",
          copied ? "success" : "error"
        );
      });
      return;
    }
    const dlBtn = ev.target.closest?.("[data-download-qr]");
    if (dlBtn) {
      const qrSrc = dlBtn.dataset.downloadQr || "";
      const fileName = dlBtn.dataset.qrFilename || "GAERU-VietQR.png";
      if (!qrSrc) return;
      dlBtn.disabled = true;
      const origText = dlBtn.textContent;
      dlBtn.textContent = "Đang tải…";
      fetch(qrSrc, { mode: "cors" })
        .then((r) => {
          if (!r.ok) throw Error("QR fetch failed");
          return r.blob();
        })
        .then((blob) => {
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = objUrl;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
        })
        .catch(() => {
          const a = document.createElement("a");
          a.href = qrSrc;
          a.download = fileName;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          document.body.appendChild(a);
          a.click();
          a.remove();
        })
        .finally(() => {
          dlBtn.disabled = false;
          dlBtn.textContent = origText;
        });
    }
  });
  let qrCountdownTimer = null;
  if (countdownBadge && typeof setInterval === "function") {
    const tickQr = () => {
      if (!countdownBadge.isConnected) {
        clearInterval(qrCountdownTimer);
        return;
      }
      const remSec = Math.max(0, Math.floor((qrDeadline - Date.now()) / 1000));
      const mm = String(Math.floor(remSec / 60)).padStart(2, "0");
      const ss = String(remSec % 60).padStart(2, "0");
      countdownBadge.textContent = remSec > 0 ? `⏱ Còn ${mm}:${ss}` : "Đã hết 30:00 tự động kiểm tra";
      if (remSec <= 0) clearInterval(qrCountdownTimer);
    };
    qrCountdownTimer = setInterval(tickQr, 1000);
  }
  const liveNode = root.querySelector("[data-prepaid-live-status]");
  if (liveNode && orderNumber && window.GAERUCheckout?.watchBankTransfer) {
    window.GAERUCheckout.watchBankTransfer(liveNode, orderNumber, trackingToken, apiRequest, (order) => {
      if (qrCountdownTimer) clearInterval(qrCountdownTimer);
      if (qrCard && order.status !== "cancelled") {
        qrCard.className = "vietqr-paid-card bank-transfer-notice";
        qrCard.innerHTML = `<div class="vietqr-paid-icon" aria-hidden="true">✓</div><h3>✓ Đã nhận thanh toán thành công</h3><p>GAERU đã ghi nhận khoản chuyển khoản <strong>${formatPrice(order.totalVnd ?? fallbackAmountVnd)}</strong> cho đơn <strong>${escapeHtml(order.orderNumber)}</strong>.</p><p>Đơn hàng đã tự động chuyển sang trạng thái chuẩn bị gửi hàng.</p>`;
      }
      window.GAERUAnalytics?.trackPurchase?.({
        orderNumber: order.orderNumber, totalVnd: order.totalVnd,
        shippingFeeVnd: order.shippingFeeVnd, subtotalVnd: order.subtotalVnd,
        items: order.items || (Array.isArray(rows) ? rows.map(({ variant, product, quantity }) => ({
          variantId: variant.id, sku: variant.sku, name: product.name + " - " + variant.name,
          category: product.category, priceVnd: variant.priceVnd, quantity
        })) : [])
      });
    });
  }
}
function renderCompletedOrderView(root, state, { owner, key, storageKey, generation, items, rows, direct } = {}) {
  const order = state?.order || null;
  const orderNumber = order?.orderNumber || state?.orderNumber || "";
  const bt = state?.bankTransfer || null;
  const btAmount = bt ? (bt.amountVnd ?? order?.totalVnd ?? 0) : (order?.totalVnd ?? 0);
  const safePayUrl = state?.paymentUrl ? safeCheckoutPaymentUrl(state.paymentUrl) : "";
  const trackHref = "/tra-cuu-don-hang?order=" + encodeURIComponent(orderNumber);
  const hasTotals = order && Number.isFinite(Number(order.subtotalVnd)) && Number.isFinite(Number(order.totalVnd));
  root.classList?.remove?.("checkout-two-col");
  root.innerHTML = `<div class="order-success" role="status"><p class="eyebrow">Đã tiếp nhận đơn</p><h2>Mã đơn ${escapeHtml(orderNumber)}</h2><p>${escapeHtml(state?.message || "GAERU đã lưu đơn hàng.")}</p><p>Thông tin đơn hàng và hướng dẫn tài khoản, nếu cần, sẽ được gửi tới email bạn đã nhập. Nếu chưa thấy thư, kiểm tra thư rác hoặc liên hệ GAERU.</p>${hasTotals ? `<p>Tạm tính ${formatPrice(order.subtotalVnd)} ${order.discountVnd ? `· Giảm giá −${formatPrice(order.discountVnd)}` : ""} · Giao hàng ${formatPrice(order.shippingFeeVnd || 0)} · Tổng cộng <strong>${formatPrice(order.totalVnd)}</strong></p>` : ""}${order?.shippingCarrierName ? `<p>Đơn vị vận chuyển: <strong>${escapeHtml(order.shippingCarrierName)}</strong></p>` : ""}${bt ? `<div class="vietqr-payment-card bank-transfer-notice" data-vietqr-card><div class="vietqr-card-header"><strong>Chuyển khoản nhanh VietQR</strong><span class="vietqr-timer-badge" data-vietqr-countdown>⏱ Còn 30:00</span></div><div class="vietqr-body-grid">${bt.qrUrl ? `<div class="vietqr-qr-col"><img src="${escapeHtml(bt.qrUrl)}" alt="Mã VietQR thanh toán đơn ${escapeHtml(orderNumber)}" width="200" height="200" loading="eager"><button type="button" class="vietqr-download-btn" data-download-qr="${escapeHtml(bt.qrUrl)}" data-qr-filename="GAERU-VietQR-${escapeHtml(orderNumber)}.png">⬇ Tải mã QR</button><p class="vietqr-qr-caption">Quét bằng ứng dụng ngân hàng để tự động điền số tiền &amp; nội dung.</p></div>` : ""}<div class="vietqr-info-rows"><div class="vietqr-info-row"><div class="vietqr-info-text"><span>Ngân hàng thụ hưởng</span><strong>${escapeHtml(bt.bankName)}${bt.branch ? ` (${escapeHtml(bt.branch)})` : ""}</strong></div></div><div class="vietqr-info-row"><div class="vietqr-info-text"><span>Chủ tài khoản</span><strong>${escapeHtml(bt.accountHolder)}</strong></div></div><div class="vietqr-info-row"><div class="vietqr-info-text"><span>Số tài khoản</span><strong>${escapeHtml(bt.accountNumber)}</strong></div><button type="button" class="vietqr-copy-btn" data-copy-value="${escapeHtml(bt.accountNumber)}">Sao chép</button></div><div class="vietqr-info-row"><div class="vietqr-info-text"><span>Số tiền chuyển khoản</span><strong>${formatPrice(btAmount)}</strong></div><button type="button" class="vietqr-copy-btn" data-copy-value="${escapeHtml(String(btAmount))}">Sao chép</button></div><div class="vietqr-info-row"><div class="vietqr-info-text"><span>Nội dung chuyển khoản (chính xác)</span><strong>${escapeHtml(bt.transferContent)}</strong></div><button type="button" class="vietqr-copy-btn" data-copy-value="${escapeHtml(bt.transferContent)}">Sao chép</button></div></div></div><p class="vietqr-live-status" data-prepaid-live-status>Hệ thống đang tự động kiểm tra và so khớp giao dịch của bạn…</p></div>` : (state?.receiptOnly ? "" : safePayUrl ? `<p>Đơn hàng đã được tạo và đang chờ hoàn tất thanh toán qua cổng thanh toán.</p>` : `<p>Đơn COD sẽ được GAERU xác nhận và thu tiền khi giao hàng.</p>`)}<div class="order-success-actions">${safePayUrl ? `<a class="button button-blue" href="${escapeHtml(safePayUrl)}">Tiếp tục thanh toán</a>` : ""}<a class="button button-outline" href="${escapeHtml(trackHref)}">Theo dõi đơn hàng</a>${safePayUrl ? "" : `<a class="button button-blue" href="/cua-hang">Tiếp tục khám phá</a>`}</div></div>`;
  if (bt) {
    bindVietQrCard(root, {
      orderNumber,
      trackingToken: state?.trackingToken || "",
      bankTransfer: bt,
      fallbackAmountVnd: btAmount,
      rows
    });
  }
  if (owner && key) {
    postOrderCart(owner, key, items || [], Boolean(direct));
    if (completePendingGeneration(storageKey, generation)) clearPendingOrderIfMatch(owner, key);
  }
}
async function restorePendingOrder(root, isCurrentRender) {
  const owner=cartOwner(),record=readValidPendingOrder(owner);
  if(!record) return false;
  const state = await checkPendingOrderStatus(record.key);
  if(owner!==cartOwner() || pendingOrder(owner)?.key!==record.key) return false;
  if(!isCurrentRender()) return false;
  if(state.status==="abandoned"){
    if (acknowledgeAbandonedAttempt(owner, record)) return false;
  }
  if(state.status==="unknown") return false;
  if(state.status!=="completed"){
    renderPendingOrderStatusPanel(root, state, () => renderCheckout());
    return true;
  }
  renderCompletedOrderView(root, state, {
    owner,
    key: record.key,
    storageKey: record.storageKey,
    generation: record.generation,
    items: record.items,
    direct: record.direct
  });
  return true;
}

async function checkoutIntent(payload) {
  const owner=cartOwner();
  const items=[...payload.items].sort((a,b)=>a.variantId.localeCompare(b.variantId));
  const digest=await cartHash(JSON.stringify([owner,{...payload,items}]));
  const storageKey="gaeru-checkout-v1:"+digest;
  const readGeneration=()=>localStorage.getItem(storageKey)||"initial";
  let generation;
  try { generation=readGeneration(); }
  catch { throw Error("Trình duyệt chưa cho phép lưu lượt đặt hàng. Vui lòng kiểm tra cài đặt lưu dữ liệu trang."); }
  return {key:await cartHash(digest+"."+generation),storageKey,generation,complete(){
    return completePendingGeneration(storageKey,generation);
  }};
}

function cartRows(cart) {
  return cart.flatMap((item) => {
    for (const product of products) {
      const variant = product.variants.find((entry) => entry.id === item.variantId);
      if (variant) return [{ ...item, product, variant }];
    }
    return [];
  });
}

function updateCartBadge(cart = readCart()) {
  const quantity = cart.reduce((total, item) => total + item.quantity, 0);
  const badge = document.querySelector(".cart-count");
  const link = document.querySelector(".bag-link");
  if (!badge || !link) return;
  badge.textContent = String(quantity);
  badge.hidden = quantity === 0;
  link.setAttribute("aria-label", `Giỏ hàng, ${quantity} sản phẩm`);
}

function getPriceLabel(product, original = false) {
  const availableVariants = product.variants.filter((variant) => variant.active);
  if (!availableVariants.length) return "Chưa mở bán";
  const prices = availableVariants.map((variant) => original ? (variant.originalPriceVnd ?? variant.priceVnd) : variant.priceVnd);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return low === high ? formatPrice(low) : `Từ ${formatPrice(low)} đến ${formatPrice(high)}`;
}

function promotionLabel(product, includePrice = true){const sale=product.variants.filter(v=>v.active&&v.promotion);if(!sale.length)return '';const flash=sale.some(v=>v.promotion.type==='flash');const end=sale.filter(v=>!flash||v.promotion.type==='flash').map(v=>new Date(v.promotion.endsAt).getTime()).sort((a,b)=>a-b)[0];const salePrice=getPriceLabel(product,false);return `<p class="store-promotion-note ${flash?'is-flash':''}"><strong class="promotion-badge">${flash?'Flash Sale':'Ưu đãi'}</strong>${flash?` <span class="sale-countdown" data-sale-end="${new Date(end).toISOString()}"></span>`:''}${includePrice?` <span class="promotion-divider">·</span> <span class="promotion-sale-price">${escapeHtml(salePrice)}</span>`:''}</p>`;}
function formatDisplayLabel(value){return String(value??'').replace(/\bmicro\s*usb\b/gi,'Micro USB');}
function variantDisplayLabel(variant) {
  const name = formatDisplayLabel(variant.name).trim();
  const normKey = typeof normalizeSearchText === "function"
    ? normalizeSearchText(name)
    : name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!name || /^(?:phien ban tieu chuan|tieu chuan|mac dinh|default|standard)$/.test(normKey)) {
    const options = [...new Set(Object.values(variant.options || {}).filter((value) => typeof value === "string" && value.trim()).map((value) => formatDisplayLabel(value).trim()))];
    if (options.length) return options.join(" · ");
  }
  return name;
}
function variantThumbnailMarkup(product, variant, { width = 120, height = 120, alt = "" } = {}) {
  const artwork = window.GAERUProductArtwork;
  const selected = artwork?.orderImages?.(product, variant)?.main || artwork?.variantImage?.(product, variant) || { url: product.imageUrl || variant.imageUrl };
  const url = safeProductImage(selected.url, "/assets/brand/gaeru-logo.webp");
  const count = selected.micCount === 1 || selected.micCount === 2 ? ` data-k9-mic-count="${selected.micCount}"` : "";
  const image = `<img class="variant-thumbnail-image"${count} src="${escapeHtml(url)}" ${artwork?.attributes?.(url, "thumb") || ""} alt="${escapeHtml(alt)}" width="${width}" height="${height}" loading="lazy" decoding="async">`;
  return artwork?.picture?.(image, url, "thumb") || image;
}
function variantOptionImageMarkup(product, variant) {
  const artwork = window.GAERUProductArtwork;
  const selected = artwork?.orderImages?.(product, variant)?.selected || [];
  return selected.map(item => {
    const url = safeProductImage(item.url, "");
    if (!url) return "";
    const label = item.kind === "option" ? `${item.group}: ${formatDisplayLabel(item.value)}` : `Ảnh biến thể: ${variantDisplayLabel(variant) || "Phiên bản đã chọn"}`;
    const image = `<img src="${escapeHtml(url)}" ${artwork?.attributes?.(url, "thumb") || ""} alt="${escapeHtml((product.name || "Sản phẩm") + " · " + label)}" width="36" height="36" loading="lazy" decoding="async">`;
    return `<span class="variant-option-figure"><span class="variant-option-photo">${artwork?.picture?.(image, url, "thumb") || image}</span><span class="variant-option-label">${escapeHtml(label)}</span></span>`;
  }).join("");
}
function optionChoiceImageMarkup(product, name, value) {
  const artwork = window.GAERUProductArtwork;
  const url = safeProductImage(artwork?.optionImage?.(product, name, value), "");
  if (!url) return "";
  const fallbackSrc = safeProductImage(artwork?.thumbSrc?.(url) || url, url);
  const attrs = artwork?.attributes?.(url, "choice") || "";
  const img = `<img class="option-choice-image" src="${escapeHtml(fallbackSrc)}"${attrs ? " " + attrs : ""} alt="" width="40" height="40" loading="lazy" decoding="async">`;
  return artwork?.picture?.(img, url, "choice") || img;
}
function selectedOptionImageUrl(product, variant, preferredGroup = "", preferredValue = "") {
  if (!product) return "";
  const optImg = window.GAERUProductArtwork?.optionImage;
  if (typeof optImg !== "function") return "";
  if (preferredGroup && preferredValue) {
    const direct = safeProductImage(optImg(product, preferredGroup, preferredValue), "");
    if (direct) return direct;
  }
  if (variant?.options) {
    for (const g of product.optionGroups || []) {
      const val = variant.options[g.name];
      if (!val) continue;
      const url = safeProductImage(optImg(product, g.name, val), "");
      if (url) return url;
    }
  }
  return "";
}
function formatPriceRangeHTML(priceStr){if(!priceStr||typeof priceStr!=='string')return escapeHtml(priceStr);const match=/^Từ\s+(.+?)\s+đến\s+(.+)$/i.exec(priceStr.trim());if(!match)return `<span class="vnd-amount">${escapeHtml(priceStr)}</span>`;const low=match[1],high=match[2];return `<span class="price-text-full">Từ <span class="vnd-amount">${escapeHtml(low)}</span> đến <span class="vnd-amount">${escapeHtml(high)}</span></span><span class="price-text-compact"><span class="vnd-amount">${escapeHtml(low)}</span> – <span class="vnd-amount">${escapeHtml(high)}</span></span>`;}
function isStorefrontMarketplaceLink(rawUrl, provider, allProducts = products) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const normalized = normalizeExternalUrl(rawUrl);
  if (!normalized) return false;
  if (Array.isArray(allProducts) && allProducts.length > 1) {
    const field = provider === "shopee" ? "shopeeUrl" : "tiktokShopUrl";
    const sharedCount = allProducts.filter((item) => item && item[field] && normalizeExternalUrl(item[field]) === normalized).length;
    if (sharedCount > 1) return true;
  }
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, "");
    if (provider === "shopee") {
      return host === "shp.ee" || host.endsWith(".shp.ee") || host === "shope.ee" || host.endsWith(".shope.ee") || !pathname;
    }
    if (provider === "tiktok") {
      const pageParam = (parsed.searchParams.get("page") || "").toLowerCase();
      return host === "vt.tiktok.com" || host === "vm.tiktok.com" || pageParam === "tiktokshop" || !pathname;
    }
    return false;
  } catch (_) {
    return false;
  }
}
function productCard(product, compact = false, cardOptions = {}) {
  const variants = product.variants.filter((variant) => variant.active);
  const availableVariants = variants.filter((variant) => variant.stockQuantity > 0);
  const cardImage = window.GAERUProductArtwork?.image(product) || product.imageUrl;
  const matchedSku = typeof cardOptions?.matchedSku === "string" ? cardOptions.matchedSku.trim() : "";
  const searchNote = typeof cardOptions?.searchNote === "string" ? cardOptions.searchNote.trim() : "";
  const rawUrl = `/san-pham/${encodeURIComponent(product.slug)}${matchedSku ? `?sku=${encodeURIComponent(matchedSku)}` : ""}`;
  const pUrl = escapeHtml(rawUrl);
  const isK9 = product.slug === "gaeru-k9" || product.slug === "k9";
  const isG1Ultra = product.slug === "gaeru-g1-ultra" || product.slug === "g1-ultra";
  const cardClass = compact
    ? `product-card ${isG1Ultra ? "product-card-wide" : ""}`
    : "catalog-card";
  const wrapPrice = typeof formatPriceRangeHTML === "function" ? formatPriceRangeHTML : escapeHtml;
  const modelLabel = escapeHtml(product.cardTitle || product.name);
  const available = availableVariants.length > 0;
  const stockLabel = !variants.length ? "Chưa mở bán" : !available ? "Hết hàng" : "";
  const detailsLabel = available ? "Mua ngay" : "Xem chi tiết";
  const detailsPurpose = `${detailsLabel} ${modelLabel}${available ? (matchedSku ? `: mở sẵn ${escapeHtml(matchedSku)}` : ": chọn phiên bản") : ""}`;
  return compact ? `
    <article class="${cardClass}" id="${escapeHtml(product.slug)}" data-kind="${escapeHtml(product.category)}" data-href="${pUrl}">
      <div class="product-copy">
        <p class="eyebrow">${escapeHtml(product.descriptor)}</p>
        <h3>${escapeHtml(product.cardTitle||product.name)}</h3>
        <p>${escapeHtml(String(product.cardSummary||'').replace(/\*\*|__/g,''))}</p>
        ${(()=>{const hasSale=product.variants.some(v=>v.active&&v.promotion);return hasSale?`<p class="price price-original"><span class="price-original-label">Giá gốc </span><del>${wrapPrice(getPriceLabel(product,true))}</del></p>${promotionLabel(product,true)}`:`<p class="price">${wrapPrice(getPriceLabel(product))}</p>`;})()}

      </div>
      ${(img=>window.GAERUProductArtwork?.picture?.(img,cardImage)||img)(`<img class="product-image" src="${escapeHtml(cardImage)}" ${window.GAERUProductArtwork?.attributes?.(cardImage)||''} alt="${escapeHtml(product.imageAlt||product.name)}" width="480" height="400" loading="lazy" decoding="async">`)}
        <div class="card-actions">
          <button class="button button-blue" type="button" data-choose-cart="${escapeHtml(product.slug)}" aria-label="${available ? `Chọn phiên bản ${modelLabel} để thêm vào giỏ hàng` : `${modelLabel}: ${stockLabel}`}" ${available?"":"disabled"}>${available ? "Thêm vào giỏ hàng" : stockLabel}</button>
          <a class="button button-outline" href="${pUrl}" aria-label="${detailsPurpose}">${detailsLabel}</a>
        </div>
    </article>` : `
    <article class="${cardClass}" data-href="${pUrl}">
      <a class="catalog-card-image" href="${pUrl}" aria-label="Xem chi tiết ${escapeHtml(product.cardTitle||product.name)}">
        ${(img=>window.GAERUProductArtwork?.picture?.(img,cardImage)||img)(`<img src="${escapeHtml(cardImage)}" ${window.GAERUProductArtwork?.attributes?.(cardImage)||''} alt="${escapeHtml(product.imageAlt||product.name)}" width="480" height="400" loading="lazy" decoding="async">`)}
      </a>
      <p class="eyebrow">${escapeHtml(product.descriptor)}</p>
      <h2><a href="${pUrl}">${escapeHtml(product.cardTitle||product.name)}</a></h2>
      <p class="catalog-description">${escapeHtml(String(product.cardSummary||'').replace(/\*\*|__/g,''))}</p>
      ${searchNote ? `<p class="catalog-search-note">${escapeHtml(searchNote)}</p>` : ""}
      <div class="catalog-pricing">
        ${(()=>{const hasSale=variants.some(v=>v.promotion);return hasSale?`<p class="price price-original"><span class="price-original-label">Giá gốc </span><del>${wrapPrice(getPriceLabel(product,true))}</del></p>${promotionLabel(product,true)}`:`<p class="catalog-price">${wrapPrice(getPriceLabel(product))}</p>`;})()}
      </div>
      <div class="catalog-actions">
        ${stockLabel ? `<p class="catalog-availability">${stockLabel}</p>` : ""}
        <a class="button button-blue" href="${pUrl}" aria-label="${detailsPurpose}">${detailsLabel}</a>
      </div>
    </article>`;
}

function renderHomeProducts() {
  const grid = document.querySelector(".product-grid");
  if (!grid) return;
  grid.innerHTML = products.length
    ? products.map((product) => productCard(product, true)).join("")
    : '<p class="empty-state">Chưa có sản phẩm được xuất bản.</p>';
  for (const cta of document.querySelectorAll('.home-showcase-grid .home-m3-actions a.button-outline[href^="/san-pham/"]')) {
    const slug = decodeURIComponent((cta.getAttribute("href") || "").split("/").pop().split("?")[0]);
    const prod = products.find((item) => item.slug === slug);
    const available = Boolean(prod && (prod.variants || []).some((variant) => variant.active && variant.stockQuantity > 0));
    cta.textContent = available ? "Mua" : "Xem chi tiết";
    if (prod) {
      cta.setAttribute("aria-label", available ? `Mua ${prod.name}` : `Xem chi tiết ${prod.name} (Hết hàng)`);
    }
  }
  const k9 = products.find((product) => ["k9","gaeru-k9"].includes(product.slug));
  if (k9) {
    const heroImage = document.querySelector(".hero-art img");
    if (heroImage) {
      heroImage.src = "/assets/products/k9.webp";
      heroImage.alt = k9.imageAlt;
    }
  }
  window.GAERUK9Loop?.mountHome();
}

function renderCatalog() {
  window.GAERUProductArtwork?.mountStory();
  const grid = document.querySelector("#catalog-grid");
  if (!grid) return;
  const queryInput = document.querySelector("#catalog-search");
  const count = document.querySelector("#catalog-count");
  const empty = document.querySelector("#catalog-empty");
  const initialQuery = new URLSearchParams(location.search).get("q") || "";
  const categoryParam = new URLSearchParams(location.search).get("category");
  const savedOnly=new URLSearchParams(location.search).get("saved")==="1";
  let selectedCategory = ["audio", "video", "accessory"].includes(categoryParam) ? categoryParam : "all";
  queryInput.value = initialQuery;
  const navigation=document.querySelector('[data-store-products]');
  const categoryArtwork=product=>window.GAERUProductArtwork?.image(product)||product.imageUrl;
  if(navigation)navigation.innerHTML=products.length?products.map(product=>`<a class="store-category" href="/san-pham/${encodeURIComponent(product.slug)}"><span class="category-art">${(img=>window.GAERUProductArtwork?.picture?.(img,categoryArtwork(product))||img)(`<img ${product.slug==='gaeru-k9'?'data-k9-animate':''} src="${escapeHtml(categoryArtwork(product))}" ${window.GAERUProductArtwork?.attributes?.(categoryArtwork(product))||''} alt="" width="144" height="120" decoding="async">`)}</span><span>${escapeHtml(product.name)}</span></a>`).join(''):'<p class="store-navigation-status">Chưa có sản phẩm đang được đăng bán.</p>';
  const savedLinks = document.querySelectorAll("[data-saved-count]");
  const syncSavedVisibility = () => {
    let savedLen = 0;
    try {
      const rawSaved = JSON.parse(localStorage.getItem("gaeru.saved.products.v1") || "[]");
      if (Array.isArray(rawSaved)) savedLen = rawSaved.length;
    } catch (_) {}
    savedLinks.forEach((el) => {
      const m = /\((\d+)\)/.exec(el.textContent || "");
      const n = m ? Number.parseInt(m[1], 10) : savedLen;
      el.hidden = !savedOnly && !(n > 0);
    });
  };
  syncSavedVisibility();
  if (savedLinks.length && typeof MutationObserver === "function") {
    const savedMo = new MutationObserver(syncSavedVisibility);
    savedLinks.forEach((el) => savedMo.observe(el, { childList: true, characterData: true, subtree: true }));
  }
  window.addEventListener?.("storage", syncSavedVisibility);
  window.GAERUK9Loop?.mountHome();
  const dotsRoot = document.querySelector("[data-store-dots]");
  const getVisibleCards = () => [...grid.children].filter((el) => el.classList?.contains("catalog-card") && !el.hidden);
  const getActiveCardIndex = (cards) => {
    if (!cards.length) return 0;
    const origin = cards[0].offsetLeft;
    const scrollLeft = grid.scrollLeft;
    if (scrollLeft + grid.clientWidth >= grid.scrollWidth - 4) return cards.length - 1;
    let best = 0;
    let bestDist = Infinity;
    cards.forEach((card, i) => {
      const dist = Math.abs((card.offsetLeft - origin) - scrollLeft);
      if (dist < bestDist) { bestDist = dist; best = i; }
    });
    return best;
  };
  const scrollToCard = (index) => {
    const cards = getVisibleCards();
    if (!cards.length) return;
    const target = cards[Math.max(0, Math.min(cards.length - 1, index))];
    const origin = cards[0].offsetLeft;
    const maxLeft = Math.max(0, grid.scrollWidth - grid.clientWidth);
    const left = Math.min(maxLeft, Math.max(0, target.offsetLeft - origin));
    const behavior = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    grid.scrollTo({ left, behavior });
  };
  const syncRailDots = () => {
    if (!dotsRoot) return;
    const cards = getVisibleCards();
    const overflowing = grid.scrollWidth > grid.clientWidth + 4;
    if (cards.length <= 1 || !overflowing) {
      dotsRoot.hidden = true;
      return;
    }
    dotsRoot.hidden = false;
    const activeIdx = getActiveCardIndex(cards);
    dotsRoot.querySelectorAll(".store-rail-dot").forEach((dot, i) => {
      const active = i === activeIdx;
      dot.classList.toggle("is-active", active);
      if (active) dot.setAttribute("aria-current", "true");
      else dot.removeAttribute("aria-current");
    });
    const idxEl = dotsRoot.querySelector(".store-rail-index");
    if (idxEl) idxEl.textContent = `${activeIdx + 1} / ${cards.length}`;
  };
  const rebuildRailDots = () => {
    if (!dotsRoot) return;
    const cards = getVisibleCards();
    if (cards.length <= 1) {
      dotsRoot.innerHTML = "";
      dotsRoot.hidden = true;
      return;
    }
    dotsRoot.innerHTML = cards.map((_, i) =>
      `<button type="button" class="store-rail-dot${i === 0 ? " is-active" : ""}" data-store-dot="${i}" aria-label="Xem sản phẩm ${i + 1}/${cards.length}"${i === 0 ? ' aria-current="true"' : ""}></button>`
    ).join("") + `<span class="store-rail-index" aria-live="polite">1 / ${cards.length}</span>`;
    syncRailDots();
  };
  if (dotsRoot) {
    dotsRoot.addEventListener("click", (event) => {
      const dot = event.target.closest("[data-store-dot]");
      if (!dot) return;
      scrollToCard(Number(dot.dataset.storeDot) || 0);
    });
  }
  const updateRail = () => {
    document.querySelectorAll('[data-store-scroll]').forEach(button => {
      button.disabled = Number(button.dataset.storeScroll) < 0 ? grid.scrollLeft <= 2 : grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 2;
    });
    syncRailDots();
  };
  document.querySelectorAll('[data-store-scroll]').forEach(button => button.addEventListener('click', () => {
    const cards = getVisibleCards();
    const dir = Number(button.dataset.storeScroll) < 0 ? -1 : 1;
    if (cards.length > 1) {
      scrollToCard(getActiveCardIndex(cards) + dir);
    } else {
      grid.scrollBy({ left: dir * Math.max(280, grid.clientWidth * 0.8), behavior: typeof matchMedia === "function" && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }
  }));
  grid.addEventListener('scroll', updateRail, {passive:true});
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateRail).observe(grid);

  let guidanceEl = document.querySelector("#catalog-search-guidance");
  if (!guidanceEl && grid.parentElement) {
    guidanceEl = document.createElement("p");
    guidanceEl.id = "catalog-search-guidance";
    guidanceEl.className = "catalog-search-guidance";
    guidanceEl.setAttribute("role", "note");
    guidanceEl.hidden = true;
    grid.before(guidanceEl);
  }
  let accessoriesEl = document.querySelector("#catalog-search-accessories");
  if (!accessoriesEl && grid.parentElement) {
    accessoriesEl = document.createElement("section");
    accessoriesEl.id = "catalog-search-accessories";
    accessoriesEl.className = "catalog-search-accessories";
    accessoriesEl.setAttribute("aria-label", "Phụ kiện kết nối riêng");
    accessoriesEl.hidden = true;
    (dotsRoot || grid).after(accessoriesEl);
  }

  const applyFilters = () => {
    const q = queryInput.value.trim();
    const inspection = window.GAERUCatalogSearch?.inspect
      ? window.GAERUCatalogSearch.inspect(products, q)
      : { products: searchProducts(q), accessories: [], guidance: "", exactSkuBySlug: new Map(), variantNotesBySlug: new Map() };
    const categoryFilter = (product) =>
      (selectedCategory === "all" || product.category === selectedCategory || (selectedCategory === "video" && product.slug === "gaeru-p185")) && (!savedOnly||window.GAERUSavedProducts?.has(product.slug));
    const filteredAccessories = (inspection.accessories || []).filter(categoryFilter);
    const accessorySlugs = new Set(filteredAccessories.map((p) => p.slug));
    const matching = inspection.products.filter((product) => categoryFilter(product) && (!accessorySlugs.size || !accessorySlugs.has(product.slug)));
    grid.innerHTML = matching.map((product) => {
      const resolved = window.GAERUCatalogSearch?.resolveDisplayVariant?.(product, inspection);
      const matchedSku = resolved?.variant?.sku || inspection.exactSkuBySlug?.get?.(product.slug)?.sku || "";
      return productCard(product, false, {
        matchedSku,
        searchNote: inspection.variantNotesBySlug?.get?.(product.slug) || ""
      });
    }).join("");
    count.textContent = `${matching.length} sản phẩm`;
    if (guidanceEl) {
      guidanceEl.textContent = inspection.guidance || "";
      guidanceEl.hidden = !inspection.guidance || (!matching.length && !filteredAccessories.length);
    }
    if (accessoriesEl) {
      if (filteredAccessories.length) {
        accessoriesEl.innerHTML = `<p class="catalog-accessories-heading">Phụ kiện chuyển đổi riêng (không phải micro):</p><div class="catalog-accessories-list">${filteredAccessories.map((acc) => `<a class="catalog-accessory-pill" href="/san-pham/${encodeURIComponent(acc.slug)}">${escapeHtml(acc.name)} · ${escapeHtml(getPriceLabel(acc))} ↗</a>`).join("")}</div>`;
        accessoriesEl.hidden = false;
      } else {
        accessoriesEl.innerHTML = "";
        accessoriesEl.hidden = true;
      }
    }
    empty.hidden = matching.length > 0 || filteredAccessories.length > 0;
    if(savedOnly)empty.textContent="Chưa có sản phẩm đã lưu phù hợp trên trình duyệt này.";
    grid.scrollLeft = 0;
    rebuildRailDots();
    updateRail();
    window.GAERUAutoRail?.mount();
  };

  queryInput.addEventListener("input", applyFilters);
  applyFilters();
}

function safeProductImage(value, fallback = '/assets/products/k9.webp') {
 const image=String(value||'').replace(/^https?:\/\/(?:www\.)?gaeru\.com(?=\/)/i,'').replace(/^assets\//,'/assets/');
 return /^\/(?:assets\/products\/|api\/catalog-images\/|media\/products\/)[a-zA-Z0-9/_.?=&%+-]+$/.test(image) ? image : fallback;
}
function resolveSafeStageArtwork(product, variant, { preferredGroup = "", preferredValue = "" } = {}) {
  const artwork = window.GAERUProductArtwork;
  const fallbackBase = safeProductImage(product?.imageUrl, "/assets/brand/gaeru-logo.webp");
  const fallbackArt = variant && artwork?.variantImage
    ? (() => {
        const vi = artwork.variantImage(product, variant);
        const safeVi = safeProductImage(vi?.url, "");
        return safeVi ? { url: safeVi, micCount: vi.micCount ?? null } : { url: fallbackBase, micCount: null };
      })()
    : { url: safeProductImage(variant?.imageUrl || product?.imageUrl, fallbackBase), micCount: null };
  if (artwork?.stageImage) {
    const candidate = artwork.stageImage(product, variant, { preferredGroup, preferredValue });
    const safeUrl = safeProductImage(candidate?.url, "");
    if (safeUrl) {
      return {
        url: safeUrl,
        source: candidate.source || "product-default",
        micCount: candidate.micCount ?? null,
        fallbackUrl: safeUrl !== fallbackArt.url ? fallbackArt.url : "/assets/brand/gaeru-logo.webp",
        fallbackMicCount: safeUrl !== fallbackArt.url ? fallbackArt.micCount : null
      };
    }
  }
  const optUrl = typeof selectedOptionImageUrl === "function"
    ? selectedOptionImageUrl(product, variant, preferredGroup, preferredValue)
    : "";
  if (optUrl) {
    return {
      url: optUrl,
      source: "option",
      micCount: null,
      fallbackUrl: optUrl !== fallbackArt.url ? fallbackArt.url : "/assets/brand/gaeru-logo.webp",
      fallbackMicCount: optUrl !== fallbackArt.url ? fallbackArt.micCount : null
    };
  }
  return {
    url: fallbackArt.url,
    source: fallbackArt.micCount ? "k9-default" : "product-default",
    micCount: fallbackArt.micCount,
    fallbackUrl: fallbackArt.url !== "/assets/brand/gaeru-logo.webp" ? "/assets/brand/gaeru-logo.webp" : "",
    fallbackMicCount: null
  };
}

async function loadAndRenderBundles(product, currentVariantId) {
  const container = document.querySelector("[data-product-bundles-wrap]");
  if (!container) return;
  try {
    const res = await fetch(`/api/products/${encodeURIComponent(product.slug)}/bundles`);
    if (!res.ok) return;
    const { bundles } = await res.json();
    if (!bundles || !bundles.length) {
      container.innerHTML = "";
      return;
    }
    window.__currentBundles = bundles;
    const liveVariantId = document.querySelector("#product-variant")?.value || currentVariantId;
    renderBundlesHtml(container, bundles, liveVariantId);
    updateAllBundleCards(liveVariantId);
  } catch (_) {}
}

function bundlePrimaryItem(bundle, selectedVariantId) {
  return selectedVariantId
    ? bundle.primaryItems?.find(item => item.variantId === selectedVariantId)
    : bundle.primaryItems?.[0];
}

function planBundleCartAddition(bundle, selectedVariantId, accessoryIds, cart) {
  const primary = bundlePrimaryItem(bundle, selectedVariantId);
  if (!primary) return { error: "Phiên bản đang chọn không áp dụng combo này. Vui lòng chọn phiên bản phù hợp.", additions: [] };
  if (!accessoryIds.length) return { error: "Vui lòng chọn ít nhất một sản phẩm mua kèm.", additions: [] };
  const required = new Map();
  for (const item of [primary, ...accessoryIds.map(id => bundle.bundledItems?.find(item => item.variantId === id))]) {
    const quantity = Number(item?.minQuantity ?? 1);
    if (!item || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return { error: "Thông tin combo đã thay đổi. Vui lòng tải lại sản phẩm.", additions: [] };
    }
    const existing = required.get(item.variantId);
    required.set(item.variantId, { item, quantity: quantity + (existing?.quantity || 0) });
  }
  const additions = [];
  for (const [variantId, { item, quantity }] of required) {
    const selected = cartRows([{ variantId, quantity: 1 }])[0];
    const catalogStock = Number(selected?.variant.stockQuantity);
    const bundleStock = Number(item.stockQuantity ?? catalogStock);
    const stock = Math.min(catalogStock, bundleStock);
    const alreadyInCart = cart.filter(row => row.variantId === variantId).reduce((sum, row) => sum + row.quantity, 0);
    const remaining = Number.isFinite(stock) ? Math.max(0, Math.min(99, stock) - alreadyInCart) : 0;
    if (!selected || selected.variant.active === false || selected.product.active === false || quantity > remaining) {
      const label = item.variantName || item.productName || "Sản phẩm";
      return { error: `Không thể thêm đủ combo: ${label} cần thêm ${quantity}, hiện chỉ có thể thêm ${remaining}. Giỏ hàng chưa thay đổi.`, additions: [] };
    }
    additions.push({ variantId, quantity });
  }
  return { error: "", additions };
}

function updateBundleCardPricing(card, bundle, selectedVariantId = document.querySelector("#product-variant")?.value) {
  const primaryItem = bundlePrimaryItem(bundle, selectedVariantId);
  const primaryMinQty = Math.max(1, Number(primaryItem?.minQuantity) || 1);
  const primaryPrice = primaryItem ? primaryItem.priceVnd * primaryMinQty : 0;

  const primaryCard = card.querySelector(".primary-card");
  if (primaryCard && primaryItem) {
    const imgEl = primaryCard.querySelector("img");
    if (imgEl && primaryItem.imageUrl) imgEl.src = safeProductImage(primaryItem.imageUrl);
    const titleEl = primaryCard.querySelector("strong");
    if (titleEl) titleEl.textContent = primaryItem.productName;
    const varEl = primaryCard.querySelector("small");
    if (varEl) varEl.textContent = `${formatDisplayLabel(primaryItem.variantName)} · Số lượng: ${primaryMinQty}`;
    const priceEl = primaryCard.querySelector(".item-price");
    if (priceEl) priceEl.textContent = formatPrice(primaryItem.priceVnd);
  }

  const checkedBoxes = [...(card.querySelectorAll("[data-bundle-accessory]:checked") || [])];
  for (const box of card.querySelectorAll("[data-bundle-accessory]")) {
    const item = bundle.bundledItems?.find(item => item.variantId === box.dataset.bundleAccessory);
    const label = box.closest('.secondary-card')?.querySelector('small');
    if (item && label) label.textContent = `${formatDisplayLabel(item.variantName)} · Số lượng: ${Math.max(1, Number(item.minQuantity) || 1)}`;
  }
  let secondaryTotal = 0;
  for (const box of checkedBoxes) {
    const secItem = bundle.bundledItems?.find(it => it.variantId === box.dataset.bundleAccessory);
    if (secItem) secondaryTotal += secItem.priceVnd * (secItem.minQuantity || 1);
  }
  const originalTotal = primaryPrice + secondaryTotal;
  let discount = 0;
  const totalBundledCount = Array.isArray(bundle.bundledItems) ? bundle.bundledItems.length : 0;
  if (checkedBoxes.length > 0) {
    if (bundle.discountType === 'percent') {
      discount = Math.floor(secondaryTotal * bundle.discountValue / 100);
    } else {
      const cap = (totalBundledCount > 0 && checkedBoxes.length >= totalBundledCount) ? originalTotal : secondaryTotal;
      discount = Math.min(cap, bundle.discountValue);
    }
  }
  const finalTotal = Math.max(0, originalTotal - discount);
  const origEl = card.querySelector(`[data-bundle-orig="${bundle.id}"]`);
  const finalEl = card.querySelector(`[data-bundle-final="${bundle.id}"]`);
  if (origEl) origEl.textContent = formatPrice(originalTotal);
  if (finalEl) finalEl.textContent = formatPrice(finalTotal);
  const addBtn = card.querySelector(`[data-add-bundle="${bundle.id}"]`);
  const plan = planBundleCartAddition(bundle, selectedVariantId, checkedBoxes.map(box => box.dataset.bundleAccessory), readCart());
  if (addBtn) addBtn.disabled = Boolean(plan.error) || addBtn.dataset.addingLock === "1";
  const feedback = card.querySelector(`[data-bundle-feedback="${bundle.id}"]`);
  if (feedback) feedback.textContent = plan.error;
  const badge = card.querySelector('.bundle-badge');
  if (badge) badge.textContent = plan.error ? 'Chưa thể thêm' : `-${bundle.discountType === 'percent' ? bundle.discountValue + '%' : formatPrice(discount)}`;
}

function updateAllBundleCards(selectedVariantId) {
  const container = document.querySelector("[data-product-bundles-wrap]");
  if (!container || !window.__currentBundles) return;
  for (const bundle of window.__currentBundles) {
    const card = container.querySelector(`[data-bundle-id="${bundle.id}"]`);
    if (card) updateBundleCardPricing(card, bundle, selectedVariantId);
  }
}

function renderBundlesHtml(container, bundles, currentVariantId) {
  if (!container || !bundles) return;
  container.innerHTML = bundles.map(b => {
    const primaryItem = bundlePrimaryItem(b, currentVariantId) || b.primaryItems?.[0];
    const bundledItems = b.bundledItems || [];
    if (!primaryItem || !bundledItems.length) return "";
    const plan = planBundleCartAddition(b, currentVariantId, bundledItems.map(item => item.variantId), readCart());
    return `
      <section class="product-bundle-cross-sell" data-bundle-id="${escapeHtml(b.id)}">
        <div class="bundle-header">
          <h3 class="bundle-title">
            <span>Ưu đãi mua kèm: ${escapeHtml(b.title)}</span>
            <span class="bundle-badge">${plan.error ? 'Chưa thể thêm' : '-' + (b.discountType === 'percent' ? b.discountValue + '%' : formatPrice(b.discountValue))}</span>
          </h3>
          ${b.description ? `<p class="bundle-desc">${escapeHtml(b.description)}</p>` : ''}
        </div>
        <div class="bundle-items-flow">
          <div class="bundle-item-card primary-card">
            <img src="${escapeHtml(safeProductImage(primaryItem.imageUrl))}" alt="${escapeHtml(primaryItem.productName)}" width="52" height="52" loading="lazy" fetchpriority="low">
            <div class="bundle-item-info">
              <strong>${escapeHtml(primaryItem.productName)}</strong>
              <small>${escapeHtml(formatDisplayLabel(primaryItem.variantName))} · Số lượng: ${Math.max(1, Number(primaryItem.minQuantity) || 1)}</small>
              <span class="item-price">${formatPrice(primaryItem.priceVnd)}</span>
            </div>
          </div>
          <span class="bundle-plus-icon" aria-hidden="true">+</span>
          ${bundledItems.map(item => `
            <div class="bundle-item-card secondary-card">
              <label class="bundle-accessory-choice">
                <input type="checkbox" data-bundle-accessory="${escapeHtml(item.variantId)}" checked>
                <img src="${escapeHtml(safeProductImage(item.imageUrl))}" alt="${escapeHtml(item.productName)}" width="52" height="52" loading="lazy" fetchpriority="low">
                <div class="bundle-item-info">
                  <strong>${escapeHtml(item.productName)}</strong>
                  <small>${escapeHtml(formatDisplayLabel(item.variantName))} · Số lượng: ${Math.max(1, Number(item.minQuantity) || 1)}</small>
                  <span class="item-price">${formatPrice(item.priceVnd)}</span>
                </div>
              </label>
            </div>
          `).join('<span class="bundle-plus-icon" aria-hidden="true">+</span>')}
        </div>
        <div class="bundle-footer">
          <div class="bundle-price-box">
            <span class="bundle-original-price" data-bundle-orig="${escapeHtml(b.id)}">${formatPrice(b.originalComboTotal)}</span>
            <strong class="bundle-final-price" data-bundle-final="${escapeHtml(b.id)}">${formatPrice(b.discountedComboTotal)}</strong>
          </div>
          <button type="button" class="button button-blue bundle-add-button" data-add-bundle="${escapeHtml(b.id)}"${plan.error ? ' disabled' : ''}>
            Thêm combo vào giỏ
          </button>
        </div>
        <p class="bundle-feedback" data-bundle-feedback="${escapeHtml(b.id)}" role="status" aria-live="polite">${escapeHtml(plan.error)}</p>
      </section>
    `;
  }).join("");
}

async function addBundleToCart(button) {
  if (button.disabled || button.dataset.addingLock === "1") return;
  const card = button.closest("[data-bundle-id]");
  let bundle = (window.__currentBundles || []).find(item => item.id === button.dataset.addBundle);
  if (!bundle || !card) return;
  const feedback = card.querySelector('[data-bundle-feedback]');
  const selectedVariantId = document.querySelector('#product-variant')?.value || '';
  const selectedAccessories = () => [...card.querySelectorAll('[data-bundle-accessory]:checked')].map(box => box.dataset.bundleAccessory);
  const accessoryIds = selectedAccessories();
  const initialPlan = planBundleCartAddition(bundle, selectedVariantId, accessoryIds, readCart());
  if (initialPlan.error) {
    if (feedback) feedback.textContent = initialPlan.error;
    button.disabled = true;
    return;
  }
  const owner = cartOwner();
  let unavailable = false;
  button.dataset.addingLock = "1";
  button.disabled = true;
  try {
    const primary = bundlePrimaryItem(bundle, selectedVariantId);
    const slug = primary?.productSlug || cartRows([{ variantId: primary?.variantId, quantity: 1 }])[0]?.product.slug;
    if (!slug) throw new Error('Không thể xác minh combo. Vui lòng tải lại sản phẩm.');
    let data;
    try {
      const response = await fetch(`/api/products/${encodeURIComponent(slug)}/bundles`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('Bundle refresh failed');
      data = await response.json();
      if (!Array.isArray(data?.bundles)) throw new Error('Invalid bundle refresh response');
    } catch (_) {
      throw new Error('Chưa thể kiểm tra combo. Giỏ hàng chưa thay đổi, vui lòng thử lại.');
    }
    const refreshed = data?.bundles?.find(item => item.id === bundle.id);
    if (!refreshed) {
      unavailable = true;
      throw new Error('Combo hiện không còn áp dụng. Giỏ hàng chưa thay đổi.');
    }
    bundle = refreshed;
    window.__currentBundles = window.__currentBundles.map(item => item.id === bundle.id ? bundle : item);
    for (const item of [...(bundle.primaryItems || []), ...(bundle.bundledItems || [])]) {
      const variant = cartRows([{ variantId: item.variantId, quantity: 1 }])[0]?.variant;
      if (variant && Number.isFinite(Number(item.stockQuantity))) variant.stockQuantity = Number(item.stockQuantity);
      if (variant && Number.isFinite(Number(item.priceVnd))) variant.priceVnd = Number(item.priceVnd);
    }
    updateBundleCardPricing(card, bundle);
    if (owner !== cartOwner() || selectedVariantId !== (document.querySelector('#product-variant')?.value || '') ||
        accessoryIds.slice().sort().join(',') !== selectedAccessories().sort().join(',')) {
      throw new Error('Lựa chọn hoặc tài khoản đã thay đổi. Vui lòng kiểm tra combo và thử lại.');
    }
    const cart = readCart();
    const plan = planBundleCartAddition(bundle, selectedVariantId, accessoryIds, cart);
    if (plan.error) throw new Error(plan.error);
    if (JSON.stringify(plan.additions) !== JSON.stringify(initialPlan.additions)) {
      throw new Error('Số lượng combo đã thay đổi. Vui lòng kiểm tra số lượng mới và thêm lại.');
    }
    // All selected rows must fit before any local cart mutation. Never cap an
    // individual row and then report that the complete combo was added.
    for (const addition of plan.additions) {
      const existing = cart.find(item => item.variantId === addition.variantId);
      if (existing) existing.quantity += addition.quantity;
      else cart.push({ ...addition });
    }
    if (writeCart(cart)) {
      if (feedback) feedback.textContent = `Đã thêm combo ${bundle.title} vào giỏ hàng!`;
      document.dispatchEvent(new CustomEvent('gaeru:open-cart'));
    }
  } catch (error) {
    if (feedback) feedback.textContent = error.message || 'Chưa thể thêm combo. Giỏ hàng chưa thay đổi.';
  } finally {
    delete button.dataset.addingLock;
    button.disabled = unavailable || Boolean(planBundleCartAddition(bundle, document.querySelector('#product-variant')?.value, selectedAccessories(), readCart()).error);
  }
}

function canUseVariantGroups(variants, groups) {
  if (!groups.length) return false;
  const combinations = new Set();
  for (const variant of variants) {
    const options = variant.options || {};
    if (groups.some(group => !Object.hasOwn(options, group.name) || typeof options[group.name] !== "string" || !options[group.name])) return false;
    const values = groups.map(group => options[group.name]);
    const combination = JSON.stringify(values);
    if (combinations.has(combination)) return false;
    combinations.add(combination);
  }
  return true;
}

function renderProduct() {
  const root = document.querySelector("#product-detail");
  if (!root) return;
  const searchParams = new URLSearchParams(location.search);
  const slug = (searchParams.get("id") || searchParams.get("slug") || (location.pathname.startsWith("/san-pham/") ? decodeURIComponent(location.pathname.split("/").pop()) : null));
  const product = products.find((item) => item.slug === slug || item.slug === "gaeru-"+slug);
  if (!product) {
    root.innerHTML = `<section class="not-found section-wrap"><p class="eyebrow">Không tìm thấy sản phẩm</p><h1>Sản phẩm này chưa có hoặc đang được cập nhật.</h1><a class="button button-blue" href="/cua-hang">Quay lại cửa hàng</a></section>`;
    return;
  }
  const variants = product.variants.filter((variant) => variant.active);
  const selected = null;
  const saleVariants = variants.filter(v => v.promotion);
  const flashVariants = saleVariants.filter(v => v.promotion.type === 'flash');
  const hasFlash = flashVariants.length > 0;
  const hasSale = saleVariants.length > 0;
  const initialFlashEnd = flashVariants.map(v => new Date(v.promotion.endsAt).getTime()).sort((a,b)=>a-b)[0];
  const initialSalePrice = getPriceLabel(product, false);
  const initialOriginalPrice = getPriceLabel(product, true);
  let initialDiscountPercent = 0;
  if (hasSale) {
    // GAERU F-17: Compute exact discount percentage per individual variant to prevent mismatched cross-SKU mixing
    const discounts = saleVariants.map(v => {
      const orig = v.originalPriceVnd ?? v.priceVnd;
      return orig > v.priceVnd ? Math.round((1 - v.priceVnd / orig) * 100) : 0;
    });
    initialDiscountPercent = Math.max(0, ...discounts);
  }
  const priceBoxHtml = `<div class="product-price-box ${hasFlash ? 'is-flash' : ''}" data-price-box><div class="product-flash-header" data-flash-header ${hasFlash ? '' : 'hidden'}><div class="flash-badge-wrap"><span class="flash-badge-icon" aria-hidden="true">⚡</span><strong class="promotion-badge flash-badge-pill">FLASH SALE</strong></div><div class="flash-timer-wrap"><span class="flash-timer-label">Kết thúc sau</span><span class="sale-countdown store-sale-countdown" data-selected-countdown ${initialFlashEnd ? `data-sale-end="${new Date(initialFlashEnd).toISOString()}"` : ''}></span></div></div><div class="product-price-body"><div class="product-price-main"><span class="detail-price ${hasFlash ? 'detail-price-flash' : ''}" data-selected-price>${formatPriceRangeHTML(initialSalePrice)}</span><span class="flash-price-tag" data-flash-tag ${hasFlash ? '' : 'hidden'}>Giá Flash Sale</span></div><div class="product-price-sub" data-price-sub ${hasSale ? '' : 'hidden'}><span class="price-original" data-selected-original><span class="price-original-label">Giá gốc: </span><del data-selected-original-price>${escapeHtml(initialOriginalPrice)}</del></span><span class="promotion-discount-badge" data-selected-discount ${initialDiscountPercent ? '' : 'hidden'}>-${initialDiscountPercent}%</span></div></div></div>`;
  const seoDescriptor=String(product.descriptor||'').replace(/\*\*/g,'').replace(/\s+/g,' ').trim();
  const seoLabel=(seoDescriptor||'Thiết bị sáng tạo GAERU').toLocaleLowerCase('vi').replace(/\bai\b/g,'AI');
  document.title=product.name+' — '+seoLabel.charAt(0).toLocaleUpperCase('vi')+seoLabel.slice(1);
  const breadcrumb = document.querySelector("#breadcrumb-product");
  if (breadcrumb) breadcrumb.textContent = product.name;
  const availableGroups = window.GAERUVariantChoices?.groups(variants,product.optionGroups)||[];
  const optionGroups = canUseVariantGroups(variants, availableGroups) ? availableGroups : [];
  const visualOptions=optionGroups.length?optionGroups.map(g=>`<div class="product-choice-group"><p>${escapeHtml(g.name)}</p><div class="product-choice-buttons" role="group" aria-label="${escapeHtml(g.name)}">${g.values.map(value=>`<button type="button" data-option-group="${escapeHtml(g.name)}" data-option-value="${escapeHtml(value)}" aria-pressed="false">${optionChoiceImageMarkup(product,g.name,value)}${escapeHtml(formatDisplayLabel(value))}</button>`).join("")}</div></div>`).join(""):`<div class="product-variant-grid">${variants.map(v=>`<button class="product-variant-card" type="button" data-visual-variant="${escapeHtml(v.id)}" aria-pressed="false">${escapeHtml(variantDisplayLabel(v))}<small>${formatPrice(v.priceVnd)}${v.stockQuantity?"":" · Hết hàng"}</small></button>`).join("")}</div>`;
  const variantField = variants.length ? `${visualOptions}<label class="variant-select-label variant-select-internal" for="product-variant">Phiên bản
      <select id="product-variant">
        <option value="" disabled selected>Chọn phiên bản</option>
        ${variants.map((variant) => {
          const displayName = variantDisplayLabel(variant);
          const options = Object.entries(variant.options || {}).map(([key, value]) => `${key}: ${formatDisplayLabel(value)}`).join(" · ");
          const normText = (v) => typeof normalizeSearchText === "function" ? normalizeSearchText(v) : String(v || "").toLowerCase().trim();
          const label = [displayName, options && normText(options) !== normText(displayName) ? options : "", `SKU ${variant.sku}`, variant.stockQuantity ? "" : "Hết hàng"].filter(Boolean).join(" — ");
          return `<option value="${escapeHtml(variant.id)}"  ${variant.stockQuantity ? "" : "disabled"}>${escapeHtml(label)} · ${formatPrice(variant.priceVnd)}</option>`;
        }).join("")}
      </select>
    </label>
    ${priceBoxHtml}` : `
    <p class="detail-price">Chưa có phiên bản để đặt hàng</p>`;

  const existingHeroNode = root.querySelector('.product-detail-art > picture, .product-detail-art > [data-product-main-image]');
  const existingHeroImg = existingHeroNode?.matches?.('img') ? existingHeroNode : existingHeroNode?.querySelector?.('[data-product-main-image]');
  const expectedHeroPath = safeProductImage(product.imageUrl).split('?')[0];
  const existingHeroPath = (existingHeroImg?.getAttribute?.('src') || '').split('?')[0];
  const reuseHeroNode = Boolean(existingHeroNode && existingHeroImg && existingHeroPath && existingHeroPath === expectedHeroPath);
  if (reuseHeroNode) existingHeroNode.remove?.();

  root.innerHTML = `
    <header class="product-purchase-heading section-wrap"><p class="eyebrow">${escapeHtml(product.descriptor)}</p><h1>Mua ${escapeHtml(product.name)}</h1>${hasFlash ? `<div class="product-heading-flash-badge"><span class="flash-badge-icon" aria-hidden="true">⚡</span><span class="flash-badge-text">FLASH SALE ĐANG DIỄN RA ${initialDiscountPercent ? `· Tiết kiệm tới ${initialDiscountPercent}%` : ''}</span></div>` : ''}${product.cardSummary?`<p class="product-purchase-intro">${escapeHtml(product.cardSummary)}</p>`:''}<div class="purchase-intro-links"><a class="text-link" href="#product-information">Thông tin chi tiết ↓</a></div></header>
    <section class="product-detail section-wrap" aria-label="Chọn phiên bản ${escapeHtml(product.name)}">
      <div class="product-detail-art">${(img=>window.GAERUProductArtwork?.picture?.(img,safeProductImage(product.imageUrl),true)||img)(`<img loading="eager" fetchpriority="high" decoding="async" width="800" height="800" data-product-main-image src="${escapeHtml(safeProductImage(product.imageUrl))}" ${window.GAERUProductArtwork?.attributes?.(safeProductImage(product.imageUrl),true)||''} alt="${escapeHtml(product.imageAlt||product.name)}">`)}<div class="product-gallery-thumbnails product-thumbs">${[...new Set([product.imageUrl,...(product.gallery||[])])].map((url,i)=>`<button type="button" data-gallery-image="${escapeHtml(url)}" aria-label="Xem ảnh ${i+1}" aria-pressed="${url===product.imageUrl}">${(img=>window.GAERUProductArtwork?.picture?.(img,url,'thumb')||img)(`<img src="${escapeHtml(url)}" ${window.GAERUProductArtwork?.attributes?.(url,'thumb')||''} alt="" width="74" height="74" loading="lazy" fetchpriority="low" decoding="async">`)}</button>`).join("")}</div></div>
      <div class="product-detail-copy">
        <h2 class="product-config-heading">Phiên bản. <span>${(product.variants || []).some(v => /type-?c|lightning|usb|3\.5mm|chân cắm|kết nối/i.test(`${v.name || ""} ${JSON.stringify(v.options || {})}`)) ? "Chọn kết nối phù hợp với bạn." : "Chọn cấu hình phù hợp với bạn."}</span></h2>
        ${variantField}
        ${window.GAERUDescription?.warrantyNotice?.(product) || '<p><a href="/chinh-sach/giao-hang-doi-tra#bao-hanh">Chính sách bảo hành và đổi, trả</a></p>'}
        <div class="detail-actions">
          <button class="button button-blue buy-now-button" type="button" data-buy-now="" disabled>Mua ngay</button>
          <button class="button button-blue" type="button" data-add-to-cart="" disabled>Thêm vào giỏ</button>
        </div>
        <p class="cart-feedback" data-cart-feedback aria-live="polite"></p>
        <section class="product-delivery" aria-label="Thông tin giao hàng"><svg viewBox="0 0 32 28" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2 3h18v18H2zM20 10h6l4 6v5H20"/><circle cx="8" cy="22" r="3" fill="white"/><circle cx="25" cy="22" r="3" fill="white"/></svg><div><h3>Giao hàng</h3><p class="stock-note" data-stock-note>Vui lòng chọn phiên bản</p><p>Xem phí giao hàng khi thanh toán.</p><details data-delivery-details><summary>Nhận thông tin giao hàng ⊕</summary><div data-delivery-content>Đang tải thông tin…</div></details></div></section>
        ${(product.shopeeUrl || product.tiktokShopUrl) ? (() => {
          const shopeeIsStorefront = product.shopeeUrl ? isStorefrontMarketplaceLink(product.shopeeUrl, "shopee") : false;
          const tiktokIsStorefront = product.tiktokShopUrl ? isStorefrontMarketplaceLink(product.tiktokShopUrl, "tiktok") : false;
          const allStorefront = (!product.shopeeUrl || shopeeIsStorefront) && (!product.tiktokShopUrl || tiktokIsStorefront);
          const dividerText = allStorefront ? "Hoặc ghé gian hàng GAERU tại" : "Hoặc đặt mua chính hãng tại";
          const shopeeLabel = shopeeIsStorefront ? "Ghé gian hàng Shopee" : "Mua ở Shopee";
          const tiktokLabel = tiktokIsStorefront ? "Ghé gian hàng TikTok" : "Mua ở TikTok Shop";
          return `
        <div class="product-marketplace-actions" aria-label="${allStorefront ? "Ghé gian hàng GAERU trên sàn thương mại điện tử" : "Đặt mua qua sàn thương mại điện tử"}">
          <div class="marketplace-divider"><span>${dividerText}</span></div>
          <div class="marketplace-buttons">
            ${product.shopeeUrl ? `<a class="button button-marketplace button-shopee" href="${escapeHtml(normalizeExternalUrl(product.shopeeUrl))}" target="_blank" rel="noopener noreferrer"${shopeeIsStorefront ? ' aria-label="Ghé gian hàng GAERU trên Shopee"' : ''}><svg class="marketplace-icon shopee-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M19.467 7.424A3.01 3.01 0 0 0 16.5 5.002H15V4a3 3 0 0 0-6 0v1.002H7.5a3.01 3.01 0 0 0-2.967 2.422L3.05 18.25A2 2 0 0 0 5.016 20.5h13.968a2 2 0 0 0 1.966-2.25l-1.483-10.826ZM10.5 4a1.5 1.5 0 0 1 3 0v1.002h-3V4Zm-3 3.002h1.5v1.5a.75.75 0 0 0 1.5 0v-1.5h3v1.5a.75.75 0 0 0 1.5 0v-1.5H16.5a1.505 1.505 0 0 1 1.483 1.21l1.322 9.645a.5.5 0 0 1-.492.563H5.187a.5.5 0 0 1-.492-.563l1.322-9.645A1.505 1.505 0 0 1 7.5 7.002Zm5.714 5.344a.75.75 0 0 0-.964.44c-.31.815-.815 1.134-1.41 1.134-.73 0-1.2-.42-1.2-1.04 0-.825.962-1.205 2.1-1.458.12-.027.24-.055.362-.085a.75.75 0 1 0-.36-1.456c-.097.024-.194.047-.291.068-1.57.348-3.31 1.055-3.31 2.931 0 1.58 1.233 2.54 2.7 2.54 1.348 0 2.274-.755 2.813-1.63a.75.75 0 0 0-.44-.944Z"/></svg><span>${shopeeLabel}</span></a>` : ''}
            ${product.tiktokShopUrl ? `<a class="button button-marketplace button-tiktok" href="${escapeHtml(normalizeExternalUrl(product.tiktokShopUrl))}" target="_blank" rel="noopener noreferrer"${tiktokIsStorefront ? ' aria-label="Ghé gian hàng GAERU trên TikTok Shop"' : ''}><svg class="marketplace-icon tiktok-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="#25F4EE" d="M19.321 5.562a5.122 5.122 0 0 1-.443-.258 6.228 6.228 0 0 1-1.137-.966c-.349-.387-.714-.852-.892-1.338h-2.147v13.435a2.53 2.53 0 0 1-2.529 2.529 2.53 2.53 0 0 1-2.529-2.529 2.53 2.53 0 0 1 2.529-2.529c.348 0 .678.071.979.198v-3.136a5.67 5.67 0 0 0-.979-.086 5.666 5.666 0 0 0-5.666 5.666 5.666 5.666 0 0 0 5.666 5.666 5.666 5.666 0 0 0 5.666-5.666V8.918a8.963 8.963 0 0 0 5.257 1.677V7.459a5.792 5.792 0 0 1-3.775-1.897z"/><path fill="#FE2C55" d="M20.485 6.687c-.38-.073-.78-.124-1.164-.124a5.79 5.79 0 0 1-3.619-1.258 5.76 5.76 0 0 1-1.428-1.743h-2.147v13.435a2.53 2.53 0 0 1-2.529 2.529 2.53 2.53 0 0 1-2.529-2.529 2.53 2.53 0 0 1 2.529-2.529c.348 0 .678.071.979.198v-3.136a5.67 5.67 0 0 0-.979-.086 5.666 5.666 0 0 0-5.666 5.666 5.666 5.666 0 0 0 5.666 5.666 5.666 5.666 0 0 0 5.666-5.666V8.918a8.963 8.963 0 0 0 5.257 1.677V7.459c-.43 0-.853-.081-1.265-.245a5.77 5.77 0 0 1-2.434-1.527z"/><path fill="#FFFFFF" d="M19.589 6.686a4.793 4.793 0 0 1-3.77-4.245V2h-3.445v13.672a2.896 2.896 0 0 1-5.201 1.743 2.897 2.897 0 0 1 2.317-4.639c.33 0 .647.055.943.157V9.42a6.36 6.36 0 0 0-.943-.073 6.34 6.34 0 0 0-6.34 6.341 6.34 6.34 0 0 0 6.34 6.34 6.341 6.341 0 0 0 6.34-6.34V9.043a8.163 8.163 0 0 0 4.758 1.517V7.114a4.82 4.82 0 0 1-1-.428Z"/></svg><span>${tiktokLabel}</span></a>` : ''}
          </div>
        </div>`;
        })() : ''}
        <div data-product-bundles-wrap></div>
        <section class="product-save-later"><h3>Vẫn chưa thể quyết định?</h3><p>Lưu sản phẩm để dễ dàng quay lại xem trên trình duyệt này.</p><button type="button" class="save-product-button" data-save-product="${escapeHtml(product.slug)}" aria-pressed="false">Lưu để xem lại sau</button><a href="/cua-hang?saved=1">Xem sản phẩm đã lưu ↗</a><p role="status" aria-live="polite"></p></section>
        <section class="product-shopping-help"><svg viewBox="0 0 32 30" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M3 3h20v17H10l-6 6v-6H3zM23 10h6v15h-7l-4 4v-9"/></svg><div><h3>Trợ giúp mua sắm.</h3><p><button type="button" class="chat-product-button" data-product-chat="${escapeHtml(product.slug)}">Chat ngay ↗</button> hoặc gọi <a href="tel:0829191080">082 919 1080</a>.</p><small>AI hỗ trợ trước; chọn Gặp nhân viên khi cần.</small></div></section>
      </div>
    </section>
    <section class="product-information section-wrap" id="product-information">${window.GAERUDescription?.informationHeader?.(product.slug)||`<header><p class="eyebrow">TÌM HIỂU SẢN PHẨM</p><h2>${escapeHtml(product.name)}. <span>Chi tiết cho lựa chọn của bạn.</span></h2></header>`}${window.GAERUDescription?window.GAERUDescription.render(product):`<p class="detail-description">${escapeHtml(product.description)}</p>`}</section>
    <section class="detail-more"><p class="eyebrow">Khám phá thêm</p><h2>Thiết bị khác. Cùng cảm hứng.</h2><a class="text-link" href="/cua-hang">Xem toàn bộ cửa hàng <span aria-hidden="true">›</span></a></section>`;
  if (reuseHeroNode && existingHeroNode) {
    const freshHeroNode = root.querySelector('.product-detail-art > picture, .product-detail-art > [data-product-main-image]');
    if (freshHeroNode && typeof freshHeroNode.replaceWith === 'function') {
      existingHeroImg.setAttribute('loading', 'eager');
      existingHeroImg.setAttribute('fetchpriority', 'high');
      existingHeroImg.setAttribute('width', '800');
      existingHeroImg.setAttribute('height', '800');
      freshHeroNode.replaceWith(existingHeroNode);
    }
  }

  const selector = root.querySelector("#product-variant");
  const countdown=root.querySelector('[data-selected-countdown]');
  const setCountdown = variant => {
    if (!countdown) return;
    if (variant?.promotion?.type === 'flash') countdown.dataset.saleEnd = new Date(variant.promotion.endsAt).toISOString();
    else if (!variant && hasFlash && initialFlashEnd) countdown.dataset.saleEnd = new Date(initialFlashEnd).toISOString();
    else { delete countdown.dataset.saleEnd; countdown.textContent = ''; }
  };
  setCountdown(selected);
  if (typeof updateSaleCountdowns === 'function') updateSaleCountdowns();
  let pendingOptionImage = null;
  let stageRenderToken = 0;
  const applyMainStageImage = (url, altText, micCount = null, fallbackUrl = "", fallbackMicCount = null) => {
    const image = root.querySelector("[data-product-main-image]");
    if (!image || !url) return;
    const token = String(++stageRenderToken);
    if (image.dataset) {
      image.dataset.stageToken = token;
      delete image.dataset.fallbackTried;
    }
    image.onerror = fallbackUrl && fallbackUrl !== url ? () => {
      if (image.dataset?.stageToken !== token || image.dataset?.fallbackTried === "1") return;
      if (image.dataset) image.dataset.fallbackTried = "1";
      image.onerror = null;
      if (window.GAERUProductArtwork?.updateImage) window.GAERUProductArtwork.updateImage(image, fallbackUrl, { micCount: fallbackMicCount });
      else image.src = fallbackUrl;
      root.querySelectorAll("[data-gallery-image]").forEach((b) => b.setAttribute("aria-pressed", String(fallbackMicCount !== 1 && b.dataset.galleryImage === fallbackUrl)));
    } : null;
    if (window.GAERUProductArtwork?.updateImage) window.GAERUProductArtwork.updateImage(image, url, { micCount });
    else image.src = url;
    image.alt = altText;
    root.querySelectorAll("[data-gallery-image]").forEach((b) => b.setAttribute("aria-pressed", String(micCount !== 1 && b.dataset.galleryImage === url)));
  };
  selector?.addEventListener("change", () => {
    const variant = variants.find((item) => item.id === selector.value);
    if (!variant) return;
    setCountdown(variant);
    if (typeof updateSaleCountdowns === 'function') updateSaleCountdowns();
    const priceNode = root.querySelector("[data-selected-price]");
    if (priceNode) priceNode.textContent = formatPrice(variant.priceVnd);
    const isFlash = variant.promotion?.type === 'flash';
    const hasPromo = Boolean(variant.promotion);
    const flashHeader = root.querySelector("[data-flash-header]");
    const flashTag = root.querySelector("[data-flash-tag]");
    const priceSub = root.querySelector("[data-price-sub]");
    const origPriceNode = root.querySelector("[data-selected-original-price]");
    const discountNode = root.querySelector("[data-selected-discount]");
    const priceBox = root.querySelector("[data-price-box]");
    if (flashHeader) flashHeader.hidden = !isFlash;
    if (flashTag) flashTag.hidden = !isFlash;
    if (priceSub) priceSub.hidden = !hasPromo;
    if (hasPromo && variant.originalPriceVnd) {
      if (origPriceNode) origPriceNode.textContent = formatPrice(variant.originalPriceVnd);
      if (discountNode) {
        if (variant.originalPriceVnd > variant.priceVnd) {
          const pct = Math.round((1 - variant.priceVnd / variant.originalPriceVnd) * 100);
          discountNode.textContent = `-${pct}%`;
          discountNode.hidden = false;
        } else {
          discountNode.hidden = true;
        }
      }
    } else {
      if (discountNode) discountNode.hidden = true;
    }
    if (priceBox?.classList) priceBox.classList.toggle("is-flash", isFlash);
    if (priceNode?.classList) priceNode.classList.toggle("detail-price-flash", isFlash);
    root.querySelector("[data-stock-note]").textContent = Number(variant.stockQuantity) > 0 ? "Còn hàng" : "Hết hàng";
    const button = root.querySelector("[data-add-to-cart]");
    button.dataset.addToCart = variant.id;
    button.disabled = variant.stockQuantity === 0;
    const buyNow=root.querySelector("[data-buy-now]");buyNow.dataset.buyNow=variant.id;buyNow.disabled=variant.stockQuantity===0;
    root.querySelectorAll("[data-option-group]").forEach(b=>b.setAttribute("aria-pressed",String(variant.options?.[b.dataset.optionGroup]===b.dataset.optionValue)));
    root.querySelectorAll("[data-visual-variant]").forEach(b=>b.setAttribute("aria-pressed",String(variant.id===b.dataset.visualVariant)));
    const clickedOpt = pendingOptionImage;
    pendingOptionImage = null;
    const art = resolveSafeStageArtwork(product, variant, clickedOpt ? { preferredGroup: clickedOpt.group, preferredValue: clickedOpt.value } : {});
    const altText = art.source === "option" && clickedOpt?.label
      ? `${clickedOpt.label} · ${product.name}`
      : `${variantDisplayLabel(variant)} · ${product.name}`;
    applyMainStageImage(art.url, altText, art.micCount, art.fallbackUrl, art.fallbackMicCount);
    updateAllBundleCards(variant.id);
    if (!suppressUrlSync && variant.sku && typeof history !== "undefined" && typeof history.pushState === "function" && typeof location !== "undefined") {
      try {
        const nextUrl = new URL(location.href);
        const curSku = nextUrl.searchParams.get("sku") || "";
        if (curSku.toUpperCase() !== String(variant.sku).toUpperCase() || nextUrl.searchParams.has("variant")) {
          nextUrl.searchParams.set("sku", variant.sku);
          nextUrl.searchParams.delete("variant");
          history.pushState({ sku: variant.sku }, "", `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`);
        }
      } catch (_) {}
    }
  });
  let suppressUrlSync = false;
  const resetToUnselected = (stockMessage = "Vui lòng chọn phiên bản") => {
    if (selector) selector.value = "";
    setCountdown(null);
    if (typeof updateSaleCountdowns === "function") updateSaleCountdowns();
    const priceNode = root.querySelector("[data-selected-price]");
    if (priceNode) priceNode.innerHTML = formatPriceRangeHTML(initialSalePrice);
    const flashHeader = root.querySelector("[data-flash-header]");
    const flashTag = root.querySelector("[data-flash-tag]");
    const priceSub = root.querySelector("[data-price-sub]");
    const origPriceNode = root.querySelector("[data-selected-original-price]");
    const discountNode = root.querySelector("[data-selected-discount]");
    const priceBox = root.querySelector("[data-price-box]");
    if (flashHeader) flashHeader.hidden = !hasFlash;
    if (flashTag) flashTag.hidden = !hasFlash;
    if (priceSub) priceSub.hidden = !hasSale;
    if (origPriceNode) origPriceNode.textContent = initialOriginalPrice;
    if (discountNode) {
      discountNode.textContent = initialDiscountPercent ? `-${initialDiscountPercent}%` : "";
      discountNode.hidden = !initialDiscountPercent;
    }
    if (priceBox?.classList) priceBox.classList.toggle("is-flash", hasFlash);
    if (priceNode?.classList) priceNode.classList.toggle("detail-price-flash", hasFlash);
    const stockNote = root.querySelector("[data-stock-note]");
    if (stockNote) stockNote.textContent = stockMessage;
    const button = root.querySelector("[data-add-to-cart]");
    if (button) { button.dataset.addToCart = ""; button.disabled = true; }
    const buyNow = root.querySelector("[data-buy-now]");
    if (buyNow) { buyNow.dataset.buyNow = ""; buyNow.disabled = true; }
    root.querySelectorAll("[data-option-group]").forEach((b) => b.setAttribute("aria-pressed", "false"));
    root.querySelectorAll("[data-visual-variant]").forEach((b) => b.setAttribute("aria-pressed", "false"));
    pendingOptionImage = null;
    applyMainStageImage(safeProductImage(product.imageUrl), product.imageAlt || product.name, null, "/assets/brand/gaeru-logo.webp", null);
    updateAllBundleCards("");
  };
  const findVariantFromParams = (params) => {
    const rawSku = (params.get("sku") || "").trim();
    if (rawSku) {
      const normalizedSku = rawSku.replace(/\s+/g, "").toUpperCase();
      const bySku = variants.find((v) => String(v.sku || "").replace(/\s+/g, "").toUpperCase() === normalizedSku) || null;
      return { variant: bySku, invalidRequested: !bySku };
    }
    const rawVariantId = (params.get("variant") || "").trim();
    if (rawVariantId) {
      const byId = variants.find((v) => v.id === rawVariantId) || null;
      return { variant: byId, invalidRequested: !byId };
    }
    return { variant: null, invalidRequested: false };
  };
  const defaultStockMessage = variants.length && !variants.some((v) => Number(v.stockQuantity) > 0)
    ? "Hết hàng"
    : "Vui lòng chọn phiên bản";
  const applyUrlSelection = (params) => {
    const { variant: matched, invalidRequested } = findVariantFromParams(params);
    suppressUrlSync = true;
    try {
      if (matched && selector && typeof selector.dispatchEvent === "function") {
        selector.value = matched.id;
        const evt = typeof Event === "function" ? new Event("change") : { type: "change" };
        selector.dispatchEvent(evt);
      } else {
        resetToUnselected(invalidRequested ? "Không tìm thấy mã phiên bản yêu cầu — vui lòng chọn phiên bản phù hợp" : defaultStockMessage);
      }
    } catch (_) {
    } finally {
      suppressUrlSync = false;
    }
  };
  applyUrlSelection(searchParams);
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    if (window.__gaeruProductPopstateHandler) {
      window.removeEventListener("popstate", window.__gaeruProductPopstateHandler);
    }
    window.__gaeruProductPopstateHandler = () => {
      if (!document.body?.contains(root)) return;
      applyUrlSelection(new URLSearchParams(location.search));
    };
    window.addEventListener("popstate", window.__gaeruProductPopstateHandler);
  }
  let galleryTouch=null;
  root.addEventListener('touchstart',event=>{galleryTouch=event.touches.length===1&&event.target.closest('[data-product-main-image]')?{x:event.touches[0].clientX,y:event.touches[0].clientY}:null;},{passive:true});
  root.addEventListener('touchcancel',()=>{galleryTouch=null;},{passive:true});
  root.addEventListener('touchend',event=>{const start=galleryTouch;galleryTouch=null;if(!start||event.changedTouches.length!==1)return;const dx=event.changedTouches[0].clientX-start.x,dy=event.changedTouches[0].clientY-start.y;if(Math.abs(dx)<40||Math.abs(dx)<Math.abs(dy)*1.5)return;const buttons=[...root.querySelectorAll('[data-gallery-image]')];if(buttons.length<2)return;const current=buttons.findIndex(b=>b.getAttribute('aria-pressed')==='true');const next=buttons[(Math.max(0,current)+(dx<0?1:-1)+buttons.length)%buttons.length];next.click();const rail=next.parentElement;rail.scrollTo({left:Math.max(0,next.offsetLeft-rail.offsetLeft-(rail.clientWidth-next.offsetWidth)/2),behavior:'smooth'});},{passive:true});
  root.addEventListener("click",e=>{const imageButton=e.target.closest("[data-gallery-image]");if(imageButton){pendingOptionImage=null;const gUrl=safeProductImage(imageButton.dataset.galleryImage);applyMainStageImage(gUrl,product.imageAlt||product.name,null,safeProductImage(product.imageUrl),null);root.querySelectorAll("[data-gallery-image]").forEach(b=>b.setAttribute("aria-pressed",String(b===imageButton)));return;}const option=e.target.closest("[data-option-group]"),direct=e.target.closest("[data-visual-variant]");if(!option&&!direct)return;const current=variants.find(v=>v.id===selector.value);const optGroup=option?option.dataset.optionGroup:"";const optVal=option?option.dataset.optionValue:"";const optLabel=option?`${optGroup}: ${formatDisplayLabel(optVal)}`:"";const next=direct?variants.find(v=>v.id===direct.dataset.visualVariant):window.GAERUVariantChoices.choose(variants,current,optGroup,optVal);if(next){const sameVariant=selector.value===next.id;if(option)pendingOptionImage={group:optGroup,value:optVal,label:optLabel};selector.value=next.id;selector.dispatchEvent(new Event("change"));if(sameVariant){pendingOptionImage=null;const art=resolveSafeStageArtwork(product,next,option?{preferredGroup:optGroup,preferredValue:optVal}:{});applyMainStageImage(art.url,art.source==="option"&&optLabel?`${optLabel} · ${product.name}`:`${variantDisplayLabel(next)} · ${product.name}`,art.micCount,art.fallbackUrl,art.fallbackMicCount);}}else if(option){const art=resolveSafeStageArtwork(product,null,{preferredGroup:optGroup,preferredValue:optVal});if(art.source==="option")applyMainStageImage(art.url,`${optLabel} · ${product.name}`,null,art.fallbackUrl,art.fallbackMicCount);}}); window.GAERUK9Loop?.mountHome(); void loadAndRenderBundles(product, selector?.value);
  try {
    const curVariant = variants.find(v => v.id === selector?.value) || variants[0];
    window.GAERUAnalytics?.trackViewItem?.(product, curVariant);
  } catch (_) {}
  try { document.dispatchEvent(new CustomEvent("gaeru:products-rendered", { detail: { product } })); } catch (_) {}
}

function shippingPresentation(settings) {
  const rates=settings?.shippingRates || {};
  const isNationwide=name=>window.GAERUCheckout?.cityKey
    ? window.GAERUCheckout.cityKey(name)==="toan quoc"
    : /^toàn\s+quốc$/i.test(String(name).trim());
  const hasNationwide=Object.keys(rates).some(isNationwide);
  const freeNationwide=hasNationwide && Object.values(rates).every(fee=>fee===0);
  const note=String(settings?.shippingNote||"").trim();
  const base=freeNationwide ? "Miễn phí giao hàng toàn quốc." : "Phí giao hàng được tính theo tỉnh/thành phố đã chọn.";
  const freePolicy=/^miễn phí (?:vận chuyển|giao hàng) (?:trên )?toàn quốc[.!;]*$/iu;
  const regionalPolicy=/^phí (?:vận chuyển|giao hàng) (?:được )?tính theo (?:tỉnh\/thành phố(?: đã chọn)?|địa chỉ giao hàng(?: và điều kiện áp dụng tại thời điểm đặt đơn)?)[.!;]*$/iu;
  // Discard only whole stock phrases. Keep merchant instructions and qualified offers.
  const details=note.replace(/([.!?;])[^\S\r\n]+/gu,"$1\n").split(/[\r\n]+/).filter(sentence=>{
    const normalized=sentence.trim().normalize("NFC").replace(/\s+/gu," ");
    return normalized && !freePolicy.test(normalized) && !regionalPolicy.test(normalized);
  }).join(" ").trim();
  const helper=details ? (freeNationwide ? base+" "+details : details) : base;
  return {isNationwide,hasNationwide,freeNationwide,helper,badge:freeNationwide ? "Miễn phí · 0 ₫" : "Tính tại thanh toán"};
}
let cartShippingRequest=null,cartShippingExpires=0;
function updateCartShipping(root) {
  const badge=root.querySelector("[data-cart-shipping]"),helper=root.querySelector("[data-cart-shipping-note]");
  if(!badge || !helper) return;
  if(!cartShippingRequest || Date.now()>=cartShippingExpires) {
    cartShippingExpires=Date.now()+60000;
    cartShippingRequest=apiRequest("/api/settings/public",{gaeruBackground:true})
      .catch(error=>{cartShippingRequest=null;throw error;});
  }
  const apply=settings=>{
    if(!root.contains(badge)) return;
    const shipping=shippingPresentation(settings);
    badge.textContent=shipping.badge;
    helper.textContent=shipping.helper;
  };
  cartShippingRequest.then(apply).catch(()=>apply({}));
}

let cartQuoteRevision = 0;
function renderCart() {
  const root = document.querySelector("#cart-content");
  if (!root) return;
  const rows = cartRows(readCart());
  const pageHeading = document.querySelector("[data-cart-page-heading]") || document.querySelector(".page-intro h1");
  if (!rows.length) {
    if (pageHeading) pageHeading.textContent = "Giỏ hàng của bạn đang trống";
    const quickItems = (Array.isArray(products) && products.length
      ? products.filter((p) => p.active !== false && p.slug).slice(0, 5).map((p) => ({ slug: p.slug, label: p.cardTitle || p.name }))
      : [
          { slug: "gaeru-m3", label: "GAERU M3" },
          { slug: "gaeru-k9", label: "GAERU K9" },
          { slug: "gaeru-g1-ultra", label: "GAERU G1 ULTRA" },
          { slug: "gaeru-p01", label: "GAERU P01" },
          { slug: "gaeru-p185", label: "GAERU P185" }
        ]);
    root.innerHTML = `<div class="empty-cart"><span class="empty-cart-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg></span><h2>Chưa có thiết bị nào trong giỏ hàng.</h2><p>Khám phá các thiết bị thu âm &amp; ghi hình GAERU chính hãng để bắt đầu câu chuyện tiếp theo của bạn.</p><a class="button button-blue" href="/cua-hang">Đi đến cửa hàng</a><nav class="empty-cart-quicklinks" aria-label="Gợi ý thiết bị nổi bật"><span>Gợi ý thiết bị nổi bật</span>${quickItems.map((it) => `<a href="/san-pham/${encodeURIComponent(it.slug)}">${escapeHtml(it.label)}</a>`).join("")}</nav></div>`;
    return;
  }
  if (pageHeading) pageHeading.textContent = "Gần xong rồi.";
  const availableRows = rows.filter(item => item.variant.stockQuantity > 0);
  const hasOutOfStock = availableRows.length < rows.length;
  const total = availableRows.reduce((sum, item) => sum + item.variant.priceVnd * item.quantity, 0);
  root.innerHTML = `
    <div class="cart-items">
      ${rows.map(({ variantId, quantity, product, variant }) => {
        const pHref = `/san-pham/${encodeURIComponent(product.slug)}`;
        return `
        <article class="cart-item${variant.stockQuantity ? "" : " is-out-of-stock"}">
          <a class="cart-item-image" href="${pHref}">${variantThumbnailMarkup(product, variant, { alt: `${product.name} · ${variantDisplayLabel(variant)}` })}</a>
          <div class="cart-item-info">
            <h2><a href="${pHref}">${escapeHtml(product.cardTitle||product.name)}</a></h2>
              <p>${escapeHtml(variantDisplayLabel(variant))} · ${escapeHtml(variant.sku)} · <span class="vnd-amount">${formatPrice(variant.priceVnd)}</span>${variant.stockQuantity ? "" : " · Hết hàng"}</p>
              ${variantOptionImageMarkup(product, variant)}
            <button class="remove-item" type="button" data-remove="${escapeHtml(variantId)}">Xóa</button>
          </div>
          <label class="visually-hidden" for="quantity-${escapeHtml(variantId)}">Số lượng ${escapeHtml(product.name)} ${escapeHtml(variantDisplayLabel(variant))}</label>
          <input class="quantity-input" id="quantity-${escapeHtml(variantId)}" type="number" min="1" max="${Math.max(1, Math.min(99, variant.stockQuantity))}" value="${quantity}" data-quantity="${escapeHtml(variantId)}" ${variant.stockQuantity ? "" : "disabled"}>
          <strong class="cart-line-total">${variant.stockQuantity ? formatPrice(variant.priceVnd * quantity) : "Hết hàng"}</strong>
        </article>`;
      }).join("")}
    </div>
    <aside class="cart-summary">
      <h2>Tóm tắt đơn hàng</h2>
      <p><span>Tạm tính</span><strong>${formatPrice(total)}</strong></p>
      <p data-cart-bundle-row hidden><span>Ưu đãi combo</span><strong data-cart-bundle-discount>−0 ₫</strong></p>
      <p><span>Giao hàng</span><span data-cart-shipping aria-live="polite">Đang kiểm tra…</span></p>
      <p class="summary-total"><span>Tổng tạm tính</span><strong data-cart-subtotal-final>${formatPrice(total)}</strong></p>
      ${hasOutOfStock ? '<p class="prototype-note" style="color:#c14343;">Một số sản phẩm trong giỏ đã hết hàng và sẽ không được tính vào đơn thanh toán.</p>' : ''}
      <p class="prototype-note" data-cart-shipping-note></p>
      ${availableRows.length ? '<a class="button button-blue" href="/thanh-toan">Nhập thông tin đặt hàng</a>' : '<button class="button button-blue" type="button" disabled>Chưa có sản phẩm còn hàng</button>'}
      <a class="continue-shopping" href="/cua-hang">Tiếp tục mua sắm</a>
    </aside>`;
  updateCartShipping(root);
  const quoteRev = ++cartQuoteRevision;
  if (availableRows.length >= 2) {
    apiRequest("/api/bundles/quote", {
      method: "POST",
      body: JSON.stringify({ items: availableRows.map(({ variantId, quantity }) => ({ variantId, quantity })) }),
      gaeruBackground: true
    }).then(q => {
      if (quoteRev !== cartQuoteRevision) return;
      const disc = Number(q?.bundleDiscountVnd ?? q?.totalBundleDiscountVnd ?? 0);
      if (disc > 0) {
        const rowEl = root.querySelector("[data-cart-bundle-row]");
        const discEl = root.querySelector("[data-cart-bundle-discount]");
        const finalEl = root.querySelector("[data-cart-subtotal-final]");
        if (rowEl) rowEl.hidden = false;
        if (discEl) discEl.textContent = "−" + formatPrice(disc);
        if (finalEl) finalEl.textContent = formatPrice(Math.max(0, total - disc));
      }
    }).catch(() => {});
  }
}

async function ensureCheckoutDependencies() {
  if (typeof document === "undefined" || !document.head) return;
  const ensureCss = (href) => {
    if (document.querySelector(`link[href^="${href.split("?")[0]}"]`)) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
  };
  const ensureJs = (src, check) => {
    if (check()) return Promise.resolve();
    return new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = src;
      s.defer = true;
      s.onload = () => resolve();
      s.onerror = () => resolve();
      document.head.append(s);
    });
  };
  if (typeof window !== "undefined" && !window.GAERUCheckout && typeof navigator !== "undefined") {
    await ensureJs("/checkout-flow.js?v=20261124-quick-cart-v2", () => Boolean(window.GAERUCheckout));
  }
  if (typeof window !== "undefined" && !window.GAERUAddress && typeof navigator !== "undefined") {
    ensureCss("/vietnam-address.css?v=20261026-unified-ui");
    await ensureJs("/vietnam-address.js?v=20261026-unified-ui", () => Boolean(window.GAERUAddress));
  }
}

let displayedCheckoutOwner=null, checkoutIdentityVersion=0, checkoutRenderSeq=0;
function resetCheckoutForNewOwner(){
  const next=cartOwner();
  if(displayedCheckoutOwner===null || next===displayedCheckoutOwner) return;
  displayedCheckoutOwner=next;
  checkoutIdentityVersion++;
  const root=document.querySelector("#checkout-content");
  if(root){root.replaceChildren();void renderCheckout().catch(showStoreError);}
}
async function renderCheckout() {
  const root = document.querySelector("#checkout-content");
  if (!root) return;
  const formOwner=cartOwner(),identityVersion=checkoutIdentityVersion,renderId=++checkoutRenderSeq;
  const belongsToFormOwner=()=>cartOwner()===formOwner && checkoutIdentityVersion===identityVersion;
  const isCurrentRender=()=>renderId===checkoutRenderSeq && belongsToFormOwner();
  displayedCheckoutOwner=formOwner;
  await ensureCheckoutDependencies();
  if(!isCurrentRender() || await restorePendingOrder(root, isCurrentRender) || !isCurrentRender()) return;

  const urlParams = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search) : null;
  const recoveryToken = urlParams ? urlParams.get("recovery_token") : null;
  let recoveredCart = null;
  let recoveredItemsApplied = false;
  if (recoveryToken) {
    try {
      const resp = await apiRequest(`/api/abandoned-cart/recover/${encodeURIComponent(recoveryToken)}`);
      if (!isCurrentRender()) return;
      if (resp?.cart) {
        recoveredCart = resp.cart;
        if (Array.isArray(resp.cart.items) && resp.cart.items.length > 0) {
          const currentCart = readCart();
          if (!currentCart.length) {
            writeCart(resp.cart.items.map(it => ({ variantId: it.variantId, quantity: it.quantity })));
            recoveredItemsApplied = true;
          }
        }
      }
    } catch (e) {
      console.warn("Khôi phục giỏ hàng qua recovery_token thất bại:", e);
    }
  }

  if(!isCurrentRender()) return;
  const purchase=window.GAERUCheckout.selection(products,location.search);
  const allRows = cartRows(purchase.direct?purchase.items:readCart());
  const rows = allRows.filter(item => item.variant.stockQuantity > 0);
  const skippedOutOfStock = allRows.length - rows.length;
  if (!rows.length) {
    root.innerHTML = `<div class="empty-cart"><h2>${purchase.direct?"Phiên bản này hiện không còn hàng hoặc không còn được bán.":(skippedOutOfStock?"Các sản phẩm trong giỏ hàng hiện đã tạm hết hàng.":"Chưa có sản phẩm để đặt hàng.")}</h2><a class="button button-blue" href="shop.html">Quay lại cửa hàng</a></div>`;
    return;
  }
  const total = rows.reduce((sum, item) => sum + item.variant.priceVnd * item.quantity, 0);
  try {
    window.GAERUAnalytics?.trackBeginCheckout?.(
      rows.map(r => ({
        variantId: r.variant.id,
        sku: r.variant.sku,
        name: `${r.product.name} - ${r.variant.name}`,
        category: r.product.category,
        priceVnd: r.variant.priceVnd,
        quantity: r.quantity
      })),
      total
    );
  } catch (_) {}
  // Bind this form to the actual cookie session, including anonymous sessions.
  // A CSRF token from a regenerated session must never be substituted on retry.
  const formCsrf=apiRequest("/api/csrf",{gaeruBackground:true}).then(data=>data.csrfToken||null).catch(()=>null);
  let settingsError = "";
  let nextSettings;
  try {
    nextSettings = await apiRequest("/api/settings/public");
  } catch (error) {
    settingsError = error.message;
  }
  if(!isCurrentRender()) return;
  if (nextSettings) storeSettings = nextSettings;
  const shippingRates = storeSettings.shippingRates || {};
  const {isNationwide,hasNationwide,freeNationwide,helper:shippingHelp}=shippingPresentation(storeSettings);
  let provinces = Object.keys(shippingRates).filter(p => !isNationwide(p)).sort((left, right) => left.localeCompare(right, "vi"));
  if (hasNationwide && !provinces.length) {
    provinces = ['Hà Nội','Hải Phòng','Huế','Đà Nẵng','Hồ Chí Minh','Cần Thơ','An Giang','Bắc Ninh','Cà Mau','Cao Bằng','Đắk Lắk','Điện Biên','Đồng Nai','Đồng Tháp','Gia Lai','Hà Tĩnh','Hưng Yên','Khánh Hòa','Lai Châu','Lâm Đồng','Lạng Sơn','Lào Cai','Nghệ An','Ninh Bình','Phú Thọ','Quảng Ngãi','Quảng Ninh','Quảng Trị','Sơn La','Tây Ninh','Thái Nguyên','Thanh Hóa','Tuyên Quang','Vĩnh Long'].sort((a,b)=>a.localeCompare(b,'vi'));
  }
  const paymentMethods = storeSettings.paymentMethods || ["cod"];
  const shippingCarriers=storeSettings.shippingCarriers||[];
  if (settingsError || !storeSettings.ordersEnabled || (!provinces.length && !hasNationwide)) {
    const noticeTitle = settingsError
      ? "Chưa thể xác nhận trạng thái đặt hàng."
      : !storeSettings.ordersEnabled
        ? "GAERU đang tạm dừng tiếp nhận đơn hàng trực tuyến."
        : "Phí giao hàng chưa được cấu hình.";
    const noticeDescription = settingsError
      ? " Vui lòng thử lại sau hoặc liên hệ GAERU để được hỗ trợ."
      : !storeSettings.ordersEnabled
        ? " Việc đặt hàng sẽ được mở lại sau khi hoàn tất các thủ tục cần thiết. Sản phẩm trong giỏ vẫn được lưu trên thiết bị của bạn."
        : " GAERU đang cập nhật khu vực giao hàng. Sản phẩm trong giỏ vẫn được lưu trên thiết bị của bạn.";
    root.innerHTML = `
      <div class="checkout-layout">
        <div class="checkout-notice" role="${settingsError ? "alert" : "status"}">
          <strong>${noticeTitle}</strong>${noticeDescription}
          <p><a href="privacy.html">Chính sách quyền riêng tư</a> · <a href="support.html#contact">Liên hệ GAERU</a></p>
        </div>
        <aside class="checkout-summary cart-summary">
          <h2>Đơn hàng</h2>
          ${rows.map(({ quantity, product, variant }) => `
            <p class="checkout-product"><span>${escapeHtml(product.name)}<br><small>${escapeHtml(variant.name)} × ${quantity}</small></span><strong>${formatPrice(variant.priceVnd * quantity)}</strong></p>`).join("")}
          <p class="summary-total"><span>Tạm tính</span><strong>${formatPrice(total)}</strong></p>
          <p class="prototype-note">${escapeHtml(shippingHelp)}</p>
          <a class="continue-shopping" href="shop.html">Tiếp tục mua sắm</a>
        </aside>
      </div>`;
    return;
  }
  root.classList.remove("checkout-single");
  root.classList.add("checkout-two-col");
  const PAYMENT_CARD_META = {
    cod: {
      title: "Thanh toán khi nhận hàng (COD)",
      sub: "Đồng kiểm ngoại quan (không cắm thử) và thanh toán tiền mặt khi nhận hàng — hỗ trợ đổi/trả 7 ngày nếu lỗi hoặc giao sai",
      badge: "",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 7h13v10H2z"/><path d="M15 10h4l3 3v4h-7z"/><circle cx="6.5" cy="18" r="2"/><circle cx="18.5" cy="18" r="2"/></svg>'
    },
    bank_transfer: {
      title: "Chuyển khoản nhanh VietQR",
      sub: "Quét mã QR ngân hàng, hệ thống tự động duyệt đơn tức thì",
      badge: "Tự động",
      icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3z"/><path d="M20 14v3h-2"/><path d="M14 20h7"/></svg>'
    },
    momo: {
      title: storeSettings.momo?.requestType === "payWithMethod" ? "Cổng thanh toán MoMo (All-in-One)" : "Ví điện tử MoMo",
      sub: storeSettings.momo?.requestType === "payWithMethod"
        ? "Ví MoMo, AIO QR, Thẻ ATM nội địa & Visa/Master/JCB (thẻ từ 10.000 ₫)"
        : "Ví MoMo, quét AIO QR hoặc Ví Trả Sau (1.000 ₫ – 50.000.000 ₫)",
      badge: storeSettings.momo?.requestType === "payWithMethod" ? "All-in-One" : "",
      icon: '<picture><source srcset="/assets/brand/momo-logo.webp" type="image/webp"><img class="payment-brand-logo" src="/assets/brand/momo-logo.png" alt="" width="28" height="28" loading="lazy" decoding="async"></picture>'
    },
  };
  const enabledPayList = ["cod", "bank_transfer", "momo"].filter((m) => paymentMethods.includes(m));
  const initialPayMethod = enabledPayList[0] || "cod";
  root.innerHTML = `
    ${recoveredItemsApplied ? '<div class="checkout-recovered-banner" role="status" style="background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;padding:12px 16px;border-radius:10px;margin-bottom:4px;font-size:13.5px;display:flex;align-items:center;gap:10px;"><span style="font-size:18px;font-weight:bold;">✓</span><span><strong>Giỏ hàng của bạn đã được khôi phục thành công!</strong> GAERU đã tải lại sản phẩm và thông tin của bạn.</span></div>' : ''}
    ${skippedOutOfStock > 0 ? '<div class="checkout-notice" role="status" style="color:#9a3412;border-color:#fed7aa;background:#fff7ed;">Một số phiên bản đã hết hàng trong giỏ đã được bỏ qua khỏi đơn thanh toán này.</div>' : ''}
    <form class="checkout-form" id="checkout-form">
      <div class="checkout-notice" role="status"><strong>Đơn hàng được xử lý trực tiếp bởi GAERU.</strong><span data-checkout-shipping-notice> ${freeNationwide ? "Miễn phí giao hàng toàn quốc." : "Chọn tỉnh/thành phố và phường/xã để xem phí giao hàng."}</span></div>
      <label class="saved-address-label" data-saved-address-label hidden>Địa chỉ đã lưu<select data-saved-address><option value="">Nhập địa chỉ mới</option></select></label><p class="address-status" data-address-status role="status"></p>
      <details class="checkout-contact-details" data-contact-details open><summary>Thông tin giao hàng<span data-contact-summary></span></summary>
      <div class="form-section">
        <h2>Thông tin liên hệ</h2>
        <label>Họ và tên<input name="name" autocomplete="name" required maxlength="120" placeholder="Họ và tên người nhận"></label>
        <div class="form-row">
          <label>Email<input type="email" name="email" autocomplete="email" required maxlength="254" placeholder="Ví dụ: ban@email.com"></label>
          <label>Số điện thoại<input type="tel" name="phone" autocomplete="tel" required maxlength="20" placeholder="Ví dụ: 0912 345 678"></label>
        </div>

      </div>
      <div class="form-section">
        <h2>Địa chỉ giao hàng</h2>
        <label>Địa chỉ<input name="address" autocomplete="street-address" required maxlength="250" placeholder="Số nhà, tên đường, thôn / tổ dân phố"></label>
        <div class="form-row">
          <label>Tỉnh / thành phố<input name="city" autocomplete="address-level1" required maxlength="120" list="checkout-cities" placeholder="Chọn tỉnh / thành, phường / xã"><datalist id="checkout-cities">${provinces.filter(p=>!isNationwide(p)).map(p=>`<option value="${escapeHtml(p)}"></option>`).join('')}</datalist></label>
          <label class="checkout-note"><span class="checkout-field-title">Ghi chú <small>(không bắt buộc)</small></span><input name="note" maxlength="1000" placeholder="Ghi chú giao hàng (nếu có)"></label>
        </div>
      </div>
      </details>
      ${shippingCarriers.length?`<section class="form-section checkout-carrier"><h2>Đơn vị vận chuyển</h2><label>Chọn hãng giao hàng<select name="shippingCarrierId" required><option value="">Chọn đơn vị vận chuyển</option>${shippingCarriers.map(carrier=>`<option value="${escapeHtml(carrier.id)}">${escapeHtml(carrier.name)}</option>`).join('')}</select></label>${freeNationwide ? "" : '<p class="prototype-note">Phí giao hàng hiển thị theo địa chỉ và bảng phí của GAERU.</p>'}</section>`:''}
      <div class="form-section">
        <h2>Phương thức thanh toán</h2>
        <div class="payment-method-cards" role="radiogroup" aria-label="Chọn phương thức thanh toán">
          ${enabledPayList.map((code) => {
            const meta = PAYMENT_CARD_META[code];
            const active = code === initialPayMethod;
            return `<button type="button" class="payment-method-card${active ? " is-selected" : ""}" role="radio" aria-checked="${active ? "true" : "false"}" tabindex="${active ? "0" : "-1"}" data-payment-card="${code}"><span class="payment-card-icon" aria-hidden="true">${meta.icon}</span><span class="payment-card-body"><span class="payment-card-title">${meta.title}${meta.badge ? `<span class="payment-card-badge">${meta.badge}</span>` : ""}</span><span class="payment-card-sub">${meta.sub}</span></span><span class="payment-card-radio" aria-hidden="true">✓</span></button>`;
          }).join("")}
        </div>
        <input type="hidden" name="paymentMethod" value="${escapeHtml(initialPayMethod)}">
        <p class="payment-placeholder" data-payment-help>GAERU sẽ xác nhận đơn hàng trước khi gửi.</p>
      </div>
      <p class="checkout-account-notice">Khi đặt hàng, GAERU tạo tài khoản theo email nếu bạn chưa có tài khoản và gửi hướng dẫn đặt mật khẩu. Bạn không tự động đăng ký nhận tin quảng cáo.</p><p class="checkout-privacy-notice">Thông tin bạn cung cấp được sử dụng để tiếp nhận và xử lý đơn hàng theo <a href="/chinh-sach/quyen-rieng-tu">Chính sách quyền riêng tư</a>. <a href="/chinh-sach/dieu-khoan">Điều khoản mua hàng</a>.</p>
      <label class="checkout-recovery-consent"><input type="checkbox" name="recoveryConsent" id="checkout-recovery-consent"><span>Tôi đồng ý lưu tên, email, số điện thoại và sản phẩm trong giỏ để GAERU gửi email nhắc khi chưa hoàn tất đơn.</span></label>
      <p role="status" data-recovery-status></p><button type="button" class="secondary-button" data-recovery-retry hidden>Thử lại yêu cầu nhắc giỏ</button>
      <div class="checkout-price-change-banner" data-price-change-notice role="alert" hidden></div>
      <div class="checkout-pending-guard" data-pending-checkout-guard role="status" hidden></div>
      <button class="button button-blue" type="submit">Đặt hàng</button>
      <p class="checkout-feedback" id="checkout-feedback" aria-live="polite"></p>
    </form>
    <aside class="checkout-summary cart-summary" aria-label="Tóm tắt đơn hàng">
      <h2>Đơn hàng</h2>
      <div class="checkout-item-list">
        ${rows.map(({ quantity, product, variant }) => {
          return `<div class="checkout-item-row"><span class="checkout-item-thumb">${variantThumbnailMarkup(product, variant, { width: 44, height: 44 })}</span><span class="checkout-item-meta"><strong>${escapeHtml(product.name)}</strong><small>${escapeHtml(variantDisplayLabel(variant))} × ${quantity}</small>${variantOptionImageMarkup(product, variant)}</span><strong class="checkout-item-total">${formatPrice(variant.priceVnd * quantity)}</strong></div>`;
        }).join("")}
      </div>
      <p class="summary-total"><span>Tạm tính</span><strong>${formatPrice(total)}</strong></p>
      <p class="checkout-product checkout-bundle-discount" data-checkout-bundle-row hidden><span>Giảm giá combo</span><strong data-checkout-bundle-discount>−0 ₫</strong></p>
      <p class="checkout-product"><span>Giao hàng</span><strong data-checkout-shipping>${freeNationwide ? "Miễn phí (0 ₫)" : "Tính sau khi chọn địa chỉ"}</strong></p>
      <section class="checkout-voucher"><label class="visually-hidden" for="checkout-voucher-code">Mã giảm giá</label><input id="checkout-voucher-code" maxlength="40" placeholder="Nhập mã giảm giá" autocomplete="off"><button class="secondary-button" type="button" data-voucher-apply aria-label="Kiểm tra voucher" title="Kiểm tra voucher">✓</button><button class="secondary-button" type="button" data-voucher-wallet>Ví mã ↗</button><p role="status" data-voucher-feedback></p></section><p class="checkout-product checkout-discount"><span>Giảm giá voucher</span><strong data-checkout-discount>0 ₫</strong></p>
      <section class="checkout-loyalty" data-checkout-loyalty hidden><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-top:1px dashed #d2d2d7;margin-top:8px;flex-wrap:wrap;"><label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;"><input type="checkbox" id="checkout-use-loyalty"><span>Dùng <strong data-loyalty-available>0</strong> GAERU Xu</span></label><span style="font-size:12px;color:#15803d;font-weight:600;" data-loyalty-discount-text>−0 ₫</span></div><div data-loyalty-custom-wrap hidden style="display:flex;align-items:center;gap:8px;padding-bottom:6px;font-size:12.5px;"><label for="checkout-loyalty-points" style="color:#59595e;">Số Xu dùng:</label><input type="number" id="checkout-loyalty-points" min="0" step="1" inputmode="numeric" style="width:112px;padding:4px 8px;border:1px solid #d2d2d7;border-radius:8px;font-size:13px;" aria-label="Số GAERU Xu muốn dùng"></div><p class="checkout-loyalty-note" data-loyalty-note role="status" hidden style="margin:0 0 6px;font-size:12px;color:#b45309;line-height:1.45;"></p></section>
      <p class="summary-total"><span>Tổng cộng</span><strong data-checkout-total><span class="vnd-amount">${formatPrice(total)}</span>${freeNationwide ? "" : " + phí giao hàng"}</strong></p>
      <p class="prototype-note" data-checkout-shipping-help>${escapeHtml(shippingHelp)}</p>
    </aside>
`;

  window.GAERUAddress?.enhance(root);
  const shortenAddressPlaceholder = () => {
    root.querySelectorAll?.(".vn-address-choice").forEach((inp) => {
      if (inp.placeholder && inp.placeholder.length > 28) inp.placeholder = "Chọn tỉnh / thành, phường / xã";
    });
  };
  shortenAddressPlaceholder();
  window.GAERUAddress?.loadData?.().then(shortenAddressPlaceholder).catch(() => {});
  const form = root.querySelector("#checkout-form");
  const isActiveCheckoutForm = () => isCurrentRender() && Boolean(form?.isConnected);
  if (recoveredCart) {
    if (recoveredCart.customerName && form.elements.name && !form.elements.name.value) {
      form.elements.name.value = recoveredCart.customerName;
    }
    if (recoveredCart.email && form.elements.email && !form.elements.email.value) {
      form.elements.email.value = recoveredCart.email;
    }
    if (recoveredCart.phone && form.elements.phone && !form.elements.phone.value) {
      form.elements.phone.value = recoveredCart.phone;
    }
  }

  window.GAERUCheckout.bindRecoveryConsent(form, rows.map(({variantId, quantity}) => ({variantId, quantity})), apiRequest);
  const paymentMethod = form.elements.paymentMethod;
  const paymentHelp = form.querySelector("[data-payment-help]");
  let voucherDiscount=0,appliedVoucher="",bundleDiscount=0;
  let loyaltyPoints = 0, loyaltyDiscount = 0, loyaltyLoadedForId = null, loyaltyCustomDirty = false;
  const loyaltySection = root.querySelector("[data-checkout-loyalty]");
  const loyaltyCheckbox = root.querySelector("#checkout-use-loyalty");
  const loyaltyAvailable = root.querySelector("[data-loyalty-available]");
  const loyaltyText = root.querySelector("[data-loyalty-discount-text]");
  const loyaltyCustomWrap = root.querySelector("[data-loyalty-custom-wrap]");
  const loyaltyInput = root.querySelector("#checkout-loyalty-points");
  const loyaltyNote = root.querySelector("[data-loyalty-note]");
  const voucherInput = root.querySelector("#checkout-voucher-code"), voucherFeedback = root.querySelector("[data-voucher-feedback]");
  const readPricingState = () => {
    const city = String(form.elements.city?.value || "").trim();
    const shippingCarrierId = String(form.elements.shippingCarrierId?.value || "");
    const shippingFeeVnd = freeNationwide ? 0 : window.GAERUCheckout.shippingFee(shippingRates, city);
    const method = String(paymentMethod?.value || "cod");
    const voucherInputCode = String(voucherInput?.value || "").trim().toUpperCase();
    const appliedVoucherCode = String(appliedVoucher || "").trim().toUpperCase();
    const bundleDiscountVnd = Math.max(0, Number(bundleDiscount) || 0);
    const voucherDiscountVnd = Math.max(0, Number(voucherDiscount) || 0);
    const loyaltyChecked = Boolean(loyaltyCheckbox?.checked);
    const loyaltyRawInput = loyaltyInput ? String(loyaltyInput.value ?? "").trim() : "";
    const loyaltyDiscountVnd = (loyaltyChecked && loyaltyDiscount > 0) ? Math.max(0, Number(loyaltyDiscount) || 0) : 0;
    const totalVnd = shippingFeeVnd === undefined
      ? undefined
      : Math.max(0, total + shippingFeeVnd - bundleDiscountVnd - voucherDiscountVnd - loyaltyDiscountVnd);
    return {
      owner: formOwner,
      renderId,
      subtotalVnd: total,
      city,
      shippingCarrierId,
      shippingFeeVnd,
      paymentMethod: method,
      voucherInputCode,
      appliedVoucherCode,
      bundleDiscountVnd,
      voucherDiscountVnd,
      loyaltyChecked,
      loyaltyRawInput,
      loyaltyDiscountVnd,
      totalVnd
    };
  };
  const pricingStateKey = (s) => JSON.stringify([
    s.owner, s.renderId, s.subtotalVnd, s.city, s.shippingCarrierId,
    s.shippingFeeVnd === undefined ? null : s.shippingFeeVnd,
    s.paymentMethod, s.voucherInputCode, s.appliedVoucherCode,
    s.bundleDiscountVnd, s.voucherDiscountVnd,
    s.loyaltyChecked, s.loyaltyRawInput, s.loyaltyDiscountVnd,
    s.totalVnd === undefined ? null : s.totalVnd
  ]);
  let pricingRevision = 0;
  let lastTrackedPricingKey = "";
  const bumpPricingRevision = () => {
    pricingRevision++;
    lastTrackedPricingKey = pricingStateKey(readPricingState());
    return pricingRevision;
  };
  const syncPricingRevisionFromState = () => {
    const nextKey = pricingStateKey(readPricingState());
    if (nextKey !== lastTrackedPricingKey) {
      pricingRevision++;
      lastTrackedPricingKey = nextKey;
    }
    return pricingRevision;
  };
  const capturePricingSnapshot = () => {
    const state = readPricingState();
    return Object.freeze({
      ...state,
      pricingRevision,
      stateKey: pricingStateKey(state),
      items: Object.freeze(rows.map(({ variantId, quantity }) => Object.freeze({ variantId, quantity }))),
      customer: Object.freeze({
        name: form.elements.name.value,
        email: form.elements.email.value,
        phone: form.elements.phone.value,
        address: window.GAERUAddress?.getAddress?.(form) || form.elements.address.value,
        city: form.elements.city.value,
        note: form.elements.note.value
      })
    });
  };
  const isSnapshotCurrent = (snapshot) => {
    if (!snapshot || !isActiveCheckoutForm()) return false;
    syncPricingRevisionFromState();
    return pricingRevision === snapshot.pricingRevision &&
      pricingStateKey(readPricingState()) === snapshot.stateKey;
  };
  const updateLoyaltyDiscount = (feeForOnlineCheck) => {
    const remainingProductSubtotal = Math.max(0, total - bundleDiscount - voucherDiscount);
    const maxPolicyPoints = Math.min(loyaltyPoints, Math.floor(total * 0.5), remainingProductSubtotal);
    const isOnlinePay = paymentMethod.value !== "cod";
    const feeVal = typeof feeForOnlineCheck === "number" ? feeForOnlineCheck : 0;
    const maxOnlineSafePoints = isOnlinePay
      ? Math.min(maxPolicyPoints, Math.max(0, remainingProductSubtotal + feeVal - 1000))
      : maxPolicyPoints;
    if (loyaltyCustomWrap) loyaltyCustomWrap.hidden = !(loyaltyCheckbox?.checked && maxPolicyPoints > 0);
    if (loyaltyCheckbox?.checked && maxPolicyPoints > 0) {
      if (loyaltyInput) {
        loyaltyInput.max = String(maxPolicyPoints);
        if (!loyaltyCustomDirty) loyaltyInput.value = String(maxOnlineSafePoints);
      }
      const rawEntered = loyaltyInput ? Number.parseInt(loyaltyInput.value, 10) : maxOnlineSafePoints;
      const requested = Number.isFinite(rawEntered) && rawEntered >= 0 ? rawEntered : maxOnlineSafePoints;
      loyaltyDiscount = Math.min(requested, maxPolicyPoints);
      if (loyaltyText) loyaltyText.textContent = "−" + formatPrice(loyaltyDiscount);
      if (loyaltyNote) {
        if (requested > maxPolicyPoints) {
          loyaltyNote.textContent = `Tối đa ${new Intl.NumberFormat("vi-VN").format(maxPolicyPoints)} Xu cho đơn này (tối đa 50% tiền hàng và không trừ phí giao hàng).`;
          loyaltyNote.hidden = false;
        } else if (isOnlinePay && (remainingProductSubtotal + feeVal - loyaltyDiscount) < 1000) {
          loyaltyNote.textContent = `Thanh toán trực tuyến yêu cầu tối thiểu 1.000 ₫ — giảm về tối đa ${new Intl.NumberFormat("vi-VN").format(maxOnlineSafePoints)} Xu hoặc chọn COD.`;
          loyaltyNote.hidden = false;
        } else {
          loyaltyNote.textContent = "";
          loyaltyNote.hidden = true;
        }
      }
    } else {
      loyaltyDiscount = 0;
      if (loyaltyText) loyaltyText.textContent = "−0 ₫";
      if (loyaltyNote) { loyaltyNote.textContent = ""; loyaltyNote.hidden = true; }
    }
  };
  let currentCheckoutFee = undefined;
  let currentNetProductTotal = total;
  let syncPaymentHelp = () => {};
  const shippingHelpEl = root.querySelector("[data-checkout-shipping-help]");
  const shippingNoticeEl = root.querySelector("[data-checkout-shipping-notice]");
  const updateShippingTotal = () => {
    if (!isActiveCheckoutForm()) return;
    const cityVal = String(form.elements.city.value || "").trim();
    const waitingForAddress = !cityVal && !freeNationwide;
    const fee = freeNationwide ? 0 : window.GAERUCheckout.shippingFee(shippingRates, cityVal);
    updateLoyaltyDiscount(fee);
    const netProductTotal = Math.max(0, total - bundleDiscount - voucherDiscount - loyaltyDiscount);
    currentCheckoutFee = fee;
    currentNetProductTotal = netProductTotal;
    const shipEl = root.querySelector("[data-checkout-shipping]");
    if (shipEl) {
      if (waitingForAddress) shipEl.textContent = "Tính sau khi chọn địa chỉ";
      else if (fee === undefined) shipEl.textContent = "Chưa hỗ trợ tuyến này";
      else if (fee === 0) shipEl.textContent = "Miễn phí (0 ₫)";
      else shipEl.textContent = formatPrice(fee);
    }
    const checkoutTotalEl = root.querySelector("[data-checkout-total]");
    if (checkoutTotalEl) {
      if (waitingForAddress) {
        checkoutTotalEl.innerHTML = `<span class="vnd-amount">${escapeHtml(formatPrice(netProductTotal))}</span> + phí giao hàng`;
      } else if (fee === undefined) {
        checkoutTotalEl.innerHTML = `Chưa hỗ trợ giao tới địa chỉ này`;
      } else {
        checkoutTotalEl.innerHTML = `<span class="vnd-amount">${escapeHtml(formatPrice(netProductTotal + fee))}</span>`;
      }
    }
    if (shippingHelpEl) {
      if (freeNationwide) shippingHelpEl.textContent = shippingHelp;
      else if (waitingForAddress) shippingHelpEl.textContent = shippingHelp;
      else if (fee === undefined) shippingHelpEl.textContent = "Địa chỉ hiện chưa thuộc tuyến giao hàng đang phục vụ. Vui lòng chọn khu vực khác hoặc liên hệ GAERU.";
      else if (fee === 0) shippingHelpEl.textContent = "Áp dụng miễn phí giao hàng cho tuyến đã chọn.";
      else shippingHelpEl.textContent = "Phí giao hàng áp dụng cho tuyến đã chọn theo bảng phí của GAERU.";
    }
    if (shippingNoticeEl) {
      const message = freeNationwide ? "Miễn phí giao hàng toàn quốc."
        : waitingForAddress ? "Chọn tỉnh/thành phố và phường/xã để xem phí giao hàng."
        : fee === undefined ? "Chưa hỗ trợ giao tới địa chỉ này."
        : fee === 0 ? "Miễn phí giao hàng cho tuyến đã chọn."
        : `Phí giao hàng cho tuyến đã chọn: ${formatPrice(fee)}.`;
      shippingNoticeEl.textContent = " " + message;
    }
    syncPaymentHelp();
    syncPricingRevisionFromState();
  };
  const syncBundleDiscountUi = (nextBundleDiscount) => {
    if (!isActiveCheckoutForm()) return;
    bundleDiscount = Math.max(0, Number(nextBundleDiscount) || 0);
    const bRow = root.querySelector("[data-checkout-bundle-row]");
    const bEl = root.querySelector("[data-checkout-bundle-discount]");
    if (bRow) bRow.hidden = bundleDiscount <= 0;
    if (bEl) bEl.textContent = "−" + formatPrice(bundleDiscount);
  };
  const BUNDLE_QUOTE_TIMEOUT_MS = Number(window.GAERUCheckout?.bundleQuoteTimeoutMs) > 0
    ? Number(window.GAERUCheckout.bundleQuoteTimeoutMs)
    : 8000;
  let bundleQuoteVersion = 0;
  let bundleQuoteStatus = rows.length >= 2 ? "pending" : "ready";
  let bundleQuoteError = "";
  let bundleQuoteController = null;
  let bundleQuotePromise = Promise.resolve({ ok: true });
  const startBundleQuote = ({ timeoutMs = BUNDLE_QUOTE_TIMEOUT_MS } = {}) => {
    if (rows.length < 2) {
      bundleQuoteStatus = "ready";
      bundleQuoteError = "";
      bundleQuotePromise = Promise.resolve({ ok: true });
      return bundleQuotePromise;
    }
    if (bundleQuoteController) {
      try { bundleQuoteController.abort(); } catch (_) {}
      bundleQuoteController = null;
    }
    const qVer = ++bundleQuoteVersion;
    bundleQuoteStatus = "pending";
    bundleQuoteError = "";
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    bundleQuoteController = controller;
    let settled = false;
    let timerId = null;
    const reqPromise = apiRequest("/api/bundles/quote", {
      method: "POST",
      body: JSON.stringify({ items: rows.map(({ variantId, quantity }) => ({ variantId, quantity })) }),
      gaeruBackground: true,
      ...(controller ? { signal: controller.signal } : {})
    });
    const timeoutPromise = (typeof setTimeout === "function" && timeoutMs > 0)
      ? new Promise((_, reject) => {
          timerId = setTimeout(() => {
            if (settled) return;
            try { controller?.abort(); } catch (_) {}
            const err = new Error("Không thể tải ưu đãi combo kịp thời. Vui lòng thử lại trước khi đặt hàng.");
            err.code = "QUOTE_TIMEOUT";
            reject(err);
          }, timeoutMs);
        })
      : new Promise(() => {});
    bundleQuotePromise = Promise.race([reqPromise, timeoutPromise]).then(q => {
      settled = true;
      if (timerId !== null) clearTimeout(timerId);
      if (bundleQuoteController === controller) bundleQuoteController = null;
      if (!isActiveCheckoutForm() || qVer !== bundleQuoteVersion) return { ok: true, stale: true };
      const prevDisc = bundleDiscount;
      const disc = Number(q?.bundleDiscountVnd ?? q?.totalBundleDiscountVnd ?? 0);
      bundleQuoteStatus = "ready";
      bundleQuoteError = "";
      syncBundleDiscountUi(disc);
      updateShippingTotal();
      return { ok: true, changed: disc !== prevDisc };
    }).catch((err) => {
      settled = true;
      if (timerId !== null) clearTimeout(timerId);
      if (bundleQuoteController === controller) bundleQuoteController = null;
      if (!isActiveCheckoutForm() || qVer !== bundleQuoteVersion) return { ok: true, stale: true };
      bundleQuoteStatus = "failed";
      bundleQuoteError = err?.code === "QUOTE_TIMEOUT"
        ? "Không thể tải ưu đãi combo kịp thời. Vui lòng thử lại trước khi đặt hàng."
        : "Không thể kiểm tra ưu đãi combo lúc này. Vui lòng thử lại trước khi đặt hàng.";
      return { ok: false, error: bundleQuoteError, code: err?.code || "QUOTE_FAILED" };
    });
    return bundleQuotePromise;
  };
  if (rows.length >= 2) {
    startBundleQuote();
  }
  const resetVoucher=()=>{voucherDiscount=0;appliedVoucher='';if(isActiveCheckoutForm()){const dEl=root.querySelector('[data-checkout-discount]');if(dEl)dEl.textContent=formatPrice(0);}updateShippingTotal();};
  let voucherRevision=0,voucherTimer=null,voucherInFlight=null;
  const validateVoucher=async({silentError=false}={})=>{
    const revision=++voucherRevision,code=voucherInput.value.trim().toUpperCase();
    if(!code)return false;
    const run=(async()=>{
      try{
        const quote=await apiRequest('/api/customer/marketing/quote',{method:'POST',body:JSON.stringify({code,items:rows.map(({variantId,quantity})=>({variantId,quantity}))}),...(silentError?{gaeruBackground:true}:{})});
        if(!isActiveCheckoutForm()||revision!==voucherRevision||voucherInput.value.trim().toUpperCase()!==code)return false;
        if(quote.subtotalVnd!==total)throw Error('Giá đã thay đổi. Tải lại trang trước khi áp dụng.');
        if(quote.bundleDiscountVnd!==undefined&&quote.bundleDiscountVnd!==null&&Number.isFinite(Number(quote.bundleDiscountVnd))){
          if(bundleQuoteController){try{bundleQuoteController.abort();}catch(_){}bundleQuoteController=null;}
          bundleQuoteVersion++;
          bundleQuoteStatus="ready";
          bundleQuoteError="";
          bundleQuotePromise=Promise.resolve({ok:true});
          syncBundleDiscountUi(quote.bundleDiscountVnd);
        }
        appliedVoucher=quote.code;
        voucherDiscount=quote.discountVnd;
        root.querySelector('[data-checkout-discount]').textContent='−'+formatPrice(voucherDiscount);
        voucherFeedback.textContent=quote.message;
        if(window.GAERUNotify?.toast)window.GAERUNotify.toast(quote.message,'success');
        updateShippingTotal();
        bumpPricingRevision();
        return true;
      }catch(error){
        if(isActiveCheckoutForm()&&revision===voucherRevision){
          resetVoucher();
          voucherFeedback.textContent=error.message;
          if(!silentError&&window.GAERUNotify?.toast)window.GAERUNotify.toast(error.message,'error');
        }
        return false;
      }finally{
        if(voucherInFlight===run)voucherInFlight=null;
      }
    })();
    voucherInFlight=run;
    return run;
  };
  voucherInput.addEventListener('input',()=>{voucherRevision++;clearTimeout(voucherTimer);voucherTimer=null;resetVoucher();bumpPricingRevision();voucherFeedback.textContent='';if(voucherInput.value.trim())voucherTimer=setTimeout(()=>{voucherTimer=null;validateVoucher({silentError:true});},650);});
  voucherInput.addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();clearTimeout(voucherTimer);voucherTimer=null;void validateVoucher();}});
  root.querySelector('[data-voucher-wallet]').addEventListener('click',event=>{window.GAERUVoucherWallet?.open({request:apiRequest,total,opener:event.currentTarget,onSelect:async code=>{voucherRevision++;clearTimeout(voucherTimer);voucherTimer=null;voucherInput.value=code;resetVoucher();bumpPricingRevision();voucherFeedback.textContent='';if(!code)return {ok:true};const ok=await validateVoucher();return {ok,message:voucherFeedback.textContent};}});});
  root.querySelector('[data-voucher-apply]').addEventListener('click',async()=>{clearTimeout(voucherTimer);voucherTimer=null;return validateVoucher();});
  let loyaltyRequestVersion=0;
  const loadCheckoutLoyalty = () => {
    const custId=window.GAERUCustomerSession?.customer?.id || null;
    if(custId===loyaltyLoadedForId) return;
    const version=++loyaltyRequestVersion;
    loyaltyLoadedForId=custId;
    loyaltyPoints=0;
    if(loyaltyCheckbox) loyaltyCheckbox.checked=false;
    if(loyaltySection) loyaltySection.hidden=true;
    if(loyaltyAvailable) loyaltyAvailable.textContent="0";
    updateShippingTotal();
    if(!custId) return;
    apiRequest("/api/customer/loyalty",{gaeruBackground:true}).then(data=>{
      if(!form.isConnected || version!==loyaltyRequestVersion || window.GAERUCustomerSession?.customer?.id!==custId) return;
      loyaltyPoints=Math.max(0,Number(data?.loyalty?.pointsBalance)||0);
      if(loyaltySection) loyaltySection.hidden=loyaltyPoints===0;
      if(loyaltyAvailable) loyaltyAvailable.textContent=new Intl.NumberFormat('vi-VN').format(loyaltyPoints);
      updateShippingTotal();
    }).catch(()=>{if(version===loyaltyRequestVersion) loyaltyLoadedForId=null;});
  };
  loadCheckoutLoyalty();
  const onLoyaltyCustomerUpdated = () => { if (!form.isConnected) { document.removeEventListener("gaeru:customer-updated", onLoyaltyCustomerUpdated); return; } loadCheckoutLoyalty(); };
  document.addEventListener("gaeru:customer-updated", onLoyaltyCustomerUpdated);
  if (loyaltyCheckbox) {
    loyaltyCheckbox.addEventListener("change", () => {
      loyaltyCustomDirty = false;
      updateShippingTotal();
    });
  }
  if (loyaltyInput) {
    loyaltyInput.addEventListener("input", () => {
      loyaltyCustomDirty = true;
      updateShippingTotal();
    });
  }
  form.addEventListener("input", (e) => { if (e.target?.name) e.target.dataset.userDirty = "1"; });
  form.elements.city.addEventListener("change", updateShippingTotal);
  form.elements.city.addEventListener("input", updateShippingTotal);
  root.shippingRates=shippingRates;
  window.GAERUCheckout.hydrateContact({root,form,request:apiRequest,updateTotal:updateShippingTotal});
  updateShippingTotal();
  const updatePaymentHelp = () => {
    const bank = storeSettings.bankTransfer;
    const momoAio = storeSettings.momo?.requestType === "payWithMethod";
    const payableEstimate = currentCheckoutFee === undefined ? currentNetProductTotal : currentNetProductTotal + currentCheckoutFee;
    let momoHelp = momoAio
      ? "Bạn sẽ được chuyển tới cổng thanh toán MoMo All-in-One để chọn Ví MoMo, AIO QR, Thẻ ATM nội địa hoặc Visa/Master/JCB (phiên có hiệu lực 15 phút). Giao dịch thành công sẽ tự động duyệt đơn sang Chờ gửi hàng."
      : "Bạn sẽ được chuyển tới trang thanh toán chính thức của MoMo (Ví MoMo, AIO QR hoặc Ví Trả Sau · phiên có hiệu lực 15 phút). Giao dịch thành công sẽ tự động duyệt đơn sang Chờ gửi hàng.";
    if (payableEstimate > 50000000) {
      momoHelp = "Lưu ý: Tổng đơn hiện tại vượt hạn mức tối đa 50.000.000 ₫ mỗi giao dịch của MoMo. Vui lòng chọn Chuyển khoản VietQR hoặc COD.";
    } else if (currentCheckoutFee !== undefined && payableEstimate < 1000) {
      momoHelp = "Lưu ý: MoMo yêu cầu tổng thanh toán tối thiểu 1.000 ₫. Vui lòng giảm số GAERU Xu sử dụng hoặc chọn COD.";
    } else if (momoAio && currentCheckoutFee !== undefined && payableEstimate < 10000) {
      momoHelp = "Bạn sẽ được chuyển tới cổng MoMo (Ví MoMo/AIO QR từ 1.000 ₫; tùy chọn thẻ ATM nội địa và Visa/Master/JCB kích hoạt cho đơn từ 10.000 ₫).";
    }
    const map = {
      cod: storeSettings.cod?.instructions || "Thanh toán trực tiếp khi nhận hàng. GAERU sẽ xác nhận đơn trước khi gửi.",
      bank_transfer: bank
        ? `Chuyển khoản tới ${bank.bankName} · STK ${bank.accountNumber} (${bank.accountHolder}) với nội dung theo cú pháp ${bank.transferSyntax}. Giao dịch khớp tự động sẽ duyệt đơn sang Chờ gửi hàng, bỏ qua bước xác nhận.`
        : "Chuyển khoản ngân hàng theo cú pháp mã đơn. Đơn được duyệt tự động sang Chờ gửi hàng ngay khi khớp giao dịch.",
      momo: momoHelp,
    };
    paymentHelp.textContent = map[paymentMethod.value] || map.cod;
  };
  syncPaymentHelp = updatePaymentHelp;



  const paymentCards = [...(form.querySelectorAll?.("[data-payment-card]") || [])];
  const syncPaymentCards = () => {
    const activeVal = paymentMethod.value;
    for (const cardBtn of paymentCards) {
      const selected = cardBtn.dataset.paymentCard === activeVal;
      cardBtn.classList?.toggle("is-selected", selected);
      cardBtn.setAttribute?.("aria-checked", String(selected));
      cardBtn.setAttribute?.("tabindex", selected ? "0" : "-1");
    }
  };
  for (const cardBtn of paymentCards) {
    cardBtn.addEventListener("click", () => {
      const nextMethod = cardBtn.dataset.paymentCard;
      if (!nextMethod || paymentMethod.value === nextMethod) return;
      paymentMethod.value = nextMethod;
      syncPaymentCards();
      updatePaymentHelp();
      try {
        const Evt = form.ownerDocument?.defaultView?.Event || (typeof Event === "function" ? Event : null);
        if (Evt) paymentMethod.dispatchEvent(new Evt("change", { bubbles: true }));
      } catch (_) {}
    });
    cardBtn.addEventListener("keydown", (e) => {
      if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft"].includes(e.key) || !paymentCards.length) return;
      e.preventDefault();
      const idx = paymentCards.indexOf(cardBtn);
      const step = (e.key === "ArrowDown" || e.key === "ArrowRight") ? 1 : -1;
      const targetCard = paymentCards[(idx + step + paymentCards.length) % paymentCards.length];
      targetCard?.focus?.();
      targetCard?.click?.();
    });
  }
  // bind paymentMethod change
  paymentMethod.addEventListener("change", () => {
    syncPaymentCards();
    updateShippingTotal();
  });
  syncPaymentCards();
  updatePaymentHelp();

  const priceChangeEl = form.querySelector("[data-price-change-notice]");
  const submitButtonEl = form.querySelector('button[type="submit"]');
  const clearPriceChangeNotice = () => {
    if (!isActiveCheckoutForm()) return;
    if (priceChangeEl) {
      priceChangeEl.hidden = true;
      priceChangeEl.innerHTML = "";
    }
    if (submitButtonEl) submitButtonEl.textContent = "Đặt hàng";
  };
  const showReviewRequiredNotice = (message) => {
    if (!isActiveCheckoutForm()) return;
    if (priceChangeEl) {
      priceChangeEl.hidden = false;
      priceChangeEl.innerHTML = `<div style="padding:10px 12px;border:1px solid #f59e0b;border-radius:10px;background:#fffbeb;color:#92400e;margin-bottom:10px;font-size:13.5px;line-height:1.5;"><p style="margin:0;">${escapeHtml(message)}</p></div>`;
    }
    if (submitButtonEl) submitButtonEl.textContent = "Xác nhận đặt hàng với giá mới";
  };
  const applyServerPriceChangeNotice = (pricing, snapshot) => {
    if (!isActiveCheckoutForm() || !priceChangeEl || !pricing?.current) return;
    const prev = pricing.previous || {};
    const cur = pricing.current;
    const expectedShippingFeeVnd = snapshot?.shippingFeeVnd;
    const needsReload = (cur.subtotalVnd !== undefined && cur.subtotalVnd !== total) ||
      (cur.shippingFeeVnd !== undefined && expectedShippingFeeVnd !== undefined && cur.shippingFeeVnd !== expectedShippingFeeVnd);
    const changes = [];
    if (prev.bundleDiscountVnd !== undefined && cur.bundleDiscountVnd !== undefined && prev.bundleDiscountVnd !== cur.bundleDiscountVnd) {
      changes.push(`Ưu đãi combo: −${formatPrice(prev.bundleDiscountVnd)} → −${formatPrice(cur.bundleDiscountVnd)}`);
    }
    if (prev.voucherDiscountVnd !== undefined && cur.voucherDiscountVnd !== undefined && prev.voucherDiscountVnd !== cur.voucherDiscountVnd) {
      changes.push(`Voucher: −${formatPrice(prev.voucherDiscountVnd)} → −${formatPrice(cur.voucherDiscountVnd)}`);
    }
    if (prev.loyaltyDiscountVnd !== undefined && cur.loyaltyDiscountVnd !== undefined && prev.loyaltyDiscountVnd !== cur.loyaltyDiscountVnd) {
      changes.push(`GAERU Xu: −${formatPrice(prev.loyaltyDiscountVnd)} → −${formatPrice(cur.loyaltyDiscountVnd)}`);
    }
    if (!needsReload) {
      // Fence any older in-flight bundle or voucher quotes before applying authoritative server pricing (T12).
      if (bundleQuoteController) {
        try { bundleQuoteController.abort(); } catch (_) {}
        bundleQuoteController = null;
      }
      bundleQuoteVersion++;
      bundleQuoteStatus = "ready";
      bundleQuoteError = "";
      bundleQuotePromise = Promise.resolve({ ok: true });
      voucherRevision++;
      clearTimeout(voucherTimer);
      voucherTimer = null;
      if (cur.bundleDiscountVnd !== undefined) {
        syncBundleDiscountUi(cur.bundleDiscountVnd);
      }
      if (cur.voucherDiscountVnd !== undefined) {
        voucherDiscount = Math.max(0, Number(cur.voucherDiscountVnd) || 0);
        const dEl = root.querySelector("[data-checkout-discount]");
        if (dEl) dEl.textContent = voucherDiscount > 0 ? "−" + formatPrice(voucherDiscount) : formatPrice(0);
      }
      if (cur.loyaltyDiscountVnd !== undefined && loyaltyCheckbox?.checked) {
        loyaltyDiscount = Math.max(0, Number(cur.loyaltyDiscountVnd) || 0);
        if (loyaltyInput) {
          loyaltyInput.value = String(loyaltyDiscount);
          loyaltyCustomDirty = true;
        }
      }
      updateShippingTotal();
      syncPricingRevisionFromState();
    }
    const totalLine = prev.totalVnd !== undefined && cur.totalVnd !== undefined
      ? `Tổng thanh toán thay đổi: <strong>${escapeHtml(formatPrice(prev.totalVnd))}</strong> → <strong>${escapeHtml(formatPrice(cur.totalVnd))}</strong>.`
      : (cur.totalVnd !== undefined ? `Tổng thanh toán mới: <strong>${escapeHtml(formatPrice(cur.totalVnd))}</strong>.` : "Giá hoặc ưu đãi đơn hàng đã thay đổi.");
    const detailHtml = changes.length ? `<ul style="margin:6px 0 8px 18px;padding:0;font-size:13px;">${changes.map(c => `<li>${escapeHtml(c)}</li>`).join("")}</ul>` : "";
    const hint = needsReload
      ? "Giá sản phẩm hoặc phí giao hàng đã thay đổi. Vui lòng tải lại trang để cập nhật trước khi đặt hàng."
      : "Đơn hàng chưa được tạo. Vui lòng kiểm tra lại tổng thanh toán mới và bấm xác nhận nếu bạn đồng ý.";
    priceChangeEl.hidden = false;
    priceChangeEl.innerHTML = `<div style="padding:10px 12px;border:1px solid #f59e0b;border-radius:10px;background:#fffbeb;color:#92400e;margin-bottom:10px;font-size:13.5px;line-height:1.5;"><p style="margin:0 0 4px;">${totalLine}</p>${detailHtml}<p style="margin:0;">${escapeHtml(hint)}</p></div>`;
    if (submitButtonEl && !needsReload) submitButtonEl.textContent = "Xác nhận đặt hàng với giá mới";
  };
  const onPricingControlChanged = () => {
    bumpPricingRevision();
    clearPriceChangeNotice();
  };
  form.elements.city.addEventListener("change", onPricingControlChanged);
  form.elements.city.addEventListener("input", onPricingControlChanged);
  form.elements.shippingCarrierId?.addEventListener("change", onPricingControlChanged);
  paymentMethod.addEventListener("change", onPricingControlChanged);
  voucherInput.addEventListener("input", onPricingControlChanged);
  loyaltyCheckbox?.addEventListener("change", onPricingControlChanged);
  loyaltyInput?.addEventListener("input", onPricingControlChanged);

  let sending = false;
  let closingAttempt = false;
  const pendingGuardEl = form.querySelector("[data-pending-checkout-guard]");
  const renderPendingGuardNotice = (message) => {
    if (!pendingGuardEl) return;
    const record = readValidPendingOrder(formOwner);
    if (!record) {
      pendingGuardEl.hidden = true;
      pendingGuardEl.innerHTML = "";
      return;
    }
    const text = message || "Lần gửi đơn trước chưa có kết quả xác nhận từ máy chủ. Bạn có thể kiểm tra lại trạng thái, bấm Đặt hàng lại với nguyên thông tin cũ, hoặc chủ động bắt đầu lượt đặt mới.";
    pendingGuardEl.hidden = false;
    pendingGuardEl.innerHTML = `<p style="margin:0 0 8px;color:#92400e;font-size:13.5px;line-height:1.5;">${escapeHtml(text)}</p><div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;"><button type="button" class="secondary-button" data-pending-recheck>Kiểm tra lại trạng thái</button><button type="button" class="secondary-button" data-pending-start-new>Bắt đầu lượt đặt mới</button></div>`;
    const recheckBtn = pendingGuardEl.querySelector("[data-pending-recheck]");
    const resetBtn = pendingGuardEl.querySelector("[data-pending-start-new]");
    if (recheckBtn) {
      recheckBtn.onclick = async () => {
        if (!isActiveCheckoutForm()) return;
        const active = readValidPendingOrder(formOwner);
        if (!active) { renderPendingGuardNotice(); return; }
        recheckBtn.disabled = true;
        if (resetBtn) resetBtn.disabled = true;
        const state = await checkPendingOrderStatus(active.key);
        if (!isActiveCheckoutForm() || pendingOrder(formOwner)?.key !== active.key) return;
        if (state.status === "completed") {
          renderCompletedOrderView(root, state, {
            owner: formOwner,
            key: active.key,
            storageKey: active.storageKey,
            generation: active.generation,
            items: active.items,
            rows,
            direct: active.direct
          });
          return;
        }
        if (state.status === "abandoned" && acknowledgeAbandonedAttempt(formOwner, active)) {
          renderPendingGuardNotice();
          return;
        }
        if (state.status !== "unknown") {
          renderPendingOrderStatusPanel(root, state, () => renderCheckout());
          return;
        }
        renderPendingGuardNotice("Chưa thấy đơn đã lưu cho lần gửi trước. Bạn có thể gửi lại đúng thông tin cũ (cùng mã chống trùng) hoặc chọn \"Bắt đầu lượt đặt mới\" nếu muốn sửa thông tin để đặt đơn khác.");
      };
    }
    if (resetBtn) {
      resetBtn.onclick = async () => {
        if (sending || closingAttempt || !isActiveCheckoutForm()) return;
        const active = readValidPendingOrder(formOwner);
        if (!active) { renderPendingGuardNotice(); return; }
        resetBtn.disabled = true;
        if (recheckBtn) recheckBtn.disabled = true;
        closingAttempt = true;
        let state;
        try {
          state = await apiRequest("/api/orders/checkout-attempt/close", {
            method: "POST",
            headers: { "X-Idempotency-Key": active.key, "X-Checkout-Customer": formOwner },
            gaeruBackground: true
          });
          if (state.status === "completed" && !state.orderNumber && !state.order) state = await checkPendingOrderStatus(active.key);
        } catch {
          state = { status: "unavailable" };
        } finally {
          closingAttempt = false;
        }
        if (!isActiveCheckoutForm() || pendingOrder(formOwner)?.key !== active.key) return;
        if (state.status === "completed") {
          renderCompletedOrderView(root, state, {
            owner: formOwner,
            key: active.key,
            storageKey: active.storageKey,
            generation: active.generation,
            items: active.items,
            rows,
            direct: active.direct
          });
          return;
        }
        if (state.status === "in_progress" || state.status === "needs_review") {
          renderPendingOrderStatusPanel(root, state, () => renderCheckout());
          return;
        }
        if (state.status !== "abandoned") {
          renderPendingGuardNotice("Chưa xác nhận đã đóng lượt trước. Vui lòng kiểm tra lại trạng thái.");
          return;
        }
        if (!acknowledgeAbandonedAttempt(formOwner, active)) {
          renderPendingGuardNotice(closedAttemptStorageMessage);
          return;
        }
        renderPendingGuardNotice();
        const fb = root.querySelector("#checkout-feedback");
        if (fb) fb.textContent = "Đã mở lượt đặt mới. Bạn có thể kiểm tra thông tin và bấm Đặt hàng.";
      };
    }
  };
  if (readValidPendingOrder(formOwner)) renderPendingGuardNotice();

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if(sending || closingAttempt || !isActiveCheckoutForm())return;
    const submittingOwner=formOwner;
    sending=true;
    let keepLocked=false;
    const button = form.querySelector('button[type="submit"]');
    const feedback = root.querySelector("#checkout-feedback");
    button.disabled = true;
    feedback.textContent = "Đang gửi yêu cầu đặt hàng…";
    try {
      syncPricingRevisionFromState();
      const initialClickState = readPricingState();
      const initialClickRevision = pricingRevision;
      if (window.GAERUCheckout.shippingFee(shippingRates,form.elements.city.value)===undefined)throw Error("Chưa có phí giao hàng cho tỉnh/thành phố này. Kiểm tra lại địa chỉ.");
      if(shippingCarriers.length&&!form.elements.shippingCarrierId?.value)throw Error('Vui lòng chọn đơn vị vận chuyển.');
      const checkoutCsrf=await formCsrf;
      if(!isActiveCheckoutForm()) return;
      if(!checkoutCsrf) throw Error("Phiên đặt hàng chưa sẵn sàng. Vui lòng tải lại trang.");
      syncPricingRevisionFromState();
      if (pricingRevision !== initialClickRevision) {
        const msg = "Lựa chọn ưu đãi hoặc thông tin thanh toán vừa thay đổi. Vui lòng kiểm tra lại tổng thanh toán và bấm đặt hàng lại.";
        showReviewRequiredNotice(msg);
        feedback.textContent = msg;
        return;
      }
      // CHECKOUT-PRICE-02: Settle bundle quote (with bounded deadline & retry) BEFORE voucher validation and snapshot lock.
      if (rows.length >= 2) {
        if (bundleQuoteStatus === "failed") {
          startBundleQuote();
        }
        if (bundleQuoteStatus === "pending") {
          const bundleResult = await bundleQuotePromise;
          if (!isActiveCheckoutForm()) return;
          if (!bundleResult?.ok) {
            throw Error(bundleResult?.error || "Không thể kiểm tra ưu đãi combo lúc này. Vui lòng thử lại trước khi đặt hàng.");
          }
          const afterBundleState = readPricingState();
          const userChangedControls =
            afterBundleState.voucherInputCode !== initialClickState.voucherInputCode ||
            afterBundleState.appliedVoucherCode !== initialClickState.appliedVoucherCode ||
            afterBundleState.loyaltyChecked !== initialClickState.loyaltyChecked ||
            afterBundleState.loyaltyRawInput !== initialClickState.loyaltyRawInput ||
            afterBundleState.city !== initialClickState.city ||
            afterBundleState.shippingCarrierId !== initialClickState.shippingCarrierId ||
            afterBundleState.paymentMethod !== initialClickState.paymentMethod;
          if (userChangedControls) {
            const msg = "Lựa chọn ưu đãi hoặc thanh toán vừa thay đổi trong lúc tải báo giá combo. Vui lòng kiểm tra lại tổng thanh toán mới và bấm xác nhận đặt hàng.";
            showReviewRequiredNotice(msg);
            feedback.textContent = msg;
            return;
          }
          if (bundleResult.changed || afterBundleState.totalVnd !== initialClickState.totalVnd) {
            const msg = "Ưu đãi combo vừa được cập nhật làm thay đổi tổng thanh toán. Vui lòng kiểm tra lại tổng mới và bấm xác nhận đặt hàng.";
            showReviewRequiredNotice(msg);
            feedback.textContent = msg;
            return;
          }
        }
      }
      const pendingVoucherCode = voucherInput.value.trim().toUpperCase();
      if(pendingVoucherCode && appliedVoucher !== pendingVoucherCode){
        const beforeVoucherState = readPricingState();
        clearTimeout(voucherTimer);
        voucherTimer = null;
        if(!await validateVoucher())throw Error('Voucher chưa hợp lệ. Kiểm tra hoặc bỏ mã để tiếp tục.');
        if(!isActiveCheckoutForm()) return;
        const afterVoucherState = readPricingState();
        const changedDuringVoucher =
          afterVoucherState.voucherInputCode !== pendingVoucherCode ||
          afterVoucherState.appliedVoucherCode !== pendingVoucherCode ||
          afterVoucherState.loyaltyChecked !== beforeVoucherState.loyaltyChecked ||
          afterVoucherState.loyaltyRawInput !== beforeVoucherState.loyaltyRawInput ||
          afterVoucherState.city !== beforeVoucherState.city ||
          afterVoucherState.shippingCarrierId !== beforeVoucherState.shippingCarrierId ||
          afterVoucherState.paymentMethod !== beforeVoucherState.paymentMethod;
        if (changedDuringVoucher) {
          const msg = "Thông tin ưu đãi hoặc thanh toán vừa thay đổi trong lúc kiểm tra voucher. Vui lòng kiểm tra lại tổng thanh toán và bấm đặt hàng lại.";
          showReviewRequiredNotice(msg);
          feedback.textContent = msg;
          return;
        }
      }
      if(!isActiveCheckoutForm()) return;
      const shippingFeeVnd = window.GAERUCheckout.shippingFee(shippingRates,form.elements.city.value);
      if (shippingFeeVnd === undefined) throw Error("Chưa có phí giao hàng cho tỉnh/thành phố này. Kiểm tra lại địa chỉ.");
      updateLoyaltyDiscount(shippingFeeVnd);
      syncPricingRevisionFromState();
      const snapshot = capturePricingSnapshot();
      if (snapshot.voucherInputCode !== snapshot.appliedVoucherCode) {
        const msg = "Mã giảm giá chưa được áp dụng khớp với mã đang nhập. Vui lòng kiểm tra lại trước khi đặt hàng.";
        showReviewRequiredNotice(msg);
        feedback.textContent = msg;
        return;
      }
      const payload = {
          cartSource:purchase.direct?"direct":"cart",
          customer: { ...snapshot.customer },
          shippingCarrierId:snapshot.shippingCarrierId||undefined,
          expectedShippingFeeVnd:snapshot.shippingFeeVnd,
          voucherCode:snapshot.appliedVoucherCode||undefined,
          loyaltyPointsToRedeem: snapshot.loyaltyDiscountVnd > 0 ? snapshot.loyaltyDiscountVnd : undefined,
          paymentMethod: snapshot.paymentMethod,
          expectedSubtotalVnd:snapshot.subtotalVnd,
          expectedBundleDiscountVnd:snapshot.bundleDiscountVnd,
          expectedVoucherDiscountVnd:snapshot.voucherDiscountVnd,
          expectedLoyaltyDiscountVnd:snapshot.loyaltyDiscountVnd,
          expectedTotalVnd:snapshot.totalVnd,
          items: snapshot.items.map(({ variantId, quantity }) => ({ variantId, quantity }))
      };
      const intent=await checkoutIntent(payload);
      if (!isActiveCheckoutForm()) return;
      if (!isSnapshotCurrent(snapshot)) {
        const msg = "Lựa chọn ưu đãi hoặc thông tin thanh toán vừa thay đổi. Vui lòng kiểm tra lại tổng thanh toán và bấm đặt hàng lại.";
        showReviewRequiredNotice(msg);
        feedback.textContent = msg;
        return;
      }
      // CHECKOUT-DUP-01: Reconcile any uncertain prior attempt BEFORE creating or overwriting a new key.
      const existingPending = readValidPendingOrder(submittingOwner);
      if (existingPending) {
        feedback.textContent = "Đang kiểm tra kết quả lần đặt hàng trước…";
        const priorState = await checkPendingOrderStatus(existingPending.key);
        if (!isActiveCheckoutForm() || pendingOrder(submittingOwner)?.key !== existingPending.key) return;
        if (priorState.status === "completed") {
          keepLocked = true;
          renderCompletedOrderView(root, priorState, {
            owner: submittingOwner,
            key: existingPending.key,
            storageKey: existingPending.storageKey,
            generation: existingPending.generation,
            items: existingPending.items,
            rows,
            direct: existingPending.direct
          });
          return;
        }
        if (priorState.status === "abandoned") {
          const advanced = acknowledgeAbandonedAttempt(submittingOwner, existingPending);
          renderPendingGuardNotice(advanced ? undefined : closedAttemptStorageMessage);
          feedback.textContent = advanced ? "Lượt trước đã đóng. Vui lòng bấm Đặt hàng để bắt đầu lượt mới." : closedAttemptStorageMessage;
          return;
        }
        if (priorState.status !== "unknown") {
          keepLocked = true;
          renderPendingOrderStatusPanel(root, priorState, () => renderCheckout());
          return;
        }
        // priorState.status === "unknown": never silently overwrite the old attempt key when payload changed.
        if (intent.key !== (existingPending.clientKey || existingPending.key)) {
          renderPendingGuardNotice("Bạn vừa sửa thông tin trong khi lần đặt hàng trước chưa rõ kết quả. Hãy bấm \"Kiểm tra lại trạng thái\" hoặc chọn \"Bắt đầu lượt đặt mới\" trước khi gửi đơn với thông tin mới để tránh tạo trùng đơn.");
          feedback.textContent = "Cần xác nhận lần đặt hàng trước khi gửi thông tin mới.";
          return;
        }
        if (!isSnapshotCurrent(snapshot)) {
          const msg = "Lựa chọn ưu đãi hoặc thông tin thanh toán vừa thay đổi. Vui lòng kiểm tra lại tổng thanh toán và bấm đặt hàng lại.";
          showReviewRequiredNotice(msg);
          feedback.textContent = msg;
          return;
        }
      }
      if(submittingOwner!=="guest" && !purchase.direct && !existingPending) {
        await mergeCartWithServer();
        if(!isActiveCheckoutForm()) return;
        if(cartOwner()!==submittingOwner || cartOperations(submittingOwner).length) throw Error("Giỏ hàng chưa đồng bộ. Vui lòng thử lại.");
        const currentRows=cartRows(readCart()).filter(i=>i.variant.stockQuantity>0);
        if(quantityChanges(rows,currentRows).length) throw Error("Giỏ hàng đã thay đổi. Vui lòng tải lại trước khi đặt đơn.");
      }
      if(!isActiveCheckoutForm()) return;
      if(!isSnapshotCurrent(snapshot)) {
        const msg = "Lựa chọn ưu đãi hoặc thông tin thanh toán vừa thay đổi. Vui lòng kiểm tra lại tổng thanh toán và bấm đặt hàng lại.";
        showReviewRequiredNotice(msg);
        feedback.textContent = msg;
        return;
      }
      let attemptKey = existingPending?.key;
      if (!attemptKey) {
        const opened = await apiRequest("/api/orders/checkout-attempt/open", {
          method:"POST", headers:{"X-Idempotency-Key":intent.key,"X-Checkout-Customer":submittingOwner}, checkoutCsrf
        });
        if (!isActiveCheckoutForm() || cartOwner() !== submittingOwner || !isSnapshotCurrent(snapshot)) return;
        if (!/^[a-f0-9]{64}$/.test(opened?.key || "")) throw Error("Máy chủ chưa cấp mã lượt đặt hàng. Vui lòng tải lại trang.");
        if ((localStorage.getItem(intent.storageKey) || "initial") !== intent.generation) {
          throw Error("Lượt đặt hàng vừa thay đổi ở một tab khác. Vui lòng kiểm tra trước khi gửi lại.");
        }
        attemptKey = opened.key;
      }
      const pending={key:attemptKey,clientKey:intent.key,storageKey:intent.storageKey,generation:intent.generation,at:Date.now(),direct:purchase.direct,items:payload.items};
      try { sessionStorage.setItem(pendingOrderKey(submittingOwner),JSON.stringify(pending)); }
      catch { throw Error("Chưa lưu được lượt đặt hàng trên trình duyệt. Vui lòng kiểm tra cài đặt lưu dữ liệu trang."); }
      let result;
      try {
        result=await apiRequest("/api/orders",{method:"POST",headers:{"X-Idempotency-Key":attemptKey,"X-Checkout-Customer":submittingOwner},checkoutCsrf,body:JSON.stringify(payload)});
      } catch(error){
        if (error.code === "ORDER_ATTEMPT_ABANDONED" && error.orderNotCreated === true) {
          if (cartOwner() !== submittingOwner || pendingOrder(submittingOwner)?.key !== attemptKey) return;
          const advanced = acknowledgeAbandonedAttempt(submittingOwner, pending);
          if (isActiveCheckoutForm() && cartOwner() === submittingOwner) {
            renderPendingGuardNotice(advanced ? undefined : closedAttemptStorageMessage);
            feedback.textContent = advanced ? "Lượt trước đã đóng. Vui lòng kiểm tra thông tin và bấm Đặt hàng lại." : closedAttemptStorageMessage;
          }
          return;
        }
        if (error.code === "ORDER_ATTEMPT_REVIEW" || error.code === "ORDER_ATTEMPT_IN_PROGRESS") {
          if (isActiveCheckoutForm() && cartOwner() === submittingOwner && pendingOrder(submittingOwner)?.key === attemptKey) {
            keepLocked = true;
            renderPendingOrderStatusPanel(root, {status:error.code === "ORDER_ATTEMPT_REVIEW" ? "needs_review" : "in_progress"}, () => renderCheckout());
          }
          return;
        }
        // Reconcile pending/idempotency strictly for the submitted attempt/owner, even if form rerendered or owner switched.
        const definitelyNotCreated = error.orderNotCreated === true || (error.status && error.status < 500 && ![408, 409, 429].includes(error.status));
        if(definitelyNotCreated){
          clearPendingOrderIfMatch(submittingOwner, attemptKey);
        }
        if (!isActiveCheckoutForm()) return;
        const snapshotStillCurrent = isSnapshotCurrent(snapshot);
        if(definitelyNotCreated){
          renderPendingGuardNotice();
        } else {
          renderPendingGuardNotice("Chưa nhận được phản hồi xác nhận từ máy chủ cho lần đặt vừa rồi. Bấm \"Kiểm tra lại trạng thái\" hoặc giữ nguyên thông tin để thử lại cùng mã chống trùng.");
        }
        if (error.code === "PRICE_CHANGED" && error.pricing?.current) {
          if (!snapshotStillCurrent) {
            const currentCode = voucherInput.value.trim().toUpperCase();
            if (rows.length >= 2 && bundleQuoteStatus === "failed") {
              startBundleQuote();
            }
            if (currentCode && appliedVoucher !== currentCode && !voucherInFlight && !voucherTimer) {
              void validateVoucher({ silentError: true });
            }
            feedback.textContent = "Bạn đã thay đổi lựa chọn thanh toán trong lúc chờ phản hồi trước đó. Vui lòng kiểm tra tổng tiền hiện tại và bấm Đặt hàng.";
            return;
          }
          applyServerPriceChangeNotice(error.pricing, snapshot);
        } else if (!snapshotStillCurrent && definitelyNotCreated) {
          feedback.textContent = "Bạn đã thay đổi lựa chọn thanh toán trong lúc chờ yêu cầu trước đó. Vui lòng kiểm tra tổng tiền hiện tại và bấm Đặt hàng.";
          return;
        }
        throw error;
      }
      await window.GAERUCustomerSession?.refresh?.();
      if(!isActiveCheckoutForm() || cartOwner()!==submittingOwner) return;
      function finishOrder() {
        postOrderCart(submittingOwner,attemptKey,rows,purchase.direct);
        if (intent.complete()) clearPendingOrderIfMatch(submittingOwner, attemptKey);
      }
      if (result.paymentUrl) {
        const safePayUrl=safeCheckoutPaymentUrl(result.paymentUrl);
        if (!safePayUrl) {
          throw new Error("Liên kết cổng thanh toán không hợp lệ.");
        }
        keepLocked = true;
        finishOrder();
        location.assign(safePayUrl);
        return;
      }
      keepLocked = true;
      renderCompletedOrderView(root, result, {
        owner: submittingOwner,
        key: attemptKey,
        storageKey: intent.storageKey,
        generation: intent.generation,
        items: payload.items,
        rows,
        direct: purchase.direct
      });
    } catch (error) {
      if (isActiveCheckoutForm()) {
        feedback.textContent = error.message;
      }
    } finally {
      if (!keepLocked) {
        sending = false;
        if (isActiveCheckoutForm() && button) button.disabled = false;
      }
    }
  });
}

function renderMiniCart() {
  const root = document.querySelector("[data-mini-cart]");
  if (!root) return;
  const rows = cartRows(readCart());
  const cart = readCart();
  const count = cart.reduce((sum, item) => sum + item.quantity, 0);
  const total = rows.reduce((sum, item) => sum + item.variant.priceVnd * item.quantity, 0);
  const panelCount = document.querySelector("[data-cart-panel-count]");
  const footer = document.querySelector("[data-mini-cart-footer]");
  const totalElement = document.querySelector("[data-mini-cart-total]");
  const panelTitle = document.querySelector("#cart-panel-title");
  const cartHeading = document.querySelector(".cart-panel-heading");
  if (panelCount) {
    panelCount.textContent = `${count} sản phẩm`;
    panelCount.hidden = count === 0;
  }

  if (!rows.length && count > 0 && !products.length && !window.__gaeruProductsLoadFailed) {
    if (panelTitle) panelTitle.textContent = "Đang tải giỏ hàng…";
    cartHeading?.classList.remove("is-empty");
    root.innerHTML = '<p class="mini-cart-loading" role="status">Đang đồng bộ danh mục sản phẩm…</p>';
    if (footer) footer.hidden = true;
    return;
  }
  if (!rows.length) {
    if (panelTitle) panelTitle.textContent = "Giỏ hàng của bạn trống.";
    cartHeading?.classList.add("is-empty");
    root.innerHTML = window.GAERUEmptyCartMarkup;
    if (footer) footer.hidden = true;
    return;
  }
  if (panelTitle) panelTitle.textContent = "Giỏ hàng của bạn.";
  cartHeading?.classList.remove("is-empty");
  root.innerHTML = rows.map(({ variantId, quantity, product, variant }) => `
    <article class="mini-cart-item">
      <a class="mini-cart-image" href="/san-pham/${encodeURIComponent(product.slug)}">${variantThumbnailMarkup(product, variant, { width: 82, height: 82, alt: `${product.name} · ${variantDisplayLabel(variant)}` })}</a>
      <div class="mini-cart-info">
        <a class="mini-cart-name" href="/san-pham/${encodeURIComponent(product.slug)}">${escapeHtml(product.name)}</a>
        <span class="mini-cart-price">${escapeHtml(variantDisplayLabel(variant))} · ${formatPrice(variant.priceVnd)}</span>
        ${variantOptionImageMarkup(product, variant)}
        <div class="mini-quantity" aria-label="Số lượng ${escapeHtml(product.name)}">
          <button type="button" data-mini-quantity="decrease" data-product="${escapeHtml(variantId)}" aria-label="Giảm số lượng ${escapeHtml(product.name)}" ${quantity <= 1 ? "disabled" : ""}>−</button>
          <span>${quantity}</span>
          <button type="button" data-mini-quantity="increase" data-product="${escapeHtml(variantId)}" aria-label="Tăng số lượng ${escapeHtml(product.name)}" ${quantity >= Math.min(99, variant.stockQuantity) ? "disabled" : ""}>+</button>
          <button class="mini-remove" type="button" data-mini-remove="${escapeHtml(variantId)}">Xóa</button>
        </div>
      </div>
      <strong class="mini-line-total">${formatPrice(variant.priceVnd * quantity)}</strong>
    </article>`).join("");
  if (footer) footer.hidden = false;
  if (totalElement) totalElement.textContent = formatPrice(total);
}

function bindGlobalControls() {
  let pointerStartX = 0, pointerStartY = 0;
  const quickBundleCache = new Map();
  let quickPublicSettingsPromise = null;

  const qcSafeImg = (value) => {
    if (typeof safeProductImage === "function") return safeProductImage(value);
    const img = String(value || "").trim().replace(/^https?:\/\/(?:www\.)?gaeru\.com(?=\/)/i, "").replace(/^assets\//, "/assets/");
    return /^\/(?:assets\/products\/|api\/catalog-images\/|media\/products\/)[a-zA-Z0-9/_.?=&%+-]+$/.test(img)
      ? img
      : "/assets/products/k9.webp";
  };

  const qcResolveVariantImage = (product, variant) => {
    const art = typeof window !== "undefined" && window.GAERUProductArtwork?.variantImage?.(product, variant);
    return qcSafeImg(art?.url || variant?.imageUrl || product?.imageUrl);
  };

  const qcBuildGroups = (variants, preferred = []) => {
    if (typeof window !== "undefined" && window.GAERUVariantChoices?.groups) {
      return window.GAERUVariantChoices.groups(variants, preferred);
    }
    const map = new Map();
    for (const g of preferred || []) {
      const vals = (g.values || []).filter((val) => variants.some((v) => v.options?.[g.name] === val));
      if (vals.length) map.set(g.name, vals);
    }
    for (const v of variants) {
      for (const [k, val] of Object.entries(v.options || {})) {
        if (!map.has(k)) map.set(k, []);
        if (!map.get(k).includes(val)) map.get(k).push(val);
      }
    }
    return [...map].filter(([, vals]) => vals.length).map(([name, values]) => ({ name, values }));
  };

  const qcChooseOption = (variants, current, group, value) => {
    if (typeof window !== "undefined" && window.GAERUVariantChoices?.choose) {
      return window.GAERUVariantChoices.choose(variants, current, group, value);
    }
    const candidates = variants.filter((v) => v.options?.[group] === value);
    return candidates.find((v) => Object.entries(current?.options || {}).every(([k, sel]) => k === group || v.options?.[k] === sel))
      || candidates.find((v) => Number(v.stockQuantity) > 0)
      || candidates[0]
      || null;
  };

  const qcFormatEndDate = (iso) => {
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return "";
      return d.toLocaleString("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit", year: "numeric" });
    } catch (_) {
      return "";
    }
  };

  const qcFetchPublicSettings = () => {
    if (typeof fetch !== "function") return Promise.resolve(null);
    if (!quickPublicSettingsPromise) {
      quickPublicSettingsPromise = fetch("/api/settings/public", { credentials: "same-origin" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    }
    return quickPublicSettingsPromise;
  };

  const qcFetchBundles = (slug) => {
    if (typeof fetch !== "function" || !slug) return Promise.resolve([]);
    if (!quickBundleCache.has(slug)) {
      quickBundleCache.set(
        slug,
        fetch(`/api/products/${encodeURIComponent(slug)}/bundles`, { credentials: "same-origin" })
          .then((r) => (r.ok ? r.json() : { bundles: [] }))
          .then((d) => (Array.isArray(d?.bundles) ? d.bundles : []))
          .catch(() => [])
      );
    }
    return quickBundleCache.get(slug);
  };

  function openQuickCartDialog(product) {
    const activeVariants = (product.variants || []).filter((v) => v.active);
    if (!activeVariants.length) return;
    const inStockVariants = activeVariants.filter((v) => Number(v.stockQuantity) > 0);
    const mainCoverImg = qcSafeImg((typeof window !== "undefined" && window.GAERUProductArtwork?.image?.(product)) || product.imageUrl);
    let selectedVariant = activeVariants.length === 1 ? activeVariants[0] : null;
    const selectedOptions = Object.create(null);
    if (selectedVariant && selectedVariant.options) {
      for (const [k, val] of Object.entries(selectedVariant.options)) selectedOptions[k] = val;
    }
    let selectedQty = 1;

    let dialog = document.querySelector("#quick-cart-dialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "quick-cart-dialog";
      dialog.className = "quick-cart-dialog quick-cart-premium";
      dialog.addEventListener("click", (e) => {
        if (e.target === dialog) dialog.close();
      });
      document.body.append(dialog);
    } else {
      dialog.className = "quick-cart-dialog quick-cart-premium";
    }
    dialog.setAttribute("aria-labelledby", "qc-dialog-title");

    const pUrl = `/san-pham/${encodeURIComponent(product.slug)}`;
    const optionGroups = qcBuildGroups(activeVariants, product.optionGroups || []);
    const useMultiGroupPills = optionGroups.length >= 2 && canUseVariantGroups(activeVariants, optionGroups);
    const distinctVariantImgs = new Set(activeVariants.map((v) => String(v.imageUrl || "").trim()).filter(Boolean));
    const showVariantCardThumbs = distinctVariantImgs.size >= 2;

    const galleryThumbs = [];
    const seenImgs = new Set();
    const pushThumb = (rawUrl, label) => {
      const safe = qcSafeImg(rawUrl);
      if (!safe || seenImgs.has(safe)) return;
      seenImgs.add(safe);
      galleryThumbs.push({ url: safe, label: label || product.name });
    };
    // Always place the main product cover image first
    pushThumb(mainCoverImg, product.name);
    for (const v of activeVariants) {
      if (v.imageUrl) pushThumb(v.imageUrl, v.name);
    }
    for (const gUrl of product.gallery || []) {
      if (galleryThumbs.length >= 5) break;
      pushThumb(gUrl, product.name);
    }

    const qcDisplayLabel = (s) => String(s ?? "").replace(/\bmicro\s*usb\b/gi, "Micro USB");
    let optionsMarkup = "";
    if (useMultiGroupPills) {
      optionsMarkup = optionGroups.map((g) => `
        <div class="qc-option-group" data-qc-group="${escapeHtml(g.name)}">
          <div class="qc-option-label">
            <span>${escapeHtml(g.name)}</span>
            <strong class="is-unselected" data-qc-group-selected="${escapeHtml(g.name)}">Chưa chọn</strong>
          </div>
          <div class="qc-pill-list" role="group" aria-label="${escapeHtml(g.name)}">
            ${g.values.map((val) => {
              const anyInStock = activeVariants.some((v) => v.options?.[g.name] === val && Number(v.stockQuantity) > 0);
              return `<button type="button" class="qc-pill-btn${anyInStock ? "" : " is-oos"}" data-qc-opt-group="${escapeHtml(g.name)}" data-qc-opt-value="${escapeHtml(val)}" aria-pressed="false">${optionChoiceImageMarkup(product,g.name,val)}${escapeHtml(qcDisplayLabel(val))}</button>`;
            }).join("")}
          </div>
        </div>
      `).join("");
    } else if (activeVariants.length > 1) {
      const singleGroupTitle = optionGroups[0]?.name || "Phiên bản";
      optionsMarkup = `
        <div class="qc-option-group">
          <div class="qc-option-label">
            <span>${escapeHtml(singleGroupTitle)}</span>
            <strong class="is-unselected" data-qc-single-selected>Chưa chọn</strong>
          </div>
          <div class="qc-variant-grid${showVariantCardThumbs ? " has-thumbs" : ""}" role="group" aria-label="${escapeHtml(singleGroupTitle)}">
            ${activeVariants.map((v) => {
              const oos = Number(v.stockQuantity) <= 0;
              const vOrig = Number(v.originalPriceVnd || v.priceVnd);
              const hasDisc = vOrig > v.priceVnd;
              const vThumb = showVariantCardThumbs ? qcResolveVariantImage(product, v) : "";
              return `
                <button type="button" class="qc-variant-card${oos ? " is-oos" : ""}" data-qc-variant-id="${escapeHtml(v.id)}" aria-pressed="false" ${oos ? "disabled" : ""}>
                  ${vThumb ? `<span class="qc-variant-thumb"><img src="${escapeHtml(vThumb)}" alt="" width="36" height="36" loading="lazy" decoding="async"></span>` : ""}
                  <span class="qc-variant-meta">
                    <span class="qc-variant-name">${escapeHtml(qcDisplayLabel(v.name))}</span>
                    <span class="qc-variant-price-row">
                      <strong class="qc-variant-price">${oos ? "Hết hàng" : escapeHtml(formatPrice(v.priceVnd))}</strong>
                      ${!oos && hasDisc ? `<del class="qc-variant-orig">${escapeHtml(formatPrice(vOrig))}</del>` : ""}
                    </span>
                  </span>
                  <span class="qc-variant-check" aria-hidden="true">✓</span>
                </button>`;
            }).join("")}
          </div>
        </div>
      `;
    } else {
      const only = activeVariants[0];
      optionsMarkup = `
        <div class="qc-single-edition">
          <span class="qc-single-edition-label">Phiên bản tiêu chuẩn</span>
          <strong>${escapeHtml(qcDisplayLabel(only.name))}</strong>
        </div>
      `;
    }

    const summaryText = String(product.cardSummary || "").replace(/\*\*|__/g, "").trim();

    dialog.innerHTML = `
      <div class="qc-shell">
        <header class="qc-header">
          <div class="qc-header-copy">
            ${product.descriptor ? `<p class="qc-eyebrow">${escapeHtml(product.descriptor)}</p>` : ""}
            <h2 id="qc-dialog-title">${escapeHtml(product.cardTitle || product.name)}</h2>
          </div>
          <div class="qc-header-actions">
            <a class="qc-detail-link" href="${pUrl}">Chi tiết ↗</a>
            <button type="button" class="qc-close-btn" data-close-quick-cart aria-label="Đóng">×</button>
          </div>
        </header>

        <div class="qc-body">
          <div class="qc-media-col">
            <div class="qc-stage">
              <img class="qc-stage-img" data-qc-image src="${escapeHtml(mainCoverImg)}" alt="${escapeHtml(product.name)}" width="320" height="320" decoding="async">
              <div class="qc-stage-bar">
                <span class="qc-stock-pill" data-qc-stock-pill></span>
                <span class="qc-stage-badge" data-qc-stage-badge hidden></span>
              </div>
            </div>
            <div class="qc-mobile-hero-meta">
              <div class="qc-mobile-price-row">
                <strong class="qc-mobile-price" data-qc-mobile-price></strong>
                <del class="qc-mobile-orig" data-qc-mobile-orig hidden></del>
                <span class="qc-discount-tag" data-qc-mobile-discount hidden></span>
              </div>
              <p class="qc-mobile-variant-name" data-qc-mobile-variant></p>
              <span class="qc-mobile-stock" data-qc-mobile-stock></span>
            </div>
            ${galleryThumbs.length > 1 ? `
              <div class="qc-thumbs" role="group" aria-label="Xem nhanh hình ảnh sản phẩm">
                ${galleryThumbs.slice(0, 5).map((t, idx) => `
                  <button type="button" class="qc-thumb-btn" data-qc-thumb="${escapeHtml(t.url)}" aria-label="Xem ảnh ${idx + 1}" aria-pressed="${idx === 0 ? "true" : "false"}">
                    <img src="${escapeHtml(t.url)}" alt="" width="44" height="44" loading="lazy" decoding="async">
                  </button>
                `).join("")}
              </div>
            ` : ""}
            ${summaryText ? `<p class="qc-media-summary">${escapeHtml(summaryText)}</p>` : ""}
          </div>

          <div class="qc-config-col">
            <section class="qc-price-panel" data-qc-price-panel aria-label="Giá bán và khuyến mại">
              <div class="qc-sale-bar" data-qc-sale-bar hidden>
                <div class="qc-sale-bar-left">
                  <span class="qc-sale-pill" data-qc-sale-pill>⚡ FLASH SALE</span>
                  <span class="qc-sale-title" data-qc-sale-title></span>
                </div>
                <span class="qc-sale-timer" data-qc-countdown></span>
              </div>
              <div class="qc-price-content">
                <div class="qc-price-row">
                  <strong class="qc-price-now" data-qc-price></strong>
                  <del class="qc-price-orig" data-qc-orig hidden></del>
                  <span class="qc-discount-tag" data-qc-discount hidden></span>
                </div>
                <div class="qc-price-meta">
                  <span class="qc-savings-tag" data-qc-savings hidden></span>
                  <span class="qc-sku-tag" data-qc-sku hidden></span>
                </div>
              </div>
            </section>

            <section class="qc-promo-card qc-promo-strip" data-qc-promo-card aria-label="Chương trình khuyến mại và ưu đãi">
              <a class="qc-perk-chip is-combo" data-qc-bundle-row href="${pUrl}" hidden>
                <span class="qc-perk-ico" aria-hidden="true">🎁</span>
                <span data-qc-bundle-text>Combo</span>
              </a>
              <span class="qc-perk-chip is-ship" data-qc-shipping-row title="Giao hàng nhanh toàn quốc">
                <span class="qc-perk-ico" aria-hidden="true">🚚</span>
                <span data-qc-ship-text>Giao toàn quốc</span>
              </span>
              <span class="qc-perk-chip is-perk" title="Hỗ trợ mã giảm giá &amp; đổi điểm GAERU XU tại thanh toán">
                <span class="qc-perk-ico" aria-hidden="true">🎟️</span>
                <span>Voucher &amp; Xu</span>
              </span>
              ${(product.category === "accessory" || product.slug === "gaeru-p185" || product.slug === "dau-chuyen-doi-micro-gaeru") ? `<span class="qc-perk-chip is-perk" title="Đổi mới 1:1 trong 7 ngày nếu lỗi nhà sản xuất hoặc giao sai hàng"><span class="qc-perk-ico" aria-hidden="true">🛡️</span><span>Đổi lỗi 7N</span></span>` : `<span class="qc-perk-chip is-perk" title="Bảo hành chính hãng GAERU 12 tháng"><span class="qc-perk-ico" aria-hidden="true">🛡️</span><span>BH 12T</span></span>`}
            </section>

            <div class="qc-options-section">
              ${optionsMarkup}
              <label class="visually-hidden">
                Chọn phiên bản
                <select data-quick-variant>
                  <option value="" ${!selectedVariant ? "selected" : ""}>Chọn phiên bản phù hợp</option>
                  ${activeVariants.map((v) => `<option value="${escapeHtml(v.id)}" ${Number(v.stockQuantity) > 0 ? "" : "disabled"} ${selectedVariant && v.id === selectedVariant.id ? "selected" : ""}>${escapeHtml(v.name)} · ${escapeHtml(formatPrice(v.priceVnd))}${Number(v.stockQuantity) > 0 ? "" : " · Hết hàng"}</option>`).join("")}
                </select>
              </label>
            </div>

            <div class="qc-qty-row">
              <div class="qc-qty-label">
                <span>Số lượng</span>
                <small data-qc-qty-note></small>
              </div>
              <div class="qc-stepper" role="group" aria-label="Chọn số lượng">
                <button type="button" class="qc-step-btn" data-qc-qty-dec aria-label="Giảm số lượng">−</button>
                <span class="qc-step-value" data-qc-qty-value aria-live="polite">1</span>
                <button type="button" class="qc-step-btn" data-qc-qty-inc aria-label="Tăng số lượng">+</button>
              </div>
            </div>
          </div>
        </div>

        <footer class="qc-footer">
          <div class="qc-footer-summary">
            <span class="qc-footer-label" data-qc-footer-label>Chọn phiên bản để đặt mua</span>
            <div class="qc-footer-totals">
              <strong class="qc-footer-subtotal" data-qc-subtotal></strong>
              <span class="qc-footer-saved" data-qc-footer-saved hidden></span>
            </div>
          </div>
          <div class="qc-footer-actions">
            <button type="button" class="qc-btn-buy" data-quick-buy-now="" data-quick-buy-qty="1">Mua ngay</button>
            <button type="button" class="button button-blue qc-btn-add" data-add-to-cart="" data-add-qty="1">
              <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                <path d="M3 4h2l1.6 8.2a1 1 0 0 0 1 .8h7.5a1 1 0 0 0 1-.8L17.5 6.5H5.5"/>
                <circle cx="8" cy="16.5" r="1.2" fill="currentColor" stroke="none"/>
                <circle cx="14.5" cy="16.5" r="1.2" fill="currentColor" stroke="none"/>
              </svg>
              <span data-qc-add-label>Thêm vào giỏ hàng</span>
            </button>
          </div>
          <p class="qc-feedback" data-cart-feedback role="status" aria-live="polite"></p>
        </footer>
      </div>
    `;

    const picker = dialog.querySelector("[data-quick-variant]");
    const addBtn = dialog.querySelector("[data-add-to-cart]");
    const buyBtn = dialog.querySelector("[data-quick-buy-now]");
    const addLabel = dialog.querySelector("[data-qc-add-label]");
    const stageImg = dialog.querySelector("[data-qc-image]");
    const stageBadge = dialog.querySelector("[data-qc-stage-badge]");
    const stockPill = dialog.querySelector("[data-qc-stock-pill]");
    const mobilePrice = dialog.querySelector("[data-qc-mobile-price]");
    const mobileOrig = dialog.querySelector("[data-qc-mobile-orig]");
    const mobileDisc = dialog.querySelector("[data-qc-mobile-discount]");
    const mobileVar = dialog.querySelector("[data-qc-mobile-variant]");
    const mobileStock = dialog.querySelector("[data-qc-mobile-stock]");
    const pricePanel = dialog.querySelector("[data-qc-price-panel]");
    const saleBar = dialog.querySelector("[data-qc-sale-bar]");
    const salePill = dialog.querySelector("[data-qc-sale-pill]");
    const saleTitle = dialog.querySelector("[data-qc-sale-title]");
    const countdownEl = dialog.querySelector("[data-qc-countdown]");
    const priceNowEl = dialog.querySelector("[data-qc-price]");
    const priceOrigEl = dialog.querySelector("[data-qc-orig]");
    const discountEl = dialog.querySelector("[data-qc-discount]");
    const savingsEl = dialog.querySelector("[data-qc-savings]");
    const skuEl = dialog.querySelector("[data-qc-sku]");
    const promoCard = dialog.querySelector("[data-qc-promo-card]");
    const qtyDecBtn = dialog.querySelector("[data-qc-qty-dec]");
    const qtyIncBtn = dialog.querySelector("[data-qc-qty-inc]");
    const qtyValEl = dialog.querySelector("[data-qc-qty-value]");
    const qtyNoteEl = dialog.querySelector("[data-qc-qty-note]");
    const footerLabel = dialog.querySelector("[data-qc-footer-label]");
    const subtotalEl = dialog.querySelector("[data-qc-subtotal]");
    const footerSavedEl = dialog.querySelector("[data-qc-footer-saved]");
    const feedbackEl = dialog.querySelector("[data-cart-feedback]");

    // Aggregate metrics for initial unselected state
    const allPrices = activeVariants.map((item) => Number(item.priceVnd || 0));
    const minPrice = Math.min(...allPrices);
    const maxPrice = Math.max(...allPrices);
    const allOrigPrices = activeVariants.map((item) => Number(item.originalPriceVnd ?? item.priceVnd ?? 0));
    const minOrig = Math.min(...allOrigPrices);
    const maxOrig = Math.max(...allOrigPrices);
    const maxSavedAll = Math.max(0, ...activeVariants.map((item) => Math.max(0, Number(item.originalPriceVnd ?? item.priceVnd ?? 0) - Number(item.priceVnd || 0))));
    const maxPctAll = Math.max(0, ...activeVariants.map((item) => {
      const o = Number(item.originalPriceVnd ?? item.priceVnd ?? 0);
      return o > item.priceVnd && o > 0 ? Math.round(((o - item.priceVnd) / o) * 100) : 0;
    }));
    const salePool = activeVariants.filter((item) => item.promotion);
    const flashPool = salePool.filter((item) => item.promotion?.type === "flash");
    const defaultPromo = flashPool[0]?.promotion || salePool[0]?.promotion || null;

    let qcPreferredOpt = null;
    let qcStageToken = 0;
    const setStageMicCount = (img, micCount) => {
      if (!img?.dataset) return;
      if (micCount === 1 || micCount === 2) img.dataset.k9MicCount = String(micCount);
      else delete img.dataset.k9MicCount;
    };
    const syncQcThumbAria = (activeUrl, activeMicCount) => {
      dialog.querySelectorAll("[data-qc-thumb]").forEach((btn) => {
        btn.setAttribute("aria-pressed", String(activeMicCount !== 1 && btn.dataset.qcThumb === activeUrl));
      });
    };
    const applyQcStage = (url, altText, micCount = null, fallbackUrl = "", fallbackMicCount = null) => {
      if (!stageImg || !url) return;
      const token = String(++qcStageToken);
      if (stageImg.dataset) {
        stageImg.dataset.stageToken = token;
        delete stageImg.dataset.fallbackTried;
      }
      setStageMicCount(stageImg, micCount);
      stageImg.onerror = fallbackUrl && fallbackUrl !== url ? () => {
        if (stageImg.dataset?.stageToken !== token || stageImg.dataset?.fallbackTried === "1") return;
        if (stageImg.dataset) stageImg.dataset.fallbackTried = "1";
        stageImg.onerror = null;
        setStageMicCount(stageImg, fallbackMicCount);
        stageImg.src = fallbackUrl;
        syncQcThumbAria(fallbackUrl, fallbackMicCount);
      } : null;
      if (stageImg.getAttribute("src") !== url) {
        stageImg.classList.add("is-swapping");
        stageImg.src = url;
        stageImg.alt = altText;
        setTimeout(() => stageImg.classList.remove("is-swapping"), 180);
      } else {
        stageImg.alt = altText;
      }
      syncQcThumbAria(url, micCount);
    };
    const syncUi = (updateImage = true, forceCover = false) => {
      const v = selectedVariant;
      const isSelected = Boolean(v);
      const stock = isSelected ? Math.max(0, Number(v.stockQuantity) || 0) : (inStockVariants.length > 0 ? Math.max(...inStockVariants.map((x) => Number(x.stockQuantity) || 0)) : 0);
      const maxQty = Math.max(1, Math.min(99, stock || 1));
      selectedQty = isSelected ? Math.max(1, Math.min(maxQty, selectedQty)) : 1;

      const price = isSelected ? Number(v.priceVnd || 0) : minPrice;
      const orig = isSelected ? Number(v.originalPriceVnd ?? price) : minOrig;
      const savedUnit = isSelected ? Math.max(0, orig - price) : maxSavedAll;
      const pct = isSelected ? (orig > price && orig > 0 ? Math.round((savedUnit / orig) * 100) : 0) : maxPctAll;
      const promo = isSelected ? (v.promotion || null) : defaultPromo;
      const isFlash = promo?.type === "flash";
      const hasDiscount = savedUnit > 0;

      const priceDisplay = isSelected
        ? formatPrice(price)
        : (minPrice === maxPrice ? formatPrice(minPrice) : `${formatPrice(minPrice)} – ${formatPrice(maxPrice)}`);
      const origDisplay = isSelected
        ? formatPrice(orig)
        : (minOrig === maxOrig ? formatPrice(minOrig) : `${formatPrice(minOrig)} – ${formatPrice(maxOrig)}`);

      if (picker) picker.value = isSelected ? v.id : "";

      // Update main stage image & thumbnail highlight
      if (updateImage && stageImg) {
        if (forceCover) {
          applyQcStage(mainCoverImg, product.name, null, "/assets/brand/gaeru-logo.webp");
        } else {
          const art = resolveSafeStageArtwork(product, isSelected ? v : null, qcPreferredOpt || {});
          applyQcStage(
            art.url,
            isSelected ? `${product.name} · ${v.name}` : product.name,
            art.micCount,
            art.fallbackUrl || mainCoverImg,
            art.fallbackUrl ? art.fallbackMicCount : null
          );
        }
      }

      // Discount badge in stage bar
      if (stageBadge) {
        if (pct > 0) {
          stageBadge.textContent = isFlash ? `⚡ -${pct}%` : `-${pct}%`;
          stageBadge.className = `qc-stage-badge${isFlash ? " is-flash" : ""}`;
          stageBadge.hidden = false;
        } else {
          stageBadge.hidden = true;
        }
      }

      // Stock pills (desktop stage + mobile hero)
      const stockText = stock <= 0 ? "Tạm hết hàng" : (isSelected && stock <= 10 ? `Chỉ còn ${stock} sp` : "Còn hàng");
      const stockClass = stock <= 0 ? "is-oos" : (isSelected && stock <= 10 ? "is-low" : "is-ok");
      if (stockPill) {
        stockPill.className = `qc-stock-pill ${stockClass}`;
        stockPill.innerHTML = `<span class="qc-stock-dot" aria-hidden="true"></span>${escapeHtml(stockText)}`;
      }
      if (mobileStock) {
        mobileStock.className = `qc-mobile-stock ${stockClass}`;
        mobileStock.textContent = stockText + (isSelected && v.sku ? ` · SKU ${v.sku}` : "");
      }

      // Mobile compact hero summary
      if (mobilePrice) {
        mobilePrice.textContent = priceDisplay;
        mobilePrice.classList.toggle("is-sale", hasDiscount || Boolean(promo));
      }
      if (mobileOrig) {
        mobileOrig.textContent = origDisplay;
        mobileOrig.hidden = !hasDiscount;
      }
      if (mobileDisc) {
        mobileDisc.textContent = `-${pct}%`;
        mobileDisc.hidden = pct <= 0;
      }
      if (mobileVar) {
        mobileVar.textContent = isSelected ? (v.name || "") : "Vui lòng chọn phiên bản";
        mobileVar.classList.toggle("is-prompt", !isSelected);
      }

      // Main price panel & Flash Sale countdown
      if (pricePanel) {
        pricePanel.classList.toggle("is-flash", isFlash);
        pricePanel.classList.toggle("is-promo", Boolean(promo) && !isFlash);
      }
      if (saleBar) {
        if (promo) {
          saleBar.hidden = false;
          if (salePill) salePill.textContent = isFlash ? "⚡ FLASH SALE" : "🏷️ ƯU ĐÃI";
          if (saleTitle) saleTitle.textContent = promo.title || (isFlash ? "Giá sốc có hạn" : "Khuyến mại");
          if (countdownEl) {
            if (promo.endsAt) {
              countdownEl.dataset.saleEnd = new Date(promo.endsAt).toISOString();
              countdownEl.hidden = false;
            } else {
              delete countdownEl.dataset.saleEnd;
              countdownEl.textContent = "";
              countdownEl.hidden = true;
            }
          }
        } else {
          saleBar.hidden = true;
          if (countdownEl) {
            delete countdownEl.dataset.saleEnd;
            countdownEl.textContent = "";
          }
        }
      }
      if (priceNowEl) {
        priceNowEl.textContent = priceDisplay;
        priceNowEl.classList.toggle("is-sale", hasDiscount || Boolean(promo));
      }
      if (priceOrigEl) {
        priceOrigEl.textContent = origDisplay;
        priceOrigEl.hidden = !hasDiscount;
      }
      if (discountEl) {
        discountEl.textContent = `-${pct}%`;
        discountEl.hidden = pct <= 0;
      }
      if (savingsEl) {
        const isRangeSavings = !isSelected && minPrice !== maxPrice;
        savingsEl.textContent = `${isRangeSavings ? "Tiết kiệm tới" : "Tiết kiệm"} ${formatPrice(savedUnit)}`;
        savingsEl.hidden = !hasDiscount;
      }
      if (skuEl) {
        skuEl.textContent = isSelected && v.sku ? `SKU: ${v.sku}` : "";
        skuEl.hidden = !(isSelected && v.sku);
      }

      if (promoCard) promoCard.classList.toggle("has-active-promo", Boolean(promo) || hasDiscount);

      // Option buttons / variant cards visual state
      if (useMultiGroupPills) {
        dialog.querySelectorAll("[data-qc-opt-group]").forEach((btn) => {
          const gName = btn.dataset.qcOptGroup;
          const gVal = btn.dataset.qcOptValue;
          const activeVal = isSelected ? v.options?.[gName] : selectedOptions[gName];
          btn.setAttribute("aria-pressed", String(activeVal === gVal));
        });
        for (const g of optionGroups) {
          const selEl = [...dialog.querySelectorAll("[data-qc-group-selected]")]
            .find((element) => element.dataset.qcGroupSelected === g.name);
          const activeVal = isSelected ? v.options?.[g.name] : selectedOptions[g.name];
          if (selEl) {
            selEl.textContent = activeVal || "Chưa chọn";
            selEl.classList.toggle("is-unselected", !activeVal);
          }
        }
      } else {
        dialog.querySelectorAll("[data-qc-variant-id]").forEach((btn) => {
          btn.setAttribute("aria-pressed", String(isSelected && btn.dataset.qcVariantId === v.id));
        });
        const singleSelEl = dialog.querySelector("[data-qc-single-selected]");
        if (singleSelEl) {
          singleSelEl.textContent = isSelected ? (v.name || "") : "Chưa chọn";
          singleSelEl.classList.toggle("is-unselected", !isSelected);
        }
      }

      // Stepper & footer totals
      if (qtyValEl) qtyValEl.textContent = String(selectedQty);
      if (qtyDecBtn) qtyDecBtn.disabled = !isSelected || stock <= 0 || selectedQty <= 1;
      if (qtyIncBtn) qtyIncBtn.disabled = !isSelected || stock <= 0 || selectedQty >= maxQty;
      if (qtyNoteEl) {
        qtyNoteEl.textContent = !isSelected
          ? "Chọn phiên bản trước"
          : (stock <= 0 ? "Tạm hết hàng" : (stock <= 10 ? `Còn ${stock} sản phẩm` : "Sẵn hàng giao ngay"));
      }

      const canPurchase = isSelected && stock > 0;
      const subtotal = price * selectedQty;
      const totalSaved = savedUnit * selectedQty;
      if (footerLabel) {
        footerLabel.textContent = isSelected ? `Tạm tính (${selectedQty} sản phẩm)` : "Chọn phiên bản để đặt mua";
      }
      if (subtotalEl) {
        subtotalEl.textContent = isSelected
          ? formatPrice(subtotal)
          : (minPrice === maxPrice ? formatPrice(minPrice) : `Từ ${formatPrice(minPrice)}`);
      }
      if (footerSavedEl) {
        footerSavedEl.textContent = isSelected ? `Tiết kiệm ${formatPrice(totalSaved)}` : "";
        footerSavedEl.hidden = !(isSelected && totalSaved > 0);
      }

      if (addBtn) {
        addBtn.dataset.addToCart = canPurchase ? v.id : "";
        addBtn.dataset.addQty = String(selectedQty);
        addBtn.disabled = !canPurchase;
      }
      if (addLabel) addLabel.textContent = (isSelected && stock <= 0) ? "Tạm hết hàng" : "Thêm vào giỏ hàng";
      if (buyBtn) {
        buyBtn.dataset.quickBuyNow = canPurchase ? v.id : "";
        buyBtn.dataset.quickBuyQty = String(selectedQty);
        buyBtn.disabled = !canPurchase;
      }
      if (feedbackEl) feedbackEl.textContent = "";

      if (typeof updateSaleCountdowns === "function") updateSaleCountdowns();
    };

    dialog.querySelector("[data-close-quick-cart]").onclick = () => dialog.close();

    dialog.querySelectorAll("[data-qc-thumb]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!stageImg) return;
        const url = btn.dataset.qcThumb;
        if (!url) return;
        qcPreferredOpt = null;
        ++qcStageToken;
        if (stageImg.dataset) {
          delete stageImg.dataset.k9MicCount;
          delete stageImg.dataset.fallbackTried;
        }
        stageImg.onerror = null;
        stageImg.src = qcSafeImg(url);
        dialog.querySelectorAll("[data-qc-thumb]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
      });
    });

    dialog.querySelectorAll("[data-qc-variant-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = activeVariants.find((item) => item.id === btn.dataset.qcVariantId);
        if (next) {
          qcPreferredOpt = null;
          selectedVariant = next;
          syncUi(true, false);
        }
      });
    });

    dialog.querySelectorAll("[data-qc-opt-group]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gName = btn.dataset.qcOptGroup;
        const gVal = btn.dataset.qcOptValue;
        selectedOptions[gName] = gVal;
        qcPreferredOpt = { preferredGroup: gName, preferredValue: gVal };
        const allChosen = optionGroups.every((g) => Boolean(selectedOptions[g.name]));
        if (allChosen) {
          const exact = activeVariants.find((item) => optionGroups.every((g) => item.options?.[g.name] === selectedOptions[g.name]))
            || qcChooseOption(activeVariants, selectedVariant, gName, gVal);
          if (exact) {
            selectedVariant = exact;
            for (const [k, val] of Object.entries(exact.options || {})) selectedOptions[k] = val;
          }
          syncUi(true, false);
        } else {
          selectedVariant = null;
          const previewArt = resolveSafeStageArtwork(product, null, qcPreferredOpt);
          syncUi(previewArt.source === "option", false);
        }
      });
    });

    if (picker) {
      picker.onchange = () => {
        qcPreferredOpt = null;
        const next = activeVariants.find((item) => item.id === picker.value);
        selectedVariant = next || null;
        if (next && next.options) {
          for (const [k, val] of Object.entries(next.options)) selectedOptions[k] = val;
        }
        syncUi(true, !next);
      };
    }

    if (qtyDecBtn) {
      qtyDecBtn.addEventListener("click", () => {
        if (selectedVariant && selectedQty > 1) {
          selectedQty -= 1;
          syncUi(false, false);
        }
      });
    }
    if (qtyIncBtn) {
      qtyIncBtn.addEventListener("click", () => {
        if (!selectedVariant) return;
        const maxQty = Math.max(1, Math.min(99, Number(selectedVariant.stockQuantity) || 1));
        if (selectedQty < maxQty) {
          selectedQty += 1;
          syncUi(false, false);
        }
      });
    }

    // Initial render always keeps main product cover image first
    syncUi(true, true);
    dialog.showModal();

    // Hydrate live shipping policy & active combo bundles asynchronously as compact icon chips
    qcFetchPublicSettings().then((settings) => {
      if (!settings || !dialog.isConnected) return;
      const shipRow = dialog.querySelector("[data-qc-shipping-row]");
      const shipText = dialog.querySelector("[data-qc-ship-text]");
      if (!shipRow || !shipText) return;
      const rates = settings.shippingRates || {};
      const keys = Object.keys(rates);
      const hasNationwide = keys.some((k) => /^toàn\s+quốc$/i.test(String(k).trim()));
      const freeNationwide = hasNationwide && Object.values(rates).every((fee) => Number(fee) === 0);
      if (freeNationwide) {
        shipRow.className = "qc-perk-chip is-free";
        shipText.textContent = "Freeship 0 ₫";
        shipRow.title = "Miễn phí giao hàng toàn quốc · 0 ₫" + (settings.shippingCarriers?.[0]?.name ? ` (${settings.shippingCarriers[0].name})` : "");
      } else if (settings.shippingNote) {
        shipText.textContent = "Giao toàn quốc";
        shipRow.title = String(settings.shippingNote);
      }
    }).catch(() => {});

    qcFetchBundles(product.slug).then((bundles) => {
      if (!Array.isArray(bundles) || !bundles.length || !dialog.isConnected) return;
      const b = bundles[0];
      const row = dialog.querySelector("[data-qc-bundle-row]");
      const txt = dialog.querySelector("[data-qc-bundle-text]");
      if (!row || !txt || !b) return;
      const discLabel = b.discountType === "percent" ? `-${b.discountValue}%` : `-${formatPrice(b.discountValue)}`;
      txt.textContent = `Combo ${discLabel}`;
      row.title = `Mua kèm ${b.title} giảm thêm ${discLabel}`;
      row.hidden = false;
    }).catch(() => {});
  }

  document.addEventListener("pointerdown", (e) => {
    pointerStartX = e.clientX;
    pointerStartY = e.clientY;
  }, { passive: true });

  document.addEventListener("click", (event) => {
    const buyNow=event.target.closest('[data-buy-now]');
    if(buyNow){if(buyNow.disabled)return;const row=cartRows([{variantId:buyNow.dataset.buyNow,quantity:1}])[0];if(row?.variant.active&&row.variant.stockQuantity>0){location.assign('/thanh-toan?variant='+encodeURIComponent(row.variant.id));}return;}
    const quickBuy=event.target.closest('[data-quick-buy-now]');
    if(quickBuy){if(quickBuy.disabled)return;const vId=quickBuy.dataset.quickBuyNow;const qty=Math.max(1,Math.min(99,Number.parseInt(quickBuy.dataset.quickBuyQty||'1',10)||1));const row=cartRows([{variantId:vId,quantity:1}])[0];if(row?.variant.active&&row.variant.stockQuantity>0){const clampedQty=Math.min(qty,Math.min(99,row.variant.stockQuantity));quickBuy.closest('#quick-cart-dialog')?.close();location.assign('/thanh-toan?variant='+encodeURIComponent(row.variant.id)+(clampedQty>1?'&qty='+clampedQty:''));}return;}
    const choose=event.target.closest('[data-choose-cart]');
    if(choose){if(choose.disabled)return;const product=products.find(p=>p.slug===choose.dataset.chooseCart);if(!product)return;openQuickCartDialog(product);return;}
    const bundleBtn = event.target.closest("[data-add-bundle]");
    if (bundleBtn) {
      void addBundleToCart(bundleBtn);
      return;
    }
    const addButton = event.target.closest("[data-add-to-cart]");
    if (addButton) {
      if (addButton.disabled || addButton.dataset.addingLock === "1") return;
      addButton.dataset.addingLock = "1";
      setTimeout(() => { delete addButton.dataset.addingLock; }, 350);
      const variantId = addButton.dataset.addToCart;
      const requestedQty = Math.max(1, Math.min(99, Number.parseInt(addButton.dataset.addQty || "1", 10) || 1));
      const selected = cartRows([{ variantId, quantity: 1 }])[0];
      if (!selected || selected.variant.stockQuantity < 1) return;
      const cart = readCart();
      const existing = cart.find((item) => item.variantId === variantId);
      const cartMaximum = Math.min(99, selected.variant.stockQuantity);
      const feedback = addButton.closest("#quick-cart-dialog")?.querySelector("[data-cart-feedback]") || document.querySelector("[data-cart-feedback]");
      const currentQty = existing ? existing.quantity : 0;
      const remainingAllowance = Math.max(0, cartMaximum - currentQty);
      if (remainingAllowance <= 0) {
        if (feedback) feedback.textContent = `Bạn đã đạt giới hạn ${cartMaximum} sản phẩm có thể đặt cho phiên bản này.`;
        return;
      }
      const addedQty = Math.min(requestedQty, remainingAllowance);
      if (existing) existing.quantity += addedQty;
      else cart.push({ variantId, quantity: addedQty });
      if (!writeCart(cart)) return;
      try {
        window.GAERUAnalytics?.trackAddToCart?.({
          variantId: selected.variant.id,
          sku: selected.variant.sku,
          name: `${selected.product.name} - ${selected.variant.name}`,
          category: selected.product.category,
          priceVnd: selected.variant.priceVnd,
          quantity: addedQty
        });
      } catch (_) {}
      addButton.closest("#quick-cart-dialog")?.close();
      const pageFeedback = document.querySelector("[data-cart-feedback]");
      if (pageFeedback) pageFeedback.textContent = `${selected.product.name}${addedQty > 1 ? ` (×${addedQty})` : ""} đã được thêm vào giỏ.`;
      addButton.setAttribute("aria-label", `${selected.product.name} đã được thêm vào giỏ hàng`);
      document.dispatchEvent(new CustomEvent("gaeru:open-cart"));
      return;
    }

    const removeButton = event.target.closest("[data-remove], [data-mini-remove]");
    if (removeButton) {
      const variantId = removeButton.dataset.remove || removeButton.dataset.miniRemove;
      const currentCart = readCart();
      const removedItem = currentCart.find((item) => item.variantId === variantId);
      if (removedItem) {
        const row = cartRows([removedItem])[0];
        if (row) {
          try {
            window.GAERUAnalytics?.trackRemoveFromCart?.({
              variantId: row.variant.id,
              sku: row.variant.sku,
              name: `${row.product.name} - ${row.variant.name}`,
              category: row.product.category,
              priceVnd: row.variant.priceVnd,
              quantity: removedItem.quantity
            });
          } catch (_) {}
        }
      }
      const cart = currentCart.filter((item) => item.variantId !== variantId);
      if (writeCart(cart)) renderCart();
      return;
    }

    const quantityButton = event.target.closest("[data-mini-quantity]");
    if (quantityButton) {
      const variantId = quantityButton.dataset.product;
      const cart = readCart();
      const item = cart.find((entry) => entry.variantId === variantId);
      if (!item) return;
      const variant = cartRows([item])[0]?.variant;
      const maximum = Math.max(1, Math.min(99, variant?.stockQuantity ?? 99));
      item.quantity = Math.max(1, Math.min(maximum, item.quantity + (quantityButton.dataset.miniQuantity === "increase" ? 1 : -1)));
      writeCart(cart);
      document.querySelector(`[data-mini-quantity="increase"][data-product="${CSS.escape(variantId)}"]`)?.focus();
      return;
    }

    const card = event.target.closest(".product-card, .catalog-card");
    if (card) {
      if (event.target.closest(".card-actions, button, a, input, select, textarea, label, dialog")) return;
      if (typeof event.clientX === "number" && typeof event.clientY === "number" && (pointerStartX || pointerStartY)) {
        const dist = Math.hypot(event.clientX - pointerStartX, event.clientY - pointerStartY);
        if (dist > 12) return;
      }
      const isSafeCardUrl = (raw) => {
        const val = String(raw || "").trim();
        if (!val || /[\u0000-\u001f\u007f\\]/.test(val)) return false;
        if (/^\/(?!\/)/.test(val)) return true;
        if (/^[a-z0-9._-]+\.html(?:[?#]|$)/i.test(val)) return true;
        try {
          const baseOrigin = (typeof location !== "undefined" && location.origin && location.origin !== "null") ? location.origin : "https://gaeru.com";
          const u = new URL(val, baseOrigin);
          if (u.protocol !== "http:" && u.protocol !== "https:") return false;
          const host = u.hostname.toLowerCase();
          return u.origin === baseOrigin || host === "gaeru.com" || host.endsWith(".gaeru.com") || host === "gaeru.org" || host.endsWith(".gaeru.org");
        } catch (_) {
          return false;
        }
      };
      const rawTargetUrl = card.dataset.href || card.querySelector('a.button-outline, a.button-blue, a[href*="/san-pham/"], a[href*="product.html?id="]')?.getAttribute("href");
      const targetUrl = isSafeCardUrl(rawTargetUrl) ? String(rawTargetUrl).trim() : null;
      if (targetUrl) {
        if (event.button === 1 || event.ctrlKey || event.metaKey) {
          window.open(targetUrl, "_blank", "noopener,noreferrer");
        } else if (event.button === 0 || event.button === undefined) {
          location.assign(targetUrl);
        }
      }
      return;
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target.closest(".product-card[data-href], .catalog-card[data-href]");
    if (!card || event.target.closest("button, a, input, select, textarea")) return;
    if (event.target === card) {
      if (event.key === " ") event.preventDefault();
      const rawKeyUrl = String(card.dataset.href || "").trim();
      const targetUrl = rawKeyUrl && (/^\/(?!\/)/.test(rawKeyUrl) || /^[a-z0-9._-]+\.html(?:[?#]|$)/i.test(rawKeyUrl)) ? rawKeyUrl : null;
      if (targetUrl) {
        if (event.ctrlKey || event.metaKey) {
          window.open(targetUrl, "_blank", "noopener,noreferrer");
        } else {
          location.assign(targetUrl);
        }
      }
    }
  });

  document.addEventListener("change", (event) => {
    const input = event.target.closest("[data-quantity]");
    if (!input) return;
    const cartItem = readCart().find((entry) => entry.variantId === input.dataset.quantity);
    const variant = cartItem ? cartRows([cartItem])[0]?.variant : null;
    const maximum = Math.max(1, Math.min(99, variant?.stockQuantity ?? 99));
    const quantity = Math.max(1, Math.min(maximum, Number.parseInt(input.value, 10) || 1));
    const cart = readCart();
    const item = cart.find((entry) => entry.variantId === input.dataset.quantity);
    if (!item) return;
    item.quantity = quantity;
    if (writeCart(cart)) {
      renderCart();
      document.querySelector(`[data-quantity="${CSS.escape(input.dataset.quantity)}"]`)?.focus();
    }
  });
}

function updateSaleCountdowns(){if(typeof document==='undefined'||document.hidden)return;const nodes=document.querySelectorAll('[data-sale-end]');if(!nodes.length)return;nodes.forEach(node=>{const seconds=Math.max(0,Math.floor((new Date(node.dataset.saleEnd)-Date.now())/1000));if(!seconds){node.textContent='Đã kết thúc · tải lại để cập nhật giá';return;}const days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60);node.textContent='Còn '+(days?days+' ngày ':'')+String(hours).padStart(2,'0')+':'+String(minutes).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');});}
if (!document.body?.hasAttribute?.("data-policy-commerce")) setInterval(updateSaleCountdowns,1000);
function showStoreError(error) {
  console.error("Không thể tải dữ liệu cửa hàng GAERU:", error);
  const message = document.createElement("p");
  message.className = "store-error";
  message.setAttribute("role", "alert");
  message.textContent = "Không thể kết nối máy chủ cửa hàng. Hãy thử tải lại trang hoặc gọi 082 919 1080 để được hỗ trợ.";
  const call=document.createElement("a");call.href="tel:0829191080";call.textContent=" Gọi GAERU 082 919 1080";
  const retry=document.createElement("button");retry.type="button";retry.className="secondary-button";retry.style.marginLeft="10px";retry.textContent="Thử lại";
  retry.addEventListener("click",()=>{message.remove();window.__gaeruProductsLoadFailed=false;void initializeStore();});
  message.append(call,retry);
  document.querySelector("main")?.prepend(message);
  const grid = document.querySelector(".product-grid, #catalog-grid");
  if (grid && !grid.hasAttribute("data-ssr")) grid.replaceChildren();
}

async function initializeStore() {
  renderMiniCart();
  try {
    const embedded=document.querySelector('#store-bootstrap');
    const response = embedded ? JSON.parse(embedded.textContent) : await (typeof window === "object" && window ? (window.__gaeruProductsPromise || (window.__gaeruProductsPromise = apiRequest("/api/products").catch((err) => { delete window.__gaeruProductsPromise; throw err; }))) : apiRequest("/api/products"));
    products = response.products;
    document.dispatchEvent(new CustomEvent("gaeru:products-loaded"));
    const validVariantIds = new Set(products.flatMap((product) => product.variants.map((variant) => variant.id)));
    const cart = readCart().filter((item) => validVariantIds.has(item.variantId));
    if (cart.length !== readCart().length) writeCart(cart);
    else updateCartBadge(cart);
    renderHomeProducts();
    renderCatalog();
    renderProduct();
    renderCart();
    await renderCheckout();
    if (typeof window !== "undefined" && window.GAERUCustomerSession?.customer) { void mergeCartWithServer(); }
    renderMiniCart();
  } catch (error) {
    if (typeof window !== "undefined") window.__gaeruProductsLoadFailed = true;
    renderMiniCart();
    showStoreError(error);
    document.dispatchEvent(new CustomEvent("gaeru:products-load-error"));
  }
}

window.GAERUStore = Object.freeze({
  get products() { return products; },
  formatPrice,
  searchProducts,
  readCart,
  writeCart,
  shippingPresentation,
  mergeCartWithServer,
  syncCartToServer
});
window.GAERUBundles = Object.freeze({
  loadAndRenderBundles,
  renderBundlesHtml,
  updateBundleCardPricing,
  updateAllBundleCards
});
document.addEventListener("change", (e) => {
  const cb = e.target.closest("[data-bundle-accessory]");
  if (cb) {
    const card = cb.closest("[data-bundle-id]");
    const bundle = (window.__currentBundles || []).find(b => b.id === card?.dataset.bundleId);
    if (bundle && card) updateBundleCardPricing(card, bundle);
  }
});
document.addEventListener("gaeru:cart-updated", () => { updateCartBadge(); renderMiniCart(); renderCart(); updateAllBundleCards(document.querySelector('#product-variant')?.value); });
document.addEventListener("gaeru:cart-panel-open", renderMiniCart);
document.addEventListener("gaeru:customer-updated", () => {
  resetCheckoutForNewOwner();
  announceCartChange();
  if (typeof window !== "undefined" && window.GAERUCustomerSession?.customer) {
    void mergeCartWithServer();
  }
});
window.addEventListener("storage", (event) => {
  const scope=cartOwner();
  if(event.key!==null && event.key!==cartStorageKey && !event.key.startsWith(cartPrefix+scope+":")) return;
  if(scope!=="guest" && event.newValue && event.key?.startsWith(cartPrefix+scope+":op:")) void mergeCartWithServer();
  updateCartBadge();
  renderMiniCart();
  renderCart();
});
window.addEventListener("online",()=>{if(cartOwner()!=="guest") void mergeCartWithServer();});
bindGlobalControls();
initializeStore();
