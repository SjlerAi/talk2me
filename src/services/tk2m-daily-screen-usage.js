'use strict';
// Read-only daily/7-day/30-day usage report. Production DATETIME is SAST.
// Catalog measures observed screen views/launcher selections; "no recorded use"
// is not a recommendation to delete functionality or proof that it was unused.
const db=require('../config/db');

const CATALOG=Object.freeze([

  {key:'document-files',category:'Documents',label:'Library file response',path:'/api/uat/library/files/:id',match:/^\/api\/uat\/library\/files\/:id$/},
  {key:'master-customer',category:'Customer reconciliation',label:'Master customer account detail',path:'/master-register/customer/:key',match:/^\/master-register\/customer\/[^/]+$/},
  {key:'master-holds',category:'Customer reconciliation',label:'Master upgrade holds',path:'/master-register/upgrade-holds',match:/^\/master-register\/upgrade-holds$/},
  {key:'customer-note',category:'Customers',label:'Customer note',path:'/customers/:id/notes/new',match:/^\/customers\/:id\/notes\/new$/},
  {key:'customer-proposal',category:'Customers',label:'Customer change proposal',path:'/customers/:id/propose-change',match:/^\/customers\/:id\/propose-change$/},
  {key:'customer-mobile-request',category:'Customers',label:'Customer mobile line request',path:'/customers/:id/request-mobile-line',match:/^\/customers\/:id\/request-mobile-line$/},
  {key:'customer-add-mobile',category:'Customers',label:'Add mobile line',path:'/customers/:id/add-mobile',match:/^\/customers\/:id\/add-mobile$/},
  {key:'customer-add-fixed',category:'Customers',label:'Add fixed line',path:'/customers/:id/add-fixed',match:/^\/customers\/:id\/add-fixed$/},
  {key:'new-inquiry',category:'Customer service',label:'New inquiry',path:'/queries/new',match:/^\/queries\/new$/},
  {key:'prospect-new',category:'Customer service',label:'New prospect',path:'/os/potential-client/new',match:/^\/os\/potential-client\/new$/},
  {key:'quick-add',category:'Daily workspace',label:'Quick add',path:'/os/quick-add/:type',match:/^\/os\/quick-add\/[^/]+$/},
  {key:'productivity-detail',category:'Daily workspace',label:'Follow-up / callback / prospect detail',path:'/os/productivity/:kind/:id',match:/^\/os\/productivity\/[^/]+\/:id$/},
  {key:'import-batch',category:'Administration',label:'Import batch detail',path:'/backoffice/data-import/batches/:id',match:/^\/backoffice\/data-import\/batches\/:id$/},
  {key:'import-batch-review',category:'Administration',label:'Import batch review',path:'/backoffice/data-import/batches/:id/review',match:/^\/backoffice\/data-import\/batches\/:id\/review$/},
  {key:'import-bulk-results',category:'Administration',label:'Monthly import bulk results',path:'Rendered view: monthly-import-bulk-results'},
  {key:'source-evidence',category:'Administration',label:'Monthly source evidence refresh',path:'Rendered view: monthly-source-evidence-refresh'},
  {key:'office-inbox-message',category:'Communications',label:'Office inbox message',path:'/backoffice/office-tools/inbox/:id',match:/^\/backoffice\/office-tools\/inbox\/:id$/},
  {key:'black-friday',category:'Commercial',label:'Black Friday campaign',path:'/black-friday',match:/^\/black-friday$/},
  {key:'viralco-sync',category:'Account reviews',label:'ViralCo account sync',path:'/customers/:id/viralco-sync',match:/^\/customers\/:id\/viralco-sync$/},
  {key:'management-agent',category:'Management',label:'Gerda management agent (where authorised)',path:'/agent',match:/^\/agent$/},
  {key:'my-responsibilities',category:'Daily workspace',label:'My Responsibilities',path:'/my-responsibilities',match:/^\/my-responsibilities$/},
  {key:'temporary-database-resolution',category:'Conditional workflows',label:'Temporary database resolution centre (authorised owners only)',path:'/temporary-cleanup/database-resolution',match:/^\/temporary-cleanup\/database-resolution$/},
  {key:'temporary-customer-package-allocation',category:'Conditional workflows',label:'Original Johnny to Gerda batch allocation (authorised owners only)',path:'/temporary/customer-package-allocation',match:/^\/temporary\/customer-package-allocation(?:\/filter|\/review|\/reconcile|\/operational|\/results)?$/},
  {key:'temporary-johnny-reassignment',category:'Conditional workflows',label:'Temporary individual account reassignment (authorised owners only)',path:'/temporary/johnny-individual-reassignment',match:/^\/temporary\/johnny-individual-reassignment(?:\/review)?$/},
  {key:'cleanup',category:'Conditional workflows',label:'Temporary customer cleanup',path:'/temporary-cleanup',match:/^\/temporary-cleanup$/},
  {key:'cleanup-review',category:'Conditional workflows',label:'Temporary customer cleanup case',path:'/temporary-cleanup/review/:type/:key',match:/^\/temporary-cleanup\/review\/[^/]+\/[^/]+$/},
  {key:'cleanup-report',category:'Conditional workflows',label:'Temporary customer cleanup report',path:'/temporary-cleanup/report',match:/^\/temporary-cleanup\/report$/},
  {key:'base-details',category:'Conditional / legacy views',label:'Base Details Centre (where available)',path:'Rendered view: base-details-centre'},
  {key:'business-account-sheet',category:'Conditional / legacy views',label:'Business account sheet (where available)',path:'Rendered view: business-account-sheet'},

  {key:'manuals',category:'Documents',label:'Manuals',path:'/manuals',match:/^\/manuals$/},
  {key:'manual-preview',category:'Documents',label:'Spreadsheet preview response',path:'/api/uat/library/documents/:id/preview',match:/^\/api\/uat\/library\/documents\/:id\/preview$/},
  {key:'management',category:'Management',label:'Management dashboard',path:'/management',match:/^\/management$/},
  {key:'account-intelligence',category:'Account intelligence',label:'Account Intelligence',path:'/backoffice/account-intelligence',match:/^\/backoffice\/account-intelligence$/},
  {key:'account-intelligence-report',category:'Account intelligence',label:'Customer report',path:'/backoffice/account-intelligence/customer-report',match:/^\/backoffice\/account-intelligence\/customer-report$/},
  {key:'account-intelligence-identities',category:'Account intelligence',label:'Identity reviews',path:'/backoffice/account-intelligence/identity-reviews',match:/^\/backoffice\/account-intelligence\/identity-reviews$/},
  {key:'account-intelligence-email',category:'Account intelligence',label:'Email draft',path:'/backoffice/account-intelligence/email-draft',match:/^\/backoffice\/account-intelligence\/email-draft$/},
  {key:'contact-lists',category:'Communications',label:'Contact lists and communications',path:'/backoffice/contact-lists',match:/^\/backoffice\/contact-lists$/},
  {key:'audit-log',category:'Management',label:'Business change audit',path:'/audit',match:/^\/audit$/},
  {key:'my-change-requests',category:'Customers',label:'My change requests',path:'/my-change-requests',match:/^\/my-change-requests$/},
  {key:'my-attendance',category:'Daily workspace',label:'My Attendance',path:'/attendance/my',match:/^\/attendance\/my$/},
  {key:'task-new',category:'Tasks and messages',label:'New task',path:'/tasks/new',match:/^\/tasks\/new$/},
  {key:'task-detail',category:'Tasks and messages',label:'Task detail',path:'/tasks/:id',match:/^\/tasks\/:id$/},
  {key:'client-new',category:'Customers',label:'Add client or prospect',path:'/backoffice/clients/new',match:/^\/backoffice\/clients\/new$/},
  {key:'staff-new',category:'Administration',label:'New staff account',path:'/backoffice/staff/new',match:/^\/backoffice\/staff\/new$/},
  {key:'staff-profile',category:'Administration',label:'Staff profile',path:'/backoffice/staff/:id',match:/^\/backoffice\/staff\/:id$/},
  {key:'fixed-centre',category:'Fixed services',label:'Fixed service centre',path:'/fixed-centre',match:/^\/fixed-centre$/},
  {key:'fixed-account-detail',category:'Fixed services',label:'Fixed account detail',path:'/fixed/accounts/:id',match:/^\/fixed\/accounts\/:id$/},
  {key:'fixed-account-edit',category:'Fixed services',label:'Fixed account edit',path:'/fixed/accounts/:id/edit',match:/^\/fixed\/accounts\/:id\/edit$/},
  {key:'fixed-account-mobile',category:'Fixed services',label:'Fixed account mobile line request',path:'/fixed/accounts/:id/request-mobile-line',match:/^\/fixed\/accounts\/:id\/request-mobile-line$/},
  {key:'fixed-service-new',category:'Fixed services',label:'New fixed service',path:'/fixed/services/new',match:/^\/fixed\/services\/new$/},
  {key:'fixed-service-request',category:'Fixed services',label:'Request fixed service',path:'/fixed/services/request-new',match:/^\/fixed\/services\/request-new$/},
  {key:'fixed-service-edit',category:'Fixed services',label:'Fixed service edit',path:'/fixed/services/:id/edit',match:/^\/fixed\/services\/:id\/edit$/},
  {key:'monthly-import',category:'Administration',label:'Monthly Import Management',path:'/backoffice/monthly-import-management',match:/^\/backoffice\/monthly-import-management$/},
  {key:'monthly-import-exceptions',category:'Administration',label:'Monthly import exceptions',path:'/backoffice/monthly-import-management/exceptions',match:/^\/backoffice\/monthly-import-management\/exceptions$/},
  {key:'monthly-import-preview',category:'Administration',label:'Monthly import bulk preview',path:'/backoffice/monthly-import-management/bulk/preview',match:/^\/backoffice\/monthly-import-management\/bulk\/preview$/},
  {key:'legacy-claims',category:'Administration',label:'Customer Claim Review',path:'/backoffice/legacy-client-claim-reconciliation',match:/^\/backoffice\/legacy-client-claim-reconciliation$/},
  {key:'data-review-history',category:'Administration',label:'Data review history',path:'/data-review/history',match:/^\/data-review\/history$/},
  {key:'data-review-case',category:'Administration',label:'Data review case',path:'/data-review/case/:id',match:/^\/data-review\/case\/:id$/},
  {key:'data-review-merge',category:'Administration',label:'Data review merge plan',path:'/data-review/case/:id/merge',match:/^\/data-review\/case\/:id\/merge$/},
  {key:'cellbase-search',category:'Customers',label:'Cellbase history search',path:'/cellbase',match:/^\/cellbase$/},
  {key:'cellbase-customer',category:'Customers',label:'Cellbase customer history',path:'/cellbase/customer/:id',match:/^\/cellbase\/(customer|client)\/:id$/},
  {key:'cellbase-admin',category:'Administration',label:'Cellbase import and matching',path:'/cellbase/admin',match:/^\/cellbase\/admin(\/.*)?$/},
  {key:'repairs',category:'Customer service',label:'Repairs',path:'/repairs',match:/^\/repairs$/},
  {key:'repairs-new',category:'Customer service',label:'Book in a repair',path:'/repairs/new',match:/^\/repairs(\/new)?$/},
  {key:'repairs-detail',category:'Customer service',label:'Repair',path:'/repairs/:id',match:/^\/repairs\/:id(\/(status|notes|edit|print))?$/},
  {key:'repairs-setup',category:'Administration',label:'Repairers and loan phones',path:'/repairs/setup',match:/^\/repairs\/setup(\/.*)?$/},
  {key:'repairs-cellbase',category:'Customer service',label:'Cellbase repair',path:'/repairs/cellbase/:id',match:/^\/repairs\/cellbase\/:id(\/continue)?$/},
  {key:'report-new-contacts',category:'Reporting',label:'New contacts report',path:'/backoffice/reports/new-contacts',match:/^\/backoffice\/reports\/new-contacts$/},
  {key:'report-birthday-corrections',category:'Reporting',label:'Birthday corrections report',path:'/backoffice/reports/birthday-corrections',match:/^\/backoffice\/reports\/birthday-corrections$/},
  {key:'inquiry-detail',category:'Customer service',label:'Inquiry detail',path:'/dashboard/inquiries/:id',match:/^\/dashboard\/inquiries\/:id$/},
  {key:'my-callbacks',category:'Tasks and messages',label:'My callbacks',path:'/os/my-work/callbacks',match:/^\/os\/my-work\/callbacks$/},
  {key:'my-prospects',category:'Tasks and messages',label:'My prospects',path:'/os/my-work/prospects',match:/^\/os\/my-work\/prospects$/},
  {key:'calendar-item',category:'Daily workspace',label:'Calendar item',path:'/calendar/items/:id',match:/^\/calendar\/items\/:id$/},
  {key:'workspace',category:'Daily workspace',label:'My Day / Workspace',path:'/workspace',match:/^\/(?:workspace|dashboard|staff-workspace|my-command-centre|)$/},
  {key:'queue',category:'Workspace tools',label:'Queue launcher',feature:'queue'},
  {key:'work',category:'Workspace tools',label:'Work / Tasks launcher',feature:'work'},
  {key:'messages',category:'Workspace tools',label:'Messages / chat controls',feature:'messages'},
  {key:'communications-quick-send',category:'Communications',label:'Send communication',feature:'communications-quick-send'},
  {key:'communications-inbox',category:'Communications',label:'Combined Communications inbox',feature:'communications-inbox'},
  {key:'communications-task-reply',category:'Tasks and messages',label:'Quick task reply',feature:'communications-task-reply'},
  {key:'communications-chat-reply',category:'Tasks and messages',label:'Quick message reply',feature:'communications-chat-reply'},
  {key:'calendar-launcher',category:'Workspace tools',label:'Calendar launcher',feature:'calendar'},
  {key:'notes',category:'Workspace tools',label:'Notes launcher',feature:'notes'},
  {key:'calculator',category:'Workspace tools',label:'Calculator launcher',feature:'calculator'},
  {key:'customers-launcher',category:'Workspace tools',label:'Customers launcher',feature:'customers'},
  {key:'reports-launcher',category:'Workspace tools',label:'Reports launcher',feature:'reports'},
  {key:'customer-centre',category:'Customers',label:'Customer administration / lists',path:'/backoffice/clients',match:/^\/(?:backoffice\/clients|clients\/search)$/},
  {key:'customer-account-details',category:'Customers',label:'Customer account details lookup',path:'/customers/account-details',match:/^\/customers\/account-details$/},
  {key:'customer-360',category:'Customers',label:'Customer 360 detail',path:'/customers/:id/360',match:/^\/(?:customers\/:id\/(?:360|:id)|clients\/:id\/snapshot)$/},
  {key:'customer-edit',category:'Customers',label:'Customer details / edit',path:'/customers/:id/details',match:/^\/(?:customers\/:id\/(?:details|add-mobile|add-fixed|notes\/new|propose-change|request-mobile-line)|backoffice\/clients\/:id\/edit)$/},
  {key:'customer-assignment',category:'Customers',label:'Customer assignments',path:'/clients/assignment-centre',match:/^\/clients\/assignment-centre$/},
  {key:'master-register',category:'Customer reconciliation',label:'Master customer register',path:'/master-register',match:/^\/master-register$/},
  {key:'master-service',category:'Customer reconciliation',label:'Master service / account review',path:'/master-register/service/:key',match:/^\/master-register\/(?:service|customer)\/[^/]+$/},
  {key:'mobile-base',category:'Customer reconciliation',label:'Mobile base detail',path:'/mobile-base/:id',match:/^\/mobile-base\/:id$/},
  {key:'fixed-accounts',category:'Fixed services',label:'Fixed account detail / list',path:'/fixed/accounts',match:/^\/fixed\/accounts(?:\/:id(?:\/edit)?)?$/},
  {key:'fixed-services',category:'Fixed services',label:'Fixed services',path:'/fixed/services',match:/^\/fixed\/services(?:\/(?:new|:id\/edit|request-new))?$/},
  {key:'grouped-accounts',category:'Account reviews',label:'Grouped upgrade accounts',path:'/grouped-upgrade-accounts',match:/^\/grouped-upgrade-accounts$/},
  {key:'grouped-lines',category:'Account reviews',label:'Grouped line review',path:'/grouped-upgrade-accounts/line/:id/review',match:/^\/grouped-upgrade-accounts\/line\/:id\/review$/},
  {key:'grouped-customer',category:'Account reviews',label:'Grouped customer review',path:'/grouped-upgrade-accounts/account/:id/customer',match:/^\/grouped-upgrade-accounts\/account\/:id\/customer$/},
  {key:'grouped-master',category:'Account reviews',label:'Grouped master review',path:'/grouped-upgrade-accounts/master-review',match:/^\/grouped-upgrade-accounts\/master-review$/},
  {key:'my-work',category:'Tasks and messages',label:'My Work / follow-ups',path:'/os/my-work/follow-ups',match:/^\/os\/my-work\/(?:[^/]+|:section)$/},
  {key:'task-centre',category:'Tasks and messages',label:'Task list / task detail',path:'/tasks',match:/^\/tasks(?:\/(?:new|:id))?$/},
  {key:'work-centre',category:'Tasks and messages',label:'Work Centre',path:'/work-centre',match:/^\/work-centre$/},
  {key:'inquiries',category:'Customer service',label:'Inquiries and walk-ins',path:'/backoffice/inquiries',match:/^\/(?:backoffice\/inquiries(?:\/:id)?|queries\/new|os\/potential-client\/new)$/},
  {key:'approvals',category:'Management',label:'Approval Centre',path:'/approvals',match:/^\/approvals$/},
  {key:'command-centre',category:'Management',label:'Command Centre',path:'/command-centre',match:/^\/command-centre$/},
  {key:'administration',category:'Administration',label:'Administration Centre',path:'/backoffice',match:/^\/backoffice$/},
  {key:'staff',category:'Administration',label:'Staff and access management',path:'/backoffice/staff',match:/^\/backoffice\/staff(?:\/(?:new|:id))?$/},
  {key:'attendance',category:'Administration',label:'Attendance / staff login history',path:'/backoffice/attendance',match:/^\/(?:backoffice\/attendance|attendance(?:\/my)?)$/},
  {key:'staff-client-portfolio',category:'Administration',label:'Staff Client Portfolio',path:'/backoffice/staff-client-portfolio',match:/^\/backoffice\/staff-client-portfolio$/},
  {key:'staff-weekly-audit',category:'Administration',label:'Weekly usage audit',path:'/backoffice/staff-usage',match:/^\/backoffice\/staff-usage$/},
  {key:'owner-daily-reminders',category:'Administration',label:'Owner daily reminder control',path:'/backoffice/daily-reminders',match:/^\/backoffice\/daily-reminders$/},
  {key:'staff-daily-audit',category:'Administration',label:'Daily screen usage report',path:'/backoffice/staff-usage/daily',match:/^\/backoffice\/staff-usage\/daily$/},
  {key:'data-review',category:'Administration',label:'Data Review Centre',path:'/data-review',match:/^\/data-review(?:\/(?:history|case\/:id(?:\/merge)?))?$/},
  {key:'imports',category:'Administration',label:'Data Import Centre',path:'/backoffice/data-import',match:/^\/backoffice\/(?:data-import|monthly-import-management|legacy-client-claim-reconciliation)$/},
  {key:'upgrade-centre',category:'Commercial',label:'Upgrade Centre',path:'/upgrade-centre',match:/^\/upgrade-centre$/},
  {key:'my-upgrades',category:'Daily workspace',label:'My Upgrades',path:'/my-upgrades',match:/^\/my-upgrades$/},
  {key:'upgrade-worklists',category:'Commercial',label:'Upgrade work management / My Upgrades',path:'/upgrade-worklists',match:/^\/upgrade-worklists$/},
  {key:'upgrade-worklist-confirm',category:'Commercial',label:'Upgrade worklist confirmation',path:'/upgrade-worklists/preview',match:/^\/upgrade-worklists\/preview$/},
  {key:'upgrade-worklist-detail',category:'Commercial',label:'Individual upgrade worklist',path:'/upgrade-worklists/:id',match:/^\/upgrade-worklists\/:id$/},
  {key:'deals',category:'Commercial',label:'Deals',path:'/deals',match:/^\/(?:deals|uat\/deals)$/},
  {key:'reporting',category:'Management',label:'Reporting Centre',path:'/reports',match:/^\/(?:reports|backoffice\/reports(?:\/[^/]+)?)$/},
  {key:'office-intelligence',category:'Management',label:'Office Intelligence',path:'/office-intelligence',match:/^\/office-intelligence$/},
  {key:'office-tools',category:'Administration',label:'Back-office email, Word and Excel',path:'/backoffice/office-tools',match:/^\/backoffice\/office-tools$/},
  {key:'launchers-admin',category:'Administration',label:'Launcher configuration',path:'/backoffice/os-launchers',match:/^\/backoffice\/os-launchers$/},
  {key:'library',category:'Documents',label:'Document Library',path:'/library',match:/^\/(?:library|uat\/library)$/},
  {key:'calendar',category:'Daily workspace',label:'Calendar page',path:'/calendar',match:/^\/calendar(?:\/items\/:id)?$/},
  {key:'weekly-stats',category:'Reporting',label:'Weekly staff statistics',path:'/weekly-stats',match:/^\/weekly-stats$/}
]);

// Each root template has an explicit audit classification or exclusion. The
// route catalog retains distinctions where the same template serves several screens.
const VIEW_CATALOG=Object.freeze({
 "account-intelligence-customer-report": "account-intelligence-report",
 "account-intelligence-email-draft": "account-intelligence-email",
 "account-intelligence-import-reviews": "account-intelligence-identities",
 "account-intelligence": "account-intelligence",
 "agent": "management-agent",
 "approval-centre": "approvals",
 "approvals": "approvals",
 "attendance-admin": "attendance",
 "attendance-my": "my-attendance",
 "attendance": "attendance",
 "audit-log": "audit-log",
 "backoffice-case": "inquiry-detail",
 "backoffice-home": "administration",
 "tk2m-staff-client-portfolio": "staff-client-portfolio",
 "base-details-centre": "base-details",
 "black-friday-campaign": "black-friday",
 "business-account-sheet": "business-account-sheet",
 "calendar-hub": "calendar",
 "calendar-item-detail": "calendar-item",
 "client-assignment-centre": "customer-assignment",
 "client-edit": "customer-edit",
 "clients-admin": "customer-centre",
 "command-centre": "command-centre",
 "contact-list-builder": "contact-lists",
 "customer-360": "customer-360",
 "customer-details": "customer-edit",
 "tk2m-customer-edit": "customer-edit",
 "customer-account-details": "customer-account-details",
 "customer-note-add": "customer-note",
 "dashboard": "workspace",
 "fixed-account-360": "fixed-account-detail",
 "fixed-account-edit": "fixed-account-edit",
 "fixed-accounts": "fixed-accounts",
 "fixed-centre": "fixed-centre",
 "fixed-service-edit": "fixed-service-edit",
 "fixed-services": "fixed-services",
 "grouped-upgrade-accounts": "grouped-accounts",
 "grouped-upgrade-customer-section": "grouped-customer",
 "grouped-upgrade-customer": "grouped-customer",
 "grouped-upgrade-line-review": "grouped-lines",
 "grouped-upgrade-master-review": "grouped-master",
 "inquiry-reports": "reporting",
 "legacy-client-claim-reconciliation": "legacy-claims",
 "management-intelligence": "management",
 "manuals": "manuals",
 "master-customer-register-detail": "master-customer",
 "master-customer-register": "master-register",
 "master-customer-service-detail": "master-service",
 "master-upgrade-holds": "master-holds",
 "mobile-base-view": "mobile-base",
 "mobile-line-request": "customer-mobile-request",
 "monthly-data-import": "imports",
 "monthly-import-bulk-preview": "monthly-import-preview",
 "monthly-import-bulk-results": "import-bulk-results",
 "monthly-import-exceptions": "monthly-import-exceptions",
 "monthly-import-management": "monthly-import",
 "monthly-source-evidence-refresh": "source-evidence",
 "my-change-requests": "my-change-requests",
 "my-responsibilities": "my-responsibilities",
 "office-inbox-message": "office-inbox-message",
 "office-intelligence": "office-intelligence",
 "office-tools": "office-tools",
 "os-launcher-settings": "launchers-admin",
 "os-my-work": "my-work",
 "os-potential-client": "prospect-new",
 "os-productivity-detail": "productivity-detail",
 "os-quick-add": "quick-add",
 "os-shell": "workspace",
 "propose-change": "customer-proposal",
 "provisional-fixed-service": "customer-add-fixed",
 "query-new": "new-inquiry",
 "report-birthday-corrections": "report-birthday-corrections",
 "report-new-contacts": "report-new-contacts",
 "reports": "reporting",
 "staff-edit": "staff-profile",
 "staff-list": "staff",
 "staff-usage-daily": "staff-daily-audit",
 "tk2m-owner-reminders": "owner-daily-reminders",
 "staff-usage-weekly": "staff-weekly-audit",
 "staff-workspace": "workspace",
 "task-detail": "task-detail",
 "task-new": "task-new",
 "task-work-detail": "task-detail",
 "tasks-list": "task-centre",
 "tasks-work-inbox": "task-centre",
 "temporary-cleanup-report": "cleanup-report",
 "temporary-cleanup": "cleanup",
 "temporary-database-resolution": "temporary-database-resolution",
 "temporary-johnny-reassignment": "temporary-johnny-reassignment",
 "tk2m-customer-package-allocation": "temporary-customer-package-allocation",
 "tk2m-cellbase-admin": "cellbase-admin",
 "tk2m-cellbase-customer": "cellbase-customer",
 "tk2m-cellbase-search": "cellbase-search",
 "tk2m-repairs-cellbase": "repairs-cellbase",
 "tk2m-repairs-detail": "repairs-detail",
 "tk2m-repairs-form": "repairs-new",
 "tk2m-repairs-list": "repairs",
 "tk2m-repairs-print": "repairs-detail",
 "tk2m-repairs-setup": "repairs-setup",
 "tk2m-merge-planner": "data-review-merge",
 "tk2m-review-portal": "data-review",
 "uat-deals": "deals",
 "uat-library": "library",
 "upgrade-centre": "upgrade-centre",
 "my-upgrades": "my-upgrades",
 "upgrade-worklists": "upgrade-worklists",
 "upgrade-worklist-confirm": "upgrade-worklist-confirm",
 "upgrade-worklist-detail": "upgrade-worklist-detail",
 "viralco-account-sync": "viralco-sync",
 "weekly-stats": "weekly-stats",
 "work-centre": "work-centre"
});
const VIEW_EXCLUSIONS=Object.freeze({
 "agent-login": "Standalone sign-in; not attributed CRM activity",
 "login": "Authentication; staff login sessions are measured separately",
 "layout": "Shared layout, not a screen",
 "tk2m-login-layout": "Sign-in wrapper, not a screen",
 "duplicate-number": "Business validation response; not a successful screen view",
 "error": "Error response; not a successful screen view"
});

function isoDay(d){return d.toISOString().slice(0,10);}
function addDays(day,n){const d=new Date(day+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return isoDay(d);}
function todaySast(now=new Date()){
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Johannesburg',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
 const obj=Object.fromEntries(parts.filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
 return obj.year+'-'+obj.month+'-'+obj.day;
}
function selection(query={},now=new Date()){
 const today=todaySast(now),day=String(query.day||today);
 const candidate=/^\d{4}-\d{2}-\d{2}$/.test(day)?new Date(day+'T12:00:00Z'):null;
 if(!candidate||Number.isNaN(candidate.getTime())||isoDay(candidate)!==day||
    day<'2025-01-01'||day>today)throw Error('Choose a valid South African reporting day');
 const days=Number(query.days||1);
 if(![1,7,30].includes(days))throw Error('Choose 1, 7 or 30 days');
 const raw=String(query.staff||'');
 if(raw&&!/^[1-9]\d{0,9}$/.test(raw))throw Error('Invalid staff filter');
 const staffId=raw?Number(raw):null;
 const first=addDays(day,1-days);
 return {day,days,staffId,from:first+' 00:00:00',to:addDays(day,1)+' 00:00:00',
  first,last:day,today,yesterday:addDays(today,-1)};
}
function canonicalRoute(raw){
 let route=String(raw||'').split('?')[0].replace(/^\/talk2me(?=\/|$)/i,'')||'/';
 route=route.replace(/\/\d+(?=\/|$)/g,'/:id');
 return route.slice(0,255);
}
function matchedKey(eventType,screenKey,routePath,viewKey){
 if(eventType==='feature_open' || eventType==='ui_action'){
   const feature=CATALOG.find(x=>x.feature===screenKey);
   if(feature)return feature.key;
   if(screenKey!=='route')return null;
 }
 const route=canonicalRoute(routePath);
 const match=CATALOG.find(x=>x.match&&x.match.test(route));
 return match?.key||(typeof viewKey==='string'&&Object.prototype.hasOwnProperty.call(VIEW_CATALOG,viewKey)?VIEW_CATALOG[viewKey]:null);
}
function safeNumber(x){return Number(x)||0;}
function makeOverviewRow(staff){
 return {...staff,id:Number(staff.id),active:Number(staff.is_active)===1,
  views:0,launches:0,windows:0,external:0,buttons:0,documents:0,httpRequests:0,
  chatRefreshes:0,alertsAcknowledged:0,briefsReviewed:0,
  logins:0,logouts:0,firstLoginAt:null,lastLoginAt:null,lastLogoutAt:null,
  changes:0,messagesSent:0,reads:0,replies:0,tasksSeen:0,tasksCompleted:0,unclassified:0,firstRecordedActivityAt:null,lastRecordedActivityAt:null};
}
function newest(a,b){return a&&b?(new Date(a)>new Date(b)?a:b):(a||b||null);}
async function report(input={},options={}){
 const filter=selection(input,options.now||new Date());
 const [peopleRaw]=await db.query('SELECT id,full_name,role,is_active FROM staff_users ORDER BY is_active DESC,role,full_name');
 const allStaff=peopleRaw.map(makeOverviewRow);
 if(filter.staffId&&!allStaff.some(x=>x.id===filter.staffId))throw Error('Unknown staff member');
 const visibleStaff=allStaff.filter(x=>!filter.staffId||x.id===filter.staffId);
 const byId=new Map(visibleStaff.map(x=>[x.id,x]));
 const [events]=await db.query(
  "SELECT staff_id,event_type,COALESCE(route_path,'') route_path,COALESCE(screen_key,'') screen_key,"+
  "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata_json,'$.rendered_view')),'') view_key,"+
  "COUNT(*) n,MIN(occurred_at) first_at,MAX(occurred_at) last_at FROM crm_usage_events WHERE occurred_at>=? AND occurred_at<? "+
  "AND event_type IN ('screen_view','feature_open','window_open','external_open','ui_action','document_access','http_action','work_chat_opened','work_alert_acknowledged','communications_brief_reviewed') "+
  "GROUP BY staff_id,event_type,route_path,screen_key,view_key",
  [filter.from,filter.to]);
 const screenMap=new Map(CATALOG.map(c=>[c.key,{...c,views:0,launches:0,windows:0,buttons:0,documents:0,lastAt:null,users:new Map(),byStaff:new Map()}]));
 const unclassified={views:0,launches:0,windows:0,buttons:0,documents:0,total:0};
 const unattributed={views:0,launches:0,windows:0,buttons:0,documents:0,total:0};
 const deliberate=new Set(['screen_view','feature_open','window_open','ui_action','document_access']);
 const fields={screen_view:'views',feature_open:'launches',window_open:'windows',external_open:'external',ui_action:'buttons',document_access:'documents',http_action:'httpRequests',work_chat_opened:'chatRefreshes',work_alert_acknowledged:'alertsAcknowledged',communications_brief_reviewed:'briefsReviewed'};
 for(const event of events){
  const staff=byId.get(Number(event.staff_id));
  const count=safeNumber(event.n),field=fields[event.event_type];
  if(!staff){
   if(!filter.staffId&&deliberate.has(event.event_type)){unattributed[field]+=count;unattributed.total+=count;}
   continue;
  }
  if(field)staff[field]+=count;
  if(!deliberate.has(event.event_type))continue;
  const first=event.first_at||event.last_at;
  if(first&&(!staff.firstRecordedActivityAt||new Date(first)<new Date(staff.firstRecordedActivityAt)))staff.firstRecordedActivityAt=first;
  staff.lastRecordedActivityAt=newest(staff.lastRecordedActivityAt,event.last_at);
  const key=matchedKey(event.event_type,event.screen_key,event.route_path,event.view_key);
  const screen=screenMap.get(key);
  if(!screen){
   // Never expose unknown route text: it might contain a business identifier.
   unclassified[field]+=count;unclassified.total+=count;staff.unclassified+=count;
   continue;
  }
  screen[field]+=count;
  screen.lastAt=newest(screen.lastAt,event.last_at);
  screen.users.set(staff.id,(screen.users.get(staff.id)||0)+count);
  const person=screen.byStaff.get(staff.id)||{views:0,launches:0,windows:0,buttons:0,documents:0};
  person[field]+=count;screen.byStaff.set(staff.id,person);
 }
 // Signed-in sessions are authoritative for login/logout times.
 // A missing logout timestamp means no explicit logout was recorded; it does
 // not prove that a person remained active.
 const [sessions]=await db.query(
  "SELECT staff_id,SUM(login_at>=? AND login_at<?) logins,"+
  "SUM(CASE WHEN logout_at>=? AND logout_at<? THEN 1 ELSE 0 END) logouts,"+
  "MIN(CASE WHEN login_at>=? AND login_at<? THEN login_at END) firstLoginAt,"+
  "MAX(CASE WHEN login_at>=? AND login_at<? THEN login_at END) lastLoginAt,"+
  "MAX(CASE WHEN logout_at>=? AND logout_at<? THEN logout_at END) lastLogoutAt "+
  "FROM staff_login_sessions WHERE (login_at>=? AND login_at<?) OR (logout_at>=? AND logout_at<?) GROUP BY staff_id",
  Array.from({length:7},()=>[filter.from,filter.to]).flat());
 for(const entry of sessions){
   const staff=byId.get(Number(entry.staff_id));
   if(!staff)continue;
   staff.logins=safeNumber(entry.logins);
   staff.logouts=safeNumber(entry.logouts);
   staff.firstLoginAt=entry.firstLoginAt;
   staff.lastLoginAt=entry.lastLoginAt;
   staff.lastLogoutAt=entry.lastLogoutAt;
 }
 // These tables are authoritative for actions. No rows are inserted/updated.
 const lookups=[
  ['changes',"SELECT staff_id,COUNT(*) n FROM audit_log WHERE created_at>=? AND created_at<? GROUP BY staff_id"],
  ['messagesSent',"SELECT sender_staff_id staff_id,COUNT(*) n FROM staff_chat_messages WHERE created_at>=? AND created_at<? GROUP BY sender_staff_id"],
  ['reads',"SELECT staff_id,COUNT(*) n FROM staff_chat_read_receipts WHERE read_at>=? AND read_at<? GROUP BY staff_id"],
  ['replies',"SELECT replying_staff_id staff_id,COUNT(*) n FROM staff_chat_reply_links WHERE linked_at>=? AND linked_at<? GROUP BY replying_staff_id"],
  ['tasksSeen',"SELECT assigned_to staff_id,COUNT(*) n FROM staff_tasks WHERE seen_at>=? AND seen_at<? GROUP BY assigned_to"],
  ['tasksCompleted',"SELECT COALESCE(w.completed_by,t.assigned_to) staff_id,COUNT(*) n FROM staff_tasks t LEFT JOIN staff_task_workflow w ON w.task_id=t.id WHERE t.status='completed' AND t.completed_at>=? AND t.completed_at<? GROUP BY staff_id"]
 ];
 for(const [field,sql] of lookups){
  const [rows]=await db.query(sql,[filter.from,filter.to]);
  for(const row of rows){const staff=byId.get(Number(row.staff_id));if(staff)staff[field]+=safeNumber(row.n);}
 }
 const screens=[...screenMap.values()].map(screen=>{
  const tracked=screen.views+screen.launches+screen.windows+screen.buttons+screen.documents;
  const staffNames=[...screen.users.entries()].sort((a,b)=>b[1]-a[1]).map(([id,n])=>{
   const person=byId.get(id);return {name:person?.full_name||'Other staff',count:n};
  });
  const staffUsage=visibleStaff.map(p=>{
   const counts=screen.byStaff.get(p.id)||{views:0,launches:0,windows:0,buttons:0,documents:0};
   return {id:p.id,name:p.full_name,role:p.role,active:p.active,...counts,tracked:counts.views+counts.launches+counts.windows+counts.buttons+counts.documents};
  });
  return {...screen,tracked,status:tracked?'Observed':'No recorded use',staffNames,staffUsage,users:staffNames.length};
 }).sort((a,b)=>b.tracked-a.tracked||a.label.localeCompare(b.label));
 return {filter,allStaff,visibleStaff,screens,unclassified,unattributed,
  observed:screens.filter(s=>s.tracked>0).length,
  unobserved:screens.filter(s=>s.tracked===0).length,
  totalScreens:screens.length,
  summary:visibleStaff.reduce((acc,p)=>{
   for(const key of ['views','launches','windows','external','buttons','documents','httpRequests','chatRefreshes','alertsAcknowledged','briefsReviewed','logins','logouts','changes','messagesSent','reads','replies','tasksSeen','tasksCompleted','unclassified'])acc[key]=(acc[key]||0)+p[key];
   return acc;
  },{})
 };
}
module.exports={CATALOG,VIEW_CATALOG,VIEW_EXCLUSIONS,todaySast,selection,canonicalRoute,matchedKey,report};
