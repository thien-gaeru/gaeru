'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

test('admin dump closes real file handles before removing temp files on success, disconnect and write failure', async (t) => {
  const tempParent = fs.realpathSync(os.tmpdir());
  const fixture = fs.mkdtempSync(path.join(tempParent, 'gaeru-dump-lifecycle-'));
  const previousEnv = Object.fromEntries(['ADMIN_DATA_DIR', 'TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
  process.env.ADMIN_DATA_DIR = fixture;
  process.env.TEMP = fixture;
  process.env.TMP = fixture;
  process.env.TMPDIR = fixture;
  const original = {
    spawn: cp.spawn,
    openSync: fs.openSync,
    createWriteStream: fs.createWriteStream,
    createReadStream: fs.createReadStream,
    unlinkSync: fs.unlinkSync
  };
  const writers = [], readers = [], unlinkChecks = [], fdPaths = new Map(), children = [];
  let behavior = 'success';
  let server;
  const isDump = file => String(file).startsWith(fixture + path.sep) && path.basename(String(file)).startsWith('gaeru-pg-dump-');
  const tempNames = () => fs.readdirSync(fixture).filter(name => name.startsWith('gaeru-pg-dump-'));
  const waitFor = async (predicate, message) => {
    const deadline = Date.now() + 2000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(predicate(), message);
  };

  t.after(async () => {
    for (const record of [...writers, ...readers]) record.stream.destroy();
    for (const child of children) child.kill('SIGTERM');
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    cp.spawn = original.spawn;
    fs.openSync = original.openSync;
    fs.createWriteStream = original.createWriteStream;
    fs.createReadStream = original.createReadStream;
    fs.unlinkSync = original.unlinkSync;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    delete require.cache[require.resolve('../infra/mi6/admin/server')];
    assert.equal(path.dirname(fixture), tempParent);
    assert.equal(fs.realpathSync(fixture), fixture);
    assert.ok(path.basename(fixture).startsWith('gaeru-dump-lifecycle-'));
    fs.rmSync(fixture, { recursive: true, force: true });
  });

  fs.openSync = function(file, ...args) {
    const fd = original.openSync.call(fs, file, ...args);
    if (isDump(file)) fdPaths.set(fd, String(file));
    return fd;
  };
  fs.createWriteStream = function(file, options) {
    const stream = original.createWriteStream.call(fs, file, options);
    if (file === null && fdPaths.has(options?.fd)) {
      writers.push({ stream, fd: options.fd, file: fdPaths.get(options.fd) });
      if (behavior === 'write_error') {
        process.nextTick(() => stream.destroy(Object.assign(new Error('fixture disk write failure'), { code: 'ENOSPC' })));
      }
    }
    return stream;
  };
  fs.createReadStream = function(file, options) {
    const stream = original.createReadStream.call(fs, file, options);
    if (isDump(file)) {
      const record = { stream, fd: null, file: String(file) };
      readers.push(record);
      stream.once('open', fd => { record.fd = fd; });
    }
    return stream;
  };
  fs.unlinkSync = function(file) {
    if (isDump(file)) {
      unlinkChecks.push({ file: String(file), openStreams: [...writers, ...readers].filter(record => record.file === String(file) && !record.stream.closed).length });
    }
    return original.unlinkSync.call(fs, file);
  };
  cp.spawn = function(file, args) {
    const mount = file === '/usr/local/sbin/ubuntu-mount.sh' && Array.isArray(args) && args.length === 0;
    const dump = file === 'chroot' && Array.isArray(args) && args.some(arg => String(arg).includes('pg_dump'));
    if (!mount && !dump) throw new Error(`Unexpected host subprocess: ${file}`);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.killed = false;
    let closed = false;
    const close = (code, signal = null) => {
      if (closed) return;
      closed = true;
      child.stdout.end(); child.stderr.end(); child.emit('close', code, signal);
    };
    child.kill = signal => { child.killed = true; close(null, signal); return true; };
    children.push(child);
    const mode = behavior;
    process.nextTick(() => {
      if (mount) return close(0);
      if (mode === 'staging_abort') {
        child.stdout.write(Buffer.alloc(65536, 0x78));
        return;
      }
      child.stdout.write(mode === 'download_abort' ? Buffer.alloc(8 * 1024 * 1024, 0x78) : Buffer.from('-- fixture SQL\nSELECT 1;\n'));
      close(0);
    });
    return child;
  };

  delete require.cache[require.resolve('../infra/mi6/admin/server')];
  const admin = require('../infra/mi6/admin/server');
  server = admin.server;
  const sid = 'd'.repeat(64);
  admin._test.sessions.set(sid, { exp: Date.now() + 60000, idleExp: Date.now() + 60000 });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const options = { host: '127.0.0.1', port: server.address().port, path: '/api/pg/dump?db=gaeru_store', headers: { Cookie: `mi6sid=${sid}`, Connection: 'close' } };
  const assertClean = async () => {
    await waitFor(() => [...writers, ...readers].every(record => record.stream.closed) && tempNames().length === 0, 'All dump handles must close and temp files must be removed');
    for (const record of [...writers, ...readers]) {
      assert.equal(record.stream.destroyed, true);
      if (record.fd !== null) assert.throws(() => fs.fstatSync(record.fd), { code: 'EBADF' });
    }
    assert.ok(unlinkChecks.every(check => check.openStreams === 0), 'No dump may be unlinked while its file stream is still open');
  };

  await t.test('successful SQL download closes staging and reading handles', async () => {
    const result = await new Promise((resolve, reject) => {
      const request = http.get(options, response => {
        let body = ''; response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, length: response.headers['content-length'], body }));
        response.on('error', reject);
      });
      request.on('error', reject);
    });
    assert.equal(result.status, 200);
    assert.equal(result.body, '-- fixture SQL\nSELECT 1;\n');
    assert.equal(Number(result.length), Buffer.byteLength(result.body));
    await assertClean();
  });

  await t.test('aborting an 8 MiB download closes the source descriptor and removes its file', async () => {
    behavior = 'download_abort';
    await new Promise((resolve, reject) => {
      const request = http.get(options, response => {
        assert.equal(response.statusCode, 200);
        assert.equal(Number(response.headers['content-length']), 8 * 1024 * 1024);
        response.once('data', () => { response.destroy(); request.destroy(); resolve(); });
      });
      request.on('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
    });
    assert.equal(readers.length, 2);
    await assertClean();
    assert.ok(readers.at(-1).stream.bytesRead < 8 * 1024 * 1024, 'The fixture must interrupt an unfinished download');
  });

  await t.test('aborting while pg_dump is still staging closes its writer and terminates the child', async () => {
    behavior = 'staging_abort';
    let receivedResponse = false;
    const request = http.get(options, response => { receivedResponse = true; response.resume(); });
    request.on('error', () => {});
    await waitFor(() => writers.at(-1)?.stream.bytesWritten > 0 && tempNames().length === 1, 'Staging must have written the partial fixture before abort');
    const child = children.at(-1);
    request.destroy();
    await assertClean();
    assert.equal(receivedResponse, false, 'A partial staged dump must not send HTTP 200');
    assert.equal(child.killed, true);
  });

  await t.test('staging write failure returns 500 after the writer closes and removes its file', async () => {
    behavior = 'write_error';
    const result = await new Promise((resolve, reject) => {
      const request = http.get(options, response => {
        let body = ''; response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      });
      request.on('error', reject);
    });
    assert.equal(result.status, 500);
    assert.match(JSON.parse(result.body).error, /Không thể ghi tệp sao lưu tạm/);
    await assertClean();
  });
});
