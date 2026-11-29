const fs = require("node:fs");
const { Pool } = require("pg");
const tls = require("node:tls");

if (tls.DEFAULT_MIN_VERSION !== "TLSv1.3") {
  tls.DEFAULT_MIN_VERSION = "TLSv1.2";
}
tls.DEFAULT_MAX_VERSION = "TLSv1.3";

const SECURE_TLS13_CIPHERSUITES = [
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "TLS_AES_128_GCM_SHA256"
].join(":");

const SECURE_TLS12_CIPHERS = [
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256"
].join(":");

function isLocalDatabaseHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  return !h || h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function resolveCa(raw) {
  if (!raw) return undefined;
  if (typeof raw === 'string' && raw.includes('-----BEGIN CERTIFICATE-----')) return raw;
  try {
    if (typeof raw === 'string' && fs.existsSync(raw)) return fs.readFileSync(raw, 'utf8');
  } catch {}
  return raw;
}

function poolOptions(config) {
  let connectionString = config.DATABASE_URL;
  const parsed = URL.canParse(connectionString) ? new URL(connectionString) : null;
  const sslMode = parsed?.searchParams.get("sslmode")?.toLowerCase() || "";
  const sslParam = parsed?.searchParams.get("ssl")?.toLowerCase() || "";
  const remoteHost = parsed ? !isLocalDatabaseHost(parsed.hostname) : false;
  const explicitDisable = config.PGSSL === "disable" && config.NODE_ENV !== "production";
  const requireTls = config.NODE_ENV === "production"
    || config.PGSSL === "require"
    || (!explicitDisable && (remoteHost || ["require", "verify-ca", "verify-full"].includes(sslMode) || sslParam === "true" || sslParam === "1"));
  if (requireTls && parsed) {
    for (const name of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert", "uselibpqcompat"]) {
      parsed.searchParams.delete(name);
    }
    connectionString = parsed.toString();
  }
  const minVersion = config.PGSSL_MIN_VERSION === "TLSv1.3" ? "TLSv1.3" : "TLSv1.2";
  const defaultPoolSize = process.env.CLUSTER_WORKER === "1" ? 15 : 30;
  const max = Math.max(1, Number.parseInt(config?.PG_MAX_CONNECTIONS || config?.PG_POOL_SIZE || defaultPoolSize, 10));
  const statementTimeout = config?.PG_STATEMENT_TIMEOUT_MS ? Number.parseInt(config.PG_STATEMENT_TIMEOUT_MS, 10) : 30000;
  const idleInTransactionTimeout = config?.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS ? Number.parseInt(config.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS, 10) : 15000;
  const lockTimeout = config?.PG_LOCK_TIMEOUT_MS ? Number.parseInt(config.PG_LOCK_TIMEOUT_MS, 10) : 10000;
  const idleTimeoutMillis = config?.PG_IDLE_TIMEOUT_MS ? Number.parseInt(config.PG_IDLE_TIMEOUT_MS, 10) : 30000;
  const connectionTimeoutMillis = config?.PG_CONNECTION_TIMEOUT_MS ? Number.parseInt(config.PG_CONNECTION_TIMEOUT_MS, 10) : 5000;
  return {
    connectionString,
    ssl: requireTls
      ? {
          rejectUnauthorized: true,
          minVersion,
          maxVersion: "TLSv1.3",
          ciphersuites: SECURE_TLS13_CIPHERSUITES,
          ciphers: SECURE_TLS12_CIPHERS,
          honorCipherOrder: true,
          ...(config.PGSSL_CA ? { ca: resolveCa(config.PGSSL_CA) } : {})
        }
      : undefined,
    max,
    statement_timeout: statementTimeout,
    idle_in_transaction_session_timeout: idleInTransactionTimeout,
    lock_timeout: lockTimeout,
    idleTimeoutMillis,
    connectionTimeoutMillis
  };
}

function createPool(config) {
  return new Pool(poolOptions(config));
}

async function inspectDatabaseTls(pool, config = {}) {
  const connection = await pool.connect();
  let latencyMs = null;
  let databaseTls = null;
  let databaseCertificateVerified = null;
  let databaseBackendTls = null;
  let databaseDirectBackendSsl = null;
  let databaseServerSslSetting = null;
  let databaseServerSslMinProtocol = null;
  let databaseServerSslMaxProtocol = null;
  let databaseServerSslCiphers = null;
  let databaseTlsProtocol = null;
  let databaseTlsCipher = null;
  let databaseTlsBits = null;
  try {
    const started = performance.now();
    await connection.query("SELECT 1");
    latencyMs = Math.round((performance.now() - started) * 10) / 10;
    const stream = connection.connection?.stream || connection.stream || null;
    if (stream) {
      databaseTls = stream.encrypted === true;
      databaseCertificateVerified = stream.encrypted === true && stream.authorized === true;
      if (typeof stream.getProtocol === "function") databaseTlsProtocol = stream.getProtocol() || null;
      if (typeof stream.getCipher === "function") {
        const cipherInfo = stream.getCipher();
        databaseTlsCipher = cipherInfo?.name || null;
        if (cipherInfo?.bits) databaseTlsBits = Number(cipherInfo.bits);
      }
    }
    try {
      const statRow = (await connection.query("SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()")).rows[0];
      if (statRow && typeof statRow.ssl === "boolean") {
        databaseDirectBackendSsl = statRow.ssl;
      }
      try {
        const detailRow = (await connection.query("SELECT ssl, version, cipher, bits FROM pg_stat_ssl WHERE pid=pg_backend_pid()")).rows[0];
        if (detailRow) {
          if (typeof detailRow.ssl === "boolean") databaseDirectBackendSsl = detailRow.ssl;
          if (detailRow.version) databaseTlsProtocol = detailRow.version;
          if (detailRow.cipher) databaseTlsCipher = detailRow.cipher;
          if (detailRow.bits) databaseTlsBits = Number(detailRow.bits);
        }
      } catch {}
    } catch {}
    try {
      const settingRow = (await connection.query("SELECT current_setting('ssl', true) AS ssl")).rows[0];
      if (settingRow?.ssl) databaseServerSslSetting = String(settingRow.ssl).toLowerCase();
    } catch {}
    // Membership can exist without inherited privileges; optional diagnostics
    // require privileges that are effective in this session.
    let canReadPrivilegedSettings = false;
    try {
      const roleRow = (await connection.query("SELECT pg_has_role(current_user, 'pg_read_all_settings', 'USAGE') AS can_read")).rows[0];
      canReadPrivilegedSettings = roleRow?.can_read === true;
    } catch {}
    if (canReadPrivilegedSettings) {
      try {
        const protoMinRow = (await connection.query("SELECT current_setting('ssl_min_protocol_version', true) AS val")).rows[0];
        if (protoMinRow?.val) databaseServerSslMinProtocol = protoMinRow.val;
      } catch {}
      try {
        const protoMaxRow = (await connection.query("SELECT current_setting('ssl_max_protocol_version', true) AS val")).rows[0];
        if (protoMaxRow?.val) databaseServerSslMaxProtocol = protoMaxRow.val;
      } catch {}
      try {
        const ciphersRow = (await connection.query("SELECT current_setting('ssl_ciphers', true) AS val")).rows[0];
        if (ciphersRow?.val) databaseServerSslCiphers = ciphersRow.val;
      } catch {}
    }
    // Report the observed database session separately from the application socket.
    // ssl=on describes server capability; a verified socket may terminate at a
    // pooler, so neither establishes encryption on the pooler's database leg.
    databaseBackendTls = databaseDirectBackendSsl;
  } finally {
    connection.release();
  }
  return {
    healthy: true,
    latencyMs,
    databaseTls,
    databaseCertificateVerified,
    databaseBackendTls,
    databaseDirectBackendSsl,
    databaseServerSslSetting,
    databaseServerSslMinProtocol,
    databaseServerSslMaxProtocol,
    databaseServerSslCiphers,
    databaseTlsProtocol,
    databaseTlsCipher,
    databaseTlsBits,
    databaseTlsLatest: databaseTlsProtocol === "TLSv1.3"
  };
}

async function withTransaction(pool, handler) {
  const client = await pool.connect();
  const afterCommitCallbacks = [];
  client.__gaeruAfterCommit = afterCommitCallbacks;
  try {
    await client.query("BEGIN");
    client.__inTransaction = true;
    const result = await handler(client);
    await client.query("COMMIT");
    delete client.__inTransaction;
    delete client.__gaeruAfterCommit;
    for (const cb of afterCommitCallbacks) {
      try { await cb(); } catch {}
    }
    return result;
  } catch (error) {
    // Preserve the business error if a lost connection also prevents rollback.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    delete client.__inTransaction;
    delete client.__gaeruAfterCommit;
    client.release();
  }
}

function onTransactionCommit(client, callback) {
  if (typeof callback !== "function") return;
  if (client && Array.isArray(client.__gaeruAfterCommit)) {
    client.__gaeruAfterCommit.push(callback);
    return;
  }
  Promise.resolve().then(callback).catch(() => {});
}

function createPriorityPoolController(pool, {
  maxLowPriorityOps = 2,
  maxHighPriorityOps = 8,
  queueTimeoutMs = 30000,
  starvationThresholdMs = 5000,
  maxConsecutiveHighOps = 20
} = {}) {
  const poolMax = Math.max(1, Number.parseInt(pool?.options?.max || 10, 10));
  const requestedLow = Math.max(1, Number.parseInt(maxLowPriorityOps, 10) || 2);
  const capLow = poolMax <= 1 ? 1 : Math.min(requestedLow, Math.max(1, poolMax - 1));
  const requestedHigh = Number.parseInt(maxHighPriorityOps, 10);
  const capHigh = Math.max(1, Math.min(poolMax, Number.isFinite(requestedHigh) && requestedHigh > 0 ? requestedHigh : Math.max(1, poolMax - capLow)));
  const qTimeout = Number.parseInt(queueTimeoutMs, 10) || 30000;
  const starvMs = Number.parseInt(starvationThresholdMs, 10) || 5000;
  const maxConsecutive = Number.parseInt(maxConsecutiveHighOps, 10) || 20;

  let activeHighOps = 0;
  let activeLowOps = 0;
  let peakHighOps = 0;
  let peakLowOps = 0;
  let consecutiveHighOps = 0;
  const lowWaitQueue = [];
  const highWaitQueue = [];

  const pumpQueues = () => {
    // 1. Anti-starvation check: If low priority waiters are starving, grant slot if capacity allows
    if (lowWaitQueue.length > 0 && activeLowOps < capLow) {
      const oldestLow = lowWaitQueue[0];
      const isStarved = oldestLow && ((Date.now() - oldestLow.queuedAt >= starvMs) || (consecutiveHighOps >= maxConsecutive));
      if (isStarved && (activeHighOps + activeLowOps < poolMax)) {
        consecutiveHighOps = 0;
        activeLowOps++;
        if (activeLowOps > peakLowOps) peakLowOps = activeLowOps;
        const waiter = lowWaitQueue.shift();
        waiter.resolve();
      }
    }

    // 2. High priority queue pumping (strictly respects poolMax total bound — REM-078)
    while (activeHighOps < capHigh && (activeHighOps + activeLowOps) < poolMax && highWaitQueue.length > 0) {
      activeHighOps++;
      consecutiveHighOps++;
      if (activeHighOps > peakHighOps) peakHighOps = activeHighOps;
      const waiter = highWaitQueue.shift();
      waiter.resolve();
    }

    // 3. Normal low priority queue pumping (when no high operations are active or queued)
    if (activeHighOps === 0 && highWaitQueue.length === 0) {
      consecutiveHighOps = 0;
      while (activeLowOps < capLow && (activeHighOps + activeLowOps) < poolMax && lowWaitQueue.length > 0) {
        activeLowOps++;
        if (activeLowOps > peakLowOps) peakLowOps = activeLowOps;
        const waiter = lowWaitQueue.shift();
        waiter.resolve();
      }
    }
  };

  const makeRelease = (priority) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (priority === "high") {
        activeHighOps = Math.max(0, activeHighOps - 1);
      } else {
        activeLowOps = Math.max(0, activeLowOps - 1);
      }
      pumpQueues();
    };
  };

  const acquireSlot = (priority) => {
    return new Promise((resolve, reject) => {
      const isHigh = priority === "high";

      // Immediate acquisition without waiting (strictly bounded by poolMax)
      if (isHigh) {
        if (activeHighOps < capHigh && (activeHighOps + activeLowOps) < poolMax) {
          activeHighOps++;
          consecutiveHighOps++;
          if (activeHighOps > peakHighOps) peakHighOps = activeHighOps;
          return resolve(makeRelease("high"));
        }
      } else {
        if (activeHighOps === 0 && highWaitQueue.length === 0 && activeLowOps < capLow && (activeHighOps + activeLowOps) < poolMax) {
          activeLowOps++;
          if (activeLowOps > peakLowOps) peakLowOps = activeLowOps;
          return resolve(makeRelease("low"));
        }
      }

      // Wait in queue with optional timeout protection
      const queue = isHigh ? highWaitQueue : lowWaitQueue;
      const waiter = {
        resolve: null,
        reject,
        queuedAt: Date.now(),
        timer: null
      };

      if (qTimeout > 0 && Number.isFinite(qTimeout)) {
        waiter.timer = setTimeout(() => {
          const idx = queue.indexOf(waiter);
          if (idx !== -1) {
            queue.splice(idx, 1);
            waiter.reject(new Error(`DB queue timeout after ${qTimeout}ms (priority: ${priority})`));
          }
        }, qTimeout);
        if (waiter.timer.unref) waiter.timer.unref();
      }

      waiter.resolve = () => {
        if (waiter.timer) clearTimeout(waiter.timer);
        resolve(makeRelease(priority));
      };

      queue.push(waiter);
    });
  };

  const createOverlayProxy = (target, baseGetters) => {
    const ownProps = Object.create(null);
    return new Proxy(target, {
      has(t, prop) {
        return Object.prototype.hasOwnProperty.call(ownProps, prop)
          || (baseGetters && Object.prototype.hasOwnProperty.call(baseGetters, prop))
          || prop in t;
      },
      get(t, prop) {
        if (Object.prototype.hasOwnProperty.call(ownProps, prop)) {
          return ownProps[prop];
        }
        if (baseGetters && Object.prototype.hasOwnProperty.call(baseGetters, prop)) {
          return baseGetters[prop];
        }
        const value = Reflect.get(t, prop, t);
        return typeof value === "function" ? value.bind(t) : value;
      },
      set(_t, prop, value) {
        ownProps[prop] = value;
        return true;
      },
      defineProperty(_t, prop, descriptor) {
        if (descriptor && ("get" in descriptor || "set" in descriptor)) {
          Object.defineProperty(ownProps, prop, descriptor);
          return true;
        }
        if (descriptor && "value" in descriptor) {
          Object.defineProperty(ownProps, prop, descriptor);
          return true;
        }
        return false;
      },
      getOwnPropertyDescriptor(t, prop) {
        if (Object.prototype.hasOwnProperty.call(ownProps, prop)) {
          return Object.getOwnPropertyDescriptor(ownProps, prop);
        }
        return Reflect.getOwnPropertyDescriptor(t, prop);
      }
    });
  };

  const wrapReleasedClient = (client, releaseSlot, fallbackRelease) => {
    const origRelease = typeof client.release === "function" ? client.release.bind(client) : fallbackRelease;
    let released = false;
    const wrappedDone = (...relArgs) => {
      if (released) return undefined;
      released = true;
      try {
        return origRelease ? origRelease(...relArgs) : undefined;
      } finally {
        releaseSlot();
      }
    };
    const clientProxy = createOverlayProxy(client, { release: wrappedDone });
    return { clientProxy, wrappedDone };
  };

  const wrapPool = (priority) => {
    if (!pool || (typeof pool.query !== "function" && typeof pool.connect !== "function")) {
      return pool;
    }
    const baseQuery = typeof pool.query === "function" ? pool.query.bind(pool) : null;
    const baseConnect = typeof pool.connect === "function" ? pool.connect.bind(pool) : null;

    const wrappedQuery = baseQuery
      ? (...args) => {
          const lastArg = args[args.length - 1];
          if (typeof lastArg === "function") {
            const callback = lastArg;
            acquireSlot(priority)
              .then((releaseSlot) => {
                try {
                  args[args.length - 1] = (...cbArgs) => {
                    try {
                      return callback(...cbArgs);
                    } finally {
                      releaseSlot();
                    }
                  };
                  return baseQuery(...args);
                } catch (syncErr) {
                  releaseSlot();
                  throw syncErr;
                }
              })
              .catch(callback);
            return;
          }
          return (async () => {
            const releaseSlot = await acquireSlot(priority);
            try {
              return await baseQuery(...args);
            } finally {
              releaseSlot();
            }
          })();
        }
      : undefined;

    const wrappedConnect = baseConnect
      ? (...args) => {
          if (typeof args[0] === "function") {
            const callback = args[0];
            acquireSlot(priority)
              .then((releaseSlot) => {
                baseConnect((err, client, done) => {
                  if (err || !client) {
                    releaseSlot();
                    return callback(err, client, done);
                  }
                  const { clientProxy, wrappedDone } = wrapReleasedClient(client, releaseSlot, done);
                  return callback(null, clientProxy, wrappedDone);
                });
              })
              .catch((err) => callback(err));
            return undefined;
          }
          return (async () => {
            const releaseSlot = await acquireSlot(priority);
            let client;
            try {
              client = await baseConnect(...args);
            } catch (err) {
              releaseSlot();
              throw err;
            }
            if (!client || typeof client !== "object") {
              releaseSlot();
              return client;
            }
            const { clientProxy } = wrapReleasedClient(client, releaseSlot, () => {});
            return clientProxy;
          })();
        }
      : undefined;

    const baseGetters = {};
    if (wrappedQuery) baseGetters.query = wrappedQuery;
    if (wrappedConnect) baseGetters.connect = wrappedConnect;
    return createOverlayProxy(pool, baseGetters);
  };

  return {
    highPriorityPool: wrapPool("high"),
    lowPriorityPool: wrapPool("low"),
    getStats: () => ({
      activeHighOps,
      activeLowOps,
      peakHighOps,
      peakLowOps,
      queuedHighOps: highWaitQueue.length,
      queuedLowOps: lowWaitQueue.length,
      maxHighPriorityOps: capHigh,
      maxLowPriorityOps: capLow
    })
  };
}

module.exports = { createPool, poolOptions, inspectDatabaseTls, withTransaction, onTransactionCommit, createPriorityPoolController };
