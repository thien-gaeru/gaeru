const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { detectWarrantySpam, SPAM_SQL_PREDICATE } = require('../src/warranty-spam');

const valid = { status: 'pending', automatic: false, contact_name: 'Đỗ Ý', contact_phone: '0901234567', external_order_number: 'VN-WARRANTY-91', serial: 'K9-SERIAL-91', contact_email: 'buyer@gmail.com', claimed_purchase_date: '2026-01-01' };
const cases = [
  ['Vietnamese letters without ASCII', {}, false],
  ['decomposed Vietnamese', { contact_name: 'Đỗ Ý' }, false],
  ['Unicode whitespace', { contact_name: '\u00a0Đỗ Ý\u2007' }, false],
  ['Chinese name', { contact_name: '李 明' }, false],
  ['Arabic name', { contact_name: 'علي عمر' }, false],
  ['Greek name', { contact_name: 'Νίκος' }, false],
  ['astral Unicode letter', { contact_name: '𐐀𐐁' }, false],
  ['digits only', { contact_name: '123456' }, true],
  ['symbols only', { contact_name: '😀 !!!' }, true],
  ['one Unicode letter', { contact_name: 'Ý' }, true],
  ['missing contact name', { contact_name: null }, true],
  ['ASCII dummy tokens', { contact_name: 'test asdf spam' }, true],
  ['legitimate name containing Test surname', { contact_name: 'John Test' }, false],
  ['repeated normalized letter', { contact_name: 'ĐĐĐĐĐ' }, true],
  ['repeated mixed-case Vietnamese letter', { contact_name: 'ĐđĐđĐ' }, true],
  ['repeated mixed-case astral letter', { contact_name: '𐐀𐐨𐐀𐐨𐐀' }, true],
  ['international phone', { contact_phone: '+84 901 234 567' }, false],
  ['phone digits repeat', { contact_phone: '0999999999' }, true],
  ['phone blacklist', { contact_phone: '0123456788' }, true],
  ['missing phone', { contact_phone: null }, true],
  ['invalid supplied automatic phone', { automatic: true, contact_phone: '12' }, true],
  ['automatic missing contact fields', { automatic: true, contact_name: null, contact_phone: null }, false],
  ['dummy compact external order', { external_order_number: ' T E S T-12 ' }, true],
  ['dummy compact serial', { serial: 'ASDF-12' }, true],
  ['disposable mailbox', { contact_email: 'buyer@tempmail.com' }, true],
  ['disposable domain substring', { contact_email: 'buyer@my-disposable-mail.org' }, true],
  ['dummy email prefix', { contact_email: 'asdf@gmail.com' }, true],
  ['old claimed date', { claimed_purchase_date: '2019-12-31' }, true],
  ['future claimed date', { claimed_purchase_date: '2199-01-01' }, true],
  ['rejected due to spam', { status: 'rejected', reason: 'Thông tin giả mạo' }, true],
  ['rejected due to fake information', { status: 'rejected', reason: 'Thông tin ảo' }, true],
  ['rejected reason word boundary includes Unicode numbers', { status: 'rejected', reason: 'Mã rác١ không thuộc chính sách' }, false],
  ['rejected for policy eligibility', { status: 'rejected', reason: 'Sản phẩm hết thời hạn bảo hành' }, false],
  ['active record is exempt', { status: 'active', contact_phone: '123', contact_name: 'spam', serial: 'fake' }, false]
];

test('Vietnamese and international letters are not treated as symbols', () => {
  for (const [name, patch, expected] of cases) assert.equal(detectWarrantySpam({ ...valid, ...patch }).isSpam, expected, name);
  assert.equal(detectWarrantySpam({ ...valid, contact_name: null, customerName: 'Fallback customer' }).isSpam, true, 'raw missing contact must not be hidden by joined display-name fallback');
});

test('SQL pagination predicate and per-row JS classifier agree for every rule and Unicode input', async t => {
  const db = await PGlite.create(); t.after(() => db.close());
  const entries = cases.map(([label, patch]) => ({ label, ...valid, ...patch }));
  const result = await db.query(`SELECT w.*, w.claimed_purchase_date::text AS "claimedPurchaseDate", ${SPAM_SQL_PREDICATE} AS "sqlSpam"
    FROM jsonb_to_recordset($1::jsonb) AS w(label text,status text,automatic boolean,contact_name text,contact_phone text,external_order_number text,serial text,contact_email text,claimed_purchase_date date,reason text)`, [JSON.stringify(entries)]);
  for (const row of result.rows) {
    const expected = cases.find(([label]) => label === row.label)[2];
    assert.equal(row.sqlSpam, expected, row.label + ': SQL');
    assert.equal(detectWarrantySpam(row).isSpam, expected, row.label + ': JS');
  }
  assert.equal(result.rows.filter(row => row.sqlSpam).length, cases.filter(([, , expected]) => expected).length);
});
