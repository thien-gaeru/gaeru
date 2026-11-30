'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBearerToken } = require('../src/lib/bearer-token');
// Independent character-walking oracle, with no production regular expression.
function reference(value) {
  const raw = String(value || '');
  if ([...raw].some(c => ['\r', '\n', '\u2028', '\u2029'].includes(c))) return '';
  const field = raw.trim();
  if (field.slice(0, 6).toLowerCase() !== 'bearer' || !field[6] || field[6].trim() !== '') return '';
  let start = 6;
  while (start < field.length && field[start].trim() === '') start++;
  return field.slice(start).trim();
}
test('Bearer field boundaries preserve valid tokens and reject line-broken/missing schemes', () => {
  for (const [input, expected] of [
    [null, ''], ['', ''], ['Bearer', ''], ['Bearer   ', ''], ['Basic abc', ''], ['Bearerabc', ''],
    ['prefix Bearer abc', ''], ['Basic Bearer abc', ''], ['xBearer abc', ''],
    [' Bearer abc.def-_~+/=  ', 'abc.def-_~+/='], ['bEaReR\t abc', 'abc'],
    ['Bearer ab cd', 'ab cd'], ['Bearer a\nb', ''], ['Bearer a\rb', ''], ['Bearer a\u2028b', ''], ['Bearer a\u2029b', ''], ['Bearer abc\n', ''], ['\rBearer abc', '']
  ]) {
    let actual;
    assert.doesNotThrow(() => { actual = parseBearerToken(input); }, JSON.stringify(input));
    assert.equal(actual, expected, JSON.stringify(input));
  }
});
test('10000 deterministic parser cases match an independent model without malformed-field backtracking', t => {
  const counts = { valid: 0, missingScheme: 0, empty: 0, malformed: 0 };
  for (let seed = 1; seed <= 10000; seed++) {
    const token = 'synthetic-' + seed.toString(36) + '.AB_-=';
    const spaces = [' ', '\t', '\u00a0', '\ufeff'][Math.floor(seed / 4) % 4].repeat(1 + seed % 128);
    let field;
    switch (seed % 4) {
      case 0: field = 'bEaReR' + spaces + token; counts.valid++; break;
      case 1: field = 'Basic' + spaces + token; counts.missingScheme++; break;
      case 2: field = 'Bearer' + spaces; counts.empty++; break;
      case 3: field = 'Bearer' + spaces + token + '\nreject'; counts.malformed++; break;
    }
    assert.equal(parseBearerToken(field), reference(field), 'seed=' + seed);
  }
  assert.deepEqual(counts, { valid: 2500, missingScheme: 2500, empty: 2500, malformed: 2500 });
  // A deterministic large adversarial case is an execution check, not an SLO.
  assert.equal(parseBearerToken('Bearer' + ' '.repeat(1000000) + 'a\nb'), '');
  t.diagnostic('Seeds1..10000; four input classes2500 each; independent character oracle; no external services or wall-clock pass threshold.');
});
