'use strict';
// Owner-only Backups screen: connect the Owner's OneDrive (Microsoft device sign-in,
// the token stays on the server), register the Owner's public encryption key
// (the private key is created in the Owner's browser and never sent here),
// test the connection and start a backup run. Owner role only, re-checked in
// the database on every call; every change needs the session CSRF header.
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const backup = require('../services/tk2m-offsite-backup');

function createRouter({db, requireAuth, dir = backup.LIVE_DIR, clientOptions, spawnRun} = {}) {
  const router = express.Router();
  const p = backup.paths(dir);
  const g = backup.client(clientOptions);
  let pending = null;

  const token = req => {
    if (!req.session.tk2mBackupCsrf) req.session.tk2mBackupCsrf = crypto.randomBytes(32).toString('hex');
    return req.session.tk2mBackupCsrf;
  };
  const validCsrf = req => {
    const a = String(req.get('X-TK2M-Backup-CSRF') || ''), b = String(req.session.tk2mBackupCsrf || '');
    return /^[a-f0-9]{64}$/.test(a) && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  };
  async function ownerOnly(req) {
    const u = req.session?.user;
    if (!u || u.role !== 'owner') throw Object.assign(Error('Owner access required'), {status: 403});
    const [rows] = await db.execute("SELECT id FROM staff_users WHERE id=:id AND role='owner' AND is_active=1 LIMIT 1", {id: Number(u.id)});
    if (rows.length !== 1) throw Object.assign(Error('Owner access required'), {status: 403});
  }
  const handle = (fn, {write = false} = {}) => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      await ownerOnly(req);
      if (write && !validCsrf(req)) return res.status(403).json({error: 'This page has expired. Reload it and try again.'});
      return res.json(await fn(req));
    } catch (e) {
      const status = e.status && e.status < 600 ? e.status : 500;
      return res.status(status).json({error: status === 500 ? 'The backup service could not complete that step.' : e.message});
    }
  };

  async function state(req) {
    const cfg = await backup.readJson(p.config, {});
    const tok = await backup.readJson(p.token, null);
    const last = await backup.readJson(p.status, null);
    return {
      csrf: token(req),
      settings: {clientId: cfg.clientId || '', tenantId: cfg.tenantId || '', folder: cfg.folder || 'TK2M CRM Backups',
        retentionDays: cfg.retentionDays || 7, alertEmail: cfg.alertEmail || ''},
      key: cfg.publicKeyFingerprint ? {fingerprint: cfg.publicKeyFingerprint, setAt: cfg.publicKeySetAt} : null,
      connected: Boolean(tok?.refreshToken), connectedAt: cfg.connectedAt || null,
      pending: pending && {userCode: pending.userCode, verificationUri: pending.verificationUri, expiresAt: pending.expiresAt, error: pending.error, done: pending.done},
      lastRun: last && {ok: last.ok, day: last.day, startedAt: last.startedAt, finishedAt: last.finishedAt, step: last.step, error: last.error || null,
        files: (last.files || []).map(f => ({name: f.name, bytes: f.bytes})), deleted: (last.deletedOneDrive || []).length}
    };
  }

  router.get('/backoffice/offsite-backup', requireAuth, async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try { await ownerOnly(req); } catch (e) { return res.sendStatus(e.status === 403 ? 403 : 500); }
    try { return res.render('tk2m-offsite-backup', {title: 'Backups', backupCsrf: token(req)}); } catch (e) { return next(e); }
  });
  router.get('/api/tk2m/offsite-backup', requireAuth, handle(state));

  router.post('/api/tk2m/offsite-backup/settings', requireAuth, handle(async req => {
    const s = backup.validateSettings(req.body || {});
    const cfg = await backup.readJson(p.config, {});
    const appChanged = cfg.clientId && (cfg.clientId !== s.clientId || cfg.tenantId !== s.tenantId);
    const next = {...cfg, ...s, settingsAt: new Date().toISOString()};
    // A different Microsoft app or tenant invalidates the stored sign-in.
    if (appChanged) { await fs.promises.rm(p.token, {force: true}); next.connectedAt = null; }
    await backup.saveJson(p.config, next);
    return state(req);
  }, {write: true}));

  router.post('/api/tk2m/offsite-backup/public-key', requireAuth, handle(async req => {
    const info = backup.publicKeyInfo(req.body?.publicKeyPem);
    const cfg = await backup.readJson(p.config, {});
    await backup.saveJson(p.config, {...cfg, publicKeyPem: info.pem, publicKeyFingerprint: info.fingerprint, publicKeySetAt: new Date().toISOString()});
    return state(req);
  }, {write: true}));

  router.post('/api/tk2m/offsite-backup/connect', requireAuth, handle(async req => {
    const cfg = await backup.readJson(p.config, {});
    if (!cfg.clientId || !cfg.tenantId) throw Object.assign(Error('Save the Microsoft app details first.'), {status: 400});
    if (pending && !pending.done && !pending.error && pending.expiresAt > Date.now()) return state(req);
    const d = await g.startDeviceCode(cfg);
    pending = {...d, error: null, done: false};
    const mine = pending;
    const poll = async () => {
      if (pending !== mine || mine.done || mine.error) return;
      if (Date.now() > mine.expiresAt) { mine.error = 'The sign-in code expired. Start again.'; return; }
      try {
        const r = await g.pollDeviceCode(cfg, mine.deviceCode);
        if (r.done) {
          await backup.saveJson(p.token, {refreshToken: r.refreshToken, savedAt: new Date().toISOString()});
          const latest = await backup.readJson(p.config, {});
          await backup.saveJson(p.config, {...latest, connectedAt: new Date().toISOString()});
          mine.done = true; mine.deviceCode = null; return;
        }
        if (r.slow) mine.interval += 5;
      } catch (e) { mine.error = e.message; mine.deviceCode = null; return; }
      setTimeout(poll, mine.interval * 1000).unref?.();
    };
    setTimeout(poll, mine.interval * 1000).unref?.();
    return state(req);
  }, {write: true}));

  router.post('/api/tk2m/offsite-backup/test', requireAuth, handle(async req => {
    const cfg = await backup.readJson(p.config, {});
    if (!cfg.folder) throw Object.assign(Error('Save the Microsoft app details first.'), {status: 400});
    let access;
    try { access = await g.accessToken(cfg, p.token); } catch (e) { throw Object.assign(Error(e.message), {status: 400}); }
    await g.ensureFolder(access, cfg.folder);
    await backup.ensurePrivateDir(p.tmp);
    const file = path.join(p.tmp, 'connection-test-' + process.pid + '.txt');
    await fs.promises.writeFile(file, 'TK2M CRM backup connection test ' + new Date().toISOString() + '\nNo customer data.\n', {mode: 0o600});
    try { await g.upload(access, cfg.folder, 'tk2m-connection-test.txt', file); } finally { await fs.promises.rm(file, {force: true}); }
    const items = await g.list(access, cfg.folder);
    return {...await state(req), test: {ok: true, folder: cfg.folder, files: items.length}};
  }, {write: true}));

  router.post('/api/tk2m/offsite-backup/run', requireAuth, handle(async req => {
    const cfg = await backup.readJson(p.config, {});
    if (!cfg.publicKeyPem) throw Object.assign(Error('Set up the encryption key first.'), {status: 400});
    if (!(await backup.readJson(p.token, null))?.refreshToken) throw Object.assign(Error('Connect OneDrive first.'), {status: 400});
    if (spawnRun) spawnRun(); else startRun(dir);
    return {...await state(req), started: true};
  }, {write: true}));

  return router;
}

function startRun(dir) {
  const script = path.join(__dirname, '../../scripts/tk2m-nightly-offsite-backup.js');
  const log = fs.openSync('/home/talk/crm-live/logs/offsite-backup.log', 'a', 0o600);
  const args = fs.existsSync('/bin/flock') ? ['-n', path.join(dir, 'run.lock'), process.execPath, script] : [script];
  const child = spawn(fs.existsSync('/bin/flock') ? '/bin/flock' : process.execPath, args, {detached: true, stdio: ['ignore', log, log]});
  child.unref();
  fs.closeSync(log);
}

module.exports = {createRouter};
