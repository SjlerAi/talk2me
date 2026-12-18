'use strict';
// cPanel cron, after the 01:02 nightly database dump (Africa/Johannesburg):
//   30 1 * * *  /bin/flock -n /home/talk/crm-live/offsite-backup/run.lock /bin/timeout -k 10s 20m /usr/bin/nice -n 12
//               /opt/alt/alt-nodejs20/root/usr/bin/node /home/talk/repositories/talk2me-crm-stage/scripts/tk2m-nightly-offsite-backup.js
//               >> /home/talk/crm-live/logs/offsite-backup.log 2>&1
// Encrypts last night's database dump and the private uploads, sends them to the
// Owner's OneDrive and keeps the newest 7 days. Emails the Owner when a night fails.
const fs = require('node:fs');
const dotenv = require('dotenv');
const env = dotenv.parse(fs.readFileSync('/home/talk/crm-migration/production-runtime.env'));
for (const [key, value] of Object.entries({CRM_LIVE_MODE: 'true', APP_URL: 'https://crm.tk2m.co.za', DB_NAME: 'talk_crm_stage', DB_USER: 'talk_crmstg'})) {
  if (env[key] !== value) throw new Error('Offsite backup refused: incorrect ' + key);
}
Object.assign(process.env, env, {TZ: 'Africa/Johannesburg'});
const backup = require('../src/services/tk2m-offsite-backup');

async function alert(status) {
  const cfg = await backup.readJson(backup.paths(backup.LIVE_DIR).config, {});
  if (!cfg.alertEmail) return 'no alert address set';
  const mailer = require('../src/services/mailer');
  const transport = mailer.createTk2mTasksTransporter();
  if (!transport) return 'mail relay not configured';
  await transport.sendMail({
    from: `${mailer.TK2M_TASKS_NAME} <${mailer.TK2M_TASKS_FROM}>`, to: cfg.alertEmail,
    subject: 'TK2M CRM backup FAILED ' + status.day,
    text: `Tonight's off-server CRM backup did not complete.\n\nStep: ${status.step}\nReason: ${status.error}\n\n` +
      'The CRM itself is not affected. Open Administration > Backups in the CRM for details.'
  });
  return 'alert sent';
}

(async () => {
  const status = await backup.runBackup();
  if (status.ok) {
    console.log(`[offsite-backup] ${status.finishedAt} OK ${status.files.map(f => f.name + ' ' + f.bytes).join(', ')} deleted=${status.deletedOneDrive.length}`);
    return;
  }
  let note = '';
  try { note = await alert(status); } catch (e) { note = 'alert failed: ' + String(e.message || e).slice(0, 120); }
  console.error(`[offsite-backup] ${status.finishedAt} FAILED step=${status.step} reason=${status.error} (${note})`);
  process.exitCode = 1;
})().catch(e => { console.error('[offsite-backup] FAILED ' + String(e.message || e).slice(0, 200)); process.exitCode = 1; });
