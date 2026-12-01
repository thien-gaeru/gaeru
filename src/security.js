const { randomBytes, timingSafeEqual } = require("node:crypto");
const CSRF_HEADER = "x-csrf-token";

function getCsrfToken(req) {
  if (!req.session.csrfToken) req.session.csrfToken = randomBytes(32).toString("hex");
  return req.session.csrfToken;
}

function equalCsrfTokens(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string" || !expected || !actual) return false;
  if (Buffer.byteLength(expected) !== Buffer.byteLength(actual)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function rejectCsrf(res) {
  return res.status(403).json({ error: "Yêu cầu không hợp lệ. Hãy tải lại trang và thử lại." });
}

function requireCsrf(req, res, next) {
  if (!req.session || !equalCsrfTokens(req.session.csrfToken, req.get(CSRF_HEADER))) {
    return rejectCsrf(res);
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session?.admin) return res.status(401).json({ error: "Vui lòng đăng nhập quản trị viên." });
  next();
}

function setCsrfToken(req, res, next) {
  res.locals.csrfToken = getCsrfToken(req);
  next();
}

module.exports = { CSRF_HEADER, equalCsrfTokens, getCsrfToken, rejectCsrf, requireCsrf, requireAdmin, setCsrfToken };
