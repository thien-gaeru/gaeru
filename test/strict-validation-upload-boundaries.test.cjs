'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');

async function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'gaeru-strict-upload-'));
  const target = path.join(root, 'target.bin');
  const oldData = process.env.ADMIN_DATA_DIR;
  process.env.ADMIN_DATA_DIR = root;
  const original = { createWriteStream: fs.createWriteStream, chmodSync: fs.chmodSync };
  const subprocesses = {}, subprocessCalls = [], streams = [], modes = [];
  const listeners = Object.fromEntries(['uncaughtException', 'unhandledRejection'].map(event => [event, process.listeners(event)]));
  for (const name of ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
    subprocesses[name] = cp[name];
    cp[name] = (...args) => { subprocessCalls.push(name); throw Error('Unexpected host subprocess: ' + name); };
  }
  let failMode = false;
  const isUpload = name => typeof name === 'string' && name.startsWith(target + '.upload.');
  fs.createWriteStream = function (name, options) {
    const stream = original.createWriteStream.call(fs, name, options);
    if (isUpload(name)) {
      const record = { stream, name, options, close: new Promise(resolve => stream.once('close', resolve)) };
      streams.push(record);
    }
    return stream;
  };
  fs.chmodSync = function (name, mode) {
    if (isUpload(name)) {
      modes.push({ name, mode, writerClosed: streams.find(record => record.name === name)?.stream.closed });
      if (failMode) throw Object.assign(Error('Synthetic promotion failure'), { code: 'EPERM' });
    }
    return original.chmodSync.call(fs, name, mode);
  };
  const modulePath = require.resolve('../infra/mi6/admin/server');
  delete require.cache[modulePath];
  const admin = require(modulePath);
  const server = admin.server;
  const sid = '9'.repeat(64);
  admin._test.sessions.set(sid, { exp: Date.now() + 600000, idleExp: Date.now() + 600000 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const options = { host: '127.0.0.1', port: server.address().port, method: 'PUT', path: '/api/fs/upload?path=' + encodeURIComponent(target), headers: { Cookie: 'mi6sid=' + sid, 'x-mi6': '1', Connection: 'close' } };
  t.after(async () => {
    // Teardown does not depend on the implementation successfully unlinking its temp.
    // A failed cleanup assertion must terminate promptly rather than cascade into timeouts.
    for (const record of streams) record.stream.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await Promise.all(streams.map(record => record.close));
    Object.assign(fs, original);
    Object.assign(cp, subprocesses);
    if (oldData === undefined) delete process.env.ADMIN_DATA_DIR; else process.env.ADMIN_DATA_DIR = oldData;
    for (const [event, previous] of Object.entries(listeners)) {
      for (const listener of process.listeners(event)) if (!previous.includes(listener)) process.off(event, listener);
    }
    delete require.cache[modulePath];
    assert.equal(path.dirname(root), parent);
    assert.equal(fs.realpathSync(root), root);
    assert.ok(path.basename(root).startsWith('gaeru-strict-upload-'));
    fs.rmSync(root, { recursive: true, force: true });
    assert.deepEqual(subprocessCalls, []);
  });
  const upload = bytes => new Promise((resolve, reject) => {
    const req = http.request({ ...options, headers: { ...options.headers, 'Content-Length': bytes.length } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(bytes);
  });
  return { root, target, options, streams, modes, upload, original, failPromotion: () => { failMode = true; }, tempNames: () => fs.readdirSync(root).filter(name => name.startsWith('target.bin.upload.')) };
}

test('aborted upload closes and removes its own unfinished file without a cascade timeout', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const preserved = Buffer.from('existing file must remain unchanged');
  fs.writeFileSync(f.target, preserved);
  const req = http.request(f.options, res => res.resume());
  req.on('error', () => {});
  req.write(Buffer.alloc(65536, 0x71));
  const deadline = Date.now() + 2000;
  while ((!f.streams.length || f.streams[0].stream.bytesWritten === 0) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.streams.length && f.streams[0].stream.bytesWritten > 0, 'actual partial bytes must reach disk');
  req.destroy();
  await f.streams[0].close;
  await new Promise(setImmediate);
  assert.equal(f.streams[0].stream.closed, true);
  assert.deepEqual(f.tempNames(), [], 'an aborted upload must not leave its created temporary file');
  assert.deepEqual(fs.readFileSync(f.target), preserved);
});

test('new uploads request the same promotion permissions as ordinary new files on every platform', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const legacy = f.original.createWriteStream(path.join(f.root, 'legacy.bin'));
  const legacyClosed = new Promise(resolve => legacy.once('close', resolve));
  legacy.end('ordinary default permissions');
  await legacyClosed;
  const expected = legacy.mode & ~process.umask();
  assert.ok(Number.isInteger(legacy.mode), 'oracle observes Node default new-file creation mode');
  const bytes = Buffer.from('new upload content');
  assert.deepEqual(await f.upload(bytes), { status: 200, body: { ok: true, size: bytes.length } });
  assert.equal(f.modes.length, 1);
  assert.equal(f.modes[0].writerClosed, true);
  assert.equal(f.modes[0].mode, expected, 'requested promotion mode must preserve the ordinary-file contract even where Windows stat normalizes modes');
  assert.equal(f.streams[0].options.mode, 0o600, 'unfinished temp remains private');
  assert.ok(f.streams[0].options.flags & fs.constants.O_EXCL);
  assert.deepEqual(f.tempNames(), []);
  assert.deepEqual(fs.readFileSync(f.target), bytes);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.target).mode & 0o777, expected, 'real Unix filesystem enforces the final permission contract');
});

test('replacement and failed promotion preserve prior bytes and permissions', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const initial = Buffer.from('prior bytes');
  fs.writeFileSync(f.target, initial);
  fs.chmodSync(f.target, 0o640);
  const before = fs.statSync(f.target);
  f.failPromotion();
  const result = await f.upload(Buffer.from('must not publish'));
  assert.equal(result.status, 500);
  assert.match(result.body.error, /Synthetic promotion failure/);
  assert.equal(f.modes[0].mode, before.mode & 0o7777);
  assert.equal(f.modes[0].writerClosed, true);
  assert.deepEqual(f.tempNames(), [], 'failed promotion cleans its own temporary file after close');
  assert.deepEqual(fs.readFileSync(f.target), initial);
  assert.equal(fs.statSync(f.target).mode, before.mode);
});
