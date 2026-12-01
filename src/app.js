const {createAdminNotifications}=require('./admin-notifications');
const {createNewsAI}=require("./news-ai");
const {createCatalogVideos}=require('./catalog-videos');
const {createProductWorkspace}=require("./product-workspace");
const {createAccountSecurity}=require("./account-security");
const {createNewsPublicApi,createNewsAdminApi}=require("./news-api");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const session = require("express-session");
const { sessionCookieName, expireLegacySessionCookies, clearSessionCookies } = require('./session-cookie');
const helmet = require("helmet");
const { ipKeyGenerator, rateLimit } = require("express-rate-limit");
const { createAdminAuthRouter } = require("./admin-auth");
const { createCustomerAuthRouter } = require("./customer-auth");
const { createContactChangeApi } = require("./contact-change-api");
const { createStoreApi } = require("./store-api");
const { getCsrfToken, requireCsrf } = require("./security");
const { createAdminAccess, requirePermission } = require("./staff-access");
const { createStaffApi } = require("./staff-api");
const { createOperationsApi } = require("./operations-api");
const { createFinanceApi, receiptTotal, recordFullOrderPayment } = require("./finance-api");
const inventory = require("./inventory");
const { appendAudit } = require("./audit");
const { adminPolicy } = require("./admin-policy");
const { createCustomerExperience } = require("./customer-experience");
const { createCareCustomerApi, createCareAdminApi } = require("./care-api");
const { createOwnerApi } = require("./owner-api");
const { createWarrantyCustomerApi, createWarrantyAdminApi } = require("./warranty-api");
const { createWarrantyPublicApi } = require("./warranty-public-api");
const { createBusinessApi } = require("./business-api");

const PUBLIC_CACHEABLE_API_READ_RE = /^\/api\/(?:products(?:\/[^/]+(?:\/bundles)?)?|search-index\.json|settings\/public|news(?:\/[^/]+)?|news-images\/[^/]+|catalog-images\/[^/]+|home-banner\/images\/[^/]+)$/;

function attachTransactionalCacheInvalidation(pool) {
  if (!pool || typeof pool.query !== 'function' || pool.__gaeruCacheHooked) return pool;
  const CATALOG_TABLES_RE = /\b(?:products|product_variants|product_presentations|product_promotions|product_promotion_variants|product_bundles|product_bundle_items|catalog_images|news_posts|news_images|site_pages|store_settings|marketing_banner_images|site_asset_snapshots)\b/i;
  const STOCK_ONLY_VARIANT_UPDATE_RE = /^\s*UPDATE\s+(?:public\.)?product_variants\s+(?:[a-z_][a-z0-9_]*\s+)?SET\s+(?:[a-z_]+\.)?stock_quantity\s*=[^;]*(?:,\s*updated_at\s*=\s*now\(\)\s*)?WHERE\b/i;
  const SETTINGS_TABLES_RE = /\b(?:store_settings|shipping_carrier_connections|payment_channel_connections)\b/i;
  const SECURITY_TABLES_RE = /\b(?:account_security|staff_accounts)\b/i;
  const classifyMutation = sql => {
    if (typeof sql !== 'string') return { catalog: false, stockOnly: false, settings: false, security: false };
    const trimmed = sql.trimStart();
    if (!/^(?:INSERT|UPDATE|DELETE)\b/i.test(trimmed) && !(/^WITH\b/i.test(trimmed) && /\b(?:INSERT|UPDATE|DELETE)\b/i.test(trimmed))) {
      return { catalog: false, stockOnly: false, settings: false, security: false };
    }
    // REM-075: Stock-only decrements/restores during order checkout must NOT wipe full SSR HTML cache on every order
    const isStockOnlyVariantUpdate = STOCK_ONLY_VARIANT_UPDATE_RE.test(trimmed)
      && !/\b(?:price_vnd|name|active|sku|options|image_url|barcode)\s*=/i.test(trimmed);
    return {
      catalog: !isStockOnlyVariantUpdate && CATALOG_TABLES_RE.test(trimmed),
      stockOnly: isStockOnlyVariantUpdate,
      settings: SETTINGS_TABLES_RE.test(trimmed),
      security: SECURITY_TABLES_RE.test(trimmed)
    };
  };
  const isBeginSql = sql => typeof sql === 'string' && /^\s*(?:BEGIN|START\s+TRANSACTION)\b/i.test(sql);
  const isCommitSql = sql => typeof sql === 'string' && /^\s*(?:COMMIT|END)\b/i.test(sql);
  const isRollbackSql = sql => typeof sql === 'string' && /^\s*ROLLBACK\b(?!\s+TO\b)/i.test(sql);
  const clearLocalDerivedCatalogCaches = () => {
    const cacheMod = require('./cache');
    for (const key of cacheMod.ramCache.keys()) {
      if (typeof key === 'string' && key.startsWith('data:')) {
        cacheMod.ramCache.delete(key);
      }
    }
    require('./site-pages').clearSitePagesCache(pool);
    require('./lib/image-renditions').clearImageLookupCache(pool, { broadcast: false });
    require('./persistent-assets').clearAssetSnapshotCache(pool, { all: true });
    require('./chat-web-knowledge').clearWebKnowledgeCache?.();
  };
  try {
    require('./cache').cacheEvents.on('invalidated', (payload) => {
      if (payload?.fromIpc && Array.isArray(payload.tags) && payload.tags.some(t => t === '*' || t === 'products' || t === 'catalog' || t === 'promotions')) {
        clearLocalDerivedCatalogCaches();
      }
    });
  } catch (_) {}
  const flushCaches = ({ catalog = false, stockOnly = false, settings = false, security = false } = {}) => {
    const cacheMod = require('./cache');
    const tags = [];
    if (catalog) {
      cacheMod.clearHtmlCacheOnly();
      clearLocalDerivedCatalogCaches();
      tags.push('products', 'catalog', 'promotions');
    } else if (stockOnly) {
      // Only invalidate stock & API catalog/search data entries; preserve warm SSR HTML pages (REM-075)
      tags.push('stock');
      for (const key of cacheMod.ramCache.keys()) {
        if (typeof key === 'string' && (key === 'data:catalog' || key === 'data:search-index' || key.startsWith('data:products'))) {
          cacheMod.ramCache.delete(key);
          cacheMod.inflight?.delete(key);
        }
      }
    }
    if (settings) {
      tags.push('store-config', 'settings', 'payment-channels', 'shipping');
    }
    if (security) {
      tags.push('account-security');
    }
    if (tags.length) {
      cacheMod.invalidateTags(tags, { immediate: true });
    }
  };
  const extractSqlText = sql => (typeof sql === 'object' && sql !== null ? sql.text : sql);
  const rawPoolQuery = pool.query.bind(pool);
  const wrapAutocommitQuery = fn => function(sql, values, cb) {
    const onDone = err => {
      if (err) return;
      const flags = classifyMutation(extractSqlText(sql));
      if (flags.catalog || flags.stockOnly || flags.settings || flags.security) flushCaches(flags);
    };
    if (typeof values === 'function') {
      const origCb = values;
      return fn.call(this, sql, (err, res) => { onDone(err); origCb(err, res); });
    }
    if (typeof cb === 'function') {
      return fn.call(this, sql, values, (err, res) => { onDone(err); cb(err, res); });
    }
    const p = fn.call(this, sql, values);
    if (p && typeof p.then === 'function') {
      return p.then(res => { onDone(null); return res; });
    }
    return p;
  };
  const wrapClientQuery = (client, fn) => function(sql, values, cb) {
    const text = extractSqlText(sql);
    const afterSuccess = () => {
      if (isBeginSql(text)) {
        client.__gaeruInTx = true;
        client.__gaeruDirtyCatalog = false;
        client.__gaeruDirtyStockOnly = false;
        client.__gaeruDirtySettings = false;
        client.__gaeruDirtySecurity = false;
      } else if (isRollbackSql(text)) {
        client.__gaeruInTx = false;
        client.__gaeruDirtyCatalog = false;
        client.__gaeruDirtyStockOnly = false;
        client.__gaeruDirtySettings = false;
        client.__gaeruDirtySecurity = false;
      } else if (isCommitSql(text)) {
        const wasDirtyCatalog = Boolean(client.__gaeruDirtyCatalog);
        const wasDirtyStockOnly = Boolean(client.__gaeruDirtyStockOnly);
        const wasDirtySettings = Boolean(client.__gaeruDirtySettings);
        const wasDirtySecurity = Boolean(client.__gaeruDirtySecurity);
        client.__gaeruInTx = false;
        client.__gaeruDirtyCatalog = false;
        client.__gaeruDirtyStockOnly = false;
        client.__gaeruDirtySettings = false;
        client.__gaeruDirtySecurity = false;
        if (wasDirtyCatalog || wasDirtyStockOnly || wasDirtySettings || wasDirtySecurity) {
          flushCaches({ catalog: wasDirtyCatalog, stockOnly: wasDirtyStockOnly, settings: wasDirtySettings, security: wasDirtySecurity });
        }
      } else {
        const flags = classifyMutation(text);
        if (flags.catalog || flags.stockOnly || flags.settings || flags.security) {
          if (client.__gaeruInTx) {
            if (flags.catalog) client.__gaeruDirtyCatalog = true;
            if (flags.stockOnly) client.__gaeruDirtyStockOnly = true;
            if (flags.settings) client.__gaeruDirtySettings = true;
            if (flags.security) client.__gaeruDirtySecurity = true;
          } else {
            flushCaches(flags);
          }
        }
      }
    };
    if (typeof values === 'function') {
      const origCb = values;
      return fn.call(this, sql, (err, res) => { if (!err) afterSuccess(); origCb(err, res); });
    }
    if (typeof cb === 'function') {
      return fn.call(this, sql, values, (err, res) => { if (!err) afterSuccess(); cb(err, res); });
    }
    const p = fn.call(this, sql, values);
    if (p && typeof p.then === 'function') {
      return p.then(res => { afterSuccess(); return res; });
    }
    return p;
  };
  pool.query = wrapAutocommitQuery(rawPoolQuery);
  if (typeof pool.connect === 'function') {
    const origConnect = pool.connect;
    pool.connect = function(cb) {
      const hookClient = client => {
        if (client && typeof client.query === 'function' && !client.__gaeruCacheHooked) {
          const baseClientQuery = client.query === pool.query ? rawPoolQuery : client.query.bind(client);
          client.__gaeruInTx = false;
          client.__gaeruDirtyCatalog = false;
          client.__gaeruDirtyStockOnly = false;
          client.__gaeruDirtySettings = false;
          client.__gaeruDirtySecurity = false;
          client.query = wrapClientQuery(client, baseClientQuery);
          if (typeof client.release === 'function') {
            const origRelease = client.release.bind(client);
            client.release = (...args) => {
              client.__gaeruInTx = false;
              client.__gaeruDirtyCatalog = false;
              client.__gaeruDirtyStockOnly = false;
              client.__gaeruDirtySettings = false;
              client.__gaeruDirtySecurity = false;
              return origRelease(...args);
            };
          }
          Object.defineProperty(client, '__gaeruCacheHooked', { value: true });
        }
        return client;
      };
      if (typeof cb === 'function') {
        return origConnect.call(this, (err, client, done) => {
          if (!err && client) hookClient(client);
          cb(err, client, done);
        });
      }
      return origConnect.call(this).then(hookClient);
    };
  }
  Object.defineProperty(pool, '__gaeruCacheHooked', { value: true });
  return pool;
}

function createApp({ config, pool, sessionStore, customerMailer, oauthClient = null }) {
  if (!sessionStore) throw new Error("A persistent session store must be provided.");
  require('./cache').clearHtmlCacheOnly();
  attachTransactionalCacheInvalidation(pool);
  const app = express();
  app.disable("x-powered-by");
  const logger = require('./lib/logger');
  const httpMetrics = { requestsTotal: 0, errors5xxTotal: 0, startedAt: Date.now() };
  app.use(logger.requestCorrelationMiddleware);
  app.use((req, res, next) => {
    httpMetrics.requestsTotal++;
    res.on('finish', () => {
      if (res.statusCode >= 500) httpMetrics.errors5xxTotal++;
    });
    next();
  });
  app.get('/metrics', (req, res) => {
    const remoteAddr = String(req.socket?.remoteAddress || '');
    const isLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    const hasProxyHeaders = Boolean(
      req.headers['cf-connecting-ip'] ||
      req.headers['cf-ray'] ||
      req.headers['x-forwarded-for'] ||
      req.headers['x-real-ip'] ||
      req.headers['forwarded'] ||
      req.headers['x-gaeru-origin-auth']
    );
    if (!isLoopback || hasProxyHeaders) {
      return res.status(403).set('Cache-Control', 'no-store').type('text/plain').send('Forbidden\n');
    }
    const mem = process.memoryUsage();
    const uptimeSec = Math.floor(process.uptime());
    const lines = [
      '# HELP gaeru_uptime_seconds Process uptime in seconds',
      '# TYPE gaeru_uptime_seconds gauge',
      `gaeru_uptime_seconds ${uptimeSec}`,
      '# HELP gaeru_process_rss_bytes Resident set size in bytes',
      '# TYPE gaeru_process_rss_bytes gauge',
      `gaeru_process_rss_bytes ${mem.rss}`,
      '# HELP gaeru_heap_used_bytes V8 heap used in bytes',
      '# TYPE gaeru_heap_used_bytes gauge',
      `gaeru_heap_used_bytes ${mem.heapUsed}`,
      '# HELP gaeru_http_requests_total Total HTTP requests handled by this worker',
      '# TYPE gaeru_http_requests_total counter',
      `gaeru_http_requests_total ${httpMetrics.requestsTotal}`,
      '# HELP gaeru_http_errors_5xx_total Total HTTP 5xx responses returned by this worker',
      '# TYPE gaeru_http_errors_5xx_total counter',
      `gaeru_http_errors_5xx_total ${httpMetrics.errors5xxTotal}`,
      '# HELP gaeru_pg_pool_total Total clients in PG pool',
      '# TYPE gaeru_pg_pool_total gauge',
      `gaeru_pg_pool_total ${Number(pool?.totalCount || 0)}`,
      '# HELP gaeru_pg_pool_idle Idle clients in PG pool',
      '# TYPE gaeru_pg_pool_idle gauge',
      `gaeru_pg_pool_idle ${Number(pool?.idleCount || 0)}`,
      '# HELP gaeru_pg_pool_waiting Waiting callers in PG pool',
      '# TYPE gaeru_pg_pool_waiting gauge',
      `gaeru_pg_pool_waiting ${Number(pool?.waitingCount || 0)}`
    ];
    res.set('Cache-Control', 'no-store').type('text/plain; version=0.0.4; charset=utf-8').send(lines.join('\n') + '\n');
  });
  app.use(require('./lib/readiness-gate').createReadinessMiddleware({
    dbProbe: pool && typeof pool.query === 'function' ? () => pool.query('SELECT 1') : null,
    dbProbeCacheMs: Number.isFinite(Number(config?.READINESS_DB_CACHE_MS))
      ? Number(config.READINESS_DB_CACHE_MS)
      : ((config?.NODE_ENV || process.env.NODE_ENV) === 'test' ? 0 : 2000)
  }));
  app.use(require('./lib/public-compression').publicCompression());
  const normalizePublicBase=require('./primary-domain').normalizePublicBase;
  config={...config,PUBLIC_BASE_URL:normalizePublicBase(config.PUBLIC_BASE_URL),...(config.smtp?{smtp:{...config.smtp,publicBaseUrl:normalizePublicBase(config.smtp.publicBaseUrl||config.PUBLIC_BASE_URL)}}:{})};
  config={...config,accountSecurity:createAccountSecurity(pool,config,customerMailer)};

  app.use(require('./primary-domain').publicAliasRedirect);
  app.disable("x-powered-by");
  app.set('case sensitive routing', true);
  const net = require("node:net");
  const crypto = require("node:crypto");
  const CF_RAY_RE = /^[0-9a-f]{16}-[A-Z0-9]{3,8}$/i;
  const rawTrustCf = config.TRUST_CLOUDFLARE_LOOPBACK ?? process.env.TRUST_CLOUDFLARE_LOOPBACK;
  const trustLocalXff = String(config.TRUST_LOCAL_X_FORWARDED_FOR ?? process.env.TRUST_LOCAL_X_FORWARDED_FOR ?? "false").trim().toLowerCase() === "true";
  const trustCfLoopback = rawTrustCf !== undefined ? String(rawTrustCf).trim().toLowerCase() !== "false" : !trustLocalXff;
  const originAuthSecret = String(config.CLOUDFLARE_ORIGIN_AUTH_SECRET ?? process.env.CLOUDFLARE_ORIGIN_AUTH_SECRET ?? "").trim();
  const requireOriginAuth = Boolean(originAuthSecret)
    || String(config.REQUIRE_CLOUDFLARE_ORIGIN_AUTH ?? process.env.REQUIRE_CLOUDFLARE_ORIGIN_AUTH ?? "false").trim().toLowerCase() === "true";

  function isLoopbackPeer(req) {
    return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress);
  }

  function matchesOriginAuthSecret(provided, expected) {
    if (!provided || !expected) return false;
    const a = Buffer.from(String(provided), 'utf8');
    const b = Buffer.from(String(expected), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
  // Forwarded IPs are unverified here. Bound credential checks by TCP peer first.
  app.use(rateLimit({
    windowMs: 60_000,
    limit: config.CLOUDFLARE_ORIGIN_AUTH_RATE_LIMIT ?? 12_000,
    keyGenerator: req => ipKeyGenerator(req.socket.remoteAddress),
    skip: req => !originAuthSecret || !trustCfLoopback || !isLoopbackPeer(req) || !req.headers["x-gaeru-origin-auth"],
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu. Vui lòng thử lại sau 1 phút.", code: "ORIGIN_AUTH_RATE_LIMITED" }
  }));
  app.use((req, _res, next) => {
    const isLoopback = isLoopbackPeer(req);
    const cfConnectingIp = String(req.headers["cf-connecting-ip"] || "").trim();
    const cfRay = String(req.headers["cf-ray"] || "").trim();
    const isCloudflareRequest = isLoopback && trustCfLoopback && CF_RAY_RE.test(cfRay) && net.isIP(cfConnectingIp);
    const originAuthVerified = isCloudflareRequest && (!requireOriginAuth || matchesOriginAuthSecret(
      String(req.headers["x-gaeru-origin-auth"] || "").trim(), originAuthSecret
    ));
    if (originAuthVerified) {
      req.headers["x-forwarded-for"] = cfConnectingIp;
    } else if (isLoopback && trustLocalXff && req.headers["x-forwarded-for"]) {
      delete req.headers["cf-connecting-ip"];
      const hops = String(req.headers["x-forwarded-for"]).split(",").map((s) => s.trim()).filter(Boolean);
      const rightmostHop = hops.length ? hops[hops.length - 1] : "";
      if (net.isIP(rightmostHop)) req.headers["x-forwarded-for"] = rightmostHop;
      else delete req.headers["x-forwarded-for"];
    } else if ((config?.NODE_ENV || process.env.NODE_ENV) === "production" || requireOriginAuth) {
      delete req.headers["cf-connecting-ip"];
      delete req.headers["x-forwarded-for"];
    }
    delete req.headers["x-gaeru-origin-auth"];
    next();
  });
  app.set("trust proxy", "loopback");
  app.use((req,res,next)=>{
    if (/^\/api(?:\/|$)/i.test(req.path)) {
      if ((req.method === 'GET' || req.method === 'HEAD') && PUBLIC_CACHEABLE_API_READ_RE.test(req.path)) {
        res.set({'Cache-Control':'public, max-age=0, must-revalidate','X-Robots-Tag':'noindex, nofollow, noarchive'});
      } else {
        res.set({'Cache-Control':'no-store','Pragma':'no-cache','Expires':'0','X-Robots-Tag':'noindex, nofollow, noarchive'});
        res.vary('Cookie');
      }
      if (!/^\/api(?:\/|$)/.test(req.path) || (/^\/api\/gaeru_ceo(?:\/|$)/i.test(req.path) && !/^\/api\/gaeru_ceo(?:\/|$)/.test(req.path))) return res.sendStatus(404);
    }
    if (/^\/gaeru_ceo(?:\/|$)/i.test(req.path)) res.set({'X-Robots-Tag':'noindex, nofollow, noarchive','Cache-Control':'no-store'});
    if (/^\/(?:tai-khoan|thanh-toan|gio-hang|ket-qua-thanh-toan|gaeru_ceo)(?:\/|$)/i.test(req.path)||/^\/(?:account|checkout|cart|payment-result)\.(?:html|js)$/i.test(req.path)) {
      res.set({'Cache-Control':'private, no-store, max-age=0','CDN-Cache-Control':'no-store','Cloudflare-CDN-Cache-Control':'no-store','Surrogate-Control':'no-store','Pragma':'no-cache','Expires':'0'});res.vary('Cookie');
    }
    res.set('Permissions-Policy',/^\/gaeru_ceo(?:\/|$)/.test(req.path)?'camera=(self), microphone=(self), geolocation=()':'camera=(), microphone=(self), geolocation=()');
    next();
  });
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", require('./speculation-policy').cspHash, "https://challenges.cloudflare.com", "https://static.cloudflareinsights.com", "https://accounts.google.com", "https://apis.google.com", "https://ssl.gstatic.com", "https://*.gstatic.com", "https://www.googletagmanager.com", "https://*.googletagmanager.com"],
        frameSrc: ["'self'", "https://challenges.cloudflare.com", "https://accounts.google.com", "https://apis.google.com", "https://ssl.gstatic.com", "https://*.gstatic.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com", "https://ssl.gstatic.com", "https://*.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:", "https://img.vietqr.io", "https://*.googleusercontent.com", "https://ssl.gstatic.com", "https://*.gstatic.com", "https://*.google-analytics.com", "https://google-analytics.com", "https://*.googletagmanager.com"],
        connectSrc: ["'self'", "https://img.vietqr.io", "https://challenges.cloudflare.com", "https://cloudflareinsights.com", "https://accounts.google.com", "https://apis.google.com", "https://*.googleapis.com", "https://ssl.gstatic.com", "https://*.gstatic.com", "https://*.google-analytics.com", "https://google-analytics.com", "https://*.analytics.google.com", "https://*.googletagmanager.com"],
        mediaSrc: ["'self'", "blob:", "https://gaeru.com"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: config.NODE_ENV === "production" ? [] : null
      }
    },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    strictTransportSecurity: { maxAge: 31536000, includeSubDomains: true, preload: true }
  }));
  // Retired routes must not redirect or fall through to the static admin folder.
  app.use((req,res,next)=>{
    let pathname=req.path;
    try{for(let i=0;i<3;i++){const decoded=decodeURIComponent(pathname);if(decoded===pathname)break;pathname=decoded;}pathname=path.posix.normalize(pathname.replace(/\\/g,'/'));}catch{return res.sendStatus(404);}
    if(/^\/(?:admin(?:\/|$)|api\/admin(?:\/|$))/i.test(pathname))return res.set('Cache-Control','no-store').sendStatus(404);
    next();
  });
  const { createWafShield, createHoneypotShield, createDdosShield, createAuthBruteForceShield, getSystemHealth } = require('./security-shield');
  app.use(createWafShield());
  app.use(['/api/auth', '/api/customer-auth'], createAuthBruteForceShield(config, pool));
  app.use('/api', createDdosShield(config, pool));
  app.use(require("./bot-protection").createBotProtection(pool,config));
  // Defer product JSON until the admin session, CSRF token and catalog permission are verified.
  app.post(["/api/gaeru_ceo/product-workspace", "/api/gaeru_ceo/products"], deferProductJson);
  app.put("/api/gaeru_ceo/products/:id", deferProductJson);
  function deferProductJson(_req, res, next) {
    res.locals.productWriteJson = true;
    next();
  }
  app.use("/api/gaeru_ceo/news", express.json({limit:"128kb"}));
  app.use("/api/gaeru_ceo/pages", express.json({limit:"128kb"}));
  app.use("/api/gaeru_ceo/marketing/emails",express.json({limit:"64kb"}));
  const defaultJson = express.json({
    limit: "32kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  });
  const honeypot = createHoneypotShield();
  app.use((req, res, next) => res.locals.productWriteJson ? next() : defaultJson(req, res, next));
  app.use(honeypot);
  const sessionMiddleware = session({
    name: sessionCookieName(config),
    store: sessionStore,
    secret: config.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: config.NODE_ENV === "production" ? true : "auto",
      sameSite: "lax",
      maxAge: 8 * 60 * 60 * 1000,
      path: "/"
    }
  });
  app.use((req, res, next) => {
    const p = req.path;
    if (
      p === "/health" || p === "/livez" || p === "/readyz" || p === "/healthz" ||
      /^\/api\/payments\/(?:(?:momo|zalopay|vnpay)\/ipn|bank_transfer\/webhook)$/.test(p) ||
      /^\/(?:assets\/|media\/|gaeru_ceo\/assets\/|favicon\.|apple-touch-icon)|(?:^\/[^/]+\.(?:js|css|webp|avif|woff2?|png|jpe?g|svg|ico)$)|^\/api\/(?:catalog-images|news-images|home-banner\/images)\//i.test(p)
    ) {
      return next();
    }
    // Never read an unprefixed legacy session as a production authentication fallback.
    expireLegacySessionCookies(req, res, config);
    return sessionMiddleware(req, res, next);
  });

  app.use(async(req,res,next)=>{try{const pathname=req.path.toLowerCase();if(req.session?.admin&&pathname.startsWith('/api/')){const record=await require('./admin-configuration').readRecord(pool,config,'security');req.adminSessionLimits=record.data;}require('./admin-session-policy').adminSessionPolicy(req,res,next);}catch(error){next(error);}});
  app.use(config.accountSecurity.sessionGuard);
  app.use("/api/account-security",config.accountSecurity.router);
  app.use("/api/account-deletion",require("./account-retention").createDeletionConfirmation(pool,config));
  app.get("/api/health", async (req, res) => {
    try {
      await pool.query("SELECT 1");
      const headers = {
        'Cache-Control': 'no-store',
        'X-GAERU-Web-TLS': req.secure ? 'observed_https' : 'observed_http'
      };
      if (req.session?.admin) {
        const fsMedia = require('./lib/filesystem-media').status();
        headers['X-GAERU-Media-Backend'] = fsMedia.provider + '-' + (fsMedia.verified ? 'ready' : 'unverified');
        headers['X-GAERU-Media-Local-References'] = require('./media-storage-audit').auditStatus().state;
        headers['X-GAERU-Media-Volume'] = fsMedia.volumeFingerprint || 'unverified';
        headers['X-GAERU-Media-Error'] = fsMedia.errorCode || 'none';
        headers['X-GAERU-Media-Persistence'] = fsMedia.verified ? (fsMedia.persistenceMarkerFound ? 'seen' : 'new') : 'unverified';
      }
      res.set(headers).json({ status: "ok" });
    } catch (_error) {
      res.set({ 'Cache-Control': 'no-store' }).status(503).json({
        status: "error",
        error: "DB_UNAVAILABLE",
        message: "Cơ sở dữ liệu hiện không khả dụng."
      });
    }
  });

  app.get('/api/bot-protection',(_req,res)=>res.set('Cache-Control','no-store').json({enabled:Boolean(config.TURNSTILE_SITE_KEY&&config.TURNSTILE_SECRET_KEY&&config.PUBLIC_BASE_URL)}));
  app.get("/api/csrf", (req, res) => { req.session.shoppingChatOwner ||= require("node:crypto").randomUUID();
    const csrfToken = getCsrfToken(req);
    req.session.save((error) => {
      if (error) return res.status(500).json({ error: "Không thể khởi tạo phiên bảo mật." });
      res.json({ csrfToken });
    });
  });

  const { sseHandler } = require("./realtime-sse");
  app.get("/api/realtime", sseHandler);

  const { getFailoverSync } = require("./failover-sync");
  const failoverSync = getFailoverSync(config, pool);
  app.locals.failoverSync = failoverSync;

  app.get("/health", (_req, res) => {
    res.set({ 'Cache-Control': 'no-store' }).json({ status: "ok" });
  });

  app.get("/api/failover-status", createAdminAccess(pool, config), requirePermission('dashboard.read'), async (_req, res) => {
    res.set({ 'Cache-Control': 'no-store' });
    res.json(await failoverSync.refreshStatus());
  });

  app.use("/api/auth", createAdminAuthRouter(config, pool));
  app.use("/api/customer/cart", require("./customer-cart").createCustomerCartRouter(pool));
  app.use("/api/customer", createCustomerExperience(pool, { inventory, audit: appendAudit }));
  app.use("/api/customer/care", createCareCustomerApi(pool, config));
  app.use("/api/customer/warranties", createWarrantyCustomerApi(pool));
  app.use("/api/warranty-requests", createWarrantyPublicApi(pool, config));
  app.use("/api/customer-auth",require("./checkout-account").setupRouter(pool,config));
  app.use("/api/customer-auth/contact-change", createContactChangeApi(pool, {smtpConfig:config.smtp,mailer:customerMailer,config}));
  const customerOAuthRouter = require("./customer-oauth").createCustomerOAuthRouter(pool, {
    config,
    accountSecurity: config.accountSecurity,
    oauthClient: oauthClient || config.oauthClient || null,
    startCustomerSession: require("./customer-auth").startCustomerSession
  });
  app.use("/api/customer-auth/oauth", customerOAuthRouter);
  if (customerOAuthRouter.handleRedirectCallback) {
    const gisRedirectMiddlewares = [
      ...(customerOAuthRouter.oauthLimit ? [customerOAuthRouter.oauthLimit] : []),
      express.urlencoded({ extended: false, limit: '32kb' }),
      customerOAuthRouter.handleRedirectCallback
    ];
    app.post(['/auth/google', '/account.html', '/tai-khoan', '/account'], ...gisRedirectMiddlewares);
  }
  const linkRequiredLimit = rateLimit({
    ...require('./security-hardening').sharedStore(pool, config || {}, 'link-required'),
    windowMs: 15 * 60 * 1000,
    limit: config?.NODE_ENV === 'test' || process.env.NODE_ENV === 'test' ? 500 : 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  });
  app.get('/account/link-required', linkRequiredLimit, (req, res) => {
    res.set('Cache-Control', 'no-store');
    // GAERU-FIND-P03-020: Never mutate session state via unauthenticated GET in production
    if ((config?.NODE_ENV || process.env.NODE_ENV) === 'production') {
      return res.redirect(303, '/account.html?linkRequired=1');
    }
    const email = typeof req.query.email === 'string' ? req.query.email.trim().slice(0, 254) : '';
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (req.session && validEmail && !req.session.pendingOAuthLink?.googleSub) {
      req.session.pendingOAuthLink = {
        email,
        provider: 'google',
        createdAt: Date.now()
      };
      return req.session.save(() => res.redirect(303, '/account.html?linkRequired=1'));
    }
    return res.redirect(303, '/account.html?linkRequired=1');
  });
  app.post('/api/auth/link-google', requireCsrf, customerOAuthRouter.handleLinkGoogle);
  app.post('/api/auth/unlink-google', requireCsrf, customerOAuthRouter.handleUnlinkGoogle);

  app.get('/api/me', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const sessionCustomer = req.session?.customer;
      if (!sessionCustomer?.id) return res.status(401).json({ error: 'Chưa đăng nhập' });
      const fresh = (await pool.query(
        `SELECT id, full_name AS "fullName", email, phone,
                email_verified_at IS NOT NULL AS "emailVerified",
                phone_invalid_at AS "phoneInvalidAt", created_at AS "createdAt",
                google_id AS "googleId", reg_email_failed_at AS "regEmailFailedAt"
         FROM customers WHERE id = $1 AND active = true AND deleted_at IS NULL`,
        [sessionCustomer.id]
      )).rows[0];
      if (!fresh) {
        delete req.session.customer;
        return res.status(401).json({ error: 'Chưa đăng nhập' });
      }
      const { checkCustomerPhoneStatus, checkCustomerRegEmailStatus, autoLockAccount } = require('./customer-lifecycle');
      const phoneStatus = checkCustomerPhoneStatus({
        phone: fresh.phone,
        phone_invalid_at: fresh.phoneInvalidAt,
        created_at: fresh.createdAt
      });
      if (phoneStatus.isExpired) {
        try { await autoLockAccount(pool, fresh.id, 'invalid_phone_timeout'); } catch (_) {}
        delete req.session.customer;
        return res.status(401).json({ error: 'Tài khoản đã bị tự động khóa do chưa cập nhật số điện thoại hợp lệ trong vòng 12 giờ.' });
      }
      const regEmailStatus = checkCustomerRegEmailStatus({
        google_id: fresh.googleId,
        reg_email_failed_at: fresh.regEmailFailedAt
      });
      if (regEmailStatus.isExpired) {
        try { await autoLockAccount(pool, fresh.id, 'reg_email_failed_timeout'); } catch (_) {}
        delete req.session.customer;
        return res.status(401).json({ error: 'Tài khoản đã bị tự động khóa do không thể gửi email thông báo đăng ký trong vòng 12 giờ.' });
      }
      const publicCustomer = {
        id: fresh.id,
        fullName: fresh.fullName,
        email: fresh.email,
        phone: fresh.phone,
        emailVerified: Boolean(fresh.emailVerified)
      };
      req.session.customer = publicCustomer;
      res.json({
        ...publicCustomer,
        displayName: fresh.fullName || fresh.email,
        ...(phoneStatus.isWarning ? { phoneWarning: true, phoneWarningRemainingHours: phoneStatus.remainingHours } : {}),
        ...(regEmailStatus.isWarning ? { regEmailWarning: true, regEmailWarningRemainingHours: regEmailStatus.remainingHours } : {})
      });
    } catch (e) {
      next(e);
    }
  });

  app.post('/auth/logout', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const secFetchSite = String(req.get('sec-fetch-site') || '').trim().toLowerCase();
    if (secFetchSite && !['same-origin', 'none'].includes(secFetchSite)) {
      return res.sendStatus(403);
    }

    const trustedOrigins = new Set();
    const trustedHosts = new Set();
    const rawHost = String(req.get('host') || '').trim();
    if (rawHost) {
      try {
        const proto = req.protocol === 'https' ? 'https:' : 'http:';
        const parsedReqHost = new URL(`${proto}//${rawHost}`);
        trustedHosts.add(parsedReqHost.host.toLowerCase());
        trustedOrigins.add(`${parsedReqHost.protocol}//${parsedReqHost.host}`.toLowerCase());
      } catch {
        return res.sendStatus(403);
      }
    }
    if (config.PUBLIC_BASE_URL) {
      try {
        const parsedPublic = new URL(config.PUBLIC_BASE_URL);
        trustedHosts.add(parsedPublic.host.toLowerCase());
        trustedOrigins.add(parsedPublic.origin.toLowerCase());
      } catch {}
    }

    const matchesTrustedOrigin = (rawUrl) => {
      try {
        const parsed = new URL(String(rawUrl));
        if (!['http:', 'https:'].includes(parsed.protocol)) return false;
        const normalizedOrigin = parsed.origin.toLowerCase();
        return trustedOrigins.has(normalizedOrigin);
      } catch {
        return false;
      }
    };

    const origin = req.get('origin');
    const referer = req.get('referer');
    if (origin) {
      if (!matchesTrustedOrigin(origin)) return res.sendStatus(403);
    } else if (referer) {
      if (!matchesTrustedOrigin(referer)) return res.sendStatus(403);
    }

    const providedCsrf = String(req.get('x-csrf-token') || req.body?._csrf || '');
    const sessionCsrf = String(req.session?.csrfToken || '');
    const crypto = require('node:crypto');
    const hasValidCsrf = Boolean(
      providedCsrf &&
      sessionCsrf &&
      Buffer.byteLength(providedCsrf) === Buffer.byteLength(sessionCsrf) &&
      crypto.timingSafeEqual(Buffer.from(providedCsrf), Buffer.from(sessionCsrf))
    );
    const hasLogoutHeader = req.get('x-gaeru-action') === 'logout';

    if (!origin && !referer && !hasValidCsrf && !hasLogoutHeader) {
      return res.sendStatus(403);
    }
    if (providedCsrf && sessionCsrf && !hasValidCsrf) {
      return res.sendStatus(403);
    }

    req.session.regenerate((err) => {
      if (err) return next(err);
      clearSessionCookies(req, res, config);
      res.sendStatus(204);
    });
  });
  app.use("/api/customer-auth", createCustomerAuthRouter(pool, {
    config,
    accountSecurity:config.accountSecurity,
    smtpConfig: config.smtp,
    mailer: customerMailer,
    isTest: config?.NODE_ENV === "test"
  }));
  app.use("/api/gaeru_ceo", createAdminAccess(pool, config), adminPolicy, (req,res,next)=>{
    if (['POST','PUT','PATCH','DELETE'].includes(req.method)) return requireCsrf(req,res,next);
    next();
  });
  const productWriteBody = express.Router();
  productWriteBody.use(
    requirePermission("catalog.write"),
    express.json({ limit: "16mb" }),
    honeypot
  );
  app.use((req, res, next) => res.locals.productWriteJson ? productWriteBody(req, res, next) : next());
  app.get("/api/gaeru_ceo/system-health", async (req, res, next) => {
    try {
      const health = await getSystemHealth(pool, config, req);
      res.set("Cache-Control", "no-store").json(health);
    } catch (err) {
      next(err);
    }
  });
  app.use('/api/gaeru_ceo', require('./operations-queues').createOperationsQueues(pool, config));
  app.use("/api/gaeru_ceo", require("./media-diagnostics").createMediaDiagnostics());
  app.use('/api/gaeru_ceo', require('./ai-knowledge-admin').createKnowledgeAdmin(pool));
  app.use('/api/gaeru_ceo/internal-ai', require('./internal-ai').createInternalAiRouter(pool, config));
  app.use('/api/gaeru_ceo', require('./chat-compression-admin').createChatCompressionAdmin(pool));
  app.use("/api/gaeru_ceo", require("./file-library").createFileLibrary(pool, config));
  app.use("/api/gaeru_ceo", require("./site-pages").createPagesAdmin(pool));
  app.use("/api/gaeru_ceo", require("./order-review").reviewRouter(pool,config));
  app.use("/api/gaeru_ceo", require("./order-after-sales").afterSalesRouter(pool));
  app.use("/api/gaeru_ceo", require("./cod-return-intake").createCodReturnIntake(pool));
  const rmaApi = require("./rma-tickets").createRmaApi(pool, config);
  app.use("/api", rmaApi.publicApi);
  app.use("/api/gaeru_ceo", rmaApi.admin);
  app.use("/api/gaeru_ceo", require("./order-print").createOrderPrint(pool));
  app.use("/api/gaeru_ceo", require("./shipping-choice").createShippingAdmin(pool,config));
  const shippingMgmt = require("./shipping-management").createShippingManagement(pool, config, { finance: { receiptTotal, recordFullOrderPayment } });
  app.use("/api/gaeru_ceo", shippingMgmt.admin);
  app.use("/api", shippingMgmt.publicApi);
  const trackingApi = require("./tracking-api").createTrackingApi(pool, config);
  app.use("/api", trackingApi);
  app.use("/api/gaeru_ceo", require("./payment-channels").createPaymentAdmin(pool,config,{finance:{receiptTotal,recordFullOrderPayment}}));
  app.use("/api/gaeru_ceo", createAdminNotifications(pool,config));
  app.use("/api/gaeru_ceo",require("./account-retention").createRetentionAdmin(pool,config,customerMailer));
  app.use("/api/gaeru_ceo", createStaffApi(pool, config));
  app.use("/api/gaeru_ceo", createOperationsApi(pool));
  app.use("/api/gaeru_ceo", require("./inventory-forecast").createInventoryForecastApi(pool));
  // /api/gaeru_ceo mount above already registers both /forecast* and /inventory/forecast* routes.
  app.use("/api/gaeru_ceo", createFinanceApi(pool));
  app.use("/api/gaeru_ceo", createCareAdminApi(pool, config));
  app.use("/api/gaeru_ceo", createOwnerApi(pool, config));
  app.use("/api/gaeru_ceo", createWarrantyAdminApi(pool));
  app.use("/api/gaeru_ceo", createBusinessApi(pool, config));
  app.use("/api/gaeru_ceo", createNewsAI(pool,config));
  app.use("/api/gaeru_ceo", createNewsAdminApi(pool));
  app.use("/api", createNewsPublicApi(pool));
  app.use("/api/gaeru_ceo",require("./admin-configuration").createAdminConfiguration(pool,config));
  app.use('/api/gaeru_ceo',require('./tiktok-ads').createTikTokAdsAdmin(pool,config));
  const emailMarketing=require("./email-marketing").createEmailMarketing(pool,config,{mailer:customerMailer});
  app.use("/api/gaeru_ceo",emailMarketing.admin);
  app.use("/api/marketing-email",emailMarketing.publicApi);
  const chat=require("./shopping-chat").createShoppingChat(pool,config);app.use("/api/shopping-chat",chat.publicApi);app.use("/api/gaeru_ceo",chat.admin);
  const realtime=require("./realtime-sse").createRealtimeRouter({pool,config});
  app.use("/api/gaeru_ceo",realtime.adminRouter);
  app.use("/api/shopping-chat",realtime.publicRouter);
  app.use("/api/customer",realtime.publicRouter);
  const homeBanner=require("./home-banner").createHomeBanner(pool);
  app.use("/api/gaeru_ceo",homeBanner.admin);
  app.use("/api",homeBanner.publicApi);
  const marketing=require("./marketing").createMarketing(pool);
  app.use("/api/gaeru_ceo",marketing.admin);
  app.use("/api/customer/marketing",marketing.customer);
  const abandonedCart=require("./abandoned-cart").createAbandonedCartApi(pool,config,{mailer:customerMailer});
  app.use("/api/gaeru_ceo",abandonedCart.admin);
  app.use("/api/abandoned-cart",abandonedCart.publicApi);
  const barcode=require("./barcode-api").createBarcodeApi(pool,config);
  app.use("/api/gaeru_ceo",barcode.admin);
  const omnichannel=require("./omnichannel-sync").createOmnichannelSync(pool,config);
  app.use("/api/gaeru_ceo",omnichannel.admin);
  app.use("/api",omnichannel.publicApi);
  const loyalty=require("./loyalty-api").createLoyaltyApi(pool);
  app.use("/api/gaeru_ceo",loyalty.admin);
  app.use("/api/customer",loyalty.customer);
  const videos=createCatalogVideos(pool,config);app.use("/api/gaeru_ceo",videos.admin);app.use("/api",videos.publicApi);
  const productWorkspace=createProductWorkspace(pool,config);
  app.use("/api/gaeru_ceo",productWorkspace.admin);
  app.use("/api",productWorkspace.publicApi);
  app.use("/media",productWorkspace.publicMedia);
  app.use("/assets/brand", (_req, res, next) => {
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    next();
  });
  app.use("/assets",rateLimit({windowMs:60000,limit:config.NODE_ENV==="test"||process.env.NODE_ENV==="test"?10000:2400,standardHeaders:"draft-8",legacyHeaders:false}),require("./persistent-assets").serveAssets(pool));
  app.use("/api", (req,res,next)=>{
    if (/^\/gaeru_ceo(?:\/|$)/i.test(req.path) && !req.admin) return res.status(401).json({error:'Vui lòng đăng nhập quản trị viên.'});
    next();
  }, createStoreApi(pool, {
    shippingChoices: true,
    checkoutAccounts: true,
    ordersEnabled: config.STORE_ORDERS_ENABLED,
    getOrdersEnabled: (client=pool) => require("./admin-configuration").getOrdersEnabled(client,config),
    vnpayConfig: config.vnpay || null,
    getVnpayConfig: (client=pool) => require("./admin-configuration").getVnpay(client,config),
    getPaymentChannels: (client=pool) => require("./payment-channels").getCheckoutPaymentChannels(client,config,config.vnpay||null),
    paymentFetcher: config.paymentFetcher,
    publicBaseUrl: config.PUBLIC_BASE_URL || "https://gaeru.com",
    inventory,
    audit: appendAudit,
    config,
    misaFetcher: config.misaFetcher,
    finance: { receiptTotal, recordFullOrderPayment }
  }));
  // Mount public bundle quote APIs after store-api so GET /api/products/:slug/bundles keeps store cache headers.
  app.use("/api", marketing.publicApi);
  app.use("/api", (_req, res) => res.status(404).json({ error: "Không tìm thấy API." }));

  app.use((req, res, next) => {
    if (/^\/(?:src|db|node_modules|tests?)(?:\/|$)|^\/(?:package(?:-lock)?\.json|\.env)/i.test(req.path)) {
      return res.set('Cache-Control', 'no-store').sendStatus(404);
    }
    next();
  });

  const managementAssets=new Set(['marketing-home-banner.js','marketplace-sync.js','marketplace-sync.css','ai-knowledge.js','operational-tools.js','operational-tools.css','chat-compression-jobs.js','barcode.js','file-library.js','file-library.css','pages.js','order-print.js','after-sales.js','cod-return.js','orders-workspace.css','order-review.js','admin.css','admin.js','business.js','care.js','enterprise.css','enterprise.js','news-ai.css','news.js','owner.js','product-editor.css','product-editor.js','description-editor.js','warranty.js','notifications.js','notifications.css','admin-ui.js','admin-refinement.css','admin-workspace.css','admin-mobile.css','configuration.js','tiktok-ads.js','marketing.js','email-marketing.js','shopping-chat.js','shopping-chat.css','pwa-install.js','internal-ai.js','internal-ai.css']);
  const projectRoot=path.join(__dirname,'..'),adminRoot=path.join(projectRoot,'admin');
  const managementAssetRoots=new Map([...managementAssets].map(f=>[f,fs.existsSync(path.join(adminRoot,f))?adminRoot:projectRoot]));
  app.get('/gaeru_ceo/notification-worker.js',(_req,res)=>res.set({'Cache-Control':'no-store','Service-Worker-Allowed':'/gaeru_ceo'}).sendFile('notification-worker.js',{root:adminRoot}));
  app.get(['/gaeru_ceo/manifest.webmanifest','/gaeru_ceo/manifest.json'],(_req,res)=>res.set({'Content-Type':'application/manifest+json; charset=utf-8','Cache-Control':'no-store'}).sendFile('manifest.webmanifest',{root:adminRoot}));
  const qrBufferCache = new Map();
  const qrRateLimit = rateLimit({
    ...require('./security-hardening').sharedStore(pool, config || {}, 'pwa-qr'),
    windowMs: 60000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  });
  app.get('/gaeru_ceo/pwa-qr.png', qrRateLimit, async(req,res,next)=>{
    try{
      const QRCode=require('qrcode');
      const isProd = (config?.NODE_ENV || process.env.NODE_ENV) === 'production';
      const baseOrigin=(()=>{try{return new URL(config.PUBLIC_BASE_URL||'https://gaeru.com');}catch{return new URL('https://gaeru.com');}})();
      const isTrustedQrHost=h=>{const v=String(h||'').toLowerCase();return Boolean(v&&(v===baseOrigin.hostname.toLowerCase()||v==='gaeru.com'||v.endsWith('.gaeru.com')||(!isProd&&(v==='localhost'||v==='127.0.0.1'))));};
      const reqHostUrl=(()=>{try{return new URL('http://'+String(req.get('host')||'').trim());}catch{return null;}})();
      let target=(!isProd&&reqHostUrl&&isTrustedQrHost(reqHostUrl.hostname))?`${req.protocol}://${reqHostUrl.host}/gaeru_ceo`:`${baseOrigin.origin}/gaeru_ceo`;
      if(typeof req.query.url==='string'&&/^https?:\/\//i.test(req.query.url)){
        try{
          const parsed=new URL(req.query.url);
          const host=parsed.hostname.toLowerCase();
          if(isTrustedQrHost(host)&&(!isProd||parsed.protocol==='https:')){
            target=parsed.href;
          }
        }catch(_){}
      }
      let buf = qrBufferCache.get(target);
      if (!buf) {
        buf = await QRCode.toBuffer(target,{width:280,margin:1,errorCorrectionLevel:'M',color:{dark:'#0f172a',light:'#ffffff'}});
        if (qrBufferCache.size >= 24) qrBufferCache.delete(qrBufferCache.keys().next().value);
        qrBufferCache.set(target, buf);
      }
      res.set({'Content-Type':'image/png','Cache-Control':'private, max-age=300','Vary':'Host'}).send(buf);
    }catch(err){next(err);}
  });
  app.get('/gaeru_ceo/assets/zxing-browser.min.js',(_req,res)=>res.set('Cache-Control','no-store').sendFile('zxing-browser.min.js',{root:path.join(projectRoot,'node_modules','@zxing','browser','umd')}));
  const staticAssetCache = require('./lib/static-asset-cache');
  app.get('/gaeru_ceo/assets/:file',(req,res,next)=>{
    const rootDir=managementAssetRoots.get(req.params.file);
    if(!rootDir)return res.sendStatus(404);
    return staticAssetCache.serveSingleAsset(req,res,next,rootDir,req.params.file,{isPrivate:true});
  });
  app.get(["/gaeru_ceo/products/new","/gaeru_ceo/products/:id/edit"],(_req,res,next)=>{
    try{
      const html=staticAssetCache.renderStampedAdminHtml(path.join(adminRoot,"product-editor.html"),{projectRoot,managementAssetRoots});
      res.set("Cache-Control","no-store").type("html").send(html);
    }catch(error){next(error);}
  });
  app.get("/gaeru_ceo", (_req, res, next) => {
    try {
      const html = staticAssetCache.renderStampedAdminHtml(path.join(adminRoot, "index.html"), { projectRoot, managementAssetRoots });
      res.set("Cache-Control", "no-store").type("html").send(html);
    } catch (error) { next(error); }
  });
  app.get('/favicon.ico', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.sendFile('gaeru-app-192.png', { root: path.join(projectRoot, 'assets', 'brand') }, error => {
      if (error && !res.headersSent) res.status(204).end();
    });
  });
  app.get('/dict/shared-template.dict', require('./lib/compression-dictionary').serveDictionaryRoute);
  app.use(require('./lib/early-hints').earlyHintsMiddleware);
  app.use(require('./traffic-tracker').createTrafficTracker(pool));
  app.use(require('./site-pages').pageMetadata(pool));
  app.use(require('./clean-routes').cleanRoutes(new URL(config.PUBLIC_BASE_URL||'https://gaeru.com').origin));

  app.use(require('./cache').smartPageCache());
  app.use(require('./product-guides').createProductGuidePages(pool));
  app.get(['/dang-ky-bao-hanh','/dang-ky-bao-hanh/','/warranty-activation.html'],(_req,res)=>{res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}).type('html').send(require('./clean-routes').readHtmlTemplate('warranty-activation.html'));});
  app.get(['/doi-tra','/doi-tra/'],(_req,res)=>res.redirect(302,'/tra-cuu-don-hang#rma-section'));
  app.get(['/chinh-sach/khieu-nai','/chinh-sach/khieu-nai/'],(_req,res)=>res.redirect(301,'/khieu-nai'));
  app.get(['/account','/account/'],(req,res)=>{const idx=req.originalUrl.indexOf('?');res.redirect(302,'/tai-khoan'+(idx>=0?req.originalUrl.slice(idx):''));});
  app.use(require("./site-pages").createPagesPublic(pool));
  app.use(require("./sitemap").createSitemap(pool,config.PUBLIC_BASE_URL));
  app.use(require("./seo-pages").createSeoPages(pool,config.PUBLIC_BASE_URL));
  app.use((req,res,next)=>{
    let pathname=req.path;
    try {
      for(let i=0;i<4;i++){const decoded=decodeURIComponent(pathname);if(decoded===pathname)break;pathname=decoded;}
      pathname=path.posix.normalize(pathname.replace(/\\/g,'/'));
    } catch {return res.set('Cache-Control','no-store').sendStatus(404);}
    const publicFiles=require('./public-files');
    const isFile=pathname==='/' || publicFiles.has(pathname.slice(1));
    const isAsset=pathname==='/assets/data/vietnam-addresses.json' || (pathname.startsWith('/assets/') || pathname.startsWith('/public/')) && /\.(?:png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|mp4|webm|vtt|pdf)$/i.test(pathname);
    if(!isFile&&!isAsset){
      if((req.method==='GET'||req.method==='HEAD')&&!pathname.startsWith('/api/')&&!pathname.startsWith('/gaeru_ceo')&&!/\.[a-z0-9]{1,8}$/i.test(pathname)&&!pathname.startsWith('/.')&&req.accepts(['html','json'])==='html'){
        return res.status(404).set('Cache-Control','no-store').set('X-Robots-Tag','noindex').type('html').send(require('./error-pages').renderStorefrontErrorHtml({status:404}));
      }
      return res.set('Cache-Control','no-store').sendStatus(404);
    }
    next();
  });

  app.use(require('./clean-routes').staticHtml);
  app.use(require('./lib/static-asset-cache').createStaticAssetMiddleware(path.join(__dirname, ".."), require('./public-files')));
  app.use(express.static(path.join(__dirname, ".."), {
    dotfiles: "deny",
    index: "index.html",
    setHeaders(res, file) {
      if (/\.vtt$/i.test(file)) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      } else if (/-[0-9a-f]{8,32}\.(?:js|css|webp|png|jpe?g|woff2?|avif)$/i.test(file)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.(?:js|css|webp|png|jpe?g|woff2?)$/i.test(file)) {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      }
      if (path.extname(file) === '.html') {
        res.setHeader('Cache-Control', 'no-cache');
      }
      if (['account.html', 'account.js', 'checkout.html', 'cart.html', 'payment-result.html', 'checkout-flow.js', 'payment-result.js', 'account-security.js', 'account-deletion.js'].includes(path.basename(file))) {
        res.setHeader('Cache-Control', 'no-store');
      }
    },
    etag: true,
    lastModified: true,
    maxAge: 0
  }));

  app.use((error, req, res, _next) => {
    if (res.headersSent) return;
    res.removeHeader('ETag');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('CDN-Cache-Control', 'no-store');
    res.set('Cloudflare-CDN-Cache-Control', 'no-store');
    res.type('application/json');
    if(error.code==='IMAGE_PROCESSING_BUSY')return res.status(503).json({error:'Đang tối ưu nhiều ảnh. Vui lòng thử lại sau.'});
    if(error.code==='MEDIA_STORAGE_UNAVAILABLE')return res.status(503).json({error:'Chưa lưu được tệp vào kho lưu trữ. Vui lòng thử lại.'});
    const status = Number.isInteger(error.status) ? error.status : error.statusCode;
    if ((error.name === 'ZodError' || Array.isArray(error.issues)) && (!status || status >= 500)) {
      return res.status(400).json({ error: 'Dữ liệu hoặc tham số yêu cầu chưa hợp lệ.' });
    }
    if (error.code && typeof error.code === 'string') {
      if (error.code === '40P01' || error.code === '40001') {
        return res.status(409).json({ error: 'Hệ thống đang xử lý đồng thời yêu cầu khác. Vui lòng thử lại sau giây lát.' });
      }
      const isCodRelated = ['cod_settlement_allocations', 'cod_settlement_batches', 'carrier_shipments', 'sales_receipts'].includes(error.table) ||
        (typeof error.constraint === 'string' && /cod_settlement|cap_check|sales_receipts/.test(error.constraint));
      if (isCodRelated) {
        if (error.code === '23505') {
          const msg = error.table === 'cod_settlement_allocations' || (typeof error.constraint === 'string' && error.constraint.includes('cod_settlement_allocations'))
            ? 'Đơn hàng này đã có chứng từ phân bổ đối soát COD trong hệ thống.'
            : error.table === 'cod_settlement_batches' || (typeof error.constraint === 'string' && error.constraint.includes('cod_settlement_batches'))
            ? 'Mã giao dịch sao kê đã được sử dụng cho một lô đối soát khác của hãng này.'
            : 'Chứng từ thu tiền hoặc mã đối soát thanh toán đã tồn tại trong sổ quỹ.';
          return res.status(409).json({ error: msg });
        }
        if (error.code === '23514') {
          const msg = (typeof error.constraint === 'string' && error.constraint.includes('cap_check'))
            ? 'Tổng tiền phân bổ vượt quá tổng tiền sao kê khai báo của lô đối soát.'
            : 'Trạng thái đối soát của vận đơn không hợp lệ.';
          return res.status(409).json({ error: msg });
        }
      }
    }
    if ([501,502,503,504].includes(status)) return res.status(status).json({ error: error.message || (status===501 ? 'Chức năng chưa được hỗ trợ hoặc chưa nghiệm thu.' : (status===504 ? 'Dịch vụ kết nối phản hồi quá chậm. Vui lòng thử lại.' : 'Dịch vụ kết nối chưa trả dữ liệu hợp lệ. Vui lòng thử lại.')) });
    if (status >= 400 && status < 500) {
      const isSyntaxOrBody = error instanceof SyntaxError || error.type === 'entity.parse.failed' || status === 413 || !error.message;
      return res.status(status).json({ error: status === 413 ? "Dữ liệu gửi lên quá lớn." : (isSyntaxOrBody ? "Yêu cầu không hợp lệ." : error.message) });
    }
    const isProd = (config?.NODE_ENV || process.env.NODE_ENV) === 'production';
    logger.emitLog('error', 'http.request_failed', {
      requestId: req?.requestId || null,
      traceId: req?.traceId || null,
      method: req?.method || 'UNKNOWN',
      path: String(req?.originalUrl || req?.url || '').split('?')[0],
      name: error.name || 'Error',
      code: error.code || 'INTERNAL_ERROR',
      message: error.message || '',
      ...(isProd ? {} : { stack: error.stack })
    });
    // REM-064: Never echo raw internal/SQL error messages to any client (including staff); return generic message + requestId
    res.status(500).json({
      error: "Đã xảy ra lỗi hệ thống. Vui lòng thử lại sau.",
      requestId: req?.requestId || null
    });
  });

  return app;
}

module.exports = { createApp, attachTransactionalCacheInvalidation };
