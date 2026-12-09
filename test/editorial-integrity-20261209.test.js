'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLocalPool } = require('../src/local-server');
const { migrateDatabase, MIGRATION_FILES } = require('../src/migrate');
const { articles, comparePublishedContent } = require('../scripts/publish-10-new-articles');

const seed = 'noise-reduction-guides-20261105.sql';
const repair = 'editorial-integrity-20261209.sql';
const slug = 'setup-goc-quay-livestream-tai-nha-duoi-1-trieu';
const db = file => fs.readFileSync(path.join(__dirname, '..', 'db', file), 'utf8');

test('editorial CLI previews without files or a database connection even with DATABASE_URL set', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gaeru-editorial-preview-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(__dirname, '..', 'scripts', 'publish-10-new-articles.js');
  const output = execFileSync(process.execPath, [script], { cwd, encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: 'postgresql://127.0.0.1:1/default-command-must-not-connect' } });
  assert.equal(JSON.parse(output).mode, 'dry-run');
  assert.equal(JSON.parse(output).drafts.length, 10);
  assert.deepEqual(fs.readdirSync(cwd), []);
  assert.doesNotMatch(JSON.stringify(articles), /Tản sáng bằng giấy nến|4 chân|vừa sạc vừa live cả ngày|dùng thử 7 ngày|luôn ổn định 100%|miễn phí ship 2 chiều/i);
});

test('editorial comparison checks text and exact cover content, and preserves the publication status', () => {
  const record = { slug: 'gaeru-one', title: 'Title', excerpt: 'Excerpt', body: 'Body', coverId: 'id',
    imageAlt: 'Alt', coverMime: 'image/webp', coverSha256: 'expected' };
  const expected = [record, { ...record, slug: 'gaeru-two' }, { ...record, slug: 'gaeru-missing' }];
  const rows = [{ ...record, status: 'draft' },
    { ...expected[1], body: 'Author revision', coverSha256: 'other', status: 'published' }];
  const result = comparePublishedContent(expected, rows);
  assert.deepEqual(result.map(item => item.result), ['matches', 'differs', 'missing-post']);
  assert.equal(result[0].publicationStatus, 'draft');
  assert.deepEqual(result[1].differentFields, ['body', 'coverSha256']);
});

test('editorial migration corrects historical snippets and only replaces original covers', async t => {
  const pool = await createLocalPool();
  t.after(() => pool.end());
  await migrateDatabase(pool, { migrationFiles: MIGRATION_FILES.filter(file => file !== repair) });
  const note = '\n\nGhi chú riêng từ biên tập.';
  const read = async () => (await pool.query('SELECT * FROM news_posts WHERE slug=$1', [slug])).rows[0];
  const former = await read();
  await pool.query('UPDATE news_posts SET body=body||$2,title=$3 WHERE slug=$1', [slug, note, 'Tiêu đề riêng']);
  await migrateDatabase(pool);
  const fixed = await read();
  assert.equal(fixed.title, 'Tiêu đề riêng');
  assert.ok(fixed.body.endsWith(note));
  assert.match(fixed.body, /bộ tản sáng tương thích/);
  assert.doesNotMatch(fixed.body, /dán một tờ giấy nến|không bao giờ sập nguồn/);
  assert.notEqual(fixed.cover_id, former.cover_id);
  assert.equal(fixed.status, former.status);
  assert.equal(fixed.published_at.toISOString(), former.published_at.toISOString());
  await pool.query(db(repair));
  assert.deepEqual(await read(), fixed);
});

test('noise seed replay leaves editorial status, body, date and image bytes untouched', async t => {
  const pool = await createLocalPool();
  t.after(() => pool.end());
  await migrateDatabase(pool, { migrationFiles: MIGRATION_FILES.filter(file => file !== repair) });
  const target = 'cong-nghe-chip-dsp-ai-enc-khu-tieng-on-micro';
  await pool.query("UPDATE news_posts SET body='Bản riêng',status='draft',published_at=NULL WHERE slug=$1", [target]);
  await pool.query("UPDATE news_images SET content=decode('1234','hex') WHERE id=(SELECT cover_id FROM news_posts WHERE slug=$1)", [target]);
  const read = async () => (await pool.query('SELECT p.*,i.content FROM news_posts p JOIN news_images i ON i.id=p.cover_id WHERE p.slug=$1', [target])).rows[0];
  const before = await read();
  await pool.query(db(seed));
  assert.deepEqual(await read(), before);
  await migrateDatabase(pool);
  assert.deepEqual(await read(), before);
});
