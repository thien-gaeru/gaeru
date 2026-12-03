const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
test('both product editors describe accessory warranty exclusions', () => {
  const { parseHTML } = require('linkedom');
  for (const path of ['../admin/index.html', '../admin/product-editor.html']) {
    const doc = parseHTML(fs.readFileSync(require.resolve(path), 'utf8')).document;
    const select = doc.querySelector('select[name="category"]');
    const note = doc.getElementById(select.getAttribute('aria-describedby'));
    assert.match(note.textContent, /gaeru-p185/);
    assert.match(note.textContent, /dau-chuyen-doi-micro-gaeru/);
    assert.match(note.textContent, /không áp dụng bảo hành 12 tháng/);
    assert.match(note.textContent, /đổi, trả 7 ngày theo điều kiện/);
  }
});
test('warranty review groups orders and supports reason presets and conditional purchase date',async()=>{const listeners={},root={innerHTML:'',addEventListener:(k,fn)=>listeners[k]=fn};const records=[1,2].map(n=>({id:'item-'+n,orderKey:'same-order',orderNumber:'ORDER-123',channel:'shopee',productName:'Product '+n,claimedPurchaseDate:'2026-01-01',status:'pending',version:1}));const window={GAERUAdmin:{can:()=>true,request:async()=>({activations:records,today:'2026-10-24',pagination:{hasNext:false}})}};vm.runInNewContext(fs.readFileSync(require.resolve('../admin/warranty.js'),'utf8'),{window,document:{querySelector:()=>root}});await window.GAERUWarranty.load();assert.equal((root.innerHTML.match(/class="warranty-order"/g)||[]).length,1);assert.equal((root.innerHTML.match(/class="warranty-product"/g)||[]).length,2);assert.match(root.innerHTML,/value="2026-01-01" required/);assert.ok(!root.innerHTML.includes('warranty-order" data-order-key="same-order" open'));const field={},form={elements:{reason:{value:''},reasonPreset:{value:'Mã đơn hoặc thông tin sản phẩm không khớp.',innerHTML:''},purchaseDate:{disabled:false,required:true}},querySelector:()=>field};listeners.change({target:{name:'reasonPreset',value:form.elements.reasonPreset.value,closest:()=>form}});assert.equal(form.elements.reason.value,form.elements.reasonPreset.value);listeners.change({target:{name:'status',value:'rejected',closest:()=>form}});assert.equal(field.hidden,true);assert.equal(form.elements.purchaseDate.disabled,true);assert.equal(form.elements.reason.value,'');assert.match(form.elements.reasonPreset.innerHTML,/Chưa cung cấp đủ chứng từ/);});

test('unmatched marketplace request opens manual review and sends verified catalogue product', async () => {
  const { parseHTML } = require('linkedom');
  const { document } = parseHTML('<div id="warranty-view"></div>');
  const root = document.querySelector('#warranty-view');
  const listeners = {};
  root.addEventListener = (event, handler) => { listeners[event] = handler; };
  const requests = [];
  const busyButtons = [];
  const record = { id: 'item-1', orderKey: 'order', orderNumber: '123', channel: 'shopee',
    productName: 'Micro khách tự nhập', claimedPurchaseDate: '2026-01-01', status: 'pending', version: 1 };
  const window = {
    GAERUNotify: { confirm: async () => true },
    GAERUAdmin: {
      can: () => true,
      showGlobal: () => {},
      setButtonBusy: (button, busy) => { if (busy) busyButtons.push(button); },
      request: async (url, options = {}) => {
        requests.push({ url, options });
        if (url === '/api/gaeru_ceo/warranties/catalog') {
          if (requests.filter(r => r.url === url).length === 1) throw new Error('Không tải được danh mục');
          return { products: [
          { id: 'eligible', name: 'Micro <script>', slug: 'micro', warrantyMonths: 12, active: false, deleted: true },
          { id: 'inactive', name: 'Micro cũ', slug: 'micro-cu', warrantyMonths: 12, active: false, deleted: false },
          { id: 'accessory', name: 'Phụ kiện', slug: 'accessory', warrantyMonths: 0, active: true }
        ] };
        }
        if (options.method === 'PATCH') {
          if (requests.filter(r => r.options.method === 'PATCH').length === 1)
            throw Object.assign(new Error('Cần đối chiếu'), { code: 'WARRANTY_PRODUCT_UNCONFIRMED' });
          return {};
        }
        return { activations: [record], today: '2026-10-24', pagination: { hasNext: false } };
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../admin/warranty.js'), 'utf8'), { window, document });
  await window.GAERUWarranty.load();
  const quick = root.querySelector('[data-w-quick-approve]');
  const form = root.querySelector('[data-w-id]');
  form.elements = Object.fromEntries([...form.querySelectorAll('[name]')].map(el => [el.name, el]));
  form.reportValidity = () => true;
  await listeners.click({ target: quick });
  assert.equal(root.querySelector('.warranty-manual-disclosure').open, true);
  assert.equal(form.elements.productId.required, true);
  assert.equal(form.querySelector('[data-w-product-status]').textContent, 'Không tải được danh mục');
  const retry = form.querySelector('[data-w-load-products]');
  assert.equal(retry.disabled, false);
  await listeners.click({ target: retry });
  assert.deepEqual([...form.elements.productId.querySelectorAll('option')].map(o => o.value), ['', 'eligible', 'inactive']);
  assert.match(form.elements.productId.textContent, /Đã xóa/);
  assert.match(form.elements.productId.textContent, /Ngừng bán/);
  assert.equal(form.elements.productId.querySelector('script'), null);
  Object.defineProperty(form.elements.productId, 'value', { value: 'eligible', configurable: true });
  Object.defineProperty(form.elements.status, 'value', { value: 'active', configurable: true });
  form.elements.reason.value = 'Đã đối chiếu với chứng từ mua hàng.';
  await listeners.submit({ preventDefault() {}, target: form });
  assert.equal(busyButtons.at(-1), form.querySelector('.warranty-review-actions button[type="submit"]'));
  assert.notEqual(busyButtons.at(-1), retry);
  const sent = JSON.parse(requests.filter(r => r.options.method === 'PATCH')[1].options.body);
  assert.equal(sent.productId, 'eligible');
  assert.equal(sent.status, 'active');
});
