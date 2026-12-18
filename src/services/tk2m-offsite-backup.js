'use strict';
// TK2M nightly off-server backup to the Owner's OneDrive.
//
// - Reuses the existing nightly live database dump (crm-live/backups); this
//   module never reads database credentials.
// - Archives the private uploads folder.
// - Encrypts every file with AES-256-GCM; the per-file key is wrapped with the
//   Owner's RSA public key. The private key never exists on the server, so the
//   server (and anyone reading OneDrive) cannot open a backup.
// - Uploads to one OneDrive folder through Microsoft Graph with a delegated,
//   rotating refresh token obtained by the Owner through the device-code sign-in.
// - Keeps the newest N days (default 7) on the server and in OneDrive.
// No customer data, token or key material is ever written to logs or status.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const {pipeline} = require('node:stream/promises');
const {spawn} = require('node:child_process');

const LIVE_DIR = '/home/talk/crm-live/offsite-backup';
const LIVE_BACKUPS_DIR = '/home/talk/crm-live/backups';
const LIVE_UPLOADS_DIR = '/home/talk/crm-live/uploads/talk2me_uat_private_uploads';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const LOGIN = 'https://login.microsoftonline.com';
const SCOPE = 'offline_access Files.ReadWrite';
const MAGIC = Buffer.from('TK2MBAK1\n');
const DUMP_RE = /^talk_Crm_before_master_refresh_(\d{14})\.sql\.gz$/;
const OUR_RE = /^tk2m-crm-(db|uploads)-(\d{4}-\d{2}-\d{2})\.(sql|tar)\.gz\.tk2mbak$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const EMAIL = /^[^\s@<>"']{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const CHUNK = 320 * 1024 * 10;

function paths(base) {
  return {base, config: path.join(base, 'config.json'), token: path.join(base, 'token.json'),
    status: path.join(base, 'status.json'), outbox: path.join(base, 'outbox'), tmp: path.join(base, 'tmp')};
}
async function ensurePrivateDir(dir) {
  await fsp.mkdir(dir, {recursive: true, mode: 0o700});
  await fsp.chmod(dir, 0o700);
}
async function writePrivate(file, text) {
  await ensurePrivateDir(path.dirname(file));
  const tmp = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  await fsp.writeFile(tmp, text, {mode: 0o600, flag: 'wx'});
  await fsp.rename(tmp, file);
}
async function readJson(file, fallback = null) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
const saveJson = (file, value) => writePrivate(file, JSON.stringify(value, null, 2) + '\n');

function sastDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit'}).format(date);
}
function daysBefore(isoDay, days) {
  const d = new Date(isoDay + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - days); return d.toISOString().slice(0, 10);
}

// ---------- settings and keys ----------
function validateSettings(input) {
  const s = {
    clientId: String(input.clientId || '').trim(), tenantId: String(input.tenantId || '').trim(),
    folder: String(input.folder || 'TK2M CRM Backups').trim(), alertEmail: String(input.alertEmail || '').trim(),
    retentionDays: Number(input.retentionDays || 7)
  };
  if (!GUID.test(s.clientId)) throw Object.assign(Error('Application (client) ID must be the GUID shown in Microsoft Entra.'), {status: 400});
  if (!GUID.test(s.tenantId)) throw Object.assign(Error('Directory (tenant) ID must be the GUID shown in Microsoft Entra.'), {status: 400});
  if (!FOLDER.test(s.folder)) throw Object.assign(Error('Folder name: letters, numbers, spaces, dot, dash or underscore (max 60).'), {status: 400});
  if (s.alertEmail && !EMAIL.test(s.alertEmail)) throw Object.assign(Error('Alert email address is not valid.'), {status: 400});
  if (!Number.isInteger(s.retentionDays) || s.retentionDays < 7 || s.retentionDays > 90) throw Object.assign(Error('Keep between 7 and 90 days.'), {status: 400});
  return s;
}
function publicKeyInfo(pem) {
  let key;
  try { key = crypto.createPublicKey(String(pem || '')); } catch (_) { throw Object.assign(Error('Not a valid public key.'), {status: 400}); }
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 3072) throw Object.assign(Error('The key must be RSA, 3072 bits or larger.'), {status: 400});
  const der = key.export({type: 'spki', format: 'der'});
  return {pem: key.export({type: 'spki', format: 'pem'}), fingerprint: crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)};
}

// ---------- encryption ----------
async function encryptFile(src, dest, publicKeyPem, name) {
  const info = publicKeyInfo(publicKeyPem);
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt({key: info.pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, key);
  const header = Buffer.from(JSON.stringify({v: 1, alg: 'AES-256-GCM', wrap: 'RSA-OAEP-SHA256', fp: info.fingerprint,
    key: wrapped.toString('base64'), iv: iv.toString('base64'), name, created: new Date().toISOString()}) + '\n');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.concat([MAGIC, header]));
  const out = fs.createWriteStream(dest, {mode: 0o600, flags: 'wx'});
  out.write(MAGIC); out.write(header);
  await pipeline(fs.createReadStream(src), cipher, out, {end: false});
  await new Promise((ok, fail) => out.end(cipher.getAuthTag(), e => e ? fail(e) : ok()));
  key.fill(0);
  return {bytes: (await fsp.stat(dest)).size, fingerprint: info.fingerprint};
}
async function decryptFile(src, dest, privateKeyPem) {
  const fd = await fsp.open(src, 'r');
  let headerEnd, header, tag, size, headBytes;
  try {
    size = (await fd.stat()).size;
    const head = Buffer.alloc(Math.min(size, 65536));
    await fd.read(head, 0, head.length, 0);
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw Error('Not a TK2M backup file');
    const nl = head.indexOf(10, MAGIC.length);
    if (nl < 0) throw Error('Damaged backup header');
    headerEnd = nl + 1;
    headBytes = Buffer.from(head.subarray(0, headerEnd));
    if (size < headerEnd + 16) throw Error('Damaged backup file');
    header = JSON.parse(head.subarray(MAGIC.length, headerEnd).toString('utf8'));
    tag = Buffer.alloc(16);
    await fd.read(tag, 0, 16, size - 16);
  } finally { await fd.close(); }
  if (header.v !== 1 || header.alg !== 'AES-256-GCM') throw Error('Unsupported backup format');
  const key = crypto.privateDecrypt({key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, Buffer.from(header.key, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'));
  decipher.setAAD(headBytes);
  decipher.setAuthTag(tag);
  const tmp = dest + '.part';
  try {
    await pipeline(fs.createReadStream(src, {start: headerEnd, end: size - 17}), decipher, fs.createWriteStream(tmp, {mode: 0o600}));
    await fsp.rename(tmp, dest);
  } catch (e) { await fsp.rm(tmp, {force: true}); throw Error('Decryption failed: wrong key or damaged file'); }
  return {name: header.name, created: header.created, fingerprint: header.fp};
}

// ---------- Microsoft sign-in and Graph ----------
function client({fetchImpl = fetch, graph = GRAPH, login = LOGIN, minInterval = 5} = {}) {
  async function form(url, body) {
    const res = await fetchImpl(url, {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(body).toString()});
    let json = {}; try { json = await res.json(); } catch (_) {}
    return {status: res.status, json};
  }
  async function startDeviceCode(cfg) {
    const r = await form(`${login}/${cfg.tenantId}/oauth2/v2.0/devicecode`, {client_id: cfg.clientId, scope: SCOPE});
    if (r.status !== 200 || !r.json.device_code) throw Object.assign(Error('Microsoft refused the sign-in request: ' + safeErr(r.json)), {status: 502});
    return {deviceCode: r.json.device_code, userCode: r.json.user_code, verificationUri: r.json.verification_uri,
      interval: Math.max(minInterval, Number(r.json.interval) || 5), expiresAt: Date.now() + (Number(r.json.expires_in) || 900) * 1000};
  }
  async function pollDeviceCode(cfg, deviceCode) {
    const r = await form(`${login}/${cfg.tenantId}/oauth2/v2.0/token`, {client_id: cfg.clientId, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode});
    if (r.status === 200 && r.json.refresh_token) return {done: true, refreshToken: r.json.refresh_token};
    const code = r.json.error;
    if (code === 'authorization_pending' || code === 'slow_down') return {done: false, slow: code === 'slow_down'};
    throw Object.assign(Error(code === 'expired_token' ? 'The sign-in code expired. Start again.' : code === 'authorization_declined' ? 'The sign-in was declined.' : 'Sign-in failed: ' + safeErr(r.json)), {status: 400});
  }
  async function accessToken(cfg, tokenFile) {
    const stored = await readJson(tokenFile);
    if (!stored?.refreshToken) throw Error('OneDrive is not connected');
    const r = await form(`${login}/${cfg.tenantId}/oauth2/v2.0/token`, {client_id: cfg.clientId, grant_type: 'refresh_token', refresh_token: stored.refreshToken, scope: SCOPE});
    if (r.status !== 200 || !r.json.access_token) throw Error('OneDrive sign-in has expired or was revoked; reconnect on the Backups screen (' + safeErr(r.json) + ')');
    if (r.json.refresh_token && r.json.refresh_token !== stored.refreshToken) await saveJson(tokenFile, {refreshToken: r.json.refresh_token, savedAt: new Date().toISOString()});
    return r.json.access_token;
  }
  async function graphJson(token, method, url, body) {
    const res = await fetchImpl(url.startsWith('http') ? url : graph + url, {method, headers: {authorization: 'Bearer ' + token, ...(body ? {'content-type': 'application/json'} : {})}, body: body ? JSON.stringify(body) : undefined});
    let json = null; if (res.status !== 204) { try { json = await res.json(); } catch (_) {} }
    return {status: res.status, json};
  }
  const folderUrl = folder => `/me/drive/root:/${encodeURIComponent(folder)}`;
  async function ensureFolder(token, folder) {
    const r = await graphJson(token, 'GET', folderUrl(folder));
    if (r.status === 200) return;
    if (r.status !== 404) throw Error('OneDrive folder check failed (' + r.status + ')');
    const c = await graphJson(token, 'POST', '/me/drive/root/children', {name: folder, folder: {}, '@microsoft.graph.conflictBehavior': 'fail'});
    if (c.status !== 201 && c.status !== 200 && c.status !== 409) throw Error('Could not create the OneDrive folder (' + c.status + ')');
  }
  async function list(token, folder) {
    const items = [];
    let next = `${folderUrl(folder)}:/children?$select=id,name,size&$top=200`;
    while (next) {
      const r = await graphJson(token, 'GET', next);
      if (r.status === 404) return [];
      if (r.status !== 200) throw Error('Could not list the OneDrive folder (' + r.status + ')');
      items.push(...(r.json.value || []));
      next = r.json['@odata.nextLink'] || null;
    }
    return items;
  }
  async function upload(token, folder, name, file) {
    const total = (await fsp.stat(file)).size;
    if (!total) throw Error('Refusing to upload an empty file');
    const s = await graphJson(token, 'POST', `${folderUrl(folder)}/${encodeURIComponent(name)}:/createUploadSession`, {item: {'@microsoft.graph.conflictBehavior': 'replace'}});
    if (s.status !== 200 || !s.json?.uploadUrl) throw Error('OneDrive refused the upload (' + s.status + ')');
    const fd = await fsp.open(file, 'r');
    try {
      let offset = 0, item = null;
      while (offset < total) {
        const len = Math.min(CHUNK, total - offset);
        const buf = Buffer.alloc(len); await fd.read(buf, 0, len, offset);
        // The pre-authenticated upload URL must not receive the bearer token.
        const res = await fetchImpl(s.json.uploadUrl, {method: 'PUT', headers: {'content-length': String(len), 'content-range': `bytes ${offset}-${offset + len - 1}/${total}`}, body: buf});
        if (res.status === 200 || res.status === 201) { item = await res.json(); break; }
        if (res.status !== 202) throw Error('OneDrive upload stopped (' + res.status + ')');
        offset += len;
      }
      if (!item || Number(item.size) !== total) throw Error('OneDrive upload size did not match');
      return {id: item.id, name, bytes: total};
    } finally { await fd.close(); }
  }
  async function remove(token, id) {
    const r = await graphJson(token, 'DELETE', `/me/drive/items/${encodeURIComponent(id)}`);
    if (r.status !== 204 && r.status !== 404) throw Error('Could not delete an old OneDrive backup (' + r.status + ')');
  }
  return {startDeviceCode, pollDeviceCode, accessToken, ensureFolder, list, upload, remove};
}
function safeErr(json) { return String(json?.error || 'unknown').replace(/[^a-z_]/gi, '').slice(0, 60) || 'unknown'; }

// ---------- nightly run ----------
async function newestDump(dir, now, maxAgeHours) {
  const names = (await fsp.readdir(dir)).filter(n => DUMP_RE.test(n)).sort();
  const name = names.at(-1);
  if (!name) throw Error('No nightly database backup was found');
  const file = path.join(dir, name), st = await fsp.stat(file);
  if (now - st.mtimeMs > maxAgeHours * 3600e3) throw Error('Tonight\'s database backup is missing (newest is older than ' + maxAgeHours + ' hours)');
  if (st.size < 100000) throw Error('The database backup is unexpectedly small');
  await pipeline(fs.createReadStream(file), zlib.createGunzip(), new (require('node:stream').Writable)({write(_c, _e, cb) { cb(); }}));
  return {file, name, bytes: st.size};
}
function tarUploads(uploadsDir, dest) {
  return new Promise((ok, fail) => {
    const p = spawn('tar', ['-czf', dest, '-C', path.dirname(uploadsDir), path.basename(uploadsDir)], {stdio: ['ignore', 'ignore', 'pipe']});
    let err = ''; p.stderr.on('data', d => { err = (err + d).slice(-300); });
    p.on('error', fail);
    p.on('close', code => code === 0 ? ok() : fail(Error('Could not archive the uploaded files (tar ' + code + ')')));
  });
}
function expired(name, today, keepDays) {
  const m = OUR_RE.exec(name);
  return Boolean(m) && m[2] <= daysBefore(today, keepDays);
}

async function runBackup(opts = {}) {
  const p = paths(opts.dir || LIVE_DIR);
  const now = opts.now || Date.now();
  const today = sastDate(new Date(now));
  const status = {ok: false, startedAt: new Date(now).toISOString(), day: today, step: 'configuration'};
  const tempFiles = [];
  try {
    const cfg = await readJson(p.config, {});
    if (!cfg.clientId || !cfg.tenantId || !cfg.folder) throw Error('Backups are not set up yet (Microsoft app details missing)');
    if (!cfg.publicKeyPem) throw Error('Backups are not set up yet (no encryption key)');
    await ensurePrivateDir(p.base); await ensurePrivateDir(p.outbox); await ensurePrivateDir(p.tmp);

    status.step = 'database';
    const dump = await newestDump(opts.backupsDir || LIVE_BACKUPS_DIR, now, opts.maxAgeHours || 6);

    status.step = 'uploads';
    const uploadsDir = opts.uploadsDir || LIVE_UPLOADS_DIR;
    await fsp.access(uploadsDir);
    const tarFile = path.join(p.tmp, 'uploads-' + process.pid + '.tar.gz');
    tempFiles.push(tarFile);
    await fsp.rm(tarFile, {force: true});
    await tarUploads(uploadsDir, tarFile);

    status.step = 'encryption';
    const outputs = [];
    for (const [kind, src, ext] of [['db', dump.file, 'sql'], ['uploads', tarFile, 'tar']]) {
      const name = `tk2m-crm-${kind}-${today}.${ext}.gz.tk2mbak`;
      const dest = path.join(p.outbox, name);
      await fsp.rm(dest, {force: true});
      const enc = await encryptFile(src, dest, cfg.publicKeyPem, kind === 'db' ? dump.name : 'private_uploads.tar.gz');
      outputs.push({kind, name, file: dest, bytes: enc.bytes, sourceBytes: (await fsp.stat(src)).size});
    }
    await fsp.rm(tarFile, {force: true});

    status.step = 'onedrive';
    const g = client(opts.clientOptions);
    const token = await g.accessToken(cfg, p.token);
    await g.ensureFolder(token, cfg.folder);
    status.uploaded = [];
    for (const o of outputs) status.uploaded.push(await g.upload(token, cfg.folder, o.name, o.file));

    status.step = 'retention';
    const keep = cfg.retentionDays || 7;
    status.deletedOneDrive = [];
    for (const item of await g.list(token, cfg.folder)) {
      if (expired(item.name, today, keep)) { await g.remove(token, item.id); status.deletedOneDrive.push(item.name); }
    }
    status.deletedLocal = [];
    for (const name of await fsp.readdir(p.outbox)) {
      if (expired(name, today, keep)) { await fsp.rm(path.join(p.outbox, name), {force: true}); status.deletedLocal.push(name); }
    }
    status.files = outputs.map(({kind, name, bytes, sourceBytes}) => ({kind, name, bytes, sourceBytes}));
    status.keyFingerprint = publicKeyInfo(cfg.publicKeyPem).fingerprint;
    status.ok = true; status.step = 'done';
  } catch (e) {
    status.error = String(e.message || e).slice(0, 300);
  } finally {
    for (const f of tempFiles) await fsp.rm(f, {force: true}).catch(() => {});
    status.finishedAt = new Date().toISOString();
    await saveJson(p.status, status).catch(() => {});
  }
  return status;
}

module.exports = {LIVE_DIR, LIVE_BACKUPS_DIR, LIVE_UPLOADS_DIR, SCOPE, OUR_RE, paths, readJson, saveJson, ensurePrivateDir,
  validateSettings, publicKeyInfo, encryptFile, decryptFile, client, runBackup, sastDate, expired};
