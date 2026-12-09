'use strict';

const { Router } = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const { requirePermission } = require('./staff-access');
const { rmaStaffResponse } = require('./lib/rma-response');
const { withTransaction } = require('./db');
const { appendAudit } = require('./audit');

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

const RETURN_POLICY_DAYS = 7;

const AFTER_SALES_LABELS = Object.freeze({
  requested: 'Mới yêu cầu',
  approved: 'Đã duyệt (Gửi hàng về kho)',
  received: 'Đã nhận hàng hoàn',
  resolved: 'Đã hoàn tất',
  rejected: 'Từ chối'
});

const REASON_CATEGORIES = Object.freeze({
  faulty: 'Sản phẩm lỗi kỹ thuật từ nhà sản xuất',
  wrong_item: 'Giao sai sản phẩm / sai phân loại / thiếu phụ kiện',
  damaged: 'Hàng bị bể vỡ, móp méo do vận chuyển',
  other: 'Sự cố lỗi hoặc sai hàng khác'
});

const RETURN_TYPES = Object.freeze({
  exchange: 'Đổi mới 1:1',
  refund: 'Trả hàng & hoàn tiền'
});

const transitions = Object.freeze({
  requested: ['approved', 'rejected'],
  approved: ['received', 'resolved', 'rejected'],
  received: ['resolved'],
  resolved: [],
  rejected: []
});

/**
 * Determine whether an order has actually been delivered to the customer.
 * In-transit ('shipped') orders without delivery confirmation are NOT eligible for post-delivery return RMA.
 */
function isOrderDelivered(order, shipment = null) {
  if (!order) return false;
  if (order.status === 'completed') return true;
  if (order.status === 'shipped') {
    return Boolean(order.delivered_at || shipment?.delivered_at || shipment?.status === 'delivered');
  }
  return false;
}

const STRONG_VERIFIED_DELIVERY_SOURCES = new Set(['carrier_event', 'manual_verified']);
const UNVERIFIED_DELIVERY_SOURCES = new Set(['sync_fallback', 'legacy_inferred']);

function parseValidDate(raw) {
  if (!raw) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * Determine verified delivery/completion timestamp of an order (RMA-02 / RMA-05).
 * Priority:
 *   1. Strongly verified evidence ('carrier_event', 'manual_verified') on order or shipment
 *      (a weak/inferred order source must never mask a verified shipment timestamp).
 *   2. Explicit non-inferred completion ('manual_completed' or direct non-carrier unit fixture).
 *   3. Rejects 'sync_fallback', 'legacy_inferred', shipment.last_synced_at, and mutable updated_at.
 */
function resolveVerifiedDeliveryTime(order, shipment = null) {
  const orderDate = parseValidDate(order?.delivered_at ?? order?.deliveredAt);
  const orderSource = order?.delivered_at_source ?? order?.deliveredAtSource ?? null;
  const shipDate = parseValidDate(shipment?.delivered_at ?? shipment?.deliveredAt);
  const shipSource = shipment?.delivered_at_source ?? shipment?.deliveredAtSource ?? null;

  if (orderDate && STRONG_VERIFIED_DELIVERY_SOURCES.has(orderSource)) {
    return { verified: true, deliveredAt: orderDate, source: orderSource };
  }
  if (shipDate && STRONG_VERIFIED_DELIVERY_SOURCES.has(shipSource)) {
    return { verified: true, deliveredAt: shipDate, source: shipSource };
  }

  if (orderDate && !UNVERIFIED_DELIVERY_SOURCES.has(orderSource)) {
    return { verified: true, deliveredAt: orderDate, source: orderSource || 'order_delivered_at' };
  }
  if (shipDate && !UNVERIFIED_DELIVERY_SOURCES.has(shipSource)) {
    return { verified: true, deliveredAt: shipDate, source: shipSource || 'shipment_delivered_at' };
  }

  if (orderDate && UNVERIFIED_DELIVERY_SOURCES.has(orderSource)) {
    return { verified: false, deliveredAt: null, source: orderSource };
  }
  if (shipDate && UNVERIFIED_DELIVERY_SOURCES.has(shipSource)) {
    return { verified: false, deliveredAt: null, source: shipSource };
  }

  return { verified: false, deliveredAt: null, source: 'missing' };
}

function getOrderDeliveredAt(order, shipment = null) {
  return resolveVerifiedDeliveryTime(order, shipment).deliveredAt;
}

/**
 * Check whether an order is eligible for Return / Exchange under GAERU Policy.
 */
function checkReturnEligibility(order, activeCase = null, completedCase = null, shipment = null) {
  if (!order) {
    return {
      eligible: false,
      reason: 'Không tìm thấy đơn hàng.',
      code: 'ORDER_NOT_FOUND'
    };
  }

  if (order.status === 'cancelled') {
    return {
      eligible: false,
      reason: 'Đơn hàng đã hủy, không thể yêu cầu đổi/trả hàng.',
      code: 'ORDER_CANCELLED'
    };
  }

  if (!isOrderDelivered(order, shipment)) {
    return {
      eligible: false,
      reason: 'Chỉ có thể yêu cầu đổi/trả sau khi đơn hàng đã giao thành công (đã nhận hàng).',
      code: 'ORDER_NOT_DELIVERED'
    };
  }

  if (order.return_completed_at || (completedCase && completedCase.return_type !== 'exchange')) {
    return {
      eligible: false,
      reason: 'Đơn hàng đã hoàn tất thủ tục đổi/trả trước đó.',
      code: 'ALREADY_RETURNED'
    };
  }

  if (activeCase) {
    return {
      eligible: false,
      reason: `Đơn hàng đang có yêu cầu đổi/trả đang xử lý (${AFTER_SALES_LABELS[activeCase.status] || activeCase.status}).`,
      code: 'ACTIVE_CASE_EXISTS',
      activeCase: {
        id: activeCase.id,
        status: activeCase.status,
        statusLabel: AFTER_SALES_LABELS[activeCase.status] || activeCase.status,
        returnType: activeCase.return_type || 'exchange',
        reason: activeCase.reason,
        resolution: activeCase.resolution || '',
        createdAt: activeCase.created_at
      }
    };
  }

  // 7-day policy window verification
  const deliveredAt = getOrderDeliveredAt(order, shipment);
  if (!deliveredAt) {
    return {
      eligible: false,
      daysRemaining: 0,
      policyWindowDays: RETURN_POLICY_DAYS,
      code: 'DELIVERY_DATE_UNVERIFIED',
      reason: 'Đơn hàng chưa có mốc ngày giao xác nhận từ đơn vị vận chuyển. Vui lòng liên hệ GAERU Care+ để nhân viên đối chiếu và hỗ trợ đổi/trả.',
      careUrl: '/care#care-request'
    };
  }
  const diffMs = Date.now() - deliveredAt.getTime();
  if (!Number.isFinite(diffMs) || diffMs < 0) {
    return {
      eligible: false,
      daysRemaining: 0,
      policyWindowDays: RETURN_POLICY_DAYS,
      code: 'INVALID_DELIVERY_DATE',
      reason: 'Ngày nhận hàng chưa hợp lệ. Vui lòng liên hệ GAERU để đối chiếu.'
    };
  }
  const diffDays = diffMs / (1000 * 60 * 60 * 24);

  if (diffDays > RETURN_POLICY_DAYS) {
    return {
      eligible: false,
      daysRemaining: 0,
      policyWindowDays: RETURN_POLICY_DAYS,
      reason: 'Đơn hàng đã vượt quá thời hạn đổi trả 7 ngày theo chính sách. Vui lòng liên hệ GAERU Care+ nếu cần đối chiếu quyền lợi hoặc hỗ trợ kỹ thuật.',
      code: 'RETURN_WINDOW_EXPIRED',
      careUrl: '/care#care-request'
    };
  }

  const daysRemaining = Math.max(1, Math.ceil(RETURN_POLICY_DAYS - diffDays));

  return {
    eligible: true,
    daysRemaining,
    policyWindowDays: RETURN_POLICY_DAYS,
    reason: 'Đơn hàng đủ điều kiện tạo yêu cầu đổi mới 1:1 hoặc trả hàng hoàn tiền.'
  };
}

function addReturnWarrantyGuidance(eligibility, items) {
  if (eligibility.code !== 'RETURN_WINDOW_EXPIRED') return eligibility;
  const canClaimWarranty = items.some(({ warranty_months }) => warranty_months === 12);
  return {
    ...eligibility,
    reason: canClaimWarranty
      ? 'Đơn hàng đã vượt quá thời hạn đổi trả 7 ngày. Nếu thiết bị đủ điều kiện gặp lỗi, xem thông tin bảo hành GAERU Care+.'
      : eligibility.reason,
    careUrl: canClaimWarranty ? '/dang-ky-bao-hanh' : '/care#care-request'
  };
}

const { UNSETTLED_MOMO_REFUND_STATUSES, getOrderRefundLedger, getOrderRefundLedgerBatch } = require('./momo-refunds');
const unsettledMomoStates = `(${UNSETTLED_MOMO_REFUND_STATUSES.map(s => `'${s}'`).join(',')})`;

async function restockReturnedItems(client, row, actor) {
  const inventory = require('./inventory');
  const items = (await client.query(
    `SELECT ei.id, ei.replacement_variant_id, ei.quantity, i.warehouse_id
     FROM rma_exchange_issues i JOIN rma_exchange_issue_items ei ON ei.issue_id=i.id
     WHERE i.id=(
       SELECT i2.id FROM rma_exchange_issues i2 JOIN order_after_sales a ON a.id=i2.case_id
       WHERE a.order_id=$1 AND a.id<>$2 AND a.return_type='exchange'
         AND a.status='resolved' AND a.outbound_status='delivered' AND i2.status='posted'
       ORDER BY i2.created_at DESC, i2.id DESC LIMIT 1
     )
     ORDER BY ei.replacement_variant_id, ei.id`, [row.order_id, row.id]
  )).rows;
  if (!items.length) {
    await inventory.releaseOrderStock(client, {
      orderId: row.order_id, actor, reason: 'Tái nhập kho từ hồ sơ hoàn trả RMA'
    });
    return;
  }
  for (const item of items) {
    await client.query('SELECT id FROM product_variants WHERE id=$1 FOR UPDATE', [item.replacement_variant_id]);
    const target = await inventory.resolveActiveRestockWarehouse(client, item.warehouse_id);
    const stock = (await client.query('SELECT quantity FROM warehouse_stock WHERE warehouse_id=$1 AND variant_id=$2',
      [target.warehouseId, item.replacement_variant_id])).rows[0];
    await inventory.adjustWarehouseStock(client, {
      warehouseId: target.warehouseId, variantId: item.replacement_variant_id,
      delta: Number(item.quantity), expectedQuantity: Number(stock?.quantity || 0),
      reason: target.redirected
        ? 'Tái nhập kho hàng đã xuất đổi từ hồ sơ hoàn trả RMA (chuyển về kho đang hoạt động do kho xuất gốc đã ngừng hoạt động)'
        : 'Tái nhập kho hàng đã xuất đổi từ hồ sơ hoàn trả RMA',
      requestKey: `after-sales-exch-restock:${row.id}:${item.id}`, actor
    });
  }
}

/**
 * Core atomic function to create a customer return request within a transaction.
 */
async function createCustomerReturnRequest(client, {
  orderId,
  customerId = null,
  requestedBy = 'customer',
  returnType = 'exchange',
  reasonCategory = 'faulty',
  reason,
  bankInfo = {},
  evidenceUrls = [],
  actor = null,
  audit = appendAudit
}) {
  const order = (await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId])).rows[0];
  if (!order) throw fail('Không tìm thấy đơn hàng.', 404);

  if (customerId && order.customer_id !== customerId) {
    // 404 instead of 403: do not reveal that another customer's order exists
    throw fail('Không tìm thấy đơn hàng.', 404);
  }

  const activeCase = (await client.query(
    "SELECT * FROM order_after_sales WHERE order_id = $1 AND status NOT IN ('resolved', 'rejected')",
    [orderId]
  )).rows[0];

  const completedCase = (await client.query(
    "SELECT id, return_type FROM order_after_sales WHERE order_id = $1 AND kind = 'return' AND status = 'resolved' AND (return_type IS NULL OR return_type <> 'exchange') ORDER BY created_at DESC LIMIT 1",
    [orderId]
  )).rows[0];

  const shipment = (await client.query(
    "SELECT * FROM carrier_shipments WHERE order_id = $1 AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1",
    [orderId]
  )).rows[0];

  const eligibility = checkReturnEligibility(order, activeCase, completedCase, shipment);
  if (!eligibility.eligible) {
    throw fail(eligibility.reason, 400);
  }

  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 5 || cleanReason.length > 2000) {
    throw fail('Lý do đổi trả phải có độ dài từ 5 đến 2000 ký tự.', 400);
  }

  const { generateRmaNumber, generateRmaToken, hashRmaToken } = require('./rma-tickets');
  const rmaToken = generateRmaToken();
  const rmaTokenHash = hashRmaToken(rmaToken);
  const hashOnlyTokens = process.env.GAERU_HASH_ONLY_CAPABILITY_TOKENS === 'true';
  const storedRmaToken = hashOnlyTokens ? `sha256:${rmaTokenHash}` : rmaToken;
  let row = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const rmaNumber = generateRmaNumber();
    await client.query('SAVEPOINT rma_insert');
    try {
      row = (await client.query(
        `INSERT INTO order_after_sales (
          order_id, kind, status, reason, requested_by, return_type, reason_category, bank_info, evidence_urls, rma_number, rma_token, rma_token_hash
        ) VALUES ($1, 'return', 'requested', $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          orderId,
          cleanReason,
          requestedBy,
          returnType,
          reasonCategory,
          JSON.stringify(returnType === 'refund' ? (bankInfo || {}) : {}),
          JSON.stringify(evidenceUrls || []),
          rmaNumber,
          storedRmaToken,
          rmaTokenHash
        ]
      )).rows[0];
      if (row && hashOnlyTokens) row.rma_token = rmaToken;
      await client.query('RELEASE SAVEPOINT rma_insert');
      break;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT rma_insert');
      if (err?.code === '23505' && attempt < 2) continue;
      throw err;
    }
  }

  if (audit) {
    await audit(client, {
      actor: actor || { id: customerId, username: order.email || 'customer', source: requestedBy },
      action: 'order.after_sales.create',
      entityType: 'order',
      entityId: orderId,
      metadata: {
        caseId: row.id,
        kind: 'return',
        requestedBy,
        returnType,
        reasonCategory
      }
    });
  }

  return row;
}

/**
 * Admin After-Sales Router (Mounted under /api/gaeru_ceo).
 */
function afterSalesRouter(pool) {
  const router = Router();
  const { requireCsrf } = require('./security');
  router.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.session || req.get('cookie')) return requireCsrf(req, res, next);
    next();
  });
  router.use(
    ['/orders/after-sales', '/orders/:id/after-sales'],
    rateLimit({ ...require('./security-hardening').sharedStore(pool, {}, 'after-sales'), windowMs: 60000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false })
  );

  const AFTER_SALES_CURSOR_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{6})Z$/;

  function isValidMicrosecondUtcTimestamp(value) {
    if (typeof value !== 'string') return false;
    const match = AFTER_SALES_CURSOR_TS_RE.exec(value);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return false;
    }
    const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    return (
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day &&
      probe.getUTCHours() === hour &&
      probe.getUTCMinutes() === minute &&
      probe.getUTCSeconds() === second
    );
  }

  function encodeAfterSalesCursor(row, sortMode) {
    const group = ['resolved', 'rejected'].includes(row.status) ? 1 : 0;
    let createdAtPrecise = typeof row.cursor_created_at === 'string' ? row.cursor_created_at.trim() : '';
    if (!isValidMicrosecondUtcTimestamp(createdAtPrecise)) {
      const iso = row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString();
      createdAtPrecise = iso.replace(/(\.\d{3})Z$/, '$1000Z');
    }
    return Buffer.from(JSON.stringify({ v: 2, g: group, ts: createdAtPrecise, id: String(row.id), s: sortMode }), 'utf8').toString('base64url');
  }

  function decodeAfterSalesCursor(raw, expectedSort) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string' || raw.length > 512) return { invalid: true };
    try {
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { invalid: true };
      if (parsed.v !== 2) return { invalid: true };
      if (parsed.g !== 0 && parsed.g !== 1) return { invalid: true };
      if (parsed.s !== expectedSort) return { invalid: true };
      if (!z.string().uuid().safeParse(parsed.id).success) return { invalid: true };
      if (!isValidMicrosecondUtcTimestamp(parsed.ts)) return { invalid: true };
      return { v: 2, g: parsed.g, ts: parsed.ts, id: parsed.id, s: parsed.s };
    } catch {
      return { invalid: true };
    }
  }

  router.get('/orders/after-sales', requirePermission('orders.read'), async (req, res, next) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : '';
      if (!['', 'requested', 'approved', 'received', 'resolved', 'rejected'].includes(status)) {
        return res.status(400).json({ error: 'Thư mục yêu cầu chưa hợp lệ.' });
      }
      const sort = typeof req.query.sort === 'string' && req.query.sort.trim() ? req.query.sort.trim() : 'newest';
      if (!['newest', 'oldest'].includes(sort)) {
        return res.status(400).json({ error: 'Kiểu sắp xếp không hợp lệ.' });
      }
      const rawLimit = req.query.limit !== undefined && req.query.limit !== '' ? Number(req.query.limit) : 100;
      if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
        return res.status(400).json({ error: 'Giới hạn số hồ sơ mỗi trang phải từ 1 đến 100.' });
      }
      const limit = rawLimit;
      const searchQ = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
      const cursor = decodeAfterSalesCursor(req.query.cursor, sort);
      if (cursor?.invalid) {
        return res.status(400).json({ error: 'Con trỏ phân trang không hợp lệ.' });
      }

      const { previewEarnClawbackBatch } = require('./loyalty-api');
      const rmaExchange = require('./rma-exchange');
      const hasConnect = pool && typeof pool.connect === 'function';
      const readClient = hasConnect ? await pool.connect() : pool;
      let inReadTx = false;
      let pageRows = [];
      let hasMore = false;
      let nextCursor = null;
      let issuesMap = null;
      let ledgerMap = new Map();
      let previewMap = new Map();
      try {
        if (hasConnect) {
          await readClient.query('BEGIN TRANSACTION READ ONLY');
          inReadTx = true;
        }
        const statusGroupExpr = "CASE WHEN a.status IN ('resolved', 'rejected') THEN 1 ELSE 0 END";
        const whereParts = ["($1::text = '' OR a.status = $1)"];
        const params = [status];
        if (searchQ) {
          params.push(`%${searchQ}%`);
          const likeIdx = params.length;
          params.push(searchQ);
          const exactIdx = params.length;
          whereParts.push(
            `(COALESCE(a.rma_number, '') ILIKE $${likeIdx} OR o.order_number ILIKE $${likeIdx} OR o.customer_name ILIKE $${likeIdx} OR o.phone ILIKE $${likeIdx} OR o.email ILIKE $${likeIdx} OR a.id::text = $${exactIdx})`
          );
        }
        if (cursor) {
          params.push(cursor.g, cursor.ts, cursor.id);
          const gIdx = params.length - 2;
          const tsIdx = params.length - 1;
          const idIdx = params.length;
          const cmpOp = sort === 'oldest' ? '>' : '<';
          whereParts.push(
            `(${statusGroupExpr} > $${gIdx}::int OR (${statusGroupExpr} = $${gIdx}::int AND (a.created_at ${cmpOp} $${tsIdx}::timestamptz OR (a.created_at = $${tsIdx}::timestamptz AND a.id ${cmpOp} $${idIdx}::uuid))))`
          );
        }
        params.push(limit + 1);
        const limitIdx = params.length;
        const orderDir = sort === 'oldest' ? 'ASC' : 'DESC';

        const result = await readClient.query(
          `SELECT a.*,
                  to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                  o.order_number, o.customer_id, o.customer_name, o.phone, o.email, o.status AS order_status, o.payment_status, o.total_vnd
           FROM order_after_sales a
           JOIN orders o ON o.id = a.order_id
           WHERE ${whereParts.join(' AND ')}
           ORDER BY ${statusGroupExpr} ASC, a.created_at ${orderDir}, a.id ${orderDir}
           LIMIT $${limitIdx}`,
          params
        );
        hasMore = result.rows.length > limit;
        pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
        if (hasMore && pageRows.length > 0) {
          nextCursor = encodeAfterSalesCursor(pageRows[pageRows.length - 1], sort);
        }

        if (pageRows.length > 0) {
          const uniqueOrders = pageRows.map(item => ({
            id: item.order_id,
            payment_status: item.payment_status,
            total_vnd: item.total_vnd
          }));
          const [batchedIssues, batchedLedgers] = await Promise.all([
            typeof rmaExchange.readIssuesBatch === 'function'
              ? rmaExchange.readIssuesBatch(readClient, pageRows.map(r => r.id))
              : Promise.resolve(null),
            getOrderRefundLedgerBatch(readClient, uniqueOrders)
          ]);
          issuesMap = batchedIssues;
          ledgerMap = batchedLedgers;

          const previewInputs = [];
          for (const item of pageRows) {
            const ledger = ledgerMap.get(item.order_id);
            if (!ledger) continue;
            if (item.status !== 'resolved' && ledger.unsettledMomoVnd > 0) continue;
            if (item.kind === 'return' && item.return_type !== 'exchange' && !['resolved', 'rejected'].includes(item.status) && item.customer_id) {
              previewInputs.push({ customerId: item.customer_id, orderId: item.order_id });
            }
          }
          if (previewInputs.length > 0) {
            previewMap = await previewEarnClawbackBatch(readClient, previewInputs);
          }
          if (!issuesMap) {
            issuesMap = new Map();
            for (const item of pageRows) {
              issuesMap.set(item.id, await rmaExchange.readIssue(readClient, item.id));
            }
          }
        }
        if (inReadTx) {
          await readClient.query('COMMIT');
          inReadTx = false;
        }
      } catch (readErr) {
        if (inReadTx) await readClient.query('ROLLBACK').catch(() => {});
        throw readErr;
      } finally {
        if (hasConnect && typeof readClient.release === 'function') readClient.release();
      }

      for (const item of pageRows) {
        delete item.cursor_created_at;
        delete item.rma_token;
        delete item.rma_token_hash;
        if (!req.admin.permissions.includes('payments.write')) delete item.bank_info;
        item.exchange_issue = issuesMap ? (issuesMap.get(item.id) || null) : null;
        const ledger = ledgerMap.get(item.order_id);
        item.momo_pending_refund_vnd = String(ledger?.unsettledMomoVnd || 0);
        item.base_collected_vnd = ledger?.baseCollectedVnd || 0;
        item.already_refunded_vnd = (ledger?.succeededMomoVnd || 0) + (ledger?.momoClawbackVnd || 0) + (ledger?.manualSettledVnd || 0);
        if (item.status !== 'resolved' && (ledger?.unsettledMomoVnd || 0) > 0) {
          item.gross_refundable_amount_vnd = null;
          item.refundable_amount_vnd = null;
          item.loyalty_clawback_preview_vnd = 0;
          item.loyalty_redeem_refund_preview = 0;
          item.loyalty_earn_revoke_preview = 0;
          item.loyalty_debt_preview = 0;
          continue;
        }
        const gross = ledger?.grossRefundableVnd || 0;
        item.gross_refundable_amount_vnd = gross;
        item.loyalty_clawback_preview_vnd = Number(item.loyalty_clawback_vnd || 0);
        if (item.kind === 'return' && item.return_type !== 'exchange' && !['resolved', 'rejected'].includes(item.status)) {
          item.loyalty_clawback_preview_vnd = 0;
          item.refundable_amount_vnd = String(gross);
          if (item.customer_id) {
            const preview = previewMap.get(item.order_id);
            item.loyalty_redeem_refund_preview = Number(preview?.pendingRedeemRefund || 0);
            item.loyalty_earn_revoke_preview = Number(preview?.earnToRevoke || 0);
            item.loyalty_debt_preview = Number(preview?.shortfallPoints || 0);
          } else {
            item.loyalty_redeem_refund_preview = 0;
            item.loyalty_earn_revoke_preview = 0;
            item.loyalty_debt_preview = 0;
          }
        } else {
          item.loyalty_redeem_refund_preview = 0;
          item.loyalty_earn_revoke_preview = 0;
          item.loyalty_debt_preview = 0;
          if (item.status === 'resolved' && item.refund_amount_vnd !== null && item.refund_amount_vnd !== undefined) {
            item.refundable_amount_vnd = String(item.refund_amount_vnd);
          } else {
            item.refundable_amount_vnd = String(gross);
          }
        }
      }
      res.json({ cases: pageRows, nextCursor, hasMore, limit, sort });
    } catch (e) {
      next(e);
    }
  });

  router.post('/orders/:id/after-sales', requirePermission('orders.write'), async (req, res, next) => {
    try {
      const id = z.string().uuid().parse(req.params.id);
      const data = z.object({
        kind: z.enum(['cancellation', 'return']),
        reason: z.string().trim().min(5).max(2000)
      }).strict().parse(req.body);

      const row = await withTransaction(pool, async (c) => {
        const order = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!order) throw fail('Không tìm thấy đơn.', 404);

        if (data.kind === 'cancellation' && ['shipped', 'completed', 'cancelled'].includes(order.status)) {
          throw fail('Đơn đã giao cho vận chuyển cần xử lý trả hàng; đơn đã hủy không tạo lại yêu cầu.');
        }
        if (data.kind === 'return') {
          const latestShipment = (await c.query(
            "SELECT status, delivered_at FROM carrier_shipments WHERE order_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1",
            [id]
          )).rows[0] || null;
          if (!isOrderDelivered(order, latestShipment)) {
            throw fail('Chỉ tạo trả hàng sau khi đơn đã giao thành công (đã nhận hàng).');
          }
        }
        if (data.kind === 'return' && (order.return_completed_at || (await c.query("SELECT id FROM order_after_sales WHERE order_id = $1 AND kind = 'return' AND status = 'resolved' AND (return_type IS NULL OR return_type <> 'exchange')", [id])).rows.length)) {
          throw fail('Đơn đã hoàn trả xong; không tạo lại hồ sơ xử lý.');
        }
        if ((await c.query("SELECT id FROM order_after_sales WHERE order_id = $1 AND status NOT IN ('resolved', 'rejected')", [id])).rows.length) {
          throw fail('Đơn đang có yêu cầu xử lý.');
        }

        const { generateRmaNumber, generateRmaToken, hashRmaToken } = require('./rma-tickets');
        const rmaToken = data.kind === 'return' ? generateRmaToken() : null;
        const rmaTokenHash = rmaToken ? hashRmaToken(rmaToken) : null;
        const hashOnlyTokens = process.env.GAERU_HASH_ONLY_CAPABILITY_TOKENS === 'true';
        const storedRmaToken = rmaToken ? (hashOnlyTokens ? `sha256:${rmaTokenHash}` : rmaToken) : null;
        let row = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          const rmaNumber = data.kind === 'return' ? generateRmaNumber() : null;
          await c.query('SAVEPOINT sp_admin_rma_ins');
          try {
            row = (await c.query(
              'INSERT INTO order_after_sales(order_id, kind, reason, rma_number, rma_token, rma_token_hash) VALUES($1, $2, $3, $4, $5, $6) RETURNING *',
              [id, data.kind, data.reason, rmaNumber, storedRmaToken, rmaTokenHash]
            )).rows[0];
            if (row && rmaToken && hashOnlyTokens) row.rma_token = rmaToken;
            await c.query('RELEASE SAVEPOINT sp_admin_rma_ins');
            break;
          } catch (insErr) {
            await c.query('ROLLBACK TO SAVEPOINT sp_admin_rma_ins');
            if (insErr?.code === '23505' && data.kind === 'return' && attempt < 2) continue;
            throw insErr;
          }
        }

        await appendAudit(c, {
          actor: req.admin,
          action: 'order.after_sales.create',
          entityType: 'order',
          entityId: id,
          metadata: { caseId: row.id, kind: data.kind }
        });
        return row;
      });

      res.status(201).json(row);
    } catch (e) {
      if (e instanceof z.ZodError) {
        return res.status(400).json({ error: 'Kiểm tra loại yêu cầu và lý do (ít nhất 5 ký tự).' });
      }
      next(e);
    }
  });

  router.patch('/orders/after-sales/:id/convert-to-refund', requirePermission('orders.write'), async (req, res, next) => {
    try {
      const id = z.string().uuid().parse(req.params.id);
      const data = z.object({
        version: z.number().int().positive(),
        reason: z.string().trim().min(5).max(2000),
        confirmedByCustomer: z.literal(true)
      }).strict().parse(req.body);
      const { lockCase, readIssue } = require('./rma-exchange');
      const changed = await withTransaction(pool, async client => {
        const current = await lockCase(client, id, data.version);
        const order = (await client.query('SELECT status,return_completed_at FROM orders WHERE id=$1',[current.order_id])).rows[0];
        if (current.kind !== 'return' || current.return_type !== 'exchange' ||
          !['requested','approved','received'].includes(current.status) ||
          order.status === 'cancelled' || order.return_completed_at ||
          ['in_transit','delivered'].includes(current.outbound_status) || await readIssue(client, id)) {
          throw fail('Chỉ chuyển hồ sơ đổi đang mở sang hoàn tiền khi chưa có chứng từ xuất đổi đang hiệu lực hoặc hàng đổi đang giao.');
        }
        const result = (await client.query(
          `UPDATE order_after_sales SET return_type='refund',resolution=$2,outbound_status='none',
             outbound_carrier=NULL,outbound_tracking_number=NULL,version=version+1,updated_at=now()
             WHERE id=$1 RETURNING *`,
          [id, data.reason]
        )).rows[0];
        await appendAudit(client, {
          actor: req.admin, action: 'order.after_sales.convert_to_refund', entityType: 'order',
          entityId: current.order_id, metadata: { caseId:id, reason:data.reason, confirmedByCustomer:true },
          before:{ returnType:'exchange', status:current.status }, after:{ returnType:'refund', status:current.status }
        });
        return result;
      });
      try {
        require('./realtime-sse').publishAdminEvent('after_sales:update', { caseId: id, orderId: changed.order_id, status: changed.status });
      } catch (_) {}
      res.json(rmaStaffResponse(changed, req.admin));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error:'Kiểm tra lý do và xác nhận khách đã đồng ý đổi phương án.' });
      next(error);
    }
  });

  router.patch('/orders/after-sales/:id', requirePermission('orders.write'), async (req, res, next) => {
    try {
      const id = z.string().uuid().parse(req.params.id);
      const data = z.object({
        version: z.number().int().positive(),
        status: z.enum(['approved', 'received', 'resolved', 'rejected']),
        resolution: z.string().trim().min(5).max(2000),
        manualRefund: z.object({
          amountVnd: z.number().int().min(1).max(2000000000),
          method: z.enum(['cash', 'bank_transfer']),
          reference: z.string().trim().min(5).max(160),
          confirmedSent: z.literal(true)
        }).strict().optional()
      }).strict().parse(req.body);

      const result = await withTransaction(pool, async (c) => {
        const row = await require('./rma-exchange').lockCase(c, id, data.version);
        if (!transitions[row.status].includes(data.status)) throw fail('Không thể chuyển trạng thái này.');
        if (row.kind === 'cancellation' && data.status === 'received') throw fail('Yêu cầu hủy không có bước nhận hàng hoàn.');

        const order = (await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [row.order_id])).rows[0];
        if (data.status === 'resolved' && row.kind === 'return' && (order.status === 'cancelled' || order.return_completed_at)) {
          throw fail('Đơn hàng đã hủy hoặc đã hoàn trả trước đó; không thể đóng lại hồ sơ trả hàng.', 409);
        }
        if (data.status === 'resolved' && row.kind === 'return') {
          const latestShipment = (await c.query(
            "SELECT status, delivered_at FROM carrier_shipments WHERE order_id = $1 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1",
            [row.order_id]
          )).rows[0] || null;
          if (!isOrderDelivered(order, latestShipment)) {
            throw fail('Đơn hàng vẫn đang giao hoặc chưa xác nhận đã giao; không thể hoàn tất hồ sơ trả hàng.', 409);
          }
        }
        if (data.status === 'approved' && row.kind === 'return' && row.return_type === 'exchange') {
          const availability = await require('./rma-exchange').readExchangeAvailability(c, row.order_id);
          if (availability.reason) throw fail(availability.reason);
        }
        if (data.status === 'resolved' && row.kind === 'cancellation' && order.status !== 'cancelled') {
          throw fail('Hoàn tất thao tác hủy đơn trong chi tiết đơn trước khi đóng yêu cầu.');
        }
        if (data.status === 'resolved' && row.kind === 'return' && row.status !== 'received') {
          throw fail('Xác nhận đã nhận hàng trả trước khi đóng yêu cầu.');
        }
        if (data.status === 'resolved' && row.kind === 'return' && row.restock_eligible === true && !req.admin?.permissions?.includes('inventory.approve')) throw fail('Cần quyền duyệt kho để tái nhập hàng về tồn bán khi đóng hồ sơ.', 403);
        if (data.status === 'resolved' && row.kind === 'return' && row.return_type === 'exchange') {
          const issue = await require('./rma-exchange').readIssue(c, row.id);
          if (!issue || row.outbound_status !== 'delivered') throw fail('Cần chứng từ xuất kho đổi mới đang hiệu lực và xác nhận khách đã nhận hàng trước khi đóng hồ sơ.');
        }
        let refundAmount = null;
        let grossRefundable = null;
        let cashClawbackVnd = null;
        let loyaltyRefund = null;
        if (data.status === 'resolved' && row.kind === 'return' && row.return_type !== 'exchange') {
          const ledger = await getOrderRefundLedger(c, order, { lock: true });
          if (ledger.unsettledMomoVnd > 0) throw fail('MoMo đang xử lý khoản hoàn. Đối soát kết quả trước khi hoàn thủ công.', 409);
          const received = ledger.collectedVnd;
          const baseCollected = ledger.baseCollectedVnd;
          const refundable = ledger.grossRefundableVnd;
          if ((order.payment_status === 'paid' && order.total_vnd === null) || !Number.isSafeInteger(baseCollected) || baseCollected < 0 || baseCollected > 2000000000 || received > baseCollected) throw fail('Số tiền cần hoàn chưa hợp lệ. Cần đối soát thanh toán trước.');
          grossRefundable = refundable;

          const { refundPoints } = require('./loyalty-api');
          // Policy 3(A): Refund 100% of remaining real collected cash; any spent earned Xu shortfall
          // is tracked cleanly in customer_loyalty.clawback_debt_points without deducting cash.
          cashClawbackVnd = 0;
          const netRefundable = grossRefundable;

          if (netRefundable > 0) {
            if (!req.admin?.permissions?.includes('payments.write')) throw fail('Cần quyền ghi nhận thanh toán để đối soát chứng từ hoàn tiền.', 403);
            if (!data.manualRefund) throw fail('Cần xác nhận đã hoàn tiền thủ công và nhập số tiền, phương thức, mã chứng từ đối soát trước khi đóng hồ sơ. Hệ thống không tự chuyển tiền.');
            if (data.manualRefund.amountVnd !== netRefundable) {
              throw fail(
                `Số tiền hoàn phải khớp số dư còn phải hoàn thực tế (${new Intl.NumberFormat('vi-VN').format(netRefundable)} ₫). Tải lại danh sách hồ sơ nếu đơn vừa có giao dịch hoàn mới.`
              );
            }
          } else if (data.manualRefund) {
            throw fail('Đơn đã hoàn đủ hoặc chưa ghi nhận tiền thực thu; không tạo chứng từ đã hoàn tiền mới.');
          }

          refundAmount = netRefundable;
          await c.query('UPDATE orders SET return_completed_at = COALESCE(return_completed_at, now()), updated_at = now() WHERE id = $1', [row.order_id]);
          if (order.customer_id) {
            loyaltyRefund = await refundPoints(c, {
              customerId: order.customer_id,
              orderId: row.order_id,
              reason: 'Hoàn trả đơn hàng #' + order.order_number,
              actor: req.admin,
              cashRecoveredEarnVnd: 0
            });
          }
        }

        const restockedNow = data.status === 'resolved' && row.kind === 'return' && row.restock_eligible === true;
        if (restockedNow) await restockReturnedItems(c, row, req.admin);
        const changed = (await c.query(
          'UPDATE order_after_sales SET status = $2, resolution = $3, refund_amount_vnd = COALESCE($4, refund_amount_vnd), loyalty_clawback_vnd = COALESCE($5, loyalty_clawback_vnd), restocked_at = CASE WHEN $6 THEN COALESCE(restocked_at, now()) ELSE restocked_at END, version = version + 1, updated_at = now() WHERE id = $1 RETURNING *',
          [id, data.status, data.resolution, refundAmount, cashClawbackVnd, restockedNow]
        )).rows[0];

        const settlementScope = refundAmount !== null
          ? (data.manualRefund ? 'manual_refund_recorded' : (cashClawbackVnd > 0 ? 'offset_by_loyalty_clawback' : 'no_payment_to_refund'))
          : null;

        await appendAudit(c, {
          actor: req.admin,
          action: 'order.after_sales.update',
          entityType: 'order',
          entityId: row.order_id,
          metadata: {
            caseId: id,
            status: data.status,
            resolution: data.resolution,
            ...(refundAmount !== null ? {
              settlementScope,
              grossRefundableVnd: grossRefundable,
              loyaltyClawbackVnd: cashClawbackVnd,
              refundAmountVnd: refundAmount,
              loyaltyRefund,
              manualRefund: data.manualRefund || null
            } : {})
          }
        });
        return { ...changed, ...(settlementScope ? { settlementScope } : {}) };
      });

      if (result?.restocked_at) {
        try { require('./cache').flushAllCache(); } catch {}
      } else {
        try { require('./cache').invalidateTags(['orders', `order:${result?.order_id}`, 'finance'], { immediate: true }); } catch {}
      }
      try {
        const sse = require('./realtime-sse');
        sse.publishAdminEvent('after_sales:update', { caseId: result?.id, orderId: result?.order_id, status: result?.status });
        sse.publishAdminEvent('notification:refresh', { type: 'after_sales' });
      } catch (_) {}
      res.json(rmaStaffResponse(result, req.admin));
    } catch (e) {
      if (e instanceof z.ZodError) {
        return res.status(400).json({ error: 'Kiểm tra trạng thái và ghi chú xử lý.' });
      }
      next(e);
    }
  });

  return router;
}

module.exports = {
  afterSalesRouter,
  checkReturnEligibility,
  addReturnWarrantyGuidance,
  createCustomerReturnRequest,
  resolveVerifiedDeliveryTime,
  getOrderDeliveredAt,
  isOrderDelivered,
  RETURN_POLICY_DAYS,
  AFTER_SALES_LABELS,
  REASON_CATEGORIES,
  RETURN_TYPES
};
