require('dotenv').config();
const { startAgentDeadlineScheduler } = require('./src/services/agent-deadline-scheduler');
const express = require('express');
const path = require('path');
const session = require('express-session');
const expressLayouts = require('express-ejs-layouts');
const crypto = require('crypto');
const fs = require('fs');
const db = require('./src/config/db');
const packageInfo = require('./package.json');
const workerReleaseIdentity = require('./src/services/worker-release-identity');
const { startNightlyLogoutWorker, ensureNightlyLogoutSchema } = require('./src/services/nightly-logout');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(require('./src/middleware/security-headers').securityHeaders({
  hsts: String(process.env.CRM_LIVE_MODE || '').trim().toLowerCase() === 'true' ||
    String(process.env.CRM_STAGE_MODE || '').trim().toLowerCase() === 'true'
}));

const configuredBasePath = String(process.env.BASE_PATH || '/talk2me').trim();
const BASE_PATH = configuredBasePath === '/' ? '' : '/' + configuredBasePath.split('/').filter(Boolean).join('/');
const PORT = process.env.PORT || 3000;
const sessionSecure = String(process.env.SESSION_SECURE || 'false').toLowerCase() === 'true';
const UAT_MODE = String(process.env.UAT_MODE || '').trim().toLowerCase() === 'true';
const CRM_STAGE_MODE = String(process.env.CRM_STAGE_MODE || '').trim().toLowerCase() === 'true';
const CRM_LIVE_MODE = String(process.env.CRM_LIVE_MODE || '').trim().toLowerCase() === 'true';
const TK2M_SITE = CRM_STAGE_MODE || CRM_LIVE_MODE;
if (CRM_LIVE_MODE && CRM_STAGE_MODE) throw new Error('CRM cannot operate as live and staging at once');
const APP_ENVIRONMENT = CRM_LIVE_MODE ? 'production' : (CRM_STAGE_MODE ? 'staging' : (UAT_MODE ? 'uat' : 'production'));
// Retire Cudu on the permanent TK2M CRM, including after production cutover.
// UENT keeps its existing Cudu behavior until that system is decommissioned.
const CUDO_DISABLED = TK2M_SITE ||
  String(process.env.APP_URL || '').trim().replace(/\/$/, '').toLowerCase() === 'https://crm.tk2m.co.za';
const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;

function assetVersionForRelease() {
  const baseVersion = String(packageInfo.version || process.env.APP_VERSION || 'dev');
  try {
    const release = JSON.parse(fs.readFileSync(path.join(__dirname, '.talk2me-release.json'), 'utf8'));
    const commit = String(release.commit || '').trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(commit)) return `${baseVersion}-${commit.slice(0,12)}`;
  } catch (_) {
    // Local development / pre-release CI has no release metadata yet.
  }
  return baseVersion;
}

class MySqlSessionStore extends session.Store {
  key(sid) { return crypto.createHash('sha256').update(String(sid)).digest('hex'); }
  get(sid, callback) {
    db.execute('SELECT session_data FROM app_sessions WHERE session_id=:id AND expires_at>NOW() LIMIT 1', { id:this.key(sid) })
      .then(([rows]) => {
        if (!rows[0]) return callback(null, null);
        try { callback(null, JSON.parse(rows[0].session_data)); } catch (error) { callback(error); }
      }).catch(callback);
  }
  set(sid, value, callback=()=>{}) {
    const cookieExpiry=value?.cookie?.expires ? new Date(value.cookie.expires) : new Date(Date.now()+EIGHT_HOURS_MS);
    const expiresAt=Number.isNaN(cookieExpiry.getTime()) ? new Date(Date.now()+EIGHT_HOURS_MS) : cookieExpiry;
    db.execute(`INSERT INTO app_sessions (session_id,session_data,expires_at)
      VALUES (:id,:data,:expiresAt)
      ON DUPLICATE KEY UPDATE session_data=VALUES(session_data),expires_at=VALUES(expires_at),updated_at=NOW()`, {
      id:this.key(sid), data:JSON.stringify(value), expiresAt
    }).then(()=>callback(null)).catch(callback);
  }
  destroy(sid, callback=()=>{}) {
    db.execute('DELETE FROM app_sessions WHERE session_id=:id',{id:this.key(sid)}).then(()=>callback(null)).catch(callback);
  }
  touch(sid, value, callback=()=>{}) { callback(null); }
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

if (UAT_MODE) {
  app.use((req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.set('Cache-Control', 'no-store');
    next();
  });
}

function registerPublicGet(route, handler) {
  app.get(route, handler);
  if (BASE_PATH) app.get(`${BASE_PATH}${route}`, handler);
}

registerPublicGet('/api/health', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await db.execute('SELECT 1 AS ok');
    res.json({ status: 'ok', service: 'talk2me-crm', database: 'connected', environment: APP_ENVIRONMENT });
  } catch (error) {
    console.error('Public health check failed:', error.message);
    res.status(503).json({ status: 'error', service: 'talk2me-crm', database: 'unavailable', environment: APP_ENVIRONMENT });
  }
});

registerPublicGet('/api/release', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const releasePath = path.join(__dirname, '.talk2me-release.json');
  try {
    const release = JSON.parse(fs.readFileSync(releasePath, 'utf8'));
    res.json({ ...release, environment: APP_ENVIRONMENT, ...workerReleaseIdentity });
  } catch (error) {
    res.status(503).json({
      service: 'talk2me-crm',
      status: 'release-metadata-unavailable',
      version: packageInfo.version || 'unknown',
      environment: APP_ENVIRONMENT
    });
  }
});

// Legacy UAT health diagnostics must not be publicly exposed on the live CRM.
if (UAT_MODE && !CRM_LIVE_MODE) {
  const publicUatWidgets = require('./src/routes/uat-work-widgets');
  registerPublicGet('/api/uat/widgets/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await publicUatWidgets.ensureSchema();
      const [rows] = await db.execute(`SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('staff_chat_messages','staff_chat_reads','staff_tasks','staff_task_workflow','staff_task_attachments')`);
      const names = new Set(rows.map(row => row.TABLE_NAME));
      const chat = names.has('staff_chat_messages') && names.has('staff_chat_reads');
      const tasks = names.has('staff_tasks') && names.has('staff_task_workflow');
      const taskAttachments = names.has('staff_task_attachments');
      const voiceDirectory = String(process.env.PRIVATE_UPLOAD_DIR || '').trim() === (CRM_LIVE_MODE
        ? '/home/talk/crm-live/uploads/talk2me_uat_private_uploads'
        : (CRM_STAGE_MODE ? '/home/talk/crm-migration/staging-uploads/talk2me_uat_private_uploads'
        : '/home/uent/talk2me_uat_private_uploads'));
      const healthy = chat && tasks && taskAttachments && voiceDirectory;
      res.status(healthy ? 200 : 503).json({
        status: healthy ? 'ok' : 'error',
        environment: 'uat',
        database: 'connected',
        chat,
        tasks,
        taskAttachments,
        voiceDirectory
      });
    } catch (error) {
      console.error('Public UAT widget health check failed:', error.message);
      res.status(503).json({ status: 'error', environment: 'uat', database: 'unavailable', chat: false, tasks: false, taskAttachments: false, voiceDirectory: false });
    }
  });
  const { ensureUsageSchema } = require('./src/services/usage-telemetry');
  registerPublicGet('/api/uat/telemetry/health', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await Promise.all([ensureUsageSchema(), ensureNightlyLogoutSchema()]);
      const [[usage]] = await db.execute(`SELECT COUNT(*) total,MAX(occurred_at) last_event_at FROM crm_usage_events`);
      const [[logout]] = await db.execute(`SELECT enabled,TIME_FORMAT(logout_time,'%H:%i:%s') logout_time,timezone
        FROM nightly_logout_settings WHERE id=1 LIMIT 1`);
      const healthy = Boolean(logout) && Number(logout.enabled) === 1 && String(logout.logout_time) === '18:00:00';
      res.status(healthy ? 200 : 503).json({
        status: healthy ? 'ok' : 'error',
        environment: 'uat',
        telemetry: true,
        totalEvents: Number(usage?.total || 0),
        lastEventAt: usage?.last_event_at || null,
        dailyLogin: true,
        automaticLogout: logout ? {
          enabled: Boolean(logout.enabled),
          time: logout.logout_time,
          timezone: logout.timezone
        } : null
      });
    } catch (error) {
      console.error('Public UAT telemetry health check failed:', error.message);
      res.status(503).json({ status:'error',environment:'uat',telemetry:false,dailyLogin:true,automaticLogout:null });
    }
  });

}

app.use(session({
  name: CRM_LIVE_MODE ? 'talk2me.tk2m.sid' : (CRM_STAGE_MODE ? 'talk2me.tk2m.stage.sid' : (UAT_MODE ? 'talk2me.uat.sid' : 'talk2me.sid')),
  secret: process.env.SESSION_SECRET,
  store: new MySqlSessionStore(),
  resave: false,
  saveUninitialized: false,
  rolling: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: sessionSecure, maxAge: EIGHT_HOURS_MS }
}));

app.use((req, res, next) => {
  res.locals.basePath = BASE_PATH;
  res.locals.currentUser = req.session.user || null;
  res.locals.appName = process.env.APP_NAME || 'Talk2Me CRM';
  res.locals.appVersion = packageInfo.version || process.env.APP_VERSION || 'dev';
  res.locals.assetVersion = assetVersionForRelease();
  res.locals.appBuild = process.env.APP_BUILD || '2026-07-13';
  res.locals.panelMode = require('./src/middleware/tk2m-os-entry').panelModeFor(req, CRM_LIVE_MODE);
  res.locals.voipUrlTemplate = process.env.VOIP_URL_TEMPLATE || '';
  res.locals.unreadTaskCount = 0;
  res.locals.isUat = UAT_MODE;
  res.locals.isStaging = TK2M_SITE;
  res.locals.isLive = CRM_LIVE_MODE;
  res.locals.cudoDisabled = CUDO_DISABLED;
  next();
});

const { dailySessionMiddleware } = require('./src/middleware/auth');
const { usageMiddleware } = require('./src/services/usage-telemetry');
app.use(dailySessionMiddleware());
app.use(usageMiddleware());
// TK2M domain-root compatibility: pre-cutover links must never load a stale
// /talk2me customer window. Redirect read-only routes to the canonical root.
// UENT is untouched; unsafe methods are not replayed into live CRM endpoints.
if (CRM_LIVE_MODE) {
  const { legacyRootPath } = require('./src/services/tk2m-legacy-route');
  app.use('/talk2me', (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.sendStatus(404);
    const destination = legacyRootPath(req.originalUrl);
    if (!destination) return res.sendStatus(400);
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(302, destination);
  });
}
// Keep the independent test CRM safe when the temporary hosting password is removed.
const tk2mStaffLogin = require('./src/middleware/tk2m-staging-login');
app.use(tk2mStaffLogin.protectPrivateRoutes);
// Private TK2M operational evidence: never register a public or UENT route.
if (CRM_LIVE_MODE) {
  const {businessDate}=require('./src/middleware/auth');
  const {createHandler}=require('./src/routes/tk2m-release-receipt');
  app.all('/api/owner/release-receipt',createHandler({db,worker:workerReleaseIdentity,businessDate}));
}

// A deliberately distributed original-cohort account uses exact line access.
if (CRM_LIVE_MODE) app.use(require('./src/services/tk2m-cohort-line-scope').routeGuard(db));

// Audited bookmarks and top-level customer links enter the one live OS.
if (CRM_LIVE_MODE) app.use(require('./src/middleware/tk2m-os-entry').tk2mOsEntry);

function registerPwaRoute(route, handler) {
  app.get(route, handler);
  if (BASE_PATH) app.get(`${BASE_PATH}${route}`, handler);
}

registerPwaRoute('/manifest.webmanifest', (req, res) => {
  const scope = `${BASE_PATH || ''}/` || '/';
  res.type('application/manifest+json').send({
    id: `${BASE_PATH || ''}/workspace`,
    name: CRM_LIVE_MODE ? 'Talk2Me CRM' : (UAT_MODE ? 'Talk2Me CRM UAT' : 'Talk2Me OS'),
    short_name: CRM_LIVE_MODE ? 'Talk2Me CRM' : (UAT_MODE ? 'Talk2Me UAT' : 'Talk2Me'),
    description: CRM_LIVE_MODE ? 'Talk2Me customer and staff command centre' : (UAT_MODE ? 'Talk2Me isolated CRM test environment' : 'Talk2Me customer and staff command centre'),
    start_url: `${BASE_PATH || ''}/workspace`,
    scope,
    display: 'standalone',
    background_color: '#202832',
    theme_color: '#202832',
    icons: [
      { src: `${BASE_PATH || ''}/public/images/favicon-192x192.png`, sizes: '192x192', type: 'image/png' },
      { src: `${BASE_PATH || ''}/public/images/favicon-512x512.png`, sizes: '512x512', type: 'image/png' },
      { src: `${BASE_PATH || ''}/public/images/favicon-512x512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  });
});

registerPwaRoute('/offline', (req, res) => {
  res.status(503).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#202832"><title>Talk2Me is offline</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#202832;color:#fff;font-family:system-ui,sans-serif}.card{max-width:560px;margin:24px;padding:34px;border-radius:18px;background:#fff;color:#202832;box-shadow:0 24px 70px rgba(0,0,0,.35)}h1{margin-top:0}p{line-height:1.6;color:#5d6875}</style></head><body><main class="card"><h1>Talk2Me is offline</h1><p>A secure internet connection is required to access customer information. Reconnect and reopen Talk2Me.</p></main></body></html>`);
});

registerPwaRoute('/service-worker.js', (req, res) => {
  const base = BASE_PATH || '';
  const version = assetVersionForRelease().replace(/[^a-zA-Z0-9._-]/g, '-');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.type('application/javascript').send(`
const CACHE_NAME = 'talk2me-static-${version}';
const BASE = ${JSON.stringify(base)};
const OFFLINE_URL = BASE + '/offline';
const PRECACHE = [
  OFFLINE_URL,
  BASE + '/public/images/favicon-192x192.png',
  BASE + '/public/images/favicon-512x512.png',
  BASE + '/public/images/talk2me-logo.png'
];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('talk2me-static-') && key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => caches.match(OFFLINE_URL)));
    return;
  }
  const isStatic = url.pathname.startsWith(BASE + '/public/');
  if (!isStatic) return;
  // Live CSS/JS are release-versioned public assets. Serve repeated requests
  // from the active release cache; NEVER cache customer HTML or API data.
  const versionedAppAsset = url.searchParams.has('v') && (
    (url.pathname.startsWith(BASE + '/public/css/') && url.pathname.endsWith('.css')) ||
    (url.pathname.startsWith(BASE + '/public/js/') && url.pathname.endsWith('.js'))
  );
  if (${CRM_LIVE_MODE ? 'true' : 'false'} && versionedAppAsset) {
    event.respondWith(caches.open(CACHE_NAME).then(async cache => {
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) {
        try { await cache.put(request, response.clone()); } catch (_) {}
      }
      return response;
    }));
    return;
  }
  event.respondWith(caches.open(CACHE_NAME).then(async cache => {
    const cached = await cache.match(request);
    if (${UAT_MODE ? 'true' : 'false'}) {
      try {
        const response = await fetch(request, { cache: 'no-store' });
        if (response.ok) cache.put(request, response.clone());
        return response;
      } catch (_) {
        return cached || Response.error();
      }
    }
    const network = fetch(request).then(response => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    }).catch(() => cached);
    return cached || network;
  }));
});
`);
});

// Retired Cudu assets must not revive the widget from stale shell HTML.
if (CUDO_DISABLED) {
  app.get('/public/js/cudo-widget.js', (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.type('application/javascript').send(
      "document.querySelectorAll('.cudo-root').forEach(function(node){node.remove();});");
  });
  app.get('/public/css/cudo-widget.css', (req, res) => {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.type('text/css').send('.cudo-root{display:none!important}');
  });
}
// TK2M production never serves the old UAT warning stylesheet. A browser
// holding a pre-cutover stylesheet URL must receive an inert replacement;
// the live layout also overrides any previously cached CSS inside iframes.
if (CRM_LIVE_MODE) {
  app.get('/public/uat-safety.css', (req, res) => {
    res.set('Cache-Control', 'private, no-store, max-age=0');
    res.type('text/css').send('/* TK2M production: UAT warning retired. */ body.command-body::before{content:none!important;display:none!important} body.command-body{padding-top:0!important}');
  });
}
// In production, immutable versioned CSS/JS may be reused between CRM pop-ups.
// Do not cache HTML, API responses, unversioned assets or uploaded documents.
const { cacheControlForStatic } = require('./src/services/tk2m-static-cache-policy');
const publicAssetRoot = path.join(__dirname, 'public');
const staticOptions = CRM_LIVE_MODE ? {
  setHeaders(res, file) {
    res.setHeader('Cache-Control', cacheControlForStatic({
      live: CRM_LIVE_MODE, root: publicAssetRoot, file,
      requestUrl: res.req.originalUrl, releaseVersion: assetVersionForRelease()
    }));
  }
} : undefined;
app.use('/public', express.static(publicAssetRoot, staticOptions));
if (BASE_PATH) app.use(`${BASE_PATH}/public`, express.static(publicAssetRoot, staticOptions));

// Protected TK2M-only review portal. UENT live never loads the new routes.
if (TK2M_SITE) {
  const dataReview = require('./src/routes/tk2m-data-review');
  const mergePlans = require('./src/routes/tk2m-merge-plans');
  // Cellbase history (IMEIs, repairs, orders, invoices) copied into the CRM.
  const cellbaseHistory = require('./src/routes/tk2m-cellbase-history');
  app.use('/', mergePlans);
  app.use('/', dataReview);
  app.use('/', cellbaseHistory);
  // Repairs: book in, send away, receive, complete and hand back (Cellbase-style workflow).
  const repairsRoutes = require('./src/routes/tk2m-repairs');
  app.use('/', repairsRoutes);
  if (BASE_PATH) { app.use(BASE_PATH, mergePlans); app.use(BASE_PATH, dataReview); app.use(BASE_PATH, cellbaseHistory); app.use(BASE_PATH, repairsRoutes); }
}

const usageTelemetry = require('./src/routes/usage-telemetry');
app.use('/', usageTelemetry);
if (BASE_PATH) app.use(BASE_PATH, usageTelemetry);

// Management-only weekly CRM usage audit from current UENT release.
const weeklyStaffUsage = require('./src/routes/staff-usage-weekly').router;
app.use('/', weeklyStaffUsage);
if (BASE_PATH) app.use(BASE_PATH, weeklyStaffUsage);
// Read-only Owner report: daily screens with and without measured usage.
const dailyScreenUsage = require('./src/routes/staff-usage-daily');
app.use('/', dailyScreenUsage);
if (BASE_PATH) app.use(BASE_PATH, dailyScreenUsage);

const nightlyLogoutSettings = require('./src/routes/nightly-logout-settings');
app.use('/', nightlyLogoutSettings);
if (BASE_PATH) app.use(BASE_PATH, nightlyLogoutSettings);

const provisionalFixedSave = require('./src/routes/provisional-fixed-save');
app.use('/', provisionalFixedSave);
if (BASE_PATH) app.use(BASE_PATH, provisionalFixedSave);

const provisionalMobileSave = require('./src/routes/provisional-mobile-save');
app.use('/', provisionalMobileSave);
if (BASE_PATH) app.use(BASE_PATH, provisionalMobileSave);

const customer360Safe = require('./src/routes/customer-360-safe');
app.use('/', customer360Safe);
if (BASE_PATH) app.use(BASE_PATH, customer360Safe);

const osLauncherSettings = require('./src/routes/os-launcher-settings');
app.use('/', osLauncherSettings);
if (BASE_PATH) app.use(BASE_PATH, osLauncherSettings);

const legacyClientClaimDecisions = require('./src/routes/legacy-client-claim-decisions');
app.use('/', legacyClientClaimDecisions);
if (BASE_PATH) app.use(BASE_PATH, legacyClientClaimDecisions);

// One-off owner-only redistribution. No navigation or public data endpoint.
if (CRM_LIVE_MODE) {
  const temporaryJohnnyReassignment = require('./src/routes/temporary-johnny-reassignment');
  app.use('/', temporaryJohnnyReassignment.createRouter({db,requireAuth:require('./src/middleware/auth').requireAuth}));
}

// Standalone owner-only customer package allocation; no normal CRM navigation.
if (CRM_LIVE_MODE) {
  const packageAllocation = require('./src/routes/tk2m-customer-package-allocation');
  app.use('/', packageAllocation.createRouter({db,requireAuth:require('./src/middleware/auth').requireAuth}));
}

// Permanent management portfolio; independent of the temporary allocation workspace.
if(CRM_LIVE_MODE){
  const {requireAuth,businessDate}=require('./src/middleware/auth');
  const portfolio=require('./src/routes/tk2m-staff-client-portfolio').createRouter({db,requireAuth,businessDate});
  app.use('/',portfolio);
  if(BASE_PATH)app.use(BASE_PATH,portfolio);
}

const clientAssignmentCentre = require('./src/routes/client-assignment-centre');
app.use('/', clientAssignmentCentre);
if (BASE_PATH) app.use(BASE_PATH, clientAssignmentCentre);
 
// Separate, expiring owner-only database cleanup workspace. No OS menu entry,
// new credentials, legacy UAT cleanup activation or business-data writer.
if (CRM_LIVE_MODE) {
  const resolution = require('./src/routes/temporary-database-resolution');
  const resolutionRouter = resolution.createRouter({
    db,
    requireAuth: require('./src/middleware/auth').requireAuth,
    loadCases: require('./src/services/tk2m-review-cases').loadCases,
    loadGroups: clientAssignmentCentre.loadAccountGroups,
    johnny: require('./src/services/temporary-johnny-reassignment')
  });
  app.use('/', resolutionRouter);
  if (BASE_PATH) app.use(BASE_PATH, resolutionRouter);
}


// UENT customer follow-through and upgrade review workflows.
const blackFridayCampaign = require('./src/routes/black-friday-campaign');
app.use('/', blackFridayCampaign);
if (BASE_PATH) app.use(BASE_PATH, blackFridayCampaign);

const groupedUpgradeAccounts = require('./src/routes/grouped-upgrade-accounts');
app.use('/', groupedUpgradeAccounts);
if (BASE_PATH) app.use(BASE_PATH, groupedUpgradeAccounts);

const groupedUpgradeLineReview = require('./src/routes/grouped-upgrade-line-review');
app.use('/', groupedUpgradeLineReview);
if (BASE_PATH) app.use(BASE_PATH, groupedUpgradeLineReview);

const approvalCentre = require('./src/routes/approval-centre');
app.use('/', approvalCentre);
if (BASE_PATH) app.use(BASE_PATH, approvalCentre);

const approvalDecisionsSafe = require('./src/routes/approval-decisions-safe');
app.use('/', approvalDecisionsSafe);
if (BASE_PATH) app.use(BASE_PATH, approvalDecisionsSafe);

const legacyClientClaimReconciliation = require('./src/routes/legacy-client-claim-reconciliation');
app.use('/', legacyClientClaimReconciliation);
if (BASE_PATH) app.use(BASE_PATH, legacyClientClaimReconciliation);

const osOperations = require('./src/routes/os-operations');
app.use('/', osOperations);
if (BASE_PATH) app.use(BASE_PATH, osOperations);

const osSearchActions = require('./src/routes/os-search-actions');
app.use('/', osSearchActions);
if (BASE_PATH) app.use(BASE_PATH, osSearchActions);

const osCustomerActions = require('./src/routes/os-customer-actions');
app.use('/', osCustomerActions);
if (BASE_PATH) app.use(BASE_PATH, osCustomerActions);

if (CRM_LIVE_MODE) {
  const staffAttention = require('./src/routes/tk2m-staff-attention');
  app.use('/', staffAttention);
  if (BASE_PATH) app.use(BASE_PATH, staffAttention);
  const communicationsBrief = require('./src/routes/tk2m-communications-brief');
  app.use('/', communicationsBrief);
  if (BASE_PATH) app.use(BASE_PATH, communicationsBrief);
  const staffPriorities=require('./src/routes/tk2m-staff-priorities');
  app.use('/',staffPriorities);
  if(BASE_PATH)app.use(BASE_PATH,staffPriorities);
  const scheduledCommunications=require('./src/routes/tk2m-scheduled-communications');
  app.use('/',scheduledCommunications);
  if(BASE_PATH)app.use(BASE_PATH,scheduledCommunications);
}

const staffWorkAccess = require('./src/routes/staff-work-access');
app.use('/', staffWorkAccess);
if (BASE_PATH) app.use(BASE_PATH, staffWorkAccess);

if (UAT_MODE) {
  const calendarProductivity = require('./src/routes/calendar-productivity');
  app.use('/', calendarProductivity);
  if (BASE_PATH) app.use(BASE_PATH, calendarProductivity);

  const uatWorkWidgets = require('./src/routes/uat-work-widgets');
  app.use('/', uatWorkWidgets);
  if (BASE_PATH) app.use(BASE_PATH, uatWorkWidgets);

  const uatLibrary = require('./src/routes/uat-library');
  app.use('/', uatLibrary);
  if (BASE_PATH) app.use(BASE_PATH, uatLibrary);

  const uatCommandCentre = require('./src/routes/uat-command-centre');
  app.use('/', uatCommandCentre);
  if (BASE_PATH) app.use(BASE_PATH, uatCommandCentre);

  const uatClientVisibility = require('./src/routes/uat-client-visibility');
  app.use('/', uatClientVisibility);
  if (BASE_PATH) app.use(BASE_PATH, uatClientVisibility);

  // Direct ViralCo source report replaces the old manually transcribed account sheet route.
  const uatViralcoSync = require('./src/routes/uat-viralco-sync');
  app.use('/', uatViralcoSync);
  if (BASE_PATH) app.use(BASE_PATH, uatViralcoSync);

  const temporaryCleanupFlow = require('./src/routes/temporary-cleanup-flow');
  const temporaryCleanup = require('./src/routes/temporary-cleanup');
  const temporaryCleanupCorrections = require('./src/routes/temporary-cleanup-corrections');
  const temporaryCleanupConsolidate = require('./src/routes/temporary-cleanup-consolidate');
  const temporaryCleanupAssignment = require('./src/routes/temporary-cleanup-assignment').router;
  for (const route of [temporaryCleanupFlow, temporaryCleanup, temporaryCleanupCorrections, temporaryCleanupConsolidate, temporaryCleanupAssignment]) {
    app.use('/', route);
    if (BASE_PATH) app.use(BASE_PATH, route);
  }

  // Isolated signed CRM endpoint for Zippy, available only in UAT.
  // No browser session or generic staff access is granted by this integration.
  // A live Zippy instance must never issue instructions to a test database.
  if (!CRM_STAGE_MODE && (!CRM_LIVE_MODE || process.env.CRM_ZIPPY_INTEGRATION_ENABLED === 'true')) {
    const zippyIntegration = require('./src/routes/zippy-integration');
    app.use('/', zippyIntegration);
    if (BASE_PATH) app.use(BASE_PATH, zippyIntegration);
  }

  // Current UENT Master Customer search must run before legacy fixed.js search.
  const masterCustomerSearch = require('./src/routes/base-details-search');
  app.use('/', masterCustomerSearch);
  if (BASE_PATH) app.use(BASE_PATH, masterCustomerSearch);

  // Cudu is permanently retired on crm.tk2m.co.za. Keep UENT unchanged.
  // The separate Zippy bridge is enabled only at an approved CRM cutover.
  if (!CUDO_DISABLED) {
    const cudoAi = require('./src/routes/cudo-ai');
    app.use('/', cudoAi);
    if (BASE_PATH) app.use(BASE_PATH, cudoAi);
  }

  const managementIntelligence = require('./src/routes/management-intelligence');
  app.use('/', managementIntelligence);
  if (BASE_PATH) app.use(BASE_PATH, managementIntelligence);
}

const osProductivity = require('./src/routes/os-productivity');
app.use('/', osProductivity);
if (BASE_PATH) app.use(BASE_PATH, osProductivity);

const osRoutes = require('./src/routes/os');
app.use('/', osRoutes);
if (BASE_PATH) app.use(BASE_PATH, osRoutes);

const officeIntelligence = require('./src/routes/office-intelligence');
app.use('/', officeIntelligence);
if (BASE_PATH) app.use(BASE_PATH, officeIntelligence);

if (CRM_LIVE_MODE) {
  // TK2M Back Office document and one-recipient email workflow.
  app.use('/', require('./src/routes/office-tools'));
  // Management-only, review-first billing comparison; additive schema is separately gated.
  app.use('/', require('./src/routes/account-intelligence'));
}
const routes = require('./src/routes');
app.use('/', routes);
if (BASE_PATH) app.use(BASE_PATH, routes);

app.get('/', (req, res) => res.redirect(`${BASE_PATH}/login`));
if (BASE_PATH) app.get(BASE_PATH, (req, res) => res.redirect(`${BASE_PATH}/login`));
app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'Page not found' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('error', { title: 'Server error', message: 'Something went wrong. Check server logs.' });
});
if (!CRM_STAGE_MODE && (!CRM_LIVE_MODE || process.env.CRM_BACKGROUND_WORKERS_ENABLED === 'true')) startAgentDeadlineScheduler();

// Numeric private development ports bind to loopback in staging. Passenger
// can supply a non-numeric listener (a Unix socket or its managed handle),
// which must be passed to listen() verbatim without a TCP host argument.
// The public staging vhost must stay behind cPanel Directory Privacy.
const stageListener = /^\d+$/.test(String(PORT)) ? Number(PORT) : String(PORT);
function onListening() {
  console.log(`Talk2Me CRM running on listener ${CRM_STAGE_MODE ? '[staging]' : PORT} with base path ${BASE_PATH} (${APP_ENVIRONMENT})`);
  if (!CRM_STAGE_MODE && (!CRM_LIVE_MODE || process.env.CRM_BACKGROUND_WORKERS_ENABLED === 'true')) startNightlyLogoutWorker();
}
if (TK2M_SITE && typeof stageListener === 'number') {
  app.listen(stageListener, '127.0.0.1', onListening);
} else {
  app.listen(stageListener, onListening);
}
