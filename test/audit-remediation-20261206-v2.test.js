'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const { parseHTML } = require('linkedom');
const { PGlite } = require('@electric-sql/pglite');

const root = path.join(__dirname, '..');
const { createSeoPages, productBody } = require('../src/seo-pages');
const { cleanRoutes } = require('../src/clean-routes');
const { resolveVariantDisplayName, isStorefrontMarketplaceUrl } = require('../src/lib/variant-label');
const { migrateDatabase } = require('../src/migrate');

const REAL_CATALOG_FIXTURE = [
  {
    id: '00000000-0000-4000-8000-000000000011',
    slug: 'gaeru-m3',
    name: 'GAERU M3',
    descriptor: 'Micro không dây kèm hộp sạc',
    description: 'Bộ 2 micro thu âm không dây kèm hộp sạc',
    cardSummary: 'Bộ 2 micro không dây kèm hộp sạc',
    imageUrl: '/assets/products/m3-home-cutout.webp',
    imageAlt: 'GAERU M3',
    category: 'audio',
    active: true,
    shopeeUrl: 'https://vn.shp.ee/hgiewft2',
    tiktokShopUrl: 'https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop',
    descriptionMedia: [],
    variants: [
      { id: 'v-m3-01', sku: 'M3-01', name: 'Type C', options: { 'Cổng kết nối': 'Type C' }, priceVnd: 840000, stockQuantity: 500, active: true },
      { id: 'v-m3-g4', sku: 'M3-G4', name: 'Type C + đầu chuyển Lightning', options: { 'Cổng kết nối': 'Type C + đầu chuyển Lightning' }, priceVnd: 840000, stockQuantity: 500, active: true }
    ],
    updatedAt: '2026-12-06T00:00:00Z'
  },
  {
    id: '00000000-0000-4000-8000-000000000012',
    slug: 'gaeru-k9',
    name: 'GAERU K9',
    descriptor: 'Micro cài áo không dây',
    description: 'Micro không dây cài áo',
    cardSummary: 'Micro cài áo không dây',
    imageUrl: '/assets/products/k9.webp',
    imageAlt: 'GAERU K9',
    category: 'audio',
    active: true,
    shopeeUrl: 'https://vn.shp.ee/hgiewft2',
    tiktokShopUrl: 'https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop',
    descriptionMedia: [],
    variants: [
      { id: 'v-k9-ip1', sku: 'K9IP1M', name: 'Chân Lightning · Bộ 1 Micro', options: { 'Loại Chân Cắm': 'Chân Lightning', 'Lựa chọn': 'Bộ 1 Micro' }, priceVnd: 202300, stockQuantity: 100, active: true },
      { id: 'v-k9-tc2', sku: 'K9TC2M', name: 'Chân Type C · Bộ 2 Micro', options: { 'Loại Chân Cắm': 'Chân Type C', 'Lựa chọn': 'Bộ 2 Micro' }, priceVnd: 286300, stockQuantity: 100, active: true }
    ],
    updatedAt: '2026-12-06T00:00:00Z'
  },
  {
    id: '00000000-0000-4000-8000-000000000013',
    slug: 'gaeru-g1-ultra',
    name: 'GAERU G1 ULTRA',
    descriptor: 'Micro thu âm đa thiết bị',
    description: 'Bộ 2 micro không dây đa thiết bị',
    cardSummary: 'Bộ 2 micro không dây đa thiết bị',
    imageUrl: '/assets/products/g1-ultra-874bf1d3db77.webp',
    imageAlt: 'GAERU G1 ULTRA',
    category: 'audio',
    active: true,
    shopeeUrl: 'https://vn.shp.ee/mG6oaWuC',
    tiktokShopUrl: 'https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop',
    descriptionMedia: [],
    variants: [
      { id: 'v-g1', sku: 'G1', name: 'GAERU G1 ULTRA', options: {}, priceVnd: 1470000, stockQuantity: 0, active: true }
    ],
    updatedAt: '2026-12-06T00:00:00Z'
  },
  {
    id: '00000000-0000-4000-8000-000000000014',
    slug: 'gaeru-p185',
    name: 'GAERU P185',
    descriptor: 'Gậy chụp hình 4 chân',
    description: 'Gậy chụp hình có remote sạc Type-C',
    cardSummary: 'Gậy chụp hình 4 chân',
    imageUrl: '/assets/products/p185-cutout-1cc9dfde9fa3.webp',
    imageAlt: 'GAERU P185',
    category: 'accessory',
    active: true,
    shopeeUrl: 'https://vn.shp.ee/hgiewft2',
    tiktokShopUrl: 'https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop',
    descriptionMedia: [],
    variants: [
      { id: 'v-p185', sku: 'P185', name: 'Phiên bản tiêu chuẩn', options: {}, priceVnd: 315000, stockQuantity: 100, active: true }
    ],
    updatedAt: '2026-12-06T00:00:00Z'
  },
  {
    id: '00000000-0000-4000-8000-000000000015',
    slug: 'dau-chuyen-doi-micro-gaeru',
    name: 'Đầu chuyển đổi',
    descriptor: 'Đầu chuyển đổi cho micro không dây',
    description: 'Mở rộng kết nối cho micro',
    cardSummary: 'Đầu chuyển đổi cổng kết nối',
    imageUrl: '/assets/products/k9.webp',
    imageAlt: 'Đầu chuyển đổi',
    category: 'audio',
    active: true,
    shopeeUrl: 'https://vn.shp.ee/hgiewft2',
    tiktokShopUrl: 'https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop',
    descriptionMedia: [],
    variants: [
      { id: 'v-g4', sku: 'G4', name: 'Phiên bản tiêu chuẩn', options: { 'Phân loại': 'Cổng Type C sang Lightning' }, priceVnd: 80000, stockQuantity: 100, active: true },
      { id: 'v-g5', sku: 'G5', name: 'Cổng Type C sang Micro USB', options: { 'Phân loại': 'Cổng Type C sang Micro USB' }, priceVnd: 50000, stockQuantity: 100, active: true },
      { id: 'v-g6', sku: 'G6', name: 'Cổng Type C sang USB', options: { 'Phân loại': 'Cổng Type C sang USB' }, priceVnd: 60000, stockQuantity: 100, active: true }
    ],
    updatedAt: '2026-12-06T00:00:00Z'
  }
];

function createMockPool(products) {
  return {
    async query(sql) {
      if (sql.includes('FROM store_settings')) return { rows: [] };
      if (sql.includes('FROM site_pages')) return { rows: [] };
      if (sql.includes('FROM products')) return { rows: structuredClone(products) };
      if (sql.includes('FROM product_promotions')) return { rows: [] };
      if (sql.includes('FROM news_posts')) return { rows: [] };
      return { rows: [] };
    }
  };
}

test('S01 & S02: verified iPhone search guidance, adapter separation, and exact SKU deep links', () => {
  const shell = fs.readFileSync(path.join(root, 'store-shell.js'), 'utf8');
  const ctx = vm.createContext({ window: {}, URL });
  vm.runInContext(
    shell.slice(shell.indexOf('const SHELL_SEARCH_CATEGORY_ALIASES'), shell.indexOf('let semanticSearchTimer;')),
    ctx
  );
  const { inspect, findExactSkuMatch } = ctx.window.GAERUCatalogSearch;

  const rAny = inspect(REAL_CATALOG_FIXTURE, 'micro iphone');
  assert.deepEqual(Array.from(rAny.products, (p) => p.slug), ['gaeru-k9', 'gaeru-m3']);
  assert.match(rAny.guidance, /Lightning.*USB-C/);
  assert.deepEqual(Array.from(rAny.accessories, (p) => p.slug), ['dau-chuyen-doi-micro-gaeru']);

  const r14 = inspect(REAL_CATALOG_FIXTURE, 'micro iphone 14');
  assert.deepEqual(Array.from(r14.products, (p) => p.slug), ['gaeru-k9', 'gaeru-m3']);
  assert.match(r14.variantNotesBySlug.get('gaeru-k9'), /Lightning/);
  assert.match(r14.variantNotesBySlug.get('gaeru-m3'), /đầu chuyển|adapter/i);

  const r15 = inspect(REAL_CATALOG_FIXTURE, 'micro iphone 15');
  assert.deepEqual(Array.from(r15.products, (p) => p.slug), ['gaeru-m3', 'gaeru-k9']);
  assert.equal(Array.from(r15.products).some((p) => p.slug === 'gaeru-p185'), false, 'P185 charging port must never match');
  assert.equal(r15.accessories.length, 0);

  const rSku = inspect(REAL_CATALOG_FIXTURE, 'K9TC2M');
  assert.equal(rSku.products[0].slug, 'gaeru-k9');
  assert.equal(rSku.exactSkuBySlug.get('gaeru-k9')?.sku, 'K9TC2M');
  assert.equal(findExactSkuMatch(REAL_CATALOG_FIXTURE[1], 'k9tc2m')?.sku, 'K9TC2M');
});

test('C01: resolveVariantDisplayName and DB migration unify G4 without touching G5/G6 or P185', async (t) => {
  assert.equal(
    resolveVariantDisplayName({ name: 'Phiên bản tiêu chuẩn', options: { 'Phân loại': 'Cổng Type C sang Lightning' } }),
    'Cổng Type C sang Lightning'
  );
  assert.equal(resolveVariantDisplayName({ name: 'Phiên bản tiêu chuẩn', options: {} }), 'Phiên bản tiêu chuẩn');
  assert.equal(resolveVariantDisplayName({ name: 'Type C + chuyển Micro usb', options: {} }), 'Type C + chuyển Micro USB');

  const db = await PGlite.create();
  t.after(() => db.close());
  const pool = {
    async query(sql, values) {
      const r = !values && sql.includes(';') ? (await db.exec(sql)).at(-1) : await db.query(sql, values);
      return { ...r, rows: r?.rows || [], rowCount: r?.affectedRows ?? r?.rows?.length ?? 0 };
    },
    async connect() {
      return { query: pool.query, release() {} };
    }
  };
  await migrateDatabase(pool);
  const p = (await pool.query("INSERT INTO products(slug,name,category,active) VALUES('dau-chuyen-doi-micro-gaeru','Đầu chuyển đổi','audio',true) RETURNING id")).rows[0];
  await pool.query(
    `INSERT INTO product_variants(product_id,sku,name,options,price_vnd,stock_quantity,active) VALUES
     ($1,'G4','Phiên bản tiêu chuẩn','{"Phân loại":"Cổng Type C sang Lightning"}'::jsonb,80000,100,true),
     ($1,'G5','Cổng Type C sang Micro USB','{"Phân loại":"Cổng Type C sang Micro USB"}'::jsonb,50000,100,true),
     ($1,'G6','Cổng Type C sang USB','{"Phân loại":"Cổng Type C sang USB"}'::jsonb,60000,100,true)`,
    [p.id]
  );
  const sqlText = fs.readFileSync(path.join(root, 'db', 'g4-variant-name-sync-20261206.sql'), 'utf8');
  await pool.query(sqlText);
  const rows = (await pool.query("SELECT sku, name, price_vnd FROM product_variants WHERE sku IN ('G4','G5','G6') ORDER BY sku")).rows;
  assert.deepEqual(rows, [
    { sku: 'G4', name: 'Cổng Type C sang Lightning', price_vnd: 80000 },
    { sku: 'G5', name: 'Cổng Type C sang Micro USB', price_vnd: 50000 },
    { sku: 'G6', name: 'Cổng Type C sang USB', price_vnd: 60000 }
  ]);
});

test('C02, M01, E03, E04: SSR G1 out-of-stock hero CTA, storefront marketplace labels, 301 legacy article redirects, and ProductGroup per-SKU JSON-LD', async (t) => {
  const app = express();
  app.use(cleanRoutes('https://gaeru.com'));
  app.use(createSeoPages(createMockPool(REAL_CATALOG_FIXTURE), 'https://gaeru.com'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const base = 'http://127.0.0.1:' + server.address().port;

  // C02: Homepage G1 hero CTA says "Xem chi tiết" (not "Mua") when stock is 0
  const homeHtml = await (await fetch(base + '/')).text();
  const homeDoc = parseHTML(homeHtml).document;
  const g1HeroBtn = homeDoc.querySelector('#home-gaeru-g1 .home-m3-actions a.button-outline');
  assert.equal(g1HeroBtn.textContent, 'Xem chi tiết');
  const m3HeroBtn = homeDoc.querySelector('#home-gaeru-m3 .home-m3-actions a.button-outline');
  assert.equal(m3HeroBtn.textContent, 'Mua');
  const g1CardBtn = homeDoc.querySelector('#gaeru-g1-ultra .card-actions a.button-outline');
  assert.equal(g1CardBtn.textContent, 'Xem chi tiết');

  // C01 + M01 + E04: G4 page uses canonical name, storefront labels for shortlinks, and ProductGroup/hasVariant per-SKU URLs
  const g4Html = await (await fetch(base + '/san-pham/dau-chuyen-doi-micro-gaeru?sku=G4')).text();
  const g4Doc = parseHTML(g4Html).document;
  assert.equal(g4Doc.querySelector('link[rel="canonical"]').getAttribute('href'), 'https://gaeru.com/san-pham/dau-chuyen-doi-micro-gaeru');
  const g4DetailHtml = g4Doc.querySelector('#product-detail').innerHTML;
  assert.ok(!g4DetailHtml.includes('Phiên bản tiêu chuẩn'), 'G4 SSR detail must never leak Phiên bản tiêu chuẩn');
  const g4Bootstrap = JSON.parse(g4Doc.querySelector('#store-bootstrap').textContent).products.find((p) => p.slug === 'dau-chuyen-doi-micro-gaeru');
  assert.equal(g4Bootstrap.variants.find((v) => v.sku === 'G4').name, 'Cổng Type C sang Lightning');
  assert.ok(g4DetailHtml.includes('Ghé gian hàng Shopee'));
  assert.ok(g4DetailHtml.includes('Ghé gian hàng TikTok'));
  assert.ok(!g4DetailHtml.includes('Mua ở Shopee'));
  const g4Scripts = [...g4Doc.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent));
  const g4Group = g4Scripts.find((s) => s['@type'] === 'ProductGroup');
  assert.ok(g4Group, 'Multi-variant adapter must emit ProductGroup JSON-LD');
  assert.equal(g4Group.hasVariant.length, 3);
  const g4VariantLd = g4Group.hasVariant.find((v) => v.sku === 'G4');
  assert.equal(g4VariantLd.url, 'https://gaeru.com/san-pham/dau-chuyen-doi-micro-gaeru?sku=G4');
  assert.equal(g4VariantLd.offers.url, 'https://gaeru.com/san-pham/dau-chuyen-doi-micro-gaeru?sku=G4');
  assert.equal(g4VariantLd.offers.name, 'Cổng Type C sang Lightning');
  assert.equal(g4VariantLd.offers.price, 80000);

  // K9 ProductGroup per-SKU URLs
  const k9Html = await (await fetch(base + '/san-pham/gaeru-k9?sku=K9TC2M')).text();
  const k9Doc = parseHTML(k9Html).document;
  assert.equal(k9Doc.querySelector('link[rel="canonical"]').getAttribute('href'), 'https://gaeru.com/san-pham/gaeru-k9');
  const k9Group = [...k9Doc.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent)).find((s) => s['@type'] === 'ProductGroup');
  assert.equal(k9Group.hasVariant.find((v) => v.sku === 'K9TC2M').offers.url, 'https://gaeru.com/san-pham/gaeru-k9?sku=K9TC2M');

  // M01 helper checks direct vs storefront URLs
  assert.equal(isStorefrontMarketplaceUrl('https://vn.shp.ee/hgiewft2', 'shopee'), true);
  assert.equal(isStorefrontMarketplaceUrl('https://vt.tiktok.com/ZMkBgU1pQ/?page=TikTokShop', 'tiktok'), true);
  assert.equal(isStorefrontMarketplaceUrl('https://shopee.vn/gaeru-m3-pro-official', 'shopee'), false);
  const directBody = productBody({ ...REAL_CATALOG_FIXTURE[0], shopeeUrl: 'https://shopee.vn/gaeru-m3-pro-official', tiktokShopUrl: 'https://shop.tiktok.com/view/product/123' });
  assert.ok(directBody.includes('Mua ở Shopee'));
  assert.ok(directBody.includes('Mua ở TikTok Shop'));

  // E03: 4 legacy article slugs return single-hop 301 to exact replacement slugs
  const redirectPairs = [
    ['/tin-tuc/gaeru-k9-chon-dung-ket-noi', '/tin-tuc/gaeru-k9-chon-cong-ket-noi-va-bo-mic'],
    ['/tin-tuc/gaeru-p01-chon-dung-khung-hinh', '/tin-tuc/gaeru-p01-quay-mot-minh-giu-khung-hinh'],
    ['/tin-tuc/bi-quyet-livestream-tiktok-nghin-mat-xem', '/tin-tuc/ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien'],
    ['/tin-tuc/gaeru-m3-khong-gian-thu-am', '/tin-tuc/gaeru-m3-bo-thu-am-gon-cho-vlog']
  ];
  for (const [oldPath, expectedTarget] of redirectPairs) {
    const r = await fetch(base + oldPath + '?utm_source=audit', { redirect: 'manual' });
    assert.equal(r.status, 301, oldPath);
    assert.equal(r.headers.get('location'), expectedTarget + '?utm_source=audit', oldPath);
  }
});

test('E02: all 6 policy HTML pages match seo-page-dates.json in Asia/Ho_Chi_Minh timezone', () => {
  const dates = require('../seo-page-dates.json');
  const fmtVnDate = (iso) => new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(new Date(iso));

  for (const file of ['delivery-returns.html', 'payment.html', 'pricing.html', 'privacy.html', 'terms.html', 'gaeru-xu.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    const match = html.match(/Cập nhật gần nhất:\s*(\d{2}\/\d{2}\/\d{4})/);
    assert.ok(match, `${file} must display visible policy update date`);
    assert.equal(match[1], fmtVnDate(dates[file]), `${file} visible date must match seo-page-dates.json in VN timezone`);
  }
});
