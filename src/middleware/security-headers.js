'use strict';
// Baseline browser security headers for every response.
// No Content-Security-Policy script rules yet: many views still use inline
// scripts, so only framing and <base> are restricted here. object-src is left
// open because it can stop the browser PDF viewer used by manuals and statements.
// A route may still tighten a header later (for example X-Frame-Options DENY).

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

function securityHeaders({ hsts = false } = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "frame-ancestors 'self'; base-uri 'self'",
    'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=()'
  };
  // HSTS only where the site is always served over HTTPS (live and staging).
  // includeSubDomains is left off so other tk2m.co.za hosts are not affected.
  if (hsts) headers['Strict-Transport-Security'] = `max-age=${ONE_YEAR_SECONDS}`;
  return function applySecurityHeaders(req, res, next) {
    res.set(headers);
    next();
  };
}

module.exports = { securityHeaders, ONE_YEAR_SECONDS };
