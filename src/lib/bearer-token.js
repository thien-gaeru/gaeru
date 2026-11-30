'use strict';

// Parse an HTTP field in linear passes. A greedy whitespace prefix followed by
// an overlapping greedy token and end anchor can backtrack on malformed input.
function parseBearerToken(value) {
  const raw = String(value || '');
  if (/[\r\n\u2028\u2029]/.test(raw)) return '';
  const header = raw.trim();
  const prefix = /^Bearer\s+/i.exec(header);
  return prefix ? header.slice(prefix[0].length).trim() : '';
}

module.exports = { parseBearerToken };
