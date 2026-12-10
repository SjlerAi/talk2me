'use strict';

// Entirely synthetic fixtures. No production credentials or customer data.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const XLSX=require('xlsx');
const ejs=require('ejs');
const express=require('express');
const reportService=require('../src/services/tk2m-upgrade-report');
const {makeUpgradeWorkbook,makeReconciliationWorkbook}=require('../src/services/tk2m-upgrade-workbook');
const {parseSupplier,buildReport,selectContact,resolveReportContact,reconcile,snapshot,reportFingerprint}=reportService;

const today='2026-12-09';
const staff=[{id:10,full_name:'Synthetic Staff A'},{id:20,full_name:'Synthetic Staff B'}];
const mobile=n=>'070'+String(n).padStart(7,'0');
function row(n,key='m'+n,assigned=10,next='2027-01-01'){
  return {id:n,master_customer_key:key,master_verification:'account_reference',master_name:n<=3?'Synthetic Same Name':'Synthetic Account '+n,master_account:'T'+key,account_number:'T'+key,linked_account:'T'+key,client_name:'Synthetic Person '+n,cell_number:mobile(n),cell_number_normalised:'27'+mobile(n).slice(1),is_active:1,lifecycle_status:'client',previous_date:'2024-01-01',next_date:next,contract_term_months:24,package_name:'Test plan',handset:'Test device',assigned_staff_id:assigned,line_status:'active'};
}
const rows=Array.from({length:2005},(_,i)=>row(i+1,i<2?'A':i===2?'B':'m'+(i+1),i===1?20:i===3?null:10,i===0?'2026-12-08':i===1?today:'2027-01-01'));
rows[0].client_name='Synthetic Contact';
rows[0].main_contact_name='Synthetic Contact';
rows[0].main_contact_number='0110000000';
rows[0].account_authority_status='confirmed';
rows[0].email='contact@example.invalid';
rows[1].email='lineuser@example.invalid';
rows[2].client_name='=1+1';
const snap={today,staff,clients:rows,actions:rows};
const all=buildReport(snap);
assert.equal(all.selected,2005,'No silent 2,000-row cutoff');
assert.deepEqual(all.counts,{all:2005,overdue:1,today:1,future:2003});
assert.equal(all.groups.filter(g=>g.name==='Synthetic Same Name').length,2,'Names alone cannot merge account groups');
const a=all.groups.find(g=>g.key==='master:A');
assert.equal(a.lines.length,2);
assert.equal(a.contact.name,'Synthetic Contact');
assert.equal(a.contact.email,'contact@example.invalid');
const selected=buildReport(snap,{staff_id:'20'});
assert.equal(selected.selected,1);
assert.equal(selected.groups[0].lines[0].assigned_staff_id,20);
assert.equal(selected.groups[0].contact.name,'Synthetic Contact');
assert.equal(buildReport(snap,{staff_id:'unassigned'}).selected,1);
assert.equal(buildReport(snap,{window:'future'}).selected,2003);
assert.equal(buildReport(snap,{window:'today'}).selected,1);
assert.equal(buildReport(snap,{window:'overdue'}).selected,1);
assert.equal(buildReport(snap,{window:'week'}).selected,1);
assert.equal(buildReport(snap,{window:'month'}).selected,2);
const boundaryRows=[row(3001,'same-account',10,'2026-12-08'),row(3002,'same-account',10,today),row(3003,'same-account',10,'2026-12-12'),row(3004,'same-account',10,'2027-03-09'),row(3005,'same-account',10,'2027-03-10'),row(3006,'same-account',20,'2026-12-12')];
const boundary={today,staff,clients:boundaryRows,actions:boundaryRows};
const future90=buildReport(boundary,{window:'future',staff_id:'10'});
assert.equal(future90.futureThrough,'2027-03-09');
assert.deepEqual(future90.groups.flatMap(g=>g.lines.map(l=>l.id)),[3003,3004]);
assert.deepEqual(future90.counts,{all:6,overdue:1,today:1,future:3});
const union=buildReport(boundary,{periods_present:'1',periods:['future','overdue','week'],staff_id:'10'});
assert.equal(union.filters.window,'multi:owf');
assert.equal(union.selected,4);assert.deepEqual(union.groups.flatMap(g=>g.lines.map(l=>l.id)),[3001,3002,3003,3004]);
assert.equal(reportFingerprint(union),reportFingerprint(buildReport(boundary,{window:'multi:owf',staff_id:'10'})));
assert.equal(buildReport(boundary,{window:'all',staff_id:'10'}).selected,5);
assert.throws(()=>buildReport(boundary,{periods_present:'1'}),e=>e.status===400);
assert.throws(()=>buildReport(boundary,{periods:['all','future']}),e=>e.status===400);
assert.throws(()=>buildReport(boundary,{periods:['week','week']}),e=>e.status===400);
assert.throws(()=>buildReport(boundary,{periods:['bogus']}),e=>e.status===400);
assert.throws(()=>buildReport(boundary,{periods:['future'],window:'all'}),e=>e.status===400);
assert.throws(()=>buildReport(boundary,{window:'multi:fwo'}),e=>e.status===400);
assert.equal(reportService.recordedPeriodLabel('future'),'Future (historical; no cutoff)');
assert.equal(reportService.recordedPeriodLabel('future90'),'Future — next 90 days');
const boundedExcel=XLSX.read(makeUpgradeWorkbook(union),{type:'buffer'});
assert.deepEqual(XLSX.utils.sheet_to_json(boundedExcel.Sheets['Filterable lines'],{header:1}).slice(1).map(r=>r[7]),[3001,3002,3003,3004].map(mobile));
console.log('TK2M_UPGRADE_PERIOD_BOUNDARIES_PASS: SAST reference, day 90 inclusive, day 91 excluded, union by line, other staff excluded, invalid selections rejected, Excel exact.');
assert.throws(()=>buildReport(snap,{staff_id:'999'}));
assert.throws(()=>buildReport(snap,{window:'bogus'}));
assert.throws(()=>buildReport({...snap,actions:[rows[0],rows[0]]}),/duplicate/);
assert.equal(selectContact([{...rows[0],account_authority_status:'unconfirmed'}]).name,'');
assert.equal(selectContact([rows[0],{...rows[0],main_contact_name:'Different Contact'}]).name,'');
assert.equal(selectContact([{...rows[0],client_name:'Line user',first_name:'',surname:''}]).email,'');
const holder={account_code_core:'TB',first_name:'Recorded',surname:'Holder',msisdn_normalised:'27700000003',email_address:'holder@example.invalid'};
assert.match(resolveReportContact([rows[2]],[holder],'TB').note,/Supplier-recorded/);
assert.match(resolveReportContact([rows[2]],[holder],'OTHER').note,/Single CRM line/);
assert.equal(resolveReportContact([rows[2]],[holder,{...holder,first_name:'Different'}],'TB').name,'');
assert.match(resolveReportContact([{...rows[0],account_authority_status:'unknown'}],[],'TA').note,/CRM-recorded/);
assert.equal(reportFingerprint(selected),reportFingerprint(buildReport(snap,{staff_id:'20'})));

const wb=XLSX.read(makeUpgradeWorkbook(all),{type:'buffer',cellDates:true});
assert.deepEqual(wb.SheetNames,['Grouped accounts','Filterable lines','Summary']);
const detail=XLSX.utils.sheet_to_json(wb.Sheets['Filterable lines'],{header:1,defval:''});
assert.equal(detail.length,2006);
assert.equal(detail[0][0],'Account holder / business');
assert.ok(detail.some(r=>r[7]===mobile(1)));
assert.ok(detail.some(r=>r[8]==='=1+1'));
assert.ok(Object.keys(wb.Sheets['Filterable lines']).every(k=>!wb.Sheets['Filterable lines'][k]?.f),'No formulas from source strings');
assert.ok(detail.slice(1).every(r=>r[11] instanceof Date));
const grouped=XLSX.utils.sheet_to_json(wb.Sheets['Grouped accounts'],{header:1,defval:'',blankrows:true});
assert.ok(grouped.some(r=>String(r[12]).startsWith('Account total:')));
const staffWB=XLSX.read(makeUpgradeWorkbook(selected),{type:'buffer'});
const staffRows=XLSX.utils.sheet_to_json(staffWB.Sheets['Filterable lines'],{header:1,defval:''});
assert.equal(staffRows.length,2);
assert.equal(staffRows[1][13],'Synthetic Staff B');
assert.equal(staffRows[1][7],mobile(2));

const sourceWb=XLSX.utils.book_new();
XLSX.utils.book_append_sheet(sourceWb,XLSX.utils.aoa_to_sheet([['Summary'],['Do not import']]),'Summary');
const sourceMatrix=[['Allocated To','MSISDN','Account Name','Account Code','Contract Status','Last Upgrade Date','30 Day Active','Account In Arrears'],['Synthetic Staff A',700000001,'Synthetic Account','TA','Eligible','2024-01-01','Y','N'],['Synthetic Staff A',mobile(2),'Synthetic Account','TA','Early','1900-01-01','Y','N']];
XLSX.utils.book_append_sheet(sourceWb,XLSX.utils.aoa_to_sheet(sourceMatrix),'All Lines');
XLSX.utils.book_append_sheet(sourceWb,XLSX.utils.aoa_to_sheet(sourceMatrix),'Synthetic Staff A');
const sourceBuffer=XLSX.write(sourceWb,{type:'buffer',bookType:'xlsx'});
const parsed=parseSupplier(sourceBuffer,'supplier.xlsx');
assert.equal(parsed.length,2,'Read All Lines exactly once, not summary or repeated allocation tabs');
assert.equal(parsed[0].phone,'27'+mobile(1).slice(1));
assert.equal(parsed[1].previous,'','Historical placeholder is not a real date');
// Excel serial dates represent calendar days, not instants in a timezone.
const priorTZ=process.env.TZ;
try {
  const calendarWb=XLSX.utils.book_new();
  const calendarSheet=XLSX.utils.aoa_to_sheet(sourceMatrix);
  calendarSheet.F2={t:'n',v:Date.UTC(2024,1,29)/86400000+25569,z:'yyyy-mm-dd'};
  XLSX.utils.book_append_sheet(calendarWb,calendarSheet,'All Lines');
  const calendarBytes=XLSX.write(calendarWb,{type:'buffer',bookType:'xlsx'});
  for(const tz of ['UTC','Africa/Johannesburg','America/New_York']){
    process.env.TZ=tz;
    assert.equal(parseSupplier(calendarBytes,'calendar-dates.xlsx')[0].previous,'2024-02-29','Excel calendar day unchanged in '+tz);
  }
} finally {
  if(priorTZ===undefined)delete process.env.TZ;
  else process.env.TZ=priorTZ;
}
const csv=Buffer.from('source_row,mobile,account_code,last_upgrade_date,contract_status,source_rep\n2,'+mobile(1)+',TA,2024-01-01,Eligible,Synthetic Staff A\n');
assert.equal(parseSupplier(csv,'comparison.csv')[0].phone,'27'+mobile(1).slice(1));
assert.equal(parseSupplier(csv,'comparison.csv')[0].previous,'2024-01-01');
assert.throws(()=>parseSupplier(Buffer.from('bad'),'invalid.xlsx'));

const inactive={...row(2006),is_active:0};
const duplicate={...row(2007),cell_number:rows[2].cell_number,cell_number_normalised:rows[2].cell_number_normalised};
const conflict={...row(2008),cell_number_normalised:'27'+mobile(2009).slice(1)};
const reconciliationSnap={today,staff,clients:[...rows.slice(0,3),inactive,duplicate,conflict],actions:rows.slice(0,2)};
const s=(n,status='Eligible',account='TA')=>({phone:'27'+mobile(n).slice(1),original_phone:mobile(n),account,name:'Synthetic',status,previous:'2024-01-01',rep:'Synthetic'});
const reconciliation=reconcile([s(1),s(2,'Early'),s(3),s(2006),s(2008),s(3000),s(3001),s(3001),{...s(3002),phone:''}],reconciliationSnap);
assert.equal(reconciliation.summary.active_unique,2);
assert.equal(reconciliation.summary.active_ambiguous,1);
assert.equal(reconciliation.summary.inactive_only,1);
assert.equal(reconciliation.summary.absent,1);
assert.equal(reconciliation.summary.phone_conflict,1);
assert.equal(reconciliation.summary.invalid_source,1);
assert.equal(reconciliation.summary.duplicate_source_rows,2);
assert.equal(reconciliation.summary.supplier_matches_actionable,2);
assert.equal(reconciliation.summary.provider_early_crm_ready,1);
assert.equal(reconciliation.summary.crm_inactive,1);
const compWB=XLSX.read(makeReconciliationWorkbook(reconciliation),{type:'buffer'});
assert.equal(XLSX.utils.sheet_to_json(compWB.Sheets['Supplier comparison']).length,9);
assert.equal(XLSX.utils.sheet_to_json(compWB.Sheets['Supplier comparison'],{header:1})[0][0],'Account holder / business');

async function checkSnapshot(){
  const log=[];let released=false;
  const conn={query:async sql=>{log.push(sql);if(sql==='START TRANSACTION READ ONLY')return [[]];if(sql.includes('AS ready'))return [[{today,ready:1}]];if(sql.includes('FROM staff_users'))return [staff];if(sql.includes('FROM clients raw'))return [rows.slice(0,3)];if(sql.includes('FROM crm_v_master_actionable_upgrades'))return [rows.slice(0,3)];if(sql.includes('FROM crm_v_master_service_register v'))return [[]];throw Error('Unexpected SQL '+sql)},rollback:async()=>{log.push('ROLLBACK')},release:()=>{released=true}};
  const read=await snapshot({getConnection:async()=>conn});
  assert.equal(read.actions.length,3);
  assert.ok(log.every(s=>/^(START TRANSACTION READ ONLY|SELECT |ROLLBACK)/.test(s)),'Snapshot is read-only');
  assert.ok(released);
}
function inject(p,exports){const name=require.resolve(p);require.cache[name]={id:name,filename:name,loaded:true,exports};}
async function checkRoutes(){
  const sessions=new Map(),dispatches=[],audits=[],files=[];
  let data={today,staff,clients:rows.slice(0,3),actions:rows.slice(0,3)};
  reportService.snapshot=async()=>data;
  inject('../src/config/db',{});
  inject('../src/middleware/auth',{requireAuth:(req,res,next)=>req.session.user?next():res.sendStatus(401)});
  inject('../src/services/audit',{audit:async(req,event)=>audits.push(event)});
  inject('../src/services/work-dispatch',{
    storeUploadedFile:async input=>{files.push(input);return {id:91};},
    createWorkDispatch:async input=>{dispatches.push(input);return {dispatchId:92,taskId:93};}
  });
  const router=require('../src/routes/upgrade-management');
  const app=express();app.use(express.urlencoded({extended:false}));
  app.use((req,res,next)=>{
    const role=req.get('x-test-role')||'owner',sid=req.get('x-test-session')||'owner-test';
    if(!sessions.has(sid))sessions.set(sid,{});
    req.session=sessions.get(sid);req.sessionID=sid;
    req.session.user=role==='anonymous'?null:{id:role==='staff'?20:1,role};
    res.locals.basePath='';
    res.render=(view,locals)=>res.json(view==='error'?{message:locals.message}:{view,csrf:locals.upgradeCsrf,selected:locals.report.selected,confirmation:locals.confirmation});
    next();
  });
  app.use(router);app.use((err,req,res,next)=>res.status(500).json({error:err.message}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const get=(p,role='owner',sid='owner-test')=>fetch(base+p,{headers:{'x-test-role':role,'x-test-session':sid},redirect:'manual'});
  const post=(p,values,role='owner',sid='owner-test')=>fetch(base+p,{method:'POST',headers:{'x-test-role':role,'x-test-session':sid,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(values),redirect:'manual'});
  try{
    assert.equal((await get('/upgrade-centre','staff')).status,403);
    assert.equal((await get('/upgrade-centre.xlsx','staff')).status,403);
    assert.equal((await get('/upgrade-centre','anonymous')).status,401);
    const manager=await get('/upgrade-centre','manager','manager-test');assert.equal(manager.status,200);
    const page=await (await get('/upgrade-centre')).json(),csrf=page.csrf;
    assert.equal(page.selected,3);
    assert.equal((await get('/upgrade-centre?periods_present=1')).status,400);
    assert.equal((await get('/upgrade-centre?periods=all&periods=future')).status,400);
    const download=await get('/upgrade-centre.xlsx?staff_id=20');
    assert.equal(download.status,200);
    assert.ok(download.headers.get('content-type').includes('spreadsheetml.sheet'));
    assert.equal(XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await download.arrayBuffer()),{type:'buffer'}).Sheets['Filterable lines']).length,1);
    assert.equal((await post('/upgrade-centre/dispatch/preview',{staff_id:20,upgrade_csrf:'x'})).status,403);
    assert.equal((await post('/upgrade-centre/dispatch/preview',{staff_id:20,upgrade_csrf:'é'.repeat(64)})).status,403);
    assert.equal((await post('/upgrade-centre/dispatch/preview',{staff_id:'all',upgrade_csrf:csrf})).status,400);
    let preview=await (await post('/upgrade-centre/dispatch/preview',{staff_id:20,upgrade_csrf:csrf})).json();
    assert.equal(preview.confirmation.lines,1);
    assert.equal(dispatches.length,0,'Preview must not send');
    let token=preview.confirmation.token;
    assert.equal((await post('/upgrade-centre/dispatch/confirm',{upgrade_csrf:csrf,dispatch_token:token},'staff')).status,403);
    const other=await (await get('/upgrade-centre','manager','other')).json();
    assert.equal((await post('/upgrade-centre/dispatch/confirm',{upgrade_csrf:other.csrf,dispatch_token:token},'manager','other')).status,409);
    data={...data,actions:data.actions.map(r=>r.id===2?{...r,next_date:'2027-05-01'}:r)};
    assert.equal((await post('/upgrade-centre/dispatch/confirm',{upgrade_csrf:csrf,dispatch_token:token})).status,409,'Changed snapshot requires new confirmation');
    assert.equal(dispatches.length,0);
    preview=await (await post('/upgrade-centre/dispatch/preview',{staff_id:20,upgrade_csrf:csrf})).json();token=preview.confirmation.token;
    const confirm=await post('/upgrade-centre/dispatch/confirm',{upgrade_csrf:csrf,dispatch_token:token});
    assert.equal(confirm.status,302);
    assert.equal(confirm.headers.get('location'),'/tasks/93');
    assert.equal(dispatches.length,1);assert.equal(dispatches[0].action.recipientId,20);assert.equal(dispatches[0].action.channel,'internal');
    assert.equal(audits.length,1);
    assert.equal(XLSX.utils.sheet_to_json(XLSX.read(files[0].buffer,{type:'buffer'}).Sheets['Filterable lines']).length,1);
    assert.equal((await post('/upgrade-centre/dispatch/confirm',{upgrade_csrf:csrf,dispatch_token:token})).status,409);
    assert.equal(dispatches.length,1,'No replay send');
    const form=new FormData();form.append('upgrade_csrf',csrf);form.append('supplier_file',new Blob([sourceBuffer],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),'supplier.xlsx');
    const comp=await fetch(base+'/upgrade-centre/reconcile',{method:'POST',body:form});
    assert.equal(comp.status,200);
    assert.equal(XLSX.utils.sheet_to_json(XLSX.read(Buffer.from(await comp.arrayBuffer()),{type:'buffer'}).Sheets['Supplier comparison']).length,2);
    assert.equal(dispatches.length,1,'Reconciliation never dispatches or writes business data');
  }finally{await new Promise(resolve=>server.close(resolve));}
  const view=ejs.render(fs.readFileSync(path.join(__dirname,'../views/upgrade-centre.ejs'),'utf8'),{report:selected,groups:selected.groups,page:1,pages:1,queryFor:()=>'',upgradeCsrf:'test',confirmation:null,currentUser:{role:'manager'},basePath:''});
  assert.match(view,/Export grouped Excel/);assert.match(view,/Responsible person/);assert.match(view,/Review staff Excel delivery/);
}
(async()=>{await checkSnapshot();await checkRoutes();console.log('TK2M Upgrade Centre: canonical grouping, 2,005-line uncapped export, supplier reconciliation, read-only snapshot, role isolation, confirmation replay and attachment tests PASS');})().catch(e=>{console.error(e);process.exitCode=1;});
