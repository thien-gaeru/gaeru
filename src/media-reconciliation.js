'use strict';

const {createHash} = require('node:crypto');
const {stat} = require('node:fs/promises');
const disk = require('./lib/filesystem-media');
const media = require('./lib/stored-media');
const {checkKey} = require('./lib/media-keys');
const {TABLES, verifyFile} = require('./media-storage-audit');

const LOCK = "hashtext('gaeru:media-reconciliation')";
const fields = [...TABLES.map(table => ({table, column:'content', backup:table})),
  {table:'shopping_chat_files', column:'original_content', backup:'shopping_chat_files.original_content'}];
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32);
const failure = code => Object.assign(new Error(code),{code});

async function volumeFingerprint() {
  const root = await disk.rootPath();
  const info = await stat(root,{bigint:true});
  return fingerprint([root,String(info.dev),String(info.ino),await disk.identity()]);
}

async function identifyDatabase(client,endpoint) {
  const {rows:[identity]} = await client.query(
    "SELECT datname, oid::text AS oid, inet_server_addr()::text AS server, current_setting('port') AS port FROM pg_database WHERE datname=current_database()"
  );
  return fingerprint([identity,endpoint]);
}

async function inTransaction(client, mode, work) {
  await client.query(mode === 'read-only' ? 'BEGIN READ ONLY' : 'BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(()=>{});
    throw error;
  }
}

async function inspect(client, original, lockManifest=false) {
  if (!original) return {status:'ambiguous'};
  const v1 = original.subarray(0,12).toString() === 'GAERU_S3_V1:';
  let metadata, source;
  try {
    metadata = v1 ? null : media.metadata(original);
    source = v1 ? original.subarray(12).toString('utf8') : metadata?.key;
    checkKey(source);
  } catch { return {status:'ambiguous'}; }

  const {rows:[manifest]} = await client.query(
    'SELECT target_key,byte_size,sha256 FROM media_filesystem_objects WHERE source_key=$1' + (lockManifest ? ' FOR SHARE' : ''), [source]
  );
  if (v1 && !manifest) return {status:'ambiguous'};
  const destination = manifest?.target_key ?? source;
  const size = metadata?.size ?? Number(manifest?.byte_size);
  const hash = metadata?.sha256 ?? manifest?.sha256;
  try {
    checkKey(destination);
    if (destination.split('/')[0] !== source.split('/')[0] ||
        (manifest && (Number(manifest.byte_size) !== size || manifest.sha256 !== hash))) {
      return {status:'ambiguous'};
    }
    // Use the reader's size and key rules before making a pointer eligible.
    const replacement = media.pointerFromStats(destination,size,hash);
    media.metadata(replacement);
    await verifyFile(disk,destination,size,hash);
    return {status:destination === source ? 'sameKey' : 'mappedKey',replacement};
  } catch (error) {
    if (['ENOENT','ENOTDIR'].includes(error.code)) return {status:'missing'};
    if (['EACCES','EPERM','EIO','ESTALE'].includes(error.code)) return {status:'unavailable'};
    if (['MEDIA_INTEGRITY_MISMATCH','MEDIA_FILE_INVALID','MEDIA_DIRECTORY_INVALID'].includes(error.message)
        || error.code === 'ELOOP') return {status:'corrupt'};
    if (error.code === 'MEDIA_KEY_INVALID' || error.message === 'Invalid media metadata') return {status:'ambiguous'};
    throw error;
  }
}

async function backupStatus(client, location, row, replacement, lock=false) {
  const {rows:[backup]} = await client.query(
    'SELECT previous_content,replacement_content FROM media_filesystem_reference_backups WHERE table_name=$1 AND row_id=$2' +
    (lock ? ' FOR SHARE' : ''),[location.backup,row.id]
  );
  if (!backup) return 'absent';
  return Buffer.from(backup.previous_content).equals(row.content) &&
    Buffer.from(backup.replacement_content).equals(replacement) ? 'matches' : 'conflict';
}

async function applyRow(client, location, row, replacement, checkVolume) {
  const {table,column} = location;
  const active = table==='shopping_chat_files' ? ' AND deleted_at IS NULL' : '';
  return inTransaction(client,'write',async()=>{
    await client.query("SET LOCAL lock_timeout = '5s'");
    const {rows:[current]} = await client.query(
      'SELECT CASE WHEN octet_length('+column+')<=2048 THEN '+column+' END AS content FROM '+table+' WHERE id=$1'+active+' FOR UPDATE',
      [row.id]
    );
    if (!current?.content || !Buffer.from(current.content).equals(row.content)) return 'changedRow';
    await checkVolume();
    const checked = await inspect(client,row.content,true);
    if (!checked.replacement) return checked.status;
    if (!checked.replacement.equals(replacement)) return 'changedRow';

    const backup = await backupStatus(client,location,row,replacement,true);
    if (backup === 'conflict') return 'backupConflict';
    if (backup === 'absent') {
      const inserted = await client.query(
        'INSERT INTO media_filesystem_reference_backups(table_name,row_id,previous_content,replacement_content) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [location.backup,row.id,row.content,replacement]
      );
      if (await backupStatus(client,location,row,replacement,true) !== 'matches') {
        if (inserted.rowCount) throw failure('MEDIA_BACKUP_VALIDATION_FAILED');
        return 'backupConflict';
      }
    }
    await checkVolume();
    const updated = await client.query('UPDATE '+table+' SET '+column+'=$2 WHERE id=$1',[row.id,replacement]);
    if (updated.rowCount!==1) throw failure('MEDIA_ROW_UPDATE_FAILED');
    return 'converted';
  });
}

async function scan(client,result,apply,checkVolume) {
  for (const location of fields) {
    const {table,column} = location;
    const active = table==='shopping_chat_files' ? ' AND deleted_at IS NULL' : '';
    let cursor=null;
    for (;;) {
      const {rows} = await client.query(
        'SELECT id, CASE WHEN octet_length('+column+')<=2048 THEN '+column+' END AS content FROM '+table+
        ' WHERE ($1::uuid IS NULL OR id>$1) AND substring('+column+' from 1 for 12) IN ($2,$3)'+active+' ORDER BY id LIMIT 20',
        [cursor,Buffer.from('GAERU_S3_V1:'),Buffer.from('GAERU_S3_V2:')]
      );
      if (!rows.length) break;
      await checkVolume();
      for (const row of rows) {
        cursor=row.id;
        result.legacy++;
        const original=row.content && Buffer.from(row.content);
        const plan=await inspect(client,original);
        if (!plan.replacement) {
          result[plan.status]++;
          continue;
        }
        row.content=original;
        if (await backupStatus(client,location,row,plan.replacement)==='conflict') {
          result.backupConflict++;
          continue;
        }
        result[plan.status]++;
        if (apply) result[await applyRow(client,location,row,plan.replacement,checkVolume)]++;
      }
    }
  }
  await checkVolume();
  result.failedChecks=result.missing+result.corrupt+result.ambiguous+result.unavailable+result.backupConflict+result.changedRow;
  result.state=result.failedChecks ? 'needs_review' : (!apply && result.legacy ? 'ready_to_apply' : 'verified');
  return result;
}

async function reconcileLocalMedia(pool,{apply=false,expectedDatabase,expectedVolume,databaseEndpoint}={}) {
  if (apply && (!expectedDatabase || !expectedVolume)) throw failure('MEDIA_EXPECTED_TARGET_REQUIRED');
  const client=await pool.connect();
  let locked=false, discard=false;
  try {
    if (apply) {
      const {rows:[lock]}=await client.query('SELECT pg_try_advisory_lock('+LOCK+') AS acquired');
      if (!lock?.acquired) throw failure('MEDIA_RECONCILIATION_BUSY');
      locked=true;
    }
    const run=async()=>{
      const target={database:await identifyDatabase(client,databaseEndpoint),volume:await volumeFingerprint()};
      if (apply && (expectedDatabase!==target.database || expectedVolume!==target.volume)) {
        throw failure('MEDIA_TARGET_MISMATCH');
      }
      const checkVolume=async()=>{
        if (await volumeFingerprint()!==target.volume) throw failure('MEDIA_VOLUME_CHANGED');
      };
      const result={mode:apply?'apply':'dry-run',target,legacy:0,sameKey:0,mappedKey:0,
        missing:0,corrupt:0,ambiguous:0,unavailable:0,backupConflict:0,changedRow:0,converted:0};
      return scan(client,result,apply,checkVolume);
    };
    return apply ? await run() : await inTransaction(client,'read-only',run);
  } finally {
    if (locked) {
      try { await client.query('SELECT pg_advisory_unlock('+LOCK+')'); }
      catch { discard=true; }
    }
    client.release(discard);
  }
}

module.exports={reconcileLocalMedia};
