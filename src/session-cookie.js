const LEGACY_SESSION_COOKIES = ['gaeru.sid', 'connect.sid'];

function sessionCookieName(config) {
  return config?.NODE_ENV === 'production' ? '__Host-gaeru.sid' : 'gaeru.sid';
}

function cookiePresent(req, name) {
  return String(req.headers?.cookie || '').split(';').some(part => {
    const separator = part.indexOf('=');
    return separator >= 0 && part.slice(0, separator).trim() === name;
  });
}

function expirationOptions(config) {
  return { path: '/', httpOnly: true, secure: config?.NODE_ENV === 'production', sameSite: 'lax' };
}

function expireLegacySessionCookies(req, res, config) {
  if (config?.NODE_ENV !== 'production' || !req.secure) return;
  for (const name of LEGACY_SESSION_COOKIES) {
    if (cookiePresent(req, name)) res.clearCookie(name, expirationOptions(config));
  }
}

function clearSessionCookies(req, res, config) {
  const selectedName = sessionCookieName(config);
  res.clearCookie(selectedName, expirationOptions(config));
  for (const name of LEGACY_SESSION_COOKIES) {
    if (name !== selectedName && cookiePresent(req, name)) res.clearCookie(name, expirationOptions(config));
  }
}

module.exports = { sessionCookieName, expireLegacySessionCookies, clearSessionCookies };
