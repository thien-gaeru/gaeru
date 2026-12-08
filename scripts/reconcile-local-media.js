'use strict';

const {parseArgs} = require('node:util');
const {createPool} = require('../src/db');
const {auditMediaStorage} = require('../src/media-storage-audit');
const {reconcileLocalMedia} = require('../src/media-reconciliation');

const usage = 'Usage: npm run media:reconcile -- [--apply --expect-database <fingerprint> --expect-volume <fingerprint>]';
const fingerprint = /^[0-9a-f]{32}$/;

async function main() {
  const {values:args} = parseArgs({options:{
    help:{type:'boolean'}, apply:{type:'boolean'},
    'expect-database':{type:'string'}, 'expect-volume':{type:'string'}
  }});
  if (args.help) {
    console.log(usage);
    return;
  }
  if (!process.env.DATABASE_URL || !process.env.MEDIA_ROOT) {
    process.exitCode=1;
    console.error('Set DATABASE_URL and MEDIA_ROOT in the process environment.');
    return;
  }
  const options={apply:args.apply===true,expectedDatabase:args['expect-database'],expectedVolume:args['expect-volume']};
  if (options.apply && (!fingerprint.test(options.expectedDatabase||'') || !fingerprint.test(options.expectedVolume||''))) {
    process.exitCode=1;
    console.error(usage);
    return;
  }
  const url=new URL(process.env.DATABASE_URL);
  options.databaseEndpoint=[url.searchParams.get('host') || url.hostname,url.searchParams.get('port') || url.port];
  const pool=createPool({
    ...process.env,
    PG_MAX_CONNECTIONS:'1',
    // Hashing a large local file can outlast the web workload's idle timeout.
    PG_IDLE_IN_TRANSACTION_TIMEOUT_MS:process.env.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS || '300000'
  });
  try {
    const result=await reconcileLocalMedia(pool,options);
    console.log(JSON.stringify(result));
    if (result.state==='needs_review') process.exitCode=2;
    if (options.apply) {
      const {state, legacyReferences, failedChecks}=await auditMediaStorage(pool);
      console.log(JSON.stringify({postApplyAudit:{state,legacyReferences,failedChecks}}));
      if (state!=='verified') process.exitCode=2;
    }
  } finally {
    await pool.end();
  }
}

main().catch(error=>{
  const code=typeof error?.code==='string' && /^[A-Z0-9_]{2,60}$/.test(error.code) ? error.code : 'MEDIA_RECONCILIATION_FAILED';
  console.error(JSON.stringify({state:'failed',code}));
  process.exitCode=1;
});
