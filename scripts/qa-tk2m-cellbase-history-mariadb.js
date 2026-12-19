'use strict';
// Cellbase history: exact 046 tables, the real import/linking service, the
// real routes and EJS screens against a disposable MariaDB. Synthetic records
// only; no production access.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const secret='synthetic-ci-only-not-a-production-secret';
const CRM='tk2m_cellbase_history_qa',SRC='tk2m_cellbase_source_qa';
const users={owner:{id:1,role:'owner',full_name:'Synthetic Owner'},manager:{id:2,role:'manager',full_name:'Synthetic Manager'},staff:{id:3,role:'staff',full_name:'Synthetic Staff'}};
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');

async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!==secret||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI database only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:secret,multipleStatements:true};
 const admin=await mysql.createConnection(cfg);let db,server;
 try{
  await admin.query(`DROP DATABASE IF EXISTS ${CRM};DROP DATABASE IF EXISTS ${SRC};CREATE DATABASE ${CRM} CHARACTER SET latin1 COLLATE latin1_swedish_ci;CREATE DATABASE ${SRC} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  await admin.query('USE '+SRC+';'+read('scripts/fixtures/cellbase-source-schema.sql'));
  db=mysql.createPool({...cfg,database:CRM,connectionLimit:5,charset:'utf8mb4'});
  await db.query(
   "CREATE TABLE staff_users(id INT PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20)) ENGINE=InnoDB;"+
   "CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(100),display_name VARCHAR(100)) ENGINE=InnoDB;"+
   "CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(80),first_name VARCHAR(80),surname VARCHAR(80),company_name VARCHAR(120),client_name VARCHAR(160),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),id_number VARCHAR(30),is_active TINYINT,updated_at DATETIME) ENGINE=InnoDB;"+
   "CREATE TABLE client_assignments(id INT PRIMARY KEY,client_id INT,assigned_staff_id INT,is_active TINYINT) ENGINE=InnoDB;"+
   "CREATE TABLE audit_log(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT UNSIGNED,action_type VARCHAR(80),entity_type VARCHAR(80),entity_id BIGINT UNSIGNED,description TEXT,before_json LONGTEXT,after_json LONGTEXT,ip_address VARCHAR(64),user_agent VARCHAR(255),created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;"+
   "INSERT INTO staff_users VALUES(1,'Synthetic Owner','owner'),(2,'Synthetic Manager','manager'),(3,'Synthetic Staff','staff');"+
   "INSERT INTO customer_accounts VALUES(201,'QA-201','Synthetic Alpha'),(202,'QA-202','Synthetic Different'),(203,'QA-203','Synthetic Shared One'),(204,'QA-204','Synthetic Shared Two'),(205,'QA-205','Synthetic Echo');"+
   "INSERT INTO clients VALUES"+
   "(101,201,'QA-201','Test','Alpha',NULL,'Test Alpha','0820000001','27820000001',NULL,1,'2026-12-01 10:00:00'),"+
   "(102,202,'QA-202','Test','Different',NULL,'Test Different','0820000002','27820000002',NULL,1,'2026-12-01 10:00:00'),"+
   "(103,203,'QA-203','Test','Shared',NULL,'Test Shared','0820000003','27820000003',NULL,1,'2026-12-01 10:00:00'),"+
   "(104,204,'QA-204','Test','Shared',NULL,'Test Shared Two','0820000003','27820000003',NULL,1,'2026-12-01 10:00:00'),"+
   "(105,205,'QA-205','Test','Echo',NULL,'Test Echo','0820000005','27820000005','8001015009087',1,'2026-12-01 10:00:00'),"+
   "(106,201,'QA-201','Test','Alpha',NULL,'Test Alpha second line','0820000006','27820000006',NULL,1,'2026-12-01 10:00:00');"+
   "INSERT INTO client_assignments VALUES(1,101,3,1),(2,102,3,1);"+
   "CREATE TABLE mobile_events(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED NULL,account_id BIGINT UNSIGNED NULL,imei VARCHAR(120) NULL) ENGINE=InnoDB;");
  await db.query('USE '+SRC);
  await db.query(
   "INSERT INTO customers(cellbase_id,name,surname,cell,cell_normalised,id_nr,status) VALUES"+
   "(1,'Test','Alpha','082 000 0001','0820000001',NULL,'active'),"+
   "(2,'Test','Bravo','0820000002','0820000002',NULL,'active'),"+
   "(3,'Test','Shared','0820000003','0820000003',NULL,'active'),"+
   "(4,'Test','Echo-Other',NULL,NULL,'8001015009087','active'),"+
   "(5,'Test','Nophone',NULL,NULL,NULL,'active'),"+
   "(6,'Test','Nomatch','0829999999','0829999999',NULL,'active');"+
   "INSERT INTO imeis(cellbase_id,sale_date,invoice_nr,device_description,imei,is_imei,price,msisdn,customer_name,msisdn_normalised,deal_sheet_number,stock_code) VALUES"+
   "(11,'2025-01-02','INV-QA-1','Synthetic phone A','350000000000011',1,1000.00,'0820000001','Test Alpha','0820000001','DS-QA-1','SC-1'),"+
   "(12,'2025-01-02','INV-QA-1','Synthetic phone B','350000000000012',1,1200.00,NULL,NULL,NULL,NULL,'SC-2'),"+
   "(13,'2025-02-03','INV-QA-2','Synthetic phone C','350000000000013',1,900.00,'0829999999','Test Nomatch','0829999999','DS-QA-3','SC-3');"+
   "INSERT INTO invoices(cellbase_id,invoice_nr,invoice_date,total_excl,line_count,status) VALUES(21,'INV-QA-1','2025-01-01',2200.00,2,'complete'),(22,'INV-QA-2','2025-02-01',900.00,1,'complete');"+
   "INSERT INTO invoice_lines VALUES(21,1,'Synthetic phone A','SC-1','350000000000011',1,1000.00),(21,2,'Synthetic phone B','SC-2','350000000000012',1,1200.00),(22,1,'Synthetic phone C','SC-3','350000000000013',1,900.00);"+
   "INSERT INTO repairs(cellbase_id,customer_id,customer_name,phone,imei,cell_nr,cell_normalised,fault_description,ticket_status,date_booked) VALUES(31,1,'Test Alpha','Synthetic phone A','350000000000011','0820000001','0820000001','Synthetic cracked screen','Booked','2025-03-01 09:00:00');"+
   "INSERT INTO orders(cellbase_id,customer_id,customer_name,product_code,device_description,cell_nr,cell_normalised,status,created_at) VALUES(41,1,'Test Alpha','SC-9','Synthetic phone Z','0820000001','0820000001','Pending','2025-04-01 10:00:00'),(42,NULL,'Test Nomatch','SC-8','Synthetic phone Y','0829999999','0829999999','Delivered','2025-04-02 10:00:00');"+
   "INSERT INTO devices(row_no,product_code,manufacturer,model,status) VALUES(1,'SC-1','Synthetic','Phone A','Active'),(2,'SC-2','Synthetic','Phone B','Discontinued');"+
   "INSERT INTO unresolved_claims(cellbase_id,imei,customer,phone,deal_sheet,reason) VALUES(51,'350000000000011','Test Alpha','0820000001','DS-QA-1','Synthetic claim reason');");
  await db.query('USE '+CRM);
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,CRM);assert.match(identity.version,/MariaDB/i);

  const migration=read('migrations/046_cellbase_history.sql');
  const plan=JSON.parse(read('migrations/plan.json'));
  const m=plan.migrations.find(x=>x.id==='046_cellbase_history');
  assert.equal(crypto.createHash('sha256').update(migration).digest('hex'),m.sha256);
  await db.query(migration);
  const [[tables]]=await db.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE 'tk2m_cb%' AND ENGINE='InnoDB'");
  assert.equal(Number(tables.n),10);

  process.env.CELLBASE_SOURCE_DB=SRC;
  const dbPath=require.resolve('../src/config/db');require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};
  const svc=require('../src/services/tk2m-cellbase-history');
  const crmSnapshot=async()=>JSON.stringify(await Promise.all(['clients','customer_accounts','client_assignments','staff_users'].map(async t=>(await db.query('SELECT * FROM '+t+' ORDER BY id'))[0])));
  const before=await crmSnapshot();

  // Pure rules.
  assert.equal(svc.phone9Of('+27 82 000 0001'),'820000001');
  assert.equal(svc.phone9Of('12345'),null);
  assert.equal(svc.namesAgree({surname:'Alpha'},{surname:'ALPHA',client_name:''}),true);
  assert.equal(svc.namesAgree({surname:'Bravo'},{surname:'Different',client_name:'Test Different'}),false);
  assert.throws(()=>{process.env.CELLBASE_SOURCE_DB='bad;name';svc.sourceSchema();});process.env.CELLBASE_SOURCE_DB=SRC;

  const p1=await svc.preview(db);
  assert.equal(p1.source.tk2m_cb_customers,6);assert.equal(p1.source.tk2m_cb_imeis,3);assert.equal(p1.target.tk2m_cb_customers,0);
  await assert.rejects(svc.runImport(db,{actor:users.manager,expectedFingerprint:p1.fingerprint}),/Only an Owner/);
  await assert.rejects(svc.runImport(db,{actor:users.owner,expectedFingerprint:'0'.repeat(64)}),/changed since/);
  const [[none]]=await db.query('SELECT (SELECT COUNT(*) FROM tk2m_cb_customers)+(SELECT COUNT(*) FROM tk2m_cb_import_runs)+(SELECT COUNT(*) FROM audit_log) n');
  assert.equal(Number(none.n),0);

  const r1=await svc.runImport(db,{actor:users.owner,expectedFingerprint:p1.fingerprint,ip:'127.0.0.1',userAgent:'qa'});
  for(const spec of svc.TABLES)assert.equal(r1.after[spec.target],r1.source[spec.target],spec.target);
  assert.deepEqual(r1.links,{auto:2,review:2});
  assert.equal(await crmSnapshot(),before,'existing CRM rows must not change');
  const [links]=await db.query('SELECT cb_customer_id,account_id,client_id,match_method,match_state,candidates_json FROM tk2m_cb_customer_links ORDER BY cb_customer_id');
  assert.deepEqual(links.map(l=>[l.cb_customer_id,l.match_state,l.match_method,l.account_id==null?null:Number(l.account_id),l.client_id==null?null:Number(l.client_id)]),
   [[1,'auto','phone_surname',201,101],[2,'review','phone_name_differs',null,null],[3,'review','phone_multiple',null,null],[4,'auto','id_number',205,105]]);
  assert.deepEqual(JSON.parse(links[2].candidates_json),[203,204]);
  const [[imei]]=await db.query("SELECT phone9 FROM tk2m_cb_imeis WHERE cellbase_id=11");assert.equal(imei.phone9,'820000001');
  const [[aud]]=await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='cellbase_history_import' AND staff_id=1");assert.equal(Number(aud.n),1);

  // Decisions: staff refused, wrong account refused, manager confirms, owner rejects.
  const reviewId=async cid=>Number((await db.query('SELECT id FROM tk2m_cb_customer_links WHERE cb_customer_id=?',[cid]))[0][0].id);
  await assert.rejects(svc.decide(db,{actor:users.staff,linkId:await reviewId(2),action:'confirm',accountId:202}),/Owner or manager/);
  await assert.rejects(svc.decide(db,{actor:users.manager,linkId:await reviewId(2),action:'confirm',accountId:201}),/suggested/);
  const d1=await svc.decide(db,{actor:users.manager,linkId:await reviewId(2),action:'confirm',accountId:202,note:'Same person, new surname'});
  assert.deepEqual([d1.state,d1.account,d1.client],['confirmed',202,102]);
  await assert.rejects(svc.decide(db,{actor:users.manager,linkId:await reviewId(2),action:'reject'}),/already decided/);
  await svc.decide(db,{actor:users.owner,linkId:await reviewId(3),action:'reject'});
  assert.equal(await crmSnapshot(),before);

  // Catch-up: Cellbase changes, the import refreshes and adds; manual decisions stay.
  await db.query(`UPDATE ${SRC}.customers SET name='Testa' WHERE cellbase_id=1`);
  await db.query(`INSERT INTO ${SRC}.customers(cellbase_id,name,surname,cell,cell_normalised,status) VALUES(7,'Test','Alpha','0820000006','0820000006','active')`);
  await db.query(`INSERT INTO ${SRC}.imeis(cellbase_id,imei,is_imei,msisdn,msisdn_normalised) VALUES(14,'350000000000014',1,'0820000006','0820000006')`);
  const p2=await svc.preview(db);assert.notEqual(p2.fingerprint,p1.fingerprint);
  const r2=await svc.runImport(db,{actor:users.owner,expectedFingerprint:p2.fingerprint});
  assert.equal(r2.after.tk2m_cb_customers,7);assert.equal(r2.after.tk2m_cb_imeis,4);
  assert.deepEqual(r2.links,{auto:3,confirmed:1,rejected:1});
  const [[c1]]=await db.query('SELECT name FROM tk2m_cb_customers WHERE cellbase_id=1');assert.equal(c1.name,'Testa');
  const [[l7]]=await db.query('SELECT account_id,client_id FROM tk2m_cb_customer_links WHERE cb_customer_id=7');assert.deepEqual([Number(l7.account_id),Number(l7.client_id)],[201,106]);
  // Running twice with no Cellbase change changes nothing.
  const p3=await svc.preview(db);const r3=await svc.runImport(db,{actor:users.owner,expectedFingerprint:p3.fingerprint});
  assert.deepEqual(r3.after,r2.after);assert.deepEqual(r3.links,r2.links);
  assert.equal(await crmSnapshot(),before);

  // IMEI confirmation: the same number and the same device on exactly one of
  // the accounts that number points to links automatically; anything else stays.
  await db.query(`INSERT INTO ${SRC}.customers(cellbase_id,name,surname,cell,cell_normalised,status) VALUES`+
   "(8,'Someone','Else','0820000002','0820000002','active'),(9,'Another','Person','0820000003','0820000003','active'),(10,'Third','Person','0820000005','0820000005','active')");
  await db.query(`INSERT INTO ${SRC}.imeis(cellbase_id,imei,is_imei,msisdn,msisdn_normalised) VALUES`+
   "(15,'350000000000015',1,'0820000002','0820000002'),(16,'350000000000016',1,'0820000003','0820000003'),(17,'350000000000017',1,'0820000005','0820000005')");
  const p4=await svc.preview(db);const r4=await svc.runImport(db,{actor:users.owner,expectedFingerprint:p4.fingerprint});
  assert.deepEqual(r4.links,{auto:3,confirmed:1,rejected:1,review:3},'no IMEI evidence yet');
  await db.query("INSERT INTO mobile_events(client_id,account_id,imei) VALUES(102,202,'350000000000015'),(104,204,'35 0000 0000 00016'),(101,201,'350000000000017'),(NULL,NULL,'350000000000017')");
  process.env.CELLBASE_SOURCE_DB='tk2m_cellbase_absent_qa';
  await assert.rejects(svc.refreshLinks(db,{actor:users.manager}),/Only an Owner/);
  const rl=await svc.refreshLinks(db,{actor:users.owner,ip:'127.0.0.1',userAgent:'qa'});
  process.env.CELLBASE_SOURCE_DB=SRC;
  assert.deepEqual(rl.beforeLinks,r4.links);assert.deepEqual(rl.links,{auto:5,confirmed:1,rejected:1,review:1});
  const [imeiLinks]=await db.query('SELECT cb_customer_id,match_state,match_method,account_id,client_id FROM tk2m_cb_customer_links WHERE cb_customer_id IN (8,9,10) ORDER BY cb_customer_id');
  assert.deepEqual(imeiLinks.map(l=>[l.cb_customer_id,l.match_state,l.match_method,l.account_id==null?null:Number(l.account_id),l.client_id==null?null:Number(l.client_id)]),
   [[8,'auto','phone_imei',202,102],[9,'auto','phone_imei',204,104],[10,'review','phone_name_differs',null,null]],'IMEI on an account the number does not point to stays for a person');
  const [[relAud]]=await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='cellbase_links_refresh' AND staff_id=1");assert.equal(Number(relAud.n),1);
  const [[lastImport]]=await db.query("SELECT COUNT(*) n FROM tk2m_cb_import_runs WHERE source_schema='crm-copy' AND status='completed'");assert.equal(Number(lastImport.n),1);
  assert.equal(await crmSnapshot(),before);

  // Lookups.
  const byImei=await svc.search(db,'350000000000011');
  assert.equal(byImei.imeis.length,1);assert.equal(byImei.repairs.length,1);assert.equal(byImei.claims.length,1);assert.equal(byImei.invoices.length,1);
  const byPhone=await svc.search(db,'082 000 0001');
  assert.equal(byPhone.customers.length,1);assert.equal(byPhone.customers[0].link.match_state,'auto');assert.equal(byPhone.orders.length,1);
  const byName=await svc.search(db,'Nomatch');assert.equal(byName.customers.length,1);assert.equal(byName.customers[0].link,null);
  const byInvoice=await svc.search(db,'INV-QA-1');assert.equal(byInvoice.invoices.length,1);assert.equal(byInvoice.imeis.length,2);
  assert.equal((await svc.search(db,'ab')).customers.length,0);
  assert.equal((await svc.search(db,"x%' OR 1=1 -- ")).customers.length,0);
  const hist=await svc.customerHistory(db,1);
  assert.equal(hist.imeis.length,1);assert.equal(hist.repairs.length,1);assert.equal(hist.orders.length,1);assert.equal(hist.claims.length,1);
  const acct=await svc.accountHistory(db,101);
  assert.deepEqual(acct.customers.map(c=>c.cellbase_id).sort(),[1,7]);assert.equal(acct.imeis.length,2);assert.equal(acct.repairs.length,1);
  assert.equal(await svc.customerHistory(db,'abc'),null);
  const queue=await svc.reviewQueue(db);assert.equal(queue.total,1);assert.equal(Number(queue.rows[0].cb_customer_id),10);assert.deepEqual(queue.rows[0].candidates.map(a=>Number(a.id)),[205]);

  // Real routes and screens.
  const auth=require('../src/middleware/auth');
  const app=express();app.set('view engine','ejs');app.set('views',path.join(__dirname,'../views'));
  app.use(express.urlencoded({extended:true}));app.use(session({secret:'synthetic-session-only',resave:false,saveUninitialized:false}));
  app.use((req,res,next)=>{res.locals.basePath='';next();});
  app.post('/qa-login/:role',(req,res)=>{req.session.user=users[req.params.role];req.session.loginDate=auth.businessDate();res.sendStatus(204);});
  app.use(require('../src/routes/tk2m-cellbase-history'));
  app.use((e,req,res,next)=>{console.error(e);res.sendStatus(500);});
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const url='http://127.0.0.1:'+server.address().port;
  const login=async role=>(await fetch(url+'/qa-login/'+role,{method:'POST'})).headers.get('set-cookie').split(';')[0];
  const get=(cookie,p)=>fetch(url+p,{redirect:'manual',headers:cookie?{cookie}:{}});
  const post=(cookie,p,body)=>fetch(url+p,{method:'POST',redirect:'manual',headers:{cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body)});
  const owner=await login('owner'),manager=await login('manager'),staff=await login('staff');
  assert.equal((await get(null,'/cellbase')).status,302);
  let res=await get(staff,'/cellbase?q=350000000000011');assert.equal(res.status,200);
  let html=await res.text();assert.match(html,/Synthetic cracked screen/);assert.match(html,/INV-QA-1/);
  // Same stand-alone portal design as Data Review, never the legacy CRM layout.
  assert.match(html,/class="review-header"/);assert.match(html,/tk2m-review\.css/);assert.doesNotMatch(html,/command-body/);
  assert.equal(res.headers.get('cache-control'),'private, no-store, max-age=0');
  res=await get(staff,'/cellbase/customer/1');assert.equal(res.status,200);assert.match(await res.text(),/Linked automatically/);
  res=await get(staff,'/cellbase/client/101');assert.equal(res.status,200);assert.match(await res.text(),/350000000000014/);
  assert.equal((await get(staff,'/cellbase/customer/999')).status,404);
  assert.equal((await get(staff,'/cellbase/admin')).status,403);
  res=await get(manager,'/cellbase/admin');assert.equal(res.status,200);html=await res.text();
  assert.match(html,/Only an Owner can run the import/);assert.doesNotMatch(html,/Run the Cellbase import/);assert.match(html,/class="review-header"/);assert.doesNotMatch(html,/command-body/);
  res=await get(owner,'/cellbase/admin');html=await res.text();assert.match(html,/Run the Cellbase import/);
  const csrf=html.match(/name="csrf" value="([a-f0-9]{64})"/)[1];const fp=html.match(/name="fingerprint" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post(manager,'/cellbase/admin/import',{csrf,fingerprint:fp,confirm:'yes'})).status,403);
  assert.equal((await post(owner,'/cellbase/admin/import',{csrf:'0'.repeat(64),fingerprint:fp,confirm:'yes'})).status,403);
  assert.equal((await post(owner,'/cellbase/admin/import',{csrf,fingerprint:fp})).status,400);
  res=await post(owner,'/cellbase/admin/import',{csrf,fingerprint:fp,confirm:'yes'});assert.equal(res.status,200);assert.match(await res.text(),/Import finished/);
  assert.equal((await post(manager,'/cellbase/admin/relink',{csrf})).status,403);
  assert.equal((await post(owner,'/cellbase/admin/relink',{csrf:'0'.repeat(64)})).status,403);
  res=await post(owner,'/cellbase/admin/relink',{csrf});assert.equal(res.status,200);html=await res.text();
  assert.match(html,/Matches re-checked\. Linked customers: 6 \(was 6\)\. Still to check: 1\./);
  const [[runs]]=await db.query("SELECT COUNT(*) n FROM tk2m_cb_import_runs WHERE status='completed'");assert.equal(Number(runs.n),7);
  // Between imports the CRM login cannot read the Cellbase copy. The admin
  // page must still load, show the CRM copy and last-import counts, keep the
  // review queue usable and offer no import.
  process.env.CELLBASE_SOURCE_DB='tk2m_cellbase_absent_qa';
  for(const who of [owner,manager]){
   res=await get(who,'/cellbase/admin');assert.equal(res.status,200);html=await res.text();
   assert.match(html,/The import is switched off/);assert.doesNotMatch(html,/Run the Cellbase import/);
   assert.match(html,/at last import/);assert.match(html,/Possible matches to check/);
  }
  const offPreview=await svc.preview(db);assert.equal(offPreview.sourceAvailable,false);assert.equal(offPreview.fingerprint,'');
  assert.ok(offPreview.target.tk2m_cb_imeis>0,'CRM copy counts still shown');
  await assert.rejects(svc.runImport(db,{actor:users.owner,expectedFingerprint:fp}),'no import without the source');
  process.env.CELLBASE_SOURCE_DB=SRC;
  assert.equal(await crmSnapshot(),before);
  console.log('TK2M_CELLBASE_HISTORY_IMPORT_LINKS_LOOKUPS_ROUTES_PRESERVE_CRM_PASS');
 }finally{
  if(server)await new Promise(r=>server.close(r));
  if(db)await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${CRM};DROP DATABASE IF EXISTS ${SRC};`).catch(()=>{});
  await admin.end();
 }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
