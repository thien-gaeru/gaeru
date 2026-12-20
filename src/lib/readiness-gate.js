'use strict';

let isReady = true;
let startupError = null;
let globalDbProbe = null;
let globalDbProbeCacheMs = 2000;
let globalDbProbeTimeoutMs = 2500;
let globalDbCache = null;
let globalDbInflight = null;
let globalDbProbeGeneration = 0;

function isDirectLoopback(req) {
  const remoteAddr = String(req?.socket?.remoteAddress || '');
  const loopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
  if (!loopback) return false;
  const h = req?.headers || {};
  return !(
    h['cf-connecting-ip'] ||
    h['cf-ray'] ||
    h['x-forwarded-for'] ||
    h['x-real-ip'] ||
    h['forwarded'] ||
    h['x-gaeru-origin-auth']
  );
}

function setReady(ready = true) {
  isReady = Boolean(ready);
}

function setStartupError(err) {
  startupError = err;
  isReady = false;
}

function setDbProbe(probeFn, options = {}) {
  globalDbProbeGeneration++;
  globalDbProbe = typeof probeFn === 'function' ? probeFn : null;
  if (Number.isFinite(options.cacheMs)) globalDbProbeCacheMs = Math.max(0, options.cacheMs);
  if (Number.isFinite(options.timeoutMs)) globalDbProbeTimeoutMs = Math.max(200, options.timeoutMs);
  globalDbCache = null;
  globalDbInflight = null;
}

function isAppReady() {
  return isReady;
}

function getReadiness() {
  return { isReady, startupError, hasDbProbe: Boolean(globalDbProbe) };
}

function resetReadinessForTesting() {
  globalDbProbeGeneration++;
  isReady = true;
  startupError = null;
  globalDbProbe = null;
  globalDbProbeCacheMs = 2000;
  globalDbProbeTimeoutMs = 2500;
  globalDbCache = null;
  globalDbInflight = null;
}

function isAssetPath(pathname) {
  if (typeof pathname !== 'string') return false;
  // GAERU-16: Tuyệt đối không cho qua API hoặc tuyến quản trị có đuôi .json / .js
  if (/^\/(?:api|gaeru_ceo)(?:\/|$)/i.test(pathname)) return false;

  if (pathname.startsWith('/assets/') || pathname.startsWith('/public/')) {
    return true;
  }
  // File tĩnh thực sự trong web root
  if (/\.(?:png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|css|js|map|mp4|webm|pdf|vtt)$/i.test(pathname)) {
    return true;
  }
  // Riêng .json: chỉ cho phép các file manifest tĩnh hoặc search index công khai
  if (pathname === '/manifest.webmanifest' || pathname === '/site.webmanifest' || pathname === '/search-index.json') {
    return true;
  }
  return false;
}

async function runTimedProbe(probeFn, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => probeFn()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DB_PROBE_TIMEOUT')), timeoutMs);
        timer.unref?.();
      })
    ]);
    return true;
  } catch (_) {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createReadinessMiddleware(options = {}) {
  const instanceProbe = typeof options.dbProbe === 'function' ? options.dbProbe : null;
  const cacheMs = Number.isFinite(options.dbProbeCacheMs) ? Math.max(0, options.dbProbeCacheMs) : 2000;
  const timeoutMs = Number.isFinite(options.dbProbeTimeoutMs) ? Math.max(200, options.dbProbeTimeoutMs) : 2500;
  let localCache = null;
  let localInflight = null;

  return function readinessMiddlewareHandler(req, res, next) {
    // Liveness probes allowed at all times (returns 200 whether ready or initializing)
    if (req.path === '/healthz' || req.path === '/livez') {
      res.setHeader?.('Cache-Control', 'no-store');
      if (isDirectLoopback(req) && process.env.GAERU_CLUSTER_BOOT_ID) {
        res.setHeader?.('X-Gaeru-Boot-Id', String(process.env.GAERU_CLUSTER_BOOT_ID).trim());
      }
      return res.status(200).json({ status: isReady ? 'ready' : 'initializing', isReady });
    }

    // Explicit readiness probe (returns 200 when ready & DB healthy, 503 when initializing/failed/degraded)
    if (req.path === '/readyz') {
      res.setHeader?.('Cache-Control', 'no-store');
      if (isDirectLoopback(req) && process.env.GAERU_CLUSTER_BOOT_ID) {
        res.setHeader?.('X-Gaeru-Boot-Id', String(process.env.GAERU_CLUSTER_BOOT_ID).trim());
      }
      if (startupError) {
        return res.status(503).json({ status: 'failed', error: 'STARTUP_FAILED', isReady: false });
      }
      if (!isReady) {
        return res.status(503).json({ status: 'initializing', isReady: false });
      }
      const activeProbe = instanceProbe || globalDbProbe;
      const probeGeneration = globalDbProbeGeneration;
      if (!activeProbe) {
        return res.status(200).json({ status: 'ready', isReady: true });
      }
      const effectiveCacheMs = instanceProbe ? cacheMs : globalDbProbeCacheMs;
      const effectiveTimeoutMs = instanceProbe ? timeoutMs : globalDbProbeTimeoutMs;
      const wantsFresh = req.query?.fresh === '1' || req.headers?.['x-gaeru-probe-fresh'] === '1';
      const forceFresh = wantsFresh && isDirectLoopback(req);
      const now = Date.now();
      const cacheRef = instanceProbe ? localCache : globalDbCache;
      // A wall-clock rollback must invalidate the cache rather than prolong a
      // healthy result while a replacement DB probe would already be failing.
      const cacheAge = cacheRef ? now - cacheRef.checkedAt : 0;
      if (!forceFresh && effectiveCacheMs > 0 && cacheRef && cacheAge >= 0 && cacheAge < (cacheRef.ok ? effectiveCacheMs : Math.min(250, effectiveCacheMs))) {
        if (cacheRef.ok) {
          return res.status(200).json({ status: 'ready', isReady: true, db: 'ok' });
        }
        return res.status(503).json({ status: 'degraded', error: 'DB_UNAVAILABLE', isReady: false });
      }
      let inflightRef = instanceProbe ? localInflight : globalDbInflight;
      if (!inflightRef) {
        inflightRef = runTimedProbe(activeProbe, effectiveTimeoutMs).then((ok) => {
          const entry = { ok, checkedAt: Date.now() };
          if (instanceProbe) localCache = entry;
          else if (probeGeneration === globalDbProbeGeneration) globalDbCache = entry;
          return ok;
        }).finally(() => {
          if (instanceProbe) {
            if (localInflight === inflightRef) localInflight = null;
          } else if (globalDbInflight === inflightRef) {
            globalDbInflight = null;
          }
        });
        if (instanceProbe) localInflight = inflightRef;
        else globalDbInflight = inflightRef;
      }
      return inflightRef.then((ok) => {
        // Startup/shutdown and probe replacement may happen while DB I/O waits.
        // Do not publish a healthy response from a revoked or obsolete probe.
        if (startupError) {
          return res.status(503).json({ status: 'failed', error: 'STARTUP_FAILED', isReady: false });
        }
        if (!isReady) {
          return res.status(503).json({ status: 'initializing', isReady: false });
        }
        if (!instanceProbe && probeGeneration !== globalDbProbeGeneration) {
          return res.status(503).json({ status: 'degraded', error: 'DB_UNAVAILABLE', isReady: false });
        }
        if (ok) {
          return res.status(200).json({ status: 'ready', isReady: true, db: 'ok' });
        }
        return res.status(503).json({ status: 'degraded', error: 'DB_UNAVAILABLE', isReady: false });
      });
    }

    // Static assets do not depend on DB migrations or session storage; pass them through
    // so browser assets never fail with 503 during startup
    if (isAssetPath(req.path)) {
      return next();
    }

    if (isReady) return next();

    // Reject business traffic while initializing with 503 and Retry-After
    res.setHeader('Retry-After', '1');
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    if (typeof req.accepts === 'function' && req.accepts('html')) {
      res.setHeader('Refresh', '2');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
      return res.status(503).type('html').send(
        '<!doctype html><html lang="vi"><head><meta charset="utf-8">' +
        '<title>GAERU - Đang khởi động</title>' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="refresh" content="2">' +
        '<style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;text-align:center;padding:72px 24px;color:#1d1d1f;background:#f5f5f7}h1{font-size:24px;margin-bottom:12px}p{color:#6e6e73;font-size:16px}</style>' +
        '</head><body><h1>Hệ thống đang chuẩn bị dữ liệu</h1>' +
        '<p>Vui lòng đợi vài giây, trang sẽ tự động tải lại.</p></body></html>'
      );
    }

    return res.status(503).json({
      error: 'SERVICE_INITIALIZING',
      message: 'Hệ thống đang khởi động, vui lòng thử lại sau giây lát.'
    });
  };
}

const readinessMiddleware = createReadinessMiddleware();

module.exports = {
  setReady,
  setStartupError,
  setDbProbe,
  isAppReady,
  getReadiness,
  resetReadinessForTesting,
  createReadinessMiddleware,
  readinessMiddleware
};
