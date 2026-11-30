'use strict';
// Best-effort Node TCP guard only, not an OS firewall or general network jail.
// Test-process boundary only: never loaded by production entry points.
const net = require('node:net');
const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = first && typeof first === 'object'
    ? first.host ?? first.hostname
    : typeof args[1] === 'string' ? args[1] : null;
  if (host && !['127.0.0.1', '::1', 'localhost', '0.0.0.0', '::'].includes(host)) {
    throw Object.assign(Error('STRICT_TEST_NETWORK_BLOCKED: non-loopback socket'), { code: 'STRICT_TEST_NETWORK_BLOCKED' });
  }
  return original.apply(this, args);
};
