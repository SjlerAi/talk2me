'use strict';
// Repairs: exact 047 and 048 tables, the real service, routes and EJS screens against a
// disposable MariaDB. Synthetic TEST records only; no production access.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const secret='synthetic-ci-only-not-a-production-secret';
const CRM='tk2m_repairs_qa';
const users={owner:{id:1,role:'owner',full_name:'Synthetic Owner'},manager:{id:2,role:'manager',full_name:'Synthetic Manager'},staff:{id:3,role:'staff',full_name:'Synthetic Staff'}};
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');

async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!==secret||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI database only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:secret,multipleStatements:true};
 const admin=await mysql.createConnection(cfg);let db,server;
 try{
  await admin.query(`DROP DATABASE IF EXISTS ${CRM};CREATE DATABASE ${CRM} CHARACTER SET latin1 COLLATE latin1_swedish_ci;`);
  db=mysql.createPool({...cfg,database:CRM,connectionLimit:5,charset:'utf8mb4'});
  await db.query(
   "CREATE TABLE staff_users(id INT PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20)) ENGINE=InnoDB;"+
   "CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(100),display_name VARCHAR(100)) ENGINE=InnoDB;"+
   "CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,first_name VARCHAR(80),surname VARCHAR(80),company_name VARCHAR(120),client_name VARCHAR(160),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),id_number VARCHAR(20)) ENGINE=InnoDB;"+
   "INSERT INTO staff_users VALUES(1,'Synthetic Owner','owner'),(2,'Synthetic Manager','manager'),(3,'Synthetic Staff','staff');"+
   "INSERT INTO customer_accounts VALUES(201,'QA-201','TEST Alpha'),(202,'QA-202','TEST Bravo');"+
   "INSERT INTO clients VALUES(101,201,'TEST','Alpha',NULL,'TEST Alpha','0820000001','27820000001',NULL),(102,202,'TEST','Bravo',NULL,'TEST Bravo','0820000002','27820000002',NULL);");
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,CRM);assert.match(identity.version,/MariaDB/i);

  // Exact reviewed SQL: 046 (Cellbase history), 047 (repairs), 048 (links to Cellbase repairs).
  const plan=JSON.parse(read('migrations/plan.json'));
  for(const id of ['046_cellbase_history','047_repairs','048_repair_cellbase_links']){
   const m=plan.migrations.find(x=>x.id===id);const sql=read(m.file);
   assert.equal(crypto.createHash('sha256').update(sql).digest('hex'),m.sha256);
   await db.query(sql);
  }
  assert.equal(plan.migrations.at(-1).id,'048_repair_cellbase_links');
  const [[tables]]=await db.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('tk2m_repair_suppliers','tk2m_loan_devices','tk2m_repairs','tk2m_repair_events') AND ENGINE='InnoDB'");
  assert.equal(Number(tables.n),4);
  await db.query("INSERT INTO tk2m_cb_repairs(cellbase_id,customer_name,phone,imei,allocated_to,fault_description,ticket_status,date_booked,import_run_id,imported_at) VALUES"+
   "(31,'TEST Alpha','TEST phone','350000000000099','TEST Cellbase Repairer','TEST old cracked screen','Collected','2025-03-01 10:00:00',1,NOW())");
  // Cellbase repairs still open (booked in, sent away), one completed and one with another status.
  await db.query("INSERT INTO tk2m_cb_repairs(cellbase_id,cb_customer_id,customer_name,phone,imei,cell_nr,phone9,allocated_to,fault_description,ticket_status,date_booked,detail_text,import_run_id,imported_at) VALUES"+
   "(32,501,'TEST Charlie','TEST phone C','350000000000032','0820000003','820000003','TEST New Repairer','TEST charging port','Booked In','2026-12-01 09:00:00','TEST note: unlock PIN 4321',1,NOW()),"+
   "(33,NULL,'TEST Delta','TEST phone D','350000000000033','0820000004','820000004','TEST Cellbase Repairer','TEST speaker','Sent Away','2026-12-02 09:00:00',NULL,1,NOW()),"+
   "(34,NULL,'TEST Echo','TEST phone E','350000000000034','0820000005','820000005',NULL,NULL,'Completed','2026-11-20 09:00:00',NULL,1,NOW()),"+
   "(35,NULL,'TEST Foxtrot','TEST phone F',NULL,NULL,NULL,NULL,'TEST cancelled job','Cancelled','2026-10-01 09:00:00',NULL,1,NOW())");
  await db.query("INSERT INTO tk2m_cb_customer_links(cb_customer_id,account_id,client_id,match_method,match_state,import_run_id,created_at,updated_at) VALUES(501,202,102,'qa','auto',1,NOW(),NOW())");

  const dbPath=require.resolve('../src/config/db');require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};
  const svc=require('../src/services/tk2m-repairs');
  const crmSnapshot=async()=>JSON.stringify(await Promise.all(['clients','customer_accounts','staff_users','tk2m_cb_repairs','tk2m_cb_customer_links'].map(async t=>(await db.query('SELECT * FROM '+t))[0])));
  const before=await crmSnapshot();
  assert.equal(svc.phone9Of('+27 82 000 0001'),'820000001');
  assert.deepEqual(svc.STATUSES,['booked_in','sent_away','received','completed','collected']);

  const auth=require('../src/middleware/auth');
  const app=express();app.set('view engine','ejs');app.set('views',path.join(__dirname,'../views'));
  app.use(express.urlencoded({extended:true}));app.use(session({secret:'synthetic-session-only',resave:false,saveUninitialized:false}));
  app.use((req,res,next)=>{res.locals.basePath='';res.locals.panelMode=req.query.panel==='1';next();});
  app.post('/qa-login/:role',(req,res)=>{req.session.user=users[req.params.role];req.session.loginDate=auth.businessDate();res.sendStatus(204);});
  app.use(require('../src/routes/tk2m-repairs'));
  app.use((e,req,res,next)=>{console.error(e);res.sendStatus(500);});
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const url='http://127.0.0.1:'+server.address().port;
  const login=async role=>(await fetch(url+'/qa-login/'+role,{method:'POST'})).headers.get('set-cookie').split(';')[0];
  const get=(cookie,p)=>fetch(url+p,{redirect:'manual',headers:cookie?{cookie}:{}});
  const post=(cookie,p,body)=>fetch(url+p,{method:'POST',redirect:'manual',headers:{cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body)});
  const csrfOf=html=>html.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
  const revisionOf=html=>html.match(/name="revision" value="(\d+)"/)[1];
  const owner=await login('owner'),manager=await login('manager'),staff=await login('staff');

  // Access and design.
  assert.equal((await get(null,'/repairs')).status,302);
  let res=await get(staff,'/repairs');assert.equal(res.status,200);let html=await res.text();
  assert.match(html,/class="review-header"/);assert.match(html,/tk2m-review\.css/);assert.doesNotMatch(html,/command-body/);
  assert.match(html,/TEST Charlie/,'open Cellbase repairs show in the list');assert.match(html,/\/repairs\/cellbase\/32/);assert.doesNotMatch(html,/TEST Foxtrot/);
  assert.doesNotMatch(html,/Repairers and loan phones<\/a>/);
  res=await get(staff,'/repairs?panel=1');html=await res.text();assert.doesNotMatch(html,/\/logout/,'no Log out inside a My Day window');
  assert.equal((await get(staff,'/repairs/setup')).status,403);
  assert.equal((await get(staff,'/repairs/999')).status,404);

  // Manager sets up repairers and loan phones.
  res=await get(manager,'/repairs/setup');assert.equal(res.status,200);html=await res.text();
  assert.match(html,/Add TEST Cellbase Repairer/,'offers repairers used in Cellbase');
  const mcsrf=csrfOf(html);
  assert.equal((await post(manager,'/repairs/setup/suppliers',{csrf:'0'.repeat(64),name:'TEST Repairer'})).status,403);
  assert.equal((await post(manager,'/repairs/setup/suppliers',{csrf:mcsrf,name:'TEST Repairer'})).status,303);
  res=await post(manager,'/repairs/setup/suppliers',{csrf:mcsrf,name:'TEST Repairer'});assert.equal(res.status,400);assert.match(await res.text(),/already on the list/);
  assert.equal((await post(manager,'/repairs/setup/suppliers',{csrf:mcsrf,name:'TEST Cellbase Repairer'})).status,303);
  assert.equal((await post(manager,'/repairs/setup/loan-devices',{csrf:mcsrf,phone:'TEST Loan A05',imei:'350000000000500'})).status,303);
  assert.equal((await post(staff,'/repairs/setup/loan-devices',{csrf:mcsrf,phone:'TEST nope'})).status,403);
  const [[supplier]]=await db.query("SELECT id FROM tk2m_repair_suppliers WHERE name='TEST Repairer'");
  const [[supplier2]]=await db.query("SELECT id FROM tk2m_repair_suppliers WHERE name='TEST Cellbase Repairer'");
  const [[loan]]=await db.query('SELECT id FROM tk2m_loan_devices');

  // Staff books in: find the CRM customer, then save.
  res=await get(staff,'/repairs/new?find=0820000001');html=await res.text();assert.match(html,/TEST Alpha/);assert.match(html,/client=101/);
  res=await get(staff,'/repairs/new?client=101');html=await res.text();assert.match(html,/value="TEST Alpha"/);assert.match(html,/name="client_id" value="101"/);
  const csrf=csrfOf(html);
  assert.equal((await post(staff,'/repairs',{csrf:'0'.repeat(64),customer_name:'TEST Alpha',fault_description:'x'})).status,403);
  res=await post(staff,'/repairs',{csrf,customer_name:'TEST Alpha',fault_description:''});assert.equal(res.status,400);assert.match(await res.text(),/Describe the fault/);
  res=await post(staff,'/repairs',{csrf,client_id:'101',customer_name:'TEST Alpha',phone:'TEST phone',imei:'350000000000099',cell_nr:'0820000001',
   supplier_id:String(supplier.id),loan_device_id:String(loan.id),lock_code:'9911',fault_description:'TEST screen cracked',status:'booked_in'});
  assert.equal(res.status,303);assert.match(res.headers.get('location'),/^\/repairs\/1\?saved=1$/);
  res=await post(staff,'/repairs',{csrf,customer_name:'TEST Bravo',loan_device_id:String(loan.id),fault_description:'TEST battery'});
  assert.equal(res.status,400);assert.match(await res.text(),/already out on repair #1/);
  assert.equal((await post(staff,'/repairs',{csrf,customer_name:'TEST Bravo',cell_nr:'0820000002',fault_description:'TEST battery',status:'collected'})).status,400);

  // Repair page, history, unlock code kept out of history and print.
  res=await get(staff,'/repairs/1?saved=1');assert.equal(res.status,200);html=await res.text();
  assert.match(html,/Saved\./);assert.match(html,/Repair ticket created\./);assert.match(html,/TEST Repairer/);assert.match(html,/TEST Loan A05/);
  assert.match(html,/9911/,'unlock code behind Show');assert.match(html,/Cellbase #31/,'earlier Cellbase repair of the same IMEI');
  assert.match(html,/\/customers\/101\/360/);
  res=await get(staff,'/repairs/1/print');html=await res.text();assert.match(html,/Repair card #1/);assert.doesNotMatch(html,/9911/);assert.match(html,/Customer copy/);
  const rev1=revisionOf((await (await get(staff,'/repairs/1')).text()));

  // Status changes with optimistic revision.
  res=await post(staff,'/repairs/1/status',{csrf,revision:'99',status:'sent_away',supplier_id:String(supplier.id)});assert.equal(res.status,409);assert.match(await res.text(),/changed this repair a moment ago/);
  res=await post(staff,'/repairs/1/status',{csrf,revision:rev1,status:'booked_in',supplier_id:String(supplier.id),note:''});assert.equal(res.status,400);
  res=await post(staff,'/repairs/1/status',{csrf,revision:rev1,status:'sent_away',supplier_id:String(supplier2.id),note:'TEST quoted R450'});assert.equal(res.status,303);
  res=await post(staff,'/repairs/1/notes',{csrf,note:'TEST customer agreed'});assert.equal(res.status,303);
  res=await post(staff,'/repairs/1/notes',{csrf,note:'  '});assert.equal(res.status,400);

  // Edit: details and a new unlock code; the code never reaches the history.
  res=await get(staff,'/repairs/1/edit');html=await res.text();assert.match(html,/Saved\. Type a new one to replace it/);assert.doesNotMatch(html,/value="9911"/);
  const rev2=revisionOf(html);
  res=await post(staff,'/repairs/1/edit',{csrf,revision:rev2,client_id:'101',customer_name:'TEST Alpha',phone:'TEST phone X',imei:'350000000000099',cell_nr:'0820000001',
   supplier_id:String(supplier2.id),loan_device_id:String(loan.id),fault_description:'TEST screen cracked',lock_code:'2468'});
  assert.equal(res.status,303);
  // A repairer retired later stays on the repair.
  assert.equal((await post(manager,'/repairs/setup/suppliers/'+supplier2.id+'/active',{csrf:mcsrf,active:'0'})).status,303);
  res=await get(staff,'/repairs/1');html=await res.text();
  assert.match(html,/Status changed from Booked In to Sent Away\. Sent to TEST Cellbase Repairer\. TEST quoted R450/);
  assert.match(html,/TEST customer agreed/);assert.match(html,/Details changed: Phone, Unlock code\./);assert.match(html,/TEST Cellbase Repairer \(retired\)/);
  const [events]=await db.query('SELECT kind,note FROM tk2m_repair_events WHERE repair_id=1 ORDER BY id');
  assert.deepEqual(events.map(e=>e.kind),['created','status','note','edit']);
  assert.ok(events.every(e=>!/9911|2468/.test(e.note||'')),'unlock codes never in history');

  // The loan phone can't be retired while out.
  res=await post(manager,'/repairs/setup/loan-devices/'+loan.id+'/active',{csrf:mcsrf,active:'0'});assert.equal(res.status,400);assert.match(await res.text(),/still out on repair #1/);

  // Received, Completed, Collected: loan phone back, unlock code deleted.
  for(const status of ['received','completed','collected']){
   const rev=revisionOf((await (await get(staff,'/repairs/1')).text()));
   assert.equal((await post(staff,'/repairs/1/status',{csrf,revision:rev,status,supplier_id:''})).status,303);
  }
  const [[done]]=await db.query('SELECT status,lock_code,collected_at,loan_device_id FROM tk2m_repairs WHERE id=1');
  assert.equal(done.status,'collected');assert.equal(done.lock_code,null);assert.ok(done.collected_at);assert.equal(Number(done.loan_device_id),loan.id);
  res=await get(manager,'/repairs/setup');html=await res.text();assert.match(html,/Available/);
  res=await post(staff,'/repairs',{csrf,customer_name:'TEST Bravo',client_id:'102',cell_nr:'0820000002',loan_device_id:String(loan.id),fault_description:'TEST battery'});
  assert.equal(res.status,303,'loan phone free again after collection');

  // List: status tabs, counts, search.
  res=await get(staff,'/repairs');html=await res.text();assert.match(html,/TEST Bravo/);assert.doesNotMatch(html,/TEST phone X/,'collected repairs leave the open list');
  res=await get(staff,'/repairs?status=collected');html=await res.text();assert.match(html,/TEST phone X/);
  res=await get(staff,'/repairs?status=all&q=350000000000099');html=await res.text();assert.match(html,/TEST Alpha/);assert.doesNotMatch(html,/TEST Bravo/);
  res=await get(staff,'/repairs?status=all&q=0820000002');html=await res.text();assert.match(html,/TEST Bravo/);
  let counts=await svc.counts(db);
  assert.deepEqual([counts.booked_in,counts.sent_away,counts.received,counts.completed,counts.collected,counts.other,counts.all,counts.open,counts.cellbase],[2,1,0,1,2,1,7,4,5]);
  res=await get(staff,'/repairs?status=all&q=TEST Foxtrot');html=await res.text();assert.match(html,/Cancelled/,'other Cellbase statuses show under All');
  res=await get(owner,'/repairs/setup');assert.equal(res.status,200);

  // Old Cellbase repairs: read-only page, notes behind a fold, continue one that is not collected.
  assert.equal((await get(staff,'/repairs/cellbase/999')).status,404);
  res=await get(staff,'/repairs/cellbase/32');assert.equal(res.status,200);html=await res.text();
  assert.match(html,/Continue this repair in the CRM/);assert.match(html,/Notes and history from Cellbase/);assert.match(html,/\/customers\/102\/360/);
  res=await get(staff,'/repairs/cellbase/31');html=await res.text();assert.match(html,/finished in Cellbase/);assert.doesNotMatch(html,/Continue this repair/);
  res=await get(staff,'/repairs/cellbase/35');html=await res.text();assert.doesNotMatch(html,/Continue this repair/);
  res=await post(staff,'/repairs/cellbase/31/continue',{csrf});assert.equal(res.status,400);assert.match(await res.text(),/not collected yet/);
  assert.equal((await post(staff,'/repairs/cellbase/34/continue',{csrf:'0'.repeat(64)})).status,403);
  res=await post(staff,'/repairs/cellbase/34/continue',{csrf});assert.equal(res.status,303);assert.match(res.headers.get('location'),/^\/repairs\/3\?saved=1$/);
  res=await post(staff,'/repairs/cellbase/34/continue',{csrf});assert.equal(res.status,303);assert.match(res.headers.get('location'),/^\/repairs\/3\?saved=1$/,'continuing twice reuses the same repair');
  res=await get(staff,'/repairs/3');html=await res.text();assert.match(html,/Continued from Cellbase repair #34/);assert.match(html,/No fault recorded in Cellbase/);

  // Managers continue all open ones at once; the bulk skips completed and other statuses.
  res=await get(manager,'/repairs/setup');html=await res.text();assert.match(html,/Continue these 2 repairs here/);assert.match(html,/TEST Charlie/);assert.doesNotMatch(html,/TEST Echo/);
  assert.equal((await post(staff,'/repairs/setup/continue-cellbase',{csrf})).status,403);
  res=await post(manager,'/repairs/setup/continue-cellbase',{csrf:mcsrf});assert.equal(res.status,303);assert.match(res.headers.get('location'),/continued=2/);
  res=await post(manager,'/repairs/setup/continue-cellbase',{csrf:mcsrf});assert.equal(res.status,303);assert.match(res.headers.get('location'),/continued=0/);
  res=await get(manager,'/repairs/setup?continued=2');html=await res.text();assert.match(html,/2 open Cellbase repairs are now live repairs here/);assert.doesNotMatch(html,/Continue these/);
  const [links]=await db.query('SELECT repair_id,cb_repair_id FROM tk2m_repair_cellbase_links ORDER BY cb_repair_id');
  assert.deepEqual(links.map(l=>[Number(l.cb_repair_id),Number(l.repair_id)]),[[32,4],[33,5],[34,3]]);
  const [[charlie]]=await db.query("SELECT r.*,s.name supplier FROM tk2m_repairs r LEFT JOIN tk2m_repair_suppliers s ON s.id=r.supplier_id WHERE r.id=4");
  assert.equal(charlie.status,'booked_in');assert.equal(Number(charlie.client_id),102,'linked CRM customer carried over');assert.equal(charlie.supplier,'TEST New Repairer');
  assert.equal(charlie.imei,'350000000000032');assert.equal(charlie.lock_code,null);assert.equal(new Date(charlie.booked_at).getFullYear(),2026);
  const [[delta]]=await db.query('SELECT status FROM tk2m_repairs WHERE id=5');assert.equal(delta.status,'sent_away');
  const [allEvents]=await db.query('SELECT note FROM tk2m_repair_events');assert.ok(allEvents.every(e=>!/4321/.test(e.note||'')),'Cellbase notes not copied into history');
  res=await get(staff,'/repairs/cellbase/32');html=await res.text();assert.match(html,/continues in the CRM as/);assert.match(html,/\/repairs\/4/);assert.doesNotMatch(html,/Continue this repair/);
  res=await get(staff,'/repairs/4');html=await res.text();assert.match(html,/\/repairs\/cellbase\/32/);
  counts=await svc.counts(db);
  assert.deepEqual([counts.booked_in,counts.sent_away,counts.received,counts.completed,counts.collected,counts.other,counts.all,counts.open,counts.cellbase],[2,1,0,1,2,1,7,4,2]);
  res=await get(staff,'/repairs');html=await res.text();assert.equal((html.match(/data-rp-href="\/repairs\/cellbase\/3[234]"/g)||[]).length,0,'continued ones show once, as CRM repairs');
  // A continued repair moves on like any other.
  const rev4=revisionOf((await (await get(staff,'/repairs/4')).text()));
  assert.equal((await post(staff,'/repairs/4/status',{csrf,revision:rev4,status:'collected',supplier_id:''})).status,303);

  assert.equal(await crmSnapshot(),before,'CRM customers, staff and Cellbase history unchanged');
  console.log('TK2M_REPAIRS_BOOK_SEND_RECEIVE_COMPLETE_COLLECT_LOANS_HISTORY_PRESERVE_CRM_PASS');
 }finally{
  if(server)await new Promise(r=>server.close(r));
  if(db)await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${CRM};`).catch(()=>{});
  await admin.end();
 }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
