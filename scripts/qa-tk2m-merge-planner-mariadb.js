'use strict';
// Exact production proposal schema; actual route, authorization, case loader,
// planner and EJS against disposable MariaDB. No production access.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const DB='tk2m_merge_proposals_qa';
const secret='synthetic-ci-only-not-a-production-secret';
const users={owner:{id:1,role:'owner',full_name:'Synthetic Owner'},manager:{id:2,role:'manager',full_name:'Synthetic Manager'},staff:{id:3,role:'staff',full_name:'Synthetic Staff'},other:{id:4,role:'staff',full_name:'Unrelated Staff'},admin:{id:5,role:'admin',full_name:'Synthetic Admin'}};
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!==secret||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI database only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:secret,multipleStatements:true};
 const admin=await mysql.createConnection(cfg);let db,server;
 try{
  await admin.query('CREATE DATABASE '+DB+' CHARACTER SET latin1 COLLATE latin1_swedish_ci');
  db=mysql.createPool({...cfg,database:DB,connectionLimit:5,charset:'utf8mb4'});
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await db.query(
    "CREATE TABLE clients(id INT PRIMARY KEY,account_id INT,account_number VARCHAR(80),first_name VARCHAR(80),surname VARCHAR(80),company_name VARCHAR(80),client_name VARCHAR(100),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),alt_number VARCHAR(30),email VARCHAR(120),city_town VARCHAR(80),id_number VARCHAR(40),customer_type VARCHAR(20),birthday DATE,main_contact_name VARCHAR(80),main_contact_number VARCHAR(30),notes TEXT,package_name VARCHAR(80),line_status VARCHAR(20),previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,is_active TINYINT,updated_at DATETIME) ENGINE=InnoDB;"+
    "CREATE TABLE client_assignments(id INT PRIMARY KEY,client_id INT,assigned_staff_id INT,is_active TINYINT) ENGINE=InnoDB;"+
    "CREATE TABLE staff_users(id INT PRIMARY KEY,full_name VARCHAR(100)) ENGINE=InnoDB;"+
    "CREATE TABLE mobile_base_current(id INT PRIMARY KEY,client_id INT,account_id INT,msisdn_normalised VARCHAR(30),last_upgrade_date DATE,eligible_upgrade_date DATE,contract_status VARCHAR(20),updated_at DATETIME) ENGINE=InnoDB;"+
    "CREATE TABLE temporary_duplicate_triage(id INT PRIMARY KEY,status VARCHAR(30),case_type VARCHAR(30),case_key VARCHAR(80),phone_normalised VARCHAR(30),client_ids_json TEXT,reason_codes_json TEXT,source_hash CHAR(64),review_notes TEXT,updated_at DATETIME);"+
    "CREATE TABLE monthly_import_matches(id INT PRIMARY KEY,import_row_id INT,classification VARCHAR(30),review_status VARCHAR(30),match_domain VARCHAR(30),match_reason TEXT,proposed_client_id INT,proposed_account_id INT,updated_at DATETIME);"+
    "CREATE TABLE monthly_import_rows(id INT PRIMARY KEY,row_fingerprint CHAR(64),source_row_number INT,batch_id INT,customer_name VARCHAR(100),phone_normalised VARCHAR(30),phone_original VARCHAR(30),account_number VARCHAR(80),warning_text TEXT);"+
    "INSERT INTO staff_users VALUES(1,'Synthetic Owner'),(2,'Synthetic Manager'),(3,'Synthetic Staff'),(4,'Unrelated Staff'),(5,'Synthetic Admin');"+
    "INSERT INTO clients(id,account_id,account_number,first_name,surname,client_name,cell_number,cell_number_normalised,email,customer_type,birthday,package_name,line_status,previous_upgrade_date,next_upgrade_date,upgrade_date,is_active,updated_at) VALUES"+
    "(101,201,'QA-A','Synthetic','A','Synthetic A','0800000001','27800000001','a@example.invalid','individual','1980-01-01','QA package 1','active','2024-12-01','2026-12-01','2024-12-01',1,'2026-12-10 10:00:00'),"+
    "(102,201,'QA-A','Synthetic','B','Synthetic B','0800000001','27800000001','b@example.invalid','individual','1981-01-01','QA package 2','active','2025-12-01','2027-12-01','2025-12-01',1,'2026-12-10 10:00:00');"+
    "INSERT INTO client_assignments VALUES(1,101,3,1),(2,102,3,1);");
  for(let i=0;i<10;i++)await db.execute("INSERT INTO mobile_base_current VALUES(?,?,201,?, '2025-01-01',?,'active','2026-12-10 10:00:00')",[300+i,i%2?102:101,'278000001'+String(i).padStart(2,'0'),'2027-01-'+String(i+1).padStart(2,'0')]);
  const migration=fs.readFileSync(path.join(__dirname,'../migrations/042_merge_proposal_storage.sql'),'utf8');
  const plan=JSON.parse(fs.readFileSync(path.join(__dirname,'../migrations/plan.json'),'utf8'));
  const m=plan.migrations.find(x=>x.id==='042_merge_proposal_storage');
  assert.equal(crypto.createHash('sha256').update(migration).digest('hex'),m.sha256);
  await db.query(migration);
  const dbPath=require.resolve('../src/config/db');require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};
  const cases=require('../src/services/tk2m-review-cases'),svc=require('../src/services/tk2m-merge-planner'),auth=require('../src/middleware/auth');
  const all=await cases.loadCases(users.owner);assert.equal(all.length,1);
  const item=all[0],urlPath='/data-review/case/'+item.id+'/merge';
  const data=await svc.candidatesForCase(item,users.staff);assert.equal(data.lines.length,10);
  const app=express();app.set('view engine','ejs');app.set('views',path.join(__dirname,'../views'));
  app.use(express.urlencoded({extended:true}));app.use(session({secret:'synthetic-session-only',resave:false,saveUninitialized:false}));
  app.use((req,res,next)=>{res.locals.basePath='';res.locals.assetVersion='qa';next()});
  app.post('/qa-login/:role',(req,res)=>{assert.ok(users[req.params.role]);req.session.user=users[req.params.role];req.session.loginDate=auth.businessDate();res.sendStatus(204)});
  app.use(require('../src/routes/tk2m-merge-plans'));app.use((e,req,res,next)=>{console.error(e);res.sendStatus(500)});
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const url='http://127.0.0.1:'+server.address().port;
  const login=async role=>(await fetch(url+'/qa-login/'+role,{method:'POST'})).headers.get('set-cookie').split(';')[0];
  const get=(cookie,suffix='')=>fetch(url+urlPath+suffix,{redirect:'manual',headers:cookie?{cookie}:{}});
  const post=(cookie,suffix,body)=>fetch(url+urlPath+suffix,{method:'POST',redirect:'manual',headers:{cookie,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body)});
  const getToken=(html,key)=>{const m=html.match(new RegExp('name="'+key+'" value="([a-f0-9]{64})"'));assert.ok(m,'Missing '+key);return m[1]};
  const snap=async()=>Promise.all(['clients','mobile_base_current','client_assignments'].map(async t=>(await db.query('SELECT * FROM '+t+' ORDER BY id'))[0]));
  const before=await snap();
  assert.equal((await get()).status,302);
  const other=await login('other'),adminCookie=await login('admin');
  assert.equal((await get(other)).status,404);assert.equal((await get(adminCookie)).status,403);
  const staff=await login('staff'),owner=await login('owner'),manager=await login('manager');
  const response=await get(staff);assert.equal(response.status,200);const html=await response.text();
  assert.match(html,/Proposal only/);assert.match(html,/Mobile-line database records \(10\)/);
  const csrf=getToken(html,'csrf'),source_hash=getToken(html,'source_hash');
  const body=[['csrf',csrf],['source_hash',source_hash],['selected','101'],['selected','102'],['primary','101'],['note','Synthetic evidence reviewed before proposal.'],...data.fields.map(f=>['donor['+f.key+']','101'])];
  assert.equal((await post(staff,'/preview',body.filter(x=>x[0]!=='csrf'))).status,403);
  const preview=await post(staff,'/preview',body);assert.equal(preview.status,200);
  const ph=await preview.text(),seal=getToken(ph,'preview_seal');
  const submission=[...body,['preview_seal',seal]];
  const [[beforeProposal]]=await db.query('SELECT COUNT(*) n FROM tk2m_merge_proposals');assert.equal(Number(beforeProposal.n),0);
  assert.equal((await post(staff,'/submit',submission)).status,302);
  assert.equal((await post(staff,'/submit',submission)).status,409);
  const [[proposal]]=await db.query('SELECT * FROM tk2m_merge_proposals');const id=proposal.id;
  const stored=JSON.parse(proposal.plan_json);assert.equal(stored.actualMergeExecuted,false);assert.equal(stored.linkedLines.length,10);assert.equal(stored.selectedContractRecords.length,2);
  const ownerPage=await get(owner,'?proposal='+id);assert.equal(ownerPage.status,200);
  const oc=getToken(await ownerPage.text(),'csrf');
  const mc=getToken(await (await get(manager,'?proposal='+id)).text(),'csrf');
  const decision=c=>({csrf:c,revision:'1',note:'Synthetic independent approval evidence.'});
  assert.equal((await post(staff,'/'+id+'/approve',decision(csrf))).status,403);
  assert.equal((await post(owner,'/'+id+'/approve',decision(oc))).status,302);
  assert.equal((await post(manager,'/'+id+'/approve',decision(mc))).status,409);
  assert.equal((await post(manager,'/'+id+'/reopen',{...decision(mc),revision:'2'})).status,302);
  const [[final]]=await db.query('SELECT status,revision,approved_by FROM tk2m_merge_proposals WHERE id='+Number(id));
  assert.equal(final.status,'needs_revision');assert.equal(Number(final.revision),3);assert.equal(final.approved_by,null);
  const [history]=await db.query('SELECT action,actor_staff_id,revision FROM tk2m_merge_proposal_history ORDER BY revision');assert.deepEqual(history.map(x=>[x.action,Number(x.actor_staff_id),Number(x.revision)]),[['submitted',3,1],['approved',1,2],['needs_revision',2,3]]);
  assert.deepEqual(await snap(),before);
  console.log('TK2M_EXACT_042_MERGE_PLANNER_HTTP_MARIADB_PASS: proposal only, ten contracts preserved, role scope, CSRF, preview, submit/replay, separate approval, stale revision, reopen and history');
 }finally{if(server)await new Promise(resolve=>server.close(resolve));if(db)await db.end();await admin.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1});
