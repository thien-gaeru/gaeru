const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { schema } = require('../src/product-workspace');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'commerce.js'), 'utf8');
const groupingStart = source.indexOf('function canUseVariantGroups(');
const groupingEnd = source.indexOf('function renderProduct(', groupingStart);
const bindStart = source.indexOf('function bindGlobalControls(');
const bindEnd = source.indexOf('function updateSaleCountdowns()', bindStart);
assert.ok(groupingStart >= 0 && groupingEnd > groupingStart);
assert.ok(bindStart >= 0 && bindEnd > bindStart);

function fixture(groupName, includeIndependent = false) {
  const secondGroup = 'Cỡ "đặc biệt"';
  const values = ['Cổng "A" \\', "Cổng 'B' ] ["];
  const sizes = ['Nhỏ', 'Lớn \\'];
  const variants = values.flatMap((value, a) => sizes.map((size, b) => ({
    id: `variant-${a}-${b}`, sku: `STRICT-${a}-${b}`, name: `${value} / ${size}`,
    options: { [groupName]: value, [secondGroup]: size }, active: true,
    stockQuantity: 2, priceVnd: 10000 + 1000 * a + 100 * b,
    imageUrl: `/assets/products/strict-${a}-${b}.webp`
  })));
  if (includeIndependent) variants.push({
    id: 'independent', sku: 'STRICT-INDEPENDENT', name: 'Bản độc lập', options: {},
    active: true, stockQuantity: 2, priceVnd: 12000, imageUrl: '/assets/products/k9.webp'
  });
  const product = {
    slug: 'strict-fixture', name: 'Synthetic product', descriptor: 'Synthetic fixture',
    imageUrl: '/assets/products/k9.webp', optionGroups: [
      { name: groupName, values }, { name: secondGroup, values: sizes }
    ], variants
  };
  const accepted = schema.safeParse({
    product: { name: product.name, slug: product.slug, category: 'audio', descriptor: product.descriptor,
      description: 'Synthetic fixture', imageUrl: product.imageUrl, imageAlt: product.name,
      active: true, sortOrder: 1 }, gallery: [product.imageUrl], groups: product.optionGroups,
    variants: variants.map(({ id, ...variant }) => variant)
  });
  assert.equal(accepted.success, true, 'fixture uses names/values accepted by the product schema');

  const { document, window } = parseHTML('<html><body><button data-choose-cart="strict-fixture">Choose</button><p data-cart-feedback></p></body></html>');
  const createElement = document.createElement.bind(document);
  document.createElement = tag => {
    const element = createElement(tag);
    if (tag === 'dialog') {
      element.showModal = function () { this.open = true; this.setAttribute('open', ''); };
      element.close = function () { this.open = false; this.removeAttribute('open'); };
    }
    return element;
  };
  let savedCart = [];
  let cartOpened = 0;
  document.addEventListener('gaeru:open-cart', () => cartOpened++);
  const context = {
    document, window, products: [product],
    escapeHtml: value => String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char])),
    formatPrice: String,
    cartRows: rows => rows.map(row => ({ ...row, product, variant: variants.find(v => v.id === row.variantId) })).filter(row => row.variant),
    readCart: () => savedCart.map(row => ({ ...row })),
    writeCart: rows => { savedCart = rows.map(row => ({ ...row })); return true; },
    CustomEvent: window.CustomEvent,
    setTimeout: () => 0, clearTimeout() {}, location: { assign() {} }
  };
  vm.createContext(context);
  require('./helpers/storefront-artwork.cjs')(context,source);
  vm.runInContext(source.slice(groupingStart, groupingEnd) + source.slice(bindStart, bindEnd) + '\nbindGlobalControls();', context);
  const click = element => element.dispatchEvent(new window.Event('click', { bubbles: true }));
  return { document, window, click, product, groupName, secondGroup, values, sizes,
    savedCart: () => savedCart, cartOpened: () => cartOpened };
}

for (const groupName of ['Connector', 'Connector\\', 'Connector"', "Connector' ] [", 'Cổng kết nối 漢字 🐸', 'constructor', 'toString', '__proto__']) {
  test(`quick-cart selects exact groups and cart item for accepted name ${JSON.stringify(groupName)}`, () => {
    const f = fixture(groupName);
    f.click(f.document.querySelector('[data-choose-cart]'));
    const dialog = f.document.querySelector('#quick-cart-dialog');
    assert.equal(dialog.open, true);
    const labelFor = name => [...dialog.querySelectorAll('[data-qc-group-selected]')].find(el => el.dataset.qcGroupSelected === name);
    const optionFor = (name, value) => [...dialog.querySelectorAll('[data-qc-opt-group]')].find(el => el.dataset.qcOptGroup === name && el.dataset.qcOptValue === value);
    assert.equal(labelFor(f.groupName).textContent, 'Chưa chọn');
    assert.equal(labelFor(f.secondGroup).textContent, 'Chưa chọn');
    assert.equal(dialog.querySelector('[data-add-to-cart]').disabled, true);
    f.click(dialog.querySelector('[data-add-to-cart]'));
    assert.deepEqual(f.savedCart(), []);

    f.click(optionFor(f.secondGroup, f.sizes[1]));
    assert.equal(labelFor(f.secondGroup).textContent, f.sizes[1]);
    assert.equal(labelFor(f.groupName).textContent, 'Chưa chọn');
    assert.equal(dialog.querySelector('[data-add-to-cart]').disabled, true, 'every group requires an explicit choice');
    f.click(optionFor(f.groupName, f.values[0]));
    assert.equal(labelFor(f.groupName).textContent, f.values[0]);
    assert.equal(dialog.querySelector('[data-add-to-cart]').dataset.addToCart, 'variant-0-1');
    f.click(optionFor(f.groupName, f.values[1]));
    assert.equal(labelFor(f.groupName).textContent, f.values[1]);
    assert.equal(labelFor(f.secondGroup).textContent, f.sizes[1]);
    assert.equal(optionFor(f.groupName, f.values[0]).getAttribute('aria-pressed'), 'false');
    assert.equal(optionFor(f.groupName, f.values[1]).getAttribute('aria-pressed'), 'true');
    assert.equal(dialog.querySelector('[data-qc-image]').getAttribute('src'), '/assets/products/strict-1-1.webp');
    assert.equal(dialog.querySelector('[data-add-to-cart]').disabled, false);
    f.click(dialog.querySelector('[data-qc-qty-inc]'));
    assert.equal(dialog.querySelector('[data-add-to-cart]').dataset.addQty, '2');
    assert.equal(dialog.querySelector('[data-qc-qty-inc]').disabled, true);
    f.click(dialog.querySelector('[data-add-to-cart]'));
    assert.deepEqual(f.savedCart(), [{ variantId: 'variant-1-1', quantity: 2 }]);
    assert.equal(dialog.open, false);
    assert.equal(f.cartOpened(), 1);
  });
}

test('quick-cart can add an independent variant alongside variants with two named groups', () => {
  const f = fixture('constructor', true);
  f.click(f.document.querySelector('[data-choose-cart]'));
  const dialog = f.document.querySelector('#quick-cart-dialog');
  assert.equal(dialog.querySelectorAll('[data-qc-variant-id]').length, 5);
  assert.equal(dialog.querySelector('[data-add-to-cart]').disabled, true);
  f.click(dialog.querySelector('[data-qc-variant-id="independent"]'));
  const add = dialog.querySelector('[data-add-to-cart]');
  assert.equal(add.dataset.addToCart, 'independent');
  assert.equal(add.disabled, false);
  f.click(add);
  assert.deepEqual(f.savedCart(), [{ variantId: 'independent', quantity: 1 }]);
});

test('catalog scroll target has a valid accessible name without imposing list/grid child roles', () => {
  const { document } = parseHTML(fs.readFileSync(path.join(root, 'shop.html'), 'utf8'));
  const rail = document.querySelector('#catalog-grid');
  assert.ok(rail);
  assert.equal(rail.getAttribute('tabindex'), '0', 'scroll target remains keyboard focusable');
  assert.equal(rail.getAttribute('role'), 'group', 'article cards are a named group, not a composite grid/list widget');
  assert.equal(rail.getAttribute('aria-label'), 'Danh sách sản phẩm GAERU');
  const controls = [...document.querySelectorAll('[data-store-scroll]')];
  assert.equal(controls.length, 2);
  assert.ok(controls.every(control => control.getAttribute('aria-controls') === rail.id && control.getAttribute('aria-label')));
  rail.innerHTML = '<article><h3>Synthetic product</h3><a href="/san-pham/strict-fixture">Xem sản phẩm</a></article>';
  assert.equal(rail.querySelector('article a').textContent, 'Xem sản phẩm');
  assert.equal(rail.querySelector('[role="gridcell"], [role="listitem"]'), null);
});
