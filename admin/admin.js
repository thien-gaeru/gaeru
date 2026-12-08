const reviewReasonLabels = {
  domain_missing: 'Email tên miền không tồn tại · Cần gọi xác nhận',
  recipient_rejected: 'Email người mua bị từ chối · Cần gọi xác nhận',
  delivery_failed: 'Gửi email lỗi · Cần gọi xác nhận',
  delivery_unknown: 'Chưa rõ kết quả email · Cần gọi xác nhận',
  delivery_delayed: 'Email gửi chậm > 15 phút · Cần gọi xác nhận'
};
const state = {
  session: null,
  viewRequest: 0,
  csrfToken: "",
  products: [],
  orders: [],
  customers: [],
  currentProduct: null,
  productRequest: 0,
  productPage: 1,
  productPages: 1,
  productTotal: 0,
  productFilters: "",
  productScope: /(?:[?&])productScope=trash(?:&|$)/.test(location.search||'')?"trash":"catalog",
  productSearchTimer: 0,
  orderSearchTimer: 0,
  orderRequest: 0,
  openOrders: new Set(),
  selectedOrders: new Set(),
  imagePreviewRequest: 0,
  orderPage: 1,
  orderPagination: { page: 1, pageCount: 0, total: 0 },
  customerSearchTimer: 0,
  customerRequest: 0,
  customerDeletePending: false,
  customerPage: 1,
  customerPagination: { page: 1, pageCount: 0, total: 0 }
};
const labels = {
  pending: "Chờ xác nhận",
  confirmed: "Đã xác nhận",
  processing: "Giao hàng",
  shipped: "Đang giao hàng",
  completed: "Hoàn thành",
  cancelled: "Đã hủy",
  cod: "Thanh toán khi nhận hàng",
  bank_transfer: "Chuyển khoản thủ công",
  vnpay: "VNPAY",
  momo: "MoMo",
  zalopay: "ZaloPay"
};
const categoryLabels = { audio: "Thu âm", video: "Ghi hình", accessory: "Phụ kiện" };
const orderTransitions = {
  pending: ["confirmed", "processing", "cancelled"], confirmed: ["processing", "shipped", "cancelled"],
  processing: ["shipped", "cancelled"], shipped: ["completed"], completed: [], cancelled: []
};
const paymentAttemptLabels = {
  pending: "Đang chờ cổng thanh toán xác nhận giao dịch.",
  failed: "Giao dịch trực tuyến chưa thành công; khách có thể cần đặt lại đơn."
};
const formatPrice = (value) => value == null ? "Chưa xác định" : `${new Intl.NumberFormat("vi-VN").format(value)} ₫`;
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));
const can = (permission) => !state.session?.mfaEnrollmentRequired && Boolean(state.session?.permissions?.includes(permission) || state.session?.permissions?.includes("*"));
const HAS_INITIAL_SECURITY_RESET = typeof location !== "undefined" && new URLSearchParams(location.search || "").has("securityReset");

function applyPermissions() {
  document.querySelectorAll("[data-permission], [data-require]").forEach((element) => {
    element.hidden = !can(element.dataset.permission || element.dataset.require);
  });
  document.querySelectorAll('[data-owner-only]').forEach(element=>{element.hidden=state.session?.role!=='owner'||state.session?.source!=='bootstrap';});
  document.querySelectorAll(".nav-group").forEach((group) => { group.hidden = ![...group.querySelectorAll("[data-view]")].some((button) => !button.hidden); });
  document.querySelectorAll("#settings-form input,#settings-form textarea,#settings-form button").forEach((element) => { element.disabled = !can("settings.write"); });
}

const GLOBAL_NOTICE_MS = 3000;
let globalFeedbackTimer = null;

function friendlyHttpStatusMessage(status) {
  if (status === 502 || status === 503 || status === 504) return "Máy chủ tạm thời gián đoạn. Vui lòng thử lại sau giây lát.";
  if (status === 429) return "Bạn thao tác quá nhanh. Vui lòng chờ vài giây rồi thử lại.";
  if (status === 403) return "Bạn không có quyền thực hiện thao tác này.";
  if (status === 404) return "Không tìm thấy dữ liệu yêu cầu hoặc dữ liệu đã thay đổi.";
  if (status === 409) return "Dữ liệu vừa được cập nhật từ nơi khác. Vui lòng tải lại.";
  if (status >= 500) return "Hệ thống gặp sự cố tạm thời. Vui lòng thử lại.";
  return `Không thể hoàn tất yêu cầu (${status}).`;
}

let syncPassiveDispatch = false;
function callPassively(fn) {
  const prev = syncPassiveDispatch;
  syncPassiveDispatch = true;
  try { return fn(); }
  finally { syncPassiveDispatch = prev; }
}

async function request(url, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (method !== "GET") headers.set("X-CSRF-Token", state.csrfToken);
  const isPassiveGet = method === "GET" && Boolean(options.passive || options.gaeruBackground || syncPassiveDispatch);
  if (isPassiveGet) headers.set("X-GAERU-Passive", "1");
  const fetchOpts = isPassiveGet ? { ...options, gaeruBackground: true } : options;
  const signal = options.signal || (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(30000) : undefined);
  let response = await fetch(url, { ...fetchOpts, headers, credentials: "same-origin", ...(signal ? { signal } : {}) });
  // Safe single automatic retry ONLY for idempotent GET on transient upstream 502/503/504
  if (method === "GET" && [502, 503, 504].includes(response.status) && !options._retried) {
    await new Promise((resolve) => setTimeout(resolve, 450));
    const retrySignal = options.signal || (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(30000) : undefined);
    response = await fetch(url, { ...fetchOpts, headers, credentials: "same-origin", ...(retrySignal ? { signal: retrySignal } : {}) });
  }
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && state.session) { state.session = null; location.replace("/gaeru_ceo?expired=1"); }
  if (!response.ok) throw Object.assign(new Error(body.error || friendlyHttpStatusMessage(response.status)), { status: response.status, code: body.code, diagnostic: body.diagnostic, stage: body.stage });
  return body;
}

function clearStaleGlobalError() {
  const feedback = document.querySelector("#global-feedback");
  if (feedback && feedback.classList?.contains("is-error")) {
    if (globalFeedbackTimer) { clearTimeout(globalFeedbackTimer); globalFeedbackTimer = null; }
    feedback.textContent = "";
    feedback.classList.remove("is-error");
  }
  window.GAERUNotify?.clear?.("error");
}

function showGlobal(message, isError = false, options = {}) {
  const text = typeof message === 'string' ? message.trim() : (message?.message || message?.error || (message ? String(message).trim() : ''));
  const duration = Number(options?.duration) > 0 ? Number(options.duration) : GLOBAL_NOTICE_MS;
  const feedback = document.querySelector("#global-feedback");
  if (globalFeedbackTimer) {
    clearTimeout(globalFeedbackTimer);
    globalFeedbackTimer = null;
  }
  const hasFloatingToast = Boolean(window.GAERUNotify?.toast || typeof window.notify === "function");
  if (feedback) {
    feedback.textContent = text;
    feedback.classList.toggle("is-error", Boolean(text && isError));
    feedback.dataset.delegatedToast = hasFloatingToast ? "true" : "false";
    if (text) {
      if (!feedback.dataset.clickDismissBound) {
        feedback.dataset.clickDismissBound = "true";
        feedback.style.cursor = "pointer";
        feedback.title = "Bấm để đóng thông báo";
        feedback.addEventListener("click", () => showGlobal(""));
      }
      globalFeedbackTimer = setTimeout(() => {
        if (feedback.textContent === text) {
          feedback.textContent = "";
          feedback.classList.remove("is-error");
        }
        globalFeedbackTimer = null;
      }, duration);
    }
  }
  if (text) {
    if (window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(text, isError ? "error" : "success", { duration });
    } else if (typeof window.notify === "function") {
      window.notify(text, isError);
    }
  }
}

function showProductAddedPopup(message = "Đã thêm sản phẩm mới thành công") {
  try {
    showGlobal("");
    document.querySelectorAll(".gaeru-action-notice, .gaeru-action-notices").forEach((n) => n.remove());
  } catch (_) {}
  let popup = document.querySelector("#product-added-popup");
  if (!popup) {
    popup = document.createElement("div");
    popup.id = "product-added-popup";
    popup.className = "product-success-popup-backdrop gaeru-center-popup"; popup.setAttribute?.("open", "");
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-modal", "true");
    popup.innerHTML = '<div class="product-success-popup-card"><div class="product-success-icon-wrap"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#16a34a" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg></div><h2>' + escapeHtml(message) + '</h2><p class="product-success-sub">Sản phẩm đã được lưu và cập nhật vào danh sách quản lý sản phẩm.</p><div class="product-success-actions"><button type="button" class="primary-button product-success-btn" data-close-product-popup>Đóng thông báo</button></div></div>';
    popup.addEventListener("click", (e) => {
      if (e.target.closest("[data-close-product-popup]") || e.target === popup) {
        if (popup._autoCloseTimer) clearTimeout(popup._autoCloseTimer);
        popup.remove();
      }
    });
    const container = document.body || document.querySelector("body") || document.documentElement || document;
    if (container && typeof container.appendChild === "function") container.appendChild(popup);
  } else {
    popup.classList.add("gaeru-center-popup"); popup.setAttribute?.("open", "");
    popup.hidden = false;
    const h2 = popup.querySelector("h2");
    if (h2) h2.textContent = message;
  }
  if (popup._autoCloseTimer) clearTimeout(popup._autoCloseTimer);
  popup._autoCloseTimer = setTimeout(() => {
    try { popup?.remove(); } catch (_) {}
  }, GLOBAL_NOTICE_MS);
}

function checkProductAddedNotice() {
  try {
    const notice = sessionStorage.getItem("gaeru:product-added-notice");
    if (notice) {
      sessionStorage.removeItem("gaeru:product-added-notice");
      showProductAddedPopup(notice);
    }
  } catch (_) {}
}

// --- GAERU Admin Realtime & 100% Popup Notification System ---
let adminRealtimeStream = null;
let realtimeReconnectTimer = null;
let realtimeDebounceTimer = null;
let realtimeHadDisconnected = false;
let realtimeReconnectAttempts = 0;
let realtimeConnectedState = false;
const pendingRealtimeEvents = new Set();
const recentRealtimeEvents = new Map();
const recentLocalOrderActions = new Map();

function isRealtimeConnected() {
  return Boolean(
    realtimeConnectedState &&
    adminRealtimeStream &&
    adminRealtimeStream.readyState === 1 &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  );
}

function markLocalOrderAction(orderRef) {
  if (orderRef) recentLocalOrderActions.set(String(orderRef), Date.now());
}

function isRecentLocalOrderAction(orderRef) {
  if (!orderRef) return false;
  const t = recentLocalOrderActions.get(String(orderRef));
  return Boolean(t && (Date.now() - t < 8000));
}

function isDuplicateRealtimeEvent(key, ttlMs = 3500) {
  const now = Date.now();
  if (recentRealtimeEvents.has(key) && (now - recentRealtimeEvents.get(key) < ttlMs)) {
    return true;
  }
  recentRealtimeEvents.set(key, now);
  if (recentRealtimeEvents.size > 100) {
    for (const [k, t] of recentRealtimeEvents.entries()) {
      if (now - t > 15000) recentRealtimeEvents.delete(k);
    }
  }
  return false;
}

function setRealtimeBadge(status, label) {
  realtimeConnectedState = status === 'live';
  const resolvedLabel = label || (status === 'live' ? 'Realtime LIVE' : 'Đang kết nối lại...');
  const badge = document.getElementById('admin-realtime-badge');
  if (badge) {
    badge.classList.toggle('is-live', status === 'live');
    badge.classList.toggle('is-reconnecting', status !== 'live');
    const labelEl = badge.querySelector('.realtime-label');
    if (labelEl) labelEl.textContent = resolvedLabel;
    badge.title = resolvedLabel;
  }
  if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    document.dispatchEvent(new CustomEvent('gaeru:admin-realtime-state', {
      detail: { status, connected: status === 'live', label: resolvedLabel }
    }));
  }
}

function stopAdminRealtime() {
  clearTimeout(realtimeReconnectTimer);
  clearTimeout(realtimeDebounceTimer);
  pendingRealtimeEvents.clear();
  realtimeConnectedState = false;
  if (adminRealtimeStream) {
    try { adminRealtimeStream.close(); } catch (_) {}
    adminRealtimeStream = null;
  }
}

function handleRealtimeEvent(event, data = {}) {
  const resolvedOrderId = data.orderId || data.id || '';
  const resolvedOrderNumber = String(
    data.orderNumber ||
    data.order_number ||
    (resolvedOrderId && state.orders?.find(o => o.id === resolvedOrderId)?.orderNumber) ||
    ''
  ).trim();
  const orderTag = resolvedOrderNumber ? ` #${resolvedOrderNumber}` : '';
  const normEvent = event === 'shopping_chat:message' ? 'chat:message' : event;
  const entityKey = resolvedOrderNumber || resolvedOrderId || data.sku || data.careId || data.threadId || data.customerId || '';
  const detailKey = data.messageId || data.status || (Array.isArray(data.tags) ? data.tags.join(',') : '') || data.updatedAt || '';
  if (entityKey || detailKey) {
    const dedupeKey = `${normEvent}:${entityKey}:${detailKey}`;
    const ttl = normEvent === 'chat:message' || normEvent === 'care:message' ? 1200 : 3500;
    if (isDuplicateRealtimeEvent(dedupeKey, ttl)) return;
  }

  // 1. Popup toast for important live events
  if (event === 'order:new') {
    const amountStr = data.totalVnd ? ' · ' + Number(data.totalVnd).toLocaleString('vi-VN') + ' ₫' : '';
    if (window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(`🔔 Có đơn hàng mới${orderTag}${amountStr}!`, 'info');
    }
  } else if (event === 'order:update') {
    const isLocal = isRecentLocalOrderAction(resolvedOrderNumber) || isRecentLocalOrderAction(resolvedOrderId);
    if (!isLocal && window.GAERUNotify?.toast) {
      const stLabel = data.status && labels[data.status] ? ` → ${labels[data.status]}` : '';
      window.GAERUNotify.toast(`🔔 Đơn hàng${orderTag} vừa cập nhật trạng thái${stLabel}.`, 'info');
    }
  } else if (event === 'order:delete') {
    if (resolvedOrderId) {
      state.orders = state.orders.filter(o => o.id !== resolvedOrderId);
      renderOrders();
    }
    const isLocal = isRecentLocalOrderAction(resolvedOrderNumber) || isRecentLocalOrderAction(resolvedOrderId);
    if (!isLocal && window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(`🗑️ Đơn hàng${orderTag} đã được xóa vĩnh viễn khỏi hệ thống.`, 'warning');
    }
  } else if (event === 'care:message' || event === 'care:update') {
    const isStaffOrSystem = ['admin', 'staff', 'ai', 'system'].includes(String(data.sender || '').toLowerCase());
    if (!isStaffOrSystem && window.GAERUNotify?.toast) {
      window.GAERUNotify.toast('💬 GAERU CARE+: Tin nhắn hỗ trợ mới từ khách hàng.', 'info');
    }
  } else if (event === 'chat:message' || event === 'shopping_chat:message') {
    const isStaffOrAi = ['admin', 'staff', 'ai', 'system'].includes(String(data.sender || '').toLowerCase()) || data.type === 'chat:update';
    if (!isStaffOrAi && window.GAERUNotify?.toast) {
      window.GAERUNotify.toast('💬 Chat ngay: Khách hàng vừa gửi tin nhắn mới.', 'info');
    }
  } else if (event === 'after_sales:new') {
    if (window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(`🔄 Yêu cầu Đổi trả / Hoàn tiền mới${orderTag}!`, 'info');
    }
  } else if (event === 'payment:alert') {
    if (window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(`💳 Cảnh báo thanh toán${orderTag}: ${data.message || 'Cần kiểm tra đối soát.'}`, 'warning');
    }
  } else if (event === 'inventory:update') {
    if (data.lowStock && window.GAERUNotify?.toast) {
      window.GAERUNotify.toast(`⚠️ Cảnh báo: Tồn kho SKU ${data.sku || ''} đã xuống mức tối thiểu!`, 'warning');
    }
  }

  // 2. Instant live refresh of data without losing earlier burst events in debounce window
  pendingRealtimeEvents.add(normEvent);
  clearTimeout(realtimeDebounceTimer);
  realtimeDebounceTimer = setTimeout(() => {
    const batch = [...pendingRealtimeEvents];
    pendingRealtimeEvents.clear();
    if (!state.session || !batch.length) return;
    const hasEvent = (pred) => batch.some(pred);
    try {
      callPassively(() => {
        loadSummary().catch(() => {});
        if (window.GAERUNotifications?.load) window.GAERUNotifications.load().catch(() => {});

        const activeBtn = document.querySelector('[data-view].is-active');
        const currentView = activeBtn?.dataset?.view;
        if (currentView === 'overview') {
          loadSystemHealth().catch(() => {});
        } else if (currentView === 'orders' && hasEvent(ev => ev.startsWith('order:') || ev.startsWith('after_sales:') || ev === 'payment:alert' || ev === 'cache:invalidated')) {
          loadOrders(state.orderPage, { background: true }).catch(() => {});
          if (hasEvent(ev => ev.startsWith('after_sales:') || ev === 'cache:invalidated') && window.GAERUAfterSales?.load) window.GAERUAfterSales.load().catch(() => {});
        } else if (currentView === 'inventory' && hasEvent(ev => ev.startsWith('inventory:') || ev.startsWith('stock:') || ev === 'order:new' || ev === 'cache:invalidated')) {
          if (window.GAERUEnterprise?.loadView) window.GAERUEnterprise.loadView('inventory').catch(() => {});
        } else if (currentView === 'care' && hasEvent(ev => ev.startsWith('care:') || ev === 'cache:invalidated')) {
          (window.GAERUCare?.refreshLive || window.GAERUCare?.load)?.().catch(() => {});
        } else if (currentView === 'shopping-chat' && hasEvent(ev => ev.includes('chat') || ev === 'cache:invalidated')) {
          if (window.GAERUShoppingChat?.load) window.GAERUShoppingChat.load().catch(() => {});
        } else if (currentView === 'warranty' && hasEvent(ev => ev.startsWith('warranty:') || ev === 'notification:refresh' || ev === 'cache:invalidated')) {
          if (window.GAERUWarranty?.load) window.GAERUWarranty.load().catch(() => {});
        } else if (currentView === 'after-sales' && hasEvent(ev => ev.startsWith('after_sales:') || ev === 'cache:invalidated')) {
          if (window.GAERUAfterSales?.load) window.GAERUAfterSales.load().catch(() => {});
        } else if (currentView === 'products' && hasEvent(ev => ev.startsWith('product:') || ev.startsWith('inventory:') || ev.startsWith('stock:') || ev === 'cache:invalidated')) {
          const query = document.querySelector('#product-search')?.value?.trim() || '';
          loadProducts(query).catch(() => {});
        } else if (currentView === 'customers' && hasEvent(ev => ev.startsWith('customer:') || ev === 'order:new' || ev === 'cache:invalidated')) {
          loadCustomers(state.customerPage).catch(() => {});
        } else if (currentView === 'loyalty' && hasEvent(ev => ev.startsWith('loyalty:') || ev.startsWith('customer:') || ev === 'cache:invalidated')) {
          loadLoyaltyPolicy().catch(() => {});
        } else if (currentView === 'marketing' && hasEvent(ev => ev === 'marketing:update' || ev === 'cache:invalidated')) {
          if (window.GAERUMarketing?.load) window.GAERUMarketing.load().catch(() => {});
        }
      });
    } catch (_) {}
  }, 250);
}

function scheduleRealtimeReconnect(customDelayMs) {
  clearTimeout(realtimeReconnectTimer);
  const backoff = customDelayMs != null
    ? customDelayMs
    : Math.min(30000, 2000 * 2 ** Math.min(realtimeReconnectAttempts++, 3)) + Math.floor(Math.random() * 1000);
  realtimeReconnectTimer = setTimeout(() => {
    if (state.session && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      initAdminRealtime();
    }
  }, backoff);
}

function initAdminRealtime() {
  if (!state.session || typeof window === 'undefined') return;
  stopAdminRealtime();

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    realtimeHadDisconnected = true;
    setRealtimeBadge('reconnecting', 'Mất mạng · Chờ kết nối...');
    return;
  }

  if (typeof EventSource !== 'function') {
    setRealtimeBadge('live', 'Tự cập nhật Live');
    return;
  }

  try {
    adminRealtimeStream = new EventSource('/api/gaeru_ceo/realtime-sse');
    adminRealtimeStream.onopen = () => {
      realtimeReconnectAttempts = 0;
      setRealtimeBadge('live', 'Realtime LIVE');
      if (realtimeHadDisconnected) {
        realtimeHadDisconnected = false;
        handleRealtimeEvent('cache:invalidated', { tags: ['sse-reconnect'], updatedAt: Date.now() });
      }
    };
    adminRealtimeStream.onmessage = (e) => {
      try {
        const payload = JSON.parse(e.data || '{}');
        handleRealtimeEvent('message', payload);
      } catch (_) {}
    };

    const sseEvents = [
      'order:new', 'order:update', 'order:delete', 'inventory:update', 'stock:update',
      'care:update', 'care:message', 'chat:message', 'chat:update', 'shopping_chat:message',
      'after_sales:new', 'after_sales:update', 'marketing:update', 'payment:alert',
      'customer:new', 'customer:update', 'product:update', 'warranty:new', 'warranty:update',
      'notification:refresh', 'cache:invalidated', 'config:update'
    ];

    for (const ev of sseEvents) {
      adminRealtimeStream.addEventListener(ev, (e) => {
        try {
          const payload = JSON.parse(e.data || '{}');
          handleRealtimeEvent(ev, payload);
        } catch (_) {
          handleRealtimeEvent(ev, {});
        }
      });
    }

    adminRealtimeStream.addEventListener('shutdown', () => {
      realtimeHadDisconnected = true;
      setRealtimeBadge('reconnecting', 'Máy chủ đang làm mới...');
      if (adminRealtimeStream) {
        try { adminRealtimeStream.close(); } catch (_) {}
        adminRealtimeStream = null;
      }
      scheduleRealtimeReconnect(1000 + Math.floor(Math.random() * 1500));
    });

    adminRealtimeStream.addEventListener('session-expired', () => {
      stopAdminRealtime();
      if (state.session) {
        state.session = null;
        location.replace('/gaeru_ceo?expired=1');
      }
    });

    adminRealtimeStream.onerror = () => {
      realtimeHadDisconnected = true;
      setRealtimeBadge('reconnecting', typeof navigator !== 'undefined' && navigator.onLine === false ? 'Mất mạng · Chờ kết nối...' : 'Đang kết nối lại...');
      if (adminRealtimeStream) {
        try { adminRealtimeStream.close(); } catch (_) {}
        adminRealtimeStream = null;
      }
      scheduleRealtimeReconnect();
    };
  } catch (err) {
    realtimeHadDisconnected = true;
    setRealtimeBadge('reconnecting', 'Đang kết nối lại...');
    scheduleRealtimeReconnect(5000);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', stopAdminRealtime);
  window.addEventListener('pageshow', (event) => {
    if (event?.persisted && state.session && !adminRealtimeStream) {
      realtimeHadDisconnected = true;
      initAdminRealtime();
    }
  });
  window.addEventListener('offline', () => {
    if (!state.session) return;
    realtimeHadDisconnected = true;
    setRealtimeBadge('reconnecting', 'Mất mạng · Chờ kết nối...');
    if (adminRealtimeStream) {
      try { adminRealtimeStream.close(); } catch (_) {}
      adminRealtimeStream = null;
    }
  });
  window.addEventListener('online', () => {
    if (!state.session) return;
    realtimeReconnectAttempts = 0;
    initAdminRealtime();
  });
  document.addEventListener?.('visibilitychange', () => {
    if (!document.hidden && state.session && !isRealtimeConnected()) {
      realtimeHadDisconnected = true;
      realtimeReconnectAttempts = 0;
      initAdminRealtime();
    }
  });
}

async function refreshCurrentView() {
  const activeBtn = document.querySelector('[data-view].is-active');
  if (activeBtn) await activateView(activeBtn.dataset.view, { updateHistory: false });
}

// 100% Popup Dialog Override: Ensures all alerts, confirms and prompts in admin use modal popups
if (typeof window !== 'undefined') {
  const _nativeAlert = window.alert;
  window.alert = function(msg) {
    if (window.GAERUNotify?.alert) return window.GAERUNotify.alert(msg);
    if (window.GAERUNotify?.toast) return window.GAERUNotify.toast(msg, 'info');
    if (_nativeAlert) _nativeAlert.call(window, msg);
  };
}


function setFeedback(form, message) {
  form.querySelector('[role="alert"]')?.replaceChildren(document.createTextNode(message));
}

async function initialize() {
  const hasSecurityReset = HAS_INITIAL_SECURITY_RESET || (typeof location !== "undefined" && new URLSearchParams(location.search || "").has("securityReset"));
  try {
    const csrf = await request("/api/csrf");
    state.csrfToken = csrf.csrfToken;
    const session = await request("/api/auth/me");
    if (session.authenticated && !hasSecurityReset) await showAdmin(session);
    else { document.querySelector("#login-panel").hidden = false; if (new URLSearchParams(location.search).has("expired")) document.querySelector("#login-feedback").textContent = "Phiên làm việc đã hết hạn. Vui lòng đăng nhập lại."; }
  } catch (error) {
    document.querySelector("#login-panel").hidden = false;
    document.querySelector("#login-feedback").textContent = `Không thể kết nối máy chủ: ${error.message}`;
  }
}

const adminAssetRequests = new WeakMap();
function loadAdminAssets(scope) {
  const templates = [...document.querySelectorAll('template[data-admin-assets~="' + scope + '"]')];
  return Promise.all(templates.map(template => {
    if (adminAssetRequests.has(template)) return adminAssetRequests.get(template);
    const source = template.content.firstElementChild;
    const asset = document.createElement(source.localName);
    const ready = new Promise((resolve, reject) => {
      asset.onload = resolve;
      asset.onerror = () => {
        adminAssetRequests.delete(template);
        asset.remove();
        reject(new Error('Không thể tải công cụ quản trị. Hãy mở lại mục này để thử lại.'));
      };
    });
    adminAssetRequests.set(template, ready);
    if (source.localName === 'script') {
      asset.async = false;
      asset.src = source.getAttribute('src');
    } else {
      asset.rel = 'stylesheet';
      asset.href = source.getAttribute('href');
    }
    template.after(asset);
    return ready;
  }));
}

async function showAdmin(session) {
  if (!session.mfaEnrollmentRequired) await loadAdminAssets('session');
  state.session = session;
  document.querySelector("#login-panel").hidden = true;
  document.querySelector("#admin-app").hidden = false;
  const identityName = session.fullName || session.username;
  const roleLabel = window.GAERUAdminUI.roleName(session.role);
  document.querySelector("#admin-identity").textContent = roleLabel && identityName !== roleLabel ? `${identityName} · ${roleLabel}` : identityName;
  applyPermissions();
  document.querySelectorAll('[data-product-scope]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.productScope===state.productScope)));
  document.querySelector('#product-trash-note').hidden=state.productScope!=='trash';
  if(session.mfaEnrollmentRequired){
    document.querySelectorAll('[data-view]').forEach(b=>{b.hidden=b.dataset.view!=='security';});
    document.querySelectorAll('.nav-group').forEach(g=>{g.hidden=![...g.querySelectorAll('[data-view]')].some(b=>!b.hidden);});
    const copilotBtn = document.getElementById('floating-copilot-btn');
    if (copilotBtn) copilotBtn.hidden = true;
    await activateView('security');
    showGlobal('Bắt buộc bật xác thực hai yếu tố trước khi truy cập quản trị.');
    return;
  }

  document.dispatchEvent(new CustomEvent("gaeru:admin-ready", { detail: session }));
  initAdminRealtime();
  let initialView = "";
  try { initialView = decodeURIComponent(location.hash.slice(1)); } catch {}
  if (initialView === "shipping" || initialView === "payments") {
    switchLogisticsTab(initialView);
    initialView = "logistics";
  }
  const buttons = [...document.querySelectorAll('[data-view]')];
  const firstView = buttons.find(button => button.dataset.view === initialView && !button.hidden && can(button.dataset.permission)) || buttons.find(button => !button.hidden && can(button.dataset.permission));
  if (firstView) await activateView(firstView.dataset.view, { updateHistory: false });
  else showGlobal("Tài khoản chưa được cấp quyền truy cập chức năng. Liên hệ người quản trị.", true);
}

async function loadSummary() {
  if (!can("dashboard.read")) return;
  const summary = await request("/api/gaeru_ceo/summary");
  document.querySelector("#active-product-count").textContent = summary.products.active;
  document.querySelector("#product-count").textContent = summary.products.total;
  document.querySelector("#pending-order-count").textContent = summary.orders.needsAction;
  document.querySelector("#order-count").textContent = summary.orders.total;
  state.paymentPending = summary.orders.paymentPending;
  document.querySelector("#unpaid-order-count").textContent = summary.orders.paymentPending;
  const unpaidOrdersBadge = document.querySelector("#unpaid-orders-count");
  if (unpaidOrdersBadge) unpaidOrdersBadge.textContent = summary.orders.paymentPending;
  const unpaidTabSpan = document.querySelector('[data-order-tab="payment_pending"] span');
  if (unpaidTabSpan) unpaidTabSpan.textContent = summary.orders.paymentPending;
  document.querySelector("#low-stock-count").textContent = summary.products.lowStock;
  document.querySelector("#orders-gate-notice").hidden = summary.ordersEnabled;
  document.querySelector("#shipping-rates-notice").hidden = summary.shippingRatesConfigured;
  if (summary.traffic) renderTrafficMetrics(summary.traffic);
  const chatNavBadge = document.querySelector('[data-chat-nav-badge]');
  const chatUnread = Number(summary.shoppingChat?.unreadCount || 0);
  if (chatNavBadge && summary.shoppingChat) {
    chatNavBadge.textContent = chatUnread > 99 ? "99+" : String(chatUnread);
    chatNavBadge.hidden = chatUnread <= 0;
  }
  const warrantyPending = Number(summary.warranties?.pending || 0);
  const warrantyNavBadge = document.querySelector('[data-warranty-nav-badge]');
  if (warrantyNavBadge) {
    warrantyNavBadge.textContent = warrantyPending > 99 ? "99+" : String(warrantyPending);
    warrantyNavBadge.hidden = warrantyPending <= 0;
  }
  const careOpen = Number(summary.care?.open || 0);
  const careNavBadge = document.querySelector('[data-care-nav-badge]');
  if (careNavBadge) {
    careNavBadge.textContent = careOpen > 99 ? "99+" : String(careOpen);
    careNavBadge.hidden = careOpen <= 0;
  }
  const pendingWarrantyEl = document.querySelector("#pending-warranty-count");
  if (pendingWarrantyEl) pendingWarrantyEl.textContent = warrantyPending;
  const pendingCareEl = document.querySelector("#pending-care-count");
  if (pendingCareEl) pendingCareEl.textContent = chatUnread + careOpen;
  document.querySelector('[data-shortcut="pending"]')?.classList.toggle("is-urgent", Number(summary.orders?.needsAction || 0) > 0);
  document.querySelector("#card-unpaid-orders")?.classList.toggle("is-urgent", Number(summary.orders?.paymentPending || 0) > 0);
  document.querySelector("#card-pending-warranty")?.classList.toggle("is-urgent", warrantyPending > 0);
  document.querySelector("#card-pending-care")?.classList.toggle("is-urgent", (chatUnread + careOpen) > 0);
  document.querySelector("#card-low-stock")?.classList.toggle("is-urgent", Number(summary.products?.lowStock || 0) > 0);
}

function renderTrafficMetrics(traffic) {
  if (!traffic) return;
  const fmt = n => n == null ? "Chưa có số liệu" : Number(n).toLocaleString("vi-VN");
  const health = document.querySelector("#traffic-measurement-status");
  if (health) {
    const last = traffic.measuredAt ? " · " + new Date(traffic.measuredAt).toLocaleString("vi-VN") : "";
    health.textContent = (traffic.availability === "unavailable" ? "Chưa đọc được dữ liệu lưu lượng" : traffic.availability === "partial" ? "Dữ liệu lưu lượng chưa đầy đủ" : "Đã đo lưu lượng") + last;
  }
  const el = (id) => document.querySelector(id);
  if (el("#traffic-today-visits")) el("#traffic-today-visits").textContent = fmt(traffic.todayPageviews);
  if (el("#traffic-total-visits")) el("#traffic-total-visits").textContent = fmt(traffic.totalPageviews);
  if (el("#metric-today-pageviews")) el("#metric-today-pageviews").textContent = fmt(traffic.todayPageviews);
  if (el("#metric-today-visitors")) el("#metric-today-visitors").textContent = fmt(traffic.todayVisitors);
  if (el("#metric-total-pageviews")) el("#metric-total-pageviews").textContent = fmt(traffic.totalPageviews);
  if (el("#metric-active-count")) el("#metric-active-count").textContent = fmt(traffic.activeNow);
}

async function loadTrafficSummary() {
  if (!can("dashboard.read")) return;
  try {
    const traffic = await request("/api/gaeru_ceo/traffic-summary");
    renderTrafficMetrics(traffic);
  } catch (err) {
    renderTrafficMetrics({availability:"unavailable"});
  }
}

document.querySelector("#health-check-failover").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const result = document.querySelector("#health-failover-result");
  button.disabled = true;
  result.textContent = "Đang kiểm tra…";
  try {
    const status = await request("/api/failover-status");
    const health = status.primaryHealth;
    const checked = health.checkedAt ? new Date(health.checkedAt).toLocaleString("vi-VN") : "chưa đo";
    const primary = health.online === true ? "sẵn sàng" : health.online === false ? "chưa sẵn sàng" : "chưa đo";
    const age = status.syncAgeMs === null ? "" : ` · ${Math.floor(status.syncAgeMs / 60000)} phút trước`;
    const syncLabel = status.status === "error" ? "lần đồng bộ gần nhất gặp lỗi"
      : status.status === "syncing" ? "đang đồng bộ" : status.catalogReady ? "còn hiệu lực"
      : status.syncState === "stale" ? "quá hạn" : "chưa có bản đồng bộ";
    const role = status.role === "primary" ? "máy chính" : "máy dự phòng";
    const standby = status.role === "standby" ? " Chưa xác minh khả năng tiếp nhận đơn hàng trên máy dự phòng." : "";
    result.textContent = `Vai trò hiện tại: ${role}. Máy chính: ${primary} (${checked}). Danh mục và thiết lập công khai: ${syncLabel}${age}.${standby}`;
  } catch {
    result.textContent = "Chưa đọc được trạng thái máy chủ. Có thể kiểm tra lại.";
  } finally {
    button.disabled = false;
  }
});

async function loadSystemHealth() {
  if (!can("dashboard.read")) return;
  const section = document.querySelector("#overview-health-section");
  if (!section) return;
  try {
    const health = await request("/api/gaeru_ceo/system-health");
    const overallBadge = document.querySelector("#health-overall-status");
    if (overallBadge) {
      if (health.status === "healthy") {
        overallBadge.className = "health-overall-badge tag-healthy";
        overallBadge.innerHTML = '<span class="status-indicator"></span> Cơ sở dữ liệu đang phản hồi';
      } else {
        overallBadge.className = "health-overall-badge tag-warning";
        const dot = document.createElement("span");
        dot.className = "status-indicator";
        overallBadge.replaceChildren(dot, document.createTextNode(" Cảnh báo: " + String(health.status || "Chậm")));
      }
    }
    const dbStatus = document.querySelector("#health-db-status");
    if (dbStatus) {
      dbStatus.textContent = health.database?.status === "connected" ? "Bình thường" : "Gián đoạn";
      dbStatus.className = health.database?.status === "connected" ? "health-pill tag-healthy" : "health-pill tag-warning";
    }
    const dbDesc = document.querySelector("#health-db-desc");
    if (dbDesc && health.database) {
      dbDesc.textContent = health.database.pool || "PostgreSQL đang phản hồi";
    }
    const dbLatency = document.querySelector("#health-db-latency");
    if (dbLatency && health.database) {
      dbLatency.textContent = health.database.latencyMs + " ms";
    }
    const diagBrief = document.querySelector("#overview-diagnostics-brief");
    if (diagBrief) {
      const dbMs = health.database?.latencyMs != null ? `DB ${health.database.latencyMs}ms` : 'DB ổn định';
      const wafBlocked = Number(health.security?.threatsBlocked || 0);
      const statusLabel = health.status === 'healthy' ? 'Ổn định' : 'Cần kiểm tra';
      diagBrief.textContent = `${statusLabel} · ${dbMs} · WAF chặn ${wafBlocked} · Nhấn để xem chi tiết máy chủ, TLS, hàng đợi & điều khiển chủ doanh nghiệp`;
    }

    const ddosStatus = document.querySelector("#health-ddos-status");
    if (ddosStatus && health.security?.antiDdos) {
      ddosStatus.textContent = health.security.antiDdos.status === "active" ? "Đang bảo vệ" : "Tạm dừng";
    }
    const ddosDesc = document.querySelector("#health-ddos-desc");
    if (ddosDesc && health.security?.antiDdos) {
      ddosDesc.textContent = health.security.antiDdos.strategy || "Adaptive Rate Limiting điều tiết lưu lượng API";
    }
    const ddosLimit = document.querySelector("#health-ddos-limit");
    if (ddosLimit && health.security?.antiDdos) {
      ddosLimit.textContent = health.security.antiDdos.limit || "600 req/phút/IP";
    }

    const botStatus = document.querySelector("#health-bot-status");
    if (botStatus && health.security?.antiBot) {
      botStatus.textContent = "Đang bật";
    }
    const botDesc = document.querySelector("#health-bot-desc");
    if (botDesc) {
      botDesc.textContent = "Honeypot thông minh + Bộ lọc hành vi bot rác";
    }
    const botMode = document.querySelector("#health-bot-mode");
    if (botMode && health.security?.antiBot) {
      botMode.textContent = health.security.antiBot.mode || "Smart Form & Heuristics Guard";
    }

    const wafStatus = document.querySelector("#health-waf-status");
    if (wafStatus) {
      wafStatus.textContent = "Đang bảo vệ";
    }
    const wafDesc = document.querySelector("#health-waf-desc");
    if (wafDesc) {
      wafDesc.textContent = "Chống SQLi, XSS, Path Traversal & Scanners";
    }
    const threatsCount = document.querySelector("#health-threats-count");
    if (threatsCount && health.security?.antiHack) {
      threatsCount.textContent = health.security.antiHack.threatsBlocked ?? 0;
    }

    const gpuStatus = document.querySelector("#health-gpu-status");
    const gpuDesc = document.querySelector("#health-gpu-desc");
    const gpuMeta = document.querySelector("#health-gpu-meta");
    if (gpuStatus && health.gpuAi) {
      const g = health.gpuAi;
      if (g.online) {
        const throttled = Boolean(g.thermal?.throttled);
        gpuStatus.textContent = throttled ? "Giảm tải nhiệt" : "Sẵn sàng";
        gpuStatus.className = throttled ? "health-pill tag-warning" : "health-pill tag-healthy";
        if (gpuDesc) {
          const rmbgMs = g.stats?.rmbg_avg_ms ? `${Math.round(g.stats.rmbg_avg_ms)}ms` : "—";
          const embMs = g.stats?.embed_avg_ms ? `${Math.round(g.stats.embed_avg_ms)}ms` : "—";
          gpuDesc.textContent = `Tách nền GPU: ${rmbgMs} · Ngữ nghĩa: ${embMs} · Vector sẵn sàng: ${g.vectorStore?.totalVectors ?? 0}`;
        }
        if (gpuMeta) {
          const temp = g.gpu?.temp_c !== undefined ? `${g.gpu.temp_c}°C` : "—";
          const clk = g.gpu?.clk_mhz !== undefined ? `${Math.round(g.gpu.clk_mhz)} MHz` : "—";
          const ram = g.rssMb?.total !== undefined ? `${g.rssMb.total} MB` : "—";
          gpuMeta.textContent = `GPU ${temp} (${clk}) · RAM AI ${ram} · Cache ${g.client?.embedCacheSize ?? 0}`;
        }
      } else {
        gpuStatus.textContent = g.enabled ? "Ngoại tuyến" : "Đang tắt";
        gpuStatus.className = "health-pill tag-warning";
        if (gpuDesc) gpuDesc.textContent = g.enabled ? "Đang dùng chế độ CPU dự phòng an toàn" : "GAERU GPU AI đang tạm tắt cấu hình";
        if (gpuMeta) gpuMeta.textContent = `Vector RAM: ${g.vectorStore?.totalVectors ?? 0}`;
      }
    }

    const memInfo = document.querySelector("#health-memory-info");
    if (memInfo && health.server?.memoryUsage) {
      memInfo.textContent = `${health.server.memoryUsage.heapUsedMb} MB / ${health.server.memoryUsage.heapTotalMb} MB`;
    }
    const uptimeInfo = document.querySelector("#health-uptime-info");
    if (uptimeInfo && typeof health.uptimeSeconds === "number") {
      const hours = Math.floor(health.uptimeSeconds / 3600);
      const minutes = Math.floor((health.uptimeSeconds % 3600) / 60);
      uptimeInfo.textContent = hours > 0 ? `${hours} giờ ${minutes} phút` : `${minutes} phút ${health.uptimeSeconds % 60}s`;
    }

    const lastCheck = document.querySelector("#health-last-check");
    if (lastCheck) {
      lastCheck.textContent = new Date().toLocaleTimeString("vi-VN");
    }
  } catch (err) {
    console.error("loadSystemHealth error:", err);
    const overallBadge = document.querySelector("#health-overall-status");
    if (overallBadge) {
      overallBadge.className = "health-overall-badge tag-warning";
      overallBadge.innerHTML = '<span class="status-indicator"></span> Cảnh báo kết nối máy chủ';
    }
  }
}

async function loadProducts(search = "") {
  if (!can("catalog.read")) return;
  const requestId = ++state.productRequest;
  const root = document.querySelector("#product-list");
  root.setAttribute("aria-busy", "true");
  document.querySelector("#product-list-status").textContent = "Đang tải sản phẩm…";
  try {
    const filters = new URLSearchParams({ scope: state.productScope, q: search,
      category: document.querySelector("#product-category-filter").value,
      publication: document.querySelector("#product-status-filter").value,
      stock: document.querySelector("#product-stock-filter").value });
    if (state.productFilters !== filters.toString()) state.productPage = 1;
    state.productFilters = filters.toString();
    filters.set("page", state.productPage);
    filters.set("pageSize", 25);
    const result = await request(`/api/gaeru_ceo/products?${filters}`);
    if (requestId !== state.productRequest || search !== document.querySelector("#product-search").value.trim()) return;
    state.products = result.products;
    state.productPage = result.page;
    state.productPages = result.pages;
    state.productTotal = result.total;
    renderProducts();
  } catch (error) {
    if (requestId === state.productRequest) document.querySelector("#product-list-status").textContent = "Chưa tải được danh mục. Hãy thử tìm lại hoặc mở lại mục Sản phẩm & kho.";
    throw error;
  } finally {
    if (requestId === state.productRequest) root.setAttribute("aria-busy", "false");
  }
}

function productStock(product) {
  const active = product.deletedAt ? product.variants : product.variants.filter((variant) => variant.active);
  return {
    active,
    total: active.reduce((sum, variant) => sum + variant.stockQuantity, 0),
    low: active.some((variant) => variant.stockQuantity <= 5)
  };
}

function renderProducts() {
  const trash=state.productScope==="trash";
  const root = document.querySelector("#product-list");
  const summary=document.querySelector("[data-catalog-summary]");if(summary)summary.innerHTML=`<article><span>Sản phẩm trên trang</span><strong>${state.products.length}</strong></article><article><span>Đang hiển thị trên trang</span><strong>${state.products.filter(p=>p.active).length}</strong></article><article><span>Biến thể trên trang</span><strong>${state.products.reduce((n,p)=>n+p.variants.length,0)}</strong></article>`;
  const category = document.querySelector("#product-category-filter").value;
  const publication = document.querySelector("#product-status-filter").value;
  const stockFilter = document.querySelector("#product-stock-filter").value;
  const matching = state.products;
  document.querySelector("#product-list-status").textContent = `${state.productTotal} sản phẩm · Trang ${state.productPage}/${state.productPages}`;
  document.querySelector("#product-list-prev").disabled = state.productPage <= 1;
  document.querySelector("#product-list-next").disabled = state.productPage >= state.productPages;
  document.querySelector("#product-list-pagination").hidden = state.productPages <= 1;
  if (!matching.length) {
    const filtered = document.querySelector("#product-search").value.trim() || category || publication || stockFilter;
    root.innerHTML = `<div class="empty-message"><strong>${filtered ? "Không có sản phẩm phù hợp." : trash ? "Khu vực đã xóa đang trống." : "Danh mục đang trống."}</strong><p>${filtered ? "Thử từ khóa, SKU khác hoặc xóa bộ lọc để xem toàn bộ danh mục." : trash ? "Sản phẩm chuyển vào đây có thể chỉnh sửa, khôi phục hoặc kích hoạt lại." : "Thêm sản phẩm đầu tiên, sau đó bổ sung phiên bản, giá bán và tồn kho."}</p></div>`;
    return;
  }
  root.innerHTML = matching.map((product) => {
    const stock = productStock(product);
    const prices = stock.active.map((variant) => variant.priceVnd);
    const price = prices.length ? (Math.min(...prices) === Math.max(...prices) ? formatPrice(prices[0]) : `${formatPrice(Math.min(...prices))} – ${formatPrice(Math.max(...prices))}`) : "Chưa có giá bán";
    const inventory = !stock.active.length ? '<span class="status-pill">Chưa có phiên bản bán</span>'
      : stock.total === 0 ? '<span class="status-pill status-cancelled">Hết hàng</span>'
        : `${stock.low ? '<span class="status-pill status-warning">Có phiên bản tồn thấp</span>' : ""}<span class="stock-total">${stock.total} sản phẩm trong kho</span>`;
    return `<article class="product-row ${state.currentProduct?.id === product.id ? "is-selected" : ""}">
      <img src="${escapeHtml(window.GAERUAdminUI.imageUrl(product.imageUrl))}" alt="">
      <div class="product-row-copy"><h3>${escapeHtml(product.name)}</h3><p>${escapeHtml(categoryLabels[product.category] || product.category)} · ${stock.active.length} phiên bản đang bán</p><p class="product-row-price">${price}</p><div class="product-option-summary">${product.variants.slice(0,3).map(v=>`<span>${escapeHtml(v.name)}</span>`).join("")}${product.variants.length>3?`<span>+${product.variants.length-3} biến thể</span>`:""}</div><div class="product-stock">${inventory}</div></div>
      <span class="status-pill ${product.active ? "is-active" : ""}">${product.deletedAt ? "Đã xóa · "+escapeHtml(new Date(product.deletedAt).toLocaleDateString("vi-VN")) : product.active ? "Đang hiển thị" : "Bản nháp"}</span>
      <div class="product-row-actions"><button class="row-button" type="button" data-edit-product="${escapeHtml(product.id)}" aria-label="Quản lý ${escapeHtml(product.name)}">Chỉnh sửa</button>${can("catalog.write") ? trash ? `<button class="row-button" type="button" data-restore-product="${escapeHtml(product.id)}">Khôi phục</button><button class="row-button" type="button" data-activate-product="${escapeHtml(product.id)}">Khôi phục & kích hoạt</button>${['owner','admin'].includes(state.session?.role)?`<button class="row-button product-delete-button" type="button" data-purge-product="${escapeHtml(product.id)}">Xóa vĩnh viễn</button>`:''}` : `${product.active ? `<button class="row-button product-visibility-button" type="button" data-toggle-visibility="${escapeHtml(product.id)}" data-set-active="false" aria-label="Ẩn ${escapeHtml(product.name)}">Ẩn sản phẩm</button>` : `<button class="row-button product-visibility-button" type="button" data-toggle-visibility="${escapeHtml(product.id)}" data-set-active="true" aria-label="Hiện ${escapeHtml(product.name)}">Hiện sản phẩm</button>`}<button class="row-button product-delete-button" type="button" data-delete-product="${escapeHtml(product.id)}" aria-label="Xóa ${escapeHtml(product.name)}">Xóa sản phẩm</button>` : ""}</div>
    </article>`;
  }).join("");
}

function setProductForm(product = null, { scroll = true } = {}) {
  state.currentProduct = product;
  const form = document.querySelector("#product-form");
  form.reset();
  document.querySelector("#product-editor").hidden = false;
  form.elements.id.value = product?.id || "";
  form.elements.name.value = product?.name || "";
  form.elements.slug.value = product?.slug || "";
  form.elements.category.value = product?.category || "audio";
  form.elements.descriptor.value = product?.descriptor || "";
  form.elements.description.value = product?.description || "";
  form.elements.imageUrl.value = product?.imageUrl || "";
  form.elements.imageAlt.value = product?.imageAlt || "";
  if (form.elements.shopeeUrl) form.elements.shopeeUrl.value = product?.shopeeUrl || "";
  if (form.elements.tiktokShopUrl) form.elements.tiktokShopUrl.value = product?.tiktokShopUrl || "";
  form.elements.active.checked = Boolean(product?.active);
  form.elements.active.disabled = !product || (!product.active && !product.variants.some((variant) => variant.active));
  form.elements.sortOrder.value = product?.sortOrder ?? 0;
  document.querySelector("#product-form-title").textContent = product ? product.name : "Thêm sản phẩm";
  document.querySelector("#variant-manager").hidden = !product;
  document.querySelector("#variant-form").hidden = true;
  document.querySelector("#product-draft-guidance").textContent = !product
    ? "Lưu bản nháp trước, thêm phiên bản với giá và tồn kho đã xác minh, sau đó mở hiển thị trên cửa hàng."
    : !product.variants.some((variant) => variant.active)
      ? "Thêm ít nhất một phiên bản đang bán trước khi mở hiển thị sản phẩm trên cửa hàng."
      : "Giá và tồn kho được quản lý riêng cho từng phiên bản bên dưới.";
  form.querySelector('button[type="submit"]').textContent = product ? "Lưu sản phẩm" : "Lưu bản nháp & thêm phiên bản";
  updateImagePreview();
  setFeedback(form, "");
  if (product) renderVariants(product);
  form.querySelectorAll("input,select,textarea,button").forEach((element) => { if (!can("catalog.write")) element.disabled = true; });
  form.querySelector('button[type="submit"]').hidden = !can("catalog.write");
  renderProducts();
  if (scroll) {
    form.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    form.elements.name.focus({ preventScroll: true });
  }
}

function renderVariants(product) {
  const root = document.querySelector("#variant-list");
  if (!product.variants.length) {
    root.innerHTML = '<p class="empty-message">Chưa có phiên bản. Thêm giá bán và tồn kho đã xác minh để có thể xuất bản sản phẩm.</p>';
    return;
  }
  root.innerHTML = product.variants.map((variant) => `<div class="variant-row">
    <div class="variant-identity"><strong>${escapeHtml(variant.name)}</strong><br><span>SKU ${escapeHtml(variant.sku)} · ${variant.active ? "Đang bán" : "Tạm ẩn"}</span></div>
    <span>${formatPrice(variant.priceVnd)}</span>
    <span class="${variant.active && variant.stockQuantity <= 5 ? "stock-alert" : ""}">${variant.stockQuantity === 0 ? "Hết hàng" : `Tồn kho: ${variant.stockQuantity}`}</span>
    <div class="variant-actions"><button class="row-button" type="button" data-edit-variant="${escapeHtml(variant.id)}" aria-label="Xem ${escapeHtml(variant.name)}">${can("catalog.write") ? "Sửa" : "Xem"}</button>
    ${can("catalog.write") ? `<button class="plain-button" type="button" data-delete-variant="${escapeHtml(variant.id)}" aria-label="Xóa ${escapeHtml(variant.name)}">Xóa</button>` : ""}</div>
  </div>`).join("");
}

function fillVariantForm(variant = null) {
  const form = document.querySelector("#variant-form");
  form.reset();
  form.hidden = false;
  form.elements.id.value = variant?.id || "";
  form.elements.sku.value = variant?.sku || "";
  form.elements.name.value = variant?.name || "";
  form.elements.priceVnd.value = variant?.priceVnd ?? "";
  form.elements.stockQuantity.value = variant?.stockQuantity ?? 0;
  form.querySelectorAll("input,select,textarea,button").forEach((element) => { element.disabled = !can("catalog.write"); });
  form.elements.stockQuantity.disabled = !can("inventory.approve");
  form.querySelector('button[type="submit"]').hidden = !can("catalog.write");
  renderAttributes(variant?.options || {});
  form.elements.active.checked = Boolean(variant?.active);
  setFeedback(form, "");
  form.elements.sku.focus();
}

function renderAttributes(options) {
  const entries = Object.entries(options);
  document.querySelector("#variant-attributes").innerHTML = entries.map(([key, value]) => attributeRow(key, value)).join("");
}

function attributeRow(key = "", value = "") {
  return `<div class="attribute-row"><label>Tên thuộc tính<input data-attribute-key value="${escapeHtml(key)}" placeholder="Ví dụ: Cổng kết nối"></label><label>Giá trị<input data-attribute-value value="${escapeHtml(value)}" placeholder="Ví dụ: Type-C"></label><button class="plain-button" type="button" data-remove-attribute aria-label="Xóa thuộc tính">Xóa</button></div>`;
}

function readAttributes() {
  const options = Object.create(null);
  for (const row of document.querySelectorAll("#variant-attributes .attribute-row")) {
    const key = row.querySelector("[data-attribute-key]").value.trim();
    const value = row.querySelector("[data-attribute-value]").value.trim();
    if (!key && !value) continue;
    if (!key || !value) throw new Error("Nhập đủ tên và giá trị cho mỗi thuộc tính, hoặc xóa dòng chưa dùng.");
    if (Object.hasOwn(options, key)) throw new Error(`Thuộc tính “${key}” đang bị trùng tên.`);
    options[key] = value;
  }
  return options;
}

function validateImage(file) {
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("Chọn ảnh PNG, JPEG hoặc WebP.");
  if (file.size > 8 * 1024 * 1024) throw new Error("Ảnh vượt quá 8 MB. Hãy chọn ảnh có dung lượng nhỏ hơn.");
}

function updateImagePreview() {
  const form = document.querySelector("#product-form");
  const file = form.elements.imageFile.files[0];
  const preview = document.querySelector("#product-image-preview");
  const image = document.querySelector("#product-preview-image");
  const caption = document.querySelector("#product-preview-caption");
  const requestId = ++state.imagePreviewRequest;
  form.elements.imageUrl.required = !file;
  if (file) form.elements.imageUrl.removeAttribute("pattern");
  else form.elements.imageUrl.setAttribute("pattern", "/assets/products/[a-zA-Z0-9._-]+");
  form.elements.imageFile.setCustomValidity("");
  try {
    validateImage(file);
  } catch (error) {
    form.elements.imageFile.setCustomValidity(error.message);
    setFeedback(form, error.message);
    preview.hidden = true;
    return;
  }
  setFeedback(form, "");
  if (file) {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (requestId !== state.imagePreviewRequest) return;
      image.src = reader.result;
      caption.textContent = `${file.name} · ${(file.size / 1024 / 1024).toLocaleString("vi-VN", { maximumFractionDigits: 2 })} MB · Chưa lưu`;
      preview.hidden = false;
    });
    reader.addEventListener("error", () => {
      if (requestId !== state.imagePreviewRequest) return;
      preview.hidden = true;
      setFeedback(form, "Không đọc được ảnh xem trước. Hãy chọn lại tệp.");
    });
    reader.readAsDataURL(file);
  } else {
    const path = form.elements.imageUrl.value.trim();
    preview.hidden = !/^\/assets\/products\/[a-zA-Z0-9._-]+$/.test(path);
    if (!preview.hidden) {
      image.src = window.GAERUAdminUI.imageUrl(path);
      caption.textContent = "Ảnh đang lưu trên cửa hàng";
    }
  }
}

async function reloadSelectedProduct(productId, originalEditorId = productId, { preserveDraft = false } = {}) {
  const result = await request(`/api/gaeru_ceo/products?id=${encodeURIComponent(productId)}&scope=${state.productScope}`);
  const product = result.products.find((item) => item.id === productId);
  if (product && !document.querySelector("#product-editor").hidden
    && document.querySelector("#product-form").elements.id.value === originalEditorId) {
    if (preserveDraft) {
      state.currentProduct = product;
      renderVariants(product);
      document.querySelector("#variant-form").hidden = true;
      const activeField = document.querySelector("#product-form").elements.active;
      activeField.disabled = !product.active && !product.variants.some((variant) => variant.active);
      if (activeField.disabled) activeField.checked = false;
      document.querySelector("#product-draft-guidance").textContent = activeField.disabled
        ? "Thêm ít nhất một phiên bản đang bán trước khi mở hiển thị sản phẩm trên cửa hàng."
        : "Phiên bản đã được cập nhật. Lưu sản phẩm để áp dụng các thay đổi về nội dung hoặc hiển thị.";
    } else setProductForm(product, { scroll: false });
  }
  await Promise.all([loadProducts(document.querySelector("#product-search").value.trim()), loadSummary()]);
}

async function saveProduct(event) {
  event.preventDefault();
  if (!can("catalog.write")) return;
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  if (form.dataset.saving) return;
  form.dataset.saving = "true";
  submitButton.disabled = true;
  submitButton.textContent = "Đang lưu…";
  setFeedback(form, "");
  try {
    const file = form.elements.imageFile.files[0];
    validateImage(file);
    const id = form.elements.id.value;
    const payload = {
      name: form.elements.name.value.trim(),
      slug: form.elements.slug.value.trim(),
      category: form.elements.category.value,
      descriptor: form.elements.descriptor.value.trim(),
      description: form.elements.description.value.trim(),
      imageUrl: form.elements.imageUrl.value.trim(),
      imageAlt: form.elements.imageAlt.value.trim(),
      active: Boolean(id) && form.elements.active.checked,
      sortOrder: Number(form.elements.sortOrder.value),
      shopeeUrl: form.elements.shopeeUrl?.value.trim() || "",
      tiktokShopUrl: form.elements.tiktokShopUrl?.value.trim() || ""
    };
    if (file) {
      const upload = new FormData();
      upload.append("image", file);
      const result = await request("/api/gaeru_ceo/uploads", { method: "POST", body: upload });
      payload.imageUrl = result.imageUrl;
      if (form.elements.id.value === id) form.elements.imageUrl.value = result.imageUrl;
    }
    const result = await request(id ? `/api/gaeru_ceo/products/${encodeURIComponent(id)}` : "/api/gaeru_ceo/products", {
      method: id ? "PUT" : "POST", body: JSON.stringify(payload)
    });
    await reloadSelectedProduct(id || result.id, id);
    if (!id) {
      showProductAddedPopup("Đã thêm sản phẩm mới thành công");
    } else {
      showProductAddedPopup("Đã sửa sản phẩm thành công");
    }
    const editor = document.querySelector("#product-editor");
    if (editor) editor.hidden = true;
  } catch (error) {
    setFeedback(form, error.message);
  } finally {
    submitButton.disabled = false;
    delete form.dataset.saving;
    submitButton.textContent = form.elements.id.value ? "Lưu sản phẩm" : "Lưu bản nháp & thêm phiên bản";
  }
}

async function saveVariant(event) {
  event.preventDefault();
  if (!can("catalog.write")) return;
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  if (form.dataset.saving) return;
  form.dataset.saving = "true";
  submitButton.disabled = true;
  submitButton.textContent = "Đang lưu…";
  setFeedback(form, "");
  try {
    const options = readAttributes();
    const payload = {
      sku: form.elements.sku.value.trim(),
      name: form.elements.name.value.trim(),
      options,
      priceVnd: Number(form.elements.priceVnd.value),
      stockQuantity: Number(form.elements.stockQuantity.value),
      active: form.elements.active.checked
    };
    const variantId = form.elements.id.value;
    const productId = state.currentProduct.id;
    await request(variantId ? `/api/gaeru_ceo/variants/${encodeURIComponent(variantId)}` : `/api/gaeru_ceo/products/${encodeURIComponent(productId)}/variants`, {
      method: variantId ? "PUT" : "POST", body: JSON.stringify(payload)
    });
    await reloadSelectedProduct(productId, productId, { preserveDraft: true });
    showGlobal("Đã lưu phiên bản và cập nhật tồn kho.");
  } catch (error) {
    setFeedback(form, error.message);
  } finally {
    submitButton.disabled = false;
    delete form.dataset.saving;
    submitButton.textContent = "Lưu phiên bản";
  }
}

function orderEditing() {
  return state.selectedOrders.size > 0 || Boolean(document.querySelector('dialog[open]'))
    || Boolean(document.activeElement?.closest('#orders-view input,#orders-view select,#orders-view textarea,#order-review,#after-sales-panel'));
}
let orderSnapshot = '';
async function loadOrders(page = state.orderPage, { background = false } = {}) {
  if (!can("orders.read")) return;
  const root = document.querySelector("#order-list");
  if (background && (root.getAttribute('aria-busy') === 'true' || document.querySelector('#orders-view').hidden)) return;
  const requestId = ++state.orderRequest;
  if (!background) {
    state.selectedOrders.clear();
    document.querySelectorAll('[data-select-order]').forEach(input => { input.checked = false; });
    updateOrderSelection();
  }
  const status = document.querySelector("#order-filter").value;
  const search = document.querySelector("#order-search").value.trim();
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (search) params.set("q", search);
  const paymentStatus = document.querySelector("#order-payment-filter").value;
  const paymentMethod = document.querySelector("#order-method-filter").value;
  if (paymentStatus) params.set("paymentStatus", paymentStatus);
  if (paymentMethod) params.set("paymentMethod", paymentMethod);
  params.set("page", String(page));
  params.set("sort", document.querySelector("#order-sort").value || "newest");
  params.set("pageSize", document.querySelector("#order-page-size").value || "25");
  params.set("overview", "1");
  root.setAttribute("aria-busy", "true");
  if (!background) document.querySelector("#order-list-status").textContent = "Đang tải đơn hàng…";
  try {
    const result = await request(`/api/gaeru_ceo/orders?${params}`);
    if (requestId !== state.orderRequest || status !== document.querySelector("#order-filter").value
      || search !== document.querySelector("#order-search").value.trim()
      || paymentStatus !== document.querySelector("#order-payment-filter").value
      || paymentMethod !== document.querySelector("#order-method-filter").value
      || params.get('sort') !== (document.querySelector('#order-sort').value || 'newest')
      || params.get('pageSize') !== (document.querySelector('#order-page-size').value || '25')) return;
    const snapshot = JSON.stringify(result);
    if (background) {
      if (document.hidden || document.querySelector('#orders-view').hidden) return;
      if (snapshot === orderSnapshot) return;
      if (orderEditing()) {
        document.querySelector('#order-live-status').textContent = 'Có cập nhật đơn hàng. Sẽ tự cập nhật sau khi bạn hoàn tất thao tác hoặc bỏ chọn đơn.';
        return;
      }
    }
    orderSnapshot = snapshot;
    state.orderPage = result.pagination.page;
    state.orderPagination = result.pagination;
    state.orders = result.orders;
    state.selectedOrders.clear();
    renderOrderOverview(result.overview || {});
    renderOrders();
    if (!background) clearStaleGlobalError();
    if (typeof document?.dispatchEvent === 'function') { try { const ev = typeof CustomEvent === 'function' ? new CustomEvent('gaeru:orders-loaded') : (typeof Event === 'function' ? new Event('gaeru:orders-loaded') : null); if (ev) document.dispatchEvent(ev); } catch {} }
    document.querySelector('#order-live-status').textContent = 'Tự cập nhật mỗi 15 giây' + (background ? ' · Đã cập nhật lúc ' + new Date().toLocaleTimeString('vi-VN') : '');
  } catch (error) {
    if (requestId === state.orderRequest) document.querySelector(background ? '#order-live-status' : '#order-list-status').textContent = background ? 'Mất kết nối cập nhật. Hệ thống sẽ tự thử lại.' : "Chưa tải được đơn hàng. Nhấn Tải lại để thử lại.";
    throw error;
  } finally {
    if (requestId === state.orderRequest) root.setAttribute("aria-busy", "false");
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const poll = window.GAERUCareLive.poll({
    delay: 15000,
    active: () => Boolean(state.session) && !document.querySelector('#admin-app').hidden && can('orders.read')
      && (!document.querySelector('#orders-view').hidden || !document.querySelector('#overview-view').hidden),
    run: () => document.querySelector('#orders-view').hidden ? loadSummary() : Promise.all([loadOrders(state.orderPage, { background: true }), loadSummary()]),
    status: message => { if (message.includes('Phiên')) document.querySelector('#order-live-status').textContent = message; }
  });
  window.addEventListener('focus', poll.refresh);
  window.addEventListener('pagehide', event => { if (!event.persisted) poll.stop(); });
  window.addEventListener('pageshow', poll.refresh);
});

function isLiveVnpayAttempt(order) {
  if (!["vnpay", "momo", "zalopay"].includes(order.paymentMethod) || order.paymentAttemptStatus !== "pending") return false;
  if (!order.paymentAttemptExpiresAt || new Date(order.paymentAttemptExpiresAt).getTime() > Date.now()) return true;
  return order.paymentMethod === "momo" && ["1000", "7000", "7002"].includes(String(order.paymentResponseCode || ""));
}

function setButtonBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.origLabel) button.dataset.origLabel = button.textContent;
    button.disabled = true;
    button.dataset.busy = "true";
    button.classList?.add("is-processing");
    button.setAttribute?.("aria-busy", "true");
    if (busyLabel) button.textContent = busyLabel;
  } else {
    button.disabled = false;
    delete button.dataset.busy;
    button.classList?.remove("is-processing");
    button.removeAttribute?.("aria-busy");
    if (button.dataset.origLabel !== undefined) {
      button.textContent = button.dataset.origLabel;
      delete button.dataset.origLabel;
    }
  }
}

function lockOrderDialog(dialog, activeButton, busyLabel) {
  if (!dialog) {
    setButtonBusy(activeButton, true, busyLabel);
    return () => setButtonBusy(activeButton, false);
  }
  dialog.dataset.busy = "true";
  const controls = [...dialog.querySelectorAll("button, select, input, textarea")];
  const prevDisabled = new Map(controls.map((el) => [el, Boolean(el.disabled)]));
  for (const el of controls) el.disabled = true;
  if (activeButton) setButtonBusy(activeButton, true, busyLabel);
  let unlocked = false;
  return () => {
    if (unlocked) return;
    unlocked = true;
    delete dialog.dataset.busy;
    if (activeButton) setButtonBusy(activeButton, false);
    for (const [el, wasDisabled] of prevDisabled.entries()) {
      if (el.isConnected) el.disabled = wasDisabled;
    }
  };
}

const carrierShipmentLabels = {
  created: "Đã tạo vận đơn",
  picking: "Đang lấy hàng",
  delivering: "Đang giao hàng",
  delivered: "Đã giao hàng",
  return_requested: "Chờ chuyển hoàn",
  returning: "Đang hoàn hàng",
  returned: "Đã hoàn kho",
  cancel_requested: "Đang yêu cầu hủy",
  cancel_reconciliation_required: "Chờ đối soát hủy",
  cancelled: "Đã hủy vận đơn"
};
function hasUndeliveredActiveWaybill(order) {
  return Boolean(
    order &&
    order.carrierShipment &&
    order.carrierShipment.status !== "cancelled" &&
    order.carrierShipment.status !== "delivered"
  );
}
function renderOrderWaybillCard(order) {
  if (!order.trackingNumber) {
    const autoShipToggle = (can("orders.write") && !["cancelled", "completed"].includes(order.status))
      ? '<label class="order-autoship-check"><input type="checkbox" data-auto-ship="' + escapeHtml(order.id) + '"> Bàn giao ngay (tự chuyển Đang giao khi tạo vận đơn)</label>'
      : "";
    return '<div class="order-shipping-fulfillment order-modal-card">' +
      '<div class="order-card-head"><strong>Vận đơn hãng vận chuyển</strong><span class="order-card-sub">' + escapeHtml(order.shippingCarrierName || 'Hãng mặc định') + '</span></div>' +
      '<p class="order-waybill-note">Chưa tạo vận đơn cho đơn hàng này.</p>' +
      autoShipToggle +
      '<p class="feedback waybill-feedback" data-waybill-feedback="' + escapeHtml(order.id) + '" role="alert" hidden></p>' +
    '</div>';
  }
  const cs = order.carrierShipment || {};
  const carrierId = cs.carrierId || "viettel";
  const rawSt = cs.status || "created";
  const stLabel = carrierShipmentLabels[rawSt] || rawSt;
  const portalUrl = carrierId === "viettel"
    ? "https://viettelpost.vn/tra-cuu-hanh-trinh-don/?orderNumber=" + encodeURIComponent(order.trackingNumber)
    : (carrierId === "jt" ? "https://jtexpress.vn/track?billcode=" + encodeURIComponent(order.trackingNumber) : "https://spx.vn/track?billcode=" + encodeURIComponent(order.trackingNumber));
  const safeLabelUrl = (() => {
    if (typeof cs.labelUrl !== "string" || !cs.labelUrl.trim()) return "";
    try {
      const parsed = new URL(cs.labelUrl.trim());
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return "";
      return parsed.href;
    } catch { return ""; }
  })();
  return '<div class="order-shipping-fulfillment order-modal-card">' +
    '<div class="order-card-head"><strong>Vận đơn · ' + escapeHtml(cs.carrierId || order.shippingCarrierName || "Hãng") + '</strong><span class="status-pill status-' + escapeHtml(rawSt) + '">' + escapeHtml(stLabel) + '</span></div>' +
    '<div class="order-waybill-row"><code class="order-waybill-code">' + escapeHtml(order.trackingNumber) + '</code>' +
      '<div class="order-waybill-links">' +
        '<button type="button" class="plain-button order-waybill-link" data-sync-carrier-tracking="' + escapeHtml(order.id) + '">↻ Đồng bộ</button>' +
        '<a href="' + portalUrl + '" target="_blank" rel="noopener noreferrer" class="plain-button order-waybill-link">Tra cứu ↗</a>' +
        (safeLabelUrl ? '<a href="' + escapeHtml(safeLabelUrl) + '" target="_blank" rel="noopener noreferrer" class="plain-button order-waybill-link">In nhãn</a>' : "") +
      '</div>' +
    '</div>' +
    '<p class="feedback waybill-feedback" data-waybill-feedback="' + escapeHtml(order.id) + '" role="alert" hidden></p>' +
  '</div>';
}

function canEditShipping(order) {
  return can("orders.write") && order.status === "pending" && order.paymentStatus !== "paid" && !(Number(order.receivedVnd) > 0)
    && !(["vnpay", "momo", "zalopay"].includes(order.paymentMethod) && (order.paymentProvider || order.paymentAttemptStatus));
}

function orderPaymentControl(order) {
  const paymentLabel = order.paymentStatus === "paid" ? "Đã thanh toán" : Number(order.receivedVnd) > 0 ? "Đã thu một phần" : "Chưa thanh toán";
  if (["vnpay", "momo", "zalopay"].includes(order.paymentMethod)) return `<div class="order-payment-readonly"><span>Thanh toán</span><strong>${paymentLabel}</strong><small>Trạng thái được cập nhật tự động từ cổng thanh toán.</small></div>`;
  if (!can("payments.write") || order.paymentStatus === "paid" || ["cancelled", "completed"].includes(order.status)) return `<div class="order-payment-readonly"><span>Thanh toán</span><strong>${paymentLabel}</strong><small>${order.paymentStatus === "paid" ? "Đã ghi nhận thu tiền." : "Trạng thái hiện tại của đơn hàng."}</small></div>`;
  return `<label>Thanh toán<select name="paymentStatus" ${order.paymentMethod === "cod" ? "disabled" : ""}><option value="pending">Chưa thanh toán</option><option value="paid">Đã thanh toán</option></select><span class="help-text" data-payment-guidance>${order.paymentMethod === "cod" ? "Chỉ ghi nhận thu tiền khi hoàn tất giao hàng." : "Chỉ xác nhận khi đã đối soát và nhận đủ tiền."}</span></label>`;
}

function changeOrderControl(event){
  if (!event.target.matches('select[name="status"]')) return;
  const form = event.target.closest("[data-order-form]");
  const order = state.orders.find((entry) => entry.id === form.dataset.orderForm);
  const paymentField = form.elements.paymentStatus;
  if (order?.paymentMethod === "cod" && paymentField) {
    paymentField.disabled = event.target.value !== "completed";
    if (paymentField.disabled) {
      paymentField.value = "pending";
      if (paymentField.options) [...paymentField.options].forEach(o => o.selected = (o.value === "pending"));
      const guidance = form.querySelector("[data-payment-guidance]");
      if (guidance) guidance.textContent = "Chỉ ghi nhận thu tiền khi hoàn tất giao hàng.";
    } else {
      paymentField.value = "paid";
      if (paymentField.options) [...paymentField.options].forEach(o => o.selected = (o.value === "paid"));
      const guidance = form.querySelector("[data-payment-guidance]");
      if (guidance) guidance.textContent = "Đã tự động xác nhận thu đủ tiền COD khi hoàn tất đơn hàng.";
    }
  }
}
async function startOrderReturn(id){const order=state.orders.find(o=>o.id===id);if(!can('orders.write')||!order||!['shipped','completed'].includes(order.status))return;closeOrderProcessing();try{await window.GAERUAfterSales.createReturn(order);}catch(error){showGlobal(error.message,true);}}
function closeOrderProcessing(){
 const dialog=document.getElementById('order-processing-dialog');
 if(!dialog)return;
 const notices=dialog.querySelector?.('.gaeru-action-notices');
 if(notices&&document.body)document.body.append(notices);
 if(typeof dialog.close==='function')dialog.close();else dialog.removeAttribute('open');
 dialog.remove();
}
function openOrderProcessing(id,opener){
 const order=state.orders.find(o=>o.id===id),body=document.getElementById('order-body-'+id);if(!order||!body)return;
 if(order.returnStatus==='returned'||order.returnedAt)return showGlobal('Đơn đã hoàn trả xong; không thể xử lý lại.',true);
 closeOrderProcessing();const dialog=document.createElement('dialog');dialog.id='order-processing-dialog';dialog.className='order-processing-dialog order-modal-compact';dialog.setAttribute('aria-labelledby','order-processing-title');
 const fulfillmentSteps = [
   { key: 'confirmed', label: '1. Xác nhận' },
   { key: 'processing', label: '2. Chuẩn bị & Vận đơn' },
   { key: 'shipped', label: '3. Đang giao' },
   { key: 'completed', label: '4. Hoàn thành' }
 ];
 let currentStep = -1;
 if (order.status === 'pending' || order.status === 'confirmed') currentStep = 0;
 else if (order.status === 'processing') currentStep = 1;
 else if (order.status === 'shipped') currentStep = 2;
 else if (order.status === 'completed') currentStep = 3;
 const stepsHtml = fulfillmentSteps.map((step, index) => {
   let cls = '';
   if (order.status === 'completed') {
     cls = 'done' + (index === 3 ? ' current' : '');
   } else if (currentStep >= 0) {
     if (index === currentStep) cls = 'current';
     else if (index < currentStep) cls = 'done';
   }
   return '<li class="' + cls + '">' + escapeHtml(step.label) + '</li>';
 }).join('');

 const cs = order.carrierShipment || {};
 const rawSt = cs.status || 'created';
 const effectiveDeliverySource = cs.deliveredAtSource || order.deliveredAtSource || '';
 const hasUnverifiedDeliveryClock = rawSt === 'delivered' && (!effectiveDeliverySource || effectiveDeliverySource === 'sync_fallback' || effectiveDeliverySource === 'legacy_inferred');
 const moreItems = [];
 if (order.trackingNumber && can('orders.write') && !['delivered', 'returned', 'cancelled'].includes(rawSt)) {
   moreItems.push('<button type="button" data-confirm-carrier-delivered="' + escapeHtml(order.id) + '">Đối chiếu hãng: Đã giao</button>');
 } else if (order.trackingNumber && can('orders.write') && hasUnverifiedDeliveryClock) {
   moreItems.push('<button type="button" data-confirm-carrier-delivered="' + escapeHtml(order.id) + '" data-upgrade-delivery-clock="true">Bổ sung giờ giao xác minh</button>');
 }
 if (order.trackingNumber && can('orders.write') && rawSt === 'cancel_reconciliation_required') {
   moreItems.push('<button type="button" data-confirm-carrier-cancelled="' + escapeHtml(order.id) + '">Đối chiếu hãng: Đã hủy</button>');
 }
 if (order.trackingNumber && can('orders.write') && !['completed', 'cancelled'].includes(order.status) && rawSt !== 'delivered') {
   moreItems.push('<button type="button" class="is-danger" data-cancel-waybill="' + escapeHtml(order.id) + '">Hủy mã vận đơn hãng</button>');
 }
 if (can('orders.write') && order.status === 'completed' && order.returnStatus !== 'open') {
   moreItems.push('<button type="button" data-return-order="' + escapeHtml(order.id) + '">Ghi nhận hoàn trả hàng</button>');
 }
 if (can('orders.permanent_delete')) {
   moreItems.push('<button type="button" class="is-danger" data-permanent-delete-order="' + escapeHtml(order.id) + '">Xóa vĩnh viễn đơn hàng</button>');
 }
 const moreMenuHtml = moreItems.length
   ? '<details class="order-more-menu"><summary class="secondary-button order-modal-icon-btn" title="Tác vụ khác" aria-label="Tác vụ khác">⋯</summary><div class="order-more-popover">' + moreItems.join('') + '</div></details>'
   : '';
 const orderTimeText = order.createdAt ? new Date(order.createdAt).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' }) : '';

 dialog.innerHTML =
   '<header class="order-modal-header">' +
     '<div class="order-modal-title-group">' +
       '<div class="order-modal-title-row">' +
         '<h2 id="order-processing-title">' + escapeHtml(order.orderNumber) + '</h2>' +
         '<span class="status-pill status-' + escapeHtml(order.status) + '">' + escapeHtml(labels[order.status] || order.status) + '</span>' +
       '</div>' +
       (orderTimeText ? '<p class="order-modal-sub">' + escapeHtml(orderTimeText) + '</p>' : '') +
     '</div>' +
     '<div class="order-dialog-header-actions">' +
       '<button type="button" class="secondary-button order-modal-print-btn" data-modal-print="invoice" title="In phiếu đơn hàng">In phiếu</button>' +
       '<button type="button" class="secondary-button order-modal-print-btn" data-modal-print="label" title="In tem giao hàng">In tem</button>' +
       moreMenuHtml +
       '<button type="button" class="secondary-button order-modal-icon-btn" data-close-order aria-label="Đóng xử lý đơn">×</button>' +
     '</div>' +
   '</header>' +
   '<ol class="order-process-steps">' + stepsHtml + '</ol>' +
   '<div class="order-processing-content">' + body.innerHTML + '</div>' +
   '<footer class="order-dialog-footer" data-order-footer></footer>';

 const contentEl = dialog.querySelector('.order-processing-content');
 if (order.status === 'completed') {
   const banner = document.createElement('div');
   banner.className = 'order-status-strip is-success';
   const isUnverifiedClock = ['sync_fallback', 'legacy_inferred'].includes(effectiveDeliverySource);
   const verifiedAtVal = cs.deliveredAt || order.deliveredAt;
   const deliveredClock = isUnverifiedClock
     ? ' · ⚠️ Chưa xác minh giờ giao từ hãng'
     : (verifiedAtVal ? (' · Giao lúc ' + new Date(verifiedAtVal).toLocaleString('vi-VN')) : '');
   banner.innerHTML = '✅ <strong>Hoàn thành</strong> — Đơn hàng đã nghiệm thu hoàn tất' + escapeHtml(deliveredClock) + '.';
   contentEl.prepend(banner);
 } else if (order.status === 'shipped') {
   const banner = document.createElement('div');
   banner.className = 'order-status-strip is-info';
   banner.innerHTML = '🚚 <strong>Đang giao hàng</strong> — Hệ thống tự hoàn tất khi hãng vận chuyển xác nhận giao thành công.';
   contentEl.prepend(banner);
 }
 if (order.reviewReason) {
   const callout = document.createElement('div');
   callout.className = 'order-review-callout';
   callout.innerHTML = '<div><strong>⚠️ Chờ xác minh SĐT (' + escapeHtml(order.phone) + '):</strong> ' + escapeHtml(reviewReasonLabels[order.reviewReason] || order.reviewReason) + '</div>' +
     (can('orders.write') ? '<form data-inline-review-form="' + escapeHtml(order.id) + '" class="order-inline-review-form"><input name="resolution" required minlength="5" maxlength="1000" placeholder="Ghi kết quả gọi xác nhận…"><button type="submit" class="primary-button">Đã gọi xác nhận</button></form><p role="alert" data-inline-review-feedback class="order-inline-review-err"></p>' : '');
   contentEl.prepend(callout);
 }

 const statusSelect = dialog.querySelector('select[name="status"]');
 let nextOptions = [];
 if (statusSelect) {
   nextOptions = [...statusSelect.options].filter(option => option.value !== order.status);
   const choices = document.createElement('fieldset');
   choices.className = 'order-status-buttons';
   choices.innerHTML = '<legend>Đổi trạng thái thủ công</legend>' + nextOptions.map(option => '<button type="button" class="secondary-button" data-status-choice="' + escapeHtml(option.value) + '" aria-pressed="' + (option.value === statusSelect.value) + '" ' + (statusSelect.disabled ? 'disabled' : '') + '>' + escapeHtml(option.textContent) + '</button>').join('');
   choices.hidden = choices.querySelectorAll('button').length === 0;
   statusSelect.closest('label').hidden = true;
   statusSelect.closest('label').after(choices);
   choices.addEventListener('click', event => {
     const button = event.target.closest('[data-status-choice]');
     if (!button || statusSelect.closest('form').dataset.saving) return;
     statusSelect.value = button.dataset.statusChoice;
     if (statusSelect.options) [...statusSelect.options].forEach(o => o.selected = (o.value === button.dataset.statusChoice));
     const changeEv = typeof Event === 'function' ? new Event('change', { bubbles: true }) : (typeof window !== 'undefined' && window.Event ? new window.Event('change', { bubbles: true }) : null);
     if (changeEv) statusSelect.dispatchEvent(changeEv);
     choices.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
   });
 }

 // Build minimal 1–2 button Action Footer tailored to exact order state
 const footerEl = dialog.querySelector('[data-order-footer]');
 const leftActions = [];
 const rightActions = [];
 const canWrite = can('orders.write');
 const canCancel = canWrite && nextOptions.some(o => o.value === 'cancelled');
 const hasNext = v => nextOptions.some(o => o.value === v);

 if (canCancel) {
   leftActions.push('<button type="button" class="plain-button order-footer-cancel" data-quick-advance="cancelled">Hủy đơn</button>');
 } else if (canWrite && order.status === 'completed' && order.returnStatus !== 'open') {
   leftActions.push('<button type="button" class="secondary-button" data-return-order="' + escapeHtml(order.id) + '">Ghi nhận hoàn trả</button>');
 } else if (canWrite && order.status === 'cancelled' && !orderRestoreReason(order)) {
   leftActions.push('<button type="button" class="secondary-button" data-modal-restore="' + escapeHtml(order.id) + '">Khôi phục đơn</button>');
 }

 if (canWrite && order.status === 'pending') {
   if (!order.trackingNumber) {
     const missingShipFee = order.shippingFeeVnd == null || order.totalVnd == null;
     rightActions.push('<button type="button" class="secondary-button" data-create-carrier-waybill="' + escapeHtml(order.id) + '"' + (missingShipFee ? ' disabled title="Vui lòng chốt phí giao hàng và tổng đơn trước khi tạo vận đơn"' : '') + '>Tạo vận đơn</button>');
   }
   const nextStep = hasNext('processing') ? 'processing' : (hasNext('confirmed') ? 'confirmed' : '');
   if (nextStep) {
     rightActions.push('<button type="button" class="primary-button" data-quick-advance="' + nextStep + '">✓ Xác nhận &amp; Chuẩn bị</button>');
   }
 } else if (canWrite && ['confirmed', 'processing'].includes(order.status)) {
   if (!order.trackingNumber) {
     if (hasNext('shipped')) {
       rightActions.push('<button type="button" class="secondary-button" data-quick-advance="shipped">Chuyển Đang giao</button>');
     }
     rightActions.push('<button type="button" class="primary-button" data-create-carrier-waybill="' + escapeHtml(order.id) + '">🚚 Tạo vận đơn &amp; Giao</button>');
   } else if (hasNext('shipped')) {
     rightActions.push('<button type="button" class="primary-button" data-quick-advance="shipped">🚚 Đã bàn giao (Đang giao)</button>');
   }
 } else if (canWrite && order.status === 'shipped') {
   if (order.trackingNumber && hasUndeliveredActiveWaybill(order)) {
     rightActions.push('<button type="button" class="primary-button" data-sync-carrier-tracking="' + escapeHtml(order.id) + '">↻ Đồng bộ hành trình</button>');
   } else if (hasNext('completed')) {
     rightActions.push('<button type="button" class="primary-button" data-quick-advance="completed">✓ Hoàn thành đơn</button>');
   }
 }
 if (!rightActions.length) {
   rightActions.push('<button type="button" class="secondary-button" data-close-order>Đóng</button>');
 }
 footerEl.innerHTML = '<div class="order-footer-left">' + leftActions.join('') + '</div><div class="order-footer-right">' + rightActions.join('') + '</div>';

 // Auto-open advanced controls only if shipping fee is missing or manual transfer awaits payment confirmation
 const advToggle = dialog.querySelector('[data-toggle-advanced]');
 const advBody = dialog.querySelector('[data-advanced-body]');
 const setAdvOpen = (open) => {
   if (advBody) advBody.hidden = !open;
   if (advToggle) {
     advToggle.setAttribute('aria-expanded', String(Boolean(open)));
     advToggle.textContent = (open ? '▾ ' : '▸ ') + 'Tùy chỉnh nâng cao (Phí ship · Thanh toán · Trạng thái khác)';
   }
 };
 if (advBody && (order.shippingFeeVnd == null || (order.paymentMethod === 'bank_transfer' && order.paymentStatus !== 'paid' && !['cancelled', 'completed'].includes(order.status)))) {
   setAdvOpen(true);
 }

 dialog.addEventListener('click', event => {
   if (dialog.dataset.busy === 'true' || dialog.dataset.confirming === 'true') {
     if (event.target.closest('button')) { event.preventDefault(); event.stopImmediatePropagation(); }
     return;
   }
   const toggleAdv = event.target.closest('[data-toggle-advanced]');
   if (toggleAdv) { setAdvOpen(Boolean(advBody?.hidden)); return; }
   const printBtn = event.target.closest('[data-modal-print]');
   if (printBtn && typeof printOrderIds === 'function') { printOrderIds([order.id], printBtn.dataset.modalPrint, printBtn); return; }
   const restoreBtn = event.target.closest('[data-modal-restore]');
   if (restoreBtn) { closeOrderProcessing(); openOrderRestoration(restoreBtn.dataset.modalRestore); return; }
   const quickBtn = event.target.closest('[data-quick-advance]');
   if (quickBtn) {
     const targetStatus = quickBtn.dataset.quickAdvance;
     const form = dialog.querySelector('[data-order-form]');
     const sel = form?.querySelector('select[name="status"]');
     if (form && sel && !form.dataset.saving) {
       if (targetStatus !== 'cancelled' && order.shippingFeeVnd == null && form.elements.shippingFeeVnd && form.elements.shippingFeeVnd.value === '') {
         setAdvOpen(true);
         form.elements.shippingFeeVnd.focus();
         const fb = form.querySelector('[role="alert"]');
         if (fb) fb.textContent = 'Nhập phí giao hàng để chốt tổng đơn trước khi xác nhận.';
         showGlobal('Nhập phí giao hàng để chốt tổng đơn trước khi xác nhận.', true);
         return;
       }
       sel.value = targetStatus;
       if (sel.options) [...sel.options].forEach(o => { const m = o.value === targetStatus; o.selected = m; if (m) o.setAttribute('selected', ''); else o.removeAttribute('selected'); });
       const changeEv = typeof Event === 'function' ? new Event('change', { bubbles: true }) : (typeof window !== 'undefined' && window.Event ? new window.Event('change', { bubbles: true }) : null);
       if (changeEv) sel.dispatchEvent(changeEv);
       form.dataset.keepOpen = ['confirmed', 'processing'].includes(targetStatus) ? 'true' : 'false';
       form.dataset.quickTarget = targetStatus;
       form._activeTriggerBtn = quickBtn;
       if (typeof form.requestSubmit === 'function') form.requestSubmit();
       else form.dispatchEvent(new (window.Event || Event)('submit', { bubbles: true, cancelable: true }));
     }
     return;
   }
   const button = event.target.closest('[data-return-order]');
   if (button) startOrderReturn(button.dataset.returnOrder);
   const del = event.target.closest('[data-permanent-delete-order]');
   if (del) { closeOrderProcessing(); handleOrderPermanentDeleteUI(del.dataset.permanentDeleteOrder); }
 });
 dialog.addEventListener('submit', async event => {
   const reviewForm = event.target.closest('[data-inline-review-form]');
   if (!reviewForm) return;
   event.preventDefault();
   event.stopImmediatePropagation();
   if (dialog.dataset.busy === 'true') return;
   const btn = reviewForm.querySelector('button[type="submit"]');
   const fb = dialog.querySelector('[data-inline-review-feedback]');
   const unlock = lockOrderDialog(dialog, btn, 'Đang xác nhận…');
   if (fb) fb.textContent = '';
   try {
     await request('/api/gaeru_ceo/orders/' + encodeURIComponent(order.id) + '/review', { method: 'POST', body: JSON.stringify({ resolution: reviewForm.querySelector('[name="resolution"]').value.trim() }) });
     showGlobal('Đã ghi nhận kết quả gọi xác nhận cho đơn #' + order.orderNumber + '.');
     await loadOrders(state.orderPage);
     openOrderProcessing(order.id);
   } catch (err) {
     unlock();
     if (fb) fb.textContent = err.message || 'Chưa lưu được kết quả xác minh.';
     showGlobal(err.message || 'Chưa lưu được kết quả xác minh.', true);
   }
 }, true);
 dialog.addEventListener('submit', updateOrder);
 dialog.addEventListener('change', changeOrderControl);
 dialog.addEventListener('cancel', event => { if (dialog.dataset.busy === 'true' || dialog.querySelector('form[data-saving]')) event.preventDefault(); });
 dialog.querySelectorAll('[data-close-order]').forEach(btn => btn.addEventListener('click', () => { if (dialog.dataset.busy !== 'true') closeOrderProcessing(); }));
 dialog.addEventListener('click', event => { if (event.target === dialog && dialog.dataset.busy !== 'true' && !dialog.querySelector('form[data-saving]')) closeOrderProcessing(); });
 dialog.addEventListener('close', () => {
   const notices = dialog.querySelector?.('.gaeru-action-notices');
   if (notices && document.body) document.body.append(notices);
   dialog.remove();
   opener?.isConnected && opener.focus();
 });
 document.body.append(dialog);
 if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
}
function openBulkProcessing(){
 const orders=state.orders.filter(o=>state.selectedOrders.has(o.id));if(!orders.length)return;
 document.getElementById("order-bulk-dialog")?.remove();const dialog=document.createElement("dialog");dialog.id="order-bulk-dialog";dialog.className="order-processing-dialog";
 dialog.innerHTML='<header><h2>Xử lý '+orders.length+' đơn đã chọn</h2><button type="button" data-close-bulk class="secondary-button" aria-label="Đóng">×</button></header><form class="bulk-process-form"><label>Bước xử lý<select name="action"><option value="prepare">Bước 1 &amp; 2: Xác nhận &amp; Giao hàng</option><option value="ship">Bước 3: Bàn giao vận chuyển → Đang giao hàng</option><option value="complete">Bước 4: Hoàn thành (Nghiệm thu nhận phản hồi từ vận chuyển)</option><option value="cancel">Hủy đơn chưa giao → Đã hủy</option></select></label><p data-bulk-hint></p><div data-bulk-cod-callout hidden style="background:#fef2f2;border:1px solid #fecaca;color:#991b1b;padding:10px 12px;border-radius:10px;font-size:13px;"><span data-bulk-cod-msg></span></div><label data-bulk-money hidden><input type="checkbox" name="confirmReceived"> Tôi xác nhận đã thu đủ tiền mặt trực tiếp của các đơn COD nội bộ (không qua hãng thu hộ).</label><p>Toàn bộ đơn đã chọn phải đủ điều kiện cho cùng một bước. Nếu có đơn không hợp lệ, hệ thống giữ nguyên toàn bộ.</p><button type="submit" class="primary-button">Xác nhận xử lý</button><p role="alert"></p></form>';
 document.body.append(dialog);const form=dialog.querySelector("form"),actionEl=form.querySelector('[name="action"]'),confirmEl=form.querySelector('[name="confirmReceived"]'),hint=dialog.querySelector("[data-bulk-hint]"),codCallout=dialog.querySelector("[data-bulk-cod-callout]"),codMsg=dialog.querySelector("[data-bulk-cod-msg]");
 const getActionVal=()=>{const selOpt=actionEl.querySelector("option[selected]");return actionEl.value||selOpt?.getAttribute("value")||selOpt?.value||"prepare";};
 const refresh=()=>{
  if(form.dataset.saving)return;
  const actionVal=getActionVal();const target={confirm:"processing",prepare:"processing",ship:"shipped",complete:"completed",cancel:"cancelled"}[actionVal];
  const blockedUndelivered=target==="completed"?orders.filter(o=>hasUndeliveredActiveWaybill(o)):[];
  const eligible=orders.filter(o=>(orderTransitions[o.status]||[]).includes(target)&&(!["confirmed","processing"].includes(target)||o.shippingFeeVnd!=null)&&(target!=="cancelled"||o.paymentStatus!=="paid"&&!(Number(o.receivedVnd)>0)&&!isLiveVnpayAttempt(o))&&(target!=="completed"||(!hasUndeliveredActiveWaybill(o)&&(o.paymentStatus==="paid"||(can("payments.write")&&!["vnpay","momo","zalopay"].includes(o.paymentMethod))))));
  hint.textContent=eligible.length+"/"+orders.length+" đơn đủ điều kiện cho bước đã chọn.";
  if(target==="completed"&&blockedUndelivered.length>0){
   codCallout.hidden=false;
   codMsg.textContent="Không thể hoàn tất: "+blockedUndelivered.length+" đơn có vận đơn hãng chưa xác nhận Đã giao hàng.";
  }else{codCallout.hidden=true;codMsg.textContent="";}
  const needDirectCashConfirm=target==="completed"&&eligible.length===orders.length&&orders.some(o=>o.paymentStatus!=="paid");
  dialog.querySelector("[data-bulk-money]").hidden=!needDirectCashConfirm;
  confirmEl.required=needDirectCashConfirm;
  confirmEl.checked=false;
  form.querySelector("[type=submit]").disabled=eligible.length!==orders.length;
 };
 const common=orders.every(o=>o.status===orders[0].status)?orders[0].status:null;const next={pending:"prepare",confirmed:"prepare",processing:"ship",shipped:"complete"}[common];if(next){actionEl.value=next;const opts=[...actionEl.querySelectorAll("option")];opts.forEach(o=>o.removeAttribute("selected"));const opt=opts.find(o=>(o.getAttribute("value")||o.value)===next);if(opt){opt.selected=true;opt.setAttribute("selected","");}}actionEl.addEventListener("change",refresh);
 
 dialog.querySelector("[data-close-bulk]").addEventListener("click",()=>{if(!form.dataset.saving){if(typeof dialog.close==="function")dialog.close();dialog.remove();}});
 dialog.addEventListener("click",event=>{if(event.target===dialog&&!form.dataset.saving){if(typeof dialog.close==="function")dialog.close();dialog.remove();}});
 dialog.addEventListener("cancel",event=>{if(form.dataset.saving)event.preventDefault();});
 dialog.addEventListener("close",()=>dialog.remove());
 form.addEventListener("submit",async event=>{
  event.preventDefault();
  if(form.dataset.saving)return;
  const button=form.querySelector("[type=submit]"),feedback=form.querySelector("[role=alert]");
  if(button.disabled)return;
  form.dataset.saving="true";
  const unlock=lockOrderDialog(dialog,button,"Đang xử lý "+orders.length+" đơn…");
  feedback.textContent="";
  let saved=false;
  try{
   if(typeof markLocalOrderAction==='function'){orders.forEach(o=>{markLocalOrderAction(o.id);markLocalOrderAction(o.orderNumber);});}
   const result=await request("/api/gaeru_ceo/orders/bulk",{method:"POST",body:JSON.stringify({action:getActionVal(),confirmReceived:confirmEl.checked,orders:orders.map(o=>({id:o.id,expectedStatus:o.status,expectedPaymentStatus:o.paymentStatus,expectedTotalVnd:o.totalVnd}))})});
   saved=true;
   if(typeof dialog.close==="function")dialog.close();
   dialog.remove();
   if(typeof markLocalOrderAction==='function'){orders.forEach(o=>{markLocalOrderAction(o.id);markLocalOrderAction(o.orderNumber);});}
   document.querySelector("#order-filter").value=result.targetStatus;
   await Promise.all([loadOrders(1),loadSummary()]);
   showGlobal(result.message||("Đã xử lý thành công "+orders.length+" đơn hàng."));
  }catch(error){
   delete form.dataset.saving;
   unlock();
   if(saved)showGlobal("Đã lưu trạng thái nhưng chưa tải lại được danh sách. Nhấn Tải lại.",true);
   else { feedback.textContent=error.message; showGlobal(error.message,true); }
  }finally{
   delete form.dataset.saving;
  }
 });
 refresh();if(typeof dialog.showModal==="function")dialog.showModal();else dialog.setAttribute("open","");
}

function orderRestoreReason(order){
 if(order.returnStatus==='returned'||order.returnedAt)return 'Đơn đã hoàn trả xong; không xử lý lại.';
 if(!['cod','bank_transfer'].includes(order.paymentMethod))return 'Đơn cổng thanh toán cần tạo đơn và phiên thanh toán mới.';
 if(order.paymentStatus==='paid'||Number(order.receivedVnd)>0)return 'Đơn đã ghi nhận tiền; cần đối soát riêng trước.';
 return '';
}
function openOrderRestoration(id){
 const order=state.orders.find(o=>o.id===id);if(!order||order.status!=='cancelled'||!can('orders.write'))return;
 const blocked=orderRestoreReason(order);if(blocked)return showGlobal(blocked,true);
 document.getElementById('order-restoration-dialog')?.remove();
 const dialog=document.createElement('dialog');dialog.id='order-restoration-dialog';dialog.className='order-processing-dialog';dialog.setAttribute('aria-labelledby','order-restoration-title');
 dialog.innerHTML='<header><h2 id="order-restoration-title">Khôi phục '+escapeHtml(order.orderNumber)+'</h2><button type="button" class="secondary-button" data-close-restoration aria-label="Đóng khôi phục đơn">×</button></header><form><p>Đơn sẽ về Chờ xác nhận. Máy chủ kiểm tra lại tồn kho và voucher trước khi giữ hàng; không tự ghi nhận tiền hoặc gửi hàng.</p><label>Lý do khôi phục<textarea name="reason" required minlength="5" maxlength="1000"></textarea></label><label><input type="checkbox" name="confirmedUnpaid" required> Tôi đã đối chiếu chưa nhận tiền và khách vẫn muốn tiếp tục đơn hàng.</label><button type="submit" class="primary-button">Kiểm tra & khôi phục đơn</button><p role="alert"></p></form>';
 document.body.append(dialog);const form=dialog.querySelector('form'),requestKey=crypto.randomUUID();
 dialog.querySelector('[data-close-restoration]').addEventListener('click',()=>{if(!form.dataset.saving){dialog.close();dialog.remove();}});dialog.addEventListener('click',event=>{if(event.target===dialog&&!form.dataset.saving){dialog.close();dialog.remove();}});
 dialog.addEventListener('cancel',event=>{if(form.dataset.saving)event.preventDefault();});
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(form.dataset.saving)return;
  const button=form.querySelector('[type=submit]'),feedback=form.querySelector('[role=alert]');
  form.dataset.saving='true';
  const unlock=lockOrderDialog(dialog,button,'Đang kiểm tra & khôi phục…');
  feedback.textContent='';
  let saved=false;
  try{
   if(typeof markLocalOrderAction==='function'){markLocalOrderAction(order.id);markLocalOrderAction(order.orderNumber);}
   const result=await request('/api/gaeru_ceo/orders/'+encodeURIComponent(order.id)+'/restore',{method:'POST',body:JSON.stringify({version:order.version,requestKey,reason:form.elements.reason.value,confirmedUnpaid:form.elements.confirmedUnpaid.checked})});
   saved=true;
   dialog.close();dialog.remove();
   if(typeof markLocalOrderAction==='function'){markLocalOrderAction(order.id);markLocalOrderAction(order.orderNumber);}
   document.querySelector('#order-filter').value='pending';
   await Promise.all([loadOrders(1),loadSummary()]);
   showGlobal(result.message||('Đã khôi phục đơn #'+order.orderNumber+' về Chờ xác nhận.'));
  }catch(error){
   unlock();
   if(saved)showGlobal('Đã khôi phục nhưng chưa tải lại danh sách. Nhấn Tải lại.',true);
   else { feedback.textContent=error.message; showGlobal(error.message,true); }
  }finally{
   delete form.dataset.saving;
  }
 });
 dialog.showModal();form.elements.reason.focus();
}

function renderOrders() {
  const root = document.querySelector("#order-list");
  const pagination = document.querySelector("#order-pagination");
  pagination.hidden = state.orderPagination.pageCount <= 1;
  document.querySelector("#previous-orders").disabled = state.orderPagination.page <= 1;
  document.querySelector("#next-orders").disabled = state.orderPagination.page >= state.orderPagination.pageCount;
  document.querySelector("#order-page-label").textContent =
    `${state.orderPagination.total} đơn · Trang ${state.orderPagination.page} / ${Math.max(1, state.orderPagination.pageCount)}`;
  document.querySelector("#order-list-status").textContent = `${state.orderPagination.total} đơn hàng${state.orderPagination.pageCount > 1 ? ` · Trang ${state.orderPagination.page} / ${state.orderPagination.pageCount}` : ""}`;
  if (!state.orders.length) {
    root.innerHTML = '<div class="empty-message"><strong>Không có đơn hàng phù hợp.</strong><p>Thử tìm theo mã đơn, tên, email, số điện thoại hoặc xóa bộ lọc.</p></div>';
    updateOrderSelection();
    return;
  }
  root.innerHTML = state.orders.map((order) => {
    const orderDate = new Date(order.createdAt).toLocaleString("vi-VN");
    const returned=order.returnStatus==='returned'||Boolean(order.returnedAt);
    const allowed = can("orders.write")&&!returned ? (orderTransitions[order.status] || []).filter((status) => (status !== "cancelled" || (order.paymentStatus !== "paid" && !(Number(order.receivedVnd) > 0) && !isLiveVnpayAttempt(order)))
      && (status !== "completed" || order.paymentStatus === "paid" || (can("payments.write") && !["vnpay", "momo", "zalopay"].includes(order.paymentMethod)))) : [];
    const optionMarkup = [order.status, ...allowed].map((key) => `<option value="${escapeHtml(key)}">${escapeHtml(labels[key] || key)}</option>`).join("");
    const paymentStatus = order.paymentStatus === "paid" ? "Đã thanh toán" : Number(order.receivedVnd) > 0 ? "Đã thu một phần" : "Chưa thanh toán";
    const gatewayName = { vnpay: "VNPAY", momo: "MoMo", zalopay: "ZaloPay" }[order.paymentProvider || order.paymentMethod] || "cổng thanh toán";
    const paymentNote = ["vnpay", "momo", "zalopay"].includes(order.paymentProvider) ? (order.paymentAttemptStatus === "pending" && !isLiveVnpayAttempt(order) ? `Phiên thanh toán ${gatewayName} đã hết hạn; kiểm tra đối soát trước khi xử lý đơn.` : order.paymentAttemptStatus === "pending" ? `Đang chờ ${gatewayName} xác nhận giao dịch.` : order.paymentAttemptStatus === "failed" ? `Giao dịch ${gatewayName} chưa thành công; khách có thể cần đặt lại đơn.` : paymentAttemptLabels[order.paymentAttemptStatus]) : "";
    const reconcileErrorWarning = order.paymentStatusCheckError === "PAYMENT_QUERY_REFUNDED"
      ? "⚠️ Giao dịch MoMo đã phát sinh hoàn tiền trên cổng; cần đối soát thủ công trên MoMo Business."
      : (order.paymentStatusCheckError && !["PAYMENT_QUERY_UNRESOLVED", "PAYMENT_SESSION_EXPIRED"].includes(order.paymentStatusCheckError) && order.paymentStatus !== "paid"
        ? `Cảnh báo đối soát tự động ${gatewayName}: ${order.paymentStatusCheckError}.`
        : "");
    const latePaymentWarning = order.status === "cancelled" && order.paymentStatus === "paid"
      ? (order.paymentMethod === "momo"
        ? "Đơn đã hủy nhưng đã nhận tiền MoMo; chủ doanh nghiệp có thể gửi lệnh hoàn tiền tại mục Vận chuyển & Thanh toán → Hoàn tiền qua API MoMo hoặc đối chiếu trên M4B Portal."
        : "Đơn đã hủy nhưng đã nhận tiền; cần đối soát/hoàn tiền thủ công trong merchant portal.")
      : "";
    const phone = String(order.phone || "").replace(/[^+0-9]/g, "");
    const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
    const lockNote = order.paymentStatus === "paid" ? "Phí giao hàng và thanh toán đã được chốt. Đơn đã thanh toán cần xử lý hoàn tiền trước khi hủy."
      : Number(order.receivedVnd) > 0 ? "Đơn đã thu một phần tiền. Không thể thay đổi phí giao hàng hoặc hủy đơn khi chưa xử lý khoản tiền đã thu."
      : isLiveVnpayAttempt(order) ? `Phiên ${gatewayName} đang chờ xác nhận hoặc đối soát. Chỉ có thể hủy sau khi phiên thanh toán hết hạn/ngã ngũ.`
        : "";
    const submitDisabled = !allowed.length && !canEditShipping(order) && (!orderPaymentControl(order).includes('name="paymentStatus"'));
    const voucherDiscount = Math.max(0, Number(order.voucherDiscountVnd) || 0);
    const bundleDiscount = Math.max(0, Number(order.bundleDiscountVnd) || 0);
    const loyaltyDiscount = Math.max(0, Number(order.loyaltyDiscountVnd) || 0);
    const totalDiscount = Math.max(0, Number(order.discountVnd) || 0);
    const otherDiscount = Math.max(0, totalDiscount - (voucherDiscount + bundleDiscount + loyaltyDiscount));
    const discountRowsHtml = [
      voucherDiscount > 0 ? `<div><dt>${order.voucherCode ? `Voucher ${escapeHtml(order.voucherCode)}` : "Voucher"}</dt><dd>−${formatPrice(voucherDiscount)}</dd></div>` : "",
      bundleDiscount > 0 ? `<div><dt>Ưu đãi Combo</dt><dd>−${formatPrice(bundleDiscount)}</dd></div>` : "",
      loyaltyDiscount > 0 ? `<div><dt>GAERU Xu</dt><dd>−${formatPrice(loyaltyDiscount)}</dd></div>` : "",
      otherDiscount > 0 ? `<div><dt>${order.voucherCode && !voucherDiscount ? `Voucher ${escapeHtml(order.voucherCode)}` : "Giảm giá khác"}</dt><dd>−${formatPrice(otherDiscount)}</dd></div>` : ""
    ].join("");
    return `<article class="order-card" data-order-detail="${escapeHtml(order.id)}">
      <div class="order-card-summary order-table-row"><label class="order-select-cell"><input type="checkbox" data-select-order="${escapeHtml(order.id)}" aria-label="Chọn đơn ${escapeHtml(order.orderNumber)}" ${state.selectedOrders.has(order.id) ? "checked" : ""}></label><span class="order-cell"><strong>${escapeHtml(order.orderNumber)}</strong><small>${escapeHtml(orderDate)}</small></span><span class="order-cell"><strong>${escapeHtml(order.customerName)}</strong><small>${escapeHtml(order.phone)}</small></span><span class="order-cell"><strong>${itemCount} sản phẩm</strong><small>${escapeHtml(order.items.map(i => i.productName + ' · ' + i.variantName).join(', '))}</small></span><span class="order-cell"><span class="status-pill status-${escapeHtml(order.status)}">${returned?"Đã hoàn trả":escapeHtml(labels[order.status] || order.status)}</span>${order.reviewReason ? `<span class="status-pill status-warning" style="background:#fff3cd;color:#856404;border:1px solid #ffeeba;margin-top:4px;display:inline-block;font-size:11px" title="${escapeHtml(reviewReasonLabels[order.reviewReason] || 'Cần gọi xác nhận qua điện thoại')}">⚠️ Chờ xác minh SĐT</span>` : ''}</span><span class="order-cell"><strong title="${escapeHtml(labels[order.paymentMethod] || order.paymentMethod)}">${escapeHtml(order.paymentMethod==="cod"?"COD":labels[order.paymentMethod] || order.paymentMethod)}</strong><small>${paymentStatus}</small>${order.shippingCarrierName ? `<small>Vận chuyển: ${escapeHtml(order.shippingCarrierName)}</small>` : ""}</span><span class="order-cell order-amount"><strong>${order.totalVnd == null ? "Chưa chốt tổng" : formatPrice(order.totalVnd)}</strong></span><span class="order-cell order-action-cell">${returned ? '<span class="status-pill">Đã hoàn trả</span>' : `<button type="button" class="${order.status === "pending" ? "primary-button" : "secondary-button"} order-process-button" data-process-order="${escapeHtml(order.id)}" aria-haspopup="dialog" aria-controls="order-processing-dialog">Xử lý</button>`}${can("orders.write") && order.status==="completed"&&!returned&&order.returnStatus!=="open" ? `<button type="button" class="secondary-button order-return-button" data-return-order="${escapeHtml(order.id)}">Hoàn trả</button>` : ""}${can("orders.write")&&order.status==="cancelled"&&!returned ? `<button type="button" class="secondary-button order-restore-button" style="white-space:nowrap" data-restore-order="${escapeHtml(order.id)}" ${orderRestoreReason(order)?"disabled":""}>Khôi phục xử lý</button>${orderRestoreReason(order)?`<small>${escapeHtml(orderRestoreReason(order))}</small>`:""}`:""}</span></div>
      <div class="order-card-body" id="order-body-${escapeHtml(order.id)}" hidden>
        <div class="order-modal-grid">
          <div class="order-modal-col-left">
            <div class="order-modal-card order-customer-box">
              <div class="order-card-head"><strong>Khách hàng &amp; Giao nhận</strong></div>
              <p class="order-customer-primary"><strong>${escapeHtml(order.customerName)}</strong> · <a href="tel:${escapeHtml(phone)}">${escapeHtml(order.phone)}</a>${order.email ? ` · <a href="mailto:${escapeHtml(order.email)}">${escapeHtml(order.email)}</a>` : ""}</p>
              <p class="order-customer-address">${escapeHtml(order.address)}, ${escapeHtml(order.city)}</p>
              ${order.note ? `<p class="order-customer-note">Ghi chú: ${escapeHtml(order.note)}</p>` : ""}
            </div>
            <div class="order-modal-card order-items-box">
              <div class="order-card-head"><strong>Sản phẩm (${itemCount})</strong></div>
              <div class="order-lines">${order.items.map((item) => `<div class="order-line"><span><strong>${escapeHtml(item.productName)}</strong> · ${escapeHtml(item.variantName)} × ${item.quantity}<small>SKU ${escapeHtml(item.sku || "—")}</small></span><strong>${formatPrice(item.lineTotalVnd)}</strong></div>`).join("")}</div>
            </div>
          </div>
          <div class="order-modal-col-right">
            <div class="order-modal-card order-summary-box">
              <div class="order-card-head"><strong>Thanh toán · ${escapeHtml(order.paymentMethod === "cod" ? "COD" : (labels[order.paymentMethod] || order.paymentMethod))}</strong><span class="status-pill ${order.paymentStatus === "paid" ? "status-completed" : "status-pending"}">${escapeHtml(paymentStatus)}</span></div>
              <dl class="order-totals"><div><dt>Tạm tính</dt><dd>${formatPrice(order.subtotalVnd)}</dd></div>${discountRowsHtml}<div><dt>Phí giao hàng</dt><dd>${order.shippingFeeVnd == null ? "Chưa chốt" : formatPrice(order.shippingFeeVnd)}</dd></div>${Number(order.receivedVnd) > 0 ? `<div><dt>Đã thu</dt><dd>${formatPrice(order.receivedVnd)}</dd></div><div><dt>Còn phải thu</dt><dd>${formatPrice(order.outstandingVnd ?? Math.max(0, order.totalVnd - order.receivedVnd))}</dd></div>` : ""}<div class="order-totals-grand"><dt>Tổng cộng</dt><dd>${order.totalVnd == null ? "Chưa chốt tổng" : formatPrice(order.totalVnd)}</dd></div></dl>
              ${paymentNote ? `<p class="help-text order-inline-note">${escapeHtml(paymentNote)}</p>` : ""}
              ${reconcileErrorWarning ? `<p class="feedback order-inline-note">${escapeHtml(reconcileErrorWarning)}</p>` : ""}
              ${latePaymentWarning ? `<p class="feedback order-inline-note">${escapeHtml(latePaymentWarning)}</p>` : ""}
              ${lockNote ? `<p class="help-text order-inline-note">${lockNote}</p>` : ""}
            </div>
            ${typeof renderOrderWaybillCard === "function" ? renderOrderWaybillCard(order) : ""}
            <div class="order-advanced-controls">
              <button type="button" class="order-advanced-toggle" data-toggle-advanced aria-expanded="false">▸ Tùy chỉnh nâng cao (Phí ship · Thanh toán · Trạng thái khác)</button>
              <div class="order-advanced-body" data-advanced-body hidden>
              <form class="order-controls" data-order-form="${escapeHtml(order.id)}">
                <label>Trạng thái đơn<select name="status" ${allowed.length ? "" : "disabled"}>${optionMarkup}</select></label>
                <label>Phí giao hàng (₫)<input name="shippingFeeVnd" type="number" min="0" max="1000000000" step="1" inputmode="numeric" value="${order.shippingFeeVnd ?? ""}" placeholder="Nhập để chốt tổng" ${canEditShipping(order) ? "" : "disabled"}></label>
                ${orderPaymentControl(order)}
                ${['completed', 'cancelled'].includes(order.status) ? '' : `<button class="secondary-button" type="submit" ${submitDisabled ? "disabled" : ""}>Lưu tùy chỉnh</button>`}
                <p class="feedback order-feedback" role="alert"></p>
              </form>
              </div>
            </div>
          </div>
        </div>
      </div></article>`;
  }).join("");
  updateOrderSelection();
}

async function updateOrder(event) {
  event.preventDefault();
  const form = event.target.closest("[data-order-form]");
  if (!form) return;
  const dialog = form.closest("dialog");
  const submitButton = form.querySelector('button[type="submit"]');
  const activeButton = form._activeTriggerBtn || submitButton;
  form._activeTriggerBtn = null;
  if (form.dataset.saving || dialog?.dataset.busy === "true" || dialog?.dataset.confirming === "true") return;
  const order = state.orders.find((entry) => entry.id === form.dataset.orderForm);
  if (!order) return;
  const quickTarget = form.dataset.quickTarget || "";
  delete form.dataset.quickTarget;
  let cancelActiveWaybill = false;
  if ((quickTarget || form.elements.status.value) === "cancelled" && order.status !== "cancelled") {
    if (dialog) dialog.dataset.confirming = "true";
    try {
      if (hasUndeliveredActiveWaybill(order)) {
        const ok = window.GAERUNotify?.confirm
          ? await window.GAERUNotify.confirm(`Đơn hàng #${order.orderNumber} đang có mã vận đơn hoạt động tại hãng (${order.trackingNumber || ''}). Bạn có muốn tự động hủy mã vận đơn trên hãng và hủy đơn hàng ngay lập tức không?`, { danger: true, title: 'Hủy đơn & Hủy vận đơn hãng', confirmText: 'Hủy vận đơn và Đơn hàng' })
          : false;
        if (!ok) return;
        cancelActiveWaybill = true;
      } else {
        const ok = window.GAERUNotify?.confirm
          ? await window.GAERUNotify.confirm(`Hủy đơn ${order.orderNumber}? Số lượng sản phẩm trong đơn sẽ được hoàn lại vào tồn kho. Muốn khôi phục phải kiểm tra lại kho và thanh toán.`, { danger: true, confirmText: 'Hủy đơn hàng' })
          : false;
        if (!ok) return;
      }
    } finally {
      if (dialog) delete dialog.dataset.confirming;
    }
  }
  const feedback = form.querySelector('[role="alert"]');
  let targetStatus = quickTarget || form.elements.status.value;
  const paymentField = form.elements.paymentStatus;
  if (order.paymentMethod === "cod" && paymentField?.value === "paid") {
    if (order.status === "shipped" && targetStatus !== "completed") {
      targetStatus = "completed";
      form.elements.status.value = "completed";
      if (form.elements.status.options) [...form.elements.status.options].forEach(o => o.selected = (o.value === "completed"));
    }
  }
  const paymentChanged = paymentField && !paymentField.disabled && paymentField.value !== order.paymentStatus;
  const requestedPayment = paymentChanged ? paymentField.value : undefined;
  const shippingField = form.elements.shippingFeeVnd;
  const shippingFee = shippingField && !shippingField.disabled && shippingField.value !== "" ? Number(shippingField.value) : undefined;
  const busyLabels = {
    confirmed: "Đang xác nhận…",
    processing: "Đang xác nhận…",
    shipped: "Đang chuyển Đang giao…",
    completed: "Đang hoàn tất…",
    cancelled: "Đang hủy đơn…"
  };
  const busyLabel = targetStatus !== order.status ? (busyLabels[targetStatus] || "Đang cập nhật…") : "Đang lưu tùy chỉnh…";
  form.dataset.saving = "true";
  const unlock = lockOrderDialog(dialog, activeButton, busyLabel);
  if (submitButton && submitButton !== activeButton) setButtonBusy(submitButton, true, busyLabel);
  if (feedback) feedback.textContent = "";
  const payload = {};
  if (cancelActiveWaybill) payload.cancelActiveWaybill = true;
  let saved = false;
  if (targetStatus !== order.status) payload.status = targetStatus;
  if (paymentChanged) payload.paymentStatus = requestedPayment;
  if (targetStatus === "completed" && order.paymentMethod === "cod" && can("payments.write")) {
    payload.confirmReceived = true;
    payload.paymentStatus = "paid";
    if (paymentField) {
      paymentField.value = "paid";
      if (paymentField.options) [...paymentField.options].forEach(o => o.selected = (o.value === "paid"));
    }
  }
  if (shippingFee !== undefined && shippingFee !== order.shippingFeeVnd) payload.shippingFeeVnd = shippingFee;
  try {
    if (targetStatus === "completed" && order.paymentMethod === "cod" && order.paymentStatus !== "paid" && order.trackingNumber) {
      const reference = await window.GAERUNotify?.prompt?.("Nhập mã chứng từ xác nhận đã nhận tiền COD từ hãng.", {title:"Đối soát COD",inputLabel:"Mã chứng từ"});
      if (reference == null) return;
      if (reference.trim().length < 4) throw new Error("Mã chứng từ cần ít nhất 4 ký tự.");
      payload.reconciliationRef = reference.trim();
    }
    if (!Object.keys(payload).length) throw new Error("Chưa có thay đổi để lưu.");
    if (targetStatus === "completed" && (payload.paymentStatus || order.paymentStatus) !== "paid") {
      if (order.paymentMethod === "cod") {
        payload.confirmReceived = true;
        payload.paymentStatus = "paid";
      } else {
        throw new Error("Xác nhận đã thu đủ tiền trước khi hoàn tất đơn hàng.");
      }
    }
    const keepDialogOpen = Boolean(form.dataset.keepOpen === "true" || (["confirmed", "processing"].includes(targetStatus) && order.status !== targetStatus));
    if (typeof markLocalOrderAction === 'function') { markLocalOrderAction(order.orderNumber); markLocalOrderAction(order.id); }
    await request(`/api/gaeru_ceo/orders/${encodeURIComponent(form.dataset.orderForm)}`, { method: "PATCH", body: JSON.stringify(payload) });
    saved = true;
    if (!keepDialogOpen) closeOrderProcessing();
    if (typeof markLocalOrderAction === 'function') { markLocalOrderAction(order.orderNumber); markLocalOrderAction(order.id); }
    if (targetStatus !== order.status) document.querySelector("#order-filter").value = (["confirmed", "processing"].includes(targetStatus) ? "ready_to_ship" : targetStatus);
    await Promise.all([loadOrders(1), loadSummary()]);
    if (keepDialogOpen && state.orders.some(o => o.id === order.id)) {
      openOrderProcessing(order.id);
    } else if (keepDialogOpen) {
      closeOrderProcessing();
    }
    const successMsg = targetStatus === 'cancelled'
      ? `Đã hủy đơn #${order.orderNumber}${cancelActiveWaybill ? ' & hủy vận đơn hãng' : ''}. Tồn kho đã được hoàn lại.`
      : (targetStatus === 'processing' || targetStatus === 'confirmed') && targetStatus !== order.status
        ? `Đã xác nhận & chuyển đơn #${order.orderNumber} sang Đang xử lý.`
        : targetStatus === 'shipped' && targetStatus !== order.status
          ? `Đã chuyển đơn #${order.orderNumber} sang Đang giao hàng.`
          : targetStatus === 'completed' && targetStatus !== order.status
            ? `Đã hoàn thành đơn #${order.orderNumber}${order.paymentMethod === 'cod' ? ' & xác nhận thu tiền COD' : ''}.`
            : `Đã lưu tùy chỉnh đơn #${order.orderNumber}.`;
    showGlobal(successMsg);
  } catch (error) {
    if (feedback) feedback.textContent = error.message;
    unlock();
    if (submitButton && submitButton !== activeButton) setButtonBusy(submitButton, false);
    if (saved) {
      showGlobal("Đã lưu đơn hàng nhưng chưa tải lại được danh sách. Nhấn Tải lại.", true);
    } else {
      showGlobal(error.message || "Không thể cập nhật đơn hàng.", true);
    }
  } finally {
    delete form.dataset.saving;
    if (dialog?.isConnected && dialog.dataset.busy === "true") unlock();
    if (submitButton?.isConnected && submitButton.dataset.busy === "true") setButtonBusy(submitButton, false);
  }
}

async function loadCustomers(page = state.customerPage) {
  if (!can("customers.read")) return;
  const requestId = ++state.customerRequest;
  const searchInput = document.querySelector("#customer-search");
  const search = searchInput.value.trim();
  const params = new URLSearchParams({ page: String(page) });
  if (search) params.set("q", search);
  const statusSelect = document.querySelector("#customer-status");
  const verificationSelect = document.querySelector("#customer-verification");
  const status = statusSelect?.value || "all";
  const verification = verificationSelect?.value || "all";
  params.set("status", status);
  params.set("verification", verification);
  const isCurrent = () => requestId === state.customerRequest && search === searchInput.value.trim()
    && status === (statusSelect?.value || "all") && verification === (verificationSelect?.value || "all");
  let result;
  try {
    result = await request(`/api/gaeru_ceo/customers?${params}`);
  } catch (error) {
    if (isCurrent()) throw error;
    return;
  }
  if (!isCurrent()) return;
  const statusCounts = result.statusCounts || result.filterCounts;
  if (statusSelect && statusCounts) {
    for (const option of statusSelect.options) {
      const labels = {
        all: "Tất cả tài khoản",
        active: "Đang hoạt động",
        warning: "Cảnh báo SĐT (12h)",
        locked: "Bị khóa",
        spam: "Tài khoản rác / Spam",
        trash: "Thùng rác (Xóa tạm thời)"
      };
      if (labels[option.value]) {
        option.textContent = labels[option.value] + " (" + (statusCounts[option.value] ?? 0) + ")";
      }
    }
  }
  if(verificationSelect&&result.verificationCounts)for(const option of verificationSelect.options){const labels={all:'Tất cả tài khoản',verified:'Đã xác minh',unverified:'Chưa xác minh'};option.textContent=labels[option.value]+' ('+result.verificationCounts[option.value]+')';}
  state.customers = result.customers;
  state.customerPage = result.pagination.page;
  state.customerPagination = result.pagination;
  renderCustomers();
}

function renderCustomers() {
  const root = document.querySelector("#customer-list");
  const pagination = document.querySelector("#customer-pagination");
  if (!state.customers.length) {
    root.innerHTML = '<p class="empty-message">Chưa có khách hàng phù hợp.</p>';
    pagination.hidden = true;
    return;
  }
  root.innerHTML = state.customers.map((customer) => `
    <article class="customer-card">
      <div class="customer-card-header">
        <div><h3>${escapeHtml(customer.fullName)}</h3><p>${escapeHtml(customer.email)} · ${escapeHtml(customer.phone)}</p></div>
        <span class="status-pill ${customer.deletedAt ? "status-cancelled" : customer.active ? (customer.phoneWarning || customer.regEmailWarning ? "status-warning" : "status-active") : "status-cancelled"}">${customer.deletedAt ? (customer.deletionRecoverable ? "Thùng rác (Chờ xóa)" : "Đã xóa vĩnh viễn") : !customer.active ? (customer.lockReason === 'spam_email' ? "Khóa: Email rác" : customer.lockReason === 'invalid_phone_timeout' ? "Khóa: SĐT quá 12h" : customer.lockReason === 'reg_email_failed_timeout' ? "Khóa: Email ĐK lỗi (>12h)" : "Đã khóa") : customer.phoneWarning ? `⚠️ Cảnh báo SĐT (còn ${customer.phoneWarningRemainingHours || customer.phoneWarningHours || 12}h)` : customer.regEmailWarning ? `⚠️ Cảnh báo Email ĐK (còn ${customer.regEmailWarningRemainingHours || customer.regEmailWarningHours || 12}h)` : "Đang hoạt động"}</span>
      </div>
      <div class="customer-meta"><span>${customer.emailVerified ? "Đã xác minh" : "Chưa xác minh"}</span><span>${customer.orderCount} đơn hàng</span><span>Tham gia ${new Date(customer.createdAt).toLocaleDateString("vi-VN")}</span></div>
      <div class="customer-actions"><button class="secondary-button" type="button" data-customer-detail="${escapeHtml(customer.id)}">Đơn hàng &amp; GAERU Xu</button>${can("customers.write") && !customer.deletedAt ? `<button class="${customer.active ? "plain-button" : "primary-button"}" type="button" data-customer-toggle="${escapeHtml(customer.id)}" data-active="${customer.active}">${customer.active ? "Khóa tài khoản" : "Mở khóa tài khoản"}</button>` : ""}${can("customers.write") && !customer.deletedAt ? `<button class="plain-button" type="button" data-customer-soft-delete="${escapeHtml(customer.id)}">Xóa tạm thời</button>` : ""}${can("customers.write") && customer.deletedAt && customer.deletionRecoverable && customer.canRestore ? `<button class="primary-button" type="button" data-customer-restore-direct="${escapeHtml(customer.id)}">Khôi phục</button>` : ""}${can("customers.permanent_delete") ? `<button class="danger-button" type="button" data-customer-permanent-delete="${escapeHtml(customer.id)}">Xóa vĩnh viễn</button>` : ""}</div>
      ${!customer.deletedAt&&can('customers.write')?`<details class="customer-restore"><summary>Xử lý yêu cầu xóa tài khoản</summary><form data-customer-delete="${escapeHtml(customer.id)}"><p>Chỉ thực hiện sau khi khách liên hệ và đã đối chiếu thông tin. Hệ thống gửi email xác nhận; tài khoản chỉ ngừng hoạt động sau khi khách xác nhận.</p><label>Lý do xóa<textarea name="reason" required minlength="10" maxlength="500" rows="2"></textarea></label><label class="deletion-consent"><input type="checkbox" name="confirmed" required> Đã đối chiếu yêu cầu xóa của khách</label><button class="secondary-button">Gửi email xác nhận xóa</button><p role="status"></p></form></details>`:''}
      ${customer.deletedAt&&customer.deletionRecoverable&&customer.canRestore&&can('customers.write')?`<details class="customer-restore"><summary>Khôi phục tài khoản</summary><form data-customer-restore="${escapeHtml(customer.id)}"><p>Ngày xác nhận xóa: ${new Date(customer.deletedAt).toLocaleDateString('vi-VN')}. Khôi phục giữ nguyên mật khẩu và xác thực hai yếu tố.</p><label>Lý do khôi phục<textarea name="reason" required minlength="10" maxlength="500" rows="2"></textarea></label><button class="secondary-button">Xác nhận khôi phục</button><p role="status"></p></form></details>`:''}
      <div class="customer-detail" data-customer-detail-panel="${escapeHtml(customer.id)}" hidden></div>
    </article>`).join("");
  pagination.hidden = state.customerPagination.pageCount <= 1;
  document.querySelector("#customer-page-label").textContent = `Trang ${state.customerPage}/${state.customerPagination.pageCount} · ${state.customerPagination.total} khách hàng`;
  document.querySelector("#previous-customers").disabled = state.customerPage <= 1;
  document.querySelector("#next-customers").disabled = state.customerPage >= state.customerPagination.pageCount;
}

function renderCustomerLoyalty(id, data) {
  if (!data?.loyalty) return '<p class="help-text" role="status">Chưa tải được sổ Xu. Tải lại chi tiết khách hàng để thử lại.</p>';
  const l = data.loyalty, pages = data.pagination || { page: 1, pageCount: 1, total: data.ledger?.length || 0 };
  const types = { earn: 'Tích Xu', redeem: 'Dùng Xu', refund: 'Hoàn / thu hồi Xu', adjustment: 'Điều chỉnh' };
  return `<section class="customer-loyalty-summary" aria-label="Sổ GAERU Xu" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin-bottom:14px;min-width:0;">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;"><div><strong>GAERU Xu:</strong> ${new Intl.NumberFormat('vi-VN').format(l.pointsBalance)} Xu · ${escapeHtml(data.tierBenefits?.[l.tier]?.name || l.tier)}<br><small>Đã tích ${new Intl.NumberFormat('vi-VN').format(l.lifetimeEarned)} · Đã dùng ${new Intl.NumberFormat('vi-VN').format(l.lifetimeSpent)}${Number(l.clawbackDebtPoints) > 0 ? ` · <span style="color:#b91c1c;font-weight:600;">Nợ thu hồi: ${new Intl.NumberFormat('vi-VN').format(l.clawbackDebtPoints)} Xu</span>` : ''}</small></div>
    ${can('customers.write') ? `<button type="button" class="secondary-button" data-customer-adjust-xu="${escapeHtml(id)}">Điều chỉnh Xu</button>` : ''}</div>
    <details><summary>Lịch sử Xu · ${Number(pages.total) || 0} giao dịch</summary>${(data.ledger || []).map(entry => `<article style="padding:10px 0;border-bottom:1px solid #e2e8f0;overflow-wrap:anywhere;"><strong>${escapeHtml(types[entry.type] || entry.type)} · ${entry.points > 0 ? '+' : ''}${new Intl.NumberFormat('vi-VN').format(entry.points)} Xu</strong><p>${escapeHtml(entry.reason || '')}</p><small>${escapeHtml(new Date(entry.createdAt).toLocaleString('vi-VN'))} · Số dư ${new Intl.NumberFormat('vi-VN').format(entry.balanceAfter)} Xu</small></article>`).join('') || '<p>Chưa có giao dịch Xu.</p>'}
    ${pages.pageCount > 1 ? `<div class="pagination"><button type="button" class="secondary-button" data-loyalty-page="${Math.max(1, pages.page - 1)}" data-loyalty-customer="${escapeHtml(id)}" ${pages.page <= 1 ? 'disabled' : ''}>Trước</button><span>Trang ${pages.page}/${pages.pageCount}</span><button type="button" class="secondary-button" data-loyalty-page="${pages.page + 1}" data-loyalty-customer="${escapeHtml(id)}" ${pages.page >= pages.pageCount ? 'disabled' : ''}>Tiếp</button></div>` : ''}</details></section>`;
}

async function showCustomerDetail(id, panel, ledgerPage = 1) {
  panel.hidden = false;
  panel.textContent = "Đang tải thông tin khách hàng…";
  const customerUrl = `/api/gaeru_ceo/customers/${encodeURIComponent(id)}`;
  const [result, loyaltyData] = await Promise.all([
    request(customerUrl),
    request(`${customerUrl}/loyalty?ledgerPage=${ledgerPage}`).catch(() => null)
  ]).catch(error => {
    panel.textContent = "Không tải được chi tiết khách hàng. Bấm Đơn hàng & GAERU Xu để thử lại.";
    throw error;
  });
  const loyaltyHtml = renderCustomerLoyalty(id, loyaltyData);
  if (!result.orders.length) {
    panel.innerHTML = loyaltyHtml + '<p class="help-text">Khách hàng chưa có đơn hàng.</p>';
    if (ledgerPage > 1 && panel.querySelector('.customer-loyalty-summary details')) panel.querySelector('.customer-loyalty-summary details').open = true;
    return;
  }
  panel.innerHTML = loyaltyHtml + result.orders.map((order) => `<div class="customer-order-row"><strong>${escapeHtml(order.orderNumber)}</strong><span>${escapeHtml(labels[order.status] || order.status)}</span><span>${formatPrice(order.totalVnd || 0)}</span></div>`).join("");
  if (ledgerPage > 1 && panel.querySelector('.customer-loyalty-summary details')) panel.querySelector('.customer-loyalty-summary details').open = true;
}

async function openLoyaltyAdjustment(customerId, trigger, onSaved) {
  if (!can('customers.write')) return;
  const dialog = document.createElement('dialog'); dialog.className = 'enterprise-confirm-dialog';
  dialog.setAttribute('aria-labelledby', 'loyalty-adjust-title');
  dialog.innerHTML = '<form data-loyalty-adjust-form><h2 id="loyalty-adjust-title">Điều chỉnh GAERU Xu</h2><p>Nhập số dương để cộng, số âm để trừ. Số dư không được âm; nếu tài khoản đang có công nợ thu hồi Xu, số Xu cộng dương sẽ tự động cấn trừ công nợ trước. Mọi thao tác được ghi vào sổ Xu và nhật ký.</p><label>Số Xu điều chỉnh<input name="points" type="number" step="1" required min="-2000000000" max="2000000000"></label><label>Lý do<textarea name="reason" required minlength="3" maxlength="500" rows="3"></textarea></label><p role="status" aria-live="polite"></p><div class="enterprise-confirm-actions"><button type="button" class="secondary-button" data-loyalty-cancel>Quay lại</button><button type="submit" class="primary-button">Xác nhận điều chỉnh</button></div></form>';
  const form = dialog.querySelector('form'), status = form.querySelector('[role=status]');
  let saving = false;
  const close = () => { if (saving) return; dialog.close(); dialog.remove(); trigger?.focus(); };
  dialog.querySelector('[data-loyalty-cancel]').onclick = close;
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  form.addEventListener('submit', async event => {
    event.preventDefault(); if (saving || !form.reportValidity()) return;
    const points = Number(form.elements.points.value), reason = form.elements.reason.value.trim();
    if (!Number.isSafeInteger(points) || !points || reason.length < 3) { status.textContent = 'Nhập số Xu nguyên khác 0 và lý do ít nhất 3 ký tự.'; return; }
    const serialized = JSON.stringify({ points, reason });
    if (form.dataset.payload !== serialized) { form.dataset.payload = serialized; form.dataset.requestKey = crypto.randomUUID(); }
    saving = true; form.querySelector('button[type=submit]').disabled = true; status.textContent = 'Đang ghi nhận điều chỉnh…';
    let recorded = false;
    try {
      await request(`/api/gaeru_ceo/customers/${encodeURIComponent(customerId)}/loyalty/adjust`, { method: 'POST', body: JSON.stringify({ points, reason, requestKey: form.dataset.requestKey }) });
      recorded = true;
      saving = false; close();
      const panel = document.querySelector(`[data-customer-detail-panel="${CSS.escape(customerId)}"]`);
      if (panel) await showCustomerDetail(customerId, panel);
      if(onSaved)await onSaved();
      showGlobal('Đã ghi nhận điều chỉnh vào sổ GAERU Xu.');
    } catch (error) {
      if (recorded) showGlobal('Đã ghi nhận điều chỉnh Xu. Tải lại để xem số dư mới.', true);
      else status.textContent = error.message;
    }
    finally { saving = false; form.querySelector('button[type=submit]').disabled = false; }
  });
  document.body.append(dialog); dialog.showModal(); form.elements.points.focus();
}

async function loadLoyaltyPolicy(force = false) {
  if (!can('settings.write')) return;
  let root = document.querySelector('#customer-loyalty-policy');
  if (root?.dataset.loaded === 'true' && !force) return;
  if (!root) { root = document.createElement('details'); root.id = 'customer-loyalty-policy'; root.className = 'configuration-panel'; (document.querySelector('#loyalty-policy-host')||document.querySelector('#customers-view')).prepend(root); }
  const { policy, tierBenefits } = await request('/api/gaeru_ceo/customers/loyalty-policy');
  root.innerHTML = '<summary>Chính sách GAERU Xu</summary><div><p>Tỷ lệ áp dụng theo hạng trước khi tích Xu cho đơn mới. Thay đổi chỉ áp dụng giao dịch tiếp theo; không sửa sổ Xu đã ghi nhận.</p><form data-loyalty-policy-form data-version="' + policy.version + '">' + policy.tiers.map(tier => '<fieldset><legend>' + escapeHtml(tierBenefits[tier.id].name) + '</legend><div class="form-grid"><label>Ngưỡng Xu tích lũy<input type="number" min="0" max="2000000000" step="1" required data-tier-min="' + tier.id + '" value="' + tier.minPoints + '" ' + (tier.id === 'bronze' ? 'readonly' : '') + '></label><label>Tích Xu (% giá trị đơn)<input type="number" min="0" max="100" step="0.01" required data-tier-rate="' + tier.id + '" value="' + tier.earnBasisPoints / 100 + '"></label></div></fieldset>').join('') + '<div class="configuration-actions"><button type="submit" class="primary-button">Lưu chính sách Xu</button><button type="button" class="secondary-button" data-loyalty-policy-reload>Tải lại</button></div><p role="status" aria-live="polite"></p></form></div>';
  root.dataset.loaded = 'true';
  root.querySelector('[data-loyalty-policy-reload]').onclick = () => loadLoyaltyPolicy(true).catch(error => showGlobal(error.message, true));
  root.querySelector('form').addEventListener('submit', async event => {
    event.preventDefault(); const form = event.target, button = form.querySelector('[type=submit]'), status = form.querySelector('[role=status]'); if (button.disabled || !form.reportValidity()) return;
    button.disabled = true; status.textContent = 'Đang lưu chính sách…';
    try {
      const tiers = ['bronze', 'silver', 'gold', 'platinum'].map(id => ({ id, minPoints: Number(form.querySelector('[data-tier-min="' + id + '"]').value), earnBasisPoints: Math.round(Number(form.querySelector('[data-tier-rate="' + id + '"]').value) * 100) }));
      await request('/api/gaeru_ceo/customers/loyalty-policy', { method: 'PUT', body: JSON.stringify({ version: Number(form.dataset.version), tiers }) });
      await loadLoyaltyPolicy(true); root.open = true; root.querySelector('[role=status]').textContent = 'Đã lưu. Áp dụng cho giao dịch tiếp theo.';
    } catch (error) { status.textContent = error.message; } finally { button.disabled = false; }
  });
}

async function loadLoyaltyWorkspace(page=1){
  if(!can('customers.read'))return;
  const root=document.querySelector('#loyalty-view');
  if(!root.dataset.ready){
    root.dataset.ready='true';root.innerHTML='<div id="loyalty-policy-host"></div><form data-xu-search class="section-toolbar"><label>Tìm thành viên<input name="q" type="search" maxlength="100" placeholder="Tên, email hoặc số điện thoại"></label><button class="primary-button" type="submit">Tra cứu</button><button class="secondary-button" type="button" data-xu-refresh>Tải lại</button></form><p role="status" data-passive-status data-xu-status></p><div class="metric-grid" data-xu-metrics></div><div data-xu-members></div><div class="pagination" data-xu-pagination></div>';
    root.querySelector('form').onsubmit=event=>{event.preventDefault();loadLoyaltyWorkspace().catch(error=>root.querySelector('[data-xu-status]').textContent=error.message);};
    root.querySelector('[data-xu-refresh]').onclick=()=>loadLoyaltyWorkspace().catch(error=>root.querySelector('[data-xu-status]').textContent=error.message);
    root.addEventListener('click',async event=>{
      const button=event.target.closest('button');if(!button)return;
      try{
        if(button.dataset.xuPage)await loadLoyaltyWorkspace(Number(button.dataset.xuPage));
        if(button.dataset.xuDetail){const panel=button.closest('article').querySelector('[data-xu-ledger]');panel.hidden=!panel.hidden;if(!panel.hidden)await loadXuLedger(button.dataset.xuDetail,panel);}
        if(button.dataset.loyaltyPage)await loadXuLedger(button.dataset.loyaltyCustomer,button.closest('[data-xu-ledger]'),Number(button.dataset.loyaltyPage));
        if(button.dataset.customerAdjustXu)await openLoyaltyAdjustment(button.dataset.customerAdjustXu,button,()=>loadLoyaltyWorkspace(root._xuPage||1));
      }catch(error){root.querySelector('[data-xu-status]').textContent=error.message;}
    });
  }
  const feedback=root.querySelector('[data-xu-status]');feedback.textContent='Đang tải sổ Xu…';
  const q=root.querySelector('[name=q]').value.trim();
  const requestId=root._xuRequest=(root._xuRequest||0)+1;
  const result=await request('/api/gaeru_ceo/customers/loyalty-members?'+new URLSearchParams({q,page})).catch(error=>{if(requestId===root._xuRequest)throw error;});
  if(requestId!==root._xuRequest)return;
  root._xuPage=result.pagination.page;
  const number=value=>new Intl.NumberFormat('vi-VN').format(Number(value)||0);
  root.querySelector('[data-xu-metrics]').innerHTML=[['Thành viên',result.summary.total],['Xu khả dụng',result.summary.balance],['Xu đã tích',result.summary.earned],['Xu đã dùng',result.summary.spent],['Nợ thu hồi',result.summary.debt||0]].map(([label,value])=>'<article class="metric-card"><span>'+label+'</span><strong>'+number(value)+'</strong></article>').join('');
  root.querySelector('[data-xu-members]').innerHTML=result.members.map(c=>'<article class="customer-card"><div class="customer-card-header"><div><h3>'+escapeHtml(c.fullName)+'</h3><p>'+escapeHtml(c.email)+' · '+escapeHtml(c.phone)+'</p></div><div><strong>'+number(c.pointsBalance)+' Xu</strong><p>'+escapeHtml(result.tierBenefits[c.tier]?.name||c.tier)+(Number(c.clawbackDebtPoints)>0?' · <span style="color:#b91c1c;font-weight:600;">Nợ thu hồi: '+number(c.clawbackDebtPoints)+' Xu</span>':'')+'</p></div></div><button class="secondary-button" type="button" data-xu-detail="'+escapeHtml(c.id)+'">Xem sổ Xu</button><div data-xu-ledger hidden></div></article>').join('')||'<p>Không có thành viên phù hợp.</p>';
  const p=result.pagination;root.querySelector('[data-xu-pagination]').innerHTML='<button type="button" class="secondary-button" data-xu-page="'+(p.page-1)+'" '+(p.page<=1?'disabled':'')+'>Trước</button><span>Trang '+p.page+'/'+p.pageCount+'</span><button type="button" class="secondary-button" data-xu-page="'+(p.page+1)+'" '+(p.page>=p.pageCount?'disabled':'')+'>Tiếp</button>';
  feedback.textContent='Số liệu theo kết quả tra cứu. Mọi điều chỉnh được lưu trong sổ Xu và nhật ký.';
  if(can('settings.write'))await loadLoyaltyPolicy();
  else if(!root.querySelector('[data-xu-policy-read]')){const data=await request('/api/gaeru_ceo/customers/loyalty-policy');root.querySelector('#loyalty-policy-host').innerHTML='<details data-xu-policy-read><summary>Chính sách GAERU Xu</summary>'+data.policy.tiers.map(t=>'<p>'+escapeHtml(data.tierBenefits[t.id].name)+' · Từ '+number(t.minPoints)+' Xu · Tích '+t.earnBasisPoints/100+'%</p>').join('')+'</details>';}
}
async function loadXuLedger(id,panel,page=1){
  panel.hidden=false;panel.innerHTML=renderCustomerLoyalty(id,await request('/api/gaeru_ceo/customers/'+encodeURIComponent(id)+'/loyalty?ledgerPage='+page));
  panel.querySelector('details').open=true;
}

async function toggleCustomer(id, active) {
  await request(`/api/gaeru_ceo/customers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ active: !active }) });
  await loadCustomers();
  showGlobal(!active ? "Đã mở khóa tài khoản khách hàng." : "Đã khóa tài khoản khách hàng.");
}

document.querySelector('#settings-form')?.addEventListener('invalid',()=>{const details=document.querySelector('#settings-form').closest('details');if(details)details.open=true;},true);

function switchLogisticsTab(tab) {
  const validTabs = ['rates', 'shipping', 'payments'];
  if (!validTabs.includes(tab)) tab = 'rates';
  document.querySelectorAll('.logistics-subtab-btn').forEach(btn => {
    const isActive = btn.dataset.logisticsTab === tab;
    btn.classList.toggle('is-active', isActive);
    if (isActive) {
      btn.style.background = '#0f172a';
      btn.style.color = '#fff';
      btn.style.borderColor = '#0f172a';
    } else {
      btn.style.background = '';
      btn.style.color = '';
      btn.style.borderColor = '';
    }
  });
  document.querySelectorAll('.logistics-tab-content').forEach(content => {
    content.hidden = content.id !== `logistics-tab-${tab}`;
  });
}

async function loadSettings() {
  if (!can("settings.read") && !can("orders.read")) return;
  const settings = await request("/api/gaeru_ceo/settings");
  const form = document.querySelector("#settings-form");
  if (form && form.elements.shippingNote) {
    form.elements.shippingNote.value = settings.shipping_note || "";
  }
  const paymentMethodsLabel = settings.paymentMethods.map((method) => method === "cod" ? "COD" : (labels[method] || method.toUpperCase())).join(", ");
  const providerStatusEl = document.querySelector("#payment-provider-status");
  if (providerStatusEl) {
    providerStatusEl.textContent = `Đang kích hoạt tại trang đặt hàng: ${paymentMethodsLabel || 'Chưa bật kênh nào'}.`;
  }

  const syncPaymentEl = document.querySelector("#sync-summary-payment-status");
  if (syncPaymentEl) syncPaymentEl.textContent = paymentMethodsLabel || "Chưa kích hoạt kênh nào";

  const rates = settings.shipping_rates || {};
  const nationwideEntry = Object.entries(rates).find(([k]) => /^toàn\s*quốc$/i.test(k));
  const syncRatesEl = document.querySelector("#sync-summary-rates-status");
  if (syncRatesEl) {
    if (nationwideEntry) {
      syncRatesEl.textContent = nationwideEntry[1] === 0 ? "Miễn phí vận chuyển toàn quốc (0 ₫)" : `COD Toàn quốc: ${formatPrice(nationwideEntry[1])}`;
    } else {
      const count = Object.keys(rates).length;
      syncRatesEl.textContent = count ? `Theo ${count} tỉnh/thành phố` : "Chưa cấu hình phí";
    }
  }

  try {
    const isBootstrapOwner = (state.session?.role === 'owner' || state.user?.role === 'owner') && (state.session?.source === 'bootstrap' || state.user?.source === 'bootstrap');
    if (isBootstrapOwner && can("orders.read")) {
      const shippingInfo = await request("/api/gaeru_ceo/owner/shipping");
      const activeCarriers = (shippingInfo.carriers || []).filter(c => c.enabled).map(c => c.name);
      const syncCarrierEl = document.querySelector("#sync-summary-carrier-status");
      if (syncCarrierEl) {
        syncCarrierEl.textContent = activeCarriers.length ? activeCarriers.join(", ") : "Chưa bật hãng nào";
      }
    }
  } catch (_e) {}

  if (document.querySelector("#shipping-rate-list")) {
    renderShippingRates(rates);
  }
  if(window.GAERUConfiguration)await window.GAERUConfiguration.load();
  await loadGoogleAnalyticsSettings();
  applyPermissions();
}

document.addEventListener('click', event => {
  const logBtn = event.target.closest('[data-logistics-tab]');
  if (logBtn) {
    event.preventDefault();
    const tab = logBtn.dataset.logisticsTab;
    switchLogisticsTab(tab);
    if (state.currentView !== 'logistics') activateView('logistics');
    return;
  }
  const hubBtn = event.target.closest('[data-hub-tab]');
  if (hubBtn) {
    event.preventDefault();
    const tab = hubBtn.dataset.hubTab;
    switchLogisticsTab(tab);
    if (state.currentView !== 'logistics') activateView('logistics');
  }
});

function renderShippingRates(rates) {
  const root = document.querySelector("#shipping-rate-list");
  const entries = Object.entries(rates).sort(([left], [right]) => { const a = /toàn\s*quốc/i.test(left), b = /toàn\s*quốc/i.test(right); return a && !b ? -1 : !a && b ? 1 : left.localeCompare(right, "vi"); });
  root.innerHTML = entries.length ? entries.map(([province, fee]) => `
    <div class="shipping-rate-row">
      <label>Tỉnh/thành phố<input data-shipping-province required maxlength="120" value="${escapeHtml(province)}" ${/toàn\s*quốc/i.test(province)?'readonly title="Áp dụng cho mọi tỉnh/thành trên toàn quốc"':''}>${/toàn\s*quốc/i.test(province)?'<span class="status-pill" style="margin-left:6px;font-size:11px;background:#e0f2fe;color:#0369a1;font-weight:600;">COD Toàn quốc</span>':''}</label>
      <label>Phí giao hàng (₫)<input data-shipping-fee type="number" required min="0" max="1000000000" step="1" value="${fee}"></label>
      <button class="plain-button" type="button" data-remove-shipping-rate>${/toàn\s*quốc/i.test(province)?'Xóa COD toàn quốc':'Xóa tỉnh/thành'}</button>
    </div>`).join("") : '<p class="shipping-rate-empty">Chưa có bảng phí. Bấm "+ Cài đặt COD toàn quốc" hoặc thêm các tỉnh/thành phố GAERU đang giao hàng.</p>';
}

async function saveSettings(event) {
  event.preventDefault();
  if (!can("settings.write")) return;
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  submitButton.textContent = "Đang lưu…";
  setFeedback(form, "");
  try {
    const shippingRates = {};
    for (const row of document.querySelectorAll(".shipping-rate-row")) {
      let province = row.querySelector("[data-shipping-province]").value.trim();
      if (/^toàn\s*quốc$/iu.test(province)) province = "Toàn quốc";
      const fee = Number(row.querySelector("[data-shipping-fee]").value);
      const normalizedProvince = province.normalize("NFC").toLocaleLowerCase("vi");
      if (!province || Object.keys(shippingRates).some((name) =>
        name.normalize("NFC").toLocaleLowerCase("vi") === normalizedProvince
      )) {
        throw new Error("Tên tỉnh/thành phố không được để trống hoặc trùng lặp.");
      }
      if (!Number.isSafeInteger(fee) || fee < 0 || fee > 1_000_000_000) {
        throw new Error(`Phí giao hàng của ${province} chưa hợp lệ.`);
      }
      shippingRates[province] = fee;
    }
    await request("/api/gaeru_ceo/settings", {
      method: "PUT",
      body: JSON.stringify({
        shippingNote: form.elements.shippingNote.value,
        shippingRates
      })
    });
    showGlobal("Đã lưu cài đặt phí giao hàng thành công.");
    await loadSettings();
  } catch (error) {
    setFeedback(form, error.message);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = "Lưu cài đặt phí giao hàng";
  }
}

async function loadGoogleAnalyticsSettings() {
  const root = document.querySelector("#google-analytics-configuration");
  if (!root) return;
  const isOwner = (state.session?.role === 'owner' || state.user?.role === 'owner') && (state.session?.source === 'bootstrap' || state.user?.source === 'bootstrap');
  root.hidden = !isOwner;
  if (!isOwner) return;

  try {
    const data = await request("/api/gaeru_ceo/google-analytics");
    const form = document.querySelector("#google-analytics-form");
    const pill = document.querySelector("#ga-status-pill");
    const feedback = document.querySelector("#ga-form-feedback");
    if (feedback) feedback.textContent = "";

    if (form && form.elements.gaMeasurementId) {
      form.elements.gaMeasurementId.value = data.gaMeasurementId || "";
    }
    if (pill) {
      if (data.configured) {
        pill.textContent = `Đang hoạt động · ${data.gaMeasurementId}`;
        pill.className = "status-pill status-active";
      } else {
        pill.textContent = "Chưa cấu hình";
        pill.className = "status-pill";
      }
    }
  } catch (err) {
    console.warn("loadGoogleAnalyticsSettings error:", err);
  }
}

document.addEventListener("submit", async (event) => {
  const form = event.target.closest("#google-analytics-form");
  if (!form) return;
  event.preventDefault();
  if (form.dataset.saving) return;
  const btn = document.querySelector("#ga-save-btn");
  const feedback = document.querySelector("#ga-form-feedback");
  const idVal = form.elements.gaMeasurementId.value.trim();
  if (idVal && !/^G-[A-Za-z0-9]+$/i.test(idVal)) {
    if (feedback) {
      feedback.textContent = "Measurement ID phải có định dạng G-XXXXXXXXXX (ví dụ G-ABC1234XYZ).";
      feedback.style.color = "#dc2626";
    }
    return;
  }
  form.dataset.saving = "1";
  if (btn) setButtonBusy(btn, true, "Đang lưu…");
  if (feedback) {
    feedback.textContent = "Đang lưu cấu hình Google Analytics…";
    feedback.style.color = "#6b7280";
  }
  try {
    const res = await request("/api/gaeru_ceo/google-analytics", {
      method: "PUT",
      body: JSON.stringify({ gaMeasurementId: idVal })
    });
    if (feedback) feedback.textContent = "";
    showGlobal(res.message || "Đã lưu cài đặt Google Analytics.");
    await loadGoogleAnalyticsSettings();
  } catch (err) {
    if (feedback) {
      feedback.textContent = err.message || "Lỗi lưu cấu hình Google Analytics.";
      feedback.style.color = "#dc2626";
    }
  } finally {
    delete form.dataset.saving;
    if (btn) setButtonBusy(btn, false);
  }
});

document.addEventListener("click", (event) => {
  const toggleBtn = event.target?.closest?.("[data-toggle-admin-password]");
  if (!toggleBtn) return;
  const wrap = toggleBtn.closest?.(".password-input-wrap");
  const input = wrap?.querySelector?.("input");
  if (!input) return;
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  toggleBtn.textContent = show ? "Ẩn" : "Hiện";
  toggleBtn.setAttribute("aria-pressed", show ? "true" : "false");
  toggleBtn.setAttribute("aria-label", show ? "Ẩn mật khẩu" : "Hiện mật khẩu");
});

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (form.dataset.saving) return;
  const feedback = document.querySelector("#login-feedback");
  const submitButton = form.querySelector('button[type="submit"]');
  form.dataset.saving = "1";
  setButtonBusy(submitButton, true, "Đang đăng nhập…");
  feedback.textContent = "";
  try {
    let result = await request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username: form.elements.username.value, password: form.elements.password.value })
    });
    state.csrfToken = result.csrfToken;
    if(result.mfaRequired)result=await window.GAERUSecurity.loginChallenge(result);
    state.csrfToken=result.csrfToken;
    form.reset();
    await showAdmin(result);
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    delete form.dataset.saving;
    setButtonBusy(submitButton, false);
  }
});

document.querySelector("#logout-button").addEventListener("click", async (event) => {
  const logoutBtn = event.currentTarget;
  if (logoutBtn?.disabled) return;
  setButtonBusy(logoutBtn, true, "Đang thoát…");
  try {
    await window.GAERUNotifications?.unsubscribePush?.().catch(() => {});
    await request("/api/auth/logout", { method: "POST", body: "{}" });
  } catch (error) {
    showGlobal(error.message, true);
  } finally {
    state.session = null;
    state.customers = [];
    state.orders = [];
    state.products = [];
    state.selectedOrders?.clear?.();
    state.openOrders?.clear?.();
    for (const sel of ["#customer-list", "#order-list", "#product-list"]) {
      const el = document.querySelector(sel);
      if (el) el.innerHTML = "";
    }
    stopAdminRealtime();
    document.dispatchEvent(new CustomEvent("gaeru:admin-logout"));
    const copilotModal = document.getElementById("gaeru-ai-modal");
    if (copilotModal) copilotModal.hidden = true;
    const copilotBtn = document.getElementById("floating-copilot-btn");
    if (copilotBtn) copilotBtn.hidden = true;
    document.querySelector("#admin-app").hidden = true;
    document.querySelector("#login-panel").hidden = false;
    try {
      const fresh = await request("/api/csrf");
      if (fresh?.csrfToken) state.csrfToken = fresh.csrfToken;
    } catch (_) {}
    setButtonBusy(logoutBtn, false);
    showGlobal("Đã đăng xuất an toàn khỏi Cổng Quản trị.");
  }
});

async function activateView(view, { updateHistory = true } = {}) {
  if (view === "owner") return activateView("overview", { updateHistory });
  if (view === "after-sales") {
    await activateView("orders", { updateHistory });
    const asPanel = document.getElementById("after-sales-panel");
    if (asPanel) {
      if (asPanel.tagName === "DETAILS") asPanel.open = true;
      asPanel.hidden = false;
      asPanel.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
    if (window.GAERUAfterSales?.load) await window.GAERUAfterSales.load().catch(() => {});
    return;
  }
  if (view === "business") return activateView("invoice", { updateHistory });
  if (view === "shipping" || view === "payments") {
    switchLogisticsTab(view);
    return activateView("logistics", { updateHistory });
  }
  const button = [...document.querySelectorAll('[data-view]')].find(item => item.dataset.view === view);
  if (!button || button.hidden || (!can(button.dataset.permission)&&!(view==='security'&&state.session?.mfaEnrollmentRequired))) return;
  state.currentView = view;
  const requestId = ++state.viewRequest;
  if (updateHistory && location.hash !== '#' + view) history.pushState(null, '', '#' + view);
  showGlobal('');
  const panel = document.getElementById(view + '-view');
  const loading = document.getElementById('admin-view-state');
  const ordersToolToggles = view === 'orders'
    ? ['after-sales-toggle', 'cod-return-toggle'].map(id => document.getElementById(id)).filter(Boolean)
    : [];
  ordersToolToggles.forEach(toggle => {
    toggle.disabled = true;
    toggle.setAttribute('aria-busy', 'true');
  });
  panel?.setAttribute('aria-busy', 'true');
  if (loading) loading.textContent = 'Đang tải dữ liệu…';
  document.querySelectorAll("[data-view]").forEach((item) => item.classList.toggle("is-active", item === button));
  document.querySelectorAll(".view-panel").forEach((panel) => { panel.hidden = panel.id !== `${button.dataset.view}-view`; });
  document.querySelector("#view-title").textContent = window.GAERUAdminUI.title(view);
  document.querySelector("#view-description").textContent = window.GAERUAdminUI.description(view);
  document.querySelectorAll("[data-view]").forEach((item) => item.setAttribute("aria-current", item === button ? "page" : "false"));
  document.querySelector(".sidebar").classList.remove("navigation-open");
  document.querySelector(".sidebar-toggle").setAttribute("aria-expanded", "false");
  window.scrollTo?.({top:0,behavior:'instant'});
  try {
    await loadAdminAssets(view);
    if (requestId !== state.viewRequest || !state.session) return;
    if (view === 'orders') {
      if (typeof window.GAERUAfterSales?.open !== 'function' || typeof window.GAERUCodReturn?.close !== 'function') {
        throw new Error('Không thể tải công cụ xử lý đơn hàng. Hãy mở lại mục này để thử lại.');
      }
      ordersToolToggles.forEach(toggle => {
        toggle.disabled = false;
        toggle.removeAttribute('aria-busy');
      });
    }
    if (typeof document.dispatchEvent === "function") { try { document.dispatchEvent(new CustomEvent("gaeru:view-changed", { detail: { view } })); } catch {} }
    if (button.dataset.view === "products") { await loadProducts(document.querySelector("#product-search").value.trim()); checkProductAddedNotice(); }
    if (button.dataset.view === "orders") await Promise.all([loadOrders(), loadSummary()]);
    if (view === "logistics") {
      await loadSettings();
      if (window.GAERUConfiguration) {
        await Promise.all([
          window.GAERUConfiguration.mountShipping(),
          window.GAERUConfiguration.mountPayments()
        ]);
      }
    }
    if (view === "payments") await window.GAERUConfiguration?.mountPayments();
    if (view === "oauth" && window.GAERUConfiguration) await window.GAERUConfiguration.mountOAuth();
    if (view === "shipping") await window.GAERUConfiguration?.mountShipping();
    if (button.dataset.view === "customers") await loadCustomers();
    if(view === "loyalty")await loadLoyaltyWorkspace();
    if (button.dataset.view === "settings") {
      if(window.GAERUTikTokAds)await window.GAERUTikTokAds.mount();
      if(window.GAERUConfiguration)await window.GAERUConfiguration.load();
      await loadGoogleAnalyticsSettings();
    }
    if (button.dataset.view === "overview") { await loadSummary(); await loadSystemHealth(); if (window.GAERUOwner && (state.session?.role === "owner" || state.user?.role === "owner")) await window.GAERUOwner.load(); }
    if (view === "notifications" && window.GAERUNotifications) await window.GAERUNotifications.load();
    if (view === "security" && window.GAERUSecurity) await window.GAERUSecurity.render(document.querySelector("#security-view"));
    if (view === "marketing" && window.GAERUMarketing) await window.GAERUMarketing.load();
    if (view === "pages") await window.GAERUPages.load();
    if (view === "file-library") await window.GAERUFileLibrary.load();
    if (view === "news" && window.GAERUNewsAdmin) await window.GAERUNewsAdmin.load();
    if (view === "shopping-chat" && window.GAERUShoppingChat) await window.GAERUShoppingChat.load();
    if (view === "care" && window.GAERUCare) await window.GAERUCare.load();
    if (view === "owner" && window.GAERUOwner) await window.GAERUOwner.load();
    if (view === "warranty" && window.GAERUWarranty) await window.GAERUWarranty.load();
    if (["payroll","tax","invoice","marketplace"].includes(view) && window.GAERUBusiness) await window.GAERUBusiness.load(view);
    if (window.GAERUEnterprise) await window.GAERUEnterprise.loadView(view);
  } catch (error) {
    if (requestId === state.viewRequest) {
      ordersToolToggles.forEach(toggle => toggle.removeAttribute('aria-busy'));
      showGlobal(error.message, true);
    }
  } finally {
    panel?.setAttribute("aria-busy", "false");
    if (requestId === state.viewRequest && loading) loading.textContent = "";
  }
}
window.addEventListener("hashchange", () => {
  if (!state.session) return;
  try { activateView(decodeURIComponent(location.hash.slice(1)), { updateHistory: false }); } catch {}
});
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => activateView(button.dataset.view)));
document.querySelectorAll("[data-shortcut]").forEach((button) => {
  const trigger = () => {
    const target = button.dataset.shortcut;
    if (target === "stock") {
      activateView("inventory");
    } else if (target === "warranty") {
      activateView("warranty");
    } else if (target === "care") {
      activateView("shopping-chat");
    } else if (target === "unpaid") {
      document.querySelector("#order-search").value = "";
      document.querySelector("#order-filter").value = "payment_pending";
      document.querySelector("#order-payment-filter").value = "";
      document.querySelector("#order-method-filter").value = "";
      state.orderPage = 1;
      activateView("orders");
    } else {
      document.querySelector("#order-search").value = "";
      document.querySelector("#order-filter").value = target === "pending" ? "pending" : "";
      document.querySelector("#order-payment-filter").value = "";
      document.querySelector("#order-method-filter").value = "";
      state.orderPage = 1;
      activateView("orders");
    }
  };
  button.addEventListener("click", trigger);
  if (button.tagName !== "BUTTON") {
    button.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); trigger(); }
    });
  }
});

document.querySelector("#product-search").addEventListener("input", async (event) => {
  window.clearTimeout(state.productSearchTimer);
  const searchValue = event.currentTarget.value;
  state.productSearchTimer = window.setTimeout(() => {
    if (searchValue !== document.querySelector("#product-search").value) return;
    loadProducts(searchValue.trim()).catch((error) => showGlobal(error.message, true));
  }, 180);
});
document.querySelector("#new-product-button").addEventListener("click", () => { if (can("catalog.write")) location.href="/gaeru_ceo/products/new"; });
function refreshProductPage() {
  loadProducts(document.querySelector("#product-search").value.trim()).catch(error => showGlobal(error.message, true));
}
document.querySelectorAll(".product-filters select").forEach(select => select.addEventListener("change", refreshProductPage));
document.querySelector("#product-list-prev").addEventListener("click", () => { if (state.productPage > 1) { state.productPage--; refreshProductPage(); } });
document.querySelector("#product-list-next").addEventListener("click", () => { if (state.productPage < state.productPages) { state.productPage++; refreshProductPage(); } });
document.querySelector("#reset-product-filters").addEventListener("click", () => {
  document.querySelector("#product-search").value = "";
  document.querySelectorAll(".product-filters select").forEach((select) => { select.value = ""; });
  loadProducts().catch((error) => showGlobal(error.message, true));
});
document.querySelectorAll('[data-product-scope]').forEach(button=>button.addEventListener('click',async()=>{
  state.productScope=button.dataset.productScope;const address=new URL(location.href);if(state.productScope==='trash')address.searchParams.set('productScope',state.productScope);else address.searchParams.delete('productScope');history.replaceState(null,'',address.pathname+address.search+address.hash);
  document.querySelectorAll('[data-product-scope]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
  document.querySelector('#product-status-filter').value='';document.querySelector('#product-stock-filter').value='';
  document.querySelector('#product-trash-note').hidden=state.productScope!=='trash';
  try{await loadProducts(document.querySelector('#product-search').value.trim());}catch(e){showGlobal(e.message,true);}
}));
document.querySelector("#product-list").addEventListener("click", async (event) => {
  const recover=event.target.closest('[data-restore-product],[data-activate-product],[data-purge-product]');
  if(recover){
    const product=state.products.find(p=>p.id===(recover.dataset.restoreProduct||recover.dataset.activateProduct||recover.dataset.purgeProduct));
    if(!product||!can('catalog.write')||recover.disabled||recover.dataset.confirming==='1')return;
    recover.dataset.confirming='1';
    const purge=Boolean(recover.dataset.purgeProduct),activate=Boolean(recover.dataset.activateProduct);
    let ok=false;
    try{ok=await confirmProductAction(product,{permanent:purge,message:purge?'Xóa vĩnh viễn sản phẩm này? Không thể khôi phục. Sản phẩm còn tồn hoặc có chứng từ sẽ được giữ lại.':activate?'Khôi phục sản phẩm và các biến thể đã chọn để hiển thị trên cửa hàng?':'Khôi phục sản phẩm về bản nháp để tiếp tục chỉnh sửa?'});}
    finally{delete recover.dataset.confirming;}
    if(!ok)return;
    setButtonBusy(recover,true,purge?'Đang xóa…':'Đang khôi phục…');
    try{await request('/api/gaeru_ceo/products/'+encodeURIComponent(product.id)+(purge?'/permanent':'/restore'),{method:purge?'DELETE':'POST',body:JSON.stringify(purge?{version:product.version,confirmation:product.slug}:{version:product.version,activate})});await Promise.all([loadProducts(document.querySelector('#product-search').value.trim()),loadSummary()]);showGlobal(purge?'Đã xóa vĩnh viễn sản phẩm.':activate?'Đã khôi phục và kích hoạt sản phẩm.':'Đã khôi phục về bản nháp.');}
    catch(error){showGlobal(error.message,true);}finally{if(recover.isConnected)setButtonBusy(recover,false);}return;
  }
  const toggleVisibility=event.target.closest('[data-toggle-visibility]');
  if(toggleVisibility){
    const product=state.products.find(item=>item.id===toggleVisibility.dataset.toggleVisibility);
    if(!product||!can('catalog.write')||toggleVisibility.disabled||toggleVisibility.dataset.confirming==='1')return;
    const setActive=toggleVisibility.dataset.setActive==='true';
    if(setActive&&(!product.variants||!product.variants.some(v=>v.active))){
      showGlobal('Cần ít nhất một phiên bản đang bán trước khi mở hiển thị sản phẩm trên cửa hàng.',true);
      return;
    }
    const message=setActive
      ?'Mở hiển thị sản phẩm này lên cửa hàng để khách hàng có thể xem và đặt mua?'
      :'Ẩn sản phẩm này khỏi cửa hàng? Khách hàng sẽ không thấy sản phẩm trên gian hàng.';
    toggleVisibility.dataset.confirming='1';
    let ok=false;
    try{ok=await confirmProductAction(product,{message});}
    finally{delete toggleVisibility.dataset.confirming;}
    if(!ok)return;
    setButtonBusy(toggleVisibility,true,'Đang cập nhật…');
    try{
      const res=await request('/api/gaeru_ceo/products/'+encodeURIComponent(product.id)+'/visibility',{method:'POST',body:JSON.stringify({active:setActive})});
      if(state.currentProduct?.id===product.id){
        state.currentProduct.active=setActive;
        const activeInput=document.querySelector('#product-form input[name="active"]');
        if(activeInput)activeInput.checked=setActive;
      }
      await Promise.all([loadProducts(document.querySelector('#product-search').value.trim()),loadSummary()]);
      showGlobal(res.message||(setActive?'Đã hiển thị sản phẩm trên cửa hàng.':'Đã ẩn sản phẩm khỏi cửa hàng.'));
    }catch(error){showGlobal(error.message,true);}finally{if(toggleVisibility.isConnected)setButtonBusy(toggleVisibility,false);}
    return;
  }
  const remove=event.target.closest('[data-delete-product]');
  if(remove){
    const product=state.products.find(item=>item.id===remove.dataset.deleteProduct);
    if(!product||!can('catalog.write')||remove.disabled||remove.dataset.confirming==='1')return;
    remove.dataset.confirming='1';
    let ok=false;
    try{ok=await confirmProductAction(product,{message:'Chuyển sản phẩm vào khu vực đã xóa? Lịch sử đơn hàng và tồn kho được giữ lại.'});}
    finally{delete remove.dataset.confirming;}
    if(!ok)return;
    setButtonBusy(remove,true,'Đang xóa…');
    try{
      await request('/api/gaeru_ceo/products/'+encodeURIComponent(product.id),{method:'DELETE',body:JSON.stringify({version:product.version,confirmation:'DELETE_PRODUCT'})});
      if(state.currentProduct?.id===product.id){state.currentProduct=null;document.querySelector('#product-editor').hidden=true;}
      await Promise.all([loadProducts(document.querySelector('#product-search').value.trim()),loadSummary()]);
      showGlobal('Đã xóa sản phẩm khỏi danh mục. Lịch sử đơn hàng và kho được giữ lại.');
    }catch(error){showGlobal(error.message,true);}finally{if(remove.isConnected)setButtonBusy(remove,false);}
    return;
  }
  const button = event.target.closest("[data-edit-product]");
  if (button) location.href="/gaeru_ceo/products/"+encodeURIComponent(button.dataset.editProduct)+"/edit"+(state.productScope==='trash'?'?trash=1':'');
});
document.querySelector("#product-form").addEventListener("submit", saveProduct);
document.querySelector('#product-form input[name="imageFile"]').addEventListener("change", updateImagePreview);
document.querySelector('#product-form input[name="imageUrl"]').addEventListener("input", updateImagePreview);
document.querySelectorAll("[data-close-editor]").forEach((button) => button.addEventListener("click", () => {
  document.querySelector("#product-editor").hidden = true;
  state.currentProduct = null;
  renderProducts();
}));
document.querySelector("#new-variant-button").addEventListener("click", () => fillVariantForm());
document.querySelector("#variant-form").addEventListener("submit", saveVariant);
document.querySelector("#add-variant-attribute").addEventListener("click", () => {
  const list = document.querySelector("#variant-attributes");
  list.insertAdjacentHTML("beforeend", attributeRow());
  list.lastElementChild.querySelector("input").focus();
});
document.querySelector("#variant-attributes").addEventListener("click", (event) => {
  const button = event.target.closest("[data-remove-attribute]");
  if (button) {
    button.closest(".attribute-row").remove();
    document.querySelector("#add-variant-attribute").focus();
  }
});
document.querySelectorAll("[data-close-variant]").forEach((button) => button.addEventListener("click", () => {
  document.querySelector("#variant-form").hidden = true;
}));
document.querySelector("#variant-list").addEventListener("click", async (event) => {
  const edit = event.target.closest("[data-edit-variant]");
  const remove = event.target.closest("[data-delete-variant]");
  if (edit) {
    fillVariantForm(state.currentProduct.variants.find((variant) => variant.id === edit.dataset.editVariant));
    return;
  }
  if (remove) {
    if (remove.disabled || remove.dataset.confirming === "1") return;
    remove.dataset.confirming = "1";
    let ok = false;
    try {
      ok = window.GAERUNotify?.confirm
        ? await window.GAERUNotify.confirm("Xóa phiên bản này? Phiên bản đã có trong đơn hàng cần được tạm ẩn thay vì xóa.", { danger: true, confirmText: "Xóa phiên bản" })
        : false;
    } finally { delete remove.dataset.confirming; }
    if (!ok) return;
    setButtonBusy(remove, true, "Đang xóa…");
    try {
      const productId = state.currentProduct.id;
      await request(`/api/gaeru_ceo/variants/${encodeURIComponent(remove.dataset.deleteVariant)}`, { method: "DELETE" });
      await reloadSelectedProduct(productId, productId, { preserveDraft: true });
      showGlobal("Đã xóa phiên bản.");
    } catch (error) {
      showGlobal(error.message, true);
    } finally {
      setButtonBusy(remove, false);
    }
  }
});
document.querySelectorAll(".order-filters select").forEach((select) => select.addEventListener("change", () => {
  state.orderPage = 1;
  loadOrders(1).catch((error) => showGlobal(error.message, true));
}));
document.querySelector("#reset-order-filters").addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  if (btn.dataset.busy === "true") return;
  document.querySelector("#order-search").value = "";
  document.querySelector("#order-filter").value = "";
  document.querySelectorAll(".order-filters select").forEach((select) => { select.value = select.id === "order-sort" ? "newest" : select.id === "order-page-size" ? "25" : ""; });
  document.querySelectorAll("[data-order-tab]").forEach((t) => t.setAttribute("aria-pressed", String(t.dataset.orderTab === "")));
  state.orderPage = 1;
  setButtonBusy(btn, true, "Đang xóa lọc…");
  try {
    await loadOrders(1);
  } catch (error) {
    showGlobal(error.message, true);
  } finally {
    setButtonBusy(btn, false);
  }
});
document.querySelector("#order-search").addEventListener("input", (event) => {
  window.clearTimeout(state.orderSearchTimer);
  const searchValue = event.currentTarget.value;
  state.orderSearchTimer = window.setTimeout(() => {
    if (searchValue !== document.querySelector("#order-search").value) return;
    state.orderPage = 1;
    loadOrders(1).catch((error) => showGlobal(error.message, true));
  }, 200);
});
document.querySelector("#refresh-orders").addEventListener("click", async (event) => {
  const btn = event.currentTarget;
  if (btn.dataset.busy === "true") return;
  setButtonBusy(btn, true, "Đang tải…");
  try {
    await loadOrders();
    showGlobal("Đã làm mới danh sách đơn hàng.");
  } catch (error) {
    showGlobal(error.message, true);
  } finally {
    setButtonBusy(btn, false);
  }
});
document.querySelector("#previous-orders").addEventListener("click", () => {
  if (state.orderPage > 1) loadOrders(state.orderPage - 1).catch((error) => showGlobal(error.message, true));
});
document.querySelector("#next-orders").addEventListener("click", () => {
  if (state.orderPage < state.orderPagination.pageCount) loadOrders(state.orderPage + 1).catch((error) => showGlobal(error.message, true));
});
document.querySelector("#order-list").addEventListener("submit", updateOrder);
document.querySelector("#order-list").addEventListener("click",async event=>{
  const back=event.target.closest('[data-return-order]');
  if(back){startOrderReturn(back.dataset.returnOrder);return;}
  const button=event.target.closest('[data-process-order]');
  if(button){openOrderProcessing(button.dataset.processOrder,button);return;}
  const del=event.target.closest('[data-permanent-delete-order]');
  if(del){handleOrderPermanentDeleteUI(del.dataset.permanentDeleteOrder);return;}
});

async function handleCarrierWaybillAction(event) {
  const createWaybillBtn = event.target.closest('[data-create-carrier-waybill]');
  if(createWaybillBtn){
    const dialog = createWaybillBtn.closest('dialog');
    if (createWaybillBtn.dataset.busy === 'true' || dialog?.dataset.busy === 'true') return;
    const orderId = createWaybillBtn.dataset.createCarrierWaybill;
    const container = dialog || createWaybillBtn.closest('article') || document;
    const autoShip = container.querySelector(`[data-auto-ship="${CSS.escape(orderId)}"]`)?.checked;
    const waybillFeedback = container.querySelector(`[data-waybill-feedback="${CSS.escape(orderId)}"]`) || container.querySelector('.order-feedback');
    if (waybillFeedback) {
      waybillFeedback.hidden = false;
      waybillFeedback.textContent = 'Đang kết nối hãng vận chuyển…';
      waybillFeedback.style.color = '#0284c7';
      waybillFeedback.classList.remove('is-error');
    }
    const unlock = lockOrderDialog(dialog, createWaybillBtn, 'Đang tạo vận đơn…');
    try {
      const res = await window.GAERUAdmin.request(`/api/gaeru_ceo/shipping/orders/${encodeURIComponent(orderId)}/create-waybill`, {
        method: 'POST',
        body: JSON.stringify({ autoShip })
      });
      if (waybillFeedback) {
        waybillFeedback.hidden = false;
        waybillFeedback.textContent = res.message || 'Đã tạo vận đơn thành công.';
        waybillFeedback.style.color = '#16a34a';
        waybillFeedback.classList.remove('is-error');
      }
      if(typeof markLocalOrderAction==='function')markLocalOrderAction(orderId);
      showGlobal(res.message || 'Đã tạo vận đơn thành công.');
      await loadOrders(state.orderPage);
      const openDialog = document.getElementById('order-processing-dialog');
      if (openDialog && openDialog.querySelector(`[data-order-form="${CSS.escape(orderId)}"]`)) {
        openOrderProcessing(orderId);
      }
    } catch(err) {
      unlock();
      if (waybillFeedback) {
        waybillFeedback.hidden = false;
        waybillFeedback.textContent = err.message || 'Không thể tạo vận đơn.';
        waybillFeedback.style.color = '#b42318';
        waybillFeedback.classList.add('is-error');
      }
      showGlobal(err.message || 'Không thể tạo vận đơn.', true);
    } finally {
      if (createWaybillBtn.isConnected) unlock();
    }
    return;
  }
  const cancelWaybillBtn = event.target.closest('[data-cancel-waybill]');
  if(cancelWaybillBtn){
    const dialog = cancelWaybillBtn.closest('dialog');
    if (cancelWaybillBtn.dataset.busy === 'true' || dialog?.dataset.busy === 'true' || dialog?.dataset.confirming === 'true') return;
    const orderId = cancelWaybillBtn.dataset.cancelWaybill;
    if (dialog) dialog.dataset.confirming = 'true';
    let ok = false;
    try {
      ok = await (window.GAERUNotify?.confirm
        ? window.GAERUNotify.confirm('Hủy mã vận đơn này trên hệ thống của hãng?', { danger: true, confirmText: 'Hủy mã vận đơn' })
        : window.confirm('Hủy mã vận đơn này trên hệ thống của hãng?'));
    } finally {
      if (dialog) delete dialog.dataset.confirming;
    }
    if (!ok) return;
    const unlock = lockOrderDialog(dialog, cancelWaybillBtn, 'Đang hủy vận đơn…');
    try {
      const res = await window.GAERUAdmin.request(`/api/gaeru_ceo/shipping/orders/${encodeURIComponent(orderId)}/cancel-waybill`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      if(typeof markLocalOrderAction==='function')markLocalOrderAction(orderId);
      showGlobal(res.message || 'Đã hủy mã vận đơn trên hệ thống hãng.');
      await loadOrders(state.orderPage);
      const openDialog = document.getElementById('order-processing-dialog');
      if (openDialog && openDialog.querySelector(`[data-order-form="${CSS.escape(orderId)}"]`)) {
        openOrderProcessing(orderId);
      }
    } catch(err) {
      unlock();
      showGlobal('Không thể hủy vận đơn trên hãng: ' + err.message, true);
    } finally {
      if (cancelWaybillBtn.isConnected) unlock();
    }
    return;
  }
  const syncTrackingBtn = event.target.closest('[data-sync-carrier-tracking]');
  if(syncTrackingBtn){
    const dialog = syncTrackingBtn.closest('dialog');
    if (syncTrackingBtn.dataset.busy === 'true' || dialog?.dataset.busy === 'true') return;
    const orderId = syncTrackingBtn.dataset.syncCarrierTracking;
    const unlock = lockOrderDialog(dialog, syncTrackingBtn, 'Đang đồng bộ…');
    try {
      const res = await window.GAERUAdmin.request(`/api/gaeru_ceo/shipping/orders/${encodeURIComponent(orderId)}/sync-tracking`, {
        method: 'POST'
      });
      showGlobal(`Đồng bộ hành trình: ${res.statusDescription || res.status}`);
      await loadOrders(state.orderPage);
      const openDialog = document.getElementById('order-processing-dialog');
      if (openDialog && openDialog.querySelector(`[data-order-form="${CSS.escape(orderId)}"]`)) {
        openOrderProcessing(orderId);
      }
    } catch(err) {
      unlock();
      showGlobal(err.message, true);
    } finally {
      if (syncTrackingBtn.isConnected) unlock();
    }
    return;
  }
  const confirmDeliveredBtn = event.target.closest("[data-confirm-carrier-delivered]");
  const confirmCancelledBtn = event.target.closest("[data-confirm-carrier-cancelled]");
  if (confirmDeliveredBtn || confirmCancelledBtn) {
    const btn = confirmDeliveredBtn || confirmCancelledBtn;
    const dialog = btn.closest('dialog');
    if (btn.dataset.busy === 'true' || dialog?.dataset.busy === 'true' || dialog?.dataset.confirming === 'true') return;
    const orderId = confirmDeliveredBtn ? btn.dataset.confirmCarrierDelivered : btn.dataset.confirmCarrierCancelled;
    const targetStatus = confirmDeliveredBtn ? "delivered" : "cancelled";
    const isUpgradeClock = Boolean(confirmDeliveredBtn && btn.dataset.upgradeDeliveryClock === 'true');
    const labelText = isUpgradeClock
      ? "Bổ sung giờ giao xác minh"
      : (targetStatus === "delivered" ? "Đã giao hàng" : "Đã hủy vận đơn");
    if (!window.GAERUNotify?.prompt) {
      showGlobal("Không thể mở hộp thoại nhập ghi chú. Vui lòng tải lại trang.", true);
      return;
    }
    if (dialog) dialog.dataset.confirming = 'true';
    let deliveredAtInput = null;
    let note = null;
    try {
      if (targetStatus === "delivered") {
        const nowVn = new Date();
        const pad2 = n => String(n).padStart(2, '0');
        const defaultVnDate = `${pad2(nowVn.getDate())}/${pad2(nowVn.getMonth() + 1)}/${nowVn.getFullYear()} ${pad2(nowVn.getHours())}:${pad2(nowVn.getMinutes())}`;
        deliveredAtInput = await window.GAERUNotify.prompt(
          "Nhập thời điểm giao hàng thực tế hiển thị trên cổng hãng (định dạng DD/MM/YYYY HH:mm hoặc ISO, không nằm trong tương lai hoặc trước lúc tạo vận đơn):",
          defaultVnDate,
          { title: "Thời điểm giao hàng xác minh" }
        );
        if (!deliveredAtInput || !deliveredAtInput.trim()) {
          if (deliveredAtInput !== null) showGlobal("Cần nhập thời điểm giao hàng thực tế từ cổng hãng.", true);
          return;
        }
      }
      note = await window.GAERUNotify.prompt(
        "Nhập bằng chứng đối chiếu trên cổng hãng cho thao tác [" + labelText + "] (tối thiểu 10 ký tự):",
        isUpgradeClock ? "Đã đối chiếu cổng hãng xác nhận thời điểm giao hàng thực tế" : ("Đã kiểm tra cổng hãng xác nhận " + labelText.toLowerCase()),
        { title: "Bằng chứng đối chiếu vận đơn" }
      );
    } finally {
      if (dialog) delete dialog.dataset.confirming;
    }
    if (!note || note.trim().length < 10) {
      if (note !== null) showGlobal("Ghi chú đối chiếu cổng hãng cần ít nhất 10 ký tự.", true);
      return;
    }
    const unlock = lockOrderDialog(dialog, btn, 'Đang ghi nhận…');
    try {
      const payload = { targetStatus, evidenceNote: note.trim() };
      if (targetStatus === "delivered" && deliveredAtInput) payload.deliveredAt = deliveredAtInput.trim();
      const res = await window.GAERUAdmin.request("/api/gaeru_ceo/shipping/orders/" + encodeURIComponent(orderId) + "/confirm-carrier-status", {
        method: "POST",
        body: JSON.stringify(payload)
      });
      showGlobal(res.message || "Đã cập nhật trạng thái đối chiếu vận đơn.");
      await loadOrders(state.orderPage);
      const openDialog = document.getElementById("order-processing-dialog");
      if (openDialog && openDialog.querySelector('[data-order-form="' + CSS.escape(orderId) + '"]')) {
        openOrderProcessing(orderId);
      }
    } catch (err) {
      unlock();
      showGlobal(err.message, true);
    } finally {
      if (btn.isConnected) unlock();
    }
    return;
  }
}
document.addEventListener('click', handleCarrierWaybillAction);


document.querySelector("#order-list").addEventListener("change", changeOrderControl);
document.querySelector("#customer-search").addEventListener("input", (event) => {
  window.clearTimeout(state.customerSearchTimer);
  const value = event.currentTarget.value;
  state.customerSearchTimer = window.setTimeout(() => {
    if (value !== document.querySelector("#customer-search").value) return;
    state.customerPage = 1;
    loadCustomers(1).catch((error) => showGlobal(error.message, true));
  }, 200);
});
document.querySelector('#customer-status')?.addEventListener('change',()=>loadCustomers(1).catch(error=>showGlobal(error.message,true)));
document.querySelector('#customer-verification')?.addEventListener('change',()=>loadCustomers(1).catch(error=>showGlobal(error.message,true)));
document.querySelector("#refresh-customers").addEventListener("click", () => loadCustomers().catch((error) => showGlobal(error.message, true)));
document.querySelector("#previous-customers").addEventListener("click", () => {
  if (state.customerPage > 1) loadCustomers(state.customerPage - 1).catch((error) => showGlobal(error.message, true));
});
document.querySelector("#next-customers").addEventListener("click", () => {
  if (state.customerPage < state.customerPagination.pageCount) loadCustomers(state.customerPage + 1).catch((error) => showGlobal(error.message, true));
});
document.querySelector("#customer-list").addEventListener("click", async (event) => {
  const detailButton = event.target.closest("[data-customer-detail]");
  const toggleButton = event.target.closest("[data-customer-toggle]");
  try {
    const adjustXu = event.target.closest('[data-customer-adjust-xu]');
    if (adjustXu) { await openLoyaltyAdjustment(adjustXu.dataset.customerAdjustXu, adjustXu); return; }
    const ledgerButton = event.target.closest('[data-loyalty-page]');
    if (ledgerButton) {
      ledgerButton.disabled = true;
      const id = ledgerButton.dataset.loyaltyCustomer;
      try { await showCustomerDetail(id, document.querySelector(`[data-customer-detail-panel="${CSS.escape(id)}"]`), Number(ledgerButton.dataset.loyaltyPage)); }
      finally { ledgerButton.disabled = false; }
      return;
    }
    if (detailButton) {
      if (detailButton.disabled) return;
      setButtonBusy(detailButton, true, "Đang tải…");
      try {
        const panel = document.querySelector(`[data-customer-detail-panel="${CSS.escape(detailButton.dataset.customerDetail)}"]`);
        await showCustomerDetail(detailButton.dataset.customerDetail, panel);
      } finally {
        setButtonBusy(detailButton, false);
      }
      return;
    }
    if (toggleButton) {
      if (toggleButton.disabled || toggleButton.dataset.confirming === "1") return;
      const active = toggleButton.dataset.active === "true";
      if (active) {
        toggleButton.dataset.confirming = "1";
        let ok = false;
        try {
          ok = window.GAERUNotify?.confirm
            ? await window.GAERUNotify.confirm("Khóa tài khoản này? Khách hàng sẽ không thể đăng nhập.", { danger: true, confirmText: "Khóa tài khoản", keepBackgroundVisible: true })
            : false;
        } finally { delete toggleButton.dataset.confirming; }
        if (!ok) return;
      }
      setButtonBusy(toggleButton, true, active ? "Đang khóa…" : "Đang mở…");
      try {
        await toggleCustomer(toggleButton.dataset.customerToggle, active);
      } finally {
        setButtonBusy(toggleButton, false);
      }
      return;
    }
    const softDeleteBtn = event.target.closest("[data-customer-soft-delete]");
    if (softDeleteBtn) {
      if (softDeleteBtn.disabled || softDeleteBtn.dataset.confirming === "1") return;
      softDeleteBtn.dataset.confirming = "1";
      let ok = false;
      try {
        ok = window.GAERUNotify?.confirm
          ? await window.GAERUNotify.confirm("Xóa tạm thời tài khoản này? Tài khoản sẽ chuyển vào thùng rác và bị khóa đăng nhập.", { danger: true, confirmText: "Xóa tạm thời", keepBackgroundVisible: true })
          : false;
      } finally { delete softDeleteBtn.dataset.confirming; }
      if (!ok) return;
      setButtonBusy(softDeleteBtn, true, "Đang xóa…");
      try {
        await request(`/api/gaeru_ceo/customers/${encodeURIComponent(softDeleteBtn.dataset.customerSoftDelete)}/soft-delete`, {
          method: "POST",
          body: JSON.stringify({ reason: "Quản trị viên xóa tạm thời" })
        });
        await loadCustomers();
        showGlobal("Đã chuyển tài khoản vào thùng rác (xóa tạm thời).");
      } finally {
        setButtonBusy(softDeleteBtn, false);
      }
      return;
    }
    const restoreDirectBtn = event.target.closest("[data-customer-restore-direct]");
    if (restoreDirectBtn) {
      if (restoreDirectBtn.disabled) return;
      setButtonBusy(restoreDirectBtn, true, "Đang khôi phục…");
      try {
        await request(`/api/gaeru_ceo/customers/${encodeURIComponent(restoreDirectBtn.dataset.customerRestoreDirect)}/restore`, {
          method: "POST",
          body: JSON.stringify({ reason: "Quản trị viên khôi phục tài khoản từ thùng rác" })
        });
        await loadCustomers();
        showGlobal("Đã khôi phục tài khoản khách hàng thành công.");
      } finally {
        setButtonBusy(restoreDirectBtn, false);
      }
      return;
    }
    const permDeleteBtn = event.target.closest("[data-customer-permanent-delete]");
    if (permDeleteBtn) {
      if (permDeleteBtn.disabled || state.customerDeletePending || !can("customers.permanent_delete")) return;
      if (!window.GAERUNotify?.prompt) {
        showGlobal("Không thể mở hộp thoại nhập mật khẩu bảo mật. Vui lòng tải lại trang.", true);
        return;
      }
      const id = permDeleteBtn.dataset.customerPermanentDelete;
      const customer = state.customers.find(entry => entry.id === id);
      if (!customer) return;
      const searchEl = document.querySelector("#customer-search");
      const savedSearch = searchEl ? searchEl.value : "";
      state.customerDeletePending = true;
      let deleted = false;
      try {
        const password = await window.GAERUNotify.prompt(
          `Xóa vĩnh viễn tài khoản ${customer.fullName} (${customer.email})?\nHồ sơ tài khoản sẽ bị xóa và không thể khôi phục. Dữ liệu nhận dạng trong đơn hàng sẽ được ẩn danh.\n\nNhập mật khẩu quản trị viên để xác thực.`,
          "",
          { danger: true, isPassword: true, usernameHint: state.session?.username || "", title: "Xóa vĩnh viễn tài khoản", confirmText: "Tiếp tục xác thực", keepBackgroundVisible: true }
        );
        if (searchEl && searchEl.value !== savedSearch && document.activeElement !== searchEl) {
          window.clearTimeout(state.customerSearchTimer);
          searchEl.value = savedSearch;
        }
        if (!password?.trim()) return;
        setButtonBusy(permDeleteBtn, true, "Đang xác thực…");
        const csrf = await request("/api/csrf");
        if (csrf?.csrfToken) state.csrfToken = csrf.csrfToken;
        const proof = await permanentDeletionProof(password);
        if (!proof) return;
        setButtonBusy(permDeleteBtn, true, "Đang xóa…");
        await request(`/api/gaeru_ceo/customers/${encodeURIComponent(id)}/permanent-delete`, {
          method: "POST",
          body: JSON.stringify({ ...proof, reason: "Quản trị viên xác thực xóa vĩnh viễn" })
        });
        deleted = true;
        if (state.customers.some(entry => entry.id === id)) {
          state.customerRequest++;
          state.customers = state.customers.filter(entry => entry.id !== id);
          renderCustomers();
          document.querySelector("#customer-search").focus({ preventScroll: true });
        }
        await loadCustomers();
        showGlobal("Đã xóa vĩnh viễn tài khoản khách hàng.");
      } catch (error) {
        showGlobal(deleted ? "Đã xóa tài khoản. Nhấn Tải lại để cập nhật danh sách." : error.message, true);
      } finally {
        state.customerDeletePending = false;
        setButtonBusy(permDeleteBtn, false);
      }
      return;
    }
  } catch (error) {
    showGlobal(error.message, true);
  }
});
document.querySelector("#settings-form").addEventListener("submit", saveSettings);
document.querySelector("#set-nationwide-shipping")?.addEventListener("click", () => {
  const rates = Object.fromEntries([...document.querySelectorAll(".shipping-rate-row")].map((row) => [
    row.querySelector("[data-shipping-province]").value.trim(),
    Number(row.querySelector("[data-shipping-fee]").value) || 0
  ]));
  const existingKey = Object.keys(rates).find(k => /toàn\s*quốc/i.test(k));
  if (existingKey) {
    const row = [...document.querySelectorAll(".shipping-rate-row")].find(r => r.querySelector("[data-shipping-province]").value.trim() === existingKey);
    const feeInput = row?.querySelector("[data-shipping-fee]");
    feeInput?.focus();
    feeInput?.select();
    return;
  }
  rates['Toàn quốc'] = 0;
  renderShippingRates(rates);
  const rows = document.querySelectorAll(".shipping-rate-row");
  const feeInput = rows[0]?.querySelector("[data-shipping-fee]");
  feeInput?.focus();
  feeInput?.select();
});
document.querySelector("#add-shipping-rate").addEventListener("click", () => {
  const rates = Object.fromEntries([...document.querySelectorAll(".shipping-rate-row")].map((row, index) => [
    row.querySelector("[data-shipping-province]").value || `Tỉnh/thành ${index + 1}`,
    Number(row.querySelector("[data-shipping-fee]").value) || 0
  ]));
  rates[`Tỉnh/thành ${Object.keys(rates).length + 1}`] = 0;
  renderShippingRates(rates);
  const inputs = document.querySelectorAll("[data-shipping-province]");
  inputs[inputs.length - 1].focus();
});
document.querySelector("#shipping-rate-list").addEventListener("click", (event) => {
  if (!event.target.closest("[data-remove-shipping-rate]")) return;
  const row = event.target.closest(".shipping-rate-row");
  const rates = Object.fromEntries([...document.querySelectorAll(".shipping-rate-row")]
    .filter((item) => item !== row)
    .map((item) => [
      item.querySelector("[data-shipping-province]").value,
      Number(item.querySelector("[data-shipping-fee]").value) || 0
    ]));
  renderShippingRates(rates);
});

document.querySelector(".sidebar-toggle").addEventListener("click", (event) => {
  const open = document.querySelector(".sidebar").classList.toggle("navigation-open");
  event.currentTarget.setAttribute("aria-expanded", String(open));
});
function confirmProductAction(product,{permanent=false,message}={}){
 return new Promise(resolve=>{
  const previous=document.activeElement,dialog=document.createElement('dialog');dialog.className='enterprise-confirm-dialog';dialog.setAttribute('aria-labelledby','product-action-title');
  dialog.innerHTML='<h2 id="product-action-title">'+(permanent?'Xóa vĩnh viễn sản phẩm':'Xác nhận thao tác')+'</h2><p data-product-action-name></p><p data-product-action-message></p>'+(permanent?'<label>Nhập đường dẫn sản phẩm để xác nhận<input data-product-action-input autocomplete="off"></label><p data-product-action-slug></p>':'')+'<div class="enterprise-confirm-actions"><button type="button" data-product-action-cancel autofocus>Quay lại</button><button type="button" class="primary-button" data-product-action-accept '+(permanent?'disabled':'')+'>Xác nhận</button></div>';
  dialog.querySelector('[data-product-action-name]').textContent=product.name;
  dialog.querySelector('[data-product-action-message]').textContent=message;
  let done=false;function finish(value){if(done)return;done=true;dialog.close();dialog.remove();previous?.focus();resolve(value);}
  const accept=dialog.querySelector('[data-product-action-accept]');
  if(permanent){dialog.querySelector('[data-product-action-slug]').textContent=product.slug;dialog.querySelector('input').addEventListener('input',event=>{accept.disabled=event.target.value!==product.slug;});}
  accept.onclick=()=>{if(!permanent||dialog.querySelector('input').value===product.slug)finish(true);};
  dialog.querySelector('[data-product-action-cancel]').onclick=()=>finish(false);dialog.addEventListener('click',event=>{if(event.target===dialog)finish(false);});dialog.addEventListener('cancel',event=>{event.preventDefault();finish(false);});dialog.addEventListener('close',()=>finish(false));document.body.append(dialog);dialog.showModal();
 });
}

document.querySelector("#btn-refresh-traffic")?.addEventListener("click", async () => {
  const btn = document.querySelector("#btn-refresh-traffic");
  if (btn) btn.disabled = true;
  try {
    await loadTrafficSummary();
    showGlobal("Đã làm mới dữ liệu bộ đếm truy cập tự động.");
  } finally {
    if (btn) btn.disabled = false;
  }
});

document.querySelector("#btn-refresh-health")?.addEventListener("click", async () => {
  const btn = document.querySelector("#btn-refresh-health");
  if (btn) btn.disabled = true;
  try {
    await loadSystemHealth();
    showGlobal("Đã làm mới dữ liệu sức khỏe hệ thống và an ninh bảo vệ web.");
  } finally {
    if (btn) btn.disabled = false;
  }
});

window.GAERUAdmin = Object.freeze({ loadSettings, loadSystemHealth, request, confirmProductAction, confirmOrderPermanentDeletion, handleOrderPermanentDeleteUI, async refreshSession(){await showAdmin(await request('/api/auth/me'));}, setCsrf(value){state.csrfToken=value;}, can, showGlobal, clearStaleGlobalError, setButtonBusy, lockOrderDialog, showProductAddedPopup, activateView, refreshCurrentView, initAdminRealtime, stopAdminRealtime, isRealtimeConnected, get user() { return state.session; } });
initialize();

document.querySelector('#customer-list').addEventListener('submit',async e=>{if(!e.target.matches('[data-customer-restore]'))return;e.preventDefault();const form=e.target,button=form.querySelector('button[type="submit"],button');if(!button||button.disabled||form.dataset.saving==='1')return;if(!form.reportValidity())return;form.dataset.saving='1';setButtonBusy(button,true,'Đang khôi phục…');try{await request('/api/gaeru_ceo/customers/'+encodeURIComponent(form.dataset.customerRestore)+'/restore',{method:'POST',body:JSON.stringify({reason:form.elements.reason.value})});await loadCustomers();showGlobal('Đã khôi phục tài khoản.');}catch(error){form.querySelector('[role=status]').textContent=error.message;}finally{delete form.dataset.saving;if(button.isConnected)setButtonBusy(button,false);}});

document.querySelector('#customer-list').addEventListener('submit',async e=>{if(!e.target.matches('[data-customer-delete]'))return;e.preventDefault();const form=e.target,button=form.querySelector('button[type="submit"],button');if(!button||button.disabled||form.dataset.saving==='1')return;if(!form.reportValidity())return;form.dataset.saving='1';setButtonBusy(button,true,'Đang gửi…');try{await request('/api/gaeru_ceo/customers/'+encodeURIComponent(form.dataset.customerDelete)+'/delete',{method:'POST',body:JSON.stringify({reason:form.elements.reason.value,confirmed:form.elements.confirmed.checked})});await loadCustomers();showGlobal('Đã gửi email xác nhận xóa; tài khoản vẫn hoạt động đến khi khách xác nhận.');}catch(error){form.querySelector('[role=status]').textContent=error.message;}finally{delete form.dataset.saving;if(button.isConnected)setButtonBusy(button,false);}});

function renderOrderOverview(counts) {
  const tabs = [['','Tất cả'],['payment_pending','Đơn chờ thanh toán'],['pending','Chờ xác nhận'],['ready_to_ship','Đang xử lý'],['shipped','Đang giao'],['completed','Hoàn tất'],['cancelled_or_returned','Hủy & hoàn trả']];
  const total = ['pending','confirmed','processing','shipped','completed','cancelled','returned'].reduce((sum,key)=>sum+Number(counts[key]||0),0);
  const afterSalesOpen = !document.querySelector('#after-sales-panel').hidden;
  const currentFilter = document.querySelector('#order-filter')?.value || '';
  const values={...counts,ready_to_ship:Number(counts.confirmed||0)+Number(counts.processing||0),payment_pending:Number(counts.payment_pending??counts.paymentPending??(currentFilter==='payment_pending'?state.orderPagination?.total:undefined)??state.paymentPending??0)};
  document.querySelector('#order-tabs').innerHTML = tabs.map(([key,title])=>`<button type="button" data-order-tab="${key}" ${key==='shipped'?'title="Đơn đã bàn giao cho hãng vận chuyển"':''} aria-pressed="${!afterSalesOpen && currentFilter===key}">${title} <span>${key ? Number(values[key]||0) : total}</span></button>`).join('');
  const unpaidBtn = document.querySelector('#btn-unpaid-orders');
  if (unpaidBtn) {
    unpaidBtn.setAttribute('aria-pressed', String(!afterSalesOpen && currentFilter === 'payment_pending'));
    const countSpan = document.querySelector('#unpaid-orders-count');
    if (countSpan) countSpan.textContent = values.payment_pending;
  }
  const unpaidStat = document.querySelector('#unpaid-order-count');
  if (unpaidStat && values.payment_pending !== undefined) unpaidStat.textContent = values.payment_pending;
}
document.addEventListener('gaeru:after-sales-updated',()=>{loadOrders(state.orderPage).catch(error=>showGlobal(error.message,true));});
document.querySelector('#order-list').addEventListener('click',event=>{const button=event.target.closest('[data-restore-order]');if(button&&!button.disabled)openOrderRestoration(button.dataset.restoreOrder);});
document.querySelector('#orders-view').addEventListener('click',async event=>{
  const tab=event.target.closest('[data-order-tab]'); if(!tab)return;
  if(tab.dataset.loading==='true'&&document.querySelector('#order-filter').value===tab.dataset.orderTab)return;
  window.GAERUAfterSales?.close();
  window.GAERUCodReturn?.close?.();
  document.querySelector('#order-filter').value=tab.dataset.orderTab;
  document.querySelectorAll('[data-order-tab]').forEach(b=>b.setAttribute('aria-pressed',String(b===tab)));
  if(tab.dataset.orderTab==='payment_pending')document.querySelector('#order-payment-filter').value='';
  tab.dataset.loading='true';
  try{await loadOrders(1);}catch(error){showGlobal(error.message,true);}finally{delete tab.dataset.loading;}
});
function updateOrderSelection() {
  const count = state.selectedOrders.size;
  document.querySelector('#selected-order-count').textContent = 'Đã chọn ' + count + ' đơn';
  document.querySelector('#order-bulk-actions')?.classList.toggle('is-empty', count === 0);
  const all = document.querySelector('#select-order-page');
  all.checked = Boolean(state.orders.length) && count === state.orders.length;
  all.indeterminate = count > 0 && count < state.orders.length;
  all.disabled = !state.orders.length;
  const returnedSelected=state.orders.some(order=>state.selectedOrders.has(order.id)&&(order.returnStatus==='returned'||order.returnedAt));
  document.querySelectorAll('[data-print-orders],[data-bulk-process]').forEach(button => { button.disabled = count === 0 || button.hasAttribute('data-bulk-process')&&(!can('orders.write')||returnedSelected); });
}
async function printOrderIds(ids, format, triggerBtn) {
  if(!ids?.length||triggerBtn?.dataset.busy==='true')return;
  const printWindow=window.open('', '_blank');
  if(!printWindow)return showGlobal('Cho phép mở cửa sổ mới để xem và in đơn hàng.',true);
  printWindow.opener=null;
  printWindow.document.title='Chuẩn bị bản in GAERU';
  printWindow.document.body.textContent='Đang chuẩn bị bản in…';
  if(triggerBtn)setButtonBusy(triggerBtn,true,format==='label'?'Đang tạo tem…':'Đang tạo bản in…');
  try{
    const csrf=await request('/api/csrf');state.csrfToken=csrf.csrfToken;
    const response=await fetch('/api/gaeru_ceo/orders/print',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-CSRF-Token':state.csrfToken},body:JSON.stringify({ids,format})});
    if(!response.ok){const data=await response.json().catch(()=>({}));throw Error(data.error||'Không thể chuẩn bị bản in. Tải lại danh sách và thử lại.');}
    const html=await response.text();
    if(printWindow.closed)throw Error('Cửa sổ in đã đóng. Chọn In đơn hoặc In tem để mở lại.');
    if(typeof DOMParser==='function'&&typeof printWindow.document?.importNode==='function'&&printWindow.document.documentElement){
      const parsed=new DOMParser().parseFromString(html,'text/html');
      parsed.querySelectorAll('script').forEach(el=>el.remove());
      printWindow.document.replaceChild(printWindow.document.importNode(parsed.documentElement,true),printWindow.document.documentElement);
      printWindow.document.addEventListener('click',event=>{
        if(event.target?.closest?.('[data-print-document], [data-print-button], [data-print-orders], #print-order-document'))printWindow.print();
      });
    }else{
      const safeText=String(html||'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
      printWindow.document.body.textContent=safeText;
    }
    showGlobal(format==='label'?'Đã mở bản in tem giao hàng.':'Đã mở bản in phiếu đơn hàng.');
  }catch(error){if(!printWindow.closed)printWindow.close();showGlobal(error.message,true);}
  finally{if(triggerBtn)setButtonBusy(triggerBtn,false);updateOrderSelection();}
}
document.querySelector('#select-order-page').addEventListener('change', event => {
  state.selectedOrders = new Set(event.target.checked ? state.orders.map(order => order.id) : []);
  document.querySelectorAll('[data-select-order]').forEach(input => { input.checked = event.target.checked; });
  updateOrderSelection();
});
document.querySelector('#order-list').addEventListener('change', event => {
  const input=event.target.closest('[data-select-order]'); if(!input)return;
  if(input.checked)state.selectedOrders.add(input.dataset.selectOrder);else state.selectedOrders.delete(input.dataset.selectOrder);
  updateOrderSelection();
});
document.querySelector('#order-bulk-actions').addEventListener('click',async event=>{
  const button=event.target.closest('[data-print-orders]');if(!button||!state.selectedOrders.size)return;
  const ids=state.orders.filter(order=>state.selectedOrders.has(order.id)).map(order=>order.id);
  await printOrderIds(ids, button.dataset.printOrders, button);
});
document.querySelector('#export-order-page').addEventListener('click',()=>{
  if(!state.orders.length)return showGlobal('Không có đơn hàng để xuất.',true);
  const cell=value=>'"'+String(value??'').replace(/^(\s*[=+@-])/ ,"'$1").replace(/"/g,'""')+'"';
  const rows=[['Mã đơn','Khách hàng','Điện thoại','Email','Trạng thái','Thanh toán','Tổng tiền'],...state.orders.map(o=>[o.orderNumber,o.customerName,o.phone,o.email,labels[o.status]||o.status,labels[o.paymentMethod]||o.paymentMethod,o.totalVnd??''])];
  const url=URL.createObjectURL(new Blob(['\ufeff'+rows.map(r=>r.map(cell).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));
  const link=document.createElement('a');link.href=url;link.download='gaeru-don-hang-trang-'+state.orderPage+'.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});

document.querySelector('#export-order-excel').addEventListener('click',()=>{
 const params=new URLSearchParams({format:'xlsx',scope:document.querySelector('#order-export-scope').value,page:String(state.orderPage)});
 for(const [key,id] of [['status','order-filter'],['q','order-search'],['paymentStatus','order-payment-filter'],['paymentMethod','order-method-filter'],['sort','order-sort'],['pageSize','order-page-size']]){const el=document.getElementById(id);if(el)params.set(key,el.value);}
 window.open('/api/gaeru_ceo/orders?'+params,'_blank','noopener,noreferrer');
});

document.querySelector('[data-bulk-process]').addEventListener('click',openBulkProcessing);

document.addEventListener("click", (event) => {
  if (event.target.closest("[data-open-security-settings]")) {
    activateView("security");
  }
});

function confirmOrderPermanentDeletion(order) {
  const onPassword = typeof arguments[1] === 'function' ? arguments[1] : null;
  return new Promise(resolve => {
    const previous = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'enterprise-confirm-dialog';
    dialog.setAttribute('aria-labelledby', 'order-delete-title');
    const orderNumber = String(order?.orderNumber || order?.id || '').trim();
    const customer = order?.customerName ? (order.customerName + (order.phone ? ' (' + order.phone + ')' : '')) : '';
    const total = order?.totalVnd != null ? formatPrice(order.totalVnd) : '';

    const usernameHint = (typeof state !== 'undefined' && state?.session?.username) || '';
    dialog.innerHTML = '<form autocomplete="off" novalidate data-no-action-feedback style="margin:0">' +
      '<h2 id="order-delete-title" style="color:#b42318;margin-top:0">Xác nhận xóa vĩnh viễn đơn hàng</h2>' +
      '<div style="background:#fef3f2;border:1px solid #fecdca;border-radius:10px;padding:12px;margin:12px 0;font-size:13px;color:#b42318;line-height:1.5">' +
        '<strong>⚠️ CẢNH BÁO QUẢN TRỊ TỐI CAO:</strong><br>' +
        'Đơn hàng sẽ bị xóa hoàn toàn khỏi hệ thống, giải phóng tồn kho (nếu đơn chưa hủy), và các khoản thu liên quan sẽ <strong>tự động loại khỏi dữ liệu doanh số và lịch sử đơn hàng</strong>.<br>' +
        'Thao tác này <strong>KHÔNG THỂ HOÀN TÁC</strong>.' +
      '</div>' +
      '<div style="margin:12px 0;font-size:13px;line-height:1.6">' +
        '<div><strong>Mã đơn hàng:</strong> <code style="font-weight:700;color:#0055b8">' + escapeHtml(orderNumber) + '</code></div>' +
        (customer ? '<div><strong>Khách hàng:</strong> ' + escapeHtml(customer) + '</div>' : '') +
        (total ? '<div><strong>Tổng tiền:</strong> ' + escapeHtml(total) + '</div>' : '') +
      '</div>' +
      '<label style="display:block;margin:14px 0 6px;font-size:13px;font-weight:600">' +
        'Nhập chính xác mã đơn <span style="color:#b42318">' + escapeHtml(orderNumber) + '</span> để kích hoạt xóa:' +
        '<input type="text" data-order-delete-input autocomplete="off" data-lpignore="true" data-1p-ignore="true" spellcheck="false" placeholder="' + escapeHtml(orderNumber) + '" style="margin-top:6px;width:100%;box-sizing:border-box">' +
      '</label>' +
      '<input type="text" autocomplete="username" tabindex="-1" aria-hidden="true" value="' + escapeHtml(usernameHint) + '" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">' +
      '<label style="display:block;margin:14px 0 6px;font-size:13px;font-weight:600">' +
        'Mật khẩu quản trị viên để xác thực:' +
        '<input type="password" data-order-delete-password autocomplete="current-password" placeholder="Nhập mật khẩu quản trị viên..." style="margin-top:6px;width:100%;box-sizing:border-box">' +
      '</label>' +
      '<div class="enterprise-confirm-actions" style="margin-top:20px;display:flex;justify-content:flex-end;gap:10px">' +
        '<button type="button" data-order-delete-cancel autofocus>Quay lại</button>' +
        '<button type="button" class="danger-button" data-order-delete-accept disabled style="background:#d92d20;color:#fff;border-color:#d92d20">Xác nhận xóa vĩnh viễn</button>' +
      '</div></form>';

    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      const pwdField = typeof dialog.querySelector === 'function' ? dialog.querySelector('[data-order-delete-password]') : null;
      if (pwdField) pwdField.value = '';
      if (typeof dialog.close === 'function') dialog.close();
      dialog.remove();
      previous?.focus();
      resolve(value);
    }

    const input = dialog.querySelector('[data-order-delete-input]');
    const passInput = dialog.querySelector('[data-order-delete-password]');
    const acceptBtn = dialog.querySelector('[data-order-delete-accept]');
    const cancelBtn = dialog.querySelector('[data-order-delete-cancel]');
    const innerForm = dialog.querySelector('form');
    if (innerForm) {
      innerForm.addEventListener('submit', event => {
        event.preventDefault();
        if (acceptBtn && !acceptBtn.disabled) acceptBtn.onclick?.();
      });
    }

    if (input && acceptBtn) {
      input.addEventListener('input', () => {
        const typed = input.value.trim().toUpperCase();
        const expected = orderNumber.toUpperCase();
        acceptBtn.disabled = Boolean(!typed || typed !== expected);
      });
      acceptBtn.onclick = () => {
        if (!acceptBtn.disabled) {
          const typedPassword = passInput?.value || '';
          if (passInput) passInput.value = '';
          if (typeof onPassword === 'function') onPassword(typedPassword);
          finish(true);
        }
      };
    }
    if (cancelBtn) cancelBtn.onclick = () => finish(false);
    dialog.addEventListener('click', event => { if (event.target === dialog) finish(false); });
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener('close', () => finish(false));

    document.body.append(dialog);
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else if (window.GAERUNotify?.prompt) {
      Promise.resolve(window.GAERUNotify.prompt(
        'XÁC NHẬN CỦA QUẢN TRỊ: Xóa vĩnh viễn đơn ' + orderNumber + '?\n\nNhập chính xác "' + orderNumber + '" để xác nhận:',
        '',
        { title: 'Xác nhận xóa vĩnh viễn đơn hàng', danger: true }
      )).then(confirmed => {
        finish(Boolean(confirmed && String(confirmed).trim().toUpperCase() === orderNumber.toUpperCase()));
      }).catch(() => finish(false));
    } else {
      finish(false);
    }
  });
}

const inFlightOrderDeletes = new Set();

async function permanentDeletionProof(password) {
  const { method } = await request('/api/account-security/settings');
  if (method === 'off') return { password };
  if (method !== 'app' && method !== 'email') throw new Error('Không xác định được phương thức xác thực. Vui lòng thử lại.');
  if (!window.GAERUNotify?.prompt) throw new Error('Không thể mở hộp thoại bảo mật. Vui lòng tải lại trang.');
  const email = method === 'email';
  let challenge = null;
  let emailFallbackOnly = false;
  if (email) {
    try {
      challenge = await request('/api/account-security/authorize', {
        method: 'POST', body: JSON.stringify({ password })
      });
    } catch (error) {
      if (error?.status === 503 || error?.code === 'SMTP_UNAVAILABLE' || /gửi email|máy chủ thư|smtp/i.test(String(error?.message || ''))) {
        emailFallbackOnly = true;
      } else {
        throw error;
      }
    }
  }
  const code = await window.GAERUNotify.prompt(
    emailFallbackOnly
      ? 'Máy chủ gửi email tạm thời gián đoạn. Vui lòng nhập mã khôi phục dự phòng (backup code) để tiếp tục.'
      : email ? 'Nhập mã đã gửi qua email hoặc mã dự phòng.' : 'Nhập mã từ ứng dụng xác thực hoặc mã dự phòng.', '',
    { title: 'Xác thực hai yếu tố để xóa vĩnh viễn', inputLabel: 'Mã xác thực hoặc mã dự phòng', autocomplete: 'one-time-code',
      danger: true, confirmText: 'Xác thực & Xóa', keepBackgroundVisible: true }
  );
  if (!code?.trim()) return null;
  return { password, factorCode: code.trim(), ...(challenge?.challengeId ? { factorChallengeId: challenge.challengeId } : {}) };
}

async function handleOrderPermanentDeleteUI(orderId) {
  if (!can('orders.permanent_delete') || inFlightOrderDeletes.has(orderId)) return;
  inFlightOrderDeletes.add(orderId);
  const order = state.orders.find(o => o.id === orderId) || { id: orderId, orderNumber: orderId };
  let password = '';
  try {
    const confirmed = await confirmOrderPermanentDeletion(order, value => { password = value; });
    if (!confirmed) {
      password = '';
      return;
    }

    if (!password) {
      if (window.GAERUNotify?.prompt) {
        password = await window.GAERUNotify.prompt(
          'Vui lòng nhập mật khẩu quản trị viên để xác thực xóa vĩnh viễn đơn hàng:',
          '',
          { isPassword: true, title: 'Xác thực xóa đơn hàng', danger: true }
        );
      } else {
        password = '';
        showGlobal('Không thể mở hộp thoại nhập mật khẩu bảo mật. Vui lòng tải lại trang.', true);
        return;
      }
    }
    if (!password || !password.trim()) {
      password = '';
      showGlobal('Cần nhập mật khẩu quản trị viên để xác thực xóa vĩnh viễn.', true);
      return;
    }

    const csrf = await request('/api/csrf');
    state.csrfToken = csrf.csrfToken;
    const proof = await permanentDeletionProof(password);
    if (!proof) return;
    if(typeof markLocalOrderAction==='function'){markLocalOrderAction(orderId); markLocalOrderAction(order.orderNumber);}
    const res = await request('/api/gaeru_ceo/orders/' + encodeURIComponent(orderId) + '/permanent-delete', {
      method: 'POST',
      body: JSON.stringify({
        ...proof,
        reason: 'Quản trị tối cao xác nhận xóa vĩnh viễn đơn ' + (order.orderNumber || orderId)
      })
    });
    if(typeof markLocalOrderAction==='function'){markLocalOrderAction(orderId); markLocalOrderAction(order.orderNumber);}
    state.orders = state.orders.filter(o => o.id !== orderId);
    renderOrders();
    await Promise.all([loadOrders(state.orderPage), loadSummary()]);
    showGlobal(res.message || ('Đã xóa vĩnh viễn đơn #' + (order.orderNumber || orderId) + ' khỏi hệ thống.'));
  } catch (error) {
    showGlobal('Không thể xóa vĩnh viễn đơn hàng: ' + error.message, true);
  } finally {
    password = '';
    inFlightOrderDeletes.delete(orderId);
  }
}


