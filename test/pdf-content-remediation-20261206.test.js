'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {PGlite} = require('@electric-sql/pglite');
const snapshot = require('./fixtures/pdf-content-20261206.json');
const migration = fs.readFileSync(path.join(__dirname,'../db/pdf-content-remediation-20261206.sql'),'utf8');

test('verified published content is corrected once without replacing authored or unrelated content', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE news_posts(id serial PRIMARY KEY,slug text UNIQUE,title text,excerpt text,body text,status text,version integer DEFAULT 1,updated_at timestamptz DEFAULT '2026-11-05');
    CREATE TABLE products(slug text PRIMARY KEY,card_summary text,description text,edit_version integer DEFAULT 1,updated_at timestamptz DEFAULT '2026-11-05');
    CREATE TABLE observed_updates(table_name text,slug text);
    CREATE FUNCTION observe_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO observed_updates VALUES(TG_TABLE_NAME,NEW.slug); RETURN NEW; END $$;
    CREATE TRIGGER observe_news AFTER UPDATE ON news_posts FOR EACH ROW EXECUTE FUNCTION observe_update();
    CREATE TRIGGER observe_products AFTER UPDATE ON products FOR EACH ROW EXECUTE FUNCTION observe_update();
  `);
  const authorNote = '\n\nGhi chú riêng của biên tập viên: giữ nguyên đoạn bổ sung này.';
  for (const p of snapshot.news) await db.query('INSERT INTO news_posts(slug,title,excerpt,body,status) VALUES($1,$2,$3,$4,\'published\')',[p.slug,p.title,p.excerpt,p.body+authorNote]);
  for (const p of snapshot.products) await db.query('INSERT INTO products(slug,card_summary,description) VALUES($1,$2,$3)',[p.slug,p.cardSummary,p.description]);
  const unrelated = snapshot.news[0];
  await db.query('INSERT INTO news_posts(slug,title,excerpt,body,status) VALUES($1,$2,$3,$4,\'published\')',['unrelated-author-article',unrelated.title,unrelated.excerpt,unrelated.body]);
  const untouchedBefore = (await db.query("SELECT * FROM news_posts WHERE slug IN ('unrelated-author-article','tap-am-la-gi-phan-biet-tieng-on-moi-truong-khi-thu-am') ORDER BY slug")).rows;
  await db.exec(migration);
  const posts = (await db.query('SELECT * FROM news_posts ORDER BY slug')).rows;
  const bySlug = Object.fromEntries(posts.map(p => [p.slug,p]));
  const noise = bySlug['micro-loc-duoc-bao-nhieu-phan-tram-tap-am-thuc-te'];
  assert.doesNotMatch(noise.title+' '+noise.excerpt+' '+noise.body,/85%|92%|ngưỡng vàng|Bảo toàn 100%|đo đạc chính xác trong phòng thí nghiệm/);
  assert.match(noise.body,/chưa có báo cáo đo kiểm kèm phương pháp/);
  const three = bySlug['cam-nang-3-lop-chong-on-thu-am-hoan-hao'];
  assert.doesNotMatch(three.body,/70%|15% - 22%|DSP 32-bit|giữ nguyên 100%/);
  const gimbal = bySlug['ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma'];
  assert.match(gimbal.body,/không phải hướng dẫn áp dụng chung cho GAERU P01 hay P185/);
  assert.match(gimbal.body,/Không xem hai sản phẩm này là gimbal chống rung khi đi bộ hoặc chạy/);
  assert.doesNotMatch(gimbal.body,/như GAERU P01 hay gậy gimbal P185|Dòng gimbal GAERU P01/);
  const redirects = [
    ['ky-nang-su-dung-micro-cai-ao-khong-day-quay-video','gaeru-k9-chon-dung-ket-noi','gaeru-k9-chon-cong-ket-noi-va-bo-mic'],
    ['ky-nang-su-dung-gimbal-chong-rung-quay-video-muot-ma','gaeru-p01-chon-dung-khung-hinh','gaeru-p01-quay-mot-minh-giu-khung-hinh'],
    ['ky-nang-setup-anh-sang-quay-video-livestream-chuyen-nghiep','bi-quyet-livestream-tiktok-nghin-mat-xem','ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien'],
    ['ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am','gaeru-m3-khong-gian-thu-am','gaeru-m3-bo-thu-am-gon-cho-vlog']
  ];
  for (const [slug,oldTarget,newTarget] of redirects) {
    assert.ok(!bySlug[slug].body.includes('/tin-tuc/'+oldTarget));
    assert.ok(bySlug[slug].body.includes('/tin-tuc/'+newTarget));
  }
  for (const p of snapshot.news) assert.ok(bySlug[p.slug].body.endsWith(authorNote));
  const untouchedAfter = (await db.query("SELECT * FROM news_posts WHERE slug IN ('unrelated-author-article','tap-am-la-gi-phan-biet-tieng-on-moi-truong-khi-thu-am') ORDER BY slug")).rows;
  assert.deepEqual(untouchedAfter,untouchedBefore);
  const products = (await db.query('SELECT * FROM products ORDER BY slug')).rows;
  assert.match(products.find(p=>p.slug==='gaeru-m3').card_summary,/luân phiên hai bộ phát và kết hợp hộp sạc/);
  assert.match(products.find(p=>p.slug==='dau-chuyen-doi-micro-gaeru').description,/không thuộc chương trình bảo hành 12 tháng/);
  assert.equal((await db.query('SELECT * FROM observed_updates')).rows.length,8);
  assert.ok(posts.filter(p=>p.version===2).length===6);
  await db.exec('TRUNCATE observed_updates');
  await db.exec(migration);
  assert.equal((await db.query('SELECT * FROM observed_updates')).rows.length,0);
  assert.deepEqual((await db.query('SELECT * FROM news_posts ORDER BY slug')).rows,posts);
  assert.deepEqual((await db.query('SELECT * FROM products ORDER BY slug')).rows,products);
});

test('unpublished articles and independently edited product claims remain untouched', async t => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`CREATE TABLE news_posts(id serial PRIMARY KEY,slug text,title text,excerpt text,body text,status text,version integer DEFAULT 1,updated_at timestamptz DEFAULT '2026-11-05'); CREATE TABLE products(slug text,card_summary text,description text,edit_version integer DEFAULT 1,updated_at timestamptz DEFAULT '2026-11-05');`);
  const p = snapshot.news[0];
  await db.query("INSERT INTO news_posts(slug,title,excerpt,body,status) VALUES($1,$2,$3,$4,'draft')",[p.slug,p.title,p.excerpt,p.body]);
  await db.query('INSERT INTO products(slug,card_summary,description) VALUES($1,$2,$3)',['gaeru-m3','Tóm tắt do biên tập viên đã xác minh riêng','Nội dung riêng']);
  const before = await db.query('SELECT * FROM news_posts');
  await db.exec(migration);
  assert.deepEqual((await db.query('SELECT * FROM news_posts')).rows,before.rows);
  assert.equal((await db.query('SELECT edit_version FROM products')).rows[0].edit_version,1);
});

test('podcast and livestream upgrade corrects published copy once and retains editorial edits', async t => {
  const {createLocalPool} = require('../src/local-server');
  const {migrateDatabase,MIGRATION_FILES} = require('../src/migrate');
  const file = 'news-podcast-livestream-corrections-20261208.sql';
  const pool = await createLocalPool();
  t.after(() => pool.end());
  const podcast = 'ky-nang-thu-am-micro-phong-thu-podcast-chong-tap-am';
  const livestream = 'ky-thuat-livestream-tiktok-shop-am-thanh-nguon-dien';
  const readPosts = async () => (await pool.query(
    'SELECT slug, excerpt, body, version, updated_at FROM news_posts WHERE slug IN ($1,$2) ORDER BY slug',
    [podcast,livestream])).rows;
  await migrateDatabase(pool,{migrationFiles:MIGRATION_FILES.filter(name=>name!==file)});
  // Restore the pre-edit fixture explicitly because new installations now seed corrected copy.
  const historical = fs.readFileSync(path.join(__dirname,'../db',file),'utf8');
  const fragments = [...historical.matchAll(/\(\$copy\$(.*?)\$copy\$, \$copy\$(body|excerpt)\$copy\$, \$copy\$([\s\S]*?)\$copy\$, \$copy\$([\s\S]*?)\$copy\$\)/g)];
  for (const slug of [podcast, livestream]) {
    const body = fragments.filter(item => item[1]===slug && item[2]==='body').map(item => item[3]).join('\n\n');
    const excerpt = fragments.find(item => item[1]===slug && item[2]==='excerpt')?.[3];
    await pool.query('UPDATE news_posts SET body=$2,excerpt=coalesce($3,excerpt) WHERE slug=$1',[slug,body,excerpt||null]);
  }
  const old = await readPosts();
  assert.match(old.find(row=>row.slug===podcast).body,/GAERU M3 Condenser/);
  assert.match(old.find(row=>row.slug===livestream).excerpt,/100%/);
  const note='Ghi chú riêng của biên tập viên.';
  await pool.query("UPDATE news_posts SET body=body || chr(10) || $1 WHERE slug=$2",[note,podcast]);
  await migrateDatabase(pool);
  const fixed = await readPosts();
  const podcastArticle = fixed.find(row=>row.slug===podcast);
  const livestreamArticle = fixed.find(row=>row.slug===livestream);
  assert.match(podcastArticle.body,/GAERU M3 là micro không dây cài áo thu đa hướng 360°/);
  assert.doesNotMatch(podcastArticle.body,/M3 Condenser|như GAERU M3 đều ứng dụng hướng thu Cardioid/);
  assert.ok(podcastArticle.body.endsWith(note));
  assert.doesNotMatch(livestreamArticle.excerpt+livestreamArticle.body,/100%/);
  assert.match(livestreamArticle.body,/đúng điện thoại, cáp và củ sạc/);
  assert.equal(podcastArticle.version,old.find(row=>row.slug===podcast).version+1);
  assert.equal(livestreamArticle.version,old.find(row=>row.slug===livestream).version+1);
  await pool.query(fs.readFileSync(path.join(__dirname,'../db',file),'utf8'));
  assert.deepEqual(await readPosts(),fixed);
});
