'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, walk, extractRawAdmin, extractTimersAndWorkers, parseCron, candidateTestRefs } = require('./inventory.cjs');

test('AST traversal visits expression properties and arrays without accepting comments as calls', () => {
  const names = [];
  walk(parse('/* on("POST", "/fake") */ const f = () => on("GET", "/api/real", () => {});'), node => {
    if (node.type === 'CallExpression') names.push(node.callee.name);
  });
  assert.deepEqual(names, ['on']);
});

test('raw registrations distinguish direct dispatch, method guards, websocket and dynamic registrations', () => {
  const result = extractRawAdmin(`
    const fake = "on('DELETE','/api/fake')";
    on('GET', '/api/real', () => {});
    on(method, '/api/dynamic', handler);
    if (req.method === 'PUT' && p === '/api/upload') { handler(); }
    if (p === '/api/logout') { if (req.method !== 'POST' || bad) return; logout(); }
    if (p === '/api/me') { respond(); }
    server.on('upgrade', (req) => { if (!req.url.startsWith('/ws/term')) return; });
  `);
  assert.deepEqual(result.registered.map(row => [row.method, row.path]), [['GET', '/api/real']]);
  assert.deepEqual(result.direct.map(row => [row.method, row.path]), [['PUT', '/api/upload'], ['POST', '/api/logout'], ['ANY', '/api/me']]);
  assert.equal(result.unresolved.length, 1);
  assert.deepEqual(result.websocket[0].pathPrefixes, ['/ws/term']);
  assert.ok([...result.registered, ...result.direct, ...result.websocket].every(row => row.verification === 'NOT_RUN'));
});

test('timer index retains dynamic delays and does not call every timeout a background worker', () => {
  const result = extractTimersAndWorkers(`
    scheduleWorker(() => require('./mail').startMailWorker(pool), 500);
    setTimeout(expire, config.timeout);
    setInterval(refresh, 60000);
    setImmediate(done);
  `, 'src/server.js');
  assert.equal(result.workers.length, 1);
  assert.equal(result.workers[0].module, './mail');
  assert.equal(result.workers[0].startupDelayExpression, '500');
  assert.equal(result.timers.length, 3);
  assert.equal(result.timers[0].literalDelayMs, null);
  assert.equal(result.timers[0].delayExpression, 'config.timeout');
  assert.match(result.timers[0].classification, /NOT_AUTOMATICALLY_A_WORKER/);
  assert.equal(result.timers[1].literalDelayMs, 60000);
});

test('cron inventory skips comments/environment, preserves local timezone ambiguity and flags unsupported syntax', () => {
  const rows = parseCron('# ignored\nPATH=/bin\n*/30 * * * * root /bin/backup --db\n@reboot root /bin/start\n', 'cron/example');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].schedule, '*/30 * * * *');
  assert.equal(rows[0].status, 'DECLARED_NOT_EXECUTED');
  assert.equal(rows[0].timezone, 'HOST_CRON_TIMEZONE_NOT_ASSUMED_UTC');
  assert.equal(rows[1].status, 'UNRESOLVED_CRON_SYNTAX');
});

test('test references never become verified and generic root paths do not match every test', () => {
  const tests = new Map([['test/one.js', '// /api/orders/123\nassert.equal(x, y)'], ['test/other.js', '// unrelated /any']]);
  const route = candidateTestRefs({ path: '/api/orders/:id' }, tests);
  assert.equal(route.candidates.length, 1);
  assert.equal(route.status, 'CANDIDATE_REFERENCES_NOT_VERIFIED');
  assert.equal(route.mandatoryCaseVerification, 'NOT_RUN');
  assert.equal(candidateTestRefs({ path: '/' }, tests).candidates.length, 0);
});
