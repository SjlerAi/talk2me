'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const geometry = require('../public/js/os-window-geometry');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const shell = read('views/os-shell.ejs');
const client = read('public/js/os-v6.js');
const css = read('public/css/os-window-geometry.css');

const mainClose = shell.indexOf('</main>');
const layerIndex = shell.indexOf('<div class="t2m-os-window-layer" id="os-window-layer"');
const taskbarIndex = shell.indexOf('<footer class="t2m-os-taskbar" id="os-taskbar"');
assert(mainClose >= 0 && layerIndex > mainClose, 'floating window layer must be outside the workspace main');
assert(taskbarIndex > layerIndex, 'floating window layer must be a shell sibling immediately before the taskbar');
assert(!shell.slice(shell.indexOf('<main'), mainClose).includes('id="os-window-layer"'), 'workspace content must not contain the floating window layer');

assert(css.includes('.t2m-os-window-layer{position:fixed;z-index:12000;inset:0 0 46px;'), 'shell overlay must be fixed to the usable browser viewport');
assert(css.includes('overflow:hidden;pointer-events:none}'), 'overlay must constrain windows without intercepting exposed shell controls');
assert(css.includes('.t2m-os-window{pointer-events:auto}'), 'windows inside the click-through overlay must remain interactive');

assert(client.includes('layer.appendChild(node)'), 'new windows must render in the shell-level overlay');
assert(client.includes('layer.getBoundingClientRect()'), 'the fixed overlay rectangle must be the authoritative geometry source');
assert(!client.includes('shell.clientWidth') && !client.includes('availableWorkspaceWidth'), 'shell grid widths must not drive floating-window geometry');
assert(!client.includes("shell.addEventListener('transitionend'") && !client.includes("event.propertyName === 'grid-template-columns'"), 'sidebar transitions must not trigger overlay refits');
assert.strictEqual((client.match(/window\.addEventListener\('resize'/g) || []).length, 1, 'exactly one browser resize listener is required');

for (const [width, height] of [[943, 768], [1366, 768], [1440, 900], [1600, 900], [1920, 1080]]) {
  const layer = { width, height: height - 46 };
  const floating = geometry.defaultFloatingRect(layer);
  assert(Math.abs(floating.width - (layer.width * 0.95)) < 0.001, `${width}x${height} floating width must be 95% of the overlay`);
  assert(Math.abs(floating.height - (layer.height * 0.95)) < 0.001, `${width}x${height} floating height must be 95% of the overlay`);
  assert.strictEqual(floating.left, (layer.width - floating.width) / 2, `${width}x${height} floating window must be horizontally centered`);
  assert.strictEqual(floating.top, (layer.height - floating.height) / 2, `${width}x${height} floating window must be vertically centered`);
  assert(floating.left >= geometry.DEFAULT_INSET && floating.top >= geometry.DEFAULT_INSET, `${width}x${height} floating window must expose the shell around its edges`);
  assert.deepStrictEqual(geometry.maximizedRect(layer), { left: 0, top: 0, width: layer.width, height: layer.height }, `${width}x${height} maximize must fill only the usable overlay`);
}

assert(client.indexOf('const existing = this.windows.get(options.id)') < client.indexOf("document.createElement('section')"), 'opening an existing app must not create a duplicate window');
assert(client.includes("record.minimized = true; record.node.classList.add('is-minimized')"), 'minimize must hide the existing node without destroying it');
assert(client.includes('this.fitRecord(record);') && client.includes('this.focus(id);'), 'restore must refit and focus the same record');
assert(client.includes("const taskbar = event.target.closest('[data-taskbar-window]')"), 'taskbar restore must target the existing window record');
assert(client.includes('record.node.remove(); this.windows.delete(id)'), 'close must destroy the window node and record');
assert(client.includes('record.restore = windowGeometry.clampFloatingRect'), 'maximize must retain a valid floating restore rectangle');
assert(client.includes('frame.src = panelUrl(record.options.url)'), 'route iframe creation and same-origin panel behavior must remain intact');

console.log('OS shell-level overlay validation passed at 943x768, 1366x768, 1440x900, 1600x900 and 1920x1080.');


// Execute the actual shared canonical route helper, including both caller paths.
const vm = require('node:vm');
const routeSource = client.slice(client.indexOf('  function canonicalRouteOptions('), client.indexOf('  function openRoute('));
const origin = 'https://crm.tk2m.co.za';
function routeFixture(live, staging=false,role='staff') {
  return vm.runInNewContext(routeSource+'\ncanonicalRouteOptions', {
    config:{isLive:live,isStaging:staging,user:{role}}, basePath:'', location:{origin}, URL,
    panelUrl:url=>new URL(url,origin).href
  });
}
const canonical = routeFixture(true);
assert.equal(canonical('/approvals').id, canonical('/approvals?tab=client_claims&panel=1').id);
assert.equal(canonical('/approvals?tab=history').title, 'Approval Centre');
assert.equal(new URL(canonical('/approvals?tab=history&panel=1').url).searchParams.get('tab'),'history');
assert.equal(new URL(canonical('/approvals?tab=history&panel=1').url).searchParams.has('panel'),false);
assert.equal(canonical('/backoffice/clients').id, canonical(origin+'/backoffice/clients?panel=1').id);
assert.equal(canonical('/backoffice/clients').title,'Customers');
assert.equal(canonical('/data-review').title,'Data Review');
assert.equal(canonical('/backoffice/clients?view=unassigned').id,canonical('/backoffice/clients').id,'Customer list views share one OS window');
assert.equal(canonical('/backoffice/clients?view=archived&scope=mine&q=QA%20Only&page=2&panel=1').id,'route:/backoffice/clients');
const customerFilters=new URL(canonical('/backoffice/clients?view=archived&scope=mine&q=QA%20Only&page=2&panel=1').url).searchParams;
assert.deepEqual(Object.fromEntries(customerFilters),{view:'archived',scope:'mine',q:'QA Only',page:'2'});
assert.equal(canonical('/customers/123/360').id,'customer:123');
assert.equal(canonical('/customers/123/360?panel=1').id,'customer:123');
assert.equal(canonical('/customers/123/360?details_saved=1').id,'customer:123');
assert.notEqual(canonical('/customers/123/360').id,canonical('/customers/124/360').id);
assert.equal(canonical('/fixed/accounts/123').id,'fixed:123');
assert.equal(canonical('/mobile-base/123').id,'mobile-source:123');
assert.equal(canonical('/customers/123/details').id,'route:/customers/123/details');
assert.equal(canonical('/customers/123/details?account_required=mobile&panel=1').id,'route:/customers/123/details');
assert.equal(canonical('/customers/123/details?account_required=mobile').editContinuation,'mobile');
assert.notEqual(canonical('/customers/124/details').id,canonical('/customers/123/details').id);
assert.equal(canonical('/backoffice/clients/123/edit'),null,'Staff legacy management link is not silently rewritten');
assert.equal(routeFixture(true,false,'owner')('/backoffice/clients/123/edit?account_required=fixed').id,'route:/customers/123/details');
assert.equal(routeFixture(true,false,'manager')('/backoffice/clients/123/edit?account_required=fixed').editContinuation,'fixed');
assert.equal(routeFixture(false,true)('/customers/123/details'),null,'Historical non-live behavior unchanged');
assert.equal(canonical('/fixed/accounts/123/edit'),null);
assert.equal(canonical('/customers/0/360'),null);
assert.equal(canonical('/approvals/edit'),null);
assert.equal(canonical('https://example.invalid/approvals'),null);
assert.equal(routeFixture(false)('/approvals'),null);
assert.equal(routeFixture(false,true)('/approvals').title,'Approval Centre');
assert.match(read('public/js/os-launchers.js'), /canonicalRouteOptions\?\.\(url\.href\)/);
assert.match(client, /windows\.open\(canonicalRouteOptions\(url\) \|\|/);
const nav=read('public/js/calendar-home-uat.js');
assert.match(nav, /data-route-title="Approval Centre" data-route-icon="◆" aria-label="Approvals"/);
assert.match(nav, /data-route-title="Upgrade Centre" data-route-icon="↗" aria-label="Upgrades"/);
console.log('TK2M_CANONICAL_OS_NAVIGATION=PASS');

const homeSource=client.slice(client.indexOf('  function returnToWorkspace('),client.indexOf('  function openRoute('));
const records=new Map([['approval',{minimized:false}],['review',{minimized:true}],['notes',{minimized:false}]]);
const minimized=[];let focused=0;
const returnHome=vm.runInNewContext(homeSource+'\nreturnToWorkspace',{
  config:{isLive:true},basePath:'',location:{origin},URL,panelUrl:url=>new URL(url,origin).href,
  windows:{windows:records,minimize:id=>{minimized.push(id);records.get(id).minimized=true;}},
  document:{querySelector:()=>({focus:()=>focused++})}
});
assert.equal(returnHome('https://example.invalid/workspace'),false);
assert.equal(returnHome('/workspace/other'),false);
assert.deepEqual(minimized,[]);
assert.equal(returnHome('/workspace?panel=1'),true);
assert.deepEqual(minimized,['approval','notes']);
assert.equal(records.size,3,'Returning to My Day must never destroy work windows');
assert.equal(focused,1);
assert.equal(returnHome('/workspace'),true);
assert.equal(minimized.length,2,'Already minimized work must not be minimized again');
assert.match(read('public/js/os-launchers.js'),/returnToWorkspace\?\.\(url\.href\)/);
assert.match(read('views/tk2m-review-portal.ejs'),/window\.parent\.Talk2MeOS\?\.returnToWorkspace/);
console.log('TK2M_RETURN_TO_EXISTING_WORKSPACE=PASS');

const ejs = require('ejs');
const navFile = path.join(root,'views/partials/tk2m-customer-navigation.ejs');
const renderCustomerNav = (role, customerSection, isLive=true) => ejs.render(fs.readFileSync(navFile,'utf8'),{basePath:'',currentUser:{role},customerSection,isLive,isStaging:false},{filename:navFile});
for (const role of ['owner','manager','staff','admin']) {
 const html=renderCustomerNav(role,'records');
 assert.match(html,/aria-current="page"><strong>Customers/);
 assert.match(html,/href="\/clients\/assignment-centre"/);
 assert.equal(html.includes('href="/master-register"'),role==='owner','Master Register remains owner-only');
 assert.match(renderCustomerNav(role,'assignments'),/href="\/backoffice\/clients"/);
}
assert.equal(renderCustomerNav('owner','records',false).trim(),'');
for (const [file,section] of [['clients-admin','records'],['client-assignment-centre','assignments'],['master-customer-register','register'],['customer-360','detail']]) {
 assert.ok(read('views/'+file+'.ejs').includes("include('partials/tk2m-customer-navigation',{customerSection:'"+section+"'})"),file);
}
assert.equal(canonical('/clients/assignment-centre?view=unassigned&panel=1').id,canonical('/clients/assignment-centre').id);
for (const view of ['mine','requests','all','unassigned']) {
 assert.equal(canonical('/clients/assignment-centre?view='+view).id,canonical('/clients/assignment-centre').id);
 assert.equal(new URL(canonical('/clients/assignment-centre?view='+view+'&q=QA').url).searchParams.get('view'),view);
 assert.equal(new URL(canonical('/clients/assignment-centre?view='+view+'&q=QA').url).searchParams.get('q'),'QA');
}
assert.equal(canonical('/clients/assignment-centre').title,'Account Assignments');
assert.equal(canonical('/master-register').title,'Master Register');
assert.equal(canonical('/master-register/customer/qa:1').id,'master-account:qa:1');
assert.equal(canonical('/master-register/service/qa%3A1').id,'master-service:qa:1');
assert.notEqual(canonical('/master-register/customer/qa%3A1').id,canonical('/master-register/service/qa:1').id);
assert.equal(canonical('/master-register/customer/qa%2F1'),null);
assert.equal(canonical('/backoffice/monthly-import-management').title,'Monthly Import Management');
assert.equal(canonical('/backoffice/legacy-client-claim-reconciliation').title,'Historical Claim Review');
assert.match(read('src/routes/grouped-upgrade-accounts.js'),/router\.get\('\/master-register',registerAccess/);
assert.match(read('src/routes/grouped-upgrade-accounts.js'),/const registerAccess=delegation\.guardAny\(\['register\.read','register\.resolve'\],\['owner','manager'\],requireOwner\)/);
console.log('TK2M_CUSTOMER_NAVIGATION_PHASE2A_PASS');


// Match Express/EJS's implicit render-data option behavior, not a compile-only
// check or an explicit-options render that hides the production regression.
const detailFilename=path.join(root,'views/customer-360.ejs');
const detailHeader=read('views/customer-360.ejs').split('\n').slice(0,2).join('\n');
const detailLocals={filename:detailFilename,basePath:'',isLive:true,isStaging:false,currentUser:{role:'owner'},customerRecord:{id:901,client_name:'Synthetic Customer'}};
const legacyInclude=detailHeader.split('\n').slice(1).join('\n');
assert.throws(()=>ejs.render(legacyInclude,{...detailLocals,client:detailLocals.customerRecord}),/include is not a function/,'Reproduce the reserved client render-data collision');
for(const role of ['owner','manager','staff']){
 const html=ejs.render(detailHeader,{...detailLocals,currentUser:{role}});
 assert.match(html,/aria-current="page"><strong>Customer 360/);
 assert.equal(html.includes('href="/master-register"'),role==='owner');
}
assert.match(read('src/routes/customer-360-safe.js'),/res\.render\('customer-360',\s*\{[\s\S]*?customerRecord: client,/);
assert.match(read('src/routes/index.js'),/res\.render\('customer-360',\{title:[^\n]*customerRecord:client,/);
console.log('TK2M_CUSTOMER360_EJS_RENDER_REGRESSION_PASS');

assert.match(client,/canonical\?\.canonicalRecord/,'Search must use the same canonical record identity as route links');
const oldBackoffice=read('src/routes/index.js').split("router.get('/backoffice-old',")[1].split("router.get('/backoffice/inquiries/:id'")[0];
assert.match(oldBackoffice,/requireAuth, requireOwnerRole/);
assert.match(oldBackoffice,/res\.redirect\(302,/);
assert.doesNotMatch(oldBackoffice,/res\.render\('backoffice'/);
console.log('TK2M_CUSTOMER_WINDOWS_AND_RETIRED_BOOKMARK_PASS');

const {entryTarget,tk2mOsEntry}=require('../src/middleware/tk2m-os-entry');
assert.equal(entryTarget('/customers/123/360?panel=1'),'/customers/123/360');
assert.equal(entryTarget('/clients/assignment-centre?view=mine&q=QA&panel=1'),'/clients/assignment-centre?view=mine&q=QA');
assert.equal(entryTarget('/master-register/service/qa%3A1'),'/master-register/service/qa%3A1');
assert.equal(entryTarget('/talk2me/customers/123/360','/talk2me'),'/talk2me/customers/123/360');
for(const target of ['//evil.invalid/customers/123/360','https://evil.invalid/approvals','/workspace','/customers/123/details','/api/health','/master-register/service/qa%2F1','/customers/123/360/extra','/backoffice-old','/public/js/os-v6.js']){
 assert.equal(entryTarget(target),null,target);
}
function entryFixture({method='GET',dest='document',isLive=true,user={role:'owner'},url='/customers/123/360',panel,accept='text/html'}={}){
 let next=0,redirect;
 const req={method,originalUrl:url,query:{panel},session:{user},get:key=>key==='sec-fetch-dest'?dest:accept};
 const res={locals:{isLive,basePath:''},set(){},redirect(status,location){redirect={status,location};}};
 tk2mOsEntry(req,res,()=>next++);
 return {next,redirect};
}
assert.equal(entryFixture().redirect.location,'/workspace?open=%2Fcustomers%2F123%2F360');
assert.equal(entryFixture({dest:'iframe'}).redirect.location,'/customers/123/360?panel=1');
assert.equal(entryFixture({dest:'iframe',panel:'1',url:'/customers/123/360?panel=1'}).next,1);
assert.equal(entryFixture({panel:'1',url:'/customers/123/360?panel=1'}).redirect.location,'/workspace?open=%2Fcustomers%2F123%2F360');
for(const fixture of [{method:'POST'},{dest:'empty'},{isLive:false},{user:null},{accept:'application/json'},{url:'/api/health'},{url:'/customers/123/details'}])assert.equal(entryFixture(fixture).next,1);
assert.match(read('server.js'),/if \(CRM_LIVE_MODE\) app\.use\(require\('\.\/src\/middleware\/tk2m-os-entry'\)\.tk2mOsEntry\)/);
assert.match(client,/location\.pathname === basePath \+ '\/workspace'/);
console.log('TK2M_SCOPED_OS_ENTRY_PASS');

require('./validate-tk2m-screen-source-audit');

for (const route of ['/backoffice/staff-usage/daily','/backoffice/staff-usage','/backoffice/staff']) {
 assert.equal(canonical(route+'?day=2026-12-10&staff=10').id,canonical(route).id);
 assert.equal(entryTarget(route+'?panel=1&staff=10'),route+'?staff=10');
}
assert.notEqual(canonical('/backoffice/staff-usage').id,canonical('/backoffice/staff-usage/daily').id);
assert.equal(canonical('/backoffice/staff/10').id,'staff-profile:10');
assert.notEqual(canonical('/backoffice/staff/10').id,canonical('/backoffice/staff/20').id);
assert.equal(canonical('/backoffice/staff/new').title,'Add Staff Member');
assert.equal(entryTarget('/backoffice/staff/10?panel=1'),'/backoffice/staff/10');
for(const path of ['/backoffice/staff/10/photo','/backoffice/staff/10/documents/1','/backoffice/staff-usage.csv','/backoffice/staff-usage/daily.csv','/api/uat/staff/10/status']){
 assert.equal(entryTarget(path),null);
 assert.equal(canonical(path),null);
}
for (const [template,kind] of [['customer-360','customer'],['fixed-account-360','fixed'],['master-customer-register-detail','master-account'],['master-customer-service-detail','master-service'],['mobile-base-view','mobile-source'],['staff-edit','staff-profile']]){
 assert.ok(read('views/'+template+'.ejs').includes('data-tk2m-record-kind="'+kind+'"'),template+' declares its authenticated record title');
}
assert.match(client,/taskbarDetail: short/);
assert.match(read('public/js/tk2m-staff-photo-fallback.js'),/naturalWidth === 0/);
console.log('TK2M_REPORT_STAFF_CANONICAL_ROUTE_PASS');

for(const [route,title] of [['/backoffice/daily-reminders','Daily Reminders'],['/backoffice/reports/new-contacts','New Walk-in Contacts'],['/office-intelligence','Office Intelligence']]){
 assert.equal(canonical(route).title,title);
 assert.equal(canonical(route+'?panel=1').id,canonical(route+'?range=last_7_days&panel=1').id);
 assert.equal(new URL(canonical(route+'?range=last_7_days&panel=1').url).searchParams.get('range'),'last_7_days');
}
for(const route of ['/backoffice/daily-reminders','/backoffice/reports/new-contacts']){
 assert.equal(entryTarget(route+'?panel=1&from=2026-12-10'),route+'?from=2026-12-10');
 assert.equal(entryFixture({url:route}).redirect.location,'/workspace?open='+encodeURIComponent(route));
 assert.equal(entryFixture({url:route,method:'POST'}).next,1);
}
// Office Intelligence intentionally retains its separately installable PWA URL.
assert.equal(entryTarget('/office-intelligence'),null);
assert.match(read('public/js/tk2m-staff-priorities.js'),/Talk2MeOS\.openRoute\(url,'Daily Reminders','!'\)/);
assert.doesNotMatch(read('public/js/tk2m-staff-priorities.js'),/id:'owner-daily-reminders'/);
assert.match(read('views/backoffice-home.ejs'),/href="<%= basePath %>\/backoffice\/reports\/new-contacts" aria-label="New Walk-in Contacts"/);
console.log('TK2M_REMINDER_AND_REPORT_CANONICAL_ROUTE_PASS');

const {panelModeFor}=require('../src/middleware/tk2m-os-entry');
function panelFixture({panel,method='GET',live=true,user={role:'owner'},dest='iframe',site='same-origin',accept='text/html'}={}){
 const req={method,query:{panel},session:{user},get:k=>({'sec-fetch-dest':dest,'sec-fetch-site':site,accept})[k]};
 return panelModeFor(req,live);
}
assert.equal(panelFixture({method:'POST'}),true);
assert.equal(panelFixture({method:'GET'}),true);
assert.equal(panelFixture({dest:'document'}),false);
assert.equal(panelFixture({dest:'empty',accept:'application/json'}),false);
assert.equal(panelFixture({site:'cross-site'}),false);
assert.equal(panelFixture({user:null}),false);
assert.equal(panelFixture({live:false}),false);
assert.equal(panelFixture({panel:'1',live:false}),true);
assert.match(read('server.js'),/panelModeFor\(req, CRM_LIVE_MODE\)/);
assert.match(read('public/js/os-v6-alpha21-17.js'),/if \(config\.isLive\) return;\s*const frame = event\.target/);
assert.match(read('views/tk2m-merge-planner.ejs'),/window\.parent\.Talk2MeOS\?\.returnToWorkspace/);
console.log('TK2M_LIVE_IFRAME_PRESENTATION_WITHOUT_POST_REPLAY_PASS');
