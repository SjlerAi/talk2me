'use strict';
// End-to-end proof of the nightly encrypted OneDrive backup against a local fake
// Microsoft sign-in and Graph service. Synthetic files only; no network, no
// customer data, no real credentials.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const express = require('express');
const backup = require('../src/services/tk2m-offsite-backup');
const {decrypt} = require('./tk2m-backup-decrypt');
const {createRouter} = require('../src/routes/tk2m-offsite-backup');

const TENANT = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const FOLDER = 'TK2M CRM Backups';

function fakeMicrosoft() {
  const drive = new Map(); // name -> {id, name, size, data}
  const sessions = new Map();
  let folderExists = false, refresh = 'r1', n = 1, devicePolls = 0, ids = 0;
  const seen = {uploadAuth: 0, chunks: 0, deleted: []};
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const send = (code, obj) => { res.writeHead(code, {'content-type': 'application/json'}); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    const form = () => Object.fromEntries(new URLSearchParams(body.toString()));
    if (req.method === 'POST' && url.pathname === `/${TENANT}/oauth2/v2.0/devicecode`) {
      assert.equal(form().client_id, CLIENT); assert.match(form().scope, /Files\.ReadWrite/);
      return send(200, {device_code: 'dc1', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 1});
    }
    if (req.method === 'POST' && url.pathname === `/${TENANT}/oauth2/v2.0/token`) {
      const f = form();
      if (f.grant_type.endsWith('device_code')) return ++devicePolls < 2 ? send(400, {error: 'authorization_pending'}) : send(200, {access_token: 'at-dev', refresh_token: refresh});
      if (f.grant_type === 'refresh_token') {
        if (f.refresh_token !== refresh) return send(400, {error: 'invalid_grant'});
        refresh = 'r' + (++n); return send(200, {access_token: 'at-' + n, refresh_token: refresh});
      }
      return send(400, {error: 'unsupported_grant_type'});
    }
    if (url.pathname.startsWith('/upload/')) {
      if (req.headers.authorization) seen.uploadAuth++;
      const s = sessions.get(url.pathname.slice(8));
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(req.headers['content-range'] || '');
      assert.ok(s && m, 'valid upload session and range');
      assert.equal(Number(m[1]), s.data.length, 'chunks arrive in order');
      assert.equal(Number(m[2]) - Number(m[1]) + 1, body.length);
      s.data = Buffer.concat([s.data, body]); seen.chunks++;
      if (s.data.length < Number(m[3])) return send(202, {nextExpectedRanges: [s.data.length + '-']});
      const item = {id: 'i' + (++ids), name: s.name, size: s.data.length, data: s.data};
      drive.set(s.name, item); sessions.delete(url.pathname.slice(8));
      return send(201, {id: item.id, name: item.name, size: item.size});
    }
    if (!/^Bearer at-/.test(req.headers.authorization || '')) return send(401, {error: 'no token'});
    const p = decodeURIComponent(url.pathname);
    if (req.method === 'GET' && p === `/v1.0/me/drive/root:/${FOLDER}`) return folderExists ? send(200, {id: 'folder'}) : send(404, {error: {code: 'itemNotFound'}});
    if (req.method === 'POST' && p === '/v1.0/me/drive/root/children') { folderExists = true; return send(201, {id: 'folder'}); }
    const up = new RegExp(`^/v1\\.0/me/drive/root:/${FOLDER}/(.+):/createUploadSession$`).exec(p);
    if (req.method === 'POST' && up) { const id = crypto.randomUUID(); sessions.set(id, {name: up[1], data: Buffer.alloc(0)}); return send(200, {uploadUrl: `http://127.0.0.1:${server.address().port}/upload/${id}`}); }
    if (req.method === 'GET' && p === `/v1.0/me/drive/root:/${FOLDER}:/children`) return send(200, {value: [...drive.values()].map(({id, name, size}) => ({id, name, size}))});
    const del = /^\/v1\.0\/me\/drive\/items\/(.+)$/.exec(p);
    if (req.method === 'DELETE' && del) { for (const [k, v] of drive) if (v.id === del[1]) { drive.delete(k); seen.deleted.push(k); } return send(204); }
    return send(404, {error: 'unexpected ' + req.method + ' ' + p});
  });
  return {server, drive, seen, seed(name, size = 10) { drive.set(name, {id: 'i' + (++ids), name, size, data: Buffer.alloc(size)}); folderExists = true; }, get refresh() { return refresh; }};
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk2m-offsite-'));
  const ms = fakeMicrosoft();
  await new Promise(ok => ms.server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${ms.server.address().port}`;
  const clientOptions = {graph: base + '/v1.0', login: base, minInterval: 0.2};
  try {
    // ---- keys and encryption ----
    const {publicKey, privateKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 3072});
    const pubPem = publicKey.export({type: 'spki', format: 'pem'}), privPem = privateKey.export({type: 'pkcs8', format: 'pem'});
    const weak = crypto.generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey.export({type: 'spki', format: 'pem'});
    assert.throws(() => backup.publicKeyInfo(weak), /3072/);
    assert.throws(() => backup.publicKeyInfo('nonsense'), /valid public key/);
    const plain = path.join(tmp, 'plain.bin'); fs.writeFileSync(plain, crypto.randomBytes(700000));
    const enc = path.join(tmp, 'plain.bin.tk2mbak');
    await backup.encryptFile(plain, enc, pubPem, 'plain.bin');
    assert.ok(!fs.readFileSync(enc).includes(fs.readFileSync(plain).subarray(1000, 1064)), 'ciphertext does not contain plaintext');
    await decrypt(enc, path.join(tmp, 'out1.bin'), privPem);
    assert.ok(fs.readFileSync(path.join(tmp, 'out1.bin')).equals(fs.readFileSync(plain)), 'standalone tool restores the exact bytes');
    await backup.decryptFile(enc, path.join(tmp, 'out2.bin'), privPem);
    assert.ok(fs.readFileSync(path.join(tmp, 'out2.bin')).equals(fs.readFileSync(plain)), 'service decrypt agrees');
    const tampered = path.join(tmp, 'tampered.tk2mbak'); const t = fs.readFileSync(enc); t[t.length - 5000] ^= 1; fs.writeFileSync(tampered, t);
    await assert.rejects(decrypt(tampered, path.join(tmp, 'out3.bin'), privPem), /damaged or was changed/);
    assert.ok(!fs.existsSync(path.join(tmp, 'out3.bin')) && !fs.existsSync(path.join(tmp, 'out3.bin.part')), 'no partial output after tampering');
    const other = crypto.generateKeyPairSync('rsa', {modulusLength: 3072}).privateKey.export({type: 'pkcs8', format: 'pem'});
    await assert.rejects(decrypt(enc, path.join(tmp, 'out4.bin'), other), /does not match/);

    // ---- nightly run ----
    const dir = path.join(tmp, 'offsite'), backups = path.join(tmp, 'backups'), uploads = path.join(tmp, 'uploads', 'talk2me_uat_private_uploads');
    fs.mkdirSync(backups, {recursive: true}); fs.mkdirSync(path.join(uploads, 'library'), {recursive: true});
    fs.writeFileSync(path.join(uploads, 'library', 'manual.pdf'), crypto.randomBytes(4 * 1024 * 1024)); // forces chunked upload
    fs.writeFileSync(path.join(uploads, 'note.txt'), 'synthetic upload');
    const now = Date.parse('2026-12-17T23:30:00Z'); // 01:30 SAST, 18 Dec
    const dump = path.join(backups, 'talk_Crm_before_master_refresh_20261217230201.sql.gz');
    fs.writeFileSync(dump, zlib.gzipSync(crypto.randomBytes(300000)));
    fs.utimesSync(dump, new Date(now - 25 * 60e3), new Date(now - 25 * 60e3));
    await backup.saveJson(backup.paths(dir).config, {clientId: CLIENT, tenantId: TENANT, folder: FOLDER, retentionDays: 7, publicKeyPem: pubPem});
    await backup.saveJson(backup.paths(dir).token, {refreshToken: 'r1'});
    ms.seed('tk2m-crm-db-2026-12-01.sql.gz.tk2mbak'); ms.seed('tk2m-crm-uploads-2026-12-11.tar.gz.tk2mbak');
    ms.seed('tk2m-crm-db-2026-12-12.sql.gz.tk2mbak'); ms.seed('notes from Gerda.docx'); ms.seed('tk2m-connection-test.txt');
    fs.mkdirSync(backup.paths(dir).outbox, {recursive: true});
    fs.writeFileSync(path.join(backup.paths(dir).outbox, 'tk2m-crm-db-2026-12-02.sql.gz.tk2mbak'), 'old');

    const opts = {dir, backupsDir: backups, uploadsDir: uploads, now, clientOptions};
    const ok = await backup.runBackup(opts);
    assert.equal(ok.ok, true, 'run succeeded: ' + ok.error);
    assert.deepEqual(ok.uploaded.map(u => u.name), ['tk2m-crm-db-2026-12-18.sql.gz.tk2mbak', 'tk2m-crm-uploads-2026-12-18.tar.gz.tk2mbak']);
    assert.deepEqual(ok.deletedOneDrive.sort(), ['tk2m-crm-db-2026-12-01.sql.gz.tk2mbak', 'tk2m-crm-uploads-2026-12-11.tar.gz.tk2mbak']);
    assert.ok(ms.drive.has('tk2m-crm-db-2026-12-12.sql.gz.tk2mbak') && ms.drive.has('notes from Gerda.docx') && ms.drive.has('tk2m-connection-test.txt'), 'recent and unrelated files kept');
    assert.deepEqual(ok.deletedLocal, ['tk2m-crm-db-2026-12-02.sql.gz.tk2mbak']);
    assert.equal(ms.seen.uploadAuth, 0, 'pre-authenticated upload URL never receives the bearer token');
    assert.ok(ms.seen.chunks >= 3, 'large file uploaded in chunks');
    assert.equal((await backup.readJson(backup.paths(dir).token)).refreshToken, ms.refresh, 'rotated refresh token saved');
    assert.equal(fs.statSync(backup.paths(dir).token).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    // Restore what OneDrive holds with the Owner's private key.
    const dbOut = path.join(tmp, 'restored-db.tk2mbak'); fs.writeFileSync(dbOut, ms.drive.get('tk2m-crm-db-2026-12-18.sql.gz.tk2mbak').data);
    await decrypt(dbOut, path.join(tmp, 'restored.sql.gz'), privPem);
    assert.ok(fs.readFileSync(path.join(tmp, 'restored.sql.gz')).equals(fs.readFileSync(dump)), 'database backup restores byte for byte');
    const upOut = path.join(tmp, 'restored-up.tk2mbak'); fs.writeFileSync(upOut, ms.drive.get('tk2m-crm-uploads-2026-12-18.tar.gz.tk2mbak').data);
    await decrypt(upOut, path.join(tmp, 'restored.tar.gz'), privPem);
    const listing = execFileSync('tar', ['-tzf', path.join(tmp, 'restored.tar.gz')], {encoding: 'utf8'});
    assert.match(listing, /talk2me_uat_private_uploads\/library\/manual\.pdf/); assert.match(listing, /talk2me_uat_private_uploads\/note\.txt/);
    assert.deepEqual(fs.readdirSync(backup.paths(dir).tmp), [], 'no plaintext temporary archive left behind');
    const statusText = fs.readFileSync(backup.paths(dir).status, 'utf8');
    assert.ok(!statusText.includes(ms.refresh) && !statusText.includes('at-') && !statusText.includes('BEGIN'), 'status holds no token or key');

    // ---- failure paths ----
    fs.utimesSync(dump, new Date(now - 30 * 3600e3), new Date(now - 30 * 3600e3));
    const stale = await backup.runBackup(opts);
    assert.equal(stale.ok, false); assert.equal(stale.step, 'database'); assert.match(stale.error, /missing/);
    assert.equal((await backup.readJson(backup.paths(dir).status)).ok, false, 'failure recorded for the Owner screen');
    fs.utimesSync(dump, new Date(now - 25 * 60e3), new Date(now - 25 * 60e3));
    await backup.saveJson(backup.paths(dir).token, {refreshToken: 'revoked'});
    const revoked = await backup.runBackup(opts);
    assert.equal(revoked.ok, false); assert.equal(revoked.step, 'onedrive'); assert.match(revoked.error, /reconnect/);
    await backup.saveJson(backup.paths(dir).token, {refreshToken: ms.refresh});

    // ---- Owner screen and API ----
    let ran = 0, role = 'owner';
    const app = express();
    app.set('views', path.join(__dirname, '..', 'views')); app.set('view engine', 'ejs');
    app.use(express.json());
    const session = {user: {id: 7, role: 'owner'}};
    app.use((req, res, next) => { session.user.role = role; req.session = session; res.locals.basePath = ''; next(); });
    const db = {execute: async (_sql, p) => [p.id === 7 && role === 'owner' ? [{id: 7}] : []]};
    app.use(createRouter({db, requireAuth: (_q, _s, n) => n(), dir, clientOptions, spawnRun: () => { ran++; }}));
    const srv = await new Promise(ok => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const call = async (method, url, body, csrf) => {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, {method, headers: {'content-type': 'application/json', ...(csrf ? {'X-TK2M-Backup-CSRF': csrf} : {})}, body: body ? JSON.stringify(body) : undefined});
      return {status: r.status, text: await r.text()};
    };
    try {
      role = 'staff';
      assert.equal((await call('GET', '/api/tk2m/offsite-backup')).status, 403);
      assert.equal((await call('GET', '/backoffice/offsite-backup')).status, 403);
      role = 'owner';
      const page = await call('GET', '/backoffice/offsite-backup');
      assert.equal(page.status, 200); assert.match(page.text, /data-csrf="[a-f0-9]{64}"/);
      const st = await call('GET', '/api/tk2m/offsite-backup');
      const s = JSON.parse(st.text);
      assert.ok(!st.text.includes(ms.refresh) && !st.text.includes('BEGIN PUBLIC KEY'), 'API never returns the token or key');
      assert.equal(s.connected, true); assert.equal(s.lastRun.ok, false);
      assert.equal((await call('POST', '/api/tk2m/offsite-backup/settings', {clientId: CLIENT})).status, 403, 'CSRF required');
      assert.equal((await call('POST', '/api/tk2m/offsite-backup/settings', {clientId: 'x', tenantId: TENANT}, s.csrf)).status, 400);
      const saved = await call('POST', '/api/tk2m/offsite-backup/settings', {clientId: CLIENT, tenantId: TENANT, folder: FOLDER, retentionDays: 7, alertEmail: 'owner@example.test'}, s.csrf);
      assert.equal(saved.status, 200, saved.text);
      assert.equal((await call('POST', '/api/tk2m/offsite-backup/public-key', {publicKeyPem: weak}, s.csrf)).status, 400);
      assert.equal((await call('POST', '/api/tk2m/offsite-backup/public-key', {publicKeyPem: pubPem}, s.csrf)).status, 200);
      fs.rmSync(backup.paths(dir).token);
      const c = JSON.parse((await call('POST', '/api/tk2m/offsite-backup/connect', {}, s.csrf)).text);
      assert.equal(c.pending.userCode, 'ABCD-EFGH'); assert.equal(c.connected, false);
      let connected = false;
      for (let i = 0; i < 40 && !connected; i++) { await new Promise(r => setTimeout(r, 100)); connected = JSON.parse((await call('GET', '/api/tk2m/offsite-backup')).text).connected; }
      assert.ok(connected, 'device sign-in completes and stores the token on the server');
      const test = JSON.parse((await call('POST', '/api/tk2m/offsite-backup/test', {}, s.csrf)).text);
      assert.equal(test.test.ok, true);
      assert.equal((await call('POST', '/api/tk2m/offsite-backup/run', {}, s.csrf)).status, 200); assert.equal(ran, 1);
    } finally { srv.close(); }

    // ---- wiring ----
    const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(serverJs, /if\(CRM_LIVE_MODE\)\{[\s\S]*?tk2m-offsite-backup'\)\.createRouter/, 'route only in live mode');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'views', 'backoffice-home.ejs'), 'utf8'), /currentUser\.role==='owner'[\s\S]*backoffice\/offsite-backup/);
    console.log('TK2M_OFFSITE_BACKUP_PASS: encrypted DB + uploads to OneDrive, chunked upload, 7-day retention, token rotation, tamper/wrong-key refusal, failure status, Owner-only API with CSRF');
  } finally {
    ms.server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
