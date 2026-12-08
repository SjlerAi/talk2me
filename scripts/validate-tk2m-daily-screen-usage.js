'use strict';
// Synthetic-only TK2M daily screen usage checks; NEVER connects to customer DB.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ejs=require('ejs');
const root=path.resolve(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p),'utf8');
const sample=[
 {staff_id:2,event_type:'document_access',route_path:'/api/uat/library/files/:id',screen_key:'library',n:2,last_at:'2026-11-17 14:00:00'},
 {staff_id:1,event_type:'screen_view',route_path:'/synthetic-view-route',screen_key:'unmapped',view_key:'monthly-import-bulk-results',n:1,last_at:'2026-11-17 12:00:00'},
 {staff_id:1,event_type:'screen_view',route_path:'/manuals',screen_key:'manuals',n:2,first_at:'2026-11-17 07:30:00',last_at:'2026-11-17 07:45:00'},
 {staff_id:1,event_type:'screen_view',route_path:'/backoffice/account-intelligence',screen_key:'administration',n:1,last_at:'2026-11-17 07:50:00'},
 {staff_id:2,event_type:'screen_view',route_path:'/synthetic-unmapped-private-value',screen_key:'unmapped',n:2,last_at:'2026-11-17 14:30:00'},
 {staff_id:999,event_type:'screen_view',route_path:'/workspace',screen_key:'workspace',n:1,last_at:'2026-11-17 15:00:00'},
 {staff_id:1,event_type:'screen_view',route_path:'/workspace',screen_key:'workspace',n:3,last_at:'2026-11-17 08:00:00'},
 {staff_id:2,event_type:'screen_view',route_path:'/customers/:id/:id',screen_key:'customer_detail',n:5,last_at:'2026-11-17 10:00:00'},
 {staff_id:1,event_type:'screen_view',route_path:'/grouped-upgrade-accounts/line/:id/review',screen_key:'grouped-upgrade-accounts_line',n:2,last_at:'2026-11-17 09:00:00'},
 {staff_id:1,event_type:'window_open',route_path:'/customers/:id/:id',screen_key:'customer',n:1,last_at:'2026-11-17 12:00:00'},
 {staff_id:2,event_type:'feature_open',route_path:'/workspace',screen_key:'messages',n:2,last_at:'2026-11-17 13:00:00'},
 {staff_id:2,event_type:'ui_action',route_path:'/workspace',screen_key:'work',n:4,last_at:'2026-11-17 14:00:00'},
 {staff_id:2,event_type:'work_chat_opened',route_path:'/api/uat/chat/messages',screen_key:'work_messages',n:25,last_at:'2026-11-17 14:20:00'},
 {staff_id:1,event_type:'http_action',route_path:'/api/os/notes',screen_key:'os_notes',n:5,last_at:'2026-11-17 11:10:00'}
];
const db={
 async query(sql,params) {
  if(sql.includes('FROM staff_users'))return [[
    {id:1,full_name:'Synthetic Owner',role:'owner',is_active:1},
    {id:2,full_name:'Synthetic Staff',role:'staff',is_active:1}
  ]];
  if(sql.includes('FROM crm_usage_events'))return [sample];
  if(sql.includes('FROM staff_login_sessions')){
    assert.equal((sql.match(/\?/g)||[]).length,14);
    assert.equal(params.length,14);
    assert.match(sql,/OR \(logout_at>=\? AND logout_at<\?\)/);
    assert.match(sql,/CASE WHEN logout_at>=\? AND logout_at<\?/);
    return [[{staff_id:1,logins:0,logouts:1,firstLoginAt:null,lastLoginAt:null,lastLogoutAt:'2026-11-17 00:10:00'},{staff_id:2,logins:2,logouts:1,firstLoginAt:'2026-11-17 07:35:00',lastLoginAt:'2026-11-17 10:55:00',lastLogoutAt:'2026-11-17 16:30:00'}]];
  }
  if(sql.includes('FROM audit_log'))return [[{staff_id:1,n:2}]];
  if(sql.includes('FROM staff_chat_messages'))return [[{staff_id:2,n:1}]];
  if(sql.includes('FROM staff_chat_read_receipts'))return [[{staff_id:2,n:0}]];
  if(sql.includes('FROM staff_chat_reply_links'))return [[{staff_id:2,n:0}]];
  if(sql.includes('WHERE seen_at'))return [[{staff_id:2,n:1}]];
  if(sql.includes('FROM staff_tasks t LEFT JOIN staff_task_workflow'))return [[{staff_id:2,n:1}]];
  throw Error('Unexpected DB read: '+sql.slice(0,90));
 }
};
const content=read('src/services/tk2m-daily-screen-usage.js');
const ctx={module:{exports:{}},require(n){if(n==='../config/db')return db;throw Error('Unexpected import '+n)},Date,Intl,Map,Set,Number,String,RegExp};
vm.runInNewContext(content,ctx,{filename:'tk2m-daily-screen-usage.js'});
const service=ctx.module.exports;
assert.ok(service.CATALOG.length>=108);
assert.equal(new Set(service.CATALOG.map(x=>x.key)).size,service.CATALOG.length);
const templateNames=fs.readdirSync(path.join(root,'views')).filter(x=>x.endsWith('.ejs')).map(x=>x.slice(0,-4));
for(const name of templateNames){
 const mapped=service.VIEW_CATALOG[name],excluded=service.VIEW_EXCLUSIONS[name];
 assert.ok(Boolean(mapped)!==Boolean(excluded),'template must be classified exactly once: '+name);
 if(mapped)assert.ok(service.CATALOG.some(x=>x.key===mapped),'unknown audit category for '+name);
}
assert.equal(service.matchedKey('screen_view','unmapped','/synthetic-view-route','monthly-import-bulk-results'),'import-bulk-results');
assert.equal(service.matchedKey('screen_view','manuals','/manuals'),'manuals');
assert.equal(service.matchedKey('document_access','library','/api/uat/library/files/:id'),'document-files');
assert.equal(service.todaySast(new Date('2026-11-16T22:30:00Z')),'2026-11-17');
assert.equal(service.selection({day:'2026-11-17',days:'30'},new Date('2026-11-17T13:00:00Z')).first,'2026-10-19');
assert.equal(service.matchedKey('screen_view','customer_detail','/customers/:id/:id'),'customer-360');
assert.equal(service.matchedKey('feature_open','messages','/workspace'),'messages');
assert.equal(service.matchedKey('feature_open','customers','/workspace'),'customers-launcher');
assert.equal(service.matchedKey('screen_view','x','/master-register/service/mobile%3A0123456789'),'master-service');
assert.equal(service.canonicalRoute('/talk2me/customers/123/360'),'/customers/:id/:id');
for(const bad of ['2026-02-30','not-a-day','2027-01-01']){
 assert.throws(()=>service.selection({day:bad},new Date('2026-11-17T13:00:00Z')));
}
assert.throws(()=>service.selection({day:'2026-11-17',days:365},new Date('2026-11-17T13:00:00Z')));
assert.throws(()=>service.selection({day:'2026-11-17',staff:'1;DROP'},new Date('2026-11-17T13:00:00Z')));
const now=new Date('2026-11-17T13:00:00Z');
(async()=>{
 const all=await service.report({day:'2026-11-17',days:1},{now});
 assert.equal(all.visibleStaff.length,2);
 assert.equal(all.summary.chatRefreshes,25,'polling retained separately');
 assert.equal(all.summary.views,16);
 assert.equal(all.summary.documents,2);
 assert.equal(all.screens.find(x=>x.key==='document-files').documents,2);
 assert.equal(all.screens.find(x=>x.key==='import-bulk-results').views,1);
 assert.equal(all.summary.launches,2);
 assert.equal(all.summary.logins,2);
 assert.equal(all.summary.logouts,2);
 assert.equal(all.visibleStaff.find(p=>p.id===1).logins,0);
 assert.equal(all.visibleStaff.find(p=>p.id===1).logouts,1);
 assert.equal(all.visibleStaff.find(p=>p.id===2).logins,2);
 assert.equal(all.summary.httpRequests,5);
 const customer=all.screens.find(x=>x.key==='customer-360');
 assert.equal(customer.views,5);
 assert.equal(customer.windows,1);
 assert.equal(customer.users,2);
 const manual=all.screens.find(x=>x.key==='manuals');
 assert.equal(manual.views,2);
 assert.equal(manual.staffUsage.length,2);
 assert.equal(manual.staffUsage.find(x=>x.id===1).views,2);
 assert.equal(manual.staffUsage.find(x=>x.id===2).tracked,0);
 assert.equal(all.screens.find(x=>x.key==='account-intelligence').views,1);
 assert.equal(all.unclassified.views,2);
 assert.equal(all.unattributed.views,1);
 assert.equal(all.visibleStaff.find(x=>x.id===1).firstRecordedActivityAt,'2026-11-17 07:30:00');
 assert.equal(all.visibleStaff.find(x=>x.id===2).lastRecordedActivityAt,'2026-11-17 14:30:00');
 for(const metric of ['views','launches','windows','buttons','documents']){
  assert.equal(all.screens.reduce((n,row)=>n+row[metric],0)+all.unclassified[metric],all.summary[metric]);
 }
 const unused=all.screens.find(x=>x.key==='office-tools');
 assert.equal(unused.status,'No recorded use');
 assert.equal(all.observed+all.unobserved,all.totalScreens);
 const staff=await service.report({day:'2026-11-17',staff:'2',days:1},{now});
 assert.equal(staff.visibleStaff.length,1);
 assert.equal(staff.screens.find(x=>x.key==='customer-360').views,5);
 assert.equal(staff.screens.find(x=>x.key==='customer-360').windows,0);
 assert.equal(staff.summary.chatRefreshes,25);
 assert.equal(staff.unclassified.views,2);
 assert.equal(staff.unattributed.total,0);
 assert.equal(staff.screens.find(x=>x.key==='manuals').staffUsage[0].tracked,0);
 const template=read('views/staff-usage-daily.ejs');
 const html=ejs.render(template,{data:all,basePath:''},{filename:path.join(root,'views/staff-usage-daily.ejs')});
 assert.match(html,/Daily Screen Usage/);
 assert.match(html,/Employee-by-screen usage/);
 assert.match(html,/Document responses/);
 assert.match(html,/Unclassified CRM activity/);
 assert.doesNotMatch(html,/synthetic-unmapped-private-value/);
 assert.match(html,/Screens with no recorded use/);
 assert.match(html,/Synthetic Staff/);
 assert.match(html,/First login \(SAST\)/);
 assert.match(html,/Last logout \(SAST\)/);
 assert.match(html,/Alerts acknowledged/);
 assert.equal(service.CATALOG.filter(c=>c.key.startsWith('communications-')).length,4);
 assert.match(read('public/js/tk2m-unified-communications.js'),/open_inbox/);
 assert.match(html,/automatic chat polling is excluded/i);
 const routes=read('src/routes/staff-usage-daily.js');
 assert.match(routes,/requireOwner/);
 assert.match(routes,/staff-usage\/daily\.csv/);
 assert.match(routes,/content-Disposition/i);
 assert.match(routes,/Employee by screen/);
 assert.match(routes,/Audited changes/);
 assert.match(routes,/Document responses/);
 assert.match(routes,/captureStatus/);
 const app=read('server.js');
 assert.match(app,/dailyScreenUsage/);
 const layout=read('views/layout.ejs'),admin=read('views/backoffice-home.ejs');
 assert.match(layout,/staff-usage\/daily/);
 assert.match(admin,/Daily Screen Usage/);
 const browser=read('public/js/os-v6-alpha21-17.js');
 assert.match(browser,/trackedWorkButtons/);
 assert.match(browser,/event_type:'ui_action'/);
 assert.doesNotMatch(browser,/body:textarea\.value/);
 const telemetry=read('src/services/usage-telemetry.js');
 assert.match(telemetry,/master-register\\\/\(service\|customer\)/);
 const captureCtx={module:{exports:{}},require(n){if(n==='../config/db')return {execute:async(sql)=>{if(sql.includes('INSERT INTO')&&failWrite)throw Error('synthetic failure');}};throw Error('Unexpected import '+n);},Date,Number,String,RegExp,JSON,process:{env:{NODE_ENV:'test'}},console};
 let failWrite=false;
 vm.runInNewContext(telemetry,captureCtx,{filename:'usage-telemetry.js'});
 const capture=captureCtx.module.exports;
 assert.equal(await capture.trackEvent({staffId:1,eventType:'screen_view',routePath:'/manuals'}),true);
 failWrite=true;
 assert.equal(await capture.trackEvent({staffId:1,eventType:'screen_view',routePath:'/manuals'}),false);
 assert.equal(capture.captureStatus().failedWrites,1);
 failWrite=false;
 const makeResponse=status=>({statusCode:status,getHeader(){return 'text/html';},on(event,callback){this.callback=callback;}});
 const fakeReq={session:{user:{id:1}},method:'GET',url:'/manuals'};
 const redirection=makeResponse(302);
 capture.usageMiddleware()(fakeReq,redirection,()=>{});
 failWrite=true;
 redirection.callback();
 await Promise.resolve();await Promise.resolve();
 assert.equal(capture.captureStatus().failedWrites,1,'redirect does not count as screen view');
 assert.match(read('src/routes/usage-telemetry.js'),/if \(!recorded\) return res.status\(503\)/);
 assert.match(telemetry,/rendered_view:renderedView/);
 assert.match(telemetry,/eventType:'document_access'/);
 assert.match(telemetry,/originalRender.call\(this,view,\.\.\.args\)/);
 console.log('TK2M_DAILY_SCREEN_USAGE_SYNTHETIC_PASS catalog='+service.CATALOG.length+' observed='+all.observed+' no_use='+all.unobserved);
})().catch(e=>{console.error(e);process.exitCode=1});
