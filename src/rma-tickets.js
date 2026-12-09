'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const { requirePermission } = require('./staff-access');
const { withTransaction } = require('./db');
const { appendAudit } = require('./audit');
const { getCarrierTrackingUrl } = require('./tracking-api');
const { parseBearerToken } = require('./lib/bearer-token');
const { rmaStaffResponse } = require('./lib/rma-response');
const { CSRF_HEADER, equalCsrfTokens, rejectCsrf } = require('./security');

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.byteLength === bufB.byteLength && crypto.timingSafeEqual(bufA, bufB);
}

function hashRmaToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function matchesStoredRmaToken(provided, storedToken, storedHash = null) {
  if (typeof provided !== 'string' || !provided.trim()) return false;
  const raw = provided.trim();
  const digest = hashRmaToken(raw);
  if (storedHash && safeTokenEqual(digest, String(storedHash))) return true;
  if (typeof storedToken === 'string' && storedToken.startsWith('sha256:')) {
    return safeTokenEqual('sha256:' + digest, storedToken);
  }
  return safeTokenEqual(raw, storedToken);
}

const RETURN_WAREHOUSE_ADDRESS = Object.freeze({
  facility: 'Trung tâm Tiếp nhận Bảo hành & Đổi trả GAERU',
  address: 'Thôn 2, Xã Rạng Đông, Tỉnh Ninh Bình',
  contactName: 'Bộ phận Hậu Mãi & RMA - GAERU',
  contactPhone: '082 919 1080',
  instructions: 'Quý khách vui lòng dán hoặc ghi rõ Mã RMA trên vỏ kiện hàng gửi về kho, bảo đảm có đầy đủ hộp và phụ kiện đi kèm theo chính sách đổi trả.'
});

/**
 * Generate a human-readable unique RMA Number.
 * Format: RMA-YYMMDD-XXXX (e.g. RMA-261102-9AF1)
 */
function generateRmaNumber(nowMs = Date.now()) {
  const vnIso = new Date(nowMs + 7 * 60 * 60 * 1000).toISOString();
  const yymmdd = vnIso.slice(2, 10).replaceAll('-', '');
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `RMA-${yymmdd}-${rand}`;
}

/**
 * Generate a cryptographically secure capability token for guest/customer RMA access.
 */
function generateRmaToken() {
  return crypto.randomBytes(24).toString('hex');
}

/**
 * Update Inbound Logistics for an RMA ticket.
 * Customer or guest provides the courier name and waybill tracking number when shipping parcel back to warehouse.
 */
async function updateRmaInboundTracking(pool, {
  rmaNumber,
  token = null,
  phone = null,
  inboundCarrier,
  inboundTrackingNumber,
  actor = null,
  audit = appendAudit
}) {
  return await withTransaction(pool, async (client) => {
    const reference = (await client.query('SELECT id FROM order_after_sales WHERE rma_number=$1', [rmaNumber])).rows[0];
    if (!reference) throw fail('Không tìm thấy phiếu RMA.', 404);
    const row = await require('./rma-exchange').lockCase(client, reference.id);

    // Verify capability token (hashed or legacy), guest phone challenge (for non-anonymized guest orders), or order ownership (fail closed)
    const { normalizePhone, isAnonymizedOrder } = require('./tracking-api');
    const tokenOk = matchesStoredRmaToken(token, row.rma_token, row.rma_token_hash);
    const ownerOk = Boolean(actor?.id && row.customer_id && actor.id === row.customer_id);
    const anonymized = isAnonymizedOrder(row);
    const inputPhone = normalizePhone(phone || '');
    const orderPhone = normalizePhone(row.phone || '');
    const guestPhoneOk = Boolean(!anonymized && !row.customer_id && inputPhone.length >= 9 && orderPhone.length >= 9 && !/^0+$/.test(orderPhone) && inputPhone.slice(-9) === orderPhone.slice(-9));
    if (!tokenOk && !ownerOk && !guestPhoneOk) {
      throw fail('Mã xác thực RMA (Token) không hợp lệ hoặc bạn không có quyền cập nhật phiếu này.', 403);
    }
    if (['resolved', 'rejected'].includes(row.status)) {
      throw fail('Phiếu RMA đã đóng, không thể cập nhật vận đơn.', 409);
    }
    if (row.status === 'received' || row.inbound_status === 'delivered_to_warehouse') {
      throw fail('Kho đã tiếp nhận hàng hoàn, không thể thay đổi vận đơn gửi về.', 409);
    }

    const cleanCarrier = String(inboundCarrier || '').trim();
    const cleanTracking = String(inboundTrackingNumber || '').trim().toUpperCase();

    if (!cleanCarrier || !cleanTracking) {
      throw fail('Vui lòng cung cấp đơn vị vận chuyển và mã vận đơn gửi về kho.', 400);
    }

    const updated = (await client.query(
      `UPDATE order_after_sales
       SET inbound_carrier = $2,
           inbound_tracking_number = $3,
           inbound_status = 'in_transit',
           version = version + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [row.id, cleanCarrier, cleanTracking]
    )).rows[0];

    if (audit) {
      await audit(client, {
        actor: actor || { username: row.email || 'customer', source: 'rma_token' },
        action: 'rma.inbound.update',
        entityType: 'order_after_sales',
        entityId: row.id,
        metadata: {
          rmaNumber: row.rma_number,
          inboundCarrier: cleanCarrier,
          inboundTrackingNumber: cleanTracking
        }
      });
    }

    return updated;
  }).then((res) => {
    try {
      require('./realtime-sse').publishAdminEvent('after_sales:update', {
        id: res?.id,
        orderId: res?.order_id,
        rmaNumber: res?.rma_number,
        inboundCarrier: res?.inbound_carrier,
        inboundTrackingNumber: res?.inbound_tracking_number,
        inboundStatus: res?.inbound_status
      });
    } catch (_) {}
    return res;
  });
}

/**
 * Admin updates Outbound Logistics & Technical Inspection for an RMA ticket.
 */
async function updateRmaLogisticsByAdmin(pool, {
  caseId,
  version = null,
  inboundStatus = null,
  outboundCarrier = null,
  outboundTrackingNumber = null,
  outboundStatus = null,
  inspectionNotes = null,
  restockEligible = null,
  actor,
  audit = appendAudit
}) {
  return await withTransaction(pool, async (client) => {
    const row = await require('./rma-exchange').lockCase(client, caseId, version);

    if (['resolved', 'rejected'].includes(row.status)) {
      throw fail('Phiếu RMA đã đóng; không thể thay đổi kết quả thẩm định hoặc điều phối kho.', 409);
    }
    if (restockEligible !== null && !actor?.permissions?.includes('inventory.approve')) throw fail('Cần quyền duyệt kho để xác nhận hàng đủ điều kiện tái nhập tồn bán.', 403);
    const issue = await require('./rma-exchange').readIssue(client, caseId);
    const outboundChange = (outboundStatus && outboundStatus !== 'none') || String(outboundTrackingNumber || '').trim() || String(outboundCarrier || '').trim();
    if (outboundChange && (!issue || row.kind !== 'return' || row.return_type !== 'exchange' || row.status !== 'received')) {
      throw fail('Cần chứng từ xuất kho đổi mới đang hiệu lực trước khi ghi vận đơn hoặc xác nhận giao.', 409);
    }
    if (issue) {
      if (inboundStatus && inboundStatus !== 'delivered_to_warehouse') throw fail('Đã xuất hàng đổi; không thể bỏ xác nhận đã nhận hàng về kho.', 409);
      const current = row.outbound_status || 'none', target = outboundStatus || current;
      const allowed = { none: ['preparing'], preparing: ['preparing', 'in_transit'], in_transit: ['in_transit', 'delivered'], delivered: ['delivered'] };
      if (!allowed[current]?.includes(target)) throw fail('Bước giao hàng đổi không hợp lệ. Hoàn lại chứng từ trước khi hủy xuất hàng.', 409);
      const carrier = outboundCarrier === null ? row.outbound_carrier : outboundCarrier;
      const tracking = outboundTrackingNumber === null ? row.outbound_tracking_number : outboundTrackingNumber;
      if (['in_transit', 'delivered'].includes(target) && (!String(carrier || '').trim() || String(tracking || '').trim().length < 4)) throw fail('Nhập đơn vị vận chuyển và mã vận đơn đối soát trước khi ghi đang giao/đã giao.', 409);
      if (['in_transit', 'delivered'].includes(current) && ((outboundCarrier !== null && outboundCarrier !== row.outbound_carrier) || (outboundTrackingNumber !== null && outboundTrackingNumber !== row.outbound_tracking_number))) throw fail('Hàng đã bàn giao; không thể thay vận đơn đã ghi nhận.', 409);
    }

    const updates = [];
    const values = [caseId];
    let idx = 2;

    if (inboundStatus) {
      updates.push(`inbound_status = $${idx++}`);
      values.push(inboundStatus);
    }
    if (outboundCarrier !== null) {
      updates.push(`outbound_carrier = $${idx++}`);
      values.push(outboundCarrier);
    }
    if (outboundTrackingNumber !== null) {
      updates.push(`outbound_tracking_number = $${idx++}`);
      values.push(outboundTrackingNumber);
    }
    if (outboundStatus) {
      updates.push(`outbound_status = $${idx++}`);
      values.push(outboundStatus);
    }
    if (inspectionNotes !== null) {
      updates.push(`inspection_notes = $${idx++}`);
      values.push(inspectionNotes);
    }
    if (restockEligible !== null) {
      updates.push(`restock_eligible = $${idx++}`);
      values.push(Boolean(restockEligible));
    }

    if (!updates.length) return row;

    updates.push('version = version + 1', 'updated_at = now()');

    const updated = (await client.query(
      `UPDATE order_after_sales
       SET ${updates.join(', ')}
       WHERE id = $1
       RETURNING *`,
      values
    )).rows[0];

    if (audit) {
      await audit(client, {
        actor,
        action: 'rma.logistics.admin_update',
        entityType: 'order_after_sales',
        entityId: caseId,
        metadata: {
          rmaNumber: row.rma_number,
          inboundStatus,
          outboundCarrier,
          outboundTrackingNumber,
          outboundStatus,
          inspectionNotes
        }
      });
    }

    return updated;
  });
}

/**
 * Express router for RMA endpoints (Public tracking + Token authorization).
 */
function createRmaApi(pool, config = {}) {
  const router = express.Router();
  const { sharedStore } = require('./security-hardening');

  const rmaLimiter = rateLimit({
    ...sharedStore(pool, config, 'rma-public'),
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Bạn đã thực hiện quá nhiều yêu cầu. Vui lòng thử lại sau 1 phút.' }
  });

  const hasQueryCredential = (req) => Boolean(
    req.query && (
      Object.prototype.hasOwnProperty.call(req.query, 'token') ||
      Object.prototype.hasOwnProperty.call(req.query, 'phone')
    )
  );

  // 1. GET /api/rma/:rmaNumber (header/session only) & POST /api/rma/:rmaNumber/lookup (body/header/session)
  // SEC-02: Never accept RMA capability token or phone in URL query string.
  const handleRmaLookup = async (req, res, next) => {
    try {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      if (hasQueryCredential(req)) {
        return res.status(400).json({
          error: 'Không gửi mã bảo mật RMA (token) hoặc số điện thoại qua URL query string. Hãy dùng header X-RMA-Token hoặc POST /api/rma/:rmaNumber/lookup.'
        });
      }
      const rmaNumber = String(req.params.rmaNumber).trim().toUpperCase();
      const bearerToken = parseBearerToken(req.headers.authorization);
      const isPost = req.method === 'POST';
      const token = String((isPost ? req.body?.token : '') || req.headers['x-rma-token'] || bearerToken || '').trim();
      const phone = String((isPost ? req.body?.phone : '') || '').trim();

      if (!token && !phone && !req.session?.customer?.id && !req.admin) {
        return res.status(403).json({ error: 'Vui lòng cung cấp mã bảo mật RMA (Token) hoặc đăng nhập tài khoản để tra cứu.' });
      }

      const result = await pool.query(
        `SELECT a.*, o.order_number, o.customer_id, o.customer_name, o.phone, o.email, o.address, o.city, o.anonymized_at
         FROM order_after_sales a
         JOIN orders o ON o.id = a.order_id
         WHERE a.rma_number = $1`,
        [rmaNumber]
      );

      const item = result.rows[0];
      if (!item) {
        return res.status(404).json({ error: 'Không tìm thấy phiếu RMA.' });
      }

      // Check access permission: capability token (hashed/legacy), guest phone suffix (non-anonymized guest orders only), order owner session, or admin
      const { normalizePhone, isAnonymizedOrder } = require('./tracking-api');
      const tokenMatches = matchesStoredRmaToken(token, item.rma_token, item.rma_token_hash);
      const anonymized = isAnonymizedOrder(item);
      const inputPhone = normalizePhone(phone), orderPhone = normalizePhone(item.phone);
      const phoneMatches = Boolean(!anonymized && !item.customer_id && inputPhone.length >= 9 && orderPhone.length >= 9 && !/^0+$/.test(orderPhone) && inputPhone.slice(-9) === orderPhone.slice(-9));
      const ownerMatches = Boolean(req.session?.customer?.id && item.customer_id && req.session.customer.id === item.customer_id);

      if (!tokenMatches && !phoneMatches && !ownerMatches && !req.admin) {
        return res.status(403).json({ error: 'Vui lòng cung cấp mã bảo mật RMA (Token) hoặc đăng nhập tài khoản để tra cứu.' });
      }
      if (isPost && !tokenMatches && !phoneMatches &&
          (!req.session || !equalCsrfTokens(req.session.csrfToken, req.get(CSRF_HEADER)))) {
        return rejectCsrf(res);
      }

      const { maskName, maskPhone } = require('./tracking-api');

      res.json({
        ok: true,
        rma: {
          rmaNumber: item.rma_number,
          orderNumber: item.order_number,
          kind: item.kind,
          status: item.status,
          returnType: item.return_type || 'exchange',
          reasonCategory: item.reason_category || 'faulty',
          reason: item.reason,
          resolution: item.resolution || '',
          requestedBy: item.requested_by,
          inbound: {
            carrier: item.inbound_carrier,
            trackingNumber: item.inbound_tracking_number,
            status: item.inbound_status,
            trackingUrl: getCarrierTrackingUrl(item.inbound_carrier?.toLowerCase(), item.inbound_tracking_number),
            warehouseAddress: RETURN_WAREHOUSE_ADDRESS
          },
          outbound: {
            carrier: item.outbound_carrier,
            trackingNumber: item.outbound_tracking_number,
            status: item.outbound_status,
            trackingUrl: getCarrierTrackingUrl(item.outbound_carrier?.toLowerCase(), item.outbound_tracking_number)
          },
          customer: {
            name: maskName(item.customer_name),
            phone: maskPhone(item.phone),
            city: item.city
          },
          createdAt: item.created_at,
          updatedAt: item.updated_at
        }
      });
    } catch (err) {
      next(err);
    }
  };
  router.get('/rma/:rmaNumber', rmaLimiter, handleRmaLookup);
  router.post('/rma/:rmaNumber/lookup', rmaLimiter, handleRmaLookup);

  // 2. POST /api/rma/:rmaNumber/inbound (Customer submits inbound waybill tracking code)
  router.post('/rma/:rmaNumber/inbound', rmaLimiter, async (req, res, next) => {
    try {
      res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
      if (hasQueryCredential(req)) {
        return res.status(400).json({
          error: 'Không gửi mã bảo mật RMA (token) hoặc số điện thoại qua URL query string. Hãy truyền qua body hoặc header X-RMA-Token.'
        });
      }
      const rmaNumber = String(req.params.rmaNumber).trim().toUpperCase();
      const bearerToken = parseBearerToken(req.headers.authorization);
      const token = String(req.body?.token || req.headers['x-rma-token'] || bearerToken || '').trim();
      if (!token && req.session?.customer && !equalCsrfTokens(req.session.csrfToken, req.get(CSRF_HEADER))) {
        return rejectCsrf(res);
      }

      const schema = z.object({
        inboundCarrier: z.string().trim().min(2, 'Vui lòng chọn hoặc nhập tên đơn vị vận chuyển.').max(60),
        inboundTrackingNumber: z.string().trim().min(4, 'Mã vận đơn phải từ 4 ký tự trở lên.').max(60)
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Thông tin vận đơn chưa hợp lệ.' });
      }

      const phone = String(req.body?.phone || '').trim();
      const updated = await updateRmaInboundTracking(pool, {
        rmaNumber,
        token,
        phone,
        inboundCarrier: parsed.data.inboundCarrier,
        inboundTrackingNumber: parsed.data.inboundTrackingNumber,
        actor: !token && req.session?.customer ? { id: req.session.customer.id, username: req.session.customer.email, source: 'customer' } : null
      });

      res.json({
        ok: true,
        message: 'Đã cập nhật mã vận đơn gửi hàng về kho thành công. Kho GAERU sẽ theo dõi và tiếp nhận kiện hàng.',
        rma: {
          rmaNumber: updated.rma_number,
          inboundCarrier: updated.inbound_carrier,
          inboundTrackingNumber: updated.inbound_tracking_number,
          inboundStatus: updated.inbound_status
        }
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  // 3. PATCH /api/gaeru_ceo/orders/after-sales/:id/logistics (Admin logistics management)
  const adminRouter = express.Router();
  adminRouter.get('/orders/after-sales/:id/exchange-options', requirePermission('orders.read'), requirePermission('inventory.read'), async (req, res, next) => {
    try { res.json(await require('./rma-exchange').exchangeOptions(pool, z.string().uuid().parse(req.params.id))); }
    catch (err) { if (err instanceof z.ZodError) return res.status(400).json({ error: 'Mã hồ sơ chưa hợp lệ.' }); next(err); }
  });
  for (const [suffix, method] of [['exchange-issue', 'issueExchange'], ['exchange-issue/void', 'voidExchange']]) {
    adminRouter.post('/orders/after-sales/:id/' + suffix, requirePermission('orders.write'), requirePermission('inventory.approve'), require('./security').requireCsrf, async (req, res, next) => {
      try {
        const result = await require('./rma-exchange')[method](pool, { caseId: z.string().uuid().parse(req.params.id), data: req.body, actor: req.admin });
        require('./cache').flushAllCache();
        res.status(result.existing ? 200 : 201).json(result);
      } catch (err) { if (err instanceof z.ZodError) return res.status(400).json({ error: 'Kiểm tra phiên bản, kho, hàng thay thế và xác nhận đã nhận đủ hàng.' }); next(err); }
    });
  }
  adminRouter.patch('/orders/after-sales/:id/logistics', requirePermission('orders.write'), require('./security').requireCsrf, async (req, res, next) => {
    try {
      const caseId = z.string().uuid().parse(req.params.id);
      const schema = z.object({
        version: z.number().int().positive(),
        inboundStatus: z.enum(['pending_shipment', 'in_transit', 'delivered_to_warehouse']).optional(),
        outboundCarrier: z.string().trim().max(60).nullable().optional(),
        outboundTrackingNumber: z.string().trim().max(60).nullable().optional(),
        outboundStatus: z.enum(['none', 'preparing', 'in_transit', 'delivered']).optional(),
        inspectionNotes: z.string().trim().max(2000).nullable().optional(),
        restockEligible: z.boolean().optional()
      });

      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Dữ liệu điều phối vận chuyển chưa hợp lệ.' });
      }

      const updated = await updateRmaLogisticsByAdmin(pool, {
        caseId,
        ...parsed.data,
        actor: req.admin
      });

      const visible = rmaStaffResponse(updated, req.admin);
      const fields = [
        'id', 'order_id', 'order_number', 'rma_number', 'kind', 'status', 'return_type', 'version',
        'inbound_status', 'inbound_carrier', 'inbound_tracking_number',
        'outbound_status', 'outbound_carrier', 'outbound_tracking_number', 'inspection_notes',
        'restock_eligible', 'restocked_at', 'updated_at', 'bank_info'
      ];
      res.json({
        ok: true,
        case: Object.fromEntries(fields.filter(key => Object.hasOwn(visible, key)).map(key => [key, visible[key]])),
        message: 'Đã cập nhật thông tin điều phối vận chuyển RMA thành công.'
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

  return { publicApi: router, admin: adminRouter };
}

module.exports = {
  createRmaApi,
  generateRmaNumber,
  generateRmaToken,
  hashRmaToken,
  matchesStoredRmaToken,
  updateRmaInboundTracking,
  updateRmaLogisticsByAdmin,
  RETURN_WAREHOUSE_ADDRESS
};
