'use strict';
// Opens a TK2M encrypted backup (.tk2mbak) with the Owner's private key.
// Standalone: copy this one file to any computer with Node 18+ and run
//   node tk2m-backup-decrypt.js <private-key.pem> <backup-file.tk2mbak> [output-file]
// The database backup comes out as .sql.gz and the uploads as .tar.gz.
// The private key is never needed on the CRM server.
const fs = require('node:fs');
const crypto = require('node:crypto');
const {pipeline} = require('node:stream/promises');

const MAGIC = Buffer.from('TK2MBAK1\n');

async function decrypt(input, output, privateKeyPem) {
  const fd = fs.openSync(input, 'r');
  let head, size;
  try {
    size = fs.fstatSync(fd).size;
    head = Buffer.alloc(Math.min(size, 65536));
    fs.readSync(fd, head, 0, head.length, 0);
  } finally { fs.closeSync(fd); }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw Error('Not a TK2M backup file');
  const nl = head.indexOf(10, MAGIC.length);
  if (nl < 0) throw Error('Damaged backup header');
  const headerEnd = nl + 1;
  if (size < headerEnd + 16) throw Error('Damaged backup file');
  const header = JSON.parse(head.subarray(MAGIC.length, headerEnd).toString('utf8'));
  if (header.v !== 1 || header.alg !== 'AES-256-GCM') throw Error('Unsupported backup format');
  const tag = Buffer.alloc(16);
  const fd2 = fs.openSync(input, 'r');
  try { fs.readSync(fd2, tag, 0, 16, size - 16); } finally { fs.closeSync(fd2); }
  let key;
  try {
    key = crypto.privateDecrypt({key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'}, Buffer.from(header.key, 'base64'));
  } catch (_) { throw Error('This private key does not match this backup'); }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.iv, 'base64'));
  decipher.setAAD(head.subarray(0, headerEnd));
  decipher.setAuthTag(tag);
  const tmp = output + '.part';
  try {
    await pipeline(fs.createReadStream(input, {start: headerEnd, end: size - 17}), decipher, fs.createWriteStream(tmp, {mode: 0o600, flags: 'wx'}));
    fs.renameSync(tmp, output);
  } catch (_) {
    fs.rmSync(tmp, {force: true});
    throw Error('Could not open the backup: the file is damaged or was changed');
  }
  return header;
}

if (require.main === module) {
  const [keyFile, input, output] = process.argv.slice(2);
  if (!keyFile || !input) {
    console.error('Usage: node tk2m-backup-decrypt.js <private-key.pem> <backup-file.tk2mbak> [output-file]');
    process.exit(2);
  }
  const out = output || input.replace(/\.tk2mbak$/, '');
  if (out === input) { console.error('Output name must differ from the input'); process.exit(2); }
  if (fs.existsSync(out)) { console.error('Output already exists: ' + out); process.exit(2); }
  decrypt(input, out, fs.readFileSync(keyFile, 'utf8'))
    .then(h => console.log(`Opened -> ${out} (original ${h.name}, made ${h.created}, key ${h.fp})`))
    .catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = {decrypt};
