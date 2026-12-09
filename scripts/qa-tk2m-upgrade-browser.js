'use strict';
// Visible browser acceptance of actual CRM routes/views and real MariaDB
// transactions. This harness is CI-only, loopback-only, synthetic-only.
// It does not start the production server or use production credentials.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const ejs=require('ejs');
const ROOT=path.join(__dirname,'..');
const DB='tk2m_upgrade_browser_qa';
const users={owner:{id:1,role:'owner',full_name:'QA Owner'},manager:{id:2,role:'manager',full_name:'QA Manager'},staff:{id:10,role:'staff',full_name:'QA Staff A'},other:{id:20,role:'staff',full_name:'QA Staff B'}};
const read=p=>fs.readFileSync(path.join(ROOT,p),'utf8');
function inject(p,exports){const name=require.resolve(p);require.cache[name]={id:name,filename:name,loaded:true,exports};}
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||'')||!process.env.QA_PLAYWRIGHT||!process.env.QA_CHROME)throw Error('Disposable CI browser and DB only');
 const {chromium}=require(process.env.QA_PLAYWRIGHT);
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true,namedPlaceholders:true};
 const admin=await mysql.createConnection(cfg);
 try{await admin.query('CREATE DATABASE '+DB+' DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');}finally{await admin.end();}
 const db=mysql.createPool({...cfg,database:DB,connectionLimit:6});
 let server,browser;
 try{
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await db.query(`
   CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20),is_active TINYINT,email VARCHAR(120)) ENGINE=InnoDB;
   CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
   CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,client_name VARCHAR(100),first_name VARCHAR(80),surname VARCHAR(80),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),account_number VARCHAR(30),package_name VARCHAR(100),handset VARCHAR(100),is_active TINYINT,lifecycle_status VARCHAR(30),line_status VARCHAR(30),last_upgrade_consultant VARCHAR(100),main_contact_name VARCHAR(100),main_contact_number VARCHAR(30),account_authority_status VARCHAR(30),email VARCHAR(120),city_town VARCHAR(100),previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,contract_term_months INT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   CREATE TABLE client_assignments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED,account_number VARCHAR(30),assigned_staff_id BIGINT UNSIGNED,is_active TINYINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,KEY(client_id),KEY(account_number)) ENGINE=InnoDB;
   CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,display_name VARCHAR(100),account_number VARCHAR(30)) ENGINE=InnoDB;
   CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,customer_name VARCHAR(100),account_number VARCHAR(30)) ENGINE=InnoDB;
   CREATE TABLE crm_master_runs(id INT PRIMARY KEY,state VARCHAR(30));
   CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id INT);
   CREATE TABLE crm_master_customers(run_id INT,customer_key VARCHAR(100),display_name VARCHAR(100),account_number VARCHAR(30),verification_state VARCHAR(30),crm_account_id BIGINT UNSIGNED);
   CREATE VIEW crm_v_master_clients AS SELECT c.*,CONCAT('qa:',c.account_id) master_customer_key,'linked' master_link_state,c.account_number master_account_number FROM clients c;
   CREATE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM crm_v_master_clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL;
   CREATE TABLE mobile_base_current(id INT PRIMARY KEY,account_code VARCHAR(30),account_code_core VARCHAR(30),account_name VARCHAR(100),first_name VARCHAR(100),surname VARCHAR(100),msisdn_original VARCHAR(30),msisdn_normalised VARCHAR(30),email_address VARCHAR(120),master_account_holder VARCHAR(1));
   CREATE TABLE crm_v_master_service_register(mobile_base_id INT,master_customer_key VARCHAR(100),link_state VARCHAR(30));
   CREATE TABLE data_change_requests(id BIGINT UNSIGNED PRIMARY KEY,request_type VARCHAR(40),entity_type VARCHAR(40),record_id BIGINT UNSIGNED,client_id BIGINT UNSIGNED,account_number VARCHAR(80),summary VARCHAR(255),reason TEXT,proposed_data_json LONGTEXT,required_approval_role VARCHAR(20),status VARCHAR(30),requested_by BIGINT UNSIGNED,reviewed_by BIGINT UNSIGNED,reviewed_at DATETIME,review_comment TEXT,applied_at DATETIME,created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   INSERT INTO staff_users VALUES(1,'QA Owner','owner',1,NULL),(2,'QA Manager','manager',1,NULL),(10,'QA Staff A','staff',1,NULL),(20,'QA Staff B','staff',1,NULL);
   INSERT INTO customer_accounts VALUES(1,'Synthetic Account','QA-ACCOUNT');
   INSERT INTO crm_master_runs VALUES(1,'ready'); INSERT INTO crm_master_active VALUES(1,1);
   INSERT INTO crm_master_customers VALUES(1,'qa:1','Synthetic Account','QA-ACCOUNT','account_reference',1);
  `);
  await db.query(read('migrations/014_staff_tasks_notifications.sql'));
  await db.query('ALTER TABLE staff_tasks ADD related_fixed_account_id BIGINT UNSIGNED NULL, ADD related_fixed_service_id BIGINT UNSIGNED NULL');
  const audit=read('migrations/019_v3_approvals_permissions_audit.sql');
  await db.query(audit.slice(audit.indexOf('CREATE TABLE IF NOT EXISTS audit_log')));
  const [[d]]=await db.query("SELECT DATE_FORMAT(CURRENT_DATE(),'%Y-%m-%d') today,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 25 MONTH),'%Y-%m-%d') old,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 1 MONTH),'%Y-%m-%d') due,DATE_FORMAT(DATE_ADD(CURRENT_DATE(),INTERVAL 24 MONTH),'%Y-%m-%d') next24,DATE_FORMAT(DATE_ADD(CURRENT_DATE(),INTERVAL 36 MONTH),'%Y-%m-%d') next36");
  for(const n of [101,102]){await db.execute("INSERT INTO clients(id,account_id,client_name,cell_number,account_number,package_name,handset,is_active,lifecycle_status,line_status,previous_upgrade_date,next_upgrade_date,upgrade_date,contract_term_months) VALUES(?,1,?,?,'QA-ACCOUNT','Synthetic plan','Synthetic device',1,'client','active',?,?,?,24)",[n,'Synthetic Line '+n,'0700000'+n,d.old,d.due,d.due]);await db.execute("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(?,'QA-ACCOUNT',10,1)",[n]);}
  // Use actual auth/authorization, routes, report snapshot, database and templates.
  // Attachment storage/external dispatch is outside the operational CRM-list test.
  inject('../src/config/db',db);
  inject('../src/services/work-dispatch',{taskAttachments:async()=>[],getTaskAttachmentDownload:async()=>{throw Error('No fixture attachments');},storeUploadedFile:async()=>{throw Error('No external or Excel dispatch');},createWorkDispatch:async()=>{throw Error('No external or Excel dispatch');}});
  const {businessDate}=require('../src/middleware/auth');
  const app=express();app.set('views',path.join(ROOT,'views'));app.set('view engine','ejs');
  app.use(express.urlencoded({extended:false}));app.use(express.json());app.use(session({secret:'isolated-synthetic-ci-session',resave:false,saveUninitialized:false}));
  app.use('/public',express.static(path.join(ROOT,'public')));
  app.use((req,res,next)=>{Object.assign(res.locals,{basePath:'',appVersion:'synthetic-qa',assetVersion:'synthetic-qa',currentUser:req.session.user||null,panelMode:String(req.query.panel||req.body?.panel||'')==='1',isStaging:false,isUat:false,isLive:true,cudoDisabled:true,unreadTaskCount:0,approvalCentreCount:0});
   const orig=res.render.bind(res);res.render=(view,data={})=>{orig(view,data,(err,body)=>{if(err)return next(err);ejs.renderFile(path.join(ROOT,'views/layout.ejs'),{...res.locals,...data,body},(error,html)=>error?next(error):res.send(html));});};next();});
  app.get('/__qa/session/:role',(req,res)=>{const user=users[req.params.role];if(!user)return res.sendStatus(404);req.session.user=user;req.session.loginDate=businessDate();res.send('Synthetic session ready');});
  app.get('/login',(req,res)=>res.status(401).send('Authentication required'));
  app.get('/api/session/status',(req,res)=>res.json({ok:true,active:true}));
  app.get('/api/tasks/unread-latest',(req,res)=>res.json({task:null}));
  app.post('/api/usage/events',(req,res)=>res.json({ok:true}));
  app.use(require('../src/middleware/task-return-navigation'));
  app.use(require('../src/routes/upgrade-worklists'));app.use(require('../src/routes/upgrade-management'));app.use(require('../src/routes/task-workflow'));app.use(require('../src/routes/approval-centre'));
  app.use((err,req,res,next)=>{console.error('Browser fixture route error:',req.path,err.message);res.status(500).send(err.message);});
  server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  await fetch(base+'/__qa/session/owner'); // initialize listener
  // Actual task router installs its existing workflow tables, before ledger migration.
  const init=await fetch(base+'/__qa/session/owner',{redirect:'manual'});
  const cookie=init.headers.get('set-cookie').split(';')[0];
  const initTasks=await fetch(base+'/api/tasks/notification-summary',{headers:{cookie}});
  assert.equal(initTasks.status,200,await initTasks.text());
  await db.query(read('sql/ONE_OFF_111_tk2m_upgrade_worklists.sql'));
  browser=await chromium.launch({executablePath:process.env.QA_CHROME,headless:true,args:['--disable-dev-shm-usage']});
  const evidence=path.join(ROOT,'qa-upgrade-browser-evidence');fs.mkdirSync(evidence,{recursive:true});
  const failures=[];
  async function person(role){const c=await browser.newContext({viewport:{width:1280,height:900}});await c.route('**/*',r=>r.request().url().startsWith(base+'/')||r.request().url().startsWith('data:')?r.continue():r.abort());const p=await c.newPage();p.on('pageerror',e=>failures.push(role+': '+e.message));await p.goto(base+'/__qa/session/'+role);return {c,p};}
  const owner=await person('owner'),staff=await person('staff'),other=await person('other'),manager=await person('manager');
  const shot=(p,name)=>p.screenshot({path:path.join(evidence,name+'.png'),fullPage:true});
  const goto=async(p,url)=>{const r=await p.goto(base+url);assert.equal(r.status(),200,await p.locator('body').innerText());};
  const wait=async(p,part)=>p.waitForURL(url=>url.pathname===part);
  async function has(p,s){await p.getByText(s,{exact:false}).first().waitFor({state:'visible'});}
  const count=async(sql,params=[])=>Number((await db.execute(sql,params))[0][0].n);
  const contract=async(n)=>(await db.execute("SELECT DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') old,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') next,contract_term_months term FROM clients WHERE id=?",[n]))[0][0];
  await goto(owner.p,'/upgrade-centre?panel=1');
  await owner.p.locator('#upgrade-window').selectOption('overdue');await owner.p.locator('#upgrade-staff').selectOption('10');
  await owner.p.getByRole('button',{name:'Run report'}).click();await owner.p.waitForURL(u=>u.searchParams.get('staff_id')==='10');
  await has(owner.p,'2 upgrade lines in 1 account groups');
  await shot(owner.p,'01-owner-filtered-report');
  await owner.p.locator('form[action^="/upgrade-worklists/preview"]').getByRole('button').click();await wait(owner.p,'/upgrade-worklists/preview');
  assert.equal(new URL(owner.p.url()).searchParams.get('panel'),'1');
  await has(owner.p,'Confirm staff upgrade worklist');await has(owner.p,'QA Staff A');await shot(owner.p,'02-owner-review');
  await owner.p.reload();await has(owner.p,'Confirm staff upgrade worklist');
  assert.equal(await count('SELECT COUNT(*) n FROM staff_tasks'),0);
  await owner.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await owner.p.waitForURL(u=>/^\/upgrade-worklists\/\d+$/.test(u.pathname));
  const listId=Number(new URL(owner.p.url()).pathname.split('/').pop());
  const [[list]]=await db.execute('SELECT task_id FROM tk2m_upgrade_worklists WHERE id=?',[listId]);const taskId=Number(list.task_id);
  await has(owner.p,'2 new lines sent');assert.equal(await owner.p.getByRole('button',{name:'Save outcome to CRM'}).count(),0);
  await shot(owner.p,'03-owner-dispatched');
  const denied=await other.p.goto(base+'/upgrade-worklists/'+listId+'?panel=1');assert.equal(denied.status(),403);
  const deniedTask=await other.p.goto(base+'/tasks/'+taskId+'?panel=1');assert.equal(deniedTask.status(),403);
  const denyManage=await staff.p.goto(base+'/upgrade-centre?panel=1');assert.equal(denyManage.status(),403);
  await goto(staff.p,'/tasks?view=notifications&panel=1');
  await has(staff.p,'New CRM upgrade worklist: 2 lines');await shot(staff.p,'04-staff-received-notification');
  await staff.p.locator('.task-notification-card').filter({hasText:'New CRM upgrade worklist: 2 lines'}).click();
  await wait(staff.p,'/upgrade-worklists/'+listId);assert.equal(new URL(staff.p.url()).searchParams.get('panel'),'1');
  await has(staff.p,'Upgrade Worklist #'+listId);assert.equal(await staff.p.getByRole('button',{name:'Save outcome to CRM'}).count(),2);
  await shot(staff.p,'05-staff-open-worklist');
  assert.equal(await count("SELECT COUNT(*) n FROM staff_tasks WHERE id=? AND seen_at IS NOT NULL",[taskId]),1);
  await goto(manager.p,'/upgrade-worklists?panel=1');await has(manager.p,'Upgrade Work Management');
  assert.match(await manager.p.locator('tbody tr').filter({hasText:'QA Staff A'}).last().innerText(),/Yes/);
  const items=(await db.execute('SELECT id,client_id FROM tk2m_upgrade_worklist_items WHERE worklist_id=? ORDER BY client_id',[listId]))[0];
  const a=Number(items[0].id),b=Number(items[1].id);
  await goto(manager.p,'/upgrade-worklists/'+listId+'?panel=1');assert.equal(await manager.p.getByRole('button',{name:'Save outcome to CRM'}).count(),0);
  // Actual visible staff controls, not direct service calls.
  const save=async(item,outcome,extra={})=>{
   const form=staff.p.locator('#item-'+item+' form');
   await form.locator('[name=outcome]').selectOption(outcome);
   await form.locator('[name=note]').fill('Synthetic outcome: '+outcome);
   for(const [key,value] of Object.entries(extra)){const input=form.locator('[name='+key+']');if(key==='term_months')await input.selectOption(value);else await input.fill(value);}
   await form.getByRole('button',{name:'Save outcome to CRM'}).click();
   await staff.p.waitForURL(u=>u.searchParams.get('saved')==='1'&&u.hash==='#item-'+item);
   await has(staff.p,'Outcome saved in the CRM database.');
  };
  for(const outcome of ['contacted','no_answer','follow_up','declined']){
   // Clear saved URL before each submit so every navigation is observed.
   await goto(staff.p,'/upgrade-worklists/'+listId+'?panel=1');
   await save(a,outcome,outcome==='follow_up'?{follow_up_date:d.today}:{});
   assert.deepEqual(await contract(101),{old:d.old,next:d.due,term:24});
   assert.equal(await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items WHERE worklist_id=? AND status='upgraded'",[listId]),0);
   if(outcome==='follow_up')await shot(staff.p,'06-staff-follow-up-saved');
  }
  await goto(staff.p,'/upgrade-worklists/'+listId+'?panel=1');
  await save(a,'upgraded',{actual_upgrade_date:d.today,term_months:'24'});
  assert.deepEqual(await contract(101),{old:d.today,next:d.next24,term:24});
  assert.deepEqual(await contract(102),{old:d.old,next:d.due,term:24});
  await goto(staff.p,'/upgrade-worklists/'+listId+'?panel=1');
  assert.equal(await staff.p.locator('#item-'+a+' form').count(),0);
  await shot(staff.p,'07-staff-first-contract-confirmed');
  await save(b,'upgraded',{actual_upgrade_date:d.today,term_months:'36'});
  assert.deepEqual(await contract(102),{old:d.today,next:d.next36,term:36});
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id=? AND workflow_state='awaiting_sender_ack'",[taskId]),1);
  await shot(staff.p,'08-staff-all-contracts-confirmed');
  await goto(owner.p,'/approvals?tab=tasks&panel=1');
  await has(owner.p,'All individual upgrade lines have verified contract updates.');
  assert.equal(await owner.p.getByRole('button',{name:'Return for More Work'}).count(),0);
  await shot(owner.p,'09-owner-review-completion');
  await owner.p.getByRole('button',{name:'Accept & Archive'}).click();
  await owner.p.waitForURL(u=>u.pathname==='/approvals'&&u.searchParams.get('updated')==='1');
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id=? AND workflow_state='accepted'",[taskId]),1);
  await goto(owner.p,'/approvals?tab=history&panel=1');await has(owner.p,'Accepted & Archived');await shot(owner.p,'10-owner-history');
  await goto(staff.p,'/tasks?view=archive&panel=1');await has(staff.p,'Accepted And Archived');await shot(staff.p,'11-staff-archive');
  await goto(owner.p,'/upgrade-worklists?panel=1');
  const summary=await owner.p.locator('tbody tr').filter({hasText:'QA Staff A'}).last().innerText();assert.match(summary,/2\s+2\s+0\s+Yes/);
  await shot(owner.p,'12-owner-final-dashboard');
  // Daily reporting is based on recorded event time, not the contract date or
  // only the latest outcome. The same line can have several legitimate actions.
  const rowValues=async p=>p.locator('#daily-upgrade-summary tr[data-staff-id="10"] td').allTextContents();
  await has(owner.p,'Daily staff upgrade activity');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['6','2','1','1','1','1','2']);
  assert.deepEqual((await owner.p.locator('#daily-upgrade-summary tr[data-staff-id="20"] td').allTextContents()).slice(0,7),['0','0','0','0','0','0','0']);
  assert.equal(await owner.p.locator('#daily-upgrade-events tbody tr').count(),6);
  await has(owner.p,'Synthetic outcome: contacted');await has(owner.p,'Synthetic outcome: follow_up');
  await shot(owner.p,'14-owner-daily-all-responses');
  await goto(manager.p,'/upgrade-worklists?panel=1');assert.deepEqual((await rowValues(manager.p)).slice(0,7),['6','2','1','1','1','1','2']);
  await goto(staff.p,'/upgrade-worklists?panel=1&activity_day='+d.today);
  assert.equal(await staff.p.locator('#daily-upgrade-activity').count(),0);
  // Only on disposable CI data: move one historical event across midnight to
  // prove date selection and separation from today's later outcome.
  const yesterday=new Date(Date.parse(d.today+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  await db.execute("UPDATE tk2m_upgrade_worklist_events SET recorded_at=CONCAT(?,' 23:59:59') WHERE item_id=? AND outcome='contacted'",[yesterday,a]);
  await goto(owner.p,'/upgrade-worklists?panel=1');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['5','2','0','1','1','1','2']);
  await owner.p.locator('#activity-day').fill(yesterday);
  await owner.p.getByRole('button',{name:'View activity'}).click();
  await owner.p.waitForURL(u=>u.searchParams.get('activity_day')===yesterday);
  assert.equal(new URL(owner.p.url()).searchParams.get('panel'),'1');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['1','1','1','0','0','0','0']);
  assert.equal(await owner.p.locator('#daily-upgrade-events tbody tr').count(),1);
  await has(owner.p,'23:59:59');
  await shot(owner.p,'15-owner-previous-day-activity');
  const invalid=await owner.p.goto(base+'/upgrade-worklists?activity_day=2099-01-01');assert.equal(invalid.status(),400);
  await goto(owner.p,'/upgrade-worklists?activity_day=2000-01-01');await has(owner.p,'No upgrade responses recorded on this date.');
  console.log('TK2M_DAILY_UPGRADE_ACTIVITY_PASS: management date filter, all outcomes, repeat attempts vs unique lines, actual actor, zero activity, historical midnight boundary and staff privacy.');

  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_events'),6);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='upgrade_worklist_contract_completed'"),2);
  // Reopen current report for already-finished lines; no second send of old cycle.
  await goto(owner.p,'/upgrade-centre?staff_id=10&window=overdue&panel=1');await has(owner.p,'0 upgrade lines in 0 account groups');
  assert.equal(await owner.p.locator('form[action^="/upgrade-worklists/preview"]').count(),0);
  await staff.p.setViewportSize({width:390,height:844});await goto(staff.p,'/upgrade-worklists/'+listId+'?panel=1');await shot(staff.p,'13-staff-mobile-completed');
  assert.equal(await staff.p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  assert.deepEqual(failures,[],'No unhandled browser script errors');
  console.log('TK2M_UPGRADE_FULL_BROWSER_MARIADB_PASS: actual owner preview/send, staff notification/open, role denial, all five outcome types, two verified contract cycles (24/36), approval/archive/history, dashboard and mobile.');
 }finally{if(browser)await browser.close();if(server)await new Promise(r=>server.close(r));await db.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
