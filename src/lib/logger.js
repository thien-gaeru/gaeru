'use strict';

const crypto = require('node:crypto');

const SENSITIVE_KEY_RE = /(?:pass(?:word)?|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|client[-_]?secret|hash[-_]?secret|webhook[-_]?secret|csrf|session[-_]?id|jwt)/i;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

function sanitizeString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/postgres(?:ql)?:\/\/[^\s@'"]+@[^\s/'"]+/gi, 'postgres://[REDACTED]@[HOST]')
    .replace(/\b(Bearer|Basic|Apikey)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(/(?:password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*[^\s,;&'"]+/gi, '[REDACTED]')
    .slice(0, 2000);
}

function redactValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      code: value.code || undefined,
      status: value.status || value.statusCode || undefined,
      message: sanitizeString(value.message || '')
    };
  }
  if (depth > 5) return '[TRUNCATED]';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1, seen));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactValue(val, depth + 1, seen);
    }
  }
  return out;
}

function parseTraceparent(headerValue) {
  const raw = String(headerValue || '').trim();
  const match = TRACEPARENT_RE.exec(raw);
  if (!match) return null;
  const [, traceId, parentSpanId, flags] = match;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    flags: flags.toLowerCase()
  };
}

function generateTraceparent(incomingHeader) {
  const parsed = parseTraceparent(incomingHeader);
  const traceId = parsed ? parsed.traceId : crypto.randomBytes(16).toString('hex');
  const spanId = crypto.randomBytes(8).toString('hex');
  const flags = parsed ? parsed.flags : '01';
  return {
    traceId,
    spanId,
    traceparent: `00-${traceId}-${spanId}-${flags}`
  };
}

function resolveRequestId(incoming) {
  const raw = String(incoming || '').trim();
  if (raw && REQUEST_ID_RE.test(raw)) return raw;
  return crypto.randomUUID();
}

function emitLog(level, event, fields = {}, stream = null) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event: String(event || 'log'),
    pid: process.pid,
    ...redactValue(fields || {})
  };
  const line = JSON.stringify(entry);
  if (stream && typeof stream.write === 'function') {
    stream.write(line + '\n');
  } else if (level === 'error') {
    process.stderr.write(line + '\n');
  } else if (process.env.GAERU_JSON_LOGS === 'true' || process.env.NODE_ENV === 'production') {
    process.stdout.write(line + '\n');
  }
  return entry;
}

function createLogger(baseFields = {}) {
  return {
    info: (event, fields = {}) => emitLog('info', event, { ...baseFields, ...fields }),
    warn: (event, fields = {}) => emitLog('warn', event, { ...baseFields, ...fields }),
    error: (event, fields = {}) => emitLog('error', event, { ...baseFields, ...fields })
  };
}

function requestCorrelationMiddleware(req, res, next) {
  const requestId = resolveRequestId(req.headers?.['x-request-id']);
  const trace = generateTraceparent(req.headers?.['traceparent']);
  req.requestId = requestId;
  req.traceId = trace.traceId;
  req.spanId = trace.spanId;
  req.traceparent = trace.traceparent;
  req.log = createLogger({ requestId, traceId: trace.traceId });
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('traceparent', trace.traceparent);
  next();
}

module.exports = {
  redactValue,
  sanitizeString,
  parseTraceparent,
  generateTraceparent,
  resolveRequestId,
  emitLog,
  createLogger,
  requestCorrelationMiddleware
};
