const { rateLimit } = require('express-rate-limit');

// In-memory security shield metrics
const securityMetrics = {
  threatsBlocked: 0,
  lastIncident: null,
  activeSince: Date.now()
};

// Patterns for detecting web path traversal attacks
const MALICIOUS_PATH_PATTERNS = [
  /(?:\.\.[/\\])+/i,
  /%2e%2e(?:%2f|%5c|[/\\])/i,
  /\/etc\/passwd/i,
  /\/(?:win\.ini|windows\/(?:win\.ini|system32))/i,
  /\.env(?:\.local)?$/i,
  /\/\.git(?:\/|$)/i
];

// Patterns for detecting SQLi and XSS in queries
const MALICIOUS_QUERY_PATTERNS = [
  /\bunion\s+(?:all\s+)?select\b/i,
  /\binformation_schema\b/i,
  /\bwaitfor\s+delay\b/i,
  /\bbenchmark\s*\(\s*[0-9]+/i,
  /\bsleep\s*\(\s*[0-9]+/i,
  /<script\b[^>]*>/i,
  /javascript\s*:\s*[a-z0-9_]/i,
  /\bon(?:error|load|click)\s*=/i
];

const SCANNER_UA_PATTERN = /^(?:nikto|sqlmap|masscan|wpscan|acunetix|dirbuster|gobuster|havij)/i;

/**
 * Web Application Firewall (WAF) & Anti-Hack Shield middleware
 */
function createWafShield() {
  return function wafShield(req, res, next) {
    const rawUrl = req.originalUrl || req.url || '';
    const pathOnly = rawUrl.split('?')[0];
    const ua = req.get('user-agent') || '';

    // 1. Block Malicious Vulnerability Scanners
    if (ua && SCANNER_UA_PATTERN.test(ua)) {
      securityMetrics.threatsBlocked++;
      securityMetrics.lastIncident = { type: 'scanner_blocked', target: req.path, time: new Date().toISOString() };
      return res.status(403).json({
        error: 'Truy cập bị từ chối bởi lá chắn bảo mật web (WAF Scanner Block).',
        code: 'WAF_SCANNER_BLOCKED'
      });
    }

    const decodeRepeated = (input, maxPasses = 3) => {
      let cur = String(input || '');
      for (let i = 0; i < maxPasses; i++) {
        try {
          const next = decodeURIComponent(cur);
          if (next === cur) break;
          cur = next;
        } catch {
          break;
        }
      }
      return cur;
    };

    // 2. Block Path Traversal Attempts on requested path (multi-decoded to defeat double encoding)
    const decodedPath = decodeRepeated(pathOnly, 3);
    for (const pattern of MALICIOUS_PATH_PATTERNS) {
      if (pattern.test(pathOnly) || pattern.test(decodedPath)) {
        securityMetrics.threatsBlocked++;
        securityMetrics.lastIncident = { type: 'path_traversal_blocked', target: req.path, time: new Date().toISOString() };
        return res.status(403).json({
          error: 'Truy cập bị từ chối bởi lá chắn bảo mật web (WAF Path Traversal Protection).',
          code: 'WAF_PATH_BLOCKED'
        });
      }
    }

    // 3. Block SQLi and XSS Injection Probes in Query String (multi-decoded up to 3 passes)
    const queryString = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
    if (queryString) {
      const decodedQuery = decodeRepeated(queryString.replace(/\+/g, ' '), 3).replace(/\+/g, ' ');
      for (const pattern of MALICIOUS_QUERY_PATTERNS) {
        if (pattern.test(decodedQuery)) {
          securityMetrics.threatsBlocked++;
          securityMetrics.lastIncident = { type: 'injection_blocked', target: req.path, time: new Date().toISOString() };
          return res.status(403).json({
            error: 'Truy cập bị từ chối bởi lá chắn bảo mật web (WAF Injection Protection).',
            code: 'WAF_INJECTION_BLOCKED'
          });
        }
      }
    }

    next();
  };
}

/**
 * Honeypot Anti-Spam Field Detection on Forms
 */
function createHoneypotShield() {
  return function honeypotShield(req, res, next) {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body && typeof req.body === 'object') {
      const honeypot = req.body._website_hp || req.body.website_trap || req.body.__spamtrap;
      if (honeypot && String(honeypot).trim() !== '') {
        securityMetrics.threatsBlocked++;
        securityMetrics.lastIncident = { type: 'spam_honeypot_caught', target: req.path, time: new Date().toISOString() };
        return res.status(400).json({
          error: 'Yêu cầu không hợp lệ. Hãy tải lại trang.',
          code: 'SPAM_REJECTED'
        });
      }
    }
    next();
  };
}

function isPublicCachedRead(req) {
  if (!req || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  if (req.query && req.query.q !== undefined && req.query.q !== '') return false;
  const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
  return (
    fullPath === '/api/products' ||
    /^\/api\/products\/[^/]+(?:\/bundles)?$/.test(fullPath) ||
    fullPath === '/api/search-index.json' ||
    fullPath === '/api/settings/public' ||
    /^\/api\/news(?:\/[^/]+)?$/.test(fullPath) ||
    /^\/api\/news-images\/[^/]+$/.test(fullPath) ||
    /^\/api\/home-banner\/images\/[^/]+$/.test(fullPath) ||
    fullPath === '/api/health' ||
    fullPath === '/api/bot-protection'
  );
}

/**
 * Adaptive Rate Limiter for API endpoints (Anti-DDoS / Flood Shield)
 */
function createDdosShield(config = {}, pool = null) {
  const isTest = config.NODE_ENV === 'test' || process.env.NODE_ENV === 'test';
  const customLimit = Number(config?.DDOS_RATE_LIMIT || process.env.DDOS_RATE_LIMIT);
  const defaultLimit = Number.isFinite(customLimit) && customLimit > 0 ? customLimit : 3000;
  const { sharedStore } = require('./security-hardening');
  const commonOptions = {
    windowMs: 60000, // 1 minute
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, default: true },
    message: {
      error: 'Quá nhiều yêu cầu cùng lúc. Hệ thống phòng vệ chống DDoS đã tạm chặn để bảo vệ máy chủ. Vui lòng thử lại sau 1 phút.',
      code: 'DDOS_RATE_LIMITED'
    }
  };
  const sharedLimiter = rateLimit({
    ...commonOptions,
    ...sharedStore(pool, config, 'ddos-shield'),
    limit: isTest ? 10000 : defaultLimit // Generous limit for high-traffic browsing and polling
  });
  const memoryReadLimiter = rateLimit({
    ...commonOptions,
    limit: isTest ? 10000 : defaultLimit * 2
  });
  return (req, res, next) => (isPublicCachedRead(req) ? memoryReadLimiter : sharedLimiter)(req, res, next);
}

/**
 * Sensitive Endpoints Rate Limiter (Brute-Force & Credential Stuffing Shield)
 */
function createAuthBruteForceShield(config = {}, pool = null) {
  const isTest = config.NODE_ENV === 'test' || process.env.NODE_ENV === 'test';
  const { sharedStore } = require('./security-hardening');
  return rateLimit({
    ...sharedStore(pool, config, 'auth-brute-force'),
    windowMs: 900000, // 15 minutes
    limit: isTest ? 5000 : 60, // 60 requests per 15 mins for auth routes
    // Session/config reads and successful writes are not failed login attempts.
    skip: req => ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || ['/logout', '/activity'].includes(req.path),
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, default: true },
    message: {
      error: 'Phát hiện quá nhiều lần đăng nhập không thành công. Lá chắn chống dò mật khẩu (Anti-Brute Force) đã kích hoạt. Vui lòng thử lại sau 15 phút.',
      code: 'AUTH_RATE_LIMITED'
    }
  });
}

/**
 * Get current system health & security shield status
 */
async function getSystemHealth(pool, config = {}, request = null) {
  const startDb = Date.now();
  let dbStatus = 'connected';
  let dbLatency = 0;
  try {
    await pool.query('SELECT 1');
    dbLatency = Math.max(1, Date.now() - startDb);
  } catch (err) {
    dbStatus = 'unavailable';
  }

  const memory = process.memoryUsage();
  const uptimeSeconds = Math.round(process.uptime());

  const customDdos = Number(config?.DDOS_RATE_LIMIT || process.env.DDOS_RATE_LIMIT);
  const effectiveDdos = Number.isFinite(customDdos) && customDdos > 0 ? customDdos : 3000;

  let gpuAi = null;
  try {
    const gpuClient = require('./lib/gpu-ai-client');
    const embedStore = require('./lib/embedding-store');
    const runtime = gpuClient.getGpuAiRuntimeStats();
    const vectors = embedStore.getEmbeddingStoreStats();
    const daemon = gpuClient.isGpuAiEnabled()
      ? await gpuClient.checkGpuHealth({ timeoutMs: 800 })
      : null;
    gpuAi = {
      enabled: runtime.enabled,
      online: Boolean(daemon?.ok),
      mode: daemon?.mode || (runtime.enabled ? 'offline' : 'disabled'),
      device: daemon?.device || null,
      ready: daemon?.ready || null,
      backends: daemon?.backends || null,
      gpu: daemon?.gpu || null,
      thermal: daemon?.thermal || null,
      rssMb: daemon?.rss_kb ? {
        rmbg: Math.round((daemon.rss_kb.rmbg || 0) / 1024),
        embed: Math.round((daemon.rss_kb.embed || 0) / 1024),
        total: Math.round((daemon.rss_kb.total || 0) / 1024)
      } : null,
      stats: daemon?.stats || null,
      uptimeSeconds: daemon?.uptime_s ?? null,
      client: runtime,
      vectorStore: vectors
    };
  } catch (_) {}

  return {
    status: dbStatus === 'connected' ? 'healthy' : 'degraded',
    statusScope: 'database_reachability',
    checks: await require('./operational-health').operationalHealth(pool,config),
    uptimeSeconds,
    gpuAi,
    database: {
      status: dbStatus,
      latencyMs: dbLatency,
      pool: dbStatus==='connected'?'PostgreSQL đang phản hồi':'Chưa kết nối được PostgreSQL',
      tlsStatus: 'not_measured_here'
    },
    security: {
      status: 'protected',
      tlsEnforced: request ? Boolean(request.secure) : null,
      tlsScope: 'current_http_connection',
      csrfActive: null,
      csrfStatus: 'middleware_configured',
      antiDdos: {
        status: 'active',
        limit: `${effectiveDdos} req/phút/IP`,
        strategy: 'Adaptive Rate Limiting'
      },
      antiBot: {
        status: 'active',
        turnstileConfigured: Boolean(config.TURNSTILE_SITE_KEY && config.TURNSTILE_SECRET_KEY),
        mode: config.TURNSTILE_SITE_KEY ? 'Cloudflare Turnstile + Adaptive Shield' : 'Adaptive IP Heuristics Shield'
      },
      antiHack: {
        status: 'active',
        wafFilters: [
          'Chống SQL Injection (SQLi Guard)',
          'Chống tấn công XSS (Cross-Site Scripting)',
          'Chống duyệt thư mục (Path Traversal Guard)',
          'Chặn công cụ quét lỗ hổng (Vulnerability Scanners Block)'
        ],
        threatsBlocked: securityMetrics.threatsBlocked,
        lastIncident: securityMetrics.lastIncident
      },
      antiSpam: {
        status: 'active',
        mode: 'Smart Form Honeypot & Request Guard'
      },
      headers: [
        'Content-Security-Policy',
        'X-Content-Type-Options: nosniff',
        'X-Frame-Options: DENY',
        'Permissions-Policy: camera=(), microphone=(), geolocation=()',
        'Strict-Transport-Security (HSTS): kiểm tra trên phản hồi HTTPS thực tế'
      ]
    },
    server: {
      nodeVersion: process.version,
      platform: process.platform,
      memoryUsage: {
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(memory.heapTotal / 1024 / 1024),
        rssMb: Math.round(memory.rss / 1024 / 1024)
      }
    },
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  createWafShield,
  createHoneypotShield,
  createDdosShield,
  createAuthBruteForceShield,
  getSystemHealth,
  securityMetrics
};
