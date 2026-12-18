(() => {
  'use strict';
  const root = document.querySelector('[data-backup-root]');
  if (!root) return;
  const base = root.dataset.base || '';
  let csrf = root.dataset.csrf || '';
  let pollTimer = null;
  const $ = sel => root.querySelector(sel);
  const say = (text, bad = false) => { const m = $('[data-message]'); m.textContent = text; m.className = bad ? 'bad' : 'ok'; };
  const kb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  const when = iso => iso ? new Date(iso).toLocaleString('en-ZA', {timeZone: 'Africa/Johannesburg'}) : '';

  async function api(path, body) {
    const res = await fetch(base + '/api/tk2m/offsite-backup' + path, body === undefined ? {credentials: 'same-origin'} : {
      method: 'POST', credentials: 'same-origin',
      headers: {'content-type': 'application/json', 'X-TK2M-Backup-CSRF': csrf}, body: JSON.stringify(body)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'Request failed (' + res.status + ')');
    if (json.csrf) csrf = json.csrf;
    return json;
  }

  function render(s) {
    for (const [k, v] of Object.entries(s.settings)) { const el = $(`[data-field="${k}"]`); if (el && document.activeElement !== el) el.value = v; }
    const r = s.lastRun;
    $('[data-last-run]').innerHTML = '';
    const line = document.createElement('span');
    if (!r) line.textContent = 'No backup has run yet.';
    else if (r.ok) { line.className = 'ok'; line.textContent = `Last backup OK — ${when(r.finishedAt)}: ` + r.files.map(f => `${f.name} (${kb(f.bytes)})`).join(', '); }
    else { line.className = 'bad'; line.textContent = `Last backup FAILED — ${when(r.finishedAt)} at step “${r.step}”: ${r.error}`; }
    $('[data-last-run]').append(line);
    $('[data-key-state]').textContent = s.key ? `Key in use: ${s.key.fingerprint} (set ${when(s.key.setAt)}). Creating a new key replaces it for future backups; keep the old private key for older backups.` : 'No key yet.';
    $('[data-step="key"]').classList.toggle('done', Boolean(s.key));
    $('[data-step="settings"]').classList.toggle('done', Boolean(s.settings.clientId && s.settings.tenantId));
    $('[data-step="connect"]').classList.toggle('done', s.connected);
    const p = s.pending;
    const showCode = p && !p.done && !p.error;
    $('[data-device]').hidden = !showCode;
    if (showCode) {
      $('[data-device-code]').textContent = p.userCode;
      const a = $('[data-device-link]'); a.textContent = p.verificationUri; a.href = p.verificationUri;
    }
    $('[data-connect-state]').textContent = s.connected ? `Connected ${when(s.connectedAt)}.` : (p?.error ? p.error : 'Not connected.');
    $('[data-connect-state]').className = s.connected ? 'ok' : (p?.error ? 'bad' : 'muted');
    clearTimeout(pollTimer);
    if (showCode) pollTimer = setTimeout(refresh, 5000);
  }
  async function refresh() { try { render(await api('')); } catch (e) { say(e.message, true); } }
  async function act(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (e) { say(e.message, true); } finally { btn.disabled = false; if (btn.dataset.action === 'key') btn.disabled = !$('[data-key-confirm]').checked; }
  }

  const pem = (label, buf) => {
    const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
    return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
  };
  async function createKey() {
    if (!window.crypto?.subtle) throw new Error('This browser cannot create keys. Use a current Edge or Chrome.');
    const pair = await crypto.subtle.generateKey({name: 'RSA-OAEP', modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['encrypt', 'decrypt']);
    const spki = await crypto.subtle.exportKey('spki', pair.publicKey);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey);
    const fp = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', spki))).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    const blob = new Blob([pem('PRIVATE KEY', pkcs8)], {type: 'application/x-pem-file'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `TK2M-backup-private-key-${fp.slice(0, 12)}.pem`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    const s = await api('/public-key', {publicKeyPem: pem('PUBLIC KEY', spki)});
    if (s.key?.fingerprint !== fp) throw new Error('The server stored a different key. Do not use this key; try again.');
    render(s);
    say(`Key created. The private key file “${a.download}” was downloaded — store it safely now.`);
  }

  $('[data-key-confirm]').addEventListener('change', e => { $('[data-action="key"]').disabled = !e.target.checked; });
  root.addEventListener('click', e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || btn.disabled) return;
    const a = btn.dataset.action;
    if (a === 'save') act(btn, async () => {
      const body = {}; root.querySelectorAll('[data-field]').forEach(el => { body[el.dataset.field] = el.value; });
      render(await api('/settings', body)); say('Details saved.');
    });
    if (a === 'key') act(btn, createKey);
    if (a === 'connect') act(btn, async () => { render(await api('/connect', {})); say('Sign in with the code shown below.'); });
    if (a === 'test') act(btn, async () => {
      const s = await api('/test', {}); render(s);
      $('[data-test-state]').textContent = `Test OK: wrote a test file to “${s.test.folder}” (${s.test.files} file(s) in the folder).`;
      $('[data-test-state]').className = 'ok';
    });
    if (a === 'run') act(btn, async () => {
      render(await api('/run', {})); say('Backup started. It usually finishes within a few minutes; this page refreshes the result.');
      setTimeout(refresh, 60000); setTimeout(refresh, 180000);
    });
  });
  refresh();
})();
