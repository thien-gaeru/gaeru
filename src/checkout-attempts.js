"use strict";

const { randomBytes } = require("node:crypto");

const checkoutAttemptKey = /^[a-f0-9]{64}$/;

function attemptOwner(req) {
  if (req.session?.customer?.id) return { key: "customer:" + req.session.customer.id, guest: false };
  return req.sessionID ? { key: "session:" + req.sessionID, guest: true } : null;
}

async function lockCheckoutAttempt(client, owner, key) {
  await client.query("SELECT gaeru_checkout_attempt_lock($1, $2)", [owner.key, key]);
}

async function openCheckoutAttempt(client, owner, clientKey) {
  const { rows: [known] } = await client.query(
    `SELECT attempt_key AS key FROM checkout_attempt_ledger WHERE owner_key=$1
       AND (client_key=$2 OR attempt_key=$2) ORDER BY (client_key IS NOT NULL) DESC LIMIT 1`,
    [owner.key, clientKey]
  );
  if (known) return known;
  const key = randomBytes(32).toString("hex");
  await client.query(
    "INSERT INTO checkout_attempt_ledger(owner_key,attempt_key,client_key,state) VALUES($1,$2,$3,'issued')",
    [owner.key, key, clientKey]
  );
  return { key };
}

async function readCheckoutAttempt(db, owner, key) {
  const scope = owner.guest ? "starts_with(k.scope_key,l.owner_key || ':')" : "k.scope_key=l.owner_key";
  const { rows: [row] } = await db.query(
    `SELECT l.state, l.request_hash AS "requestHash", k.response_status AS "responseStatus",
       k.response_body AS "responseBody", COALESCE(k.expires_at>now(),false) AS live,
       o.order_number AS "orderNumber", o.payment_method AS "paymentMethod",
       o.subtotal_vnd AS "subtotalVnd", o.shipping_fee_vnd AS "shippingFeeVnd",
       o.discount_vnd AS "discountVnd", o.total_vnd AS "totalVnd"
     FROM checkout_attempt_ledger l
     LEFT JOIN order_idempotency_keys k ON k.idempotency_key=l.attempt_key
       AND l.state IN ('claimed','completed') AND ${scope} AND k.request_hash=l.request_hash
     LEFT JOIN orders o ON o.id=l.order_id
     WHERE l.owner_key=$1 AND l.attempt_key=$2 LIMIT 1`,
    [owner.key, key]
  );
  if (!row || (row.state === "completed" && !row.orderNumber) || (row.state === "claimed" && !row.live)) {
    return { state: "needs_review", requestHash: row?.requestHash };
  }
  return row;
}

function attemptReceipt(row) {
  if (row.state !== "completed") {
    return { status: { issued: "unknown", claimed: "in_progress" }[row.state] || row.state };
  }
  if (row.live && row.responseBody) {
    const { order, trackingToken, paymentUrl, bankTransfer, message } = row.responseBody;
    const { orderNumber, subtotalVnd, discountVnd, shippingFeeVnd, totalVnd, shippingCarrierName, paymentMethod } = order || {};
    return {
      status:"completed", orderNumber, order:{orderNumber,subtotalVnd,discountVnd,shippingFeeVnd,totalVnd,shippingCarrierName,paymentMethod},
      trackingToken, paymentUrl, bankTransfer, message
    };
  }
  const { orderNumber, subtotalVnd, discountVnd, shippingFeeVnd, totalVnd, paymentMethod } = row;
  return {
    status: "completed", receiptOnly: true, orderNumber,
    order: { orderNumber, subtotalVnd, discountVnd, shippingFeeVnd, totalVnd, paymentMethod },
    message: "GAERU đã lưu đơn hàng. Vui lòng tra cứu đơn để xem trạng thái và hướng dẫn thanh toán hiện tại."
  };
}

async function closeCheckoutAttempt(client, owner, key) {
  const attempt = await readCheckoutAttempt(client, owner, key);
  if (attempt.state !== "issued") return attemptReceipt(attempt);
  await client.query("INSERT INTO checkout_abandoned_attempts(owner_key,attempt_key) VALUES($1,$2)", [owner.key, key]);
  return { status: "abandoned" };
}

module.exports = { checkoutAttemptKey, attemptOwner, lockCheckoutAttempt, openCheckoutAttempt, readCheckoutAttempt, attemptReceipt, closeCheckoutAttempt };
