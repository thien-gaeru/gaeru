'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');

test('tracking.js focuses #rma-heading on load and hashchange, and tracking.css styles intro link and help copy', () => {
  const { window: rawWindow, document } = parseHTML(fs.readFileSync(path.join(root, 'tracking.html'), 'utf8'));
  const focused = [];
  const listeners = new Map();
  rawWindow.HTMLElement.prototype.focus = function () { focused.push(this.id || this.tagName); };
  const window = {
    location: { search: '', hash: '' },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    requestAnimationFrame(cb) { cb(); }
  };

  vm.runInNewContext(fs.readFileSync(path.join(root, 'tracking.js'), 'utf8'), {
    window,
    document,
    URLSearchParams,
    fetch: async () => ({ ok: false, json: async () => ({}) }),
    console
  });

  assert.equal(focused.length, 0);
  window.location.hash = '#rma-section';
  for (const fn of listeners.get('hashchange') || []) fn();
  assert.equal(focused.at(-1), 'rma-heading');

  const css = fs.readFileSync(path.join(root, 'tracking.css'), 'utf8');
  assert.match(css, /\.tracking-intro\s+a/);
  assert.match(css, /#order-number-help\s*\{[^}]*font-size:\s*13px/);
  assert.match(css, /\[data-rma-new-request\]\s+p\s*\{[^}]*font-size:\s*14px/);
});

test('static guide HTML files match unified Android USB debugging and USB-audio guidance without deprecated claims', () => {
  for (const file of ['guides.html', 'guide-k9.html', 'guide-m3.html', 'guide-g1-ultra.html', 'discover-k9.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(html, /WutaCam|VutaCam|B612|kích hoạt\s+["“]?Gỡ lỗi USB/i, `${file} still contains stale guide text`);
    assert.doesNotMatch(html, /không\s+(?:cần|yêu\s*cầu|phải)?\s*(?:bật|mở)\s*gỡ\s+lỗi\s+usb/i, `${file} must not dismiss USB debugging`);
    assert.match(html, /Gỡ lỗi USB \(USB Debugging\)/i, `${file} missing unified USB debugging guidance`);
  }
});

test('shop-store.css styles .catalog-availability and enforces 24px minimum width on .store-rail-dot', () => {
  const css = fs.readFileSync(path.join(root, 'shop-store.css'), 'utf8');
  assert.match(css, /\.catalog-availability\s*\{/);
  assert.match(css, /\.store-rail-dot\s*\{[^}]*width:\s*24px/);
});

test('admin workspace UI avoids astral tofu emojis and enforces 24px target size on checkboxes', () => {
  const astralEmojiRe = /[\u{1F300}-\u{1FAFF}]/u;
  for (const rel of [
    'admin/index.html',
    'admin/pwa-install.js',
    'admin/barcode.js',
    'admin/cod-return.js',
    'admin/shopping-chat.js',
    'admin/marketing-home-banner.js',
    'admin/product-editor.html',
    'admin/ai-knowledge.js',
    'admin/product-editor.js'
  ]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.equal(astralEmojiRe.test(content), false, `${rel} still contains astral emoji that renders as tofu on minimal Linux`);
  }
  const adminWorkspaceCss = fs.readFileSync(path.join(root, 'admin/admin-workspace.css'), 'utf8');
  assert.match(adminWorkspaceCss, /input\[type="checkbox"\]:not\(\.operation-switch input\):not\(\.home-banner-toggle-switch input\)\s*\{[^}]*width:\s*24px/);
});

test('android-usb-knowledge-policy migration upgrades legacy Android USB policy rows idempotently and AI prompts forbid dismissing USB debugging', async (t) => {
  const { PGlite } = require('@electric-sql/pglite');
  const { migrateDatabase, MIGRATION_FILES } = require('../src/migrate');
  const { generateGaeruAiResponse } = require('../src/gaeru-ai-customer');
  const { getRelevantWebKnowledge } = require('../src/chat-web-knowledge');
  const file = 'android-usb-knowledge-policy-20261210.sql';
  assert.ok(MIGRATION_FILES.includes(file));

  const chatProviderSrc = fs.readFileSync(path.join(root, 'src/chat-ai-provider.js'), 'utf8');
  assert.match(chatProviderSrc, /tuyệt đối không bác bỏ hay khuyên bỏ qua Gỡ lỗi USB/);
  assert.doesNotMatch(chatProviderSrc, /không\s+(?:cần|yêu\s*cầu|phải)?\s*(?:bật|mở)\s*gỡ\s+lỗi\s+usb/i);

  const db = await PGlite.create();
  const query = async (sql, params) => {
    const res = !params && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, params);
    return { ...res, rows: res?.rows || [], rowCount: res?.affectedRows ?? res?.rows?.length ?? 0 };
  };
  const pool = {
    query,
    async connect() {
      return { query, release() {} };
    }
  };
  t.after(() => db.close());

  const prior = MIGRATION_FILES.filter(name => name !== file);
  await migrateDatabase(pool, { migrationFiles: prior });

  const legacyPolicy = {
    version: 3,
    curatedEnabled: true,
    webSearchEnabled: false,
    entries: [
      {
        title: 'Hóa đơn VAT điện tử (Hóa đơn đỏ)',
        enabled: true,
        triggers: ['hoa don vat'],
        facts: ['Hiện GAERU không hỗ trợ xuất hóa đơn VAT điện tử.'],
        sourceUrl: 'https://gaeru.com/phap-ly'
      },
      {
        title: 'Lưu ý sử dụng trên điện thoại Android (OTG, Gỡ lỗi USB & App Camera)',
        enabled: true,
        triggers: ['camera mac dinh', 'cam thuong', 'wutacam', 'vutacam', 'b612', 'samsung'],
        facts: [
          '1) Máy OPPO, vivo...: Vào Cài đặt mở OTG.',
          '2) Máy Android không có OTG hoặc Samsung: Cần kích hoạt "Gỡ lỗi USB" trước khi sử dụng.',
          '3) App "Máy ảnh" (cam thường) chỉ dùng mic có sẵn, vui lòng quay bằng WutaCam (VutaCam), B612.'
        ],
        sourceUrl: 'https://gaeru.com/huong-dan/gaeru-k9'
      }
    ]
  };
  await pool.query(
    'INSERT INTO store_settings(setting_key, setting_value) VALUES ($1, $2::jsonb) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value',
    ['ai_knowledge_policy', JSON.stringify(legacyPolicy)]
  );

  const firstRun = await migrateDatabase(pool);
  assert.equal(firstRun.appliedCount, 1);
  const secondRun = await migrateDatabase(pool);
  assert.equal(secondRun.appliedCount, 0);

  const updated = (await pool.query('SELECT setting_value FROM store_settings WHERE setting_key = $1', ['ai_knowledge_policy'])).rows[0].setting_value;
  assert.equal(updated.version, 4);
  assert.equal(updated.entries.length, 2);
  assert.deepEqual(updated.entries[0].facts, legacyPolicy.entries[0].facts);
  const androidFactsText = updated.entries[1].facts.join('\n');
  assert.match(androidFactsText, /Gỡ lỗi USB \(USB Debugging\)/);
  assert.doesNotMatch(androidFactsText, /WutaCam|VutaCam|B612|kích hoạt\s+"?Gỡ lỗi USB/i);
  assert.doesNotMatch(androidFactsText, /không\s+(?:cần|yêu\s*cầu|phải)?\s*(?:bật|mở)\s*gỡ\s+lỗi\s+usb/i);
  assert.equal(updated.entries[1].sourceUrl, 'https://gaeru.com/huong-dan#android-usb');

  const k9Catalog = [{ id: 'prod-k9', slug: 'gaeru-k9', name: 'GAERU K9', variants: [{ id: 'K9TC1M', sku: 'K9TC1M', label: 'Chân Type C', price: 289000, stockQuantity: 10 }] }];
  const wk = await getRelevantWebKnowledge(pool, { question: 'cam thuong khong nhan mic' });
  const connectRes = await generateGaeruAiResponse({ pool, thread: { product_id: 'prod-k9' }, question: 'Hướng dẫn kết nối thiết bị', catalog: k9Catalog });
  const camRes = await generateGaeruAiResponse({ pool, question: 'cam thuong khong nhan mic', catalog: k9Catalog, webKnowledge: wk });
  for (const ans of [connectRes.answer, camRes.answer, wk.externalKnowledge.ecosystemFacts.join('\n')]) {
    assert.doesNotMatch(ans, /không\s+(?:cần|yêu\s*cầu|phải)?\s*(?:bật|mở)\s*gỡ\s+lỗi\s+usb/i);
    assert.doesNotMatch(ans, /WutaCam|VutaCam|B612/i);
  }
  assert.match(connectRes.answer, /Gỡ lỗi USB/);
});
