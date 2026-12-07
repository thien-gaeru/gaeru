const { appendAudit } = require('./audit');
const { onTransactionCommit } = require('./db');

async function purgeCareRequestsByEntity(client, filterColumn, entityId) {
  if (!['order_id', 'customer_id'].includes(filterColumn) || !entityId) return;
  let files = [];
  await client.query('SAVEPOINT purge_care_files');
  try {
    files = (await client.query(
      `SELECT content FROM care_message_files WHERE care_id IN (SELECT id FROM care_requests WHERE ${filterColumn} = $1)`,
      [entityId]
    )).rows;
    await client.query('RELEASE SAVEPOINT purge_care_files');
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT purge_care_files');
    if (err?.code !== '42P01') throw err;
  }
  await client.query(
    `DELETE FROM care_messages WHERE care_id IN (SELECT id FROM care_requests WHERE ${filterColumn} = $1)`,
    [entityId]
  );
  await client.query(`DELETE FROM care_requests WHERE ${filterColumn} = $1`, [entityId]);
  if (files.length > 0) {
    onTransactionCommit(client, async () => {
      const { removeUploadedMedia } = require('./lib/stored-media');
      for (const file of files) {
        if (file?.content) await removeUploadedMedia(file.content).catch(() => {});
      }
    });
  }
}

/**
 * Permanently deletes an order and all of its associated records across all tables,
 * releasing inventory allocations if the order was not already cancelled or completed,
 * removing voucher redemptions, care requests, reviews, warranties, and sales receipts
 * so that it is completely excluded from sales reports, revenue figures, and order history.
 *
 * @param {import('pg').PoolClient} client - An active PostgreSQL transaction client
 * @param {string} orderId - The UUID of the order to delete
 * @param {object} [options]
 * @param {object} [options.actor] - The actor performing the deletion (staff/owner/system)
 * @param {object} [options.inventory] - Inventory module reference
 * @returns {Promise<object|null>} The deleted order record if found, or null
 */
async function deleteOrderPermanently(client, orderId, { actor = { username: 'system', source: 'order_deletion' }, inventory, allowFiscalPurge = false, enforceFiscalImmutability = false } = {}) {
  if (!orderId) return null;

  // 1. Lock and fetch order
  const orderRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!orderRes.rows.length) return null;
  const order = orderRes.rows[0];

  const isOwner = Boolean(
    actor?.role === 'owner' ||
    actor?.source === 'bootstrap' ||
    actor?.isOwner === true
  );

  // Open RMA exchange issues must always be resolved or voided to preserve warehouse stock proof
  const openExchange = await client.query(`SELECT e.id FROM rma_exchange_issues e JOIN order_after_sales a ON a.id=e.case_id
    WHERE a.order_id=$1 AND e.status='posted' AND a.status NOT IN ('resolved','rejected') LIMIT 1`, [order.id]);
  if (openExchange.rows.length) throw Object.assign(new Error('Đơn đang có chứng từ xuất hàng đổi chưa hoàn tất. Hủy chứng từ trước khi bàn giao hoặc hoàn tất giao đổi và đóng hồ sơ trước khi xóa đơn.'), { status: 409 });

  const hasMomoRefundsTable = Boolean((await client.query("SELECT to_regclass('public.momo_refunds') AS tbl")).rows[0]?.tbl);
  if (hasMomoRefundsTable) {
    const inFlightMomoRefund = await client.query(
      `SELECT id FROM momo_refunds WHERE order_id = $1 AND status IN ('pending_provider', 'pending', 'ambiguous') LIMIT 1`,
      [order.id]
    );
    if (inFlightMomoRefund.rows.length) {
      throw Object.assign(new Error('Đơn hàng đang có lệnh hoàn tiền MoMo đang xử lý hoặc chờ đối soát kết quả. Vui lòng hoàn tất tra cứu trước khi xóa.'), { status: 409 });
    }
  }

  // DELETE-CARRIER-01: Unresolved waybill attempts, active carrier shipments, and unsettled COD
  // must block hard deletion for ALL roles (including owner) so carrier reconciliation proof is never lost.
  const unresolvedShipment = await client.query(`SELECT a.id FROM carrier_shipment_attempts a WHERE a.order_id=$1 AND (
    a.status IN ('sending','unknown') OR (a.status='succeeded' AND NOT EXISTS (
      SELECT 1 FROM carrier_shipments s WHERE s.order_id=a.order_id AND s.carrier_id=a.carrier_id AND (
        s.tracking_number=NULLIF(a.provider_result->>'trackingNumber','') OR s.carrier_order_id=NULLIF(a.provider_result->>'carrierOrderId','')
      )
    ))) LIMIT 1`, [order.id]);
  if (unresolvedShipment.rows.length) {
    throw Object.assign(new Error('Yêu cầu tạo vận đơn đang xử lý hoặc chưa đối soát đầy đủ với mã hãng. Giữ đơn và bằng chứng vận chuyển để đối soát trước khi xóa.'), { status: 409 });
  }
  const activeShipment = await client.query(
    `SELECT id FROM carrier_shipments
     WHERE order_id=$1 AND (
       status IN ('created','picking','delivering','return_requested','returning','cancel_requested','cancel_reconciliation_required')
       OR (status = 'delivered' AND cod_amount_vnd > 0 AND cod_settlement_status <> 'settled')
     ) LIMIT 1`,
    [order.id]
  );
  if (activeShipment.rows.length) {
    throw Object.assign(new Error('Đơn còn vận đơn đang hoạt động hoặc tiền thu hộ COD tại hãng chưa đối soát. Hủy vận đơn hoặc hoàn tất đối soát trước khi xóa lịch sử đơn.'), { status: 409 });
  }

  const strictFiscalImmutability = Boolean(
    enforceFiscalImmutability ||
    process.env.GAERU_ENFORCE_FISCAL_IMMUTABILITY === 'true' ||
    process.env.NODE_ENV === 'production'
  );
  if (isOwner) {
    if (strictFiscalImmutability && allowFiscalPurge !== true) {
      const issuedInv = await client.query(
        "SELECT id, invoice_number, invoice_series FROM misa_einvoices WHERE order_id = $1 AND status = 'issued' LIMIT 1",
        [order.id]
      );
      if (issuedInv.rows.length) {
        throw Object.assign(
          new Error(`Không thể xóa cứng đơn hàng đã xuất hóa đơn điện tử hợp lệ (${issuedInv.rows[0].invoice_series}-${issuedInv.rows[0].invoice_number}). Theo Nghị định 123/2020/NĐ-CP, cần hủy/điều chỉnh hóa đơn trên cơ quan thuế trước.`),
          { status: 409 }
        );
      }
      const existingFiscalReceipt = await client.query('SELECT id FROM sales_receipts WHERE order_id = $1 LIMIT 1', [order.id]);
      if (existingFiscalReceipt.rows.length) {
        throw Object.assign(
          new Error('Không thể xóa cứng đơn hàng đã phát sinh phiếu thu kế toán bất biến (sales_receipts) trong chế độ bảo vệ sổ kế toán.'),
          { status: 409 }
        );
      }
      const existingCodAlloc = await client.query('SELECT id FROM cod_settlement_allocations WHERE order_id = $1 LIMIT 1', [order.id]);
      if (existingCodAlloc.rows.length) {
        throw Object.assign(
          new Error('Không thể xóa cứng đơn hàng đã phát sinh phân bổ đối soát COD bất biến trong chế độ bảo vệ sổ kế toán.'),
          { status: 409 }
        );
      }
    }
    // Quản trị tối cao có quyền xóa vĩnh viễn đơn hàng (chỉ bật trigger bypass khi vượt qua chốt bảo vệ vận đơn & sổ kế toán)
    await client.query("SET LOCAL gaeru.allow_owner_order_purge = 'on'");
  } else {
    // Nhân viên được phân quyền: Giữ nguyên 100% các điều kiện hạn chế và chốt chặn an toàn
    // 1b. Check for issued MISA e-invoices (Nghị định 123/2020/NĐ-CP)
    const issuedInvoice = await client.query(
      "SELECT id, invoice_number, invoice_series FROM misa_einvoices WHERE order_id = $1 AND status = 'issued' LIMIT 1",
      [order.id]
    );
    if (issuedInvoice.rows.length) {
      throw Object.assign(
        new Error(`Không thể xóa vĩnh viễn đơn hàng đã xuất hóa đơn điện tử hợp lệ (${issuedInvoice.rows[0].invoice_series}-${issuedInvoice.rows[0].invoice_number}). Theo Nghị định 123/2020/NĐ-CP, hóa đơn phải được hủy hoặc thay thế/điều chỉnh trên cơ quan thuế trước khi xử lý hồ sơ.`),
        { status: 409 }
      );
    }

    // 1c. P0-02: Bảo vệ tuyệt đối sổ thu tiền & chứng từ đối soát kế toán bất biến
    const existingReceipt = await client.query('SELECT id FROM sales_receipts WHERE order_id = $1 LIMIT 1', [order.id]);
    if (existingReceipt.rows.length) {
      throw Object.assign(
        new Error('Không thể xóa cứng đơn hàng đã phát sinh phiếu thu kế toán (sales_receipts). Sổ thu tiền là bất biến; vui lòng lưu trữ đơn hoặc lập bút toán hoàn/điều chỉnh có kiểm toán.'),
        { status: 409 }
      );
    }
    const existingCodAlloc = await client.query('SELECT id FROM cod_settlement_allocations WHERE order_id = $1 LIMIT 1', [order.id]);
    if (existingCodAlloc.rows.length) {
      throw Object.assign(
        new Error('Không thể xóa cứng đơn hàng đã có bản ghi phân bổ đối soát COD bất biến.'),
        { status: 409 }
      );
    }
    const paidAttempt = await client.query("SELECT id FROM payment_attempts WHERE order_id = $1 AND status = 'paid' LIMIT 1", [order.id]);
    if (paidAttempt.rows.length) {
      throw Object.assign(
        new Error('Không thể xóa cứng đơn hàng đã có giao dịch cổng thanh toán thành công.'),
        { status: 409 }
      );
    }
    const codIntake = await client.query('SELECT id FROM cod_return_intakes WHERE order_id = $1 LIMIT 1', [order.id]);
    if (codIntake.rows.length) {
      throw Object.assign(
        new Error('Không thể xóa cứng đơn hàng đã có biên bản kiểm nhận hoàn kho vật lý.'),
        { status: 409 }
      );
    }
    if (hasMomoRefundsTable) {
      const anyMomoRefund = await client.query('SELECT id FROM momo_refunds WHERE order_id = $1 LIMIT 1', [order.id]);
      if (anyMomoRefund.rows.length) {
        throw Object.assign(
          new Error('Không thể xóa cứng đơn hàng đã phát sinh lịch sử hoàn tiền cổng MoMo.'),
          { status: 409 }
        );
      }
    }
  }

  const nonRestockableReturn = Boolean(order.return_completed_at) || (await client.query(
    `SELECT 1 FROM order_after_sales WHERE order_id = $1 AND kind = 'return' AND status = 'resolved' AND restock_eligible = false LIMIT 1`,
    [order.id]
  )).rows.length > 0;
  // 2. If order holds active warehouse-retained inventory (not cancelled, not completed, not already shipped out, and not a non-restockable return), release stock
  if (!['cancelled', 'completed', 'shipped'].includes(order.status) && !nonRestockableReturn) {
    const inv = inventory || require('./inventory');
    await inv.releaseOrderStock(client, { orderId: order.id, actor });
  }

  // 3. Delete dependent records in strict dependency order:
  // A. Customer care messages, files & requests
  await purgeCareRequestsByEntity(client, 'order_id', order.id);

  // B. Warranty email outbox & activations
  await client.query(
    `DELETE FROM warranty_email_outbox
     WHERE order_id = $1 OR warranty_id IN (
       SELECT id FROM warranty_activations WHERE order_item_id IN (
         SELECT id FROM order_items WHERE order_id = $1
       )
     )`,
    [order.id]
  );
  await client.query(
    `DELETE FROM warranty_activations WHERE order_item_id IN (
       SELECT id FROM order_items WHERE order_id = $1
     )`,
    [order.id]
  );

  // C. Order after-sales requests (returns, cancellations) and RMA exchange issues
  await client.query(
    `DELETE FROM rma_exchange_issues WHERE case_id IN (
       SELECT id FROM order_after_sales WHERE order_id = $1
     )`,
    [order.id]
  );
  await client.query('DELETE FROM order_after_sales WHERE order_id = $1', [order.id]);

  // D. Order stock allocations
  await client.query('DELETE FROM order_stock_allocations WHERE order_id = $1', [order.id]);

  // E. Order restoration requests
  await client.query('DELETE FROM order_restoration_requests WHERE order_id = $1', [order.id]);

  // E2. Refund/reconcile loyalty points before deleting order if customer exists and order was not cancelled
  if (order.customer_id && order.status !== 'cancelled') {
    const { refundPoints } = require('./loyalty-api');
    await refundPoints(client, {
      customerId: order.customer_id,
      orderId: order.id,
      reason: 'Xóa vĩnh viễn đơn hàng #' + order.order_number,
      actor
    });
  }

  // F. COD return intakes
  await client.query('DELETE FROM cod_return_intakes WHERE order_id = $1', [order.id]);

  // G. COD settlement allocations (lock batches in deterministic order before rebalancing totals — REM-047)
  const allocs = (await client.query(
    'SELECT batch_id, allocated_amount_vnd FROM cod_settlement_allocations WHERE order_id = $1 ORDER BY batch_id ASC',
    [order.id]
  )).rows;
  const lockedBatchIds = [...new Set(allocs.map(al => al.batch_id).filter(Boolean))].sort();
  for (const batchId of lockedBatchIds) {
    await client.query('SELECT id FROM cod_settlement_batches WHERE id = $1 FOR UPDATE', [batchId]);
  }
  for (const al of allocs) {
    if (al.batch_id) {
      await client.query(
        `UPDATE cod_settlement_batches
         SET allocated_total_vnd = GREATEST(0, allocated_total_vnd - $2), updated_at = now()
         WHERE id = $1`,
        [al.batch_id, Number(al.allocated_amount_vnd) || 0]
      );
    }
  }
  await client.query('DELETE FROM cod_settlement_allocations WHERE order_id = $1', [order.id]);

  // H. Sales receipts (permitted when gaeru.allow_owner_order_purge = 'on')
  await client.query('DELETE FROM sales_receipts WHERE order_id = $1', [order.id]);

  // I. Carrier shipment attempts, carrier shipments, barcode pack verifications & shipping selections
  await client.query('DELETE FROM carrier_shipment_attempts WHERE order_id = $1', [order.id]);
  await client.query('DELETE FROM carrier_shipments WHERE order_id = $1', [order.id]);
  await client.query('DELETE FROM order_pack_verifications WHERE order_id = $1', [order.id]);
  await client.query('DELETE FROM order_shipping_selection WHERE order_id = $1', [order.id]);

  // J. Voucher redemptions
  await client.query('DELETE FROM voucher_redemptions WHERE order_id = $1', [order.id]);

  // K. MISA e-invoices
  await client.query('DELETE FROM misa_einvoices WHERE order_id = $1', [order.id]);

  // L. Order reviews
  await client.query('DELETE FROM order_reviews WHERE order_id = $1', [order.id]);

  // M. Email outboxes
  await client.query('DELETE FROM order_email_outbox WHERE order_id = $1', [order.id]);
  await client.query('DELETE FROM order_admin_email_outbox WHERE order_id = $1', [order.id]);

  // N. MoMo refunds (before payment_attempts & orders due to ON DELETE RESTRICT) & Payment attempts
  if (hasMomoRefundsTable) {
    await client.query('DELETE FROM momo_refunds WHERE order_id = $1', [order.id]);
  }
  await client.query('DELETE FROM payment_attempts WHERE order_id = $1', [order.id]);

  // O. Order items
  await client.query('DELETE FROM order_items WHERE order_id = $1', [order.id]);

  // P0. Cleanup any linked checkout intents, idempotency keys, einvoice queue or abandoned carts
  async function runOptionalCleanup(spName, sql) {
    await client.query(`SAVEPOINT ${spName}`);
    try {
      await client.query(sql, [order.id]);
      await client.query(`RELEASE SAVEPOINT ${spName}`);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${spName}`);
      if (err?.code !== '42P01' && err?.code !== '42703') {
        throw err;
      }
    }
  }
  await runOptionalCleanup('sp_opt_abandoned_carts', 'UPDATE abandoned_carts SET order_id = NULL WHERE order_id = $1');
  await runOptionalCleanup('sp_opt_payment_intents', 'UPDATE checkout_payment_intents SET order_id = NULL WHERE order_id = $1');
  await runOptionalCleanup('sp_opt_einvoice_queue', 'DELETE FROM misa_einvoice_retry_queue WHERE order_id = $1');
  await runOptionalCleanup('sp_opt_idempotency_keys', 'DELETE FROM order_idempotency_keys WHERE order_id = $1');

  // P. Finally delete the order itself
  await client.query('DELETE FROM orders WHERE id = $1', [order.id]);

  // 4. Audit trail
  await appendAudit(client, {
    actor,
    action: 'order.permanently_deleted',
    entityType: 'order',
    entityId: order.id,
    metadata: {
      orderNumber: order.order_number,
      customerName: order.customer_name,
      totalVnd: order.total_vnd,
      status: order.status,
      paymentStatus: order.payment_status,
      isOwnerPurge: isOwner
    }
  });

  return order;
}

/**
 * Permanently deletes all orders associated with a customer (by customer_id or guest email),
 * ensuring they and their revenue records are removed from sales reports and order history.
 *
 * @param {import('pg').PoolClient} client
 * @param {string} customerId
 * @param {string} [customerEmail]
 * @param {object} [options]
 * @returns {Promise<number>} Count of deleted orders
 */
async function deleteCustomerOrdersPermanently(client, customerId, customerEmail, { actor, inventory } = {}) {
  // Only query orders where customer_id strictly matches the account being deleted.
  // Never match guest orders by email, preserving independent buyer records (A03).
  const rows = (await client.query(
    `SELECT id FROM orders WHERE customer_id = $1 ORDER BY id FOR UPDATE`,
    [customerId]
  )).rows;
  const orderIds = rows.map(r => r.id);

  let count = 0;
  for (const id of orderIds) {
    const deleted = await deleteOrderPermanently(client, id, { actor, inventory });
    if (deleted) count++;
  }
  return count;
}

/**
 * Anonymizes customer PII on their historical orders when an account is deleted or purged,
 * while preserving orders, line items, sales receipts, and e-invoices intact in the accounting ledger (A01).
 *
 * @param {import('pg').PoolClient} client
 * @param {string} customerId
 * @param {object} [options]
 * @returns {Promise<number>} Count of anonymized orders
 */
async function anonymizeCustomerOrders(client, customerId, { actor = { username: 'system', source: 'order_anonymization' } } = {}) {
  if (!customerId) return 0;
  const rows = (await client.query(
    `SELECT id, order_number, total_vnd FROM orders WHERE customer_id = $1 ORDER BY id FOR UPDATE`,
    [customerId]
  )).rows;
  if (!rows.length) return 0;

  await client.query(
    `UPDATE orders
     SET customer_id = NULL,
         customer_name = 'Khách hàng ẩn danh (Lưu trữ theo luật)',
         email = 'anonymized@privacy.gaeru.com',
         phone = '0000000000',
         address = 'Đã ẩn danh theo quy định lưu trữ',
         city = 'Đã ẩn danh',
         note = 'Đã ẩn danh thông tin cá nhân theo quy định lưu trữ kế toán',
         anonymized_at = COALESCE(anonymized_at, now()),
         updated_at = now()
     WHERE customer_id = $1`,
    [customerId]
  );

  for (const o of rows) {
    await appendAudit(client, {
      actor,
      action: 'order.anonymized_for_retention',
      entityType: 'order',
      entityId: o.id,
      metadata: {
        orderNumber: o.order_number,
        totalVnd: o.total_vnd,
        originalCustomerId: customerId
      }
    });
  }

  return rows.length;
}

module.exports = {
  deleteOrderPermanently,
  deleteCustomerOrdersPermanently,
  anonymizeCustomerOrders,
  purgeCareRequestsByEntity
};
