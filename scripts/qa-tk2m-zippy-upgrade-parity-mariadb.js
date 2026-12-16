'use strict';
// Isolated synthetic CI only: actual signed lookup and shared report snapshot.
// No production connection, actual credentials, or customer records.
const assert=require('node:assert/strict');
const mysql=require('mysql2/promise');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const express=require('express');
const report=require('../src/services/tk2m-upgrade-report');
const {projectUpgradeReport,readUpgradeReport}=require('../src/services/tk2m-zippy-upgrade-report');
const {signature}=require('../src/services/zippy-bridge-security');
const DB='tk2m_zippy_report_parity_qa';
const API='/api/integrations/zippy/lookup';
function inject(p,exports){const n=require.resolve(p);require.cache[n]={id:n,filename:n,loaded:true,exports};}
const ids=r=>r.groups.flatMap(g=>g.lines.map(l=>l.id)).sort((a,b)=>a-b);
const presented=r=>r.upgrades.map(l=>l.id).sort((a,b)=>a-b);
const plus=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
async function main(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true,namedPlaceholders:true};
 const admin=await mysql.createConnection(cfg);
 let created=false,pool,server,tmp;
 try{
  await admin.query('CREATE DATABASE '+DB+' DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');created=true;
  pool=mysql.createPool({...cfg,database:DB,connectionLimit:4});
  const [[identity]]=await pool.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await pool.query(
   "CREATE TABLE staff_users(id INT PRIMARY KEY,full_name VARCHAR(100),first_name VARCHAR(40),email VARCHAR(120),role VARCHAR(20),is_active TINYINT,deleted_at DATETIME NULL);"+
   "CREATE TABLE clients(id INT PRIMARY KEY,account_id INT,client_name VARCHAR(100),first_name VARCHAR(80),surname VARCHAR(80),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),account_number VARCHAR(30),package_name VARCHAR(100),handset VARCHAR(100),is_active TINYINT,lifecycle_status VARCHAR(30),line_status VARCHAR(30),last_upgrade_consultant VARCHAR(100),main_contact_name VARCHAR(100),main_contact_number VARCHAR(30),account_authority_status VARCHAR(30),email VARCHAR(120),previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,contract_term_months INT,fixture_link VARCHAR(40));"+
   "CREATE TABLE customer_accounts(id INT PRIMARY KEY,display_name VARCHAR(100),account_number VARCHAR(30));"+
   "CREATE TABLE client_assignments(id INT AUTO_INCREMENT PRIMARY KEY,client_id INT,account_number VARCHAR(30),assigned_staff_id INT,is_active TINYINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);"+
   "CREATE TABLE crm_master_runs(id INT PRIMARY KEY,state VARCHAR(30)); CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id INT);"+
   "CREATE TABLE crm_master_customers(run_id INT,customer_key VARCHAR(100),display_name VARCHAR(100),account_number VARCHAR(30),verification_state VARCHAR(30),crm_account_id INT);"+
   "CREATE VIEW crm_v_master_clients AS SELECT c.*,CONCAT('qa:',c.account_id) master_customer_key,c.fixture_link master_link_state,c.account_number master_account_number FROM clients c;"+
   "CREATE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM crm_v_master_clients WHERE is_active=1 AND lifecycle_status='client' AND line_status='active' AND fixture_link='linked' AND next_upgrade_date IS NOT NULL;"+
   "CREATE TABLE mobile_base_current(id INT PRIMARY KEY,account_code VARCHAR(30),account_code_core VARCHAR(30),account_name VARCHAR(100),first_name VARCHAR(100),surname VARCHAR(100),msisdn_original VARCHAR(30),msisdn_normalised VARCHAR(30),email_address VARCHAR(120),master_account_holder VARCHAR(1));"+
   "CREATE TABLE crm_v_master_service_register(mobile_base_id INT,master_customer_key VARCHAR(100),link_state VARCHAR(30));"+
   "INSERT INTO staff_users VALUES(1,'Synthetic Owner','Synthetic','gerda@talk-online.co.za','owner',1,NULL),(10,'Alex Example','Alex','alex@example.invalid','staff',1,NULL),(20,'Bea Example','Bea','bea@example.invalid','manager',1,NULL),(30,'Alex Other','Alex','other@example.invalid','staff',1,NULL),(99,'Former Consultant','Former','former@example.invalid','staff',0,NULL);"+
   "INSERT INTO crm_master_runs VALUES(1,'ready'); INSERT INTO crm_master_active VALUES(1,1);"+
   "INSERT INTO customer_accounts VALUES(1,'Synthetic Account','QA-A'),(2,'Synthetic Other','QA-B');"+
   "INSERT INTO crm_master_customers VALUES(1,'qa:1','Synthetic Account','QA-A','account_reference',1),(1,'qa:2','Synthetic Other','QA-B','account_reference',2);");
  const [[clock]]=await pool.query("SELECT "+report.REPORT_DAY_SQL+" today");
  const day=clock.today,month=day.slice(0,7),otherMonth=plus(day,100).slice(0,7);
  async function line(id,next,owner,opts={}){
   const a=opts.account||1,number=a===1?'QA-A':'QA-B';
   await pool.execute('INSERT INTO clients(id,account_id,account_number,client_name,cell_number,is_active,lifecycle_status,line_status,fixture_link,next_upgrade_date,upgrade_date,contract_term_months) VALUES(?,?,?,?,?,?,?,?,?,?,?,24)',[id,a,number,'Synthetic Line '+id,'070'+String(id).padStart(7,'0'),opts.active??1,'client',opts.status||'active',opts.link||'linked',next,opts.rawDate||next]);
   if(owner!=null)await pool.execute('INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(?,?,?,1)',[id,number,owner]);
  }
  for(let i=1;i<=125;i++)await line(i,day,i%2?10:20);
  await line(126,day,99,{account:2}); // inactive staff is unassigned in report
  await line(127,day,10,{active:0});
  await line(128,day,20,{status:'cancelled'});
  await line(129,day,20,{link:'needs_conflict_review'});
  await line(130,day,10,{status:'unknown'});
  await line(131,null,10,{rawDate:day}); // historical date fallback must not make actionable
  await line(132,plus(day,90),10);
  await line(133,plus(day,91),10);
  await line(134,otherMonth+'-01',20);
  const business=async()=>{const out=[];for(const t of ['clients','client_assignments','customer_accounts','staff_users','crm_master_active'])out.push((await pool.query('SELECT * FROM '+t+' ORDER BY 1'))[0]);return JSON.stringify(out)};
  const before=await business(),snap=await report.snapshot(pool),screen=report.buildReport(snap,{window:'month'});
  const data=await readUpgradeReport(pool,{month});
  assert.equal(data.total_available,screen.selected);assert.equal(data.account_groups,screen.groups.length);
  assert.equal(data.returned,120);assert.equal(data.truncated,true);assert.equal(data.count,screen.selected);
  assert.equal(data.staff_breakdown.reduce((n,x)=>n+x.clients,0),screen.selected);
  assert.ok(data.upgrades.every(r=>ids(screen).includes(r.id)));
  assert.ok(data.upgrades.every(r=>!([127,128,129,130,131].includes(r.id))));
  for(const l of data.upgrades){const row=screen.groups.flatMap(g=>g.lines).find(x=>x.id===l.id);assert.equal(l.assigned_staff_id,row.assigned_staff_id);assert.equal(l.next_upgrade_date,row.next_date);}
  for(const [staff,staff_id] of [['10','10'],['Bea','20'],['unassigned','unassigned']]){
   const expected=report.buildReport(snap,{window:'month',staff_id}),got=await readUpgradeReport(pool,{month,staff});
   assert.equal(got.total_available,expected.selected);assert.deepEqual(presented(got),ids(expected));
  }
  const future=report.buildReport(snap,{window:'future'}),f=await readUpgradeReport(pool,{window:'future'});
  assert.equal(f.total_available,future.selected);assert.deepEqual(presented(f),ids(future));assert.ok(f.upgrades.some(x=>x.id===132));assert.ok(!f.upgrades.some(x=>x.id===133));
  const other=await readUpgradeReport(pool,{month:otherMonth});assert.deepEqual(presented(other),ids(report.buildCalendarMonthReport(snap,otherMonth)));assert.ok(other.upgrades.some(x=>x.id===134));
  assert.throws(()=>projectUpgradeReport(snap,{staff:'Alex'}),/More than one/);
  assert.throws(()=>projectUpgradeReport(snap,{staff:'Former'}),/Choose a staff member/);
  assert.throws(()=>projectUpgradeReport(snap,{month:'2026-13'}),/valid calendar month/);
  assert.throws(()=>projectUpgradeReport(snap,{month,window:'future'}),/not both/);
  assert.throws(()=>projectUpgradeReport(snap,{window:'nonsense'}),/valid upgrade periods/);
  assert.equal(await business(),before);
  // Actual signed endpoint, not a stubbed lookup. All authorisation,
  // signature/replay and database reads are real. Unrelated write handlers
  // are disabled in the fixture; this test never calls those routes.
  tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tk2m-zippy-report-qa-'));
  const key=crypto.randomBytes(48).toString('hex'),keyFile=path.join(tmp,'fixture-key');
  fs.writeFileSync(keyFile,key,{mode:0o600});
  process.env.UAT_MODE='true';process.env.CRM_LIVE_MODE='true';process.env.ZIPPY_CRM_BRIDGE_KEY_FILE=keyFile;
  inject('../src/config/db',pool);
  inject('../src/services/cudo-natural-plan',{prepareNaturalCommand:()=>{throw Error('Not a lookup')}});
  inject('../src/services/cudo-natural-send',{sendNaturalCommand:()=>{throw Error('Not a lookup')}});
  inject('../src/routes/uat-work-widgets',{ensureSchema:()=>{throw Error('Not a lookup')}});
  const app=express();app.use(express.json());app.use(require('../src/routes/zippy-integration'));
  server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const url='http://127.0.0.1:'+server.address().port+API;
  async function call(payload,{nonce=crypto.randomBytes(16).toString('hex'),timestamp=String(Date.now()),signed=true}={}){
   const sig=signed?signature({timestamp,nonce,path:API,payload},key):'0'.repeat(64);
   const r=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-zippy-time':timestamp,'x-zippy-nonce':nonce,'x-zippy-signature':sig},body:JSON.stringify(payload)});
   return {status:r.status,body:await r.json()};
  }
  const input={actorEmail:'gerda@talk-online.co.za',intent:'upgrades',month,staff:'10'};
  const nonce=crypto.randomBytes(16).toString('hex'),first=await call(input,{nonce});
  assert.equal(first.status,200);assert.equal(first.body.total_available,report.buildReport(snap,{window:'month',staff_id:'10'}).selected);
  assert.equal((await call(input,{nonce})).status,409);
  assert.equal((await call(input,{signed:false})).status,401);
  assert.equal((await call(input,{timestamp:String(Date.now()-180000)})).status,401);
  assert.equal((await call({...input,actorEmail:'alex@example.invalid'})).status,403);
  assert.equal((await call({...input,staff:'Alex'})).status,400);
  assert.equal((await call({...input,month:'2026-99'})).status,400);
  assert.equal(await business(),before);
  // A fresh authoritative report reflects a CRM edit, not cached data.
  await pool.execute('UPDATE client_assignments SET assigned_staff_id=20 WHERE client_id=1');
  const fresh=await call(input),freshScreen=report.buildReport(await report.snapshot(pool),{window:'month',staff_id:'10'});
  assert.equal(fresh.status,200);assert.equal(fresh.body.total_available,freshScreen.selected);assert.equal(fresh.body.total_available,first.body.total_available-1);
  await pool.execute('UPDATE client_assignments SET assigned_staff_id=10 WHERE client_id=1');
  // Restoring the synthetic recipient does not touch production. Compare
  // business tables before/after the read-only lookup and auth operations.
  assert.equal(await business(),before);
  await pool.query("UPDATE crm_master_runs SET state='not_ready'");
  const unavailable=await call(input);assert.equal(unavailable.status,503);assert.equal(unavailable.body.ok,false);
  console.log('TK2M_ZIPPY_UPGRADE_PARITY_MARIADB_PASS: actual shared report and signed route, exact staff/date/eligibility, uncapped totals, bounded details, replay and owner denial, fresh reads, fail closed and unchanged business tables');
 }finally{
  if(server)await new Promise(r=>server.close(r));
  if(tmp)fs.rmSync(tmp,{recursive:true,force:true});
  if(pool)await pool.end();
  if(created)await admin.query('DROP DATABASE '+DB);
  await admin.end();
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
