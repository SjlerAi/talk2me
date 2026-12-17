'use strict';
// Proves the baseline security headers on a real Express app built the way
// server.js builds it, and that server.js mounts them before any route.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { securityHeaders, ONE_YEAR_SECONDS } = require('../src/middleware/security-headers');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const disableAt = serverSource.indexOf("app.disable('x-powered-by')");
const mountAt = serverSource.indexOf("require('./src/middleware/security-headers')");
const firstUseAt = serverSource.indexOf('app.use(');
assert.ok(disableAt > 0, 'server.js must disable x-powered-by');
assert.ok(mountAt > 0, 'server.js must mount the security headers');
assert.ok(mountAt <= firstUseAt + 'app.use('.length, 'security headers must be the first middleware');

async function headersFrom({ hsts, tighten = false }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders({ hsts }));
  app.get('/page', (req, res) => {
    if (tighten) res.set('X-Frame-Options', 'DENY');
    res.send('ok');
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/page`);
    assert.equal(response.status, 200);
    return response.headers;
  } finally {
    server.close();
  }
}

(async () => {
  const live = await headersFrom({ hsts: true });
  assert.equal(live.get('x-powered-by'), null);
  assert.equal(live.get('x-content-type-options'), 'nosniff');
  assert.equal(live.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(live.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(live.get('content-security-policy'), "frame-ancestors 'self'; base-uri 'self'");
  assert.equal(live.get('strict-transport-security'), `max-age=${ONE_YEAR_SECONDS}`);
  assert.ok(!/microphone/.test(live.get('permissions-policy')), 'voice notes need the microphone');

  const local = await headersFrom({ hsts: false });
  assert.equal(local.get('strict-transport-security'), null);

  const tightened = await headersFrom({ hsts: true, tighten: true });
  assert.equal(tightened.get('x-frame-options'), 'DENY', 'a route may still tighten framing');

  console.log('TK2M_SECURITY_HEADERS_PASS: nosniff, same-origin framing, referrer policy, HSTS on HTTPS sites only, no X-Powered-By, route tightening kept');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
