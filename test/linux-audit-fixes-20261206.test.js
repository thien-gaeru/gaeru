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
