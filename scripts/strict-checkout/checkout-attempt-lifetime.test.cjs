"use strict";

const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");
const express = require("express");
const { Pool } = require("pg");
const puppeteer = require("puppeteer-core");
const { migrateDatabase, MIGRATION_FILES } = require("../../src/migrate");
const { withTransaction } = require("../../src/db");
const { createStoreApi, releaseExpiredCheckoutIntents } = require("../../src/store-api");
const inventory = require("../../src/inventory");
const { closeCheckoutAttempt, readCheckoutAttempt, lockCheckoutAttempt } = require("../../src/checkout-attempts");
const { test, before, beforeEach, after } = require("node:test");

assert.equal(process.env.GAERU_CHECKOUT_NATIVE, "1");
assert.match(process.env.PGHOST || "", /^\/tmp\/gaeru-checkout-lifetime\.[A-Za-z0-9]+\/socket$/);
assert.equal(process.env.PGDATABASE, "gaeru_checkout_test");
const db = new Pool({ max: 12 });
const token = "checkout-fixture-token";
const newKey = () => randomBytes(32).toString("hex");
const guest = (tag = randomUUID()) => ({ session: tag, name: "guest", key: "session:" + tag, owner: "session:" + tag, guest: true });
const settings = {
  methods: ["cod", "momo", "bank_transfer"],
  configs: {
    momo: { enabled: true, environment: "sandbox", requestType: "captureWallet", partnerCode: "GAERU_TEST",
      accessKey: "fixture_access", secretKey: "fixture_secret_for_local_checkout" },
    bank_transfer: { bankName: "Fixture", bankId: "MB", accountNumber: "0800000000",
      accountHolder: "FIXTURE", transferSyntax: "FIXTURE {MA_DON}", qrTemplate: "compact2" }
  }
};
let base, server, browser, product, variant, customerA, customerB;
let checkoutRoutes;
let mockProvider;
const gatewayRequests = [];
const frontend = readFileSync(require.resolve("../../commerce.js"), "utf8")
  .replace(/bindGlobalControls\(\);\s*initializeStore\(\);\s*$/, "");

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
}

async function waitUntil(predicate) {
  for (let index = 0; index < 160; index++) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail("Checkout fixture did not reach its expected state");
}

async function queryOne(sql, values) {
  return (await db.query(sql, values)).rows[0];
}

function draft(overrides = {}) {
  return {
    cartSource: "direct", paymentMethod: "cod", items: [{ variantId: variant, quantity: 1 }],
    customer: { name: "Người Mua Thử", email: "buyer@example.invalid", phone: "0900000000",
      address: "123 Fixture Street", city: "Hà Nội", note: "" }, ...overrides
  };
}

async function api(actor, path, { key, body, method = "GET" } = {}) {
  const response = await fetch(base + "/api/orders" + path, {
    method, headers: { "X-Fixture-Session": actor.session, "X-Fixture-Actor": actor.name, "X-Checkout-Customer": actor.name,
      "X-Idempotency-Key": key, "X-CSRF-Token": token, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { http: response.status, data: await response.json() };
}

async function open(actor, proposal = newKey()) {
  const result = await api(actor, "/checkout-attempt/open", { method: "POST", key: proposal });
  assert.equal(result.http, 200, JSON.stringify(result.data));
  assert.match(result.data.key, /^[a-f0-9]{64}$/);
  return result.data.key;
}

const submit = (actor, key, body = draft()) => api(actor, "", { method: "POST", key, body });
const close = (actor, key) => api(actor, "/checkout-attempt/close", { method: "POST", key });
const state = async (actor, key) => (await api(actor, "/checkout-attempt", { key })).data;
const ledger = (actor, key) => queryOne("SELECT * FROM checkout_attempt_ledger WHERE owner_key=$1 AND attempt_key=$2", [actor.owner, key]);

async function countedEffects() {
  return queryOne(`SELECT (SELECT count(*)::int FROM orders) AS orders,
    (SELECT stock_quantity FROM product_variants WHERE id=$1) AS stock,
    (SELECT quantity FROM warehouse_stock WHERE variant_id=$1) AS warehouse,
    (SELECT count(*)::int FROM inventory_movements WHERE variant_id=$1) AS movements,
    (SELECT COALESCE(sum(points_balance),0)::int FROM customer_loyalty) AS points,
    (SELECT count(*)::int FROM voucher_redemptions) AS redemptions,
    (SELECT count(*)::int FROM checkout_payment_intents) AS intents,
    (SELECT count(*)::int FROM payment_attempts) AS attempts`, [variant]);
}

async function place(actor, body = draft()) {
  const key = await open(actor);
  const result = await submit(actor, key, body);
  assert.equal(result.http, 201, JSON.stringify(result.data));
  return { key, order: result.data.order, body };
}

async function expire(key, clean = true) {
  await db.query("UPDATE order_idempotency_keys SET expires_at=now()-interval '1 minute' WHERE idempotency_key=$1", [key]);
  if (clean) await releaseExpiredCheckoutIntents(db);
}

before(async () => {
  const meta = await queryOne("SELECT current_setting('server_version') AS version, current_setting('listen_addresses') AS tcp");
  assert.match(meta.version, /^19\./);
  assert.equal(meta.tcp, "");
  assert.equal((await migrateDatabase(db)).appliedCount, MIGRATION_FILES.length);
  product = (await queryOne("INSERT INTO products(slug,name,category,active) VALUES('native-checkout-fixture','Fixture Micro','audio',true) RETURNING id")).id;
  variant = (await queryOne("INSERT INTO product_variants(product_id,name,sku,price_vnd,stock_quantity,active) VALUES($1,'USB-C','NATIVE-CHECKOUT',300000,200,true) RETURNING id", [product])).id;
  await db.query("INSERT INTO warehouse_stock(warehouse_id,variant_id,quantity) SELECT id,$1,200 FROM warehouses WHERE code='MAIN'", [variant]);
  await db.query("INSERT INTO store_settings(setting_key,setting_value) VALUES('shipping_rates','{\"Toàn quốc\":0}') ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value");
  const customers = await db.query("INSERT INTO customers(full_name,email,password_hash,active) VALUES('Fixture A','a@example.invalid','fixture',true),('Fixture B','b@example.invalid','fixture',true) RETURNING id");
  [customerA, customerB] = customers.rows.map(({ id }) => ({ session: id, name: id, key: "customer:" + id, owner: "customer:" + id, guest: false }));
  await db.query("INSERT INTO customer_loyalty(customer_id,points_balance) VALUES($1,5000),($2,5000)", [customerA.name, customerB.name]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const actor = req.get("X-Fixture-Actor");
    req.sessionID = req.get("X-Fixture-Session");
    req.session = { csrfToken: token, ...(actor && actor !== "guest" ? { customer: { id: actor } } : {}) };
    req.paymentChannels = settings;
    next();
  });
  app.get("/fixture", (_req, res) => res.send("<main><section id='checkout-content'></section></main>"));
  app.get("/api/csrf", (_req, res) => res.json({ csrfToken: token }));
  app.get("/api/settings/public", (_req, res) => res.json({ ordersEnabled: true, paymentMethods: ["cod"], shippingRates: { "Toàn quốc": 0 } }));
  app.use("/api", (req, res, next) => checkoutRoutes(req, res, next));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message, code: error.code }));
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = "http://127.0.0.1:" + server.address().port;
  browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  console.log(JSON.stringify({ postgres: meta.version, chrome: await browser.version(), migrations: MIGRATION_FILES.length }));
});

beforeEach(() => {
  // Give each independent fixture a fresh limiter, as it would have in its own process.
  checkoutRoutes = createStoreApi(db, {
    ordersEnabled: true, getPaymentChannels: async () => settings, inventory,
    paymentFetcher: async (_url, request) => {
      const body = JSON.parse(request.body);
      gatewayRequests.push(body);
      return mockProvider(body);
    }
  });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  await db.end();
});

async function pageFixture(t, actor, pendingKey) {
  const context = await browser.createBrowserContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setExtraHTTPHeaders({ "X-Fixture-Session": actor.session, "X-Fixture-Actor": actor.name });
  await page.goto(base + "/fixture?variant=" + variant);
  if (pendingKey) {
    await page.evaluate(({ pendingKey, who, variant }) => {
      sessionStorage.setItem("gaeru-pending-checkout:" + who, JSON.stringify({
        key: pendingKey, storageKey: "gaeru-checkout-v1:" + "b".repeat(64), generation: "initial",
        at: Date.now(), direct: true, items: [{ variantId: variant, quantity: 1 }]
      }));
    }, { pendingKey, who: actor.name, variant });
  }
  await page.addScriptTag({ path: require.resolve("../../checkout-flow.js") });
  await page.evaluate(who => {
    window.GAERUCustomerSession = { customer: who === "guest" ? null : { id: who }, refresh: async () => {} };
    Object.assign(window.GAERUCheckout, { hydrateContact() {}, bindRecoveryConsent() {} });
    window.originalFetch = window.fetch.bind(window);
    window.sent = [];
  }, actor.name);
  await page.addScriptTag({ content: frontend });
  await page.evaluate(async ({ product, variant }) => {
    products = [{ id: product, name: "Fixture Micro", active: true,
      variants: [{ id: variant, name: "USB-C", active: true, stockQuantity: 200, priceVnd: 300000 }] }];
    await renderCheckout();
  }, { product, variant });
  return page;
}

async function fillAndSubmit(page) {
  await page.evaluate(customer => {
    const form = document.querySelector("#checkout-form");
    for (const [name, value] of Object.entries(customer)) if (form.elements[name]) form.elements[name].value = value;
    form.elements.paymentMethod.value = "cod";
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }, draft().customer);
}

async function holdBrowserSubmit(page) {
  await page.evaluate(() => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    window.releaseOrder = release;
    window.received = 0;
    window.fetch = async (url, options) => {
      if (url === "/api/orders" && options?.method === "POST") {
        sent.push(new Headers(options.headers).get("X-Idempotency-Key"));
        await gate;
        const response = await originalFetch(url, options);
        received++;
        return response;
      }
      return originalFetch(url, options);
    };
  });
  await fillAndSubmit(page);
  await page.waitForFunction(() => sent.length === 1);
  return page.evaluate(() => sent[0]);
}

test("T01 closed issued attempt cannot create an order or reserve resources", async () => {
  const actor = guest(), key = await open(actor), initial = await countedEffects();
  assert.equal((await close(actor, key)).data.status, "abandoned");
  const result = await submit(actor, key);
  assert.equal(result.http, 409);
  assert.equal(result.data.code, "ORDER_ATTEMPT_ABANDONED");
  assert.equal(result.data.orderNotCreated, true);
  assert.deepEqual(await countedEffects(), initial);
});

test("T02 close observes claim with an independent PostgreSQL connection", async () => {
  const actor = guest(), key = await open(actor);
  const locker = await db.connect();
  let order;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM product_variants WHERE id=$1 FOR UPDATE", [variant]);
    order = submit(actor, key);
    await waitUntil(async () => (await ledger(actor, key))?.state === "claimed");
    assert.equal((await close(actor, key)).data.status, "in_progress");
  } finally { await locker.query("ROLLBACK"); locker.release(); }
  assert.equal((await order).http, 201);
});

test("T03 recovered receipt is the original committed order within cache lifetime", async () => {
  const actor = guest(), before = await countedEffects();
  const original = await place(actor);
  assert.equal((await state(actor, original.key)).orderNumber, original.order.orderNumber);
  assert.equal((await submit(actor, original.key)).data.order.orderNumber, original.order.orderNumber);
  const after = await countedEffects();
  assert.equal(after.orders, before.orders + 1);
  assert.equal(after.stock, before.stock - 1);
  assert.equal(after.movements, before.movements + 1);
});

test("T04 expiry before sweep preserves identical status and receipt", async () => {
  const actor = guest(), original = await place(actor);
  await expire(original.key, false);
  assert.ok(await queryOne("SELECT 1 FROM order_idempotency_keys WHERE idempotency_key=$1", [original.key]));
  const receipt = await state(actor, original.key);
  assert.deepEqual((await close(actor, original.key)).data, receipt);
  assert.equal(receipt.orderNumber, original.order.orderNumber);
  assert.equal((await submit(actor, original.key)).http, 200);
});

test("T05 sweep deletes cache while retaining a PII-free completed receipt", async () => {
  const actor = guest(), original = await place(actor);
  await expire(original.key);
  assert.equal(await queryOne("SELECT 1 FROM order_idempotency_keys WHERE idempotency_key=$1", [original.key]), undefined);
  const receipt = (await close(actor, original.key)).data;
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.receiptOnly, true);
  assert.equal(receipt.orderNumber, original.order.orderNumber);
  assert.equal(receipt.trackingToken, undefined);
  assert.equal(receipt.order.email, undefined);
});

test("T06 replay after sweep leaves inventory and payment counters unchanged", async () => {
  const actor = guest(), original = await place(actor, draft({ paymentMethod: "bank_transfer" }));
  await expire(original.key);
  const before = await countedEffects();
  const response = await submit(actor, original.key, original.body);
  assert.equal(response.http, 200);
  assert.equal(response.data.orderNumber, original.order.orderNumber);
  assert.equal(response.data.bankTransfer, undefined);
  assert.deepEqual(await countedEffects(), before);
  assert.equal(gatewayRequests.length, 0);
});

test("T07 browser close recovers a swept receipt", async t => {
  const actor = guest(), key = await open(actor);
  const page = await pageFixture(t, actor, key);
  const original = await submit(actor, key);
  assert.equal(original.http, 201);
  await expire(key);
  await page.click("[data-pending-start-new]");
  await page.waitForFunction(number => document.querySelector(".order-success")?.textContent.includes(number), {}, original.data.order.orderNumber);
  assert.equal((await state(actor, key)).status, "completed");
});

test("T08 closing an issued attempt allows independent issuance on explicit action", async () => {
  const actor = guest(), proposal = newKey(), key = await open(actor, proposal);
  assert.equal(await open(actor, proposal), key);
  assert.equal((await close(actor, key)).data.status, "abandoned");
  const next = await open(actor);
  assert.notEqual(next, key);
  assert.equal((await submit(actor, next)).http, 201);
});

test("T09 unknown legacy evidence requires reconciliation without closing or claiming", async t => {
  const actor = guest(), key = newKey(), initial = await countedEffects();
  assert.equal((await close(actor, key)).data.status, "needs_review");
  assert.equal((await submit(actor, key)).data.code, "ORDER_ATTEMPT_REVIEW");
  assert.equal(await ledger(actor, key), undefined);
  assert.deepEqual(await countedEffects(), initial);
  const page = await pageFixture(t, actor, key);
  assert.match(await page.$eval("main", element => element.textContent), /Cần đối chiếu/);
  assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem("gaeru-pending-checkout:guest")).key), key);
});

test("T10 cleanup overlapping completion keeps the authoritative order", async () => {
  const actor = guest(), key = await open(actor), locker = await db.connect();
  let order;
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT id FROM product_variants WHERE id=$1 FOR UPDATE", [variant]);
    order = submit(actor, key);
    await waitUntil(async () => (await ledger(actor, key))?.state === "claimed");
    await expire(key);
    assert.equal((await state(actor, key)).status, "needs_review");
    assert.ok(await queryOne("SELECT 1 FROM order_idempotency_keys WHERE idempotency_key=$1", [key]));
  } finally { await locker.query("ROLLBACK"); locker.release(); }
  const result = await order;
  assert.equal(result.http, 201, JSON.stringify(result.data));
  await releaseExpiredCheckoutIntents(db);
  assert.equal((await state(actor, key)).orderNumber, result.data.order.orderNumber);
});

test("T11 a failure at commit rolls back order, stock, vouchers and Xu with the terminal marker", async () => {
  const key = await open(customerA), initial = await countedEffects();
  const voucher = await queryOne(`INSERT INTO marketing_vouchers(code,title,kind,amount,starts_at,ends_at,total_limit,active)
    VALUES('FIXTUREATOMIC','Fixture voucher','fixed',10000,now()-interval '1 day',now()+interval '1 day',2,true) RETURNING id`);
  await db.query("INSERT INTO customer_vouchers(customer_id,voucher_id,source) VALUES($1,$2,'granted')", [customerA.name, voucher.id]);
  await db.query(`
    CREATE FUNCTION fixture_checkout_reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.note='fixture rollback' THEN RAISE EXCEPTION 'fixture checkout commit rejected'; END IF; RETURN NEW; END $$;
    CREATE CONSTRAINT TRIGGER fixture_checkout_reject_commit AFTER INSERT ON orders
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_checkout_reject_commit();
  `);
  try {
    const body = draft({ loyaltyPointsToRedeem: 1000, voucherCode: "FIXTUREATOMIC" });
    body.customer.note = "fixture rollback";
    const result = await submit(customerA, key, body);
    assert.equal(result.http, 500, JSON.stringify(result));
    assert.match(result.data.error, /fixture checkout commit rejected/);
    assert.equal((await ledger(customerA, key)).order_id, null);
    assert.equal((await state(customerA, key)).status, "needs_review");
    assert.deepEqual(await countedEffects(), initial);
  } finally { await db.query("DROP TRIGGER fixture_checkout_reject_commit ON orders; DROP FUNCTION fixture_checkout_reject_commit()"); }
});

test("T12 losing the browser response after commit still returns the initial order", async t => {
  const actor = guest(), page = await pageFixture(t, actor), initial = await countedEffects();
  await page.evaluate(() => {
    window.fetch = async (url, options) => {
      const reply = await originalFetch(url, options);
      if (url === "/api/orders" && options?.method === "POST" && !sent.length) {
        sent.push(new Headers(options.headers).get("X-Idempotency-Key"));
        await reply.text();
        throw Error("Synthetic response drop");
      }
      return reply;
    };
  });
  await fillAndSubmit(page);
  await page.waitForFunction(() => document.querySelector("[data-pending-recheck]"));
  const key = await page.evaluate(() => sent[0]);
  assert.equal((await state(actor, key)).status, "completed");
  await page.click("[data-pending-recheck]");
  await page.waitForFunction(() => document.querySelector(".order-success h2")?.textContent.includes("Mã đơn"));
  assert.equal((await countedEffects()).orders, initial.orders + 1);
});

test("T13 abandoned POST advances browser generation and never automatically resubmits", async t => {
  const actor = guest(), page = await pageFixture(t, actor), before = await countedEffects();
  const key = await holdBrowserSubmit(page);
  const otherTab = await pageFixture(t, actor, key);
  await otherTab.evaluate(() => {
    window.fetch = async (url, options) => {
      const response = await originalFetch(url, options);
      if (url === "/api/orders/checkout-attempt/close") {
        window.closedOnServer = (await response.json()).status === "abandoned";
        throw Error("Synthetic close response drop");
      }
      return response;
    };
  });
  await otherTab.click("[data-pending-start-new]");
  await otherTab.waitForFunction(() => window.closedOnServer);
  await page.evaluate(() => releaseOrder());
  await page.waitForFunction(() => document.querySelector("#checkout-feedback").textContent.includes("Lượt trước đã đóng"));
  assert.equal(await page.evaluate(() => sent.length), 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("gaeru-pending-checkout:guest")), null);
  assert.deepEqual(await countedEffects(), before);
});

test("T14 explicit second click after abandonment uses a new key and creates one order", async t => {
  const actor = guest(), page = await pageFixture(t, actor), before = await countedEffects();
  const previous = await holdBrowserSubmit(page);
  await close(actor, previous);
  await page.evaluate(() => releaseOrder());
  await page.waitForFunction(() => document.querySelector("#checkout-feedback").textContent.includes("Lượt trước đã đóng"));
  await fillAndSubmit(page);
  await page.waitForFunction(() => document.querySelector(".order-success h2")?.textContent.includes("Mã đơn"));
  const keys = await page.evaluate(() => sent);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.equal((await countedEffects()).orders, before.orders + 1);
});

test("T15 late abandonment preserves a newer generation and pending record", async t => {
  const actor = guest(), page = await pageFixture(t, actor), old = await holdBrowserSubmit(page);
  await close(actor, old);
  const next = await open(actor);
  await page.evaluate(key => {
    const pending = JSON.parse(sessionStorage.getItem("gaeru-pending-checkout:guest"));
    localStorage.setItem(pending.storageKey, "newer-generation");
    sessionStorage.setItem("gaeru-pending-checkout:guest", JSON.stringify({ ...pending, key, generation: "newer-generation" }));
  }, next);
  await page.evaluate(() => releaseOrder());
  await page.waitForFunction(() => !document.querySelector("button[type=submit]").disabled);
  const saved = await page.evaluate(() => {
    const record = JSON.parse(sessionStorage.getItem("gaeru-pending-checkout:guest"));
    return [record.key, localStorage.getItem(record.storageKey)];
  });
  assert.deepEqual(saved, [next, "newer-generation"]);
});

test("T16 storage quota failure preserves pending and blocks retry until the generation can advance", async t => {
  const actor = guest(), page = await pageFixture(t, actor), key = await holdBrowserSubmit(page);
  await close(actor, key);
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage && name.startsWith("gaeru-checkout-v1:")) throw new DOMException("Fixture quota", "QuotaExceededError");
      return set.call(this, name, value);
    };
    releaseOrder();
  });
  await page.waitForFunction(() => document.querySelector("#checkout-feedback").textContent.includes("chưa lưu"));
  await fillAndSubmit(page);
  await page.waitForFunction(() => !document.querySelector("button[type=submit]").disabled);
  const saved = await page.evaluate(() => [sent.length, JSON.parse(sessionStorage.getItem("gaeru-pending-checkout:guest")).key]);
  assert.deepEqual(saved, [1, key]);
});

test("T17 late abandoned response is ignored across both login and logout", async t => {
  for (const [actor, next] of [[guest(), customerA], [customerA, guest()]]) {
    const page = await pageFixture(t, actor), key = await holdBrowserSubmit(page);
    await close(actor, key);
    await page.evaluate(who => {
      window.GAERUCustomerSession.customer = who === "guest" ? null : { id: who };
      sessionStorage.setItem("gaeru-pending-checkout:" + who, "new-owner-record");
      releaseOrder();
    }, next.name);
    await page.waitForFunction(() => received === 1);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const records = await page.evaluate(({ old, current }) => [sessionStorage.getItem("gaeru-pending-checkout:" + current),
      JSON.parse(sessionStorage.getItem("gaeru-pending-checkout:" + old)).key], { old: actor.name, current: next.name });
    assert.deepEqual(records, ["new-owner-record", key]);
  }
});

test("T18 two customers cannot read or close each other's checkout receipts", async () => {
  const proposal = newKey();
  const first = await open(customerA, proposal), second = await open(customerB, proposal);
  assert.notEqual(first, second);
  assert.equal((await submit(customerA, first)).http, 201);
  assert.deepEqual(await state(customerB, first), { status: "needs_review" });
  assert.deepEqual((await close(customerB, first)).data, { status: "needs_review" });
  assert.equal((await state(customerB, second)).status, "unknown");
});

test("T19 canonical session owner protects closed and completed attempts from stale writers", async () => {
  const actor = guest(), original = await place(actor), closed = await open(actor);
  await close(actor, closed);
  await expire(original.key);
  const initial = await countedEffects();
  const candidate = draft({ customer: { ...draft().customer, email: "other@example.invalid" } });
  assert.equal((await submit(actor, original.key, candidate)).http, 409);
  assert.equal((await submit(actor, closed, candidate)).data.code, "ORDER_ATTEMPT_ABANDONED");
  const scope = actor.owner + ":other@example.invalid";
  for (const key of [original.key, closed]) {
    await assert.rejects(db.query("INSERT INTO order_idempotency_keys(scope_key,idempotency_key,request_hash) VALUES($1,$2,'fixture') ON CONFLICT DO NOTHING", [scope, key]), { code: "23514" });
  }
  assert.deepEqual(await countedEffects(), initial);
});

test("T20 timeout and late provider evidence never dispatch a second payment or order", { timeout: 20000 }, async () => {
  const actor = guest(), key = await open(actor), before = await countedEffects();
  const started = deferred(), finish = deferred();
  mockProvider = async request => {
    started.resolve(request);
    await finish.promise;
    throw new DOMException("Synthetic gateway timeout", "AbortError");
  };
  const body = draft({ paymentMethod: "momo" });
  const first = submit(actor, key, body);
  const request = await Promise.race([started.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
  assert.equal((await close(actor, key)).data.status, "in_progress");
  finish.resolve();
  assert.equal((await first).data.code, "ORDER_ATTEMPT_REVIEW");
  const linked = await queryOne(`SELECT i.status, i.provider_request_id
    FROM checkout_attempt_ledger l JOIN checkout_payment_intents i ON i.id=l.payment_intent_id
    WHERE l.owner_key=$1 AND l.attempt_key=$2`, [actor.owner, key]);
  assert.equal(linked.provider_request_id, request.requestId);
  assert.equal(linked.status, "ambiguous");
  mockProvider = async () => Response.json({ resultCode: 0, requestId: request.requestId });
  assert.equal((await submit(actor, key, body)).data.code, "ORDER_ATTEMPT_REVIEW");
  assert.equal(gatewayRequests.length, 1);
  const final = await countedEffects();
  assert.equal(final.orders, before.orders);
  assert.equal(final.attempts, before.attempts);
  assert.equal(final.stock, before.stock);
  assert.equal(final.warehouse, before.warehouse);
  assert.equal(final.intents, before.intents + 1);

  const lateActor = guest(), lateKey = await open(lateActor);
  const lateStarted = deferred(), lateFinish = deferred();
  mockProvider = async request => {
    lateStarted.resolve();
    await lateFinish.promise;
    return Response.json({ resultCode: 0, partnerCode: request.partnerCode, orderId: request.orderId,
      requestId: request.requestId, amount: request.amount, payUrl: "https://test-payment.momo.vn/fixture" });
  };
  const lateOrder = submit(lateActor, lateKey, body);
  await Promise.race([lateStarted.promise, lateOrder.then(result => assert.fail(JSON.stringify(result)))]);
  assert.equal((await close(lateActor, lateKey)).data.status, "in_progress");
  const lateReplay = submit(lateActor, lateKey, body);
  lateFinish.resolve();
  const [saved, replay] = await Promise.all([lateOrder, lateReplay]);
  assert.equal(saved.http, 201, JSON.stringify(saved.data));
  assert.equal(replay.data.order.orderNumber, saved.data.order.orderNumber);
  assert.equal(gatewayRequests.length, 2);
  assert.equal((await countedEffects()).orders, before.orders + 1);

  const declinedActor = guest(), declinedKey = await open(declinedActor);
  mockProvider = async () => Response.json({ resultCode: 1006 });
  const declined = await submit(declinedActor, declinedKey, body);
  assert.equal(declined.data.code, "PAYMENT_PROVIDER_REJECTED");
  assert.equal(declined.data.orderNotCreated, true);
  assert.equal((await state(declinedActor, declinedKey)).status, "unknown");
});

test("T21 clean migration and upgrade backfill preserve existing receipts and old writer guard", async () => {
  const dbName = "gaeru_checkout_upgrade";
  await db.query("CREATE DATABASE " + dbName);
  const old = new Pool({ database: dbName });
  try {
    const prior = MIGRATION_FILES.filter(item => item !== "checkout-attempt-lifetime.sql");
    assert.equal((await migrateDatabase(old, { migrationFiles: prior })).appliedCount, prior.length);
    const actor = guest(), completed = newKey(), abandoned = newKey();
    const { rows: [order] } = await old.query(`INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,subtotal_vnd,total_vnd)
      VALUES('FIXTURE-LEGACY','Legacy fixture','legacy@example.invalid','0900000000','Fixture St','Hà Nội','cod',300000,300000) RETURNING id`);
    await old.query(`INSERT INTO order_idempotency_keys(scope_key,idempotency_key,request_hash,status,order_id)
      VALUES($1,$2,'legacy-hash','completed',$3)`, [actor.owner + ":legacy@example.invalid", completed, order.id]);
    await old.query("INSERT INTO checkout_abandoned_attempts(owner_key,attempt_key) VALUES($1,$2)", [actor.owner, abandoned]);
    assert.equal((await migrateDatabase(old)).appliedCount, 1);
    assert.equal((await migrateDatabase(old)).appliedCount, 0);
    assert.equal((await readCheckoutAttempt(old, actor, completed)).orderNumber, "FIXTURE-LEGACY");
    assert.equal((await readCheckoutAttempt(old, actor, abandoned)).state, "abandoned");
    await old.query("DELETE FROM order_idempotency_keys WHERE idempotency_key=$1", [completed]);
    assert.equal((await readCheckoutAttempt(old, actor, completed)).state, "completed");
    await assert.rejects(old.query("INSERT INTO checkout_abandoned_attempts(owner_key,attempt_key) VALUES($1,$2)", [actor.owner, completed]), { code: "23514" });
    const nextKey = newKey();
    await old.query("INSERT INTO checkout_attempt_ledger(owner_key,attempt_key,state) VALUES($1,$2,'issued')", [actor.owner, nextKey]);
    await old.query("INSERT INTO order_idempotency_keys(scope_key,idempotency_key,request_hash) VALUES($1,$2,'prior-worker')",
      [actor.owner + ":legacy@example.invalid", nextKey]);
    await old.query("UPDATE order_idempotency_keys SET status='completed',order_id=$2 WHERE idempotency_key=$1", [nextKey, order.id]);
    assert.equal((await readCheckoutAttempt(old, actor, nextKey)).state, "completed");
  } finally {
    await old.end();
    await db.query("DROP DATABASE " + dbName);
  }
});

test("T22 100 concurrent reads, closure checks and cleanup keep one durable order on a larger fixture", async () => {
  const actor = guest(), original = await place(actor), initial = await countedEffects();
  await db.query(`INSERT INTO checkout_attempt_ledger(owner_key,attempt_key,state)
    SELECT 'fixture-benchmark-owner',md5(n::text)||md5(n::text),'abandoned' FROM generate_series(1,10000) n`);
  await db.query("ANALYZE checkout_attempt_ledger");
  const probe = index => withTransaction(db, async client => {
    await lockCheckoutAttempt(client, actor, original.key);
    const result = index % 2 === 0
      ? await readCheckoutAttempt(client, actor, original.key)
      : await closeCheckoutAttempt(client, actor, original.key);
    assert.equal(result.orderNumber, original.order.orderNumber);
  });
  const baselineStart = performance.now();
  for (let index = 0; index < 100; index++) await probe(index);
  const baselineMs = performance.now() - baselineStart;
  await expire(original.key, false);
  const startedAt = performance.now();
  const concurrent = [];
  const replay = Array.from({ length: 4 }, async () => {
    assert.equal((await submit(actor, original.key)).data.orderNumber, original.order.orderNumber);
  });
  await Promise.all([releaseExpiredCheckoutIntents(db), ...replay, ...Array.from({ length: 100 }, async (_, index) => {
    const start = performance.now();
    await probe(index);
    concurrent.push(performance.now() - start);
  })]);
  const concurrentMs = performance.now() - startedAt;
  const plan = await queryOne("EXPLAIN (FORMAT JSON) SELECT state FROM checkout_attempt_ledger WHERE owner_key=$1 AND attempt_key=$2", [actor.owner, original.key]);
  assert.match(JSON.stringify(plan), /Index/);
  assert.deepEqual(await countedEffects(), initial);
  console.log(JSON.stringify({ dataset: 10000, sequentialOperations: 100, concurrentOperations: 100,
    baselineMs, concurrentMs, p95Ms: concurrent.sort((a,b) => a-b)[94], indexed: true }));
});
