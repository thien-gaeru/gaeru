const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { parseArgs } = require('node:util');
const { Client } = require('pg');
const { appendAudit } = require('../src/audit');
const plan = require('../content/product-stories.json');

async function update(client, { apply = false, imageOnly = false, expected, backupFile } = {}) {
  if (apply && (!/^[a-f0-9]{64}$/.test(expected || '') || !backupFile)) {
    throw Error('Apply requires the preview fingerprint and a new backup path');
  }
  await client.query(apply ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    if (apply) {
      await client.query("SET LOCAL lock_timeout='5s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('gaeru:product-stories-20261025'))");
    }
    const { rows: [target] } = await client.query('SELECT current_database() AS name, inet_server_addr()::text AS address, inet_server_port() AS port');
    const { rows: before } = await client.query(`SELECT p.*,m.gallery,m.option_groups,m.description_media
      FROM products p JOIN product_presentations m ON m.product_id=p.id
      WHERE p.slug=ANY($1) ORDER BY p.slug${apply ? ' FOR UPDATE OF p,m' : ''}`, [plan.map(item => item.slug)]);
    if (before.length !== plan.length) throw Error('Expected all products in the editorial plan');
    const fingerprint = createHash('sha256').update(JSON.stringify({ target, imageOnly, before, plan })).digest('hex');
    if (apply && fingerprint !== expected) throw Error('Product data or target changed since preview');

    const changes = [];
    for (const item of plan) {
      if (imageOnly && item.slug !== 'gaeru-g1-ultra') continue;
      const old = before.find(row => row.slug === item.slug);
      if (!old.active || old.deleted_at) throw Error('Product is not published');
      if (!imageOnly && old.description !== item.description && old.description !== item.expectedDescription) {
        throw Error('Description has changed; review before replacing');
      }
      const previousMedia = old.description_media || [];
      if (!imageOnly && previousMedia.length && !isDeepStrictEqual(previousMedia, item.descriptionMedia) &&
        !(old.description === item.expectedDescription && isDeepStrictEqual(previousMedia, item.expectedDescriptionMedia))) {
        throw Error('Description media changed; review first');
      }
      const urls = [item.imageUrl, ...(!imageOnly ? item.descriptionMedia.map(media => media.url) : [])];
      for (const url of urls) {
        if (url.startsWith('/api/catalog-images/') && !(await client.query('SELECT id FROM catalog_images WHERE id=$1', [url.split('/').at(-1)])).rowCount) {
          throw Error('Missing image');
        }
      }
      const gallery = old.gallery || [];
      const after = { imageUrl: item.imageUrl, imageAlt: item.imageAlt, gallery: [item.imageUrl, ...gallery.filter(url => url !== item.imageUrl)] };
      const previous = { imageUrl: old.image_url, imageAlt: old.image_alt, gallery };
      if (!imageOnly) {
        Object.assign(after, { description: item.description, descriptionMedia: item.descriptionMedia });
        Object.assign(previous, { description: old.description, descriptionMedia: previousMedia });
      }
      if (!isDeepStrictEqual(previous, after)) changes.push({ id: old.id, slug: item.slug, previous, after });
    }

    if (apply && changes.length) {
      fs.writeFileSync(backupFile, JSON.stringify({ kind: 'before-apply', fingerprint, products: before }, null, 2), { flag: 'wx', mode: 0o600 });
      for (const { id, previous, after } of changes) {
        await client.query(`UPDATE products SET image_url=$2,image_alt=$3,updated_at=now(),edit_version=edit_version+1
          ${imageOnly ? '' : ',description=$4'} WHERE id=$1`, [id, after.imageUrl, after.imageAlt, ...(!imageOnly ? [after.description] : [])]);
        await client.query(`UPDATE product_presentations SET gallery=$2 ${imageOnly ? '' : ',description_media=$3'} WHERE product_id=$1`,
          [id, JSON.stringify(after.gallery), ...(!imageOnly ? [JSON.stringify(after.descriptionMedia)] : [])]);
        await appendAudit(client, { actor: { username: 'codex-product-story', role: 'system', source: 'system' },
          action: imageOnly ? 'catalog.main_image.update' : 'catalog.description.editorial', entityType: 'product', entityId: id, before: previous, after });
      }
    }
    await client.query('COMMIT');
    return { applied: apply, imageOnly, fingerprint, variantsUnchanged: true,
      changes: changes.map(({ slug, previous, after }) => ({ slug, previous, after })) };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

if (require.main === module) (async () => {
  require('dotenv').config({ quiet: true });
  const { values } = parseArgs({ options: { apply: { type: 'boolean' }, 'image-only': { type: 'boolean' }, expect: { type: 'string' } } });
  if (!process.env.DATABASE_URL) throw Error('DATABASE_URL is required');
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await client.connect();
    console.log(JSON.stringify(await update(client, { apply: values.apply, imageOnly: values['image-only'],
      expected: values.expect, backupFile: process.env.PRODUCT_STORY_BACKUP })));
  } finally {
    await client.end();
  }
})().catch(error => {
  console.error('Product update failed:', error.code || 'check target, preview fingerprint and backup path');
  process.exitCode = 1;
});

module.exports = { update };
