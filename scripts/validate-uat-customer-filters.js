'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const Module=require('node:module');
const {parseAttention}=require('../src/services/uat-customer-attention');
const {
  normaliseFilters,buildWorkConditions,monthBounds,todayInSouthAfrica,plusDays
}=require('../src/services/uat-customer-filters');

const ANCHOR=new Date('2026-10-17T06:00:00Z'); // Saturday, Johannesburg
const normal=q=>normaliseFilters(q,ANCHOR);
function makeWork(query,access={management:true,scope:'staff',staffId:7}) {
  return buildWorkConditions(normal(query),access);
}
const oct=normal({upgrade_month:'2026-10',work:'upgrades'});
const octQuery=makeWork({upgrade_month:'2026-10',work:'upgrades'});
assert.deepEqual(monthBounds('2026-12'),{start:'2026-12-01',end:'2027-01-01'});
assert.equal(octQuery.params.monthFrom,'2026-10-01');
assert.equal(octQuery.params.monthTo,'2026-11-01');
assert.match(octQuery.clauses.join(' '),/c\.next_upgrade_date >= :monthFrom/);
assert.doesNotMatch(octQuery.clauses.join(' '),/previous_upgrade_date|upgrade_date=|COALESCE\(c\.next_upgrade_date/);
assert.equal(octQuery.params.workStaffId,7);
assert.equal(oct.error,null);

assert.equal(todayInSouthAfrica(new Date('2026-10-16T22:15:00Z')),'2026-10-17');
assert.equal(plusDays('2026-10-31',1),'2026-11-01');
assert.deepEqual(normal({date:'this_week'}).dateWindow,{from:'2026-10-12',to:'2026-10-18'});
assert.deepEqual(normal({date:'next_week'}).dateWindow,{from:'2026-10-19',to:'2026-10-25'});
assert.deepEqual(normal({date:'next_7'}).dateWindow,{from:'2026-10-17',to:'2026-10-23'});
assert.deepEqual(normal({date:'next_14'}).dateWindow,{from:'2026-10-17',to:'2026-10-30'});
assert.deepEqual(normal({date:'next_30'}).dateWindow,{from:'2026-10-17',to:'2026-11-15'});
assert.deepEqual(normal({date:'custom',from:'2026-10-08',to:'2026-10-31'}).dateWindow,{from:'2026-10-08',to:'2026-10-31'});
assert.ok(normal({date:'custom',from:'2026-11-02',to:'2026-10-01'}).error);
assert.ok(normal({date:'custom',from:'2026-02-30',to:'2026-03-02'}).error);
assert.ok(normal({upgrade_month:'not-a-month'}).error);
assert.equal(normal({work:'upgrades',status:'overdue'}).status,'overdue');
for (const status of ['outstanding','overdue','completed']) {
  const combined=makeWork({work:'upgrades',upgrade_month:'2026-10',status,sort:'name_asc'});
  assert.match(combined.clauses.join(' '),/c\.next_upgrade_date/);
  assert.match(combined.clauses.join(' '),/staff_tasks t/);
  assert.match(combined.clauses.join(' '),/customer_followups f/);
  assert.match(combined.clauses.join(' '),/customer_callbacks cb/);
  assert.equal(combined.params.monthFrom,'2026-10-01');
  assert.equal(combined.params.workStaffId,7);
}

const overdue=makeWork({work:'tasks',status:'overdue',date:'this_week'});
assert.match(overdue.clauses.join(' '),/t\.due_at<NOW\(\)/);
assert.match(overdue.clauses.join(' '),/t\.status IN \('unread','seen','in_progress'\)/);
assert.match(overdue.clauses.join(' '),/t\.assigned_to=:workStaffId/);
assert.equal(overdue.params.workFrom,'2026-10-12');
const completed=makeWork({work:'followups',status:'completed',date:'next_7'});
assert.match(completed.clauses.join(' '),/customer_followups f/);
assert.match(completed.clauses.join(' '),/customer_callbacks cb/);
assert.match(completed.clauses.join(' '),/f\.status='completed'/);
assert.match(completed.clauses.join(' '),/f\.completed_at/);
const staffAll=makeWork({work:'all',date:'this_week'},{management:false,scope:'all',staffId:99});
assert.match(staffAll.clauses.join(' '),/t\.assigned_to=:workStaffId/);
assert.equal(staffAll.params.workStaffId,99);
const managerAll=makeWork({work:'all',date:'this_week'},{management:true,scope:'all',staffId:99});
assert.doesNotMatch(managerAll.clauses.join(' '),/workStaffId/);
for(const sort of ['name_asc','name_desc','recent','new_work','upgrade_soon']) {
  const work=makeWork({sort});
  assert.ok(work.sort.includes('c.' )||sort==='new_work');
  if(sort==='new_work')assert.match(work.join,/latest_work\.client_id=c\.id/);
}
assert.equal(normal({sort:'DROP TABLE clients;'}).sort,'recent');

// Test the actual UAT route without a database connection or any write action.
const sqlCalls=[];
let archivePageRows=[];
const db={
  async query(sql) {
    if(sql.includes('FROM crm_master_active a'))return [[{id:1}]];
    if(sql.includes('information_schema.COLUMNS'))return [[{COLUMN_NAME:'contact_number_normalised'}]];
    if(!sql.includes('FROM staff_users'))throw Error('Unexpected query: '+sql);
    return [[{id:7,full_name:'Jonathan Olivier',email:'jonathan@talk-online.co.za',role:'staff'},
      {id:99,full_name:'Test Staff',email:'staff@example.org',role:'staff'}]];
  },
  async execute(sql,params) {
    if(sql.includes('information_schema.TABLES'))return [[{present:0}]];
    sqlCalls.push({sql,params:{...params}});
    if(sql.includes('SUM(c.is_active=1)'))return [[{active_count:2134,prospect_count:0,incomplete_count:0,archived_count:0}]];
    if(sql.startsWith('SELECT COUNT(*) total FROM clients c JOIN crm_master_active')) {
      if(sql.includes(' WHERE c.is_active=1 AND '))return [[{total:0}]]; // Unassigned badge
      return [[{total:123}]]; // Filtered count
    }
    if(sql.includes('FROM crm_v_master_clients c')&&sql.includes('ORDER BY'))return [archivePageRows.map(row=>({...row}))];
    if(sql.includes('candidate.candidate_id'))return [[{candidate_id:41,evidence_code:0},{candidate_id:42,evidence_code:6}]];
    return [[{total:0}]];
  }
};
const handlers={};
let fixtureDbUsed=false;
const originalLoad=Module._load;
Module._load=function(request,parent,isMain){
  if(parent?.filename===require.resolve('../src/routes/uat-client-visibility')){
    if(request==='express')return {Router:()=>({get:(route,...functions)=>{handlers[route]=functions.at(-1);}})};
    if(request==='../config/db'){fixtureDbUsed=true;return db;}
    if(request==='../middleware/auth')return {requireAuth:()=>{}};
  }
  return originalLoad.apply(this,arguments);
};
const previousUatMode=process.env.UAT_MODE;
process.env.UAT_MODE='true';
try {require('../src/routes/uat-client-visibility');}
finally {
  Module._load=originalLoad;
  if(previousUatMode===undefined)delete process.env.UAT_MODE;
  else process.env.UAT_MODE=previousUatMode;
}
assert.equal(fixtureDbUsed,true,'Route must use the in-memory database fixture');
assert.equal(typeof handlers['/backoffice/clients'],'function');
async function routeCase(user,query) {
  sqlCalls.length=0;
  let rendered;
  const req={session:{user},query};
  const res={render:(template,locals)=>{rendered={template,locals};return rendered;}};
  await handlers['/backoffice/clients'](req,res,error=>{throw error;});
  assert.ok(rendered,'Route must render');
  return {sqlCalls,rendered};
}
(async()=>{
  const owner={id:100,role:'owner'};
  let result=await routeCase(owner,{scope:'staff',staff_id:'7',work:'upgrades',upgrade_month:'2026-10',sort:'upgrade_soon',page:'2'});
  assert.equal(result.rendered.locals.staffVisibilitySelectedId,7);
  assert.equal(result.rendered.locals.staffVisibilityScope,'staff');
  assert.equal(result.rendered.locals.total,123);
  assert.equal(result.rendered.locals.page,2);
  assert.equal(result.rendered.locals.firstRecord,51);
  assert.ok(result.sqlCalls[0].sql.includes('vis.assigned_staff_id=:visibilityStaffId'));
  assert.match(result.sqlCalls[0].sql,/FROM clients c JOIN crm_master_active active/,'Filtered count must not materialize all Master source joins');
  assert.match(result.sqlCalls[0].sql,/JOIN crm_master_runs activeRun ON activeRun.id=active.run_id AND activeRun.state='ready'/,'Fast count must require the active ready Master run');
  assert.match(result.sqlCalls[1].sql,/FROM crm_v_master_clients c/,'Returned customer cards still require the Master-linked data');
  assert.match(result.sqlCalls[2].sql,/FROM clients c JOIN crm_master_active active/,'Badge counts must use the fast source');
  assert.match(result.sqlCalls[3].sql,/FROM clients c JOIN crm_master_active active/,'Unassigned counts must use the fast source');
  assert.equal(result.sqlCalls[0].params.visibilityStaffId,7);
  assert.equal(result.sqlCalls[0].params.monthFrom,'2026-10-01');
  assert.equal(result.sqlCalls[1].params.offset,50);
  assert.match(result.sqlCalls[1].sql,/ORDER BY \(c\.next_upgrade_date IS NULL\)/);
  assert.match(result.rendered.locals.queryStringFor({page:3}),/upgrade_month=2026-10/);
  assert.match(result.rendered.locals.queryStringFor({page:3}),/staff_id=7/);

  result=await routeCase(owner,{scope:'staff',staff_id:'7',work:'upgrades',upgrade_month:'2026-10',status:'outstanding',sort:'name_asc'});
  assert.equal(result.rendered.locals.filters.status,'outstanding');
  assert.match(result.sqlCalls[0].sql,/c\.next_upgrade_date >= :monthFrom/);
  assert.match(result.sqlCalls[0].sql,/t\.status IN \('unread','seen','in_progress'\)/);
  assert.match(result.sqlCalls[1].sql,/ORDER BY c\.client_name ASC/);
  assert.match(result.rendered.locals.queryStringFor({page:2}),/status=outstanding/);

  result=await routeCase({id:99,role:'staff'},{scope:'staff',staff_id:'7',work:'tasks',status:'overdue',date:'this_week'});
  assert.equal(result.rendered.locals.staffVisibilityScope,'all');
  assert.deepEqual(result.rendered.locals.staff,[]);
  assert.equal(result.sqlCalls[0].params.visibilityStaffId,99);
  assert.equal(result.sqlCalls[0].params.workStaffId,99);
  assert.match(result.sqlCalls[0].sql,/OR \(NOT EXISTS/);
  assert.match(result.sqlCalls[0].sql,/t\.due_at<NOW\(\)/);

  result=await routeCase(owner,{scope:'mine',q:'Bobo',sort:'name_desc'});
  assert.equal(result.rendered.locals.staffVisibilitySelectedId,100);
  assert.equal(result.sqlCalls[0].params.like,'%Bobo%');
  assert.match(result.sqlCalls[1].sql,/ORDER BY c\.client_name DESC/);
  assert.match(result.rendered.locals.queryStringFor({view:'archived'}),/scope=mine/);
  result=await routeCase(owner,{date:'custom',from:'2026-02-30',to:'2026-03-01'});
  assert.ok(result.rendered.locals.filters.error);
  assert.match(result.sqlCalls[0].sql,/1=0/);

  // Actual route must use the original client facts, not a presentation
  // status enriched by the Master view. One batched read supplies the reasons.
  const rawProspect={lifecycle_status:'prospect',lead_status:'new',is_active:1,
    archive_lifecycle_status:'prospect',archive_lead_status:'new',archive_is_active:1,
    archive_account_number:null,account_id:null,archive_line_status:'unknown',
    archive_cell_number:null,archive_cell_number_normalised:null,
    line_status:'active',master_account_number:'display-only'};
  archivePageRows=[{...rawProspect,id:41},{...rawProspect,id:42}];
  const archivePage=await routeCase(owner,{view:'prospects'});
  assert.equal(archivePage.rendered.locals.clients[0].archiveProtection,'');
  assert.equal(archivePage.rendered.locals.clients[1].archiveProtection,'Open inquiries must be resolved first');
  assert.equal(archivePage.sqlCalls.filter(x=>x.sql.includes('candidate.candidate_id')).length,1);
  assert.equal(archivePage.rendered.locals.clients[0].archive_line_status,undefined);
  archivePageRows=[];

  const ejs=require('ejs');
  const template=fs.readFileSync(path.join(__dirname,'../views/clients-admin.ejs'),'utf8');
  ejs.compile(template,{filename:path.join(__dirname,'../views/clients-admin.ejs')});
  const fixture={
    basePath:'/talk2me',currentUser:{id:100,role:'owner'},
    q:'',view:'all',saved:false,
    clients:[{id:7,client_name:'Example Customer',account_number:'AC1',cell_number:'0801234567',
      email:'example@example.invalid',lifecycle_status:'client',city_town:'Cape Town',
      next_upgrade_date:'2026-10-17',previous_upgrade_date:'2024-10-17',
      assigned_staff_id:7,assigned_staff_name:'Jonathan Olivier'}],
    staff:[{id:7,full_name:'Jonathan Olivier'}],
    counts:{active_count:1,prospect_count:0,incomplete_count:0,unassigned_count:0,archived_count:0},
    staffVisibilityScope:'staff',staffVisibilitySelectedId:7,staffVisibilityManagement:true,
    filters:normal({upgrade_month:'2026-10',work:'upgrades'}),attention:parseAttention({},ANCHOR),total:1,
    page:1,pageCount:1,pageSize:50,firstRecord:1,lastRecord:1,
    queryStringFor:extra=>new URLSearchParams({view:'all',scope:'staff',staff_id:'7',upgrade_month:'2026-10',...extra}).toString()
  };
  const renderOptions={filename:path.join(__dirname,'../views/clients-admin.ejs')};
  const html=ejs.render(template,fixture,renderOptions);
  const row={...fixture.clients[0],account_number:null,account_id:null,lifecycle_status:'prospect',lead_status:'new',is_active:1,next_upgrade_date:null,previous_upgrade_date:null,archiveProtection:'',assigned_staff_id:7};
  const render=(role,client,view='prospects')=>ejs.render(template,{...fixture,currentUser:{id:7,role},clients:[client],view},renderOptions);
  const manager=render('manager',row);assert.match(manager,/value="won_sale"/);assert.match(manager,/Archive prospect<\/summary>/);assert.match(manager,/name="reason" required/);
  const unassigned=render('manager',{...row,assigned_staff_id:null});assert.doesNotMatch(unassigned,/value="won_sale"/);assert.match(unassigned,/Assign staff before confirming sale/);
  // An existing assignment may reference a staff member excluded from the
  // active-only roster. Its visible selection must agree with the stored ID.
  for(const role of ['owner','manager']){
    const active=render(role,row);
    assert.match(active,/<select name="assigned_staff_id"[^>]+data-original-value="7">/);
    assert.match(active,/<option value="7" selected>Jonathan Olivier<\/option>/);
    assert.doesNotMatch(active,/data-unavailable-current/);
    const former=render(role,{...row,assigned_staff_id:99,assigned_staff_name:'QA Former Staff <review>'});
    assert.match(former,/<select name="assigned_staff_id"[^>]+data-original-value="99">/);
    assert.match(former,/<option value="99" selected data-unavailable-current>QA Former Staff &lt;review&gt; — unavailable \(current assignment\)<\/option>/);
    assert.doesNotMatch(former,/<option value="" selected>Unassigned/);
    const unknown=render(role,{...row,assigned_staff_id:'100',assigned_staff_name:null});
    assert.match(unknown,/<option value="100" selected data-unavailable-current>Current assignment unavailable — review required<\/option>/);
    const none=render(role,{...row,assigned_staff_id:null,assigned_staff_name:null});
    assert.match(none,/<select name="assigned_staff_id"[^>]+data-original-value="">/);
    assert.match(none,/<option value="" selected>Unassigned<\/option>/);
    assert.doesNotMatch(none,/data-unavailable-current/);
  }
  const displayEnriched=render('manager',{...row,line_status:'active',master_account_number:'Display-only',archiveProtection:''});assert.match(displayEnriched,/value="archive"/);
  const unavailable=render('manager',{...row,archiveProtection:undefined});assert.doesNotMatch(unavailable,/value="archive"/);assert.match(unavailable,/Archive eligibility unavailable/);
  const protectedRow=render('manager',{...row,account_number:'QA123',archiveProtection:'Linked account — review first'});assert.doesNotMatch(protectedRow,/value="archive"/);assert.match(protectedRow,/Linked account — review first/);
  const staffRow=render('staff',row);assert.doesNotMatch(staffRow,/value="(?:archive|won_sale|restore)"/);
  const archived=render('manager',{...row,is_active:0,prospect_archive_action:'prospect_archived'},'archived');assert.match(archived,/value="restore"/);assert.doesNotMatch(archived,/data-assignment-form>/);assert.doesNotMatch(archived,/value="archive"/);
  assert.match(html,/Example Customer/);
  assert.match(html,/Account: AC1/);
  // Numbered accounts open the canonical ownership panel rather than an
  // inline POST that could overwrite sibling ownership. Standalone prospects
  // retain the existing filter-preserving assignment form.
  assert.match(html,/assignment-centre\?view=manage&amp;q=AC1/);
  assert.doesNotMatch(html,/data-assignment-form>/);
  assert.match(manager,/name="return_filters"/);
  assert.match(manager,/data-assignment-form>/);
  assert.match(html,/type="month"/);
  assert.match(html,/1234567/);
  const css=fs.readFileSync(path.join(__dirname,'../public/css/uat-customer-filters.css'),'utf8');
  assert.match(css,/@media\(max-width:740px\)/);
  assert.match(template,/return_filters/);
  assert.match(template,/customer-list-filter-input/);
  assert.match(template,/Show Results/);
  assert.match(template,/Clear Filters/);
  assert.match(template,/c\.next_upgrade_date\?/);
  assert.doesNotMatch(template,/c\.next_upgrade_date\s*\|\|\s*c\.upgrade_date/);
  const assignment=fs.readFileSync(path.join(__dirname,'../src/routes/index.js'),'utf8');
  assert.match(assignment,/preserved\.get\(key\)/);
  console.log('UAT customer advanced filters: date windows, staff scoping, upgrade source, SQL, pagination, sorting, mobile and EJS validation passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
