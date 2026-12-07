const { Router } = require('express');
const { z } = require('zod');
const { rateLimit } = require('express-rate-limit');
const { withTransaction } = require('./db');
const { requireCsrf } = require('./security');
const { requirePermission } = require('./staff-access');
const { appendAudit } = require('./audit');

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

const TIER_NAMES = Object.freeze({ bronze: 'Thành viên Đồng', silver: 'Thành viên Bạc', gold: 'Thành viên Vàng', platinum: 'Thành viên Bạch Kim' });
const DEFAULT_POLICY = Object.freeze({ version: 0, tiers: Object.freeze([
  { id: 'bronze', minPoints: 0, earnBasisPoints: 100 },
  { id: 'silver', minPoints: 100000, earnBasisPoints: 120 },
  { id: 'gold', minPoints: 500000, earnBasisPoints: 150 },
  { id: 'platinum', minPoints: 2000000, earnBasisPoints: 200 }
]) });
const policySchema = z.object({ version: z.number().int().min(0), tiers: z.array(z.object({
  id: z.enum(['bronze', 'silver', 'gold', 'platinum']),
  minPoints: z.number().int().min(0).max(2000000000),
  earnBasisPoints: z.number().int().min(0).max(10000)
}).strict()).length(4) }).strict().refine(value => value.tiers.every((tier, i, tiers) =>
  tier.id === ['bronze', 'silver', 'gold', 'platinum'][i] && (i === 0 ? tier.minPoints === 0 : tier.minPoints > tiers[i - 1].minPoints)
), 'Ngưỡng hạng phải tăng dần, hạng Đồng bắt đầu từ 0.');
async function readPolicy(client) {
  const row = (await client.query("SELECT setting_value FROM store_settings WHERE setting_key='loyalty_policy'")).rows[0];
  if (!row) return DEFAULT_POLICY;
  let val = row.setting_value;
  if (typeof val === 'string') {
    try {
      val = JSON.parse(val);
    } catch (_) {
      throw fail('Chính sách GAERU Xu chưa hợp lệ; vui lòng kiểm tra cấu hình.', 503);
    }
  }
  const parsed = policySchema.safeParse(val);
  if (!parsed.success) throw fail('Chính sách GAERU Xu chưa hợp lệ; vui lòng kiểm tra cấu hình.', 503);
  return parsed.data;
}
function tierBenefits(policy) {
  return Object.fromEntries(policy.tiers.map(tier => [tier.id, { name: TIER_NAMES[tier.id], minPoints: tier.minPoints, earnBasisPoints: tier.earnBasisPoints, earnRate: `${tier.earnBasisPoints / 100}%` }]));
}
function calculateTier(lifetimeEarned, policy = DEFAULT_POLICY) {
  const points = Number(lifetimeEarned) || 0;
  return [...policy.tiers].reverse().find(tier => points >= tier.minPoints)?.id || 'bronze';
}

// -----------------------------------------------------------------------------
// CORE CONCURRENCY-SAFE LOYALTY LEDGER
// -----------------------------------------------------------------------------
async function expireLockedLoyaltyIfDue(client, row, actor = { username: 'loyalty-expiry', source: 'system' }) {
  if (!row) return row;
  const originalExpiresAt = row.originalExpiresAt !== undefined ? row.originalExpiresAt : (row.expiresAt ?? null);
  if (!(Number(row.pointsBalance) > 0) || !row.expiresAt) return { ...row, originalExpiresAt };
  const expMs = new Date(row.expiresAt).getTime();
  if (!Number.isFinite(expMs) || expMs > Date.now()) return { ...row, originalExpiresAt };
  const expiredPoints = Number(row.pointsBalance);
  const eventKey = `expire:${row.customerId}:${Math.floor(expMs / 1000)}`;
  const ledgerIns = await client.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key)
     VALUES ($1, NULL, 'expire', $2, 0, $3, $4)
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id`,
    [row.customerId, -expiredPoints, 'Thu hồi tự động GAERU Xu hết hạn sau 12 tháng không phát sinh giao dịch tích Xu mới', eventKey]
  );
  await client.query(
    `UPDATE customer_loyalty
        SET points_balance = 0, expires_at = NULL, updated_at = now()
      WHERE customer_id = $1`,
    [row.customerId]
  );
  if (ledgerIns.rows.length && actor) {
    await appendAudit(client, {
      actor,
      action: 'loyalty.expire',
      entityType: 'customer',
      entityId: row.customerId,
      metadata: { expiredPoints, expiredAt: new Date(expMs).toISOString() }
    });
  }
  return { ...row, pointsBalance: 0, expiresAt: null, originalExpiresAt };
}

async function expireDueLoyaltyPoints(pool) {
  let totalExpired = 0;
  for (let batch = 0; batch < 20; batch++) {
    const { expiredCount, fetchedCount } = await withTransaction(pool, async client => {
      const lock = (await client.query("SELECT pg_try_advisory_xact_lock(hashtext('gaeru:loyalty-expiry')) AS acquired")).rows[0];
      if (!lock?.acquired) return { expiredCount: 0, fetchedCount: 0 };
      const due = (await client.query(
        `SELECT customer_id AS "customerId", points_balance AS "pointsBalance",
                lifetime_earned AS "lifetimeEarned", lifetime_spent AS "lifetimeSpent",
                COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints",
                tier, expires_at AS "expiresAt", created_at AS "createdAt", updated_at AS "updatedAt"
           FROM customer_loyalty
          WHERE points_balance > 0 AND expires_at IS NOT NULL AND expires_at <= now()
          ORDER BY expires_at ASC
          LIMIT 100
          FOR UPDATE SKIP LOCKED`
      )).rows;
      let count = 0;
      for (const row of due) {
        const after = await expireLockedLoyaltyIfDue(client, row);
        if (after.pointsBalance === 0 && row.pointsBalance > 0) count++;
      }
      return { expiredCount: count, fetchedCount: due.length };
    });
    totalExpired += expiredCount;
    if (fetchedCount < 100) break;
  }
  return totalExpired;
}

async function getOrCreateLoyalty(client, customerId) {
  const sel = await client.query(
    `SELECT customer_id AS "customerId", points_balance AS "pointsBalance",
            lifetime_earned AS "lifetimeEarned", lifetime_spent AS "lifetimeSpent",
            COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints",
            tier, expires_at AS "expiresAt", created_at AS "createdAt", updated_at AS "updatedAt"
     FROM customer_loyalty WHERE customer_id = $1 FOR UPDATE`,
    [customerId]
  );
  if (sel.rows.length) return expireLockedLoyaltyIfDue(client, sel.rows[0]);

  const ins = await client.query(
    `INSERT INTO customer_loyalty (customer_id, points_balance, lifetime_earned, lifetime_spent, clawback_debt_points, tier)
     VALUES ($1, 0, 0, 0, 0, 'bronze')
     ON CONFLICT (customer_id) DO UPDATE SET customer_id = EXCLUDED.customer_id
     RETURNING customer_id AS "customerId", points_balance AS "pointsBalance",
               lifetime_earned AS "lifetimeEarned", lifetime_spent AS "lifetimeSpent",
               COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints",
               tier, expires_at AS "expiresAt", created_at AS "createdAt", updated_at AS "updatedAt"`,
    [customerId]
  );
  return expireLockedLoyaltyIfDue(client, ins.rows[0]);
}

async function settleClawbackDebtInTx(client, { customerId, orderId = null, balance, clawbackDebt, eventKey, reason }) {
  const lockedRow = customerId
    ? (await client.query(
        'SELECT points_balance AS "pointsBalance", COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints" FROM customer_loyalty WHERE customer_id = $1 FOR UPDATE',
        [customerId]
      )).rows[0]
    : null;
  const liveBalance = lockedRow ? Math.max(0, Number(lockedRow.pointsBalance) || 0) : Math.max(0, Number(balance) || 0);
  const liveDebt = lockedRow ? Math.max(0, Number(lockedRow.clawbackDebtPoints) || 0) : Math.max(0, Number(clawbackDebt) || 0);
  const debtPaid = Math.min(liveDebt, liveBalance);
  if (debtPaid <= 0) {
    return {
      debtPaid: 0,
      balanceAfter: lockedRow ? Number(lockedRow.pointsBalance) : balance,
      clawbackDebtAfter: lockedRow ? Number(lockedRow.clawbackDebtPoints) : clawbackDebt
    };
  }
  const balanceAfter = liveBalance - debtPaid;
  const clawbackDebtAfter = liveDebt - debtPaid;
  const inserted = await client.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key)
     VALUES ($1, $2, 'refund', $3, $4, $5, $6)
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id`,
    [customerId, orderId, -debtPaid, balanceAfter, reason || 'Cấn trừ công nợ Xu đã tiêu từ đơn hoàn trước', eventKey]
  );
  if (!inserted.rows.length) {
    return { debtPaid: 0, balanceAfter: liveBalance, clawbackDebtAfter: liveDebt };
  }
  await client.query(
    `UPDATE customer_loyalty
     SET points_balance = $2, clawback_debt_points = $3,
         expires_at = CASE WHEN $2 > 0 THEN expires_at ELSE NULL END,
         updated_at = now()
     WHERE customer_id = $1`,
    [customerId, balanceAfter, clawbackDebtAfter]
  );
  return { debtPaid, balanceAfter, clawbackDebtAfter };
}

async function planEarnReversal(client, { customerId, orderId, earnedTotal, retainedEarnBaseVnd = null }) {
  if (!Number.isSafeInteger(earnedTotal) || earnedTotal < 0) throw fail('Tổng Xu đã tích không hợp lệ.', 409);
  const fullKey = `refund-earn:${orderId}`;
  const history = (await client.query(
    `SELECT event_key, calculation_snapshot FROM customer_loyalty_ledger
     WHERE customer_id=$1 AND order_id=$2 AND
       (event_key=$3 OR event_key LIKE $4)`,
    [customerId, orderId, fullKey, `refund-earn-partial:${orderId}:%`]
  )).rows;
  if (history.some(row => row.event_key === fullKey)) return { pointsToRevoke: 0, cumulativeRevokedEarn: earnedTotal, eventKey: fullKey };
  const reversed = history.reduce((max, row) => {
    const value = Number(row.calculation_snapshot?.cumulativeRevokedEarn);
    if (!Number.isSafeInteger(value) || value < 0 || value > earnedTotal) throw fail('Sổ cái thu hồi Xu cần được đối soát.', 409);
    return Math.max(max, value);
  }, 0);
  let retained = 0;
  if (retainedEarnBaseVnd !== null) {
    if (!Number.isSafeInteger(retainedEarnBaseVnd) || retainedEarnBaseVnd < 0) throw fail('Cơ sở giữ lại Xu không hợp lệ.', 409);
    const entries = (await client.query(
      `SELECT points, created_at::text AS "earningCreatedAt", calculation_snapshot FROM customer_loyalty_ledger
       WHERE customer_id=$1 AND order_id=$2 AND type='earn'`, [customerId, orderId]
    )).rows;
    for (const entry of entries) {
      const issued = Math.max(0, Number(entry.points || 0));
      const snapshot = entry.calculation_snapshot;
      let kept;
      if (snapshot?.version === 1 && snapshot.kind === 'earn') {
        const originalBase = Number(snapshot.earnBaseVnd);
        if (!Number.isSafeInteger(originalBase) || originalBase < 0) throw fail('Cơ sở tích Xu đã lưu không hợp lệ.', 409);
        const base = Math.min(originalBase, retainedEarnBaseVnd);
        if (snapshot.rateKind === 'basis_points' && Number.isInteger(snapshot.earnBasisPoints) && snapshot.earnBasisPoints >= 0 && snapshot.earnBasisPoints <= 10000) {
          kept = Number(BigInt(base) * BigInt(snapshot.earnBasisPoints) / 10000n);
        } else if (snapshot.rateKind === 'legacy_ratio' && Number.isFinite(snapshot.pointsRatio) && snapshot.pointsRatio >= 0 && snapshot.pointsRatio <= 1) {
          kept = Math.floor(base * snapshot.pointsRatio);
        } else throw fail('Tỷ lệ tích Xu đã lưu không hợp lệ.', 409);
      } else {
        // Recover only what historical evidence proves. Already-rounded points
        // do not generally reveal the original rate; never guess today's tier.
        const legacy = (await client.query(
          `SELECT o.total_vnd - COALESCE((SELECT SUM(r.amount_vnd + COALESCE(r.loyalty_clawback_vnd,0))
             FROM momo_refunds r WHERE r.order_id=o.id AND r.status='succeeded'
               AND COALESCE(r.completed_at,r.updated_at,r.created_at) <= $2::timestamptz),0) AS base
           FROM orders o WHERE o.id=$1`, [orderId, entry.earningCreatedAt]
        )).rows[0];
        const base = Math.max(0, Number(legacy?.base || 0));
        if (!Number.isSafeInteger(base) || (issued > 0 && base === 0)) throw fail('Dữ liệu tích Xu cũ cần được đối soát.', 409);
        const remaining = Math.min(base, retainedEarnBaseVnd);
        if (!base || !remaining) kept = 0;
        else if (remaining === base) kept = issued;
        else {
          const audits = (await client.query(
              `SELECT metadata FROM audit_events WHERE action='loyalty.earn' AND entity_type='customer'
               AND entity_id=$1 AND metadata->>'orderId'=$2 AND metadata->>'points'=$3`,
              [String(customerId), String(orderId), String(issued)]
            )).rows;
          const candidates = new Set();
          for (const { metadata } of audits) {
            const rate = metadata?.earnBasisPoints;
            if (!Number.isFinite(rate) || rate < 0 || rate > 10000) continue;
            const historicalSnapshot = metadata?.calculationSnapshot;
            const kind = historicalSnapshot?.version === 1 && historicalSnapshot.kind === 'earn' && historicalSnapshot.earnBaseVnd === base
              ? historicalSnapshot.rateKind : null;
            // Older audits do not identify integer versus legacy floating
            // arithmetic. Both must agree before a historical value is safe.
            if (Number.isInteger(rate) && kind !== 'legacy_ratio') {
              const calculate = amount => Number(BigInt(amount) * BigInt(rate) / 10000n);
              if (calculate(base) === issued) candidates.add(calculate(remaining));
            }
            if (kind !== 'basis_points') {
              const ratio = metadata?.calculationSnapshot?.pointsRatio ?? (rate / 10000);
              if (Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 && Math.floor(base * ratio) === issued) candidates.add(Math.floor(remaining * ratio));
            }
          }
          if (candidates.size !== 1) throw Object.assign(fail('Dữ liệu tích Xu cũ thiếu cách tính gốc. Cần đối soát trước khi hoàn tiền một phần.', 409), { code: 'LOYALTY_EARNING_SNAPSHOT_REQUIRED' });
          kept = [...candidates][0];
        }
      }
      retained += Math.min(issued, kept);
    }
  }
  const target = Math.max(reversed, earnedTotal - retained);
  return {
    pointsToRevoke: Math.max(0, target - reversed), cumulativeRevokedEarn: target,
    eventKey: target >= earnedTotal ? fullKey : `refund-earn-partial:${orderId}:${target}`
  };
}

const REDEEM_POLICY_VERSION = 'gaeru-xu-1b-2a-3a-20261207';

function resolveRedemptionExpiry(redeemEntries = [], nowMs = Date.now()) {
  const entries = Array.isArray(redeemEntries) ? redeemEntries : [];
  if (!entries.length) {
    return { state: 'unknown', expiryAt: null, source: 'missing_snapshot' };
  }
  // Inspect latest redemption cycle entry (supports restoration re-redemption cycles cleanly)
  const latest = entries[entries.length - 1];
  const snapshot = latest?.calculation_snapshot;
  if (!snapshot || snapshot.kind !== 'redeem') {
    return { state: 'unknown', expiryAt: null, source: 'missing_snapshot' };
  }
  if (snapshot.expiryAtRedemption === null || snapshot.expiryAtRedemption === undefined) {
    return { state: 'unknown', expiryAt: null, source: 'missing_expiry_in_snapshot' };
  }
  const expiryMs = Date.parse(snapshot.expiryAtRedemption);
  if (!Number.isFinite(expiryMs)) {
    return { state: 'unknown', expiryAt: null, source: 'invalid_snapshot' };
  }
  return {
    state: expiryMs <= nowMs ? 'expired' : 'active',
    expiryAt: new Date(expiryMs).toISOString(),
    source: 'redemption_snapshot'
  };
}

function classifyRedemptionRefundExpiry({
  redeemResolution,
  originalExpiresAt = null,
  legacyExpiredFlag = false,
  nowMs = Date.now()
}) {
  if (redeemResolution?.source === 'redemption_snapshot') {
    return {
      pastOriginalExpiry: redeemResolution.state === 'expired',
      state: redeemResolution.state,
      source: 'redemption_snapshot',
      snapshotExpiryAt: redeemResolution.expiryAt
    };
  }
  const origExpMs = originalExpiresAt ? Date.parse(originalExpiresAt) : NaN;
  if (Number.isFinite(origExpMs) && origExpMs <= nowMs) {
    return {
      pastOriginalExpiry: true,
      state: 'expired',
      source: 'legacy_account_expiry',
      snapshotExpiryAt: null
    };
  }
  if (legacyExpiredFlag) {
    return {
      pastOriginalExpiry: true,
      state: 'expired',
      source: 'legacy_ledger_estimate',
      snapshotExpiryAt: null
    };
  }
  return {
    pastOriginalExpiry: false,
    state: redeemResolution?.source === 'invalid_snapshot' ? 'unknown' : 'active',
    source: redeemResolution?.source === 'invalid_snapshot' ? 'invalid_snapshot' : 'legacy_estimate',
    snapshotExpiryAt: null
  };
}

async function previewEarnClawback(client, { customerId, orderId, lock = false, retainedEarnBaseVnd = null, revokeEarnOnly = false }) {
  if (!customerId || !orderId) {
    return { earnToRevoke: 0, recoverableFromBalance: 0, shortfallPoints: 0, currentBalance: 0, pendingRedeemRefund: 0, alreadyRevoked: false, redeemRefundPastExpiry: false, redeemRefundExpiryState: 'active', redeemRefundExpirySource: 'none' };
  }
  const revokeCheck = await client.query(
    'SELECT 1 FROM customer_loyalty_ledger WHERE event_key = $1 LIMIT 1',
    [`refund-earn:${orderId}`]
  );
  const earnAlreadyRevoked = revokeCheck.rows.length > 0;
  const orderAgg = (await client.query(
    `SELECT
       COALESCE(SUM(CASE WHEN type = 'earn' THEN ABS(points::bigint) ELSE 0 END), 0)::bigint AS "earnedOnOrder",
       COALESCE(SUM(CASE WHEN type = 'redeem' THEN ABS(points::bigint) ELSE 0 END), 0)::bigint AS "totalRedeemed",
       COALESCE(SUM(CASE WHEN type = 'refund' AND event_key LIKE 'refund-redeem:%' THEN points::bigint ELSE 0 END), 0)::bigint AS "totalRefunded",
       MAX(created_at) FILTER (WHERE type = 'redeem') AS "lastRedeemedAt"
     FROM customer_loyalty_ledger
     WHERE order_id = $1`,
    [orderId]
  )).rows[0];

  const reversal = earnAlreadyRevoked ? { pointsToRevoke: 0 } : await planEarnReversal(client, {
    customerId, orderId, earnedTotal: Math.max(0, Number(orderAgg?.earnedOnOrder || 0)), retainedEarnBaseVnd
  });
  const earnToRevoke = reversal.pointsToRevoke;
  const pendingRedeemRefund = Math.max(0, Number(orderAgg?.totalRedeemed || 0) - Number(orderAgg?.totalRefunded || 0));
  if (earnToRevoke <= 0 && pendingRedeemRefund <= 0) {
    return { earnToRevoke: 0, recoverableFromBalance: 0, shortfallPoints: 0, currentBalance: 0, pendingRedeemRefund: 0, alreadyRevoked: earnAlreadyRevoked, redeemRefundPastExpiry: false, redeemRefundExpiryState: 'active', redeemRefundExpirySource: 'none' };
  }

  let currentBalance = 0;
  let originalExpiresAt = null;
  if (lock) {
    const loyalty = await getOrCreateLoyalty(client, customerId);
    currentBalance = Math.max(0, Number(loyalty.pointsBalance || 0));
    originalExpiresAt = loyalty.originalExpiresAt ?? loyalty.expiresAt ?? null;
  } else {
    const row = (await client.query('SELECT CASE WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 0 ELSE points_balance END AS "pointsBalance", expires_at AS "expiresAt" FROM customer_loyalty WHERE customer_id = $1', [customerId])).rows[0];
    currentBalance = Math.max(0, Number(row?.pointsBalance || 0));
    originalExpiresAt = row?.expiresAt ?? null;
  }

  let redeemExpiryDecision = { pastOriginalExpiry: false, state: 'active', source: 'none', snapshotExpiryAt: null };
  if (pendingRedeemRefund > 0) {
    const redeemEntries = (await client.query(
      `SELECT id, points, created_at, calculation_snapshot
       FROM customer_loyalty_ledger
       WHERE order_id = $1 AND type = 'redeem'
       ORDER BY created_at ASC, id ASC`,
      [orderId]
    )).rows;
    const redeemResolution = resolveRedemptionExpiry(redeemEntries);
    let legacyExpiredFlag = false;
    if (redeemResolution.source !== 'redemption_snapshot' && !originalExpiresAt && currentBalance === 0 && orderAgg?.lastRedeemedAt) {
      const expiredCheck = (await client.query(
        `SELECT (
           $2::timestamptz <= now() - interval '12 months'
           OR EXISTS (
             SELECT 1 FROM customer_loyalty_ledger l
             WHERE l.customer_id = $1
               AND l.type = 'expire'
               AND (
                 ((l.event_key LIKE 'expire:%' OR l.order_id IS NULL) AND l.created_at >= $2::timestamptz)
                 OR (
                   l.event_key LIKE 'expire-on-refund:%'
                   AND EXISTS (
                     SELECT 1 FROM customer_loyalty_ledger r2
                     WHERE r2.order_id = l.order_id AND r2.type = 'redeem' AND r2.created_at >= $2::timestamptz
                   )
                 )
               )
           )
         ) AS expired`,
        [customerId, orderAgg.lastRedeemedAt]
      )).rows[0];
      legacyExpiredFlag = Boolean(expiredCheck?.expired);
    }
    redeemExpiryDecision = classifyRedemptionRefundExpiry({
      redeemResolution,
      originalExpiresAt,
      legacyExpiredFlag
    });
  }
  const redeemRefundPastExpiry = redeemExpiryDecision.pastOriginalExpiry;
  const effectivePendingRedeemRefund = revokeEarnOnly ? 0 : pendingRedeemRefund;

  if (earnToRevoke <= 0) {
    return {
      earnToRevoke: 0,
      recoverableFromBalance: 0,
      shortfallPoints: 0,
      currentBalance,
      pendingRedeemRefund: effectivePendingRedeemRefund,
      redeemRefundPastExpiry,
      redeemRefundExpiryState: redeemExpiryDecision.state,
      redeemRefundExpirySource: redeemExpiryDecision.source,
      alreadyRevoked: earnAlreadyRevoked
    };
  }

  const effectiveBalance = currentBalance + effectivePendingRedeemRefund;
  const recoverableFromBalance = Math.min(effectiveBalance, earnToRevoke);
  const shortfallPoints = Math.max(0, earnToRevoke - recoverableFromBalance);
  return {
    earnToRevoke,
    recoverableFromBalance,
    shortfallPoints,
    currentBalance,
    pendingRedeemRefund: effectivePendingRedeemRefund,
    redeemRefundPastExpiry,
    redeemRefundExpiryState: redeemExpiryDecision.state,
    redeemRefundExpirySource: redeemExpiryDecision.source,
    alreadyRevoked: earnAlreadyRevoked
  };
}

async function previewEarnClawbackBatch(client, items = []) {
  const output = new Map();
  const validItems = [];
  const seenKeys = new Set();
  for (const item of items) {
    if (!item?.customerId || !item?.orderId) continue;
    const key = `${item.customerId}:${item.orderId}:${item.revokeEarnOnly ? '1' : '0'}:${item.retainedEarnBaseVnd ?? 'full'}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    validItems.push({ ...item, _key: key });
  }
  if (!validItems.length) return output;

  const fullOnlyItems = validItems.filter(it => it.retainedEarnBaseVnd === null || it.retainedEarnBaseVnd === undefined);
  const partialItems = validItems.filter(it => it.retainedEarnBaseVnd !== null && it.retainedEarnBaseVnd !== undefined);

  if (fullOnlyItems.length > 0) {
    const orderIds = [...new Set(fullOnlyItems.map(it => it.orderId))];
    const customerIds = [...new Set(fullOnlyItems.map(it => it.customerId))];
    const [ledgerRes, loyaltyRes] = await Promise.all([
      client.query(
        `SELECT id, order_id, customer_id, type, points, event_key, created_at, calculation_snapshot
         FROM customer_loyalty_ledger
         WHERE order_id = ANY($1::uuid[])
         ORDER BY order_id, created_at ASC, id ASC`,
        [orderIds]
      ),
      client.query(
        `SELECT customer_id,
                CASE WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 0 ELSE points_balance END AS "pointsBalance",
                expires_at AS "expiresAt"
         FROM customer_loyalty
         WHERE customer_id = ANY($1::uuid[])`,
        [customerIds]
      )
    ]);

    const rowsByOrder = new Map();
    for (const row of ledgerRes.rows) {
      const list = rowsByOrder.get(row.order_id);
      if (list) list.push(row);
      else rowsByOrder.set(row.order_id, [row]);
    }
    const loyaltyByCustomer = new Map(loyaltyRes.rows.map(r => [r.customer_id, r]));

    // Identify only legacy items that need a batched expire-ledger fallback check
    const legacyExpireChecks = [];
    const prepared = [];
    const nowMs = Date.now();
    for (const item of fullOnlyItems) {
      const rows = rowsByOrder.get(item.orderId) || [];
      const fullKey = `refund-earn:${item.orderId}`;
      const partialPrefix = `refund-earn-partial:${item.orderId}:`;
      const earnAlreadyRevoked = rows.some(r => r.event_key === fullKey);
      let earnedOnOrder = 0;
      let totalRedeemed = 0;
      let totalRefunded = 0;
      let lastRedeemedAt = null;
      const redeemEntries = [];
      let partialReversed = 0;

      for (const r of rows) {
        if (r.type === 'earn') earnedOnOrder += Math.abs(Number(r.points || 0));
        if (r.type === 'redeem') {
          totalRedeemed += Math.abs(Number(r.points || 0));
          redeemEntries.push(r);
          if (!lastRedeemedAt || new Date(r.created_at) > new Date(lastRedeemedAt)) {
            lastRedeemedAt = r.created_at;
          }
        }
        if (r.type === 'refund' && String(r.event_key || '').startsWith('refund-redeem:')) {
          totalRefunded += Number(r.points || 0);
        }
        if (String(r.customer_id) === String(item.customerId) && String(r.event_key || '').startsWith(partialPrefix)) {
          const val = Number(r.calculation_snapshot?.cumulativeRevokedEarn);
          if (Number.isSafeInteger(val) && val >= 0) partialReversed = Math.max(partialReversed, val);
        }
      }

      const earnToRevoke = earnAlreadyRevoked ? 0 : Math.max(0, earnedOnOrder - partialReversed);
      const pendingRedeemRefund = Math.max(0, totalRedeemed - totalRefunded);
      const loyaltyRow = loyaltyByCustomer.get(item.customerId);
      const currentBalance = Math.max(0, Number(loyaltyRow?.pointsBalance || 0));
      const originalExpiresAt = loyaltyRow?.expiresAt ?? null;
      const redeemResolution = pendingRedeemRefund > 0 ? resolveRedemptionExpiry(redeemEntries, nowMs) : null;

      if (pendingRedeemRefund > 0 && redeemResolution?.source !== 'redemption_snapshot' && !originalExpiresAt && currentBalance === 0 && lastRedeemedAt) {
        legacyExpireChecks.push({ customerId: item.customerId, lastRedeemedAt, key: item._key });
      }
      prepared.push({
        item,
        earnAlreadyRevoked,
        earnToRevoke,
        pendingRedeemRefund,
        currentBalance,
        originalExpiresAt,
        redeemResolution
      });
    }

    const legacyExpiredByKey = new Map();
    if (legacyExpireChecks.length > 0) {
      const legacyCustomerIds = [...new Set(legacyExpireChecks.map(c => c.customerId))];
      const expireRows = (await client.query(
        `SELECT l.customer_id, l.event_key, l.order_id, l.created_at,
                (SELECT MAX(r2.created_at) FROM customer_loyalty_ledger r2 WHERE r2.order_id = l.order_id AND r2.type = 'redeem') AS "refRedeemAt"
         FROM customer_loyalty_ledger l
         WHERE l.customer_id = ANY($1::uuid[]) AND l.type = 'expire'`,
        [legacyCustomerIds]
      )).rows;
      const expiresByCust = new Map();
      for (const er of expireRows) {
        const list = expiresByCust.get(er.customer_id);
        if (list) list.push(er);
        else expiresByCust.set(er.customer_id, [er]);
      }
      const cutoffRow = (await client.query(`SELECT (now() - interval '12 months') AS cutoff`)).rows[0];
      const twelveMonthsAgoMs = cutoffRow?.cutoff ? Date.parse(cutoffRow.cutoff) : (nowMs - (365 * 24 * 60 * 60 * 1000));
      for (const chk of legacyExpireChecks) {
        const redeemedMs = Date.parse(chk.lastRedeemedAt);
        let expired = Number.isFinite(redeemedMs) && redeemedMs <= twelveMonthsAgoMs;
        if (!expired) {
          const custExpires = expiresByCust.get(chk.customerId) || [];
          expired = custExpires.some(er => {
            const ek = String(er.event_key || '');
            if ((ek.startsWith('expire:') || !er.order_id) && Date.parse(er.created_at) >= redeemedMs) return true;
            if (ek.startsWith('expire-on-refund:') && er.refRedeemAt && Date.parse(er.refRedeemAt) >= redeemedMs) return true;
            return false;
          });
        }
        legacyExpiredByKey.set(chk.key, expired);
      }
    }

    for (const p of prepared) {
      const { item, earnAlreadyRevoked, earnToRevoke, pendingRedeemRefund, currentBalance, originalExpiresAt, redeemResolution } = p;
      if (earnToRevoke <= 0 && pendingRedeemRefund <= 0) {
        output.set(item.orderId, {
          earnToRevoke: 0, recoverableFromBalance: 0, shortfallPoints: 0, currentBalance: 0,
          pendingRedeemRefund: 0, alreadyRevoked: earnAlreadyRevoked,
          redeemRefundPastExpiry: false, redeemRefundExpiryState: 'active', redeemRefundExpirySource: 'none'
        });
        continue;
      }
      const redeemExpiryDecision = pendingRedeemRefund > 0
        ? classifyRedemptionRefundExpiry({
            redeemResolution,
            originalExpiresAt,
            legacyExpiredFlag: Boolean(legacyExpiredByKey.get(item._key)),
            nowMs
          })
        : { pastOriginalExpiry: false, state: 'active', source: 'none', snapshotExpiryAt: null };
      const effectivePendingRedeemRefund = item.revokeEarnOnly ? 0 : pendingRedeemRefund;
      const effectiveBalance = currentBalance + effectivePendingRedeemRefund;
      const recoverableFromBalance = earnToRevoke > 0 ? Math.min(effectiveBalance, earnToRevoke) : 0;
      const shortfallPoints = earnToRevoke > 0 ? Math.max(0, earnToRevoke - recoverableFromBalance) : 0;
      output.set(item.orderId, {
        earnToRevoke,
        recoverableFromBalance,
        shortfallPoints,
        currentBalance,
        pendingRedeemRefund: effectivePendingRedeemRefund,
        redeemRefundPastExpiry: redeemExpiryDecision.pastOriginalExpiry,
        redeemRefundExpiryState: redeemExpiryDecision.state,
        redeemRefundExpirySource: redeemExpiryDecision.source,
        alreadyRevoked: earnAlreadyRevoked
      });
    }
  }

  for (const item of partialItems) {
    output.set(item.orderId, await previewEarnClawback(client, { ...item, lock: false }));
  }

  return output;
}

async function earnPoints(client, { customerId, orderId, orderTotalVnd, pointsRatio, reason, actor }) {
  if (!customerId) return null;

  const eventKey = orderId ? `earn:${orderId}` : `earn:manual:${require('node:crypto').randomUUID()}`;
  const existing = await client.query(
    `SELECT id, points, balance_after AS "balanceAfter"
     FROM customer_loyalty_ledger WHERE event_key = $1`,
    [eventKey]
  );
  if (existing.rows.length) {
    const cur = (await client.query('SELECT points_balance AS "pointsBalance", COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints" FROM customer_loyalty WHERE customer_id = $1', [customerId])).rows[0];
    return {
      success: true,
      existing: true,
      earnedPoints: existing.rows[0].points,
      balanceAfter: cur ? cur.pointsBalance : existing.rows[0].balanceAfter,
      clawbackDebtAfter: cur ? cur.clawbackDebtPoints : 0
    };
  }

  const loyalty = await getOrCreateLoyalty(client, customerId);
  const policy = await readPolicy(client);
  const earningTier = calculateTier(loyalty.lifetimeEarned, policy);
  const matchedTier = policy.tiers.find(tier => tier.id === earningTier) || policy.tiers[0];
  const earnBasisPoints = matchedTier ? matchedTier.earnBasisPoints : 100;
  const ratio = pointsRatio === undefined ? earnBasisPoints / 10000 : pointsRatio;
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1 || !Number.isSafeInteger(Number(orderTotalVnd)) || Number(orderTotalVnd) < 0) throw fail('Dữ liệu tích Xu không hợp lệ.');
  let effectiveEarnBaseVnd = Number(orderTotalVnd);
  if (orderId && effectiveEarnBaseVnd > 0) {
    const ordGuard = await client.query(
      `SELECT status, return_completed_at FROM orders WHERE id = $1`,
      [orderId]
    );
    const ordRow = ordGuard?.rows?.[0];
    if (ordRow && (ordRow.return_completed_at || ordRow.status === 'cancelled')) {
      return { success: true, earnedPoints: 0, skippedReason: 'order_returned_or_cancelled' };
    }
    const refundRes = await client.query(
      `SELECT COALESCE(SUM(amount_vnd + COALESCE(loyalty_clawback_vnd, 0)), 0)::bigint AS refunded_vnd
       FROM momo_refunds
       WHERE order_id = $1 AND status = 'succeeded'`,
      [orderId]
    );
    const refundedVnd = Number(refundRes?.rows?.[0]?.refunded_vnd || 0);
    if (refundedVnd > 0) {
      effectiveEarnBaseVnd = Math.max(0, effectiveEarnBaseVnd - refundedVnd);
    }
  }
  // Policy rates are integer basis points: divide only after the exact product.
  // Explicit legacy ratio overrides keep their existing floating-point rounding.
  const points = pointsRatio === undefined
    ? Number(BigInt(effectiveEarnBaseVnd) * BigInt(earnBasisPoints) / 10000n)
    : Math.floor(effectiveEarnBaseVnd * ratio);
  if (points <= 0) return { success: true, earnedPoints: 0 };
  const newBalance = loyalty.pointsBalance + points;
  const newLifetimeEarned = loyalty.lifetimeEarned + points;
  if (newBalance > 2147483647 || newLifetimeEarned > 2147483647) throw fail('Số dư Xu vượt giới hạn cho phép.', 409);
  const newTier = calculateTier(newLifetimeEarned, policy);

  await client.query(
    `UPDATE customer_loyalty
     SET points_balance = $2, lifetime_earned = $3, tier = $4,
         expires_at = CASE WHEN $2 > 0 THEN now() + interval '12 months' ELSE NULL END,
         updated_at = now()
     WHERE customer_id = $1`,
    [customerId, newBalance, newLifetimeEarned, newTier]
  );

  const calculationSnapshot = { version: 1, kind: 'earn', earnBaseVnd: effectiveEarnBaseVnd, rateKind: pointsRatio === undefined ? 'basis_points' : 'legacy_ratio', earnBasisPoints, pointsRatio: pointsRatio === undefined ? null : ratio, policyVersion: policy.version };
  const entry = await client.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
     VALUES ($1, $2, 'earn', $3, $4, $5, $6, $7)
     RETURNING *`,
    [customerId, orderId || null, points, newBalance, reason || `Tích Xu từ đơn hàng #${orderId || ''} · ${TIER_NAMES[earningTier]} ${ratio * 100}% · Chính sách v${policy.version}`, eventKey,
      calculationSnapshot]
  );

  let settlement = { debtPaid: 0, balanceAfter: newBalance, clawbackDebtAfter: loyalty.clawbackDebtPoints || 0 };
  if (settlement.clawbackDebtAfter > 0 && newBalance > 0) {
    settlement = await settleClawbackDebtInTx(client, {
      customerId,
      orderId: orderId || null,
      balance: newBalance,
      clawbackDebt: settlement.clawbackDebtAfter,
      eventKey: `debt-settle:earn:${orderId || entry.rows[0].id}`,
      reason: `Cấn trừ công nợ Xu đã tiêu từ đơn hoàn trước · Đơn #${orderId || ''}`
    });
  }

  if (actor) {
    await appendAudit(client, {
      actor,
      action: 'loyalty.earn',
      entityType: 'customer',
      entityId: customerId,
      metadata: {
        points,
        orderId,
        newBalance: settlement.balanceAfter,
        debtSettled: settlement.debtPaid,
        clawbackDebtAfter: settlement.clawbackDebtAfter,
        tier: newTier,
        earningTier,
        earnBasisPoints: pointsRatio === undefined ? earnBasisPoints : ratio * 10000,
        calculationSnapshot,
        policyVersion: policy.version
      }
    });
  }

  return {
    success: true,
    existing: false,
    earnedPoints: points,
    debtSettled: settlement.debtPaid,
    balanceAfter: settlement.balanceAfter,
    clawbackDebtAfter: settlement.clawbackDebtAfter,
    tier: newTier,
    ledgerId: entry.rows[0].id
  };
}

async function getPendingRefundLockedEarnPoints(client, customerId) {
  if (!customerId) return 0;
  const reg = (await client.query("SELECT to_regclass('public.momo_refunds') AS tbl")).rows[0];
  if (!reg?.tbl) return 0;
  const row = (await client.query(
    `SELECT COALESCE(SUM(GREATEST(earned.points - COALESCE((
         SELECT MAX((rv.calculation_snapshot->>'cumulativeRevokedEarn')::bigint)
         FROM customer_loyalty_ledger rv WHERE rv.customer_id=$1 AND rv.order_id=earned.order_id
           AND rv.event_key LIKE 'refund-earn-partial:' || earned.order_id::text || ':%'
       ),0),0)),0)::bigint AS locked
     FROM (SELECT l.order_id, SUM(ABS(l.points::bigint)) AS points
     FROM customer_loyalty_ledger l
     WHERE l.customer_id = $1
       AND l.type = 'earn'
       AND l.order_id IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM momo_refunds r
         WHERE r.order_id = l.order_id
           AND r.status IN ('pending_provider', 'pending', 'ambiguous')
       )
       AND NOT EXISTS (
         SELECT 1 FROM customer_loyalty_ledger rv
         WHERE rv.event_key = 'refund-earn:' || l.order_id::text
       ) GROUP BY l.order_id) earned`,
    [customerId]
  )).rows[0];
  return Math.max(0, Number(row?.locked || 0));
}

async function redeemPoints(client, { customerId, orderId, pointsToRedeem, maxRedeemRatio = 0.5, orderTotalVnd, maxPayableVnd, cycleKey = null, alreadyReservedPoints = 0, reason, actor }) {
  if (!customerId) throw fail('Khách hàng cần đăng nhập để sử dụng GAERU Xu.', 401);
  let redeemAmount = Number(pointsToRedeem) || 0;
  if (!Number.isSafeInteger(redeemAmount) || redeemAmount < 0) {
    throw fail('Số lượng GAERU Xu sử dụng không hợp lệ.', 400);
  }
  if (redeemAmount === 0) return { success: true, redeemedPoints: 0, discountVnd: 0 };

  const eventKey = cycleKey ? `redeem:${orderId}:${cycleKey}` : `redeem:${orderId}`;
  const existing = await client.query(
    `SELECT id, points, balance_after AS "balanceAfter"
     FROM customer_loyalty_ledger WHERE event_key = $1`,
    [eventKey]
  );
  if (existing.rows.length) {
    const pts = Math.abs(existing.rows[0].points);
    return { success: true, existing: true, redeemedPoints: pts, discountVnd: pts, balanceAfter: existing.rows[0].balanceAfter };
  }

  if (orderTotalVnd !== undefined && orderTotalVnd !== null) {
    const maxAllowedByRatio = Math.max(0, Math.floor(Number(orderTotalVnd) * maxRedeemRatio));
    if (redeemAmount > maxAllowedByRatio) {
      throw fail(`Số Xu sử dụng vượt quá giới hạn cho phép (${new Intl.NumberFormat('vi-VN').format(maxAllowedByRatio)} Xu cho đơn này).`, 409);
    }
  }

  if (maxPayableVnd !== undefined && maxPayableVnd !== null) {
    const payableCap = Math.max(0, Math.floor(Number(maxPayableVnd)));
    redeemAmount = Math.min(redeemAmount, payableCap);
    if (redeemAmount <= 0) {
      return { success: true, existing: false, redeemedPoints: 0, discountVnd: 0 };
    }
  }

  const loyalty = await getOrCreateLoyalty(client, customerId);
  const refundLocked = await getPendingRefundLockedEarnPoints(client, customerId);
  const spendableBalance = Math.max(0, loyalty.pointsBalance - refundLocked);
  const reserved = Math.max(0, Number(alreadyReservedPoints) || 0);
  const availableWithReserve = spendableBalance + reserved;
  if (availableWithReserve < redeemAmount) {
    throw fail(
      refundLocked > 0
        ? `Số dư GAERU Xu khả dụng không đủ (${availableWithReserve} Xu khả dụng, ${refundLocked} Xu đang tạm khóa chờ đối soát hoàn tiền MoMo).`
        : `Số dư GAERU Xu không đủ (Hiện có: ${availableWithReserve} Xu, yêu cầu: ${redeemAmount} Xu).`,
      409
    );
  }

  const newBalance = loyalty.pointsBalance + reserved - redeemAmount;
  const newLifetimeSpent = loyalty.lifetimeSpent + redeemAmount;
  const preRedeemExpiresAt = loyalty.originalExpiresAt ?? loyalty.expiresAt ?? null;

  const updatedLoyalty = (await client.query(
    `UPDATE customer_loyalty
     SET points_balance = $2, lifetime_spent = $3,
         expires_at = COALESCE(expires_at, now() + interval '12 months'),
         updated_at = now()
     WHERE customer_id = $1
     RETURNING expires_at`,
    [customerId, newBalance, newLifetimeSpent]
  )).rows[0];

  const effectiveExpiryAtRedemption = preRedeemExpiresAt || updatedLoyalty?.expires_at || null;
  const redeemSnapshot = {
    version: 2,
    kind: 'redeem',
    redeemedPoints: redeemAmount,
    expiryAtRedemption: effectiveExpiryAtRedemption ? new Date(effectiveExpiryAtRedemption).toISOString() : null,
    redeemedAt: new Date().toISOString(),
    policyVersion: REDEEM_POLICY_VERSION
  };

  const entry = await client.query(
    `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
     VALUES ($1, $2, 'redeem', $3, $4, $5, $6, $7::jsonb)
     RETURNING *`,
    [customerId, orderId || null, -redeemAmount, newBalance, reason || `Tiêu Xu cho đơn hàng #${orderId || ''}`, eventKey, JSON.stringify(redeemSnapshot)]
  );

  if (actor) {
    await appendAudit(client, {
      actor,
      action: 'loyalty.redeem',
      entityType: 'customer',
      entityId: customerId,
      metadata: { redeemedPoints: redeemAmount, orderId, newBalance }
    });
  }

  return { success: true, existing: false, redeemedPoints: redeemAmount, discountVnd: redeemAmount, balanceAfter: newBalance, ledgerId: entry.rows[0].id };
}

async function refundPoints(client, { customerId, orderId, reason = 'Hoàn trả do đơn hủy hoặc trả hàng', actor, cashRecoveredEarnVnd = 0, revokeEarnOnly = false, retainedEarnBaseVnd = null }) {
  if (!customerId || !orderId) return { success: false, reason: 'Thiếu thông tin' };

  let refundedRedeem = 0;
  let graceExtended30Days = false;
  let redeemRefundExpiryState = null;
  let redeemRefundExpirySource = null;
  let revokedEarn = 0;
  let unrecoveredEarn = 0;
  let cashRecoveredEarn = 0;
  let debtAdded = 0;

  // 1. Check net unrefunded redeemed points for this order -> Refund them
  const redeemAgg = (await client.query(
    `SELECT
       COALESCE(SUM(CASE WHEN type = 'redeem' THEN ABS(points::bigint) ELSE 0 END), 0)::bigint AS "totalRedeemed",
       COALESCE(SUM(CASE WHEN type = 'refund' AND event_key LIKE 'refund-redeem:%' THEN points::bigint ELSE 0 END), 0)::bigint AS "totalRefunded",
       COUNT(*) FILTER (WHERE type = 'refund' AND event_key LIKE 'refund-redeem:%')::int AS "refundCount",
       MAX(created_at) FILTER (WHERE type = 'redeem') AS "lastRedeemedAt"
     FROM customer_loyalty_ledger
     WHERE order_id = $1`,
    [orderId]
  )).rows[0];

  const earnEntry = await client.query(
    `SELECT points FROM customer_loyalty_ledger
     WHERE order_id = $1 AND type = 'earn'`,
    [orderId]
  );

  const pointsToRefund = Math.max(0, Number(redeemAgg?.totalRedeemed || 0) - Number(redeemAgg?.totalRefunded || 0));
  const earnedTotal = earnEntry.rows.reduce((sum, r) => sum + Math.abs(r.points || 0), 0);

  let loyalty = ((!revokeEarnOnly && pointsToRefund > 0) || earnedTotal > 0)
    ? await getOrCreateLoyalty(client, customerId)
    : null;
  const reversal = await planEarnReversal(client, { customerId, orderId, earnedTotal, retainedEarnBaseVnd });
  const pointsToRevoke = reversal.pointsToRevoke;

  if (!revokeEarnOnly && pointsToRefund > 0) {
    const refundCount = redeemAgg?.refundCount || 0;
    const refundEventKey = refundCount === 0 ? `refund-redeem:${orderId}` : `refund-redeem:${orderId}:${refundCount + 1}`;
    const checkRefund = await client.query('SELECT id FROM customer_loyalty_ledger WHERE event_key = $1', [refundEventKey]);
    if (!checkRefund.rows.length) {
      const newBalance = loyalty.pointsBalance + pointsToRefund;
      if (newBalance > 2147483647) throw fail('Số dư Xu vượt giới hạn cho phép.', 409);
      const newSpent = Math.max(0, loyalty.lifetimeSpent - pointsToRefund);

      const redeemEntries = (await client.query(
        `SELECT id, points, created_at, calculation_snapshot
         FROM customer_loyalty_ledger
         WHERE order_id = $1 AND type = 'redeem'
         ORDER BY created_at ASC, id ASC`,
        [orderId]
      )).rows;
      const redeemResolution = resolveRedemptionExpiry(redeemEntries);
      const effectiveOrigExpiresAt = loyalty.originalExpiresAt ?? loyalty.expiresAt ?? null;
      let legacyExpiredFlag = false;
      if (redeemResolution.source !== 'redemption_snapshot' && !effectiveOrigExpiresAt && Number(loyalty.pointsBalance || 0) === 0 && redeemAgg?.lastRedeemedAt) {
        const expiredCheck = (await client.query(
          `SELECT (
             $2::timestamptz <= now() - interval '12 months'
             OR EXISTS (
               SELECT 1 FROM customer_loyalty_ledger l
               WHERE l.customer_id = $1
                 AND l.type = 'expire'
                 AND (
                   ((l.event_key LIKE 'expire:%' OR l.order_id IS NULL) AND l.created_at >= $2::timestamptz)
                   OR (
                     l.event_key LIKE 'expire-on-refund:%'
                     AND EXISTS (
                       SELECT 1 FROM customer_loyalty_ledger r2
                       WHERE r2.order_id = l.order_id AND r2.type = 'redeem' AND r2.created_at >= $2::timestamptz
                     )
                   )
                 )
             )
           ) AS expired`,
          [customerId, redeemAgg.lastRedeemedAt]
        )).rows[0];
        legacyExpiredFlag = Boolean(expiredCheck?.expired);
      }
      const expiryDecision = classifyRedemptionRefundExpiry({
        redeemResolution,
        originalExpiresAt: effectiveOrigExpiresAt,
        legacyExpiredFlag
      });
      const alreadyPastOriginalExpiry = expiryDecision.pastOriginalExpiry;
      redeemRefundExpiryState = expiryDecision.state;
      redeemRefundExpirySource = expiryDecision.source;
      // Policy 1(B) + XU-01: Restore redeemed Xu to usable balance.
      // - If original expiry (from redemption snapshot or legacy evidence) already passed -> grant >= 30 days grace (never shortening an active longer expiry).
      // - If original expiry from snapshot is still active -> preserve at least that original expiry without resurrecting a full +12m expiry.
      const restoredBalance = newBalance;

      await client.query(
        `UPDATE customer_loyalty
         SET points_balance = $2, lifetime_spent = $3,
             expires_at = CASE
               WHEN $4::boolean THEN GREATEST(COALESCE(expires_at, now() + interval '30 days'), now() + interval '30 days')
               WHEN $2 > 0 AND $5::timestamptz IS NOT NULL THEN GREATEST(COALESCE(expires_at, $5::timestamptz), $5::timestamptz)
               WHEN $2 > 0 THEN COALESCE(expires_at, now() + interval '12 months')
               ELSE expires_at
             END,
             updated_at = now()
         WHERE customer_id = $1`,
        [customerId, restoredBalance, newSpent, alreadyPastOriginalExpiry, expiryDecision.snapshotExpiryAt]
      );

      const refundReason = alreadyPastOriginalExpiry
        ? `Hoàn lại Xu đã dùng cho đơn #${orderId} (gia hạn 30 ngày sử dụng cho Xu đã quá hạn gốc): ${reason}`
        : `Hoàn lại Xu đã dùng cho đơn #${orderId}: ${reason}`;
      await client.query(
        `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key)
         VALUES ($1, $2, 'refund', $3, $4, $5, $6)`,
        [customerId, orderId, pointsToRefund, restoredBalance, refundReason, refundEventKey]
      );
      loyalty.pointsBalance = restoredBalance;
      loyalty.lifetimeSpent = newSpent;
      refundedRedeem = pointsToRefund;
      graceExtended30Days = alreadyPastOriginalExpiry;
    }
  }

  // 2. Check if order had earned points -> Revoke from balance, apply cash refund clawback, and record any remaining deficit as clawback_debt_points
  if (earnEntry.rows.length) {
    const revokeEventKey = reversal.eventKey;
    const checkRevoke = await client.query('SELECT id FROM customer_loyalty_ledger WHERE event_key = $1', [revokeEventKey]);
    if (!checkRevoke.rows.length && pointsToRevoke > 0) {
      const actualRevoked = Math.min(loyalty.pointsBalance, pointsToRevoke);
      unrecoveredEarn = Math.max(0, pointsToRevoke - actualRevoked);
      cashRecoveredEarn = Math.min(unrecoveredEarn, Math.max(0, Math.floor(Number(cashRecoveredEarnVnd) || 0)));
      debtAdded = Math.max(0, unrecoveredEarn - cashRecoveredEarn);

      const newBalance = loyalty.pointsBalance - actualRevoked;
      const newDebt = (loyalty.clawbackDebtPoints || 0) + debtAdded;
      const newEarned = Math.max(0, loyalty.lifetimeEarned - pointsToRevoke);
      const newTier = calculateTier(newEarned, await readPolicy(client));

      await client.query(
        `UPDATE customer_loyalty
         SET points_balance = $2, clawback_debt_points = $3, lifetime_earned = $4, tier = $5,
             expires_at = CASE WHEN $2 > 0 THEN expires_at ELSE NULL END,
             updated_at = now()
         WHERE customer_id = $1`,
        [customerId, newBalance, newDebt, newEarned, newTier]
      );

      const detailNote = (cashRecoveredEarn > 0 || debtAdded > 0)
        ? ` (trừ số dư: ${actualRevoked} Xu${cashRecoveredEarn > 0 ? `, khấu trừ tiền hoàn: ${cashRecoveredEarn} ₫` : ''}${debtAdded > 0 ? `, ghi nợ Xu: ${debtAdded} Xu` : ''})`
        : '';

      // Even a zero-balance reversal needs a durable replay marker.
      await client.query(
        `INSERT INTO customer_loyalty_ledger (customer_id, order_id, type, points, balance_after, reason, event_key, calculation_snapshot)
         VALUES ($1, $2, 'refund', $3, $4, $5, $6, $7)`,
        [customerId, orderId, -actualRevoked, newBalance, `Thu hồi Xu đã tích từ đơn #${orderId}: ${reason}${detailNote}`, revokeEventKey,
          { version: 1, kind: 'earn_reversal', revokedEarnPoints: pointsToRevoke, cumulativeRevokedEarn: reversal.cumulativeRevokedEarn, retainedEarnBaseVnd }]
      );
      loyalty.pointsBalance = newBalance;
      loyalty.clawbackDebtPoints = newDebt;
      loyalty.lifetimeEarned = newEarned;
      revokedEarn = actualRevoked;
    }
  }

  // 3. If restoring redeemed points pushed balance > 0 on an account with prior unrecovered debt, settle it atomically
  if (loyalty && refundedRedeem > 0 && loyalty.clawbackDebtPoints > 0 && loyalty.pointsBalance > 0) {
    const refundCount = redeemAgg?.refundCount || 0;
    const settleKey = refundCount === 0 ? `debt-settle:refund:${orderId}` : `debt-settle:refund:${orderId}:${refundCount + 1}`;
    const settlement = await settleClawbackDebtInTx(client, {
      customerId,
      orderId,
      balance: loyalty.pointsBalance,
      clawbackDebt: loyalty.clawbackDebtPoints,
      eventKey: settleKey,
      reason: `Cấn trừ công nợ Xu đã tiêu từ đơn hoàn trước khi hoàn Xu đơn #${orderId}`
    });
    loyalty.pointsBalance = settlement.balanceAfter;
    loyalty.clawbackDebtPoints = settlement.clawbackDebtAfter;
  }

  if (actor && (refundedRedeem > 0 || revokedEarn > 0 || unrecoveredEarn > 0)) {
    await appendAudit(client, {
      actor,
      action: 'loyalty.refund',
      entityType: 'customer',
      entityId: customerId,
      metadata: {
        orderId,
        refundedRedeem,
        graceExtended30Days,
        redeemRefundExpiryState,
        redeemRefundExpirySource,
        revokedEarn,
        cashRecoveredEarn,
        debtAdded,
        clawbackDebtAfter: loyalty?.clawbackDebtPoints ?? 0,
        unrecoveredEarn,
        reason
      }
    });
  }

  return {
    success: true,
    refundedRedeem,
    graceExtended30Days,
    redeemRefundExpiryState,
    redeemRefundExpirySource,
    revokedEarn,
    cashRecoveredEarn,
    debtAdded,
    unrecoveredEarn
  };
}

async function adjustPoints(pool, { customerId, points, reason, actor, requestKey = require('node:crypto').randomUUID() }) {
  if (!Number.isSafeInteger(points) || !points || Math.abs(points) > 2000000000) throw fail('Số Xu điều chỉnh phải là số nguyên khác 0 trong giới hạn cho phép.', 400);
  if (!reason || reason.trim().length < 3) throw fail('Cần nhập lý do điều chỉnh cụ thể.', 400);

  return withTransaction(pool, async client => {
    const customer = (await client.query('SELECT id, active, deleted_at FROM customers WHERE id=$1 FOR UPDATE', [customerId])).rows[0];
    if (!customer || customer.deleted_at) throw fail('Không tìm thấy khách hàng đang quản lý.', 404);
    if (!customer.active) throw fail('Không điều chỉnh Xu cho tài khoản đang khóa.', 409);
    const loyalty = await getOrCreateLoyalty(client, customerId);
    const eventKey = `adjust:${customerId}:${requestKey}`;
    const old = (await client.query('SELECT id, points, reason, balance_after FROM customer_loyalty_ledger WHERE event_key=$1', [eventKey])).rows[0];
    if (old) {
      if (old.points !== points || old.reason !== reason) throw fail('Mã yêu cầu đã được dùng cho nội dung điều chỉnh khác.', 409);
      return { success: true, existing: true, points: old.points, balanceAfter: loyalty.pointsBalance, clawbackDebtAfter: loyalty.clawbackDebtPoints || 0, ledgerId: old.id };
    }
    const newBalance = loyalty.pointsBalance + points;
    if (newBalance < 0) throw fail('Số dư Xu sau điều chỉnh không thể âm.', 409);
    if (newBalance > 2147483647) throw fail('Số dư Xu vượt giới hạn cho phép.', 409);

    const excessEarned = Math.max(0, loyalty.lifetimeEarned - (loyalty.lifetimeSpent + newBalance));
    const newEarned = points > 0
      ? loyalty.lifetimeEarned + points
      : Math.max(0, loyalty.lifetimeEarned - Math.min(Math.abs(points), excessEarned));
    if (newEarned > 2147483647) throw fail('Tổng Xu đã tích vượt giới hạn cho phép.', 409);
    const newTier = calculateTier(newEarned, await readPolicy(client));

    await client.query(
      `UPDATE customer_loyalty
       SET points_balance = $2, lifetime_earned = $3, tier = $4,
           expires_at = CASE
             WHEN $2 <= 0 THEN NULL
             WHEN $5 > 0 THEN now() + interval '12 months'
             ELSE COALESCE(expires_at, now() + interval '12 months')
           END,
           updated_at = now()
       WHERE customer_id = $1`,
      [customerId, newBalance, newEarned, newTier, points]
    );

    const entry = await client.query(
      `INSERT INTO customer_loyalty_ledger (customer_id, type, points, balance_after, reason, event_key)
       VALUES ($1, 'adjustment', $2, $3, $4, $5)
       RETURNING *`,
      [customerId, points, newBalance, reason, eventKey]
    );

    let settlement = { debtPaid: 0, balanceAfter: newBalance, clawbackDebtAfter: loyalty.clawbackDebtPoints || 0 };
    if (points > 0 && settlement.clawbackDebtAfter > 0 && newBalance > 0) {
      settlement = await settleClawbackDebtInTx(client, {
        customerId,
        orderId: null,
        balance: newBalance,
        clawbackDebt: settlement.clawbackDebtAfter,
        eventKey: `debt-settle:adjust:${eventKey}`,
        reason: `Cấn trừ công nợ Xu đã tiêu từ đơn hoàn trước khi điều chỉnh`
      });
    }

    await appendAudit(client, {
      actor,
      action: 'loyalty.adjust',
      entityType: 'customer',
      entityId: customerId,
      metadata: {
        points,
        reason,
        newBalance: settlement.balanceAfter,
        debtSettled: settlement.debtPaid,
        clawbackDebtAfter: settlement.clawbackDebtAfter,
        tier: newTier
      }
    });

    return {
      success: true,
      points,
      balanceAfter: settlement.balanceAfter,
      debtSettled: settlement.debtPaid,
      clawbackDebtAfter: settlement.clawbackDebtAfter,
      tier: newTier,
      ledgerId: entry.rows[0].id
    };
  });
}

// -----------------------------------------------------------------------------
// ROUTER FACTORY
// -----------------------------------------------------------------------------
function createLoyaltyApi(pool) {
  const customerRouter = Router();
  const adminRouter = Router();

  // Customer Routes
  customerRouter.get('/loyalty', async (req, res, next) => {
    try {
      const customerId = req.session?.customer?.id;
      if (!customerId) return res.status(401).json({ error: 'Vui lòng đăng nhập để xem thông tin GAERU Xu.' });
      const activeCust = (await pool.query('SELECT id FROM customers WHERE id = $1 AND active = true AND deleted_at IS NULL', [customerId])).rows[0];
      if (!activeCust) return res.status(401).json({ error: 'Tài khoản không còn hoạt động.' });

      let loyaltyRow = (await pool.query(
        `SELECT customer_id AS "customerId", points_balance AS "pointsBalance", lifetime_earned AS "lifetimeEarned",
                lifetime_spent AS "lifetimeSpent", COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints",
                tier, expires_at AS "expiresAt", updated_at AS "updatedAt"
         FROM customer_loyalty WHERE customer_id = $1`,
        [customerId]
      )).rows[0];
      if (loyaltyRow && loyaltyRow.pointsBalance > 0 && loyaltyRow.expiresAt && new Date(loyaltyRow.expiresAt).getTime() <= Date.now()) {
        loyaltyRow = await withTransaction(pool, client => getOrCreateLoyalty(client, customerId));
      }
      if (loyaltyRow && Object.prototype.hasOwnProperty.call(loyaltyRow, 'originalExpiresAt')) {
        const { originalExpiresAt: _orig, ...cleanRow } = loyaltyRow;
        loyaltyRow = cleanRow;
      }
      const loyalty = loyaltyRow || {
        pointsBalance: 0,
        lifetimeEarned: 0,
        lifetimeSpent: 0,
        clawbackDebtPoints: 0,
        expiresAt: null,
        tier: 'bronze'
      };
      const policy = await readPolicy(pool);
      loyalty.tier = calculateTier(loyalty.lifetimeEarned, policy);
      const lockedPoints = await getPendingRefundLockedEarnPoints(pool, customerId);
      loyalty.lockedPoints = lockedPoints;
      loyalty.availableBalance = Math.max(0, Number(loyalty.pointsBalance || 0) - lockedPoints);

      const ledgerRes = await pool.query(
        `SELECT id, order_id AS "orderId", type, points, balance_after AS "balanceAfter",
                reason, created_at AS "createdAt"
         FROM customer_loyalty_ledger
         WHERE customer_id = $1
         ORDER BY created_at DESC LIMIT 50`,
        [customerId]
      );

      res.json({
        loyalty,
        ledger: ledgerRes.rows,
        tierBenefits: tierBenefits(policy), policyVersion: policy.version
      });
    } catch (e) {
      next(e);
    }
  });

  customerRouter.post('/loyalty/quote',
    requireCsrf,
    rateLimit({ ...require('./security-hardening').sharedStore(pool, {}, 'loyalty-quote'), windowMs: 60000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false }),
    async (req, res, next) => {
      try {
        const customerId = req.session?.customer?.id;
        if (!customerId) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
        const activeCust = (await pool.query('SELECT id FROM customers WHERE id = $1 AND active = true AND deleted_at IS NULL', [customerId])).rows[0];
        if (!activeCust) return res.status(401).json({ error: 'Tài khoản không còn hoạt động.' });

        const { subtotalVnd, existingDiscountVnd = 0, payableBeforeLoyaltyVnd, pointsRequested } = z.object({
          subtotalVnd: z.number().int().min(0),
          existingDiscountVnd: z.number().int().min(0).optional(),
          payableBeforeLoyaltyVnd: z.number().int().min(0).optional(),
          pointsRequested: z.number().int().min(0).optional()
        }).parse(req.body);

        const loyaltyRes = await pool.query(
          `SELECT points_balance, expires_at FROM customer_loyalty WHERE customer_id = $1`,
          [customerId]
        );
        let currentBalance = loyaltyRes.rows[0]?.points_balance || 0;
        if (currentBalance > 0 && loyaltyRes.rows[0]?.expires_at && new Date(loyaltyRes.rows[0].expires_at).getTime() <= Date.now()) {
          const refreshed = await withTransaction(pool, client => getOrCreateLoyalty(client, customerId));
          currentBalance = refreshed.pointsBalance || 0;
        }
        const lockedPoints = await getPendingRefundLockedEarnPoints(pool, customerId);
        const availableBalance = Math.max(0, currentBalance - lockedPoints);
        const remainingProductVnd = payableBeforeLoyaltyVnd !== undefined
          ? Math.min(subtotalVnd, payableBeforeLoyaltyVnd)
          : Math.max(0, subtotalVnd - existingDiscountVnd);
        const maxRedeemAllowed = Math.min(Math.floor(subtotalVnd * 0.5), remainingProductVnd);
        const maxApplicable = Math.min(availableBalance, maxRedeemAllowed);
        const appliedPoints = pointsRequested !== undefined ? Math.min(pointsRequested, maxApplicable) : maxApplicable;

        res.json({
          currentBalance,
          lockedPoints,
          availableBalance,
          maxRedeemAllowed,
          appliedPoints,
          discountVnd: appliedPoints,
          finalSubtotalVnd: Math.max(0, remainingProductVnd - appliedPoints)
        });
      } catch (e) {
        next(e);
      }
    }
  );

  // Admin Routes
  adminRouter.get('/customers/loyalty-policy', requirePermission('customers.read'), async (_req, res, next) => {
    try { const policy = await readPolicy(pool); res.json({ policy, tierBenefits: tierBenefits(policy) }); } catch (e) { next(e); }
  });
  adminRouter.put('/customers/loyalty-policy', requirePermission('settings.write'), requireCsrf, async (req, res, next) => {
    try {
      const parsed = policySchema.parse(req.body);
      const saved = await withTransaction(pool, async client => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:loyalty-policy'))");
        const previous = await readPolicy(client);
        if (parsed.version !== previous.version) throw fail('Chính sách đã thay đổi. Tải lại trước khi lưu.', 409);
        const policy = { ...parsed, version: previous.version + 1 };
        await client.query("INSERT INTO store_settings(setting_key,setting_value) VALUES('loyalty_policy',$1::jsonb) ON CONFLICT(setting_key) DO UPDATE SET setting_value=EXCLUDED.setting_value, updated_at=now()", [JSON.stringify(policy)]);
        await appendAudit(client, { actor: req.admin, action: 'loyalty.policy.update', entityType: 'setting', entityId: 'loyalty_policy', metadata: { previous, policy } });
        return policy;
      });
      res.json({ policy: saved, tierBenefits: tierBenefits(saved) });
    } catch (e) { next(e); }
  });
  adminRouter.get('/customers/loyalty-members', requirePermission('customers.read'), async (req,res,next)=>{
    try{
      const page=z.coerce.number().int().min(1).max(1000000).default(1).parse(req.query.page);
      const q=z.string().max(100).default('').parse(req.query.q).trim();
      const policy=await readPolicy(pool);
      const where="c.deleted_at IS NULL AND ($1::text='' OR c.full_name ILIKE '%'||$1||'%' OR c.email ILIKE '%'||$1||'%' OR c.phone ILIKE '%'||$1||'%')";
      const activeBalanceExpr = "CASE WHEN l.expires_at IS NOT NULL AND l.expires_at <= now() THEN 0 ELSE COALESCE(l.points_balance,0) END";
      const rows=(await pool.query(`SELECT c.id,c.full_name AS "fullName",c.email,c.phone,c.active,(${activeBalanceExpr})::int AS "pointsBalance",COALESCE(l.lifetime_earned,0)::int AS "lifetimeEarned",COALESCE(l.lifetime_spent,0)::int AS "lifetimeSpent",COALESCE(l.clawback_debt_points,0)::int AS "clawbackDebtPoints" FROM customers c LEFT JOIN customer_loyalty l ON l.customer_id=c.id WHERE ${where} ORDER BY (${activeBalanceExpr}) DESC,c.id LIMIT 25 OFFSET $2`,[q,(page-1)*25])).rows;
      const summary=(await pool.query(`SELECT count(*)::int AS total,COALESCE(sum(${activeBalanceExpr}),0)::text AS balance,COALESCE(sum(l.lifetime_earned),0)::text AS earned,COALESCE(sum(l.lifetime_spent),0)::text AS spent,COALESCE(sum(l.clawback_debt_points),0)::text AS debt FROM customers c LEFT JOIN customer_loyalty l ON l.customer_id=c.id WHERE ${where}`,[q])).rows[0];
      res.json({members:rows.map(row=>({...row,tier:calculateTier(row.lifetimeEarned,policy)})),summary,tierBenefits:tierBenefits(policy),pagination:{page,pageCount:Math.max(1,Math.ceil(summary.total/25)),total:summary.total,pageSize:25}});
    }catch(error){next(error);}
  });

  adminRouter.get('/customers/:id/loyalty',
    requirePermission('customers.read'),
    async (req, res, next) => {
      try {
        const customerId = z.string().uuid().parse(req.params.id);
        const page = z.coerce.number().int().min(1).max(1000000).default(1).parse(req.query.ledgerPage);
        const loyaltyRes = await pool.query(
          `SELECT CASE WHEN expires_at IS NOT NULL AND expires_at <= now() THEN 0 ELSE points_balance END AS "pointsBalance",
                  lifetime_earned AS "lifetimeEarned",
                  lifetime_spent AS "lifetimeSpent", COALESCE(clawback_debt_points, 0)::int AS "clawbackDebtPoints",
                  tier, CASE WHEN expires_at IS NOT NULL AND expires_at <= now() THEN NULL ELSE expires_at END AS "expiresAt", updated_at AS "updatedAt"
           FROM customer_loyalty WHERE customer_id = $1`,
          [customerId]
        );
        const loyalty = loyaltyRes.rows[0] || {
          pointsBalance: 0,
          lifetimeEarned: 0,
          lifetimeSpent: 0,
          clawbackDebtPoints: 0,
          expiresAt: null,
          tier: 'bronze'
        };
        const policy = await readPolicy(pool);
        loyalty.tier = calculateTier(loyalty.lifetimeEarned, policy);

        const ledgerRes = await pool.query(
          `SELECT id, order_id AS "orderId", type, points, balance_after AS "balanceAfter",
                  reason, created_at AS "createdAt"
           FROM customer_loyalty_ledger
           WHERE customer_id = $1
           ORDER BY created_at DESC, id DESC LIMIT 50 OFFSET $2`,
          [customerId, (page - 1) * 50]
        );
        const total = Number((await pool.query('SELECT count(*)::int AS total FROM customer_loyalty_ledger WHERE customer_id=$1', [customerId])).rows[0].total);
        res.json({ loyalty, ledger: ledgerRes.rows, tierBenefits: tierBenefits(policy), policyVersion: policy.version, pagination: { page, pageSize: 50, total, pageCount: Math.max(1, Math.ceil(total / 50)) } });
      } catch (e) {
        next(e);
      }
    }
  );

  adminRouter.post('/customers/:id/loyalty/adjust',
    requirePermission('customers.write'),
    requireCsrf,
    async (req, res, next) => {
      try {
        const customerId = z.string().uuid().parse(req.params.id);
        const { points, reason, requestKey } = z.object({
          points: z.number().int().min(-2000000000).max(2000000000).refine(n => n !== 0, 'Số điểm phải khác 0'),
          reason: z.string().trim().min(3).max(500), requestKey: z.string().uuid().optional()
        }).strict().parse(req.body);

        const result = await adjustPoints(pool, {
          customerId,
          points,
          reason,
          actor: req.admin, requestKey
        });
        res.json(result);
      } catch (e) {
        next(e);
      }
    }
  );

  return { customer: customerRouter, admin: adminRouter, earnPoints, redeemPoints, refundPoints, previewEarnClawback, previewEarnClawbackBatch, adjustPoints };
}

module.exports = {
  createLoyaltyApi,
  getOrCreateLoyalty,
  expireLockedLoyaltyIfDue,
  expireDueLoyaltyPoints,
  settleClawbackDebtInTx,
  earnPoints,
  redeemPoints,
  refundPoints,
  resolveRedemptionExpiry,
  classifyRedemptionRefundExpiry,
  previewEarnClawback,
  previewEarnClawbackBatch,
  getPendingRefundLockedEarnPoints,
  adjustPoints,
  calculateTier, DEFAULT_POLICY, readPolicy, tierBenefits, policySchema
};
