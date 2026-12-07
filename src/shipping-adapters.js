const carrierResponse = require('./carrier-response');
const { readBoundedJson, readBoundedText } = require('./lib/http-response');

async function readViettelJson(resp, errorMessage = 'Phản hồi từ Viettel Post không đúng định dạng JSON.') {
  try {
    const raw = await readBoundedText(resp, { label: 'Viettel Post' });
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (err) {
    if (err?.status === 502 && /exceeded/.test(err.message || '')) throw err;
    throw fail(errorMessage, 502);
  }
}

const CARRIER_NAMES = Object.freeze({
  viettel: 'Viettel Post',
  jt: 'J&T Express',
  spx: 'Shopee Express (SPX)'
});

function fail(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

const TRACKING_STAGE_RANK = Object.freeze({
  pending: 0,
  created: 1,
  picking: 2,
  delivering: 3,
  return_requested: 4,
  returning: 5,
  delivered: 10,
  returned: 10,
  cancelled: 10
});

function isValidCalendarParts(year, month, day, hour = 0, minute = 0, second = 0) {
  if (year < 2000 || year > 2100) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function parseCarrierEventTime(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) return null;
    const year = raw.getUTCFullYear();
    return year >= 2000 && year <= 2100 ? raw : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw >= 1e11 ? raw : (raw >= 1e9 ? raw * 1000 : NaN);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return null;
    const year = d.getUTCFullYear();
    return year >= 2000 && year <= 2100 ? d : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^\d{10}(?:\d{3})?$/.test(str)) {
    const num = Number(str);
    const ms = str.length === 13 ? num : num * 1000;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return null;
    const year = d.getUTCFullYear();
    return year >= 2000 && year <= 2100 ? d : null;
  }

  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(str);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]);
    const year = Number(dmy[3]);
    const hour = dmy[4] !== undefined ? Number(dmy[4]) : 0;
    const minute = dmy[5] !== undefined ? Number(dmy[5]) : 0;
    const second = dmy[6] !== undefined ? Number(dmy[6]) : 0;
    if (!isValidCalendarParts(year, month, day, hour, minute, second)) return null;
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}+07:00`;
    const parsed = new Date(iso);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }

  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(str);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const hour = ymd[4] !== undefined ? Number(ymd[4]) : 0;
    const minute = ymd[5] !== undefined ? Number(ymd[5]) : 0;
    const second = ymd[6] !== undefined ? Number(ymd[6]) : 0;
    if (!isValidCalendarParts(year, month, day, hour, minute, second)) return null;
    const frac = ymd[7] || '';
    let tz = ymd[8] || '+07:00';
    if (tz !== 'Z' && /^[+-]\d{4}$/.test(tz)) {
      tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
    }
    if (tz !== 'Z') {
      const tzH = Number(tz.slice(1, 3));
      const tzM = Number(tz.slice(4, 6));
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
    }
    const iso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${frac}${tz}`;
    const parsed = new Date(iso);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }

  return null;
}

function hasNonEmptyRawTime(raw) {
  if (raw === null || raw === undefined) return false;
  if (typeof raw === 'string') return raw.trim() !== '';
  return true;
}

function resolveFirstValidCarrierTime(candidates = []) {
  let sawCandidate = false;
  for (const raw of candidates) {
    if (!hasNonEmptyRawTime(raw)) continue;
    sawCandidate = true;
    const parsed = parseCarrierEventTime(raw);
    if (parsed) {
      return { value: parsed, sawCandidate: true, malformed: false };
    }
  }
  return { value: null, sawCandidate, malformed: sawCandidate };
}

function stripVietnameseAccents(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐðÐ]/g, 'd')
    .toLowerCase()
    .replace(/\b(?:tinh|thanh pho|tp\.?|tp)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Danh mục PROVINCE_ID chính thức từ https://partner.viettelpost.vn/v2/categories/listProvinceById?provinceId=-1
// Bao phủ đầy đủ 63 mã tỉnh Viettel Post (1..6, 8..64; không tồn tại ID 7) và 34 đơn vị hành chính sau sáp nhập.
const VIETTEL_PROVINCE_CATALOG_VERSION = '2026.11-vtp-listProvinceById-v2';
const VIETTEL_OFFICIAL_PROVINCES = Object.freeze([
  { id: 1, code: 'HNI', name: 'Hà Nội', aliases: ['ha noi', 'thu do ha noi'] },
  { id: 2, code: 'HCM', name: 'Hồ Chí Minh', aliases: ['ho chi minh', 'hcm', 'sai gon', 'tphcm', 'thu duc'] },
  { id: 3, code: 'HPG', name: 'Hải Phòng', aliases: ['hai phong'] },
  { id: 4, code: 'DNG', name: 'Đà Nẵng', aliases: ['da nang'] },
  { id: 5, code: 'CTO', name: 'Cần Thơ', aliases: ['can tho'] },
  { id: 6, code: 'TGG', name: 'Tiền Giang', aliases: ['tien giang'] },
  { id: 8, code: 'HUG', name: 'Hậu Giang', aliases: ['hau giang'] },
  { id: 9, code: 'DKG', name: 'Đăk Nông', aliases: ['dak nong', 'dac nong'] },
  { id: 10, code: 'VPC', name: 'Vĩnh Phúc', aliases: ['vinh phuc'] },
  { id: 11, code: 'BNH', name: 'Bắc Ninh', aliases: ['bac ninh'] },
  { id: 12, code: 'HDG', name: 'Hải Dương', aliases: ['hai duong'] },
  { id: 13, code: 'HYN', name: 'Hưng Yên', aliases: ['hung yen'] },
  { id: 14, code: 'HNM', name: 'Hà Nam', aliases: ['ha nam'] },
  { id: 15, code: 'NDH', name: 'Nam Định', aliases: ['nam dinh'] },
  { id: 16, code: 'TBH', name: 'Thái Bình', aliases: ['thai binh'] },
  { id: 17, code: 'NBH', name: 'Ninh Bình', aliases: ['ninh binh'] },
  { id: 18, code: 'HGG', name: 'Hà Giang', aliases: ['ha giang'] },
  { id: 19, code: 'CBG', name: 'Cao Bằng', aliases: ['cao bang'] },
  { id: 20, code: 'LCI', name: 'Lào Cai', aliases: ['lao cai'] },
  { id: 21, code: 'BKN', name: 'Bắc Kạn', aliases: ['bac kan', 'bac can'] },
  { id: 22, code: 'LSN', name: 'Lạng Sơn', aliases: ['lang son'] },
  { id: 23, code: 'TQG', name: 'Tuyên Quang', aliases: ['tuyen quang'] },
  { id: 24, code: 'YBN', name: 'Yên Bái', aliases: ['yen bai'] },
  { id: 25, code: 'TNN', name: 'Thái Nguyên', aliases: ['thai nguyen'] },
  { id: 26, code: 'PHO', name: 'Phú Thọ', aliases: ['phu tho'] },
  { id: 27, code: 'BGG', name: 'Bắc Giang', aliases: ['bac giang'] },
  { id: 28, code: 'QNH', name: 'Quảng Ninh', aliases: ['quang ninh'] },
  { id: 29, code: 'LCU', name: 'Lai Châu', aliases: ['lai chau'] },
  { id: 30, code: 'SLA', name: 'Sơn La', aliases: ['son la'] },
  { id: 31, code: 'HBH', name: 'Hòa Bình', aliases: ['hoa binh'] },
  { id: 32, code: 'THA', name: 'Thanh Hóa', aliases: ['thanh hoa'] },
  { id: 33, code: 'NAN', name: 'Nghệ An', aliases: ['nghe an'] },
  { id: 34, code: 'HTH', name: 'Hà Tĩnh', aliases: ['ha tinh'] },
  { id: 35, code: 'QBH', name: 'Quảng Bình', aliases: ['quang binh'] },
  { id: 36, code: 'QTI', name: 'Quảng Trị', aliases: ['quang tri'] },
  { id: 37, code: 'HUE', name: 'Thừa Thiên - Huế', aliases: ['thua thien hue', 'hue'] },
  { id: 38, code: 'QNM', name: 'Quảng Nam', aliases: ['quang nam'] },
  { id: 39, code: 'QNI', name: 'Quảng Ngãi', aliases: ['quang ngai'] },
  { id: 40, code: 'BDH', name: 'Bình Định', aliases: ['binh dinh'] },
  { id: 41, code: 'PYN', name: 'Phú Yên', aliases: ['phu yen'] },
  { id: 42, code: 'KHA', name: 'Khánh Hòa', aliases: ['khanh hoa'] },
  { id: 43, code: 'KTM', name: 'Kon Tum', aliases: ['kon tum'] },
  { id: 44, code: 'GLI', name: 'Gia Lai', aliases: ['gia lai'] },
  { id: 45, code: 'DLK', name: 'Đăk Lăk', aliases: ['dak lak', 'dac lac'] },
  { id: 46, code: 'LDG', name: 'Lâm Đồng', aliases: ['lam dong'] },
  { id: 47, code: 'NTN', name: 'Ninh Thuận', aliases: ['ninh thuan'] },
  { id: 48, code: 'BPC', name: 'Bình Phước', aliases: ['binh phuoc'] },
  { id: 49, code: 'TNH', name: 'Tây Ninh', aliases: ['tay ninh'] },
  { id: 50, code: 'BDG', name: 'Bình Dương', aliases: ['binh duong'] },
  { id: 51, code: 'DNI', name: 'Đồng Nai', aliases: ['dong nai'] },
  { id: 52, code: 'BTN', name: 'Bình Thuận', aliases: ['binh thuan'] },
  { id: 53, code: 'VTU', name: 'Bà Rịa - Vũng Tàu', aliases: ['ba ria vung tau', 'vung tau', 'brvt'] },
  { id: 54, code: 'LAN', name: 'Long An', aliases: ['long an'] },
  { id: 55, code: 'DTP', name: 'Đồng Tháp', aliases: ['dong thap'] },
  { id: 56, code: 'AGG', name: 'An Giang', aliases: ['an giang'] },
  { id: 57, code: 'VLG', name: 'Vĩnh Long', aliases: ['vinh long'] },
  { id: 58, code: 'BTE', name: 'Bến Tre', aliases: ['ben tre'] },
  { id: 59, code: 'KGG', name: 'Kiên Giang', aliases: ['kien giang'] },
  { id: 60, code: 'TVH', name: 'Trà Vinh', aliases: ['tra vinh'] },
  { id: 61, code: 'STG', name: 'Sóc Trăng', aliases: ['soc trang'] },
  { id: 62, code: 'BLU', name: 'Bạc Liêu', aliases: ['bac lieu'] },
  { id: 63, code: 'CMU', name: 'Cà Mau', aliases: ['ca mau'] },
  { id: 64, code: 'DBN', name: 'Điện Biên', aliases: ['dien bien'] }
]);

const VIETTEL_PROVINCE_IDS = (() => {
  const map = {};
  for (const entry of VIETTEL_OFFICIAL_PROVINCES) {
    map[stripVietnameseAccents(entry.name)] = entry.id;
    map[entry.code.toLowerCase()] = entry.id;
    for (const alias of entry.aliases) {
      map[stripVietnameseAccents(alias)] = entry.id;
    }
  }
  return Object.freeze(map);
})();

const dynamicViettelProvinceMap = new Map();
let viettelProvinceLastSyncedAt = null;

function applyViettelProvinceCatalogSnapshot(entries = [], syncedAt = null) {
  if (!Array.isArray(entries) || !entries.length) return 0;
  dynamicViettelProvinceMap.clear();
  for (const item of entries) {
    const key = Array.isArray(item) ? String(item[0] || '').trim() : '';
    const id = Array.isArray(item) ? Number(item[1]) : NaN;
    if (key && Number.isSafeInteger(id) && id > 0) {
      dynamicViettelProvinceMap.set(key, id);
    }
  }
  if (syncedAt) viettelProvinceLastSyncedAt = String(syncedAt);
  return dynamicViettelProvinceMap.size;
}

const VIETTEL_PROVINCE_IPC_KEY = Symbol.for('gaeru.viettelProvinces.ipc');
if (!global[VIETTEL_PROVINCE_IPC_KEY] && typeof process.on === 'function') {
  global[VIETTEL_PROVINCE_IPC_KEY] = true;
  process.on('message', (msg) => {
    if (msg?.type === 'VIETTEL_PROVINCE_CATALOG_SYNC' && Array.isArray(msg.entries)) {
      applyViettelProvinceCatalogSnapshot(msg.entries, msg.syncedAt || null);
    }
  });
}

async function syncViettelProvinceCatalog({ fetcher = fetch } = {}) {
  const resp = await fetcher('https://partner.viettelpost.vn/v2/categories/listProvinceById?provinceId=-1', {
    method: 'GET',
    signal: AbortSignal.timeout(8000),
    redirect: 'error'
  });
  if (!resp.ok) throw fail(`Không tải được danh mục tỉnh Viettel Post (HTTP ${resp.status}).`, 502);
  const body = await readBoundedJson(resp, { label: 'Viettel Post' });
  const rows = Array.isArray(body?.data) ? body.data : (Array.isArray(body) ? body : []);
  if (!rows.length) throw fail('Danh mục tỉnh Viettel Post trả về rỗng.', 502);
  dynamicViettelProvinceMap.clear();
  for (const row of rows) {
    const id = Number(row?.PROVINCE_ID);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const normName = stripVietnameseAccents(row.PROVINCE_NAME);
    if (normName) dynamicViettelProvinceMap.set(normName, id);
    if (row.PROVINCE_CODE) dynamicViettelProvinceMap.set(String(row.PROVINCE_CODE).trim().toLowerCase(), id);
  }
  viettelProvinceLastSyncedAt = new Date().toISOString();
  if (typeof process.send === 'function') {
    try {
      process.send({
        type: 'VIETTEL_PROVINCE_CATALOG_SYNC',
        entries: [...dynamicViettelProvinceMap.entries()],
        syncedAt: viettelProvinceLastSyncedAt,
        timestamp: Date.now()
      });
    } catch (_) {}
  }
  return {
    version: VIETTEL_PROVINCE_CATALOG_VERSION,
    syncedCount: rows.length,
    syncedAt: viettelProvinceLastSyncedAt
  };
}

function resolveViettelProvinceId(city, { strict = true } = {}) {
  const raw = String(city || '').trim();
  const candidates = [raw, raw.split(',')[0] || '', raw.split('-').pop() || '']
    .map(stripVietnameseAccents)
    .filter(Boolean);

  for (const key of candidates) {
    if (dynamicViettelProvinceMap.has(key)) return dynamicViettelProvinceMap.get(key);
    if (Object.prototype.hasOwnProperty.call(VIETTEL_PROVINCE_IDS, key)) return VIETTEL_PROVINCE_IDS[key];
  }

  if (!strict) return null;
  throw fail(
    `Tỉnh/thành phố nhận hàng "${raw || '(trống)'}" chưa khớp danh mục chính thức của Viettel Post. Vui lòng chọn đúng tỉnh/thành phố thay vì gửi mặc định.`,
    400
  );
}

function estimateItemWeightGrams(item) {
  if (Number(item?.weightGrams) > 0) return Math.round(Number(item.weightGrams));
  const text = `${item?.sku || ''} ${item?.productName || ''} ${item?.variantName || ''}`.toLowerCase();
  if (/2m1|tripod|chan\b/.test(text)) return 850;
  if (/p01|gimbal/.test(text)) return 450;
  if (/g1|ultra|m3/.test(text)) return 320;
  if (/k9/.test(text)) return 250;
  return 300;
}

function computeCarrierShipmentPricing(orderData = {}, settings = {}) {
  const subtotalVnd = Math.max(0, Number(orderData.subtotalVnd ?? orderData.subtotal_vnd) || 0);
  const discountVnd = Math.max(0, Number(orderData.discountVnd ?? orderData.discount_vnd) || 0);
  const productPayableVnd = Math.max(0, subtotalVnd - discountVnd);
  const webShippingFeeVnd = Math.max(0, Number(orderData.shippingFeeVnd ?? orderData.shipping_fee_vnd) || 0);

  let weightGrams = Number(orderData.weightGrams);
  if (!Number.isFinite(weightGrams) || weightGrams <= 0) {
    const items = Array.isArray(orderData.items) ? orderData.items : [];
    const computed = items.reduce((sum, item) => {
      const qty = Math.max(1, Number(item?.quantity) || 1);
      const unitWeight = Number(item?.weightGrams) > 0
        ? Math.round(Number(item.weightGrams))
        : (Number(settings?.defaultItemWeightGrams) > 0 ? Math.round(Number(settings.defaultItemWeightGrams)) : estimateItemWeightGrams(item));
      return sum + qty * unitWeight;
    }, 0);
    weightGrams = Math.min(50000, Math.max(100, computed || 500));
  } else {
    weightGrams = Math.min(50000, Math.max(1, Math.round(weightGrams)));
  }

  const explicitCod = (orderData.codAmountVnd ?? orderData.cod_amount_vnd) !== undefined && (orderData.codAmountVnd ?? orderData.cod_amount_vnd) !== null
    ? Math.max(0, Math.round(Number(orderData.codAmountVnd ?? orderData.cod_amount_vnd) || 0))
    : null;
  const effectivePaymentMethod = orderData.paymentMethod ?? orderData.payment_method;
  const effectivePaymentStatus = orderData.paymentStatus ?? orderData.payment_status;
  const effectiveTotalVnd = orderData.totalVnd ?? orderData.total_vnd;
  const isCod = explicitCod !== null
    ? explicitCod > 0
    : (effectivePaymentMethod === 'cod' && effectivePaymentStatus !== 'paid');

  // Khi đơn web đã cộng sẵn shippingFeeVnd vào totalVnd (hoặc shop freeship), người gửi (GAERU) thanh toán cước cho hãng
  // để hãng chỉ thu đúng số tiền khách chốt trên website (tránh ORDER_PAYMENT=2 cộng trùng cước lần 2).
  const requestedPayer = orderData.feePayer || settings?.feePayer || 'sender';
  const feePayer = (requestedPayer === 'receiver' && webShippingFeeVnd === 0) ? 'receiver' : 'sender';

  let carrierCodCollectionVnd = 0;
  if (isCod) {
    if (feePayer === 'receiver') {
      carrierCodCollectionVnd = productPayableVnd;
    } else if (explicitCod !== null) {
      carrierCodCollectionVnd = explicitCod;
    } else if (effectiveTotalVnd !== undefined && effectiveTotalVnd !== null) {
      carrierCodCollectionVnd = Math.max(0, Math.round(Number(effectiveTotalVnd) || 0));
    } else {
      carrierCodCollectionVnd = productPayableVnd + webShippingFeeVnd;
    }
  }

  // Viettel Post ORDER_PAYMENT:
  // 1: Không thu tiền (người gửi trả cước)
  // 2: Thu hộ tiền hàng + cước hãng (người nhận trả thêm cước hãng ngoài MONEY_COLLECTION)
  // 3: Thu hộ đúng MONEY_COLLECTION, người gửi trả cước cho hãng (chuẩn TMĐT khi cước web đã tính trong MONEY_COLLECTION hoặc freeship)
  // 4: Không thu hộ tiền hàng, người nhận tự trả cước hãng
  const viettelOrderPayment = isCod
    ? (feePayer === 'receiver' ? 2 : 3)
    : (feePayer === 'receiver' ? 4 : 1);

  return {
    productPayableVnd,
    webShippingFeeVnd,
    feePayer,
    isCod,
    carrierCodCollectionVnd,
    viettelOrderPayment,
    weightGrams,
    receiverProvinceId: orderData.city ? resolveViettelProvinceId(orderData.city, { strict: false }) : null
  };
}

function normalizeCarrierStatus(carrierId, rawStatus) {
  const s = String(rawStatus ?? '').toLowerCase().trim();
  const normalizedToken = s.replace(/[\s-]+/g, '_');
  const tokens = normalizedToken.split('_').filter(Boolean);
  const hasWord = (list) => list.some(k => tokens.includes(k));
  const isNegatedCancel = tokens.includes('rejected') || tokens.includes('failed') || tokens.includes('denied') || tokens.includes('pending');
  const isRetryableFail = tokens.includes('retry') || tokens.includes('reschedule') || tokens.includes('pending') || tokens.includes('soon');

  if (carrierId === 'viettel' && /^-?\d+$/.test(s)) {
    if (s === '501') return 'delivered';
    if (['107', '503'].includes(s)) return 'cancelled';
    if (s === '504') return 'returned';
    if (s === '502') return 'returning';
    if (s === '505') return 'return_requested';
    if (['105', '200', '202', '300', '320', '400', '500'].includes(s)) return 'delivering';
    if (['100', '102', '103', '104'].includes(s)) return 'picking';
    return 'pending';
  }
  if (['delivered', 'hoanthanh', 'dagiao', 'thanh_cong'].includes(normalizedToken)) {
    return 'delivered';
  }
  if (['return_requested', 'cho_chuyen_hoan', 'cho_xu_ly_hoan', 'cho_hoan', 'return_pending'].includes(normalizedToken)) {
    return 'return_requested';
  }
  if (['returning', 'returning_to_sender', 'dang_hoan', 'chuyen_hoan_ve_buu_cuc', 'returning_soon'].includes(normalizedToken)) {
    return 'returning';
  }
  if (
    !isNegatedCancel &&
    (['cancel', 'cancelled', 'canceled', 'huy', 'huy_don', 'deleted', 'closed'].includes(normalizedToken) ||
      hasWord(['cancelled', 'canceled', 'huy']))
  ) {
    return 'cancelled';
  }
  if (
    !isRetryableFail &&
    (['return', 'returned', 'tra_hang', 'chuyen_hoan', 'that_bai', 'failed', 'refused', 'returned_to_sender', 'delivery_failed'].includes(normalizedToken) ||
      hasWord(['returned', 'refused']))
  ) {
    return 'returned';
  }
  if (['delivering', 'transport', 'shipping', 'danggiao', 'dang_giao', 'xuat_kho', 'luanchuyen', 'on_delivery', 'delivery_failed_retry'].includes(normalizedToken)) {
    return 'delivering';
  }
  if (['picking', 'waiting_pick', 'cho_lay', 'lay_hang', 'da_tiep_nhan', 'ready_to_pick', 'pickup'].includes(normalizedToken)) {
    return 'picking';
  }
  return 'pending';
}

// -----------------------------------------------------------------------------
// 2. Viettel Post Adapter
// -----------------------------------------------------------------------------
const { LRUCache } = require('lru-cache');
const viettelTokenCache = new LRUCache({ max: 512 });

async function getViettelActiveToken(settings, { fetcher = fetch, forceRefresh = false } = {}) {
  const secret = settings?.secret?.trim();
  if (!secret) throw fail('Cần lưu API Token của Viettel Post.', 400);

  if (secret.startsWith('eyJ')) {
    return secret;
  }

  if (!forceRefresh) {
    const cached = viettelTokenCache.get(secret);
    if (cached && cached.expiresAt > Date.now() + 60000) {
      return cached.token;
    }
  }

  const loginUrl = 'https://partner.viettelpost.vn/v2/user/LoginVTP';
  let loginRes;
  try {
    loginRes = await fetcher(loginUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token: secret }),
      signal: AbortSignal.timeout(10000),
      redirect: 'error'
    });
  } catch (err) {
    throw fail('Không thể kết nối máy chủ xác thực Viettel Post (LoginVTP). Kiểm tra mạng hoặc thử lại.', 502);
  }

  if (!loginRes.ok) {
    throw fail('Viettel Post từ chối kết nối LoginVTP (mã HTTP ' + loginRes.status + '). Kiểm tra token bí mật và thử lại.', 502);
  }

  const loginData = await readViettelJson(loginRes, 'Phản hồi từ Viettel Post LoginVTP không đúng định dạng JSON.');

  if (!carrierResponse.succeeded('viettel', loginData) || !loginData.data?.token) {
    const detail = loginData?.message || (loginData?.status ? `Mã phản hồi ${loginData.status}` : 'Mã token bí mật không hợp lệ');
    throw fail('Xác thực Viettel Post qua viettelpost.vn thất bại: ' + detail, 502);
  }

  const jwtToken = loginData.data.token;
  const expiresAt = Number(loginData.data.expired) || (Date.now() + 24 * 60 * 60 * 1000);
  viettelTokenCache.set(secret, { token: jwtToken, expiresAt });
  return jwtToken;
}

async function executeViettelRequest(settings, buildRequestFn, { fetcher = fetch } = {}) {
  const secret = settings?.secret?.trim();
  if (!secret) throw fail('Cần lưu API Token của Viettel Post.', 400);

  let activeToken = secret;
  if (!secret.startsWith('eyJ')) {
    const cached = viettelTokenCache.get(secret);
    if (cached && cached.expiresAt > Date.now() + 60000) {
      activeToken = cached.token;
    }
  }

  let { response, parsed } = await buildRequestFn(activeToken);

  const isInvalidToken = parsed && (parsed.status === 201 || parsed.status === 203 || (typeof parsed.message === 'string' && /token\s*invalid/i.test(parsed.message)));
  if (isInvalidToken && !secret.startsWith('eyJ')) {
    let refreshedJwt = null;
    try {
      const loginUrl = 'https://partner.viettelpost.vn/v2/user/LoginVTP';
      const loginRes = await fetcher(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ token: secret }),
        signal: AbortSignal.timeout(10000),
        redirect: 'error'
      });
      if (loginRes.ok) {
        const loginData = await readViettelJson(loginRes);
        if (carrierResponse.succeeded('viettel', loginData) && loginData.data?.token) {
          refreshedJwt = loginData.data.token;
          const expiresAt = Number(loginData.data.expired) || (Date.now() + 24 * 60 * 60 * 1000);
          viettelTokenCache.set(secret, { token: refreshedJwt, expiresAt });
        }
      }
    } catch (_loginErr) {
      // LoginVTP failed BEFORE any retry request left GAERU; safe to preserve the original 201/203 response.
      refreshedJwt = null;
    }

    // SHIP-RETRY-01: Once a refreshed JWT is obtained and the retry request leaves GAERU, NEVER
    // swallow network/timeout/5xx errors or fall back to the prior token-rejection response.
    if (refreshedJwt) {
      try {
        const retry = await buildRequestFn(refreshedJwt);
        response = retry.response;
        parsed = retry.parsed;
      } catch (retryErr) {
        if (!retryErr?.definitiveRejection && !retryErr?.isCarrierRejected) {
          retryErr.ambiguous = true;
          retryErr.ambiguousCancelState = true;
        }
        throw retryErr;
      }
    }
  }

  return { response, res: parsed };
}
function buildCoInspectionNote(orderData = {}) {
  const allow = orderData.allowCoInspection !== false;
  const prefix = allow ? 'CHO DONG KIEM NGOAI QUAN (khong cam thu)' : 'KHONG DONG KIEM';
  const skuSummary = Array.isArray(orderData.items) && orderData.items.length
    ? orderData.items.map(i => [i.sku || i.productName, i.quantity ? `x${i.quantity}` : ''].filter(Boolean).join(' ')).join(', ')
    : '';
  const userNote = String(orderData.note || '').trim();
  return [prefix, skuSummary, userNote].filter(Boolean).join(' | ').slice(0, 250);
}

const viettelAdapter = {
  async createWaybill(settings, orderData, { fetcher = fetch } = {}) {
    if (!settings.secret) throw fail('Cần lưu API Token của Viettel Post.', 400);
    const url = 'https://partner.viettelpost.vn/v2/order/createOrder';
    const receiverProvinceId = resolveViettelProvinceId(orderData.city, { strict: true });
    const pricing = computeCarrierShipmentPricing(orderData, settings);
    const { isCod, viettelOrderPayment: orderPayment, carrierCodCollectionVnd, weightGrams, productPayableVnd } = pricing;
    let serviceCode = orderData.carrierServiceCode || settings.defaultService || 'LCOD';
    const carrierOrderRef = String(orderData.carrierOrderNumber || orderData.orderNumber || '').trim();
    if (!carrierOrderRef) throw fail('Thiếu mã đơn hàng gửi Viettel Post.', 400);
    const coInspectionAllowed = orderData.allowCoInspection !== false;
    const orderNote = buildCoInspectionNote(orderData);

    const buildPayload = (srv) => ({
      ORDER_NUMBER: carrierOrderRef,
      ORDER_SERVICE: srv,
      SENDER_FULLNAME: settings.pickupName || 'GAERU Store',
      SENDER_ADDRESS: settings.pickupAddress || 'Đại Mỗ, Nam Từ Liêm, Hà Nội',
      SENDER_PHONE: settings.pickupPhone || '0900000000',
      RECEIVER_FULLNAME: orderData.customerName,
      RECEIVER_ADDRESS: `${orderData.address}, ${orderData.city}`,
      RECEIVER_PROVINCE: receiverProvinceId,
      RECEIVER_PHONE: orderData.phone,
      PRODUCT_NAME: (orderData.items || []).map(i => i.productName).join(', ') || 'Thiết bị GAERU',
      PRODUCT_PRICE: productPayableVnd,
      PRODUCT_WEIGHT: weightGrams,
      PRODUCT_TYPE: 'HH',
      ORDER_PAYMENT: orderPayment,
      ORDER_NOTE: orderNote,
      MONEY_COLLECTION: isCod ? carrierCodCollectionVnd : 0,
      TYPE: 1
    });

    let { res } = await executeViettelRequest(settings, async (token) => {
      const resp = await fetcher(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Token': token
        },
        body: JSON.stringify(buildPayload(serviceCode)),
        signal: AbortSignal.timeout(15000),
        redirect: 'error'
      });
      if (!resp.ok) throw fail(`Viettel Post từ chối kết nối (HTTP ${resp.status}).`, 502);
      const data = await readBoundedJson(resp, { label: 'Viettel Post' });
      return { response: resp, parsed: data };
    }, { fetcher });

    // Tự động fallback dịch vụ nếu Viettel Post báo lỗi dịch vụ không áp dụng cho hành trình này
    const isServiceMismatch = res && (
      res.status === 204 ||
      (typeof res.message === 'string' && /ORDER_SERVICE|itinerary|dịch vụ/i.test(res.message))
    );

    if (isServiceMismatch) {
      let fallbackServiceCode = null;
      try {
        const nlpUrl = 'https://partner.viettelpost.vn/v2/order/getPriceAllNlp';
        const { res: nlpRes } = await executeViettelRequest(settings, async (token) => {
          const resp = await fetcher(nlpUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Token': token },
            body: JSON.stringify({
              SENDER_ADDRESS: settings.pickupAddress || 'Hà Nội',
              RECEIVER_ADDRESS: `${orderData.address}, ${orderData.city}`,
              RECEIVER_PROVINCE: receiverProvinceId,
              PRODUCT_TYPE: 'HH',
              PRODUCT_WEIGHT: weightGrams,
              PRODUCT_PRICE: productPayableVnd,
              MONEY_COLLECTION: isCod ? carrierCodCollectionVnd : 0,
              PRODUCT_LENGTH: 0,
              PRODUCT_WIDTH: 0,
              PRODUCT_HEIGHT: 0,
              TYPE: 1
            }),
            signal: AbortSignal.timeout(8000),
            redirect: 'error'
          });
          if (!resp.ok) throw fail('Không thể kiểm tra dịch vụ NLP Viettel Post.', 502);
          const parsedData = await readBoundedJson(resp, { label: 'Viettel Post' });
          return { response: resp, parsed: parsedData };
        }, { fetcher });

        const extractServices = d => Array.isArray(d) ? d : (Array.isArray(d?.RESULT) ? d.RESULT : (Array.isArray(d?.data) ? d.data : []));
        const services = extractServices(nlpRes);
        const alternatives = services.filter(s => s && s.MA_DV_CHINH && s.MA_DV_CHINH !== serviceCode);
        const viableService = alternatives.find(s => Number(s.GIA_CUOC) > 0) || alternatives[0] || null;
        if (viableService?.MA_DV_CHINH) {
          fallbackServiceCode = viableService.MA_DV_CHINH;
        }
      } catch (_nlpErr) {
        // Read-only NLP discovery failed BEFORE any fallback createOrder left GAERU; safe to keep initial 204 rejection.
        fallbackServiceCode = null;
      }

      // SHIP-RETRY-01: Once a fallback createOrder leaves GAERU, NEVER catch and revert to the
      // prior 204 service-mismatch rejection; let ambiguous network/5xx errors propagate as unknown.
      if (fallbackServiceCode) {
        serviceCode = fallbackServiceCode;
        try {
          const retryResult = await executeViettelRequest(settings, async (token) => {
            const resp = await fetcher(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Token': token },
              body: JSON.stringify(buildPayload(serviceCode)),
              signal: AbortSignal.timeout(15000),
              redirect: 'error'
            });
            if (!resp.ok) throw fail(`Viettel Post từ chối kết nối thử lại (HTTP ${resp.status}).`, 502);
            const data = await readBoundedJson(resp, { label: 'Viettel Post' });
            return { response: resp, parsed: data };
          }, { fetcher });
          res = retryResult.res;
        } catch (retryErr) {
          if (!retryErr?.definitiveRejection && !retryErr?.isCarrierRejected) {
            retryErr.ambiguous = true;
          }
          throw retryErr;
        }
      }
    }

    const isSuccess = carrierResponse.succeeded('viettel', res);
    if (!isSuccess) {
      const err = fail(`Viettel Post báo lỗi tạo vận đơn: ${res?.message || 'Lỗi tạo đơn'}`, 502);
      err.isCarrierRejected = true;
      err.rawResponse = res;
      throw err;
    }

    const trackingNumber = carrierResponse.trackingNumber(res.data?.ORDER_NUMBER, 'viettel');
    const feeVnd = carrierResponse.fee(res.data?.MONEY_TOTAL);
    const labelUrl = `https://partner.viettelpost.vn/v2/print?orderNumber=${encodeURIComponent(trackingNumber)}`;

    return {
      success: true,
      carrierId: 'viettel',
      carrierName: CARRIER_NAMES.viettel,
      trackingNumber,
      carrierOrderId: carrierOrderRef,
      shippingFeeVnd: feeVnd,
      coInspectionAllowed,
      estimatedDelivery: null,
      labelUrl,
      rawResponse: res
    };
  },

  async cancelWaybill(settings, { trackingNumber }, { fetcher = fetch } = {}) {
    if (!settings.secret) throw fail('Cần API Token Viettel Post.', 400);
    const url = 'https://partner.viettelpost.vn/v2/order/UpdateOrder';
    const { res } = await executeViettelRequest(settings, async (token) => {
      const resp = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Token': token },
        body: JSON.stringify({ TYPE: 4, ORDER_NUMBER: trackingNumber }),
        signal: AbortSignal.timeout(12000),
        redirect: 'error'
      });
      if (!resp.ok) {
        const isDefinitive4xx = resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429;
        throw Object.assign(
          fail(`Viettel Post hủy đơn thất bại (HTTP ${resp.status}).`, 502),
          isDefinitive4xx ? { definitiveRejection: true } : { ambiguousCancelState: true }
        );
      }
      const data = await readBoundedJson(resp, { label: 'Viettel Post' });
      return { response: resp, parsed: data };
    }, { fetcher });

    const isTokenError = Boolean(
      res && (
        res.status === 201 ||
        res.status === 203 ||
        res.status === 204 ||
        (typeof res.message === 'string' && /token\s*invalid/i.test(res.message))
      )
    );
    const isAlreadyCancelled = Boolean(
      res &&
      !isTokenError &&
      typeof res.message === 'string' &&
      /^(?:đơn hàng|vận đơn)(?:\s+này)?\s*đã\s*(?:được\s*|bị\s*)?hủy\s*[!.]?$/i.test(res.message.trim())
    );
    if (!carrierResponse.succeeded('viettel', res) && !isAlreadyCancelled) {
      throw Object.assign(
        fail(`Viettel Post từ chối hủy: ${res?.message || 'Lỗi'}`, 502),
        { definitiveRejection: true, isCarrierRejected: true }
      );
    }
    return { success: true, cancelled: true, message: isAlreadyCancelled ? 'Đơn hàng đã được xác nhận hủy trên hệ thống Viettel Post.' : 'Đã hủy vận đơn Viettel Post thành công.' };
  },

  async queryTracking(settings, { trackingNumber }, { fetcher = fetch } = {}) {
    const url = 'https://partner.viettelpost.vn/v2/order/getTracking';
    const { res } = await executeViettelRequest(settings, async (token) => {
      const resp = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Token': token },
        body: JSON.stringify({ ORDER_NUMBER: trackingNumber }),
        signal: AbortSignal.timeout(12000),
        redirect: 'error'
      });
      if (!resp.ok) {
        if (resp.status === 405 || resp.status === 404) {
          throw fail(`Cổng API Viettel Post tạm thời không hỗ trợ tra cứu trực tiếp qua REST (HTTP ${resp.status}). Vui lòng bấm 'Tra cứu trên cổng hãng ↗' để xem chi tiết hành trình.`, 502);
        }
        throw fail(`Viettel Post tra cứu thất bại (HTTP ${resp.status}).`, 502);
      }
      const data = await readBoundedJson(resp, { label: 'Viettel Post' });
      return { response: resp, parsed: data };
    }, { fetcher });

    if (!carrierResponse.succeeded('viettel', res)) throw fail('Viettel Post chưa xác nhận kết quả tra cứu.', 502);
    const data = Array.isArray(res.data) ? res.data : [];
    const observedAt = new Date().toISOString();
    const mappedHistory = data.map((d, index) => {
      const rawDate = (typeof d?.DATE === 'string' && d.DATE.trim())
        ? d.DATE.trim()
        : ((typeof d?.ORDER_STATUSDATE === 'string' && d.ORDER_STATUSDATE.trim()) ? d.ORDER_STATUSDATE.trim() : null);
      const parsed = rawDate ? parseCarrierEventTime(rawDate) : null;
      const providerEventAt = parsed ? parsed.toISOString() : null;
      const normalized = normalizeCarrierStatus('viettel', d?.ORDER_STATUS);
      return {
        providerEventAt,
        observedAt,
        timestamp: providerEventAt,
        status: normalized,
        rawStatus: String(d?.ORDER_STATUS ?? ''),
        location: d?.LOCATION || '',
        description: d?.STATUS_NAME || '',
        _parsedMs: parsed ? parsed.getTime() : null,
        _rank: TRACKING_STAGE_RANK[normalized] || 0,
        _index: index
      };
    });

    // Authoritative status selection resilient to out-of-order provider history arrays:
    // highest progression rank wins; within the same rank, latest valid provider timestamp wins.
    let authoritative = null;
    for (const entry of mappedHistory) {
      if (!authoritative) {
        authoritative = entry;
        continue;
      }
      if (entry._rank > authoritative._rank) {
        authoritative = entry;
      } else if (entry._rank === authoritative._rank) {
        if (entry._parsedMs !== null && authoritative._parsedMs !== null) {
          if (entry._parsedMs > authoritative._parsedMs || (entry._parsedMs === authoritative._parsedMs && entry._index > authoritative._index)) {
            authoritative = entry;
          }
        } else if (entry._parsedMs !== null && authoritative._parsedMs === null) {
          authoritative = entry;
        } else if (entry._parsedMs === null && authoritative._parsedMs === null && entry._index > authoritative._index) {
          authoritative = entry;
        }
      }
    }

    const rawStatus = authoritative?.rawStatus || res.status_name || 'pending';
    const finalStatus = authoritative ? authoritative.status : normalizeCarrierStatus('viettel', rawStatus);

    // VT-01: Delivery event time MUST come strictly from a 'delivered' entry with a valid provider date.
    // Never synthesize new Date() and never borrow timestamps from non-delivered entries.
    let providerEventAt = null;
    if (finalStatus === 'delivered') {
      const deliveredWithTime = mappedHistory
        .filter(e => e.status === 'delivered' && e._parsedMs !== null)
        .sort((a, b) => a._parsedMs - b._parsedMs || a._index - b._index);
      providerEventAt = deliveredWithTime.length > 0 ? deliveredWithTime[0].providerEventAt : null;
    } else if (authoritative?.providerEventAt) {
      providerEventAt = authoritative.providerEventAt;
    }

    const cleanHistory = mappedHistory.map(({ _parsedMs, _rank, _index, ...publicEntry }) => publicEntry);

    return {
      success: true,
      carrierId: 'viettel',
      trackingNumber,
      carrierStatusRaw: String(rawStatus),
      status: finalStatus,
      statusDescription: authoritative?.description || 'Đang cập nhật hành trình',
      eventTime: providerEventAt,
      providerEventAt,
      verifiedDeliveryAt: finalStatus === 'delivered' ? providerEventAt : null,
      deliveryTimeVerified: finalStatus === 'delivered' && Boolean(providerEventAt),
      observedAt,
      history: cleanHistory
    };
  },

  async quoteShippingFee(settings, { city, district, address, weightGrams = 500, totalVnd = 0, codAmountVnd = 0 }, { fetcher = fetch } = {}) {
    const url = 'https://partner.viettelpost.vn/v2/order/getPriceAllNlp';
    const receiverProvince = resolveViettelProvinceId(city, { strict: true });
    const receiverAddress = [address, district, city].filter(Boolean).join(', ');
    const pricing = computeCarrierShipmentPricing({
      city,
      weightGrams,
      subtotalVnd: totalVnd,
      totalVnd,
      codAmountVnd
    }, settings);
    const { res } = await executeViettelRequest(settings, async (token) => {
      const resp = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Token': token },
        body: JSON.stringify({
          SENDER_ADDRESS: settings.pickupAddress || 'Hà Nội',
          RECEIVER_ADDRESS: receiverAddress,
          RECEIVER_PROVINCE: receiverProvince,
          PRODUCT_TYPE: 'HH',
          PRODUCT_WEIGHT: pricing.weightGrams,
          PRODUCT_PRICE: pricing.productPayableVnd,
          MONEY_COLLECTION: pricing.isCod ? pricing.carrierCodCollectionVnd : 0,
          PRODUCT_LENGTH: 0,
          PRODUCT_WIDTH: 0,
          PRODUCT_HEIGHT: 0,
          TYPE: 1
        }),
        signal: AbortSignal.timeout(8000),
        redirect: 'error'
      });
      if (!resp.ok) throw fail('Viettel Post không phản hồi cước phí.', 502);
      const data = await readBoundedJson(resp, { label: 'Viettel Post' });
      return { response: resp, parsed: data };
    }, { fetcher });

    const extractServices = d => Array.isArray(d) ? d : (Array.isArray(d?.RESULT) ? d.RESULT : (Array.isArray(d?.data) ? d.data : []));
    const rows = extractServices(res);
    if (!rows.length && !carrierResponse.succeeded('viettel', res)) throw fail('Viettel Post chưa xác nhận báo giá.', 502);
    const best = rows.find(r => r.GIA_CUOC > 0) || rows[0];
    const feeVnd = carrierResponse.fee(best?.GIA_CUOC, { required: true });
    return {
      success: true,
      carrierId: 'viettel',
      carrierName: CARRIER_NAMES.viettel,
      feeVnd,
      estimatedDays: 2,
      carrierService: best?.TEN_DICHVU || 'Chuyển phát nhanh Viettel Post'
    };
  }
};

// -----------------------------------------------------------------------------
// 3. SPX (Shopee Express) Adapter
// -----------------------------------------------------------------------------

const spxAdapter = {
  async createWaybill(settings, orderData, { fetcher = fetch } = {}) {
    if (!settings.secret || !settings.accountId) throw fail('Cần Shop ID và Token SPX.', 400);
    const url = 'https://spx.vn/api/v2/fleet_order/create';
    const headers = { 'Content-Type': 'application/json', 'Token': settings.secret };
    if (settings.partnerCode) headers['X-Client-Source'] = settings.partnerCode;

    const carrierOrderRef = String(orderData.carrierOrderNumber || orderData.orderNumber || '').trim();
    if (!carrierOrderRef) throw fail('Thiếu mã đơn hàng gửi SPX.', 400);
    const coInspectionAllowed = orderData.allowCoInspection !== false;
    const payload = {
      shop_id: settings.accountId,
      order_id: carrierOrderRef,
      recipient: {
        name: orderData.customerName,
        phone: orderData.phone,
        address: orderData.address,
        city: orderData.city
      },
      cod_amount: Number(orderData.codAmountVnd) || 0,
      weight: Number(orderData.weightGrams) || 500,
      mutual_check: coInspectionAllowed ? 1 : 0,
      note: buildCoInspectionNote(orderData)
    };

    const response = await fetcher(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000), redirect: 'error' });
    if (!response.ok) throw fail(`SPX từ chối kết nối (HTTP ${response.status}).`, 502);
    const res = await readBoundedJson(response, { label: 'SPX' });
    const ok = carrierResponse.succeeded('spx', res);
    if (!ok) throw fail(`SPX báo lỗi tạo đơn: ${res.message || 'Lỗi SPX'}`, 502);

    const trackingNumber = carrierResponse.trackingNumber(res.data?.tracking_number ?? res.tracking_number, 'spx');
    const feeVnd = carrierResponse.fee(res.data?.fee);
    const labelUrl = `https://spx.vn/api/v2/fleet_order/print?tracking_number=${encodeURIComponent(trackingNumber)}`;

    return {
      success: true,
      carrierId: 'spx',
      carrierName: CARRIER_NAMES.spx,
      trackingNumber,
      carrierOrderId: carrierOrderRef,
      shippingFeeVnd: feeVnd,
      coInspectionAllowed,
      estimatedDelivery: null,
      labelUrl,
      rawResponse: res
    };
  },

  async cancelWaybill(settings, { trackingNumber }, { fetcher = fetch } = {}) {
    const url = 'https://spx.vn/api/v2/fleet_order/cancel';
    const headers = { 'Content-Type': 'application/json', 'Token': settings.secret };
    if (settings.partnerCode) headers['X-Client-Source'] = settings.partnerCode;

    const response = await fetcher(url, { method: 'POST', headers, body: JSON.stringify({ tracking_number: trackingNumber, shop_id: settings.accountId }), signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!response.ok) {
      const isDefinitive4xx = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
      throw Object.assign(
        fail(`SPX hủy đơn thất bại (HTTP ${response.status}).`, 502),
        isDefinitive4xx ? { definitiveRejection: true } : { ambiguousCancelState: true }
      );
    }
    const res = await readBoundedJson(response, { label: 'SPX' });
    if (!carrierResponse.succeeded('spx', res)) {
      throw Object.assign(fail('SPX chưa xác nhận hủy vận đơn.', 502), { definitiveRejection: true });
    }
    return { success: true, cancelled: true, message: 'Đã hủy vận đơn SPX thành công.' };
  },

  async queryTracking(settings, { trackingNumber }, { fetcher = fetch } = {}) {
    const url = `https://spx.vn/api/v2/fleet_order/tracking/open_api?shop_id=${encodeURIComponent(settings.accountId)}&tracking_number=${encodeURIComponent(trackingNumber)}`;
    const headers = { 'Token': settings.secret };
    if (settings.partnerCode) headers['X-Client-Source'] = settings.partnerCode;

    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!response.ok) throw fail(`SPX tra cứu thất bại (HTTP ${response.status}).`, 502);
    const res = await readBoundedJson(response, { label: 'SPX' });
    if (!carrierResponse.succeeded('spx', res)) throw fail('SPX chưa xác nhận kết quả tra cứu.', 502);
    const rawStatus = res.data?.status || 'pending';
    const normalizedStatus = normalizeCarrierStatus('spx', rawStatus);
    const observedAt = new Date().toISOString();

    // VT-02 + VT-03 (fail-closed): Keep SPX status-event clock (`providerEventAt`) and verified
    // delivery-evidence clock (`verifiedDeliveryAt`) strictly independent. Never promote generic
    // `event_time`/`update_time` into `verifiedDeliveryAt`, and never substitute `delivered_time`
    // into the status-event ordering clock.
    const rawHistory = Array.isArray(res.data?.tracking_list)
      ? res.data.tracking_list
      : (Array.isArray(res.data?.history) ? res.data.history : []);
    const mappedHistory = rawHistory.map((item, index) => {
      const itemRawStatus = item?.status || item?.tracking_code || '';
      const itemStatus = normalizeCarrierStatus('spx', itemRawStatus);
      const itemTimeRes = resolveFirstValidCarrierTime([
        item?.delivered_time,
        item?.delivery_time,
        item?.actual_time,
        item?.timestamp,
        item?.event_time,
        item?.time
      ]);
      const itemParsed = itemTimeRes.value;
      const itemEventAt = itemParsed ? itemParsed.toISOString() : null;
      return {
        providerEventAt: itemEventAt,
        observedAt,
        timestamp: itemEventAt,
        status: itemStatus,
        rawStatus: String(itemRawStatus),
        location: item?.location || item?.current_location || '',
        description: item?.message || item?.description || item?.status_description || String(itemRawStatus),
        _parsedMs: itemParsed ? itemParsed.getTime() : null,
        _index: index
      };
    });

    const explicitDeliveryRes = resolveFirstValidCarrierTime([res.data?.delivered_time, res.data?.delivery_time]);
    let verifiedDeliveryAt = null;
    if (normalizedStatus === 'delivered') {
      if (explicitDeliveryRes.value) {
        verifiedDeliveryAt = explicitDeliveryRes.value.toISOString();
      } else {
        const deliveredEvents = mappedHistory
          .filter((entry) => entry.status === 'delivered' && entry._parsedMs !== null)
          .sort((a, b) => a._parsedMs - b._parsedMs || a._index - b._index);
        verifiedDeliveryAt = deliveredEvents.length > 0 ? deliveredEvents[0].providerEventAt : null;
      }
    }

    const statusEventRes = resolveFirstValidCarrierTime([res.data?.timestamp, res.data?.event_time]);
    const unverifiedUpdateRes = resolveFirstValidCarrierTime([res.data?.update_time, res.data?.event_time]);
    const history = mappedHistory.map(({ _parsedMs, _index, ...publicEntry }) => publicEntry);
    const lastHistoryEventAt = history.length > 0 ? (history[history.length - 1]?.providerEventAt || null) : null;

    let providerEventAt = null;
    let eventTimeMalformed = false;
    if (normalizedStatus === 'delivered') {
      providerEventAt = statusEventRes.value ? statusEventRes.value.toISOString() : null;
      eventTimeMalformed = statusEventRes.malformed;
    } else {
      const nonDeliveredEventRes = statusEventRes.value
        ? statusEventRes
        : resolveFirstValidCarrierTime([res.data?.update_time, lastHistoryEventAt]);
      providerEventAt = nonDeliveredEventRes.value ? nonDeliveredEventRes.value.toISOString() : null;
      eventTimeMalformed = statusEventRes.malformed && !nonDeliveredEventRes.value;
    }

    return {
      success: true,
      carrierId: 'spx',
      trackingNumber,
      carrierStatusRaw: rawStatus,
      status: normalizedStatus,
      statusDescription: res.data?.status_description || rawStatus,
      eventTime: providerEventAt,
      providerEventAt,
      eventTimeMalformed,
      verifiedDeliveryAt,
      deliveryTimeVerified: normalizedStatus === 'delivered' && Boolean(verifiedDeliveryAt),
      unverifiedUpdatedAt: normalizedStatus === 'delivered' && !verifiedDeliveryAt && unverifiedUpdateRes.value
        ? unverifiedUpdateRes.value.toISOString()
        : null,
      observedAt,
      history
    };
  },

  async quoteShippingFee() {
    throw fail('Chưa tích hợp API báo giá SPX; sử dụng bảng phí niêm yết của website.', 501);
  }
};

const adapters = {
  viettel: viettelAdapter,
  spx: spxAdapter
};

function getAdapter(carrierId) {
  const adapter = Object.hasOwn(adapters, carrierId) && adapters[carrierId];
  if (!adapter) throw fail(`Chưa hỗ trợ adapter cho hãng vận chuyển: ${carrierId}`, 400);
  return adapter;
}

module.exports = {
  CARRIER_NAMES,
  normalizeCarrierStatus,
  parseCarrierEventTime,
  resolveFirstValidCarrierTime,
  resolveViettelProvinceId,
  applyViettelProvinceCatalogSnapshot,
  syncViettelProvinceCatalog,
  VIETTEL_PROVINCE_CATALOG_VERSION,
  VIETTEL_OFFICIAL_PROVINCES,
  computeCarrierShipmentPricing,
  getAdapter,
  adapters,
  viettelAdapter,
  spxAdapter,
  viettelTokenCache,
  getViettelActiveToken,
  executeViettelRequest
};
