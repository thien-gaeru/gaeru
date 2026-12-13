const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

test('The homepage policy link reaches all thirteen disclosures without client JavaScript', () => {
  const { parseHTML } = require('linkedom');
  const { paths } = require('../clean-urls');
  const { enrich } = require('../src/clean-routes');
  const origin = 'https://gaeru.com';
  function render(file) {
    const html = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    return parseHTML(enrich(html, paths[file], origin)).document;
  }
  const home = render('index.html');
  const link = home.querySelector('.footer-legal > span + nav a[href="/phap-ly"]');
  assert.ok(link, 'Policy hub belongs with the links after the copyright line');
  assert.equal(home.querySelectorAll('footer a[href="/phap-ly"]').length, 1);
  assert.match(link.textContent, /Quy chế và các chính sách/);
  const hub = render('legal.html');
  const entries = Array.from(hub.querySelectorAll('main nav ol a'));
  assert.equal(entries.length, 13);
  const destinations = entries.map(entry => new URL(entry.getAttribute('href'), origin + '/phap-ly'));
  assert.equal(new Set(destinations.map(url => url.href)).size, 13);
  for (const url of destinations) {
    assert.equal(url.origin, origin);
    const file = Object.keys(paths).find(key => paths[key] === url.pathname);
    assert.ok(file, url.pathname);
    const page = render(file);
    if (url.hash) assert.ok(page.getElementById(url.hash.slice(1)), url.href);
    else assert.ok(page.querySelector('main h1'), url.href);
  }
});

test('Legal hub links current policies and identifies the household seller', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'legal.html'), 'utf8');
  assert.ok(html.includes('GAERU'), 'Must disclose registered business name in Vietnamese');
  assert.ok(html.includes('036095002305'), 'Must disclose business registration and tax code');
  assert.ok(html.includes('Thôn 2, Xã Rạng Đông'), 'Must disclose registered address');
  assert.ok(html.includes('082 919 1080'), 'Must disclose official contact hotline');
  assert.ok(html.includes('business@gaeru.com'), 'Must disclose official support email');
  assert.ok(html.includes('Nghị định 248/2026/NĐ-CP'));
  assert.ok(html.includes('id="chu-quan"'));
  assert.ok(html.includes('online.gov.vn'), 'Must cite Ministry of Industry and Trade portal');
  assert.ok(!html.includes('chưa hoàn tất thủ tục pháp lý áp dụng đối với việc vận hành website bán hàng trực tuyến'), 'Outdated temporary legal disclaimers must be removed');
});

test('Terms of service enforce clear electronic contract formation process for online goods orders', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'terms.html'), 'utf8');
  assert.ok(html.includes('Quy trình giao kết hợp đồng mua bán điện tử'), 'Must define contract formation process');
  assert.ok(html.includes('Rà soát và xác nhận đơn hàng'), 'Must enforce order review step before placement');
  assert.ok(html.includes('Quyền và nghĩa vụ của bên bán'), 'Must specify seller obligations');
  assert.ok(html.includes('Quyền và nghĩa vụ của bên mua'), 'Must specify buyer rights and obligations');
  assert.ok(html.includes('Chính sách hủy đơn hàng'), 'Must define order cancellation policy');
  assert.ok(html.includes('giải quyết khiếu nại và tranh chấp'), 'Must define dispute resolution under VN law');
  assert.ok(!html.includes('Checkout trực tuyến hiện đang tạm khóa'), 'Must not display checkout lock text');
});

test('Delivery and returns policy covers co-inspection and logistics liability requirements', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'delivery-returns.html'), 'utf8');
  assert.ok(html.includes('đồng kiểm khi nhận hàng') || html.includes('Đồng kiểm khi nhận'), 'Must offer co-inspection upon receipt');
  assert.ok(html.includes('Phân định trách nhiệm của GAERU và đơn vị logistics'), 'Must define logistics responsibility breakdown');
  assert.ok(html.includes('Đổi trả hàng') || html.includes('đổi mới 1:1'), 'Must define exchange conditions');
  assert.ok(html.includes('Chính sách hoàn tiền'), 'Must define refund policy and timeframe');
  assert.ok(html.includes('12 tháng'), 'Must state 12-month warranty');
});

test('Payment policy transparently discloses authorized VN payment methods and security standards', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'payment.html'), 'utf8');
  assert.ok(html.includes('COD'), 'Must support COD');
  assert.match(html, /Khi VietQR xuất hiện ở bước thanh toán/);
  assert.match(html, /qua Ví MoMo khi phương thức này xuất hiện ở bước thanh toán/);
  assert.doesNotMatch(html, /VNPAY|ZaloPay/i);
  assert.ok(html.includes('HTTPS') && html.includes('OTP'));
});

test('Public purchase policies distinguish the request deadline from the refund processing period', () => {
  const { parseHTML } = require('linkedom');
  const doc = file => parseHTML(fs.readFileSync(path.join(ROOT_DIR, file), 'utf8')).document;
  const home = doc('index.html');
  const orderCard = [...home.querySelectorAll('.care-card')].find(card => card.textContent.includes('Đặt hàng trực tiếp'));
  assert.match(orderCard.textContent, /Xem phí giao hàng và phương thức thanh toán khả dụng trước khi đặt hàng/);
  assert.doesNotMatch(orderCard.textContent, /VietQR|MoMo|COD/);

  const terms = doc('terms.html');
  const returns = doc('delivery-returns.html');
  const refundPeriod = /3–5 ngày làm việc kể từ khi xác nhận hủy đơn hợp lệ hoặc khi kho GAERU kiểm tra xong hàng trả đủ điều kiện hoàn tiền/;
  const requestDeadline = /7 ngày kể từ khi ký nhận hàng để gửi yêu cầu/;
  assert.match(terms.querySelector('main').textContent, requestDeadline);
  assert.match(returns.querySelector('#doi-tra + p').textContent, requestDeadline);
  for (const policy of [terms, returns, doc('payment.html')]) {
    assert.match(policy.querySelector('main').textContent, refundPeriod);
  }
});

test('Privacy policy complies with Decree 356/2025/ND-CP Personal Data Protection', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'privacy.html'), 'utf8');
  assert.ok(html.includes('Nghị định số 356/2025/NĐ-CP') || html.includes('Nghị định 356/2025/NĐ-CP'), 'Must cite Decree 356/2025/ND-CP');
  assert.ok(html.includes('Mục đích thu thập'), 'Must specify collection purposes');
  assert.ok(html.includes('Phạm vi dữ liệu'), 'Must specify data scope');
  assert.ok(html.includes('Thời gian lưu trữ dữ liệu'), 'Must specify retention period');
  assert.ok(html.includes('Quyền của chủ thể dữ liệu'), 'Must state data subject rights');
  assert.ok(html.includes('Quyền được biết') && html.includes('Quyền truy cập'), 'Must detail specific rights');
});

test('Complaints policy satisfies Consumer Rights Protection Law standards', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'complaints.html'), 'utf8');
  assert.ok(html.includes('Luật Bảo vệ quyền lợi người tiêu dùng'), 'Must cite Consumer Protection Law');
  assert.ok(html.includes('Các kênh tiếp nhận khiếu nại'), 'Must specify intake channels');
  assert.ok(html.includes('Quy trình') && html.includes('giải quyết khiếu nại'), 'Must outline resolution process');
});

test('Store footer shell contains registered business info and links the public policy hub', () => {
  const js = fs.readFileSync(path.join(ROOT_DIR, 'store-shell.js'), 'utf8');
  const ssrFooter = fs.readFileSync(path.join(ROOT_DIR, 'src', 'site-footer.js'), 'utf8');
  const moitUrl = 'https://online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492';
  assert.ok(js.includes('036095002305'), 'Footer must contain business registration and tax code');
  assert.ok(js.includes('Thôn 2, Xã Rạng Đông'), 'Footer must contain registered address');
  assert.ok(js.includes('Nghị định 248/2026/NĐ-CP'));
  for (const [label, src] of [['store-shell.js', js], ['src/site-footer.js', ssrFooter]]) {
    assert.ok(src.includes(moitUrl), `${label} must link official MOIT verification record`);
    assert.ok(src.includes('rel="noopener noreferrer"'), `${label} external MOIT link must enforce noopener noreferrer`);
    assert.ok(src.includes('/assets/brand/DaThongBao.png'), `${label} must render MOIT confirmation badge`);
  }
  const { parseHTML } = require('linkedom');
  const { enrich } = require('../src/clean-routes');
  const home = parseHTML(enrich(fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8'), '/', 'https://gaeru.com')).document;
  const badgeLink = home.querySelector('footer a.footer-moit-badge');
  assert.ok(badgeLink, 'SSR footer must render clickable MOIT verification badge');
  assert.equal(badgeLink.getAttribute('href'), moitUrl);
  assert.equal(badgeLink.getAttribute('rel'), 'noopener noreferrer');
  const badgeImg = badgeLink.querySelector('img');
  assert.ok(badgeImg && badgeImg.getAttribute('src').includes('/assets/brand/DaThongBao.png'));
});

test('GAERU Xu policy complies with Decree 81/2018/ND-CP, Decree 52/2024/ND-CP & Consumer Protection standards', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'gaeru-xu.html'), 'utf8');
  assert.ok(html.includes('Nghị định số 81/2018/NĐ-CP') || html.includes('Nghị định 81/2018/NĐ-CP'), 'Must cite Trade Promotion Decree 81/2018/ND-CP');
  assert.ok(html.includes('50%'), 'Must enforce maximum 50% discount cap under Article 8 of Decree 81');
  assert.ok(html.includes('Nghị định số 52/2024/NĐ-CP') || html.includes('Nghị định 52/2024/NĐ-CP'), 'Must cite Non-cash Payment Decree 52/2024/ND-CP');
  assert.ok(html.includes('không phải là tiền pháp định') || html.includes('không phải tiền pháp định') || html.includes('không phải là tiền tệ'), 'Must state GAERU Xu is non-currency reward point');
  assert.ok(html.includes('hoàn tiền') || html.includes('hoàn trả') || html.includes('Hủy đơn hàng'), 'Must define refund and reversal policy for customer protection');
  assert.ok(html.includes('Luật Bảo vệ quyền lợi người tiêu dùng'), 'Must cite Consumer Protection Law');
});

test('2026-11-25 Policy & Operational Alignment: HỘ KINH DOANH GAERU, online.gov.vn verified status, no change-mind RMA, accessory warranty exclusion, and 12-month GAERU Xu rolling expiry', async (t) => {
  const legalHtml = fs.readFileSync(path.join(ROOT_DIR, 'legal.html'), 'utf8');
  assert.ok(legalHtml.includes('HỘ KINH DOANH GAERU'), 'Must disclose full registered household business name');
  assert.match(legalHtml, /hoàn tất thủ tục thông báo và được Bộ Công Thương xác nhận/i, 'Must accurately reflect verified MOIT approval');
  assert.match(legalHtml, /https:\/\/online\.gov\.vn\/nen-tang\/17dfccdb-79ea-48cb-8590-4568eb2a4492[\s\S]*online\.gov\.vn/i, 'Must link verified MOIT portal entry');

  const returnsHtml = fs.readFileSync(path.join(ROOT_DIR, 'delivery-returns.html'), 'utf8');
  assert.match(returnsHtml, /không áp dụng đổi\/trả đối với trường hợp khách hàng đổi ý/i, 'Must explicitly exclude change-of-mind returns');
  assert.match(returnsHtml, /Phụ kiện[\s\S]*không áp dụng chế độ bảo hành 12 tháng/i);
  for (const page of ['legal.html', 'delivery-returns.html', 'terms.html', 'complaints.html']) {
    const policy = fs.readFileSync(path.join(ROOT_DIR, page), 'utf8');
    assert.doesNotMatch(policy, /\b(?:K9|M3|G1 ULTRA|P01|P185)\b/i, page);
  }

  const { REASON_CATEGORIES } = require('../src/order-after-sales');
  assert.equal('change_mind' in REASON_CATEGORIES, false, 'RMA reason categories must not allow change_mind');

  const { PGlite } = require('@electric-sql/pglite');
  const { migrateDatabase } = require('../src/migrate');
  const { earnPoints, getOrCreateLoyalty, expireDueLoyaltyPoints } = require('../src/loyalty-api');
  const db = await PGlite.create();
  const pool = {
    async query(sql, values) {
      const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
    },
    async connect() { return { query: pool.query, release() {} }; }
  };
  t.after(() => db.close());
  await migrateDatabase(pool);

  // 1. Accessory items (P185 & Đầu chuyển đổi) do NOT auto-generate 12-month website warranties, while K9 does
  const ord = (await pool.query(
    "INSERT INTO orders(order_number,customer_name,email,phone,address,city,payment_method,subtotal_vnd,total_vnd) VALUES('WAR-ACC-01','Test','t@example.invalid','0912345678','123 Street','Hà Nội','cod',600000,600000) RETURNING id"
  )).rows[0];
  const k9Item = (await pool.query("INSERT INTO order_items(order_id,product_name,variant_name,sku,unit_price_vnd,quantity,line_total_vnd) VALUES($1,'GAERU K9','Type-C','K9-TC',300000,1,300000) RETURNING id", [ord.id])).rows[0];
  const p185Item = (await pool.query("INSERT INTO order_items(order_id,product_name,variant_name,sku,unit_price_vnd,quantity,line_total_vnd) VALUES($1,'GAERU P185','Tiêu chuẩn','P185',250000,1,250000) RETURNING id", [ord.id])).rows[0];
  const adapterItem = (await pool.query("INSERT INTO order_items(order_id,product_name,variant_name,sku,unit_price_vnd,quantity,line_total_vnd) VALUES($1,'Đầu chuyển đổi','Lightning','ADP-LT',50000,1,50000) RETURNING id", [ord.id])).rows[0];

  assert.equal((await pool.query('SELECT count(*)::int AS c FROM warranty_activations WHERE order_item_id=$1', [k9Item.id])).rows[0].c, 1);
  assert.equal((await pool.query('SELECT count(*)::int AS c FROM warranty_activations WHERE order_item_id=$1', [p185Item.id])).rows[0].c, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS c FROM warranty_activations WHERE order_item_id=$1', [adapterItem.id])).rows[0].c, 0);

  await t.test('new models show the purchase terms and keep them through payment after recategorization', async () => {
    const { loadProducts } = require('../src/store-api');
    const { warrantyNotice } = require('../product-description');
    const { isMarketplaceAccessory } = require('../src/warranty-eligibility');
    for (const [group, name, months] of [
      ['audio', 'Micro kèm đầu chuyển đổi', 12],
      ['video', 'Máy quay tương thích chân P185', 12],
      ['accessory', 'Chân bàn thế hệ mới', 0]
    ]) {
      const slug = 'policy-fixture-' + group, sku = 'POLICY-' + group;
      const { rows: [product] } = await pool.query(
        'INSERT INTO products(slug,name,category,active) VALUES($1,$2,$3,true) RETURNING id', [slug,name,group]);
      const { rows: [variant] } = await pool.query(
        "INSERT INTO product_variants(product_id,sku,name,price_vnd,active) VALUES($1,$2,'Tiêu chuẩn',100,true) RETURNING id", [product.id,sku]);
      const listing = (await loadProducts(pool)).find(p => p.slug === slug);
      assert.equal(listing.warrantyMonths, months);
      assert.match(warrantyNotice(listing), months ? /được bảo hành 12 tháng/ : /nằm ngoài chương trình bảo hành 12 tháng/);
      assert.match(warrantyNotice(listing), /7 ngày kể từ khi ký nhận/);
      for (const label of [name, name + ' · Tiêu chuẩn', sku]) {
        assert.equal(await isMarketplaceAccessory(pool, label), months === 0, label);
      }
      const { rows: [item] } = await pool.query(
        "INSERT INTO order_items(order_id,variant_id,product_name,variant_name,sku,unit_price_vnd,quantity,line_total_vnd) VALUES($1,$2,$3,'Tiêu chuẩn',$4,100,1,100) RETURNING id,warranty_months",
        [ord.id,variant.id,name,sku]);
      assert.equal(item.warranty_months, months);
      await pool.query('UPDATE products SET category=$1 WHERE id=$2', [months ? 'accessory' : 'video',product.id]);
    }
    await pool.query("UPDATE orders SET status='completed',payment_status='paid' WHERE id=$1", [ord.id]);
    const { rows } = await pool.query(
      `SELECT i.sku,w.status,w.expires_on = (w.purchase_date + interval '1 year')::date AS annual
         FROM order_items i LEFT JOIN warranty_activations w ON w.order_item_id=i.id
        WHERE i.order_id=$1 AND i.sku LIKE 'POLICY-%' ORDER BY i.sku`, [ord.id]);
    assert.deepEqual(rows.map(r => [r.sku,r.status,r.annual]), [
      ['POLICY-accessory',null,null], ['POLICY-audio','active',true], ['POLICY-video','active',true]
    ]);
  });

  // 2. GAERU Xu sets 12-month rolling expiry, extends on new earn, and expires overdue balance while preserving tier
  const cust = (await pool.query("INSERT INTO customers(full_name,email,phone,password_hash) VALUES('Xu Tester','xu@example.invalid','0988777666','hash') RETURNING id")).rows[0];
  await earnPoints(pool, { customerId: cust.id, orderId: ord.id, orderTotalVnd: 12000000 }); // 120,000 Xu -> Silver tier
  let loyalty = (await pool.query('SELECT points_balance, lifetime_earned, tier, expires_at FROM customer_loyalty WHERE customer_id=$1', [cust.id])).rows[0];
  assert.equal(loyalty.points_balance, 120000);
  assert.equal(loyalty.tier, 'silver');
  assert.ok(loyalty.expires_at && new Date(loyalty.expires_at).getTime() > Date.now() + 330 * 86400000, 'Sets ~12 month expiry');

  // Simulate expiry timestamp passing (>12 months)
  await pool.query("UPDATE customer_loyalty SET expires_at = now() - interval '2 days' WHERE customer_id=$1", [cust.id]);
  const expiredCount = await expireDueLoyaltyPoints(pool);
  assert.equal(expiredCount, 1);

  const afterExpire = await getOrCreateLoyalty(pool, cust.id);
  assert.equal(afterExpire.pointsBalance, 0, 'Expired points are zeroed');
  assert.equal(afterExpire.lifetimeEarned, 120000, 'Lifetime earned is preserved');
  assert.equal(afterExpire.tier, 'silver', 'Member tier is never downgraded on expiry');
  assert.equal(afterExpire.expiresAt, null);

  const ledgerExp = (await pool.query("SELECT type, points, balance_after FROM customer_loyalty_ledger WHERE customer_id=$1 AND type='expire'", [cust.id])).rows[0];
  assert.ok(ledgerExp);
  assert.equal(ledgerExp.points, -120000);
  assert.equal(ledgerExp.balance_after, 0);
});

test('2026-12-10 Official Launch Readiness: MOIT metadata, JSON-LD Organization, email legal link, AI FAQ & DB policy migration', async (t) => {
  const moitUrl = 'https://online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492';

  const legalHtml = fs.readFileSync(path.join(ROOT_DIR, 'legal.html'), 'utf8');
  assert.ok(legalHtml.includes('Cập nhật gần nhất: 10/12/2026'), 'legal.html must reflect MOIT update date');

  const seoDates = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'seo-page-dates.json'), 'utf8'));
  assert.ok(String(seoDates['legal.html'] || '').startsWith('2026-12-10'), 'seo-page-dates.json must update legal.html lastmod');

  const { enrich } = require('../src/clean-routes');
  const homeHtml = enrich(fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8'), '/', 'https://gaeru.com');
  const ldBlocks = [...homeHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  const orgLd = ldBlocks.find((b) => b && b['@type'] === 'Organization');
  assert.ok(orgLd, 'Homepage must emit Organization JSON-LD');
  assert.equal(orgLd.legalName, 'HỘ KINH DOANH GAERU');
  assert.equal(orgLd.taxID, '036095002305');
  assert.equal(orgLd.email, 'business@gaeru.com');
  assert.ok(Array.isArray(orgLd.sameAs) && orgLd.sameAs.includes(moitUrl), 'Organization JSON-LD must link verified MOIT record in sameAs');

  const { renderGaeruEmailHtml } = require('../src/smtp-delivery');
  const mailHtml = renderGaeruEmailHtml({ heading: 'Xác nhận đơn hàng', bodyText: 'Cảm ơn quý khách.' });
  assert.ok(mailHtml.includes('https://gaeru.com/phap-ly'), 'Transactional email footer must link /phap-ly');

  const faqSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'lib', 'customer-semantic-faq.js'), 'utf8');
  assert.ok(faqSrc.includes(moitUrl) && faqSrc.includes('/cua-hang'), 'Semantic FAQ must cite verified MOIT link and /cua-hang');
  const aiSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'gaeru-ai-customer.js'), 'utf8');
  assert.ok(aiSrc.includes(moitUrl) && aiSrc.includes("'bo cong thuong'"), 'Customer AI must answer MOIT verification questions with official link');

  // End-to-end AI answer -> shopping-chat-client formatMessageBody -> DOM verification
  const vm = require('node:vm');
  const chatSrc = fs.readFileSync(path.join(ROOT_DIR, 'shopping-chat-client.js'), 'utf8');
  const formatBody = vm.runInNewContext(chatSrc.slice(0, chatSrc.indexOf('  const ICONS')) + 'return formatMessageBody;})();');
  const { generateGaeruAiResponse } = require('../src/gaeru-ai-customer');
  const aiReply = await generateGaeruAiResponse({
    pool: { query: async () => ({ rows: [] }) },
    question: 'gaeru đã thông báo bộ công thương chưa?',
    history: [],
    authData: null
  });
  const renderedAiHtml = formatBody(typeof aiReply === 'string' ? aiReply : aiReply.answer, 'ai');
  const { parseHTML } = require('linkedom');
  const { document: aiDoc } = parseHTML(`<div>${renderedAiHtml}</div>`);
  const anchors = [...aiDoc.querySelectorAll('a')];
  const moitAnchor = anchors.find((a) => a.getAttribute('href') === moitUrl);
  const legalAnchor = anchors.find((a) => a.getAttribute('href') === '/phap-ly');
  assert.ok(moitAnchor, 'Rendered AI reply must include clickable MOIT anchor');
  assert.equal(moitAnchor.getAttribute('target'), '_blank');
  assert.equal(moitAnchor.getAttribute('rel'), 'noopener noreferrer');
  assert.ok(legalAnchor, 'Rendered AI reply must include clickable /phap-ly anchor');
  assert.ok(!renderedAiHtml.includes('](/phap-ly)') && !renderedAiHtml.includes('](https://online.gov.vn/'));

  const { PGlite } = require('@electric-sql/pglite');
  const { migrateDatabase } = require('../src/migrate');
  const db = await PGlite.create();
  const pool = {
    async query(sql, values) {
      const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
    },
    async connect() { return { query: pool.query, release() {} }; }
  };
  t.after(() => db.close());
  await migrateDatabase(pool);

  // Seed existing ai_knowledge_policy + junk ai_learned_knowledge row, then re-execute the migration SQL idempotently
  await pool.query(
    "INSERT INTO store_settings(setting_key, setting_value) VALUES('ai_knowledge_policy', $1::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value",
    [JSON.stringify({ version: 4, curatedEnabled: true, webSearchEnabled: false, entries: [{ title: 'Existing', enabled: true, triggers: ['test'], facts: ['Keep me intact'], sourceUrl: 'https://gaeru.com/ho-tro' }] })]
  );
  await pool.query(
    "INSERT INTO ai_learned_knowledge(source_type, topic, triggers, learned_facts, sample_question, sample_answer) VALUES('customer_chat', 'Bad', ARRAY['k9'], 'AI hiện chưa thể trả lời chính xác câu hỏi này.', 'test', 'AI hiện chưa thể trả lời chính xác câu hỏi này.')"
  );
  const migSql = fs.readFileSync(path.join(ROOT_DIR, 'db', 'moit-verified-knowledge-policy-20261210.sql'), 'utf8');
  await pool.query(migSql);
  const firstPolicy = (await pool.query("SELECT setting_value FROM store_settings WHERE setting_key='ai_knowledge_policy'")).rows[0].setting_value;
  assert.equal(firstPolicy.version, 5);
  assert.equal(firstPolicy.entries.length, 2);
  const moitEntry = firstPolicy.entries.find((e) => e.title === 'Xác nhận Bộ Công Thương & Thông tin pháp lý GAERU');
  assert.ok(moitEntry && moitEntry.facts.some((f) => f.includes(moitUrl)));
  const junkLeft = (await pool.query("SELECT count(*)::int AS c FROM ai_learned_knowledge WHERE learned_facts = 'AI hiện chưa thể trả lời chính xác câu hỏi này.'")).rows[0].c;
  assert.equal(junkLeft, 0);

  // Idempotent second run must not duplicate entry or bump version
  await pool.query(migSql);
  const secondPolicy = (await pool.query("SELECT setting_value FROM store_settings WHERE setting_key='ai_knowledge_policy'")).rows[0].setting_value;
  assert.equal(secondPolicy.version, 5);
  assert.equal(secondPolicy.entries.length, 2);
});
