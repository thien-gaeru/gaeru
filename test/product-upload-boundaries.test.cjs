'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const sharp = require('sharp');

test('authenticated multipart catalog routes enforce one 10-file budget before image storage', async t => {
  const previousMediaRoot = process.env.MEDIA_ROOT;
  const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-upload-boundaries-'));
  process.env.MEDIA_ROOT = mediaRoot;
  t.after(() => {
    if (previousMediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = previousMediaRoot;
    fs.rmSync(mediaRoot, { recursive: true, force: true });
  });
  const { createLocalPool } = require('../src/local-server');
  const pool = await createLocalPool();
  await require('../src/migrate').migrateDatabase(pool);
  t.after(() => pool.end());
  const password = randomBytes(20).toString('hex');
  const config = {
    NODE_ENV: 'test', SESSION_SECRET: randomBytes(32).toString('hex'),
    ADMIN_USERNAME: 'upload-boundary-owner',
    ADMIN_PASSWORD_HASH: require('bcryptjs').hashSync(password, 4),
    PUBLIC_BASE_URL: 'https://gaeru.com'
  };
  const app = require('../src/app').createApp({
    config, pool, sessionStore: new (require('express-session').MemoryStore)(),
    customerMailer: { sendMail: async () => ({ accepted: [], rejected: [] }) }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const first = await fetch(base + '/api/csrf');
  let cookie = first.headers.get('set-cookie').split(';')[0];
  let csrfToken = (await first.json()).csrfToken;
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ username: config.ADMIN_USERNAME, password })
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrfToken = (await login.json()).csrfToken;
  const headers = { Cookie: cookie, 'X-CSRF-Token': csrfToken };
  const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#224466' } }).png().toBuffer();
  const storedMedia = require('../src/lib/stored-media');
  const actualStoreUpload = storedMedia.storeUpload;
  let storeCalls = 0;
  storedMedia.storeUpload = (...args) => { storeCalls++; return actualStoreUpload(...args); };
  t.after(() => { storedMedia.storeUpload = actualStoreUpload; });
  const aliases = ['/catalog-images', '/uploads/image', '/catalog-images/batch', '/upload-batch-products'];
  function form(count, mixed = false, invalid = false) {
    const body = new FormData();
    for (let index = 0; index < count; index++) {
      const field = mixed && index % 2 === 0 ? 'image' : 'images';
      body.append(field, new Blob([invalid ? Buffer.from('NOT_A_PNG') : image], { type: 'image/png' }), `image-${index}.png`);
    }
    return body;
  }
  async function state() {
    return {
      catalog: (await pool.query('SELECT COUNT(*)::int AS n FROM catalog_images')).rows[0].n,
      original: (await pool.query('SELECT COUNT(*)::int AS n FROM media_upload_originals')).rows[0].n,
      batchAudit: (await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action='catalog.image.batch_upload'")).rows[0].n,
      storeCalls
    };
  }
  async function send(alias, body, requestHeaders = headers) {
    return fetch(base + '/api/gaeru_ceo' + alias + '?background=keep&autoCenterSquare=false', {
      method: 'POST', headers: requestHeaders, body
    });
  }
  for (const [index, alias] of aliases.entries()) {
    await t.test(`${alias}: accepts exactly ten valid files, including both legacy field names`, async () => {
      const before = await state();
      const response = await send(alias, form(10, index % 2 === 1));
      assert.equal(response.status, 201);
      const body = await response.json();
      assert.equal(body.success, true);
      assert.equal(body.count, 10);
      assert.equal(body.data.length, 10);
      assert.equal(new Set(body.data.map(item => item.originalName)).size, 10);
      assert.ok(body.data.every(item => /^\/api\/catalog-images\/[0-9a-f-]{36}$/.test(item.imageUrl)));
      assert.ok(storeCalls > before.storeCalls);
      assert.ok((await state()).catalog >= before.catalog + 10);
    });
    await t.test(`${alias}: rejects eleven files before decoding or catalog/media writes`, async () => {
      const before = await state();
      const response = await send(alias, form(11, index % 2 === 0));
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'Tối đa 10 file ảnh mỗi lần tải lên.');
      assert.deepEqual(await state(), before);
    });
  }
  await t.test('twenty-one mixed-name files cannot bypass the combined budget', async () => {
    const before = await state();
    const response = await send('/catalog-images/batch', form(21, true));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Tối đa 10 file ảnh mỗi lần tải lên.');
    assert.deepEqual(await state(), before);
  });
  await t.test('invalid signatures and empty multipart data do not enter decoding or storage', async () => {
    for (const body of [form(1, false, true), form(0)]) {
      const before = await state();
      const response = await send('/catalog-images', body);
      assert.equal(response.status, 400);
      assert.deepEqual(await state(), before);
    }
  });
  await t.test('the existing session and CSRF boundaries run before multipart processing', async () => {
    const before = await state();
    assert.equal((await send('/catalog-images', form(11), {})).status, 401);
    assert.equal((await send('/catalog-images', form(11), { Cookie: cookie })).status, 403);
    assert.deepEqual(await state(), before);
  });
  await t.test('an authenticated viewer cannot reach the multipart parser or upload storage', async () => {
    await pool.query('INSERT INTO staff_accounts(username,full_name,password_hash,role) VALUES($1,$2,$3,$4)', [
      'upload-boundary-viewer', 'Upload Boundary Viewer', require('bcryptjs').hashSync(password, 4), 'viewer'
    ]);
    const initial = await fetch(base + '/api/csrf');
    const viewerCookie = initial.headers.get('set-cookie').split(';')[0];
    const viewerToken = (await initial.json()).csrfToken;
    const viewerLogin = await fetch(base + '/api/auth/login', {
      method: 'POST', headers: { Cookie: viewerCookie, 'Content-Type': 'application/json', 'X-CSRF-Token': viewerToken },
      body: JSON.stringify({ username: 'upload-boundary-viewer', password })
    });
    assert.equal(viewerLogin.status, 200);
    const viewerHeaders = {
      Cookie: viewerLogin.headers.get('set-cookie').split(';')[0],
      'X-CSRF-Token': (await viewerLogin.json()).csrfToken
    };
    const before = await state();
    const response = await send('/catalog-images', form(11), viewerHeaders);
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /không có quyền/);
    assert.deepEqual(await state(), before);
  });
});

test('handler defensive cap rejects oversized arrays without reading their buffers', async () => {
  const { createProductWorkspace } = require('../src/product-workspace');
  const { admin } = createProductWorkspace({ query: async () => { throw Error('No DB call expected'); } });
  const layer = admin.stack.find(item => item.route && Array.isArray(item.route.path) && item.route.path.includes('/catalog-images') && item.route.methods.post);
  const handler = layer.route.stack.at(-1).handle;
  const oversized = Array.from({ length: 11 }, () => Object.defineProperty({}, 'buffer', { get() { throw Error('Must reject count before reading a buffer'); } }));
  let statusCode, body;
  const response = { status(code) { statusCode = code; return this; }, json(value) { body = value; return this; } };
  await handler({ files: { images: oversized }, query: {}, body: {} }, response, error => { throw error; });
  assert.equal(statusCode, 400);
  assert.equal(body.error, 'Tối đa 10 file ảnh mỗi lần tải lên.');
});
