# TK2M CRM nightly off-server backup (OneDrive)

## What runs each night

| Time (SAST) | Job | Result |
|---|---|---|
| 01:02 | existing `daily-crm-backup.js` | full live database dump in `/home/talk/crm-live/backups` (unchanged) |
| 01:30 | `scripts/tk2m-nightly-offsite-backup.js` | encrypts that dump plus the private uploads folder, uploads both to the Owner's OneDrive folder, keeps the newest 7 days (server outbox and OneDrive), emails the Owner on failure |

Files: `tk2m-crm-db-YYYY-MM-DD.sql.gz.tk2mbak` and `tk2m-crm-uploads-YYYY-MM-DD.tar.gz.tk2mbak`.

Encryption: AES-256-GCM per file, key wrapped with the Owner's RSA-4096 public key. The private key is created in the Owner's browser and is never on the server, in OneDrive (by instruction) or in GitHub. Without it no backup can be opened.

The job never reads database credentials and never logs tokens, keys or customer data.

## One-time setup (Owner, about 15 minutes)

1. **Microsoft Entra app.** In portal.azure.com, go to Microsoft Entra ID > App registrations > New registration.
   - Name: `TK2M CRM Backup`. Supported account types: this organisation only. No redirect URI.
   - Under Authentication, set "Allow public client flows" to **Yes**.
   - Under API permissions, add Microsoft Graph > Delegated > `Files.ReadWrite` and `offline_access`.
   - Copy the **Application (client) ID** and **Directory (tenant) ID** from Overview. These are not secrets.
2. **CRM > Administration > Backups:**
   1. Enter the two IDs, the folder (`TK2M CRM Backups`), 7 days and the alert email. Save.
   2. Tick the confirmation and select **Create key and download private key**. Store the downloaded `.pem` file safely: a password manager plus a USB stick. Do not store it in the backup folder.
   3. Select **Connect OneDrive**. On any device, open microsoft.com/devicelogin, enter the code, sign in as the Owner and accept.
   4. Select **Test OneDrive connection**. A small test file (no customer data) appears in the folder.
   5. Select **Back up now**. After a few minutes, the result shows on the screen and the two files appear in OneDrive.
3. **Schedule (exact Owner approval required).** Add this cPanel cron job, at minute 30, hour 1:
   ```
   /bin/flock -n /home/talk/crm-live/offsite-backup/run.lock /bin/timeout -k 10s 20m /usr/bin/nice -n 12 /opt/alt/alt-nodejs20/root/usr/bin/node /home/talk/repositories/talk2me-crm-stage/scripts/tk2m-nightly-offsite-backup.js >> /home/talk/crm-live/logs/offsite-backup.log 2>&1
   ```

## Restore

1. Download the night's file from OneDrive.
2. On any computer with Node 18+, run:
   ```
   node tk2m-backup-decrypt.js TK2M-backup-private-key-XXXX.pem tk2m-crm-db-2026-12-18.sql.gz.tk2mbak
   ```
   The script is standalone: copy `scripts/tk2m-backup-decrypt.js`.
3. The output is the normal `.sql.gz` database dump, or the `.tar.gz` of uploads. Restoring into production follows `DATABASE_CHANGE_PROCEDURE.md` and needs exact Owner approval: rehearse it first in the isolated recovery database.

If you create a new key, keep the old private key for backups made before the change.

## Not covered yet

- The existing dumps in `/home/talk/crm-live/backups` are kept indefinitely. The release driver uses that folder, so pruning it is a separate decision.
- A scheduled restore test of the OneDrive copy needs the private key, so it is done by the Owner.
