try { require('node:module').enableCompileCache?.(); } catch (_) {}
if (typeof process.setMaxListeners === 'function') process.setMaxListeners(25);
let stopOrderEmail;let stopChatFileRetention;let stopTikTokAds;let stopMomoReconciliation;let stopCarrierWebhookInbox;
require("dotenv").config();
const path = require("node:path");
const expressSession = require("express-session");
const connectPgSimple = require("connect-pg-simple");
const { loadConfig } = require("./config");
const dbModule = require("./db");
const { createPool, inspectDatabaseTls } = dbModule;
const { createApp } = require("./app");
const { migrateDatabase } = require("./migrate");
const { verifyReleaseSchemaCompatibility } = require("./schema-contract");
const { setReady, setStartupError } = require("./lib/readiness-gate");

// Set readiness to false at the start of production server process
setReady(false);

const config = loadConfig();
const pool = createPool(config);
const isPrimaryWorkerSlot = !process.env.CLUSTER_WORKER || process.env.WORKER_INDEX === '0';
const PgSessionStore = connectPgSimple(expressSession);
const sessionStore = new PgSessionStore({
  pool,
  tableName: "user_sessions",
  createTableIfMissing: isPrimaryWorkerSlot,
  pruneSessionInterval: isPrimaryWorkerSlot ? 15 * 60 : false
});
// GAERU P2-02: Priority DB concurrency semaphore covering BOTH pool.query() and pool.connect()
const buildFallbackPriorityController = (targetPool, maxLow = 2) => {
  let activeHighOps = 0;
  let activeLowOps = 0;
  const lowWaitQueue = [];
  const pumpLowQueue = () => {
    while (activeHighOps === 0 && activeLowOps < maxLow && lowWaitQueue.length > 0) {
      activeLowOps++;
      const resume = lowWaitQueue.shift();
      resume();
    }
  };
  const acquireSlot = async (priority) => {
    if (priority === 'high') {
      activeHighOps++;
      let released = false;
      return () => { if (!released) { released = true; activeHighOps = Math.max(0, activeHighOps - 1); pumpLowQueue(); } };
    }
    if (activeHighOps > 0 || activeLowOps >= maxLow) {
      await new Promise(resolve => lowWaitQueue.push(resolve));
    } else {
      activeLowOps++;
    }
    let released = false;
    return () => { if (!released) { released = true; activeLowOps = Math.max(0, activeLowOps - 1); pumpLowQueue(); } };
  };
  const wrap = (priority) => {
    if (!targetPool || (typeof targetPool.query !== 'function' && typeof targetPool.connect !== 'function')) return targetPool;
    return new Proxy(targetPool, {
      get(t, prop) {
        if (prop === 'query' && typeof t.query === 'function') {
          return async (...args) => {
            const releaseSlot = await acquireSlot(priority);
            try { return await t.query(...args); } finally { releaseSlot(); }
          };
        }
        if (prop === 'connect' && typeof t.connect === 'function') {
          return async (...args) => {
            const releaseSlot = await acquireSlot(priority);
            let client;
            try { client = await t.connect(...args); } catch (err) { releaseSlot(); throw err; }
            if (!client || typeof client !== 'object') { releaseSlot(); return client; }
            const origRelease = typeof client.release === 'function' ? client.release.bind(client) : () => {};
            let released = false;
            const safeRelease = (...relArgs) => {
              try { return origRelease(...relArgs); } finally {
                if (!released) { released = true; releaseSlot(); }
              }
            };
            return new Proxy(client, {
              get(cTarget, cProp) {
                if (cProp === 'release') return safeRelease;
                const val = Reflect.get(cTarget, cProp, cTarget);
                return typeof val === 'function' ? val.bind(cTarget) : val;
              }
            });
          };
        }
        const val = Reflect.get(t, prop, t);
        return typeof val === 'function' ? val.bind(t) : val;
      }
    });
  };
  return { highPriorityPool: wrap('high'), lowPriorityPool: wrap('low'), getStats: () => ({ activeHighOps, activeLowOps, queuedLowOps: lowWaitQueue.length, maxLowPriorityOps: maxLow }) };
};
const poolMax = Math.max(1, Number.parseInt(pool?.options?.max || 30, 10));
const maxLowPriorityOps = Math.max(1, Math.min(Math.floor(poolMax * 0.2), Math.max(1, poolMax - 1)));
const maxHighPriorityOps = Math.max(1, poolMax - maxLowPriorityOps);
const priorityController = typeof dbModule.createPriorityPoolController === 'function'
  ? dbModule.createPriorityPoolController(pool, { maxLowPriorityOps, maxHighPriorityOps })
  : buildFallbackPriorityController(pool, maxLowPriorityOps);
const { highPriorityPool, lowPriorityPool } = priorityController;

const app = createApp({ config, pool: highPriorityPool, sessionStore });
if (typeof createApp.attachTransactionalCacheInvalidation === 'function') {
  createApp.attachTransactionalCacheInvalidation(lowPriorityPool);
} else {
  try { require('./app').attachTransactionalCacheInvalidation?.(lowPriorityPool); } catch (_) {}
}
let server;let mediaAuditTask=Promise.resolve();let staticMediaSyncTask=Promise.resolve();let stopRetention;let stopEmail;let stopWarrantyEmail;let stopChatEmail;let stopAIChat;let stopChatCompression;let stopCareEmail;let stopAbandonedCart;
let resourceMonitor;
let mediaRetryTimer = null;
let intentSweepTimer = null;
const workerTimeouts = [];
function scheduleWorker(fn, delayMs) {
  if (shuttingDown) return;
  const safeFn = () => {
    if (shuttingDown) return;
    try {
      const res = fn();
      if (res && typeof res.catch === 'function') {
        res.catch(err => {
          console.error('Async worker error:', errorSummary(err));
        });
      }
    } catch (err) {
      console.error('Worker failed to start:', errorSummary(err));
    }
  };
  if (typeof setTimeout === 'undefined' || process.env.NODE_ENV === 'test' || delayMs === 0) {
    safeFn();
    return;
  }
  const t = setTimeout(safeFn, delayMs);
  t.unref?.();
  workerTimeouts.push(t);
}

async function start() {
  const port = Number.parseInt(process.env.PORT, 10) || config.PORT || 3000;
  const host = String(process.env.BIND_HOST || process.env.HOST || "0.0.0.0").trim() || "0.0.0.0";

  // Phase 1: Open HTTP listener immediately (< 300ms) to satisfy Hostinger 3s watchdog.
  // The Readiness Gate holds business traffic with 503 Retry-After until Phase 2 finishes.
  server = app.listen(port, host, () => {
    console.log(`GAERU standalone store listening on ${host}:${port}`);
  });
  // High-concurrency socket tuning & Cloudflare reverse proxy keep-alive alignment
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = Math.max(5000, Number(config?.HTTP_REQUEST_TIMEOUT_MS || process.env.HTTP_REQUEST_TIMEOUT_MS) || 120000);
  server.maxHeadersCount = 2000;
  server.on('error', (error) => {
    console.error('GAERU listener failed:', errorSummary(error));
    process.exitCode = 1;
    void shutdown();
  });

  // Phase 2: Run critical database migrations while incoming traffic is gated safely
  await migrateDatabase(pool, { lockTimeoutMs: isPrimaryWorkerSlot ? 30000 : 120000 });
  if (shuttingDown) return;
  await verifyReleaseSchemaCompatibility({
    releaseDir: path.join(__dirname, ".."),
    pool,
    willDropColumn: false,
    allExistingWorkersSafe: true
  });
  if (shuttingDown) return;

  // Priority DB concurrency controller initialized at module scope above createApp().


  // Background workers initialization with staggered startup and priority concurrency cap (A10 / P2-02)
  // Replicated outboxes must have one designated processing host. Disabling jobs
  // leaves HTTP requests, database migrations and media readiness operational.
  const backgroundJobsEnabled = String(process.env.BACKGROUND_JOBS_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const isBackgroundWorker = backgroundJobsEnabled && (!process.env.CLUSTER_WORKER || process.env.WORKER_INDEX === '0');
  if (isBackgroundWorker) {
    scheduleWorker(() => { stopOrderEmail = require("./order-email").startOrderEmailWorker(lowPriorityPool, config); }, 0);
    scheduleWorker(() => { stopWarrantyEmail = require("./warranty-email").startWarrantyEmailWorker(lowPriorityPool, config); }, 500);
    scheduleWorker(() => { stopCareEmail = require("./care-api").startCareEmailWorker(lowPriorityPool, config); }, 1000);
    scheduleWorker(() => { stopAIChat = require('./shopping-chat-ai-first').startAIChatWorker(lowPriorityPool, config); }, 1500);
    scheduleWorker(() => { stopChatEmail = require('./shopping-chat-email').startChatEmailWorker(lowPriorityPool, config); }, 2000);
    scheduleWorker(() => { stopChatCompression = require('./shopping-chat-compression').startChatCompressionWorker(lowPriorityPool); }, 2500);
    scheduleWorker(() => { stopTikTokAds = require('./tiktok-ads').startTikTokAdsWorker(lowPriorityPool, config); }, 3000);
    scheduleWorker(() => { stopAbandonedCart = require("./abandoned-cart").startAbandonedCartWorker(lowPriorityPool, config); }, 3500);
    scheduleWorker(() => { stopEmail = require("./email-marketing").startEmailWorker(lowPriorityPool, config); }, 4000);
    scheduleWorker(() => { stopChatFileRetention = require('./shopping-chat-file-retention').startChatFileRetentionWorker(lowPriorityPool); }, 4500);
    scheduleWorker(() => { stopRetention = require("./account-retention").startRetentionWorker(lowPriorityPool); }, 5000);
    scheduleWorker(() => { stopCarrierWebhookInbox = require('./shipping-management').startCarrierWebhookInboxWorker(lowPriorityPool, config); }, 6200);
    scheduleWorker(() => { stopMomoReconciliation = require('./momo-reconciliation').startMomoReconciliationWorker(lowPriorityPool, config); }, 6500);
    scheduleWorker(() => { require("./shipping-adapters").syncViettelProvinceCatalog().catch(() => {}); }, 5500);
    scheduleWorker(() => {
      const { releaseExpiredCheckoutIntents } = require("./store-api");
      void releaseExpiredCheckoutIntents(lowPriorityPool).catch(() => {});
      if (typeof setInterval !== "undefined") {
        intentSweepTimer = setInterval(() => {
          if (!shuttingDown) void releaseExpiredCheckoutIntents(lowPriorityPool).catch(() => {});
        }, 60000);
        intentSweepTimer?.unref?.();
      }
    }, 6000);
    scheduleWorker(() => {
      const fsync = app?.locals?.failoverSync;
      if (fsync) {
        fsync.setPool?.(lowPriorityPool);
        if (fsync.state?.role === 'standby' && process.env.AUTO_FAILOVER_SYNC === 'true') {
          fsync.startBackgroundSync?.({ pool: lowPriorityPool });
        }
      }
    }, 7000);
  }
  if (!backgroundJobsEnabled) console.log('Background jobs disabled on this host; HTTP serving remains enabled.');

  // Non-blocking media probe and asynchronous asset sync in the background
  const mediaCheck=await require('./lib/filesystem-media').probe();
  console.log('Media storage:',JSON.stringify(mediaCheck));
  const mediaAudit=require('./media-storage-audit');
  if(mediaCheck.verified){
    // GAERU F-06 & OPS-01: Mark Readiness Gate as READY once DB migrations and filesystem probe succeed; run static media sync asynchronously
    setReady(true);
    if (typeof process.send === 'function') {
      try { process.send({ type: 'WORKER_READY', workerIndex: process.env.WORKER_INDEX || '0' }); } catch (_) {}
    }
    if (isPrimaryWorkerSlot) {
      staticMediaSyncTask = require('./persistent-assets').syncAssets(pool)
        .then(res => console.log('Static media:', JSON.stringify(res)))
        .catch(err => console.error('Static media sync failed:', errorSummary(err)));
    }
  }else{
    const checkedMedia=await mediaAudit.auditMediaStorage(pool,{probeStatus:mediaCheck});
    console.log('Local media checks:',JSON.stringify({state:checkedMedia.state,failedChecks:checkedMedia.failedChecks,legacyReferences:checkedMedia.legacyReferences}));
    if (checkedMedia.state === 'verified') {
      setReady(true);
      if (typeof process.send === 'function') {
        try { process.send({ type: 'WORKER_READY', workerIndex: process.env.WORKER_INDEX || '0' }); } catch (_) {}
      }
    } else {
      console.log('Local media checks unverified; readiness gate remains closed until media storage is verified.');
      if (!mediaRetryTimer && !shuttingDown && typeof setInterval !== 'undefined') {
        mediaRetryTimer = setInterval(async () => {
          if (shuttingDown) {
            if (typeof clearInterval !== 'undefined') clearInterval(mediaRetryTimer);
            return;
          }
          try {
            const retryCheck = await require('./lib/filesystem-media').probe();
            if (retryCheck.verified) {
              if (typeof clearInterval !== 'undefined') clearInterval(mediaRetryTimer);
              mediaRetryTimer = null;
              console.log('Media storage verified via retry probe; opening readiness gate.');
              setReady(true);
              if (typeof process.send === 'function') {
                try { process.send({ type: 'WORKER_READY', workerIndex: process.env.WORKER_INDEX || '0' }); } catch (_) {}
              }
              if (isPrimaryWorkerSlot) {
                staticMediaSyncTask = require('./persistent-assets').syncAssets(pool)
                  .then(res => console.log('Static media (retry):', JSON.stringify(res)))
                  .catch(err => console.error('Static media sync failed (retry):', errorSummary(err)));
              }
            }
          } catch (err) {
            console.warn('Media probe retry error:', errorSummary(err));
          }
        }, 10000);
        if (mediaRetryTimer?.unref) mediaRetryTimer.unref();
      }
    }
  }
  if (shuttingDown) return;

  if(mediaCheck.verified&&!shuttingDown&&isPrimaryWorkerSlot){
    mediaAuditTask=mediaAudit.runLocalMediaAudit(pool)
      .then(({localization,audit})=>{
        console.log('Local media:',JSON.stringify(localization));
        console.log('Local media checks:',JSON.stringify({state:audit.state,failedChecks:audit.failedChecks,legacyReferences:audit.legacyReferences}));
      })
      .catch(error=>console.error('Local media audit failed:',errorSummary(error)));
  }

  // Cache warmup (including per-worker static CSS/JS, vector RAM hydration, and hot SSR HTML)
  try { require('./lib/cache-warmup').warmUpCache(highPriorityPool, { app }).catch(() => {}); } catch (_) {}
  inspectDatabaseTls(pool, config)
    .then((info) => console.log("Database TLS active:", JSON.stringify(info)))
    .catch(() => console.log("Database TLS active: unavailable"));

  // Resource telemetry monitor (every 60s) for Hostinger 2 CPU / 3 GB RAM
  try {
    const { monitorEventLoopDelay } = require('node:perf_hooks');
    const lag = monitorEventLoopDelay({ resolution: 20 });
    lag.enable();
    resourceMonitor = setInterval(() => {
      try {
        const m = process.memoryUsage();
        const rssMB = Math.round(m.rss / 1048576);
        const heapMB = Math.round(m.heapUsed / 1048576);
        const externalMB = Math.round(m.external / 1048576);
        const eventLoopP95Ms = Math.round(lag.percentile(95) / 1e6);
        const dbPoolWaiting = Number(pool?.waitingCount || 0);
        if (isPrimaryWorkerSlot || rssMB > 512 || eventLoopP95Ms > 100 || dbPoolWaiting > 0) {
          const stats = typeof priorityController?.getStats === 'function' ? priorityController.getStats() : {};
          console.log('[GAERU_RESOURCES]', JSON.stringify({
            worker: process.env.WORKER_INDEX || '0',
            rssMB,
            heapMB,
            externalMB,
            eventLoopP95Ms,
            dbPoolTotal: Number(pool?.totalCount || 0),
            dbPoolIdle: Number(pool?.idleCount || 0),
            dbPoolWaiting,
            bgWorkerHighActive: stats.activeHighOps ?? 0,
            bgWorkerLowActive: stats.activeLowOps ?? 0,
            bgWorkerLowQueued: stats.queuedLowOps ?? 0
          }));
        }
        lag.reset();
      } catch (err) {
        console.error('Resource monitor failed:', err?.message || err);
      }
    }, 60000);
    resourceMonitor.unref?.();
  } catch (_) {}
}

let shuttingDown = false;
function errorSummary(error) {
  const safe = value => /^[A-Za-z0-9_]{1,50}$/.test(String(value || '')) ? String(value) : 'unavailable';
  const summary = { name: safe(error?.name), code: safe(error?.code) };
  if (/^[a-z0-9-]{1,64}\.sql$/.test(String(error?.migrationFile || ''))) summary.migration = String(error.migrationFile);
  if (/^[A-Za-z0-9_]{1,63}$/.test(String(error?.table || ''))) summary.table = String(error.table);
  if (/^[A-Za-z0-9_]{1,63}$/.test(String(error?.column || ''))) summary.column = String(error.column);
  if (/^[A-Za-z0-9_]{1,63}$/.test(String(error?.constraint || ''))) summary.constraint = String(error.constraint);
  if (/^[A-Za-z0-9_]{1,63}$/.test(String(error?.routine || ''))) summary.routine = String(error.routine);
  return summary;
}
const startTask = start();
startTask.catch(async (error) => {
  setStartupError(error);
  console.error('GAERU startup failed:', errorSummary(error));
  process.exitCode = 1;
  await shutdown();
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // A cluster worker keeps its IPC channel alive even after HTTP and PostgreSQL
  // have closed. Bound cleanup (including a stuck pool.end()) so the master can
  // replace a worker instead of retaining a permanently stopped listener.
  const exitAfterShutdown = () => {
    if (process.connected && typeof process.disconnect === 'function') {
      try { process.disconnect(); } catch (_) {}
    }
    if (typeof process.exit === 'function') process.exit(process.exitCode || 0);
  };
  const shutdownTimer = typeof setTimeout === 'function' ? setTimeout(() => {
    process.exitCode = 1;
    console.error('GAERU shutdown deadline exceeded; exiting for supervisor recovery.');
    exitAfterShutdown();
  }, 15000) : null;
  shutdownTimer?.unref?.();
  setStartupError(new Error('SHUTDOWN'));
  if (mediaRetryTimer && typeof clearInterval !== 'undefined') {
    clearInterval(mediaRetryTimer);
    mediaRetryTimer = null;
  }
  if (intentSweepTimer && typeof clearInterval !== 'undefined') {
    clearInterval(intentSweepTimer);
    intentSweepTimer = null;
  }
  if (resourceMonitor && typeof clearInterval !== 'undefined') clearInterval(resourceMonitor);
  if (typeof clearTimeout !== 'undefined') workerTimeouts.forEach(t => clearTimeout(t));

  // 1. Immediately close long-running SSE connections and HTTP sockets
  try { require('./realtime-sse').closeAllSseStreams?.(); } catch (_) {}
  if (server) {
    try { server.closeIdleConnections?.(); } catch (_) {}
    const closePromise = new Promise(resolve => server.close(resolve));
    if (typeof setTimeout !== 'undefined') {
      let closeTimer;
      const closeTimeout = new Promise(resolve => {
        closeTimer = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch (_) {}
          resolve();
        }, 2000);
        closeTimer?.unref?.();
      });
      await Promise.race([closePromise, closeTimeout]).catch(() => {});
      if (typeof clearTimeout !== 'undefined' && closeTimer) clearTimeout(closeTimer);
    } else {
      await closePromise.catch(() => {});
    }
  }

  // 2. Stop all background workers immediately
  stopChatFileRetention?.();
  stopTikTokAds?.();
  stopChatCompression?.();
  stopAIChat?.();
  stopChatEmail?.();
  stopRetention?.();
  stopAbandonedCart?.();
  stopEmail?.();
  stopWarrantyEmail?.();
  stopCareEmail?.();
  stopOrderEmail?.();
  const momoReconciliationStopped = stopMomoReconciliation?.();
  const carrierWebhookInboxStopped = stopCarrierWebhookInbox?.();
  try { app?.locals?.failoverSync?.stopBackgroundSync?.(); } catch (_) {}
  try { require('./lib/cache-warmup').stopWarmUpCache?.(); } catch (_) {}

  // 3. Settle in-flight startup work, conversion, verification and media sync in parallel under a bounded 4-second deadline
  if (typeof setTimeout !== 'undefined') {
    let settleTimer;
    const shutdownDeadline = new Promise(resolve => {
      settleTimer = setTimeout(resolve, 4000);
      settleTimer?.unref?.();
    });
    await Promise.race([
      Promise.allSettled([startTask.catch(() => {}), mediaAuditTask, staticMediaSyncTask, momoReconciliationStopped, carrierWebhookInboxStopped]),
      shutdownDeadline
    ]);
    if (typeof clearTimeout !== 'undefined' && settleTimer) clearTimeout(settleTimer);
  } else {
    await Promise.allSettled([startTask.catch(() => {}), mediaAuditTask, staticMediaSyncTask, momoReconciliationStopped, carrierWebhookInboxStopped]);
  }
  try {
    const { flushPendingVisits } = require('./traffic-tracker');
    if (typeof flushPendingVisits === 'function') {
      let flushTimer;
      const flushDeadline = typeof setTimeout === 'function'
        ? new Promise(resolve => { flushTimer = setTimeout(resolve, 2000); flushTimer?.unref?.(); })
        : Promise.resolve();
      await Promise.race([
        Promise.allSettled([flushPendingVisits(highPriorityPool), flushPendingVisits(pool)]),
        flushDeadline
      ]);
      if (flushTimer && typeof clearTimeout === 'function') clearTimeout(flushTimer);
    }
  } catch (error) {
    console.error("Traffic tracker flush failed during shutdown:", errorSummary(error));
  }
  try {
    await sessionStore.close();
  } catch (error) {
    console.error("Session store shutdown failed:", errorSummary(error));
    process.exitCode = 1;
  }
  try {
    await pool.end();
  } catch (error) {
    console.error("Database shutdown failed:", errorSummary(error));
    process.exitCode = 1;
  }
  if (shutdownTimer && typeof clearTimeout === 'function') clearTimeout(shutdownTimer);
  exitAfterShutdown();
}

pool.on("error", (error) => console.error("Unexpected database pool error:", errorSummary(error)));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("disconnect", shutdown);
process.on("message", (msg) => {
  if (msg && msg.type === "GRACEFUL_SHUTDOWN") void shutdown();
});
const unhandledRejectionTimestamps = [];
process.on("unhandledRejection", (reason) => {
  const now = Date.now();
  while (unhandledRejectionTimestamps.length && now - unhandledRejectionTimestamps[0] > 60000) {
    unhandledRejectionTimestamps.shift();
  }
  unhandledRejectionTimestamps.push(now);
  console.error("Unhandled promise rejection in server runtime:", JSON.stringify({
    ...errorSummary(reason),
    recentCount60s: unhandledRejectionTimestamps.length
  }));
  if (unhandledRejectionTimestamps.length >= 5 || process.env.GAERU_FAIL_FAST_ON_REJECTION === 'true') {
    console.error("Excessive unhandled promise rejections detected; initiating graceful worker shutdown for supervisor recovery.");
    process.exitCode = 1;
    void shutdown();
  }
});
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception in server runtime:", errorSummary(error));
  process.exitCode = 1;
  void shutdown();
});
