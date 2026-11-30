'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { createRequire } = require('node:module');
const acorn = require('acorn');

function parse(source) {
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowReturnOutsideFunction: true });
}

function walk(node, visit, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node, ancestors);
  const next = typeof node.type === 'string' ? [...ancestors, node] : ancestors;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child && typeof child === 'object') walk(child, visit, next);
    } else if (value && typeof value === 'object' && typeof value.type === 'string') {
      walk(value, visit, next);
    }
  }
}

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function member(node, object, property) {
  return node?.type === 'MemberExpression' && node.object?.name === object &&
    (node.computed ? staticString(node.property) : node.property?.name) === property;
}

function nodesMatching(node, predicate) {
  const result = [];
  walk(node, candidate => { if (predicate(candidate)) result.push(candidate); });
  return result;
}

function extractRawAdmin(source) {
  const ast = parse(source);
  const registered = [], direct = [], websocket = [], unresolved = [];
  walk(ast, (node, ancestors) => {
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'on') {
      const method = staticString(node.arguments[0]), route = staticString(node.arguments[1]);
      if (!method || !route) unresolved.push({ line: node.loc.start.line, reason: 'Dynamic on(method,path) registration requires review' });
      else registered.push({ method: method.toUpperCase(), path: route, line: node.loc.start.line, registration: 'RAW_ROUTE_TABLE', verification: 'NOT_RUN' });
    }
    if (node.type === 'IfStatement') {
      const paths = nodesMatching(node.test, n => n.type === 'BinaryExpression' && ['===', '=='].includes(n.operator) &&
        n.left?.type === 'Identifier' && n.left.name === 'p' && staticString(n.right)?.startsWith('/api/'));
      for (const found of paths) {
        const positives = nodesMatching(node.test, n => n.type === 'BinaryExpression' && ['===', '=='].includes(n.operator) && member(n.left, 'req', 'method') && staticString(n.right));
        let methods = positives.map(n => staticString(n.right));
        let methodEvidence = 'EXPLICIT_POSITIVE_CONDITION';
        if (!methods.length) {
          // A first nested guard rejecting every method except POST is an explicit gate.
          const first = node.consequent.type === 'BlockStatement' ? node.consequent.body[0] : null;
          const negatives = first?.type === 'IfStatement' ? nodesMatching(first.test, n => n.type === 'BinaryExpression' && ['!==', '!='].includes(n.operator) && member(n.left, 'req', 'method') && staticString(n.right)) : [];
          methods = negatives.map(n => staticString(n.right));
          methodEvidence = methods.length ? 'FIRST_GUARD_REJECTS_OTHER_METHODS' : 'NO_METHOD_CONDITION_ANY_DISPATCH';
        }
        direct.push({ method: methods.length ? [...new Set(methods)].join('|') : 'ANY', path: staticString(found.right), line: node.loc.start.line, registration: 'RAW_DIRECT_DISPATCH', methodEvidence, verification: 'NOT_RUN' });
      }
    }
    if (node.type === 'CallExpression' && member(node.callee, 'server', 'on') && staticString(node.arguments[0]) === 'upgrade') {
      const prefixes = nodesMatching(node.arguments[1], n => n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && n.callee.property?.name === 'startsWith' && staticString(n.arguments[0]));
      websocket.push({ method: 'UPGRADE', pathPrefixes: prefixes.map(n => staticString(n.arguments[0])), line: node.loc.start.line, registration: 'WEBSOCKET_UPGRADE_HANDLER', verification: 'NOT_RUN' });
    }
  });
  return { registered, direct, websocket, unresolved };
}

function expression(source, node) { return node ? source.slice(node.start, node.end) : ''; }

function extractTimersAndWorkers(source, filename) {
  const ast = parse(source), timers = [], workers = [];
  walk(ast, (node, ancestors) => {
    if (node.type !== 'CallExpression') return;
    if (node.callee?.type === 'Identifier' && ['setInterval', 'setTimeout', 'setImmediate'].includes(node.callee.name)) {
      const delay = node.arguments[1];
      timers.push({ file: filename, line: node.loc.start.line, kind: node.callee.name, delayExpression: expression(source, delay), literalDelayMs: delay?.type === 'Literal' && typeof delay.value === 'number' ? delay.value : null, classification: node.callee.name === 'setInterval' ? 'PERIODIC_TIMER_REQUIRES_PURPOSE_REVIEW' : 'ONE_SHOT_OR_DEADLINE_NOT_AUTOMATICALLY_A_WORKER', verification: 'NOT_RUN' });
    }
    const callee = node.callee;
    const name = callee?.type === 'MemberExpression' ? (callee.computed ? staticString(callee.property) : callee.property?.name) : callee?.name;
    if (!name || !(/^start.*Worker$/.test(name) || ['syncViettelProvinceCatalog', 'releaseExpiredCheckoutIntents', 'startBackgroundSync'].includes(name))) return;
    const requireCall = callee?.object?.type === 'CallExpression' && callee.object.callee?.name === 'require' ? staticString(callee.object.arguments[0]) : null;
    const schedule = [...ancestors].reverse().find(n => n.type === 'CallExpression' && n.callee?.name === 'scheduleWorker');
    workers.push({ file: filename, line: node.loc.start.line, starter: name, module: requireCall, startupDelayExpression: expression(source, schedule?.arguments[1]), configurationGuard: filename === 'src/server.js' ? 'BACKGROUND_JOBS_ENABLED and selected cluster worker; failover sync has additional role/flag guards' : 'SOURCE_REVIEW_REQUIRED', verification: 'NOT_RUN' });
  });
  return { timers, workers };
}

function parseCron(source, filename) {
  const rows = [];
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || /^[A-Z_][A-Z0-9_]*=/.test(trimmed)) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 7 || !parts.slice(0, 5).every(part => /^[\d*,/\-]+$/.test(part))) {
      rows.push({ file: filename, line: index + 1, status: 'UNRESOLVED_CRON_SYNTAX', source: trimmed });
      continue;
    }
    rows.push({ file: filename, line: index + 1, schedule: parts.slice(0, 5).join(' '), user: parts[5], command: parts.slice(6).join(' '), timezone: 'HOST_CRON_TIMEZONE_NOT_ASSUMED_UTC', status: 'DECLARED_NOT_EXECUTED' });
  }
  return rows;
}

function joinRoute(a, b) { return (a.replace(/\/$/, '') + '/' + b.replace(/^\//, '')).replace(/\/$/, '') || '/'; }

function inventoryExpress(projectRoot, dependencyRoot) {
  const r = createRequire(path.join(dependencyRoot || projectRoot, 'package.json'));
  const Router = r('router');
  const originalUse = Router.prototype.use, originalRoute = Router.prototype.route;
  const origin = () => new Error().stack.split('\n').find(line => line.includes(projectRoot) && !line.includes('node_modules') && !line.includes('strict-inventory'))?.trim().replaceAll('\\', '/').replace(projectRoot.replaceAll('\\', '/'), '');
  Router.prototype.use = function (...args) {
    const before = this.stack.length, result = originalUse.apply(this, args);
    const mount = typeof args[0] === 'string' || Array.isArray(args[0]) || args[0] instanceof RegExp ? args[0] : '/';
    for (const layer of this.stack.slice(before)) layer.inventoryMount = mount;
    return result;
  };
  Router.prototype.route = function (...args) { const result = originalRoute.apply(this, args); result.inventoryOrigin = origin(); return result; };
  const poolQueries = [];
  const query = async (...args) => { poolQueries.push(String(args[0])); return { rows: [], rowCount: 0 }; };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  let app;
  try {
    const session = r('express-session');
    // Resolve project modules through the project root; dependencyRoot is only the locked dependency installation.
    const { createApp } = require(path.join(projectRoot, 'src/app'));
    app = createApp({ pool, sessionStore: new session.MemoryStore(), config: { NODE_ENV: 'test', SESSION_SECRET: 'strict-inventory-synthetic-session-at-least-32-chars', ADMIN_USERNAME: 'inventory-only', ADMIN_PASSWORD_HASH: 'not-a-credential', PUBLIC_BASE_URL: 'http://127.0.0.1', STORE_ORDERS_ENABLED: false } });
  } finally { Router.prototype.use = originalUse; Router.prototype.route = originalRoute; }
  const routes = [];
  function visit(router, prefix = '', inherited = []) {
    const preceding = [];
    for (const layer of router.stack || []) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const local of paths) for (const method of Object.keys(layer.route.methods)) routes.push({ method: method.toUpperCase(), path: typeof local === 'string' ? joinRoute(prefix, local) : prefix + String(local), origin: layer.route.inventoryOrigin, inheritedMiddlewareFrames: inherited, precedingMiddlewareScopes: [...preceding], routeHandlers: layer.route.stack.map(item => item.name), implicitHeadForGet: method === 'get', authenticationAuthorization: 'NOT_RUN_ROLE_OWNERSHIP_MATRIX', runtimeBehavior: 'NOT_RUN_REGISTRATION_ONLY' });
      } else if (layer.handle?.stack) {
        const mounts = Array.isArray(layer.inventoryMount) ? layer.inventoryMount : [layer.inventoryMount || '/'];
        for (const mount of mounts) visit(layer.handle, typeof mount === 'string' ? joinRoute(prefix, mount) : prefix + String(mount), [...inherited, ...preceding, { name: layer.name, mount: String(mount) }]);
      } else preceding.push({ name: layer.name, mount: String(layer.inventoryMount || '/') });
    }
  }
  visit(app.router);
  return { configuration: 'createApp test config, no request handlers executed, no listener, empty synthetic pool', poolStubQueryCount: poolQueries.length, middlewareCaveat: 'Ordered middleware scopes/frames are discovery only. Conditions/early exits/authorization require full-flow review; names do not prove protection.', routes };
}

function candidateTestRefs(route, tests) {
  const prefix = route.path.split('/:')[0];
  const source = route.origin?.match(/(?:at\s+)?(?:[^()]*)?\(?([^():]+\.(?:js|cjs)):\d+:\d+\)?$/)?.[1]?.replace(/^\//, '');
  const candidates = [];
  for (const [file, text] of tests) {
    let position = prefix.length >= 6 ? text.indexOf(prefix) : -1;
    let kind = 'PATH_LITERAL_PREFIX_ONLY';
    if (position < 0 && source) { position = text.indexOf(source.replace(/^src\//, '../src/')); kind = 'MODULE_IMPORT_ONLY'; }
    if (position >= 0) candidates.push({ file, line: text.slice(0, position).split('\n').length, kind });
  }
  return { candidates, status: candidates.length ? 'CANDIDATE_REFERENCES_NOT_VERIFIED' : 'NO_CANDIDATE_REFERENCE_FOUND', mandatoryCaseVerification: 'NOT_RUN' };
}

function trackedFiles(root) { return childProcess.execFileSync('git', ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), '-C', root, 'ls-files', '-z']).toString('utf8').split('\0').filter(Boolean); }
function digest(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function csv(rows, columns) {
  const quote = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
  return [columns.map(quote).join(','), ...rows.map(row => columns.map(column => quote(typeof row[column] === 'object' ? JSON.stringify(row[column]) : row[column])).join(','))].join('\n') + '\n';
}

function fileClass(file) {
  if (/^test\//.test(file)) return 'TEST';
  if (/^src\//.test(file)) return 'BACKEND';
  if (/^db\//.test(file)) return 'DATABASE';
  if (/^(?:scripts|infra|\.github)\//.test(file)) return 'OPERATIONS';
  if (/\.(?:html|css|js)$/.test(file)) return 'FRONTEND_OR_SHARED';
  return 'OTHER';
}

function indexFunctions(source, file) {
  let ast;
  try { ast = parse(source); }
  catch (scriptError) {
    try { ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }); }
    catch (error) { return { rows: [], error: error.message }; }
  }
  const rows = [];
  walk(ast, (node, ancestors) => {
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) return;
    const parent = ancestors.at(-1);
    const inferred = parent?.type === 'VariableDeclarator' ? parent.id?.name : parent?.type === 'Property' || parent?.type === 'MethodDefinition' ? (parent.key?.name || staticString(parent.key)) : null;
    rows.push({ file, name: node.id?.name || inferred || '<anonymous>', line: node.loc.start.line, endLine: node.loc.end.line, kind: node.type, async: node.async, contractVerification: 'NOT_RUN', manualReview: 'NOT_REVIEWED_BY_INDEX' });
  });
  return { rows, error: null };
}

function generate({ projectRoot, outputDirectory, dependencyRoot }) {
  projectRoot = path.resolve(projectRoot);
  outputDirectory = path.resolve(outputDirectory);
  const files = trackedFiles(projectRoot);
  const sha = childProcess.execFileSync('git', ['-c', 'safe.directory=' + projectRoot.replaceAll('\\', '/'), '-C', projectRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const status = childProcess.execFileSync('git', ['-c', 'safe.directory=' + projectRoot.replaceAll('\\', '/'), '-C', projectRoot, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' }).trimEnd();
  const gitIndex = childProcess.execFileSync('git', ['-c', 'safe.directory=' + projectRoot.replaceAll('\\', '/'), '-C', projectRoot, 'ls-files', '--stage', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  const indexBlobs = new Map(gitIndex.map(entry => { const [metadata, file] = entry.split('\t'); return [file, metadata.split(' ')[1]]; }));
  const functions = [], functionParseErrors = [];
  const fileRows = files.map(file => {
    const bytes = fs.readFileSync(path.join(projectRoot, file));
    if (/\.(?:js|cjs|mjs)$/.test(file)) {
      const indexed = indexFunctions(bytes.toString('utf8'), file);
      functions.push(...indexed.rows);
      if (indexed.error) functionParseErrors.push({ file, error: indexed.error });
    }
    return { file, classification: fileClass(file), bytes: bytes.length, gitIndexBlob: indexBlobs.get(file), workingSha256: digest(bytes), manualReview: 'NOT_REVIEWED_BY_INDEX', testContractVerification: 'NOT_RUN' };
  });
  const tests = new Map(files.filter(file => /^test\/.+\.(?:js|cjs)$/.test(file)).map(file => [file, fs.readFileSync(path.join(projectRoot, file), 'utf8')]));
  const express = inventoryExpress(projectRoot, dependencyRoot);
  const rawFile = 'infra/mi6/admin/server.js', rawSource = fs.readFileSync(path.join(projectRoot, rawFile), 'utf8');
  const raw = extractRawAdmin(rawSource);
  const workers = [], timers = [], parseErrors = [];
  for (const file of files.filter(file => (file.startsWith('src/') || file === rawFile) && /\.(?:js|cjs)$/.test(file))) {
    try { const extracted = extractTimersAndWorkers(fs.readFileSync(path.join(projectRoot, file), 'utf8'), file); workers.push(...extracted.workers); timers.push(...extracted.timers); }
    catch (error) { parseErrors.push({ file, error: error.message }); }
  }
  const cron = files.filter(file => file.includes('/cron/')).flatMap(file => parseCron(fs.readFileSync(path.join(projectRoot, file), 'utf8'), file));
  const upstart = files.filter(file => file.endsWith('.conf') && (file.startsWith('scripts/') || file.startsWith('infra/'))).flatMap(file => fs.readFileSync(path.join(projectRoot, file), 'utf8').split(/\r?\n/).flatMap((line, index) => /^\s*(?:exec|script|pre-start|post-start|pre-stop|post-stop)\b/.test(line) ? [{ file, line: index + 1, declaration: line.trim(), verification: 'NOT_RUN' }] : []));
  const mappedExpress = express.routes.map((route, index) => ({ id: 'EXP-' + String(index + 1).padStart(4, '0'), ...route, tests: candidateTestRefs(route, tests) }));
  const result = { schemaVersion: 1, commit: sha, generatedAtUTC: new Date().toISOString(), workingTreeStatus: status.split('\n').filter(Boolean), toolVersions: { node: process.version, acorn: acorn.version }, scope: { files: files.length, sourceSnapshot: 'tracked Git index blobs plus current working-byte SHA256; untracked status is listed separately and not silently added to the denominator', contractVerification: 'NOT_RUN', ownerApproval: 'NOT_OBTAINED', statement: 'Discovery never constitutes test PASS or manual review. Express configuration branches, rewrite aliases and conditional dispatch may need separate approved cases.' }, counts: { trackedFiles: files.length, functionDeclarationsAndExpressions: functions.length, functionAstParseErrors: functionParseErrors.length, expressMethodPathRegistrations: mappedExpress.length, expressApiMethodPathRegistrations: mappedExpress.filter(row => row.path.startsWith('/api/')).length, rawRouteTable: raw.registered.length, rawDirectDispatch: raw.direct.length, websocketHandlers: raw.websocket.length, workerStartCalls: workers.length, timers: timers.length, cronDeclarations: cron.length, upstartDeclarations: upstart.length, unresolvedRawRegistrations: raw.unresolved.length, astParseErrors: parseErrors.length }, files: fileRows, functions, functionParseErrors, express: { ...express, routes: mappedExpress }, rawAdmin: { source: rawFile, sourceSha256: digest(rawSource), ...raw }, workers, timers, cron, upstart, parseErrors };
  fs.mkdirSync(outputDirectory, { recursive: true });
  fs.writeFileSync(path.join(outputDirectory, 'inventory.json'), JSON.stringify(result, null, 2) + '\n');
  fs.writeFileSync(path.join(outputDirectory, 'files.csv'), csv(fileRows, ['file', 'classification', 'bytes', 'gitIndexBlob', 'workingSha256', 'manualReview', 'testContractVerification']));
  fs.writeFileSync(path.join(outputDirectory, 'functions.csv'), csv(functions, ['file', 'name', 'line', 'endLine', 'kind', 'async', 'contractVerification', 'manualReview']));
  fs.writeFileSync(path.join(outputDirectory, 'express-routes.csv'), csv(mappedExpress.map(row => ({ ...row, candidateTests: row.tests.candidates, mandatoryCaseVerification: row.tests.mandatoryCaseVerification })), ['id', 'method', 'path', 'origin', 'inheritedMiddlewareFrames', 'precedingMiddlewareScopes', 'routeHandlers', 'candidateTests', 'mandatoryCaseVerification']));
  fs.writeFileSync(path.join(outputDirectory, 'raw-admin-routes.csv'), csv([...raw.registered, ...raw.direct, ...raw.websocket], ['method', 'path', 'pathPrefixes', 'line', 'registration', 'methodEvidence', 'verification']));
  fs.writeFileSync(path.join(outputDirectory, 'workers.csv'), csv(workers, ['file', 'line', 'starter', 'module', 'startupDelayExpression', 'configurationGuard', 'verification']));
  return result;
}

if (require.main === module) {
  const args = Object.fromEntries(process.argv.slice(2).reduce((rows, value, index, values) => index % 2 ? rows : [...rows, [value.replace(/^--/, ''), values[index + 1]]], []));
  if (!args.root || !args.out) throw new Error('Usage: node inventory.cjs --root REPO --out EVIDENCE [--dependencies LOCKED_INSTALL_ROOT]');
  const result = generate({ projectRoot: args.root, outputDirectory: args.out, dependencyRoot: args.dependencies ? path.resolve(args.dependencies) : undefined });
  console.log(JSON.stringify({ commit: result.commit, ...result.counts, contractVerification: 'NOT_RUN' }));
}
module.exports = { parse, walk, extractRawAdmin, extractTimersAndWorkers, parseCron, inventoryExpress, candidateTestRefs, indexFunctions, csv, generate };
