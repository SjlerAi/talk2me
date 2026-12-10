'use strict';
// Run only against the disposable CI MariaDB service; no production credentials.
const assert=require('node:assert/strict');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const path=require('node:path');
const svc=require('../src/services/temporary-johnny-reassignment');
const {PATH,createRouter}=require('../src/routes/temporary-johnny-reassignment');
const DB='tk2m_temp_johnny_qa';
const NOW=Date.parse('2026-12-10T15:00:00+02:00');
const owner={id:1,role:'owner'},staff={id:5,role:'staff'};
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI MariaDB only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true};
 const admin=await mysql.createConnection(cfg);
 let db,server;
 try{
  await admin.query('CREATE DATABASE '+DB+' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  db=mysql.createPool({...cfg,database:DB,connectionLimit:5});
  const [[identity]]=await db.query('SELECT DATABASE() db, VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await db.query(
  "CREATE TABLE staff_users(id INT PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20),is_active TINYINT,deleted_at DATETIME) ENGINE=InnoDB;"+
  "CREATE TABLE clients(id INT PRIMARY KEY,account_id INT,account_number VARCHAR(50),client_name VARCHAR(100),cell_number VARCHAR(30),customer_type VARCHAR(20),is_active TINYINT,next_upgrade_date DATE,line_status VARCHAR(20),KEY(account_id),KEY(account_number)) ENGINE=InnoDB;"+
  "CREATE TABLE customer_accounts(id INT PRIMARY KEY,account_number VARCHAR(50),account_number_normalised VARCHAR(50),display_name VARCHAR(100),assigned_staff_id INT,assigned_by INT,assignment_confirmed_at DATETIME) ENGINE=InnoDB;"+
  "CREATE TABLE client_assignments(id INT AUTO_INCREMENT PRIMARY KEY,client_id INT UNIQUE,account_number VARCHAR(50),assigned_staff_id INT,assigned_by INT,is_active TINYINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,KEY(account_number)) ENGINE=InnoDB;"+
  "CREATE TABLE data_change_requests(id INT PRIMARY KEY,client_id INT,record_id INT,account_number VARCHAR(50),request_type VARCHAR(40),status VARCHAR(40)) ENGINE=InnoDB;"+
  "CREATE TABLE fixed_accounts(id INT PRIMARY KEY,account_id INT,account_number VARCHAR(50),linked_mobile_account_number VARCHAR(50)) ENGINE=InnoDB;"+
  "CREATE TABLE tk2m_upgrade_worklist_items(id INT PRIMARY KEY,client_id INT,status VARCHAR(30)) ENGINE=InnoDB;"+
  "CREATE TABLE audit_log(id INT AUTO_INCREMENT PRIMARY KEY,staff_id INT,action_type VARCHAR(80),entity_type VARCHAR(80),entity_id INT,description VARCHAR(255),before_json TEXT,after_json TEXT) ENGINE=InnoDB;"+
  "CREATE VIEW crm_v_master_clients AS SELECT c.*,CONCAT('master:',c.account_id) master_customer_key,c.account_number master_account_number,'linked' master_link_state FROM clients c;"+
  "CREATE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL;"+
  "INSERT INTO staff_users VALUES(1,'Gerda','owner',1,NULL),(4,'Johnny','manager',1,NULL),(5,'Brabant','staff',1,NULL),(6,'Van Zyl','staff',1,NULL),(9,'Stephan Le Roux','owner',1,NULL),(14,'Test','staff',1,NULL),(15,'ChatGPT CRM Test','staff',1,NULL);"
  );
  const fixture=[
   [101,201,'QA-A','individual',4],[102,201,'QA-A','individual',4],
   [103,202,'QA-B','individual',4],[104,202,'QA-B','business',4],
   [105,203,'QA-C','unknown',4],[106,204,'QA-D','individual',4],[107,204,'QA-D','individual',6],
   [108,205,'QA-E','individual',4],[109,206,'QA-F','individual',4],
   [110,207,'QA-G','individual',4],[111,208,'QA-H','individual',4],
   [112,209,'QA-I','individual',4],[113,210,'QA-J','individual',4]
  ];
  for(const [id,account,ref,type,staff] of fixture){
   await db.execute("INSERT IGNORE INTO customer_accounts VALUES(?,?,?, ?,4,1,NULL)",[account,ref,ref,'Synthetic account '+account]);
   await db.execute("INSERT INTO clients VALUES(?,?,?,?,?,?,1,'2026-12-01','active')",[id,account,ref,'Synthetic line '+id,'000000'+id,type]);
   await db.execute("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1)",[id,ref,staff,1]);
  }
  await db.query("INSERT INTO data_change_requests VALUES(1,108,205,'QA-E','claim_client','pending_owner'); INSERT INTO fixed_accounts VALUES(1,206,'QA-FIXED','QA-F'); INSERT INTO tk2m_upgrade_worklist_items VALUES(1,110,'pending');");
  await db.query("UPDATE customer_accounts SET assigned_staff_id=6 WHERE id=208");
  const g=svc.groups(await svc.load(db));
  assert.deepEqual(g.filter(x=>x.eligible).map(x=>x.id).sort((a,b)=>a-b),[101,112,113]);
  assert.equal(g.find(x=>x.id===101).lines.length,2);
  assert.match(g.find(x=>x.id===103).reasons.join(' '),/Mixed/);
  assert.match(g.find(x=>x.id===106).reasons.join(' '),/Other staff/);
  assert.match(g.find(x=>x.id===108).reasons.join(' '),/Pending ownership/);
  assert.match(g.find(x=>x.id===109).reasons.join(' '),/fixed/);
  assert.match(g.find(x=>x.id===110).reasons.join(' '),/Open upgrade/);
  assert.match(g.find(x=>x.id===111).reasons.join(' '),/Account owner/);
  const before=(await db.query('SELECT id,account_id,customer_type,next_upgrade_date FROM clients ORDER BY id'))[0];
  const pending=p=>({actor:1,target:p.recipient.id,ids:p.ids,fingerprint:p.fingerprint,expires:NOW+600000});
  await assert.rejects(svc.preview(db,staff,[101],6,NOW),/restricted/);
  await assert.rejects(svc.preview(db,owner,[101],14,NOW),/eligible recipient/);
  await assert.rejects(svc.preview(db,owner,[101,103],6,NOW),/no longer eligible/);
  await assert.rejects(svc.preview(db,owner,[101],6,svc.CLOSE_AT),/restricted/);
  const stale=await svc.preview(db,owner,[112],6,NOW);
  await db.query("UPDATE clients SET customer_type='business' WHERE id=112");
  await assert.rejects(svc.apply(db,owner,pending(stale),NOW),/no longer eligible/);
  await db.query("UPDATE clients SET customer_type='individual' WHERE id=112");
  const rollback=await svc.preview(db,owner,[112,113],6,NOW);
  // Force failure on the second account audit, proving earlier writes rollback.
  await db.query("CREATE TRIGGER qa_reassignment_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW BEGIN IF NEW.entity_id=113 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic audit refusal'; END IF; END");
  await assert.rejects(svc.apply(db,owner,pending(rollback),NOW),/synthetic audit refusal/);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (112,113) AND assigned_staff_id=4 AND is_active=1"))[0][0].n),2);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM audit_log"))[0][0].n),0);
  await db.query('DROP TRIGGER qa_reassignment_audit_failure');
  // Actual route and EJS test: synthetic session endpoints only in this harness.
  const app=express();app.set('view engine','ejs');app.set('views',path.join(__dirname,'../views'));
  app.use(express.urlencoded({extended:true}));app.use(session({secret:'synthetic-qa-only',resave:false,saveUninitialized:false}));
  app.post('/qa-login/:who',(req,res)=>{req.session.user=req.params.who==='owner'?owner:staff;res.sendStatus(204)});
  app.use(createRouter({db,now:()=>NOW,requireAuth:(req,res,next)=>req.session.user?next():res.sendStatus(401)}));
  app.use((e,req,res,next)=>{console.error(e.message);res.status(500).send('Synthetic error')});
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const url='http://127.0.0.1:'+server.address().port;
  const login=async who=>(await fetch(url+'/qa-login/'+who,{method:'POST'})).headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(url+PATH)).status,401);
  const staffCookie=await login('staff');assert.equal((await fetch(url+PATH,{headers:{cookie:staffCookie}})).status,403);
  const cookie=await login('owner');
  const page=await fetch(url+PATH+'?mode=all',{headers:{cookie}});assert.equal(page.status,200);assert.match(page.headers.get('cache-control'),/no-store/);
  const html=await page.text();assert.match(html,/Johnny/);assert.match(html,/Synthetic line 101/);assert.doesNotMatch(html,/Synthetic line 104/);assert.doesNotMatch(html,/ChatGPT CRM Test/);
  const csrf=html.match(/name="csrf" value="([a-f0-9]{64})"/)[1];
  const post=(suffix,params)=>fetch(url+PATH+suffix,{method:'POST',redirect:'manual',headers:{cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params)});
  assert.equal((await post('/review',{csrf:'bad',target:'5',group:'101'})).status,403);
  const review=await post('/review',{csrf,target:'5',group:'101'});assert.equal(review.status,200);const reviewHtml=await review.text();assert.match(reviewHtml,/2 individual lines/);assert.match(reviewHtml,/Brabant/);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (101,102) AND assigned_staff_id=4 AND is_active=1"))[0][0].n),2);
  const key=reviewHtml.match(/name="key" value="([a-f0-9]{64})"/)[1];
  assert.equal((await post('/confirm',{csrf,key})).status,303);
  assert.equal((await post('/confirm',{csrf,key})).status,409);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (101,102) AND assigned_staff_id=5 AND is_active=1"))[0][0].n),2);
  assert.equal(Number((await db.query("SELECT assigned_staff_id FROM customer_accounts WHERE id=201"))[0][0].assigned_staff_id),5);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='temporary_johnny_individual_reassigned'"))[0][0].n),1);
  assert.equal(Number((await db.query("SELECT COUNT(*) n FROM client_assignments WHERE client_id NOT IN (101,102,107) AND assigned_staff_id=4 AND is_active=1"))[0][0].n),fixture.length-3);
  assert.deepEqual((await db.query('SELECT id,account_id,customer_type,next_upgrade_date FROM clients ORDER BY id'))[0],before);
  const remaining=svc.groups(await svc.load(db));assert.ok(!remaining.some(x=>x.id===101));
  console.log('TK2M_TEMP_JOHNNY_REAL_MARIADB_HTTP_TRANSACTION_PASS: roles, mixed accounts, conflicts, pending claims, fixed services, open worklists, expiry, stale review, atomic rollback, exact ownership and audit, replay, unchanged contracts');
 }finally{
  if(server)await new Promise(resolve=>server.close(resolve));if(db)await db.end();
  await admin.end();
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});