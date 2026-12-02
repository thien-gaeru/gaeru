"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPglitePool } = require("./helpers/pglite-pool");
const { migrateDatabase } = require("../src/migrate");
const { cancelWaybill, syncShipmentTracking } = require("../src/shipping-management");

const migration = "retire-jt-vnpay-zalopay-20261202.sql";

test("retirement disables old provider connections without discarding existing transactions", async t => {
  const pool = await createPglitePool({ t });
  const order = (await pool.query(`INSERT INTO orders
    (order_number,customer_name,email,phone,address,city,payment_method,subtotal_vnd,total_vnd)
    VALUES ('GR-LEGACY','Fixture','fixture@example.invalid','0900000000','Fixture','Hà Nội','vnpay',100000,100000)
    RETURNING id`)).rows[0];
  await pool.query("INSERT INTO carrier_shipments(order_id,carrier_id,tracking_number) VALUES ($1,'jt','LEGACY-123')", [order.id]);
  await pool.query("INSERT INTO payment_attempts(order_id,provider,transaction_ref,amount_vnd,expires_at) VALUES ($1,'vnpay','GR-LEGACY',100000,now()+interval '15 minutes')", [order.id]);
  await pool.query("INSERT INTO shipping_carrier_connections(carrier_id,config_version,verified_at,enabled) VALUES ('jt',1,now(),true)");
  await pool.query("INSERT INTO payment_channel_connections(channel_id,config_version,enabled) VALUES ('vnpay',1,true),('zalopay',1,true),('momo',1,true)");
  await pool.query("DELETE FROM schema_migrations WHERE name = $1", [migration]);
  await migrateDatabase(pool);
  await migrateDatabase(pool);
  assert.deepEqual((await pool.query("SELECT enabled,verified_at FROM shipping_carrier_connections WHERE carrier_id='jt'")).rows, [{ enabled: false, verified_at: null }]);
  assert.deepEqual((await pool.query("SELECT channel_id,enabled FROM payment_channel_connections ORDER BY channel_id")).rows, [
    { channel_id: "momo", enabled: true }, { channel_id: "vnpay", enabled: false }, { channel_id: "zalopay", enabled: false }
  ]);
  const noNetwork = { orderId: order.id, fetcher: async () => assert.fail("must not call retired carrier") };
  await assert.rejects(cancelWaybill(pool, {}, noNetwork), { status: 400 });
  await assert.rejects(syncShipmentTracking(pool, {}, noNetwork), { status: 400 });
  assert.deepEqual((await pool.query("SELECT tracking_number,status FROM carrier_shipments WHERE order_id=$1", [order.id])).rows, [{ tracking_number:"LEGACY-123", status:"created" }]);
  assert.equal((await pool.query("SELECT provider FROM payment_attempts WHERE order_id=$1", [order.id])).rows[0].provider, "vnpay");
});
