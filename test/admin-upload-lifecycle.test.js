'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const crypto = require('node:crypto');

test('admin upload owns its temporary file until the writer closes on success and failure', async (t) => {
  const tempParent = fs.realpathSync(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(tempParent, 'gaeru-upload-lifecycle-'));
  fs.chmodSync(fixture, 0o700);
  const target = path.join(fixture, 'target.txt');
  const previousEnv = process.env.ADMIN_DATA_DIR;
  process.env.ADMIN_DATA_DIR = fixture;
  const original = Object.fromEntries(['open', 'write', 'writev', 'createWriteStream', 'unlinkSync', 'renameSync', 'chmodSync', 'chownSync'].map(key => [key, fs[key]]));
  const originalRandomUUID = crypto.randomUUID;
  const processListeners = Object.fromEntries(['unhandledRejection', 'uncaughtException'].map(event => [event, process.listeners(event)]));
  const writers = [], opens = [], unlinkChecks = [], renameChecks = [], subprocessCalls = [];
  const activeFds = new Map();
  const subprocessOriginals = {};
  let behavior = 'success';
  let writeFailures = 0;
  let server;
  const isUpload = file => typeof file === 'string' && file.startsWith(target + '.upload.');
  const tempNames = () => fs.readdirSync(fixture).filter(name => name.startsWith('target.txt.upload.'));
  const waitFor = async (predicate, message) => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), message);
  };
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUnhandled);

  t.after(async () => {
    for (const open of opens) open.release?.();
    for (const record of writers) record.stream.destroy();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await waitFor(() => writers.every(record => record.stream.closed), 'Fixture streams must close before fixture removal');
    Object.assign(fs, original);
    crypto.randomUUID = originalRandomUUID;
    Object.assign(cp, subprocessOriginals);
    if (previousEnv === undefined) delete process.env.ADMIN_DATA_DIR; else process.env.ADMIN_DATA_DIR = previousEnv;
    for (const [event, previous] of Object.entries(processListeners)) {
      for (const listener of process.listeners(event)) if (!previous.includes(listener)) process.off(event, listener);
    }
    delete require.cache[require.resolve('../infra/mi6/admin/server')];
    assert.equal(path.dirname(fixture), tempParent);
    assert.equal(fs.realpathSync(fixture), fixture);
    assert.ok(path.basename(fixture).startsWith('gaeru-upload-lifecycle-'));
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  // No operation in this HTTP fixture may reach a real host subprocess.
  for (const key of ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
    subprocessOriginals[key] = cp[key];
    cp[key] = (...args) => { subprocessCalls.push({ key, args }); throw new Error(`Unexpected host subprocess: ${key}`); };
  }
  fs.open = function(file, flags, mode, callback) {
    if (!isUpload(file)) return original.open.call(fs, file, flags, mode, callback);
    const open = { file, flags, mode, pending: true, released: false };
    opens.push(open);
    const performOpen = () => {
      if (open.released) return;
      open.released = true;
      original.open.call(fs, file, flags, mode, (error, fd) => {
        open.pending = false;
        if (!error) activeFds.set(fd, file);
        callback(error, fd);
      });
    };
    if (behavior === 'abort_before_open') { open.release = performOpen; return; }
    return performOpen();
  };
  for (const key of ['write', 'writev']) {
    fs[key] = function(fd, ...args) {
      if (behavior === 'write_error' && activeFds.has(fd)) {
        writeFailures += 1;
        const callback = args.at(-1);
        process.nextTick(() => callback(Object.assign(new Error('fixture disk write failure'), { code: 'ENOSPC' }), 0));
        return;
      }
      return original[key].call(fs, fd, ...args);
    };
  }
  fs.createWriteStream = function(file, options) {
    const stream = original.createWriteStream.call(fs, file, options);
    if (!isUpload(file)) return stream;
    const record = { file, stream, fd: null, fdClosed: false, tempMode: null, backpressure: 0 };
    writers.push(record);
    const write = stream.write;
    stream.write = function(...args) {
      const accepted = write.apply(this, args);
      if (!accepted) record.backpressure += 1;
      return accepted;
    };
    stream.once('open', fd => { record.fd = fd; record.tempMode = fs.fstatSync(fd).mode & 0o777; });
    stream.once('close', () => {
      if (record.fd !== null) {
        try { fs.fstatSync(record.fd); } catch (error) { record.fdClosed = error.code === 'EBADF'; }
        activeFds.delete(record.fd);
      }
    });
    return stream;
  };
  fs.unlinkSync = function(file) {
    if (isUpload(file)) unlinkChecks.push({ file, closed: writers.filter(record => record.file === file).every(record => record.stream.closed) });
    return original.unlinkSync.call(fs, file);
  };
  for (const [key, failureBehavior] of [['chmodSync', 'mode_error'], ['chownSync', 'ownership_error']]) {
    fs[key] = function(file, ...args) {
      if (isUpload(file) && behavior === failureBehavior) throw Object.assign(new Error(`fixture ${key} failure`), { code: 'EPERM' });
      return original[key].call(fs, file, ...args);
    };
  }
  fs.renameSync = function(from, to) {
    if (isUpload(from)) renameChecks.push({ file: from, closed: writers.filter(record => record.file === from).every(record => record.stream.closed) });
    if (isUpload(from) && behavior === 'rename_error') throw Object.assign(new Error('fixture rename failure'), { code: 'EACCES' });
    return original.renameSync.call(fs, from, to);
  };

  delete require.cache[require.resolve('../infra/mi6/admin/server')];
  const admin = require('../infra/mi6/admin/server');
  server = admin.server;
  const sid = 'e'.repeat(64);
  admin._test.sessions.set(sid, { exp: Date.now() + 600000, idleExp: Date.now() + 600000 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const options = {
    host: '127.0.0.1', port: server.address().port, method: 'PUT',
    path: '/api/fs/upload?path=' + encodeURIComponent(target),
    headers: { Cookie: `mi6sid=${sid}`, 'x-mi6': '1', Connection: 'close' },
  };
  const preserved = Buffer.from('existing target must survive a failed upload\n');
  const seedTarget = () => fs.writeFileSync(target, preserved);
  const assertClean = async () => {
    await waitFor(() => writers.every(record => record.stream.closed) && tempNames().length === 0, 'All upload writers must close and temporary files must disappear');
    assert.ok(writers.every(record => record.fd === null || record.fdClosed), 'Every opened upload descriptor must be closed');
    assert.ok(unlinkChecks.every(check => check.closed), 'Cleanup must wait for the actual writer close event');
    assert.ok(renameChecks.every(check => check.closed), 'Publishing an upload must wait for the writer to close');
    assert.equal(activeFds.size, 0);
    assert.equal(unhandled.length, 0, unhandled[0]?.message);
  };
  const startPartial = () => {
    const request = http.request(options, response => response.resume());
    request.on('error', () => {});
    request.write(Buffer.alloc(65536, 0x78));
    return request;
  };
  const upload = async (size, fill = 0x79) => {
    let request;
    const response = new Promise((resolve, reject) => {
      request = http.request({ ...options, headers: { ...options.headers, 'Content-Length': size } }, incoming => {
        let body = '';
        incoming.on('data', chunk => { body += chunk; });
        incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(body) }));
        incoming.on('error', reject);
      });
      request.on('error', reject);
    });
    const sending = (async () => {
      const chunk = Buffer.alloc(Math.min(size, 256 * 1024), fill);
      for (let remaining = size; remaining > 0; remaining -= chunk.length) {
        const part = remaining < chunk.length ? chunk.subarray(0, remaining) : chunk;
        await new Promise((resolve, reject) => request.write(part, error => error ? reject(error) : resolve()));
      }
      request.end();
    })();
    sending.catch(() => {});
    const result = await response;
    await sending.catch(() => {});
    return result;
  };

  await t.test('disconnect before delayed asynchronous open leaves no late-created empty file', async () => {
    behavior = 'abort_before_open';
    seedTarget();
    const priorOpens = opens.length;
    const request = startPartial();
    await waitFor(() => opens.length === priorOpens + 1, 'The HTTP upload must reach the delayed fs.open');
    const open = opens.at(-1), record = writers.at(-1);
    request.destroy();
    await waitFor(() => record.stream.destroyed, 'The early disconnect must destroy the pending writer');
    assert.equal(record.stream.closed, false, 'The writer must still await the delayed open callback');
    assert.equal(unlinkChecks.some(check => check.file === open.file), false, 'Cleanup must not run before the pending open settles');
    open.release();
    await assertClean();
    assert.equal(record.fdClosed, true, 'Even a descriptor opened after cancellation must close');
    assert.deepEqual(fs.readFileSync(target), preserved);
  });

  await t.test('disconnect after opening and writing preserves the existing target', async () => {
    behavior = 'success';
    seedTarget();
    const previousWriters = writers.length;
    const request = startPartial();
    await waitFor(() => writers.length > previousWriters && writers.at(-1).stream.bytesWritten > 0, 'Partial bytes must reach the real temporary file');
    request.destroy();
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), preserved);
  });

  await t.test('disk write failure returns 500 only after closing and cleaning the real descriptor', async () => {
    behavior = 'write_error';
    seedTarget();
    const result = await upload(65536);
    assert.equal(result.status, 500);
    assert.match(result.body.error, /fixture disk write failure/);
    assert.ok(writeFailures > 0, 'The fixture must fail an actual file write callback');
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), preserved);
  });

  await t.test('a disk error before the request finishes closes the HTTP connection without an unhandled reset', async () => {
    seedTarget();
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ ...options, headers: { ...options.headers, 'Content-Length': 1024 * 1024 } }, incoming => {
        let body = '';
        incoming.on('data', chunk => { body += chunk; });
        incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(body), request }));
        incoming.on('error', reject);
      });
      request.on('error', reject);
      request.write(Buffer.alloc(65536));
    });
    assert.equal(result.status, 500);
    await waitFor(() => result.request.destroyed, 'The failed incomplete request must close');
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), preserved);
  });

  await t.test('100 MiB plus one byte returns 413 and preserves the target', async () => {
    behavior = 'success';
    seedTarget();
    const result = await upload(100 * 1024 * 1024 + 1);
    assert.equal(result.status, 413);
    assert.match(result.body.error, /100 MB/);
    assert.ok(writers.at(-1).stream.bytesWritten <= 100 * 1024 * 1024);
    assert.ok(writers.at(-1).backpressure > 0, 'A real upload must exercise write-stream backpressure');
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), preserved);
  });

  await t.test('successful replacement preserves the existing mode and publishes exact bytes after close', async () => {
    behavior = 'success';
    seedTarget();
    fs.chmodSync(target, 0o640);
    const before = fs.statSync(target);
    const result = await upload(768 * 1024, 0x61);
    assert.deepEqual(result, { status: 200, body: { ok: true, size: 768 * 1024 } });
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), Buffer.alloc(768 * 1024, 0x61));
    const after = fs.statSync(target);
    assert.equal(after.mode & 0o7777, before.mode & 0o7777);
    assert.equal(after.uid, before.uid);
    assert.equal(after.gid, before.gid);
  });

  for (const [caseBehavior, operation] of [['mode_error', 'chmodSync'], ['ownership_error', 'chownSync'], ['rename_error', 'rename']]) {
    await t.test(`a ${operation} failure cleans the temporary file and preserves the existing target`, async () => {
      behavior = caseBehavior;
      seedTarget();
      const before = fs.statSync(target);
      const result = await upload(4096);
      assert.equal(result.status, 500);
      assert.match(result.body.error, new RegExp(`fixture ${operation} failure`));
      await assertClean();
      assert.deepEqual(fs.readFileSync(target), preserved);
      const after = fs.statSync(target);
      assert.equal(after.mode, before.mode);
      assert.equal(after.uid, before.uid);
      assert.equal(after.gid, before.gid);
    });
  }

  await t.test('successful creation uses a private exclusive temporary file', async () => {
    behavior = 'success';
    original.unlinkSync.call(fs, target);
    const legacy = path.join(fixture, 'legacy-new.txt');
    fs.writeFileSync(legacy, 'legacy default creation permissions');
    const legacyMode = fs.statSync(legacy).mode & 0o777;
    original.unlinkSync.call(fs, legacy);
    const result = await upload(1234, 0x62);
    assert.deepEqual(result, { status: 200, body: { ok: true, size: 1234 } });
    await assertClean();
    assert.deepEqual(fs.readFileSync(target), Buffer.alloc(1234, 0x62));
    for (const open of opens) {
      assert.ok(open.flags & fs.constants.O_EXCL);
      assert.ok(open.flags & fs.constants.O_CREAT);
      assert.equal(open.mode, 0o600);
      assert.match(path.basename(open.file), /^target\.txt\.upload\.[0-9a-f-]{36}$/);
    }
    assert.equal(fs.statSync(target).mode & 0o777, legacyMode, 'Promotion must preserve legacy default new-file permissions');
    if (process.platform !== 'win32') {
      assert.equal(legacyMode, 0o666 & ~process.umask());
      assert.equal(writers.at(-1).tempMode, 0o600, 'The unfinished temporary upload must remain private');
    }
  });

  await t.test('an exclusive-create collision never deletes a temporary file owned by somebody else', async () => {
    seedTarget();
    const uuid = '11111111-1111-4111-8111-111111111111';
    const foreign = target + '.upload.' + uuid;
    fs.writeFileSync(foreign, 'foreign file');
    crypto.randomUUID = () => uuid;
    try {
      const result = await upload(12);
      assert.equal(result.status, 500);
      assert.match(result.body.error, /EEXIST/);
      assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign file');
      assert.equal(unlinkChecks.some(check => check.file === foreign), false);
      assert.deepEqual(fs.readFileSync(target), preserved);
    } finally {
      crypto.randomUUID = originalRandomUUID;
      original.unlinkSync.call(fs, foreign);
    }
    await assertClean();
  });

  assert.deepEqual(subprocessCalls, []);
});
