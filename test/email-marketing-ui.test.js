const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

function mountEmailMarketingUi({ canWrite = true, campaigns, onRequest }) {
  const { document, window: domWindow } = parseHTML(
    '<!doctype html><html><body><div id="marketing-email-workspace"></div></body></html>'
  );
  const globals = [];
  const data = {
    audienceCount: 3,
    configured: true,
    subscriberStats: { subscribed: 3, pending: 1, unsubscribed: 0 },
    smtpStats: { total_sent: 10, total_failed: 1, total_unknown: 0, sent_24h: 5 },
    campaigns: campaigns || [
      {
        id: 'fixture',
        title: '<script>title</script>',
        subject: 'Subject',
        body: 'Body fixture',
        sources: ['subscribers'],
        scheduled_at: '2026-10-25T00:00:00Z',
        status: 'draft',
        version: 2,
        total: 0,
        sent: 0,
        pending: 0,
        failed: 0,
        unknown: 0,
        skipped: 0
      }
    ]
  };
  const requests = [];
  const admin = {
    can: () => canWrite,
    showGlobal: (msg, isErr) => globals.push({ msg, isErr: Boolean(isErr) }),
    request: async (url, opts) => {
      requests.push({ url, opts });
      if (onRequest) return onRequest(url, opts, data);
      return data;
    }
  };
  const windowObj = { GAERUAdmin: admin };
  const ctx = vm.createContext({
    window: windowObj,
    document,
    Date,
    CSS: { escape: (v) => String(v).replace(/["\\]/g, '\\$&') }
  });
  vm.runInContext(fs.readFileSync('admin/email-marketing.js', 'utf8'), ctx);
  return {
    document,
    domWindow,
    root: document.querySelector('#marketing-email-workspace'),
    api: windowObj.GAERUEmailMarketing,
    requests,
    globals,
    data
  };
}

test('email dashboard escapes content and reserves creation controls for marketing writers', async () => {
  const readApp = mountEmailMarketingUi({ canWrite: false });
  await readApp.api.load();
  const read = readApp.root.innerHTML;
  assert.ok(read.includes('&lt;script&gt;'));
  assert.ok(!read.includes('<script>'));
  assert.ok(!read.includes('data-email-new'));
  assert.ok(!read.includes('data-email-cancel='));
  assert.ok(read.includes('SMTP tiếp nhận'));
  assert.ok(read.includes('Đã đăng ký'));
  assert.ok(read.includes('Lỗi gửi SMTP'));

  const writeApp = mountEmailMarketingUi({ canWrite: true });
  await writeApp.api.load();
  const write = writeApp.root.innerHTML;
  assert.ok(write.includes('data-email-new'));
  assert.ok(write.includes('data-email-cancel="fixture"'));
});

test('EMAIL-STOP-UI-01: stop campaign button renders two-step confirmation without esc() error, supports dismiss, submits once with exact version, and allows retry after error', async () => {
  let failNextCancel = true;
  let cancelCalls = 0;
  let resolveCancel;
  let cancelPending = null;

  const ui = mountEmailMarketingUi({
    canWrite: true,
    campaigns: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Chiến dịch Flash Sale <K9>',
        subject: 'Ưu đãi K9',
        body: 'Nội dung thử nghiệm',
        sources: ['subscribers'],
        scheduled_at: '2026-12-08T10:00:00Z',
        status: 'sending',
        version: 4,
        total: 10,
        sent: 3,
        pending: 7,
        failed: 0,
        unknown: 0,
        skipped: 0
      }
    ],
    onRequest: async (url, opts, data) => {
      if (url.endsWith('/cancel') && opts?.method === 'POST') {
        cancelCalls++;
        if (failNextCancel) {
          failNextCancel = false;
          throw new Error('Lỗi mạng tạm thời');
        }
        cancelPending = new Promise((r) => { resolveCancel = r; });
        await cancelPending;
        data.campaigns[0].status = 'cancelled';
        data.campaigns[0].pending = 0;
        data.campaigns[0].skipped = 7;
        return { message: 'Đã dừng hàng đợi. Thư đang chuyển giao có thể vẫn được gửi.' };
      }
      return data;
    }
  });

  await ui.api.load();

  // 1. Click "Dừng chiến dịch" -> must render confirmation panel safely (no ReferenceError: esc is not defined)
  const cancelBtn = ui.root.querySelector('[data-email-cancel]');
  assert.ok(cancelBtn);
  cancelBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(ui.globals.filter((g) => g.isErr).length, 0, `unexpected error: ${JSON.stringify(ui.globals)}`);
  const panel = ui.root.querySelector('[data-email-cancel-panel]');
  assert.ok(panel, 'confirmation panel must render');
  assert.match(panel.textContent, /Chiến dịch Flash Sale <K9>/);
  assert.match(panel.textContent, /v4/);

  // 2. Click "Bỏ qua" -> closes confirmation panel with ZERO API requests
  const dismissBtn = ui.root.querySelector('[data-email-cancel-dismiss]');
  assert.ok(dismissBtn);
  dismissBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ui.root.querySelector('[data-email-cancel-panel]'), null);
  assert.equal(cancelCalls, 0);

  // 3. Re-open confirmation, confirm once when API errors -> re-enables button for retry without mutating campaign
  cancelBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 10));
  const confirmBtn = ui.root.querySelector('[data-email-cancel-confirm]');
  assert.ok(confirmBtn);
  assert.equal(confirmBtn.dataset.emailCancelConfirm, '11111111-1111-4111-8111-111111111111');
  confirmBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(cancelCalls, 1);
  assert.equal(confirmBtn.disabled, false, 'failed cancel must re-enable button for retry');
  assert.equal(ui.data.campaigns[0].status, 'sending', 'campaign state unchanged after error');
  assert.ok(ui.globals.some((g) => g.isErr && g.msg.includes('Lỗi mạng tạm thời')));

  // 4. Retry confirm with rapid double-click -> must send EXACTLY ONE cancel request with version 4
  confirmBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  confirmBtn.dispatchEvent(new ui.domWindow.Event('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelCalls, 2, 'double-click during in-flight cancel must send only one request');
  const lastCancelReq = ui.requests.filter((r) => r.url.endsWith('/cancel')).at(-1);
  assert.deepEqual(JSON.parse(lastCancelReq.opts.body), { version: 4 });

  resolveCancel();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ui.data.campaigns[0].status, 'cancelled');
  assert.ok(ui.globals.some((g) => !g.isErr && g.msg.includes('Đã dừng hàng đợi')));
});
