'use strict';
// Isolated, synthetic MariaDB and Chromium QA. No production DB or SMTP access.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const mysql=require('mysql2/promise');
const {loadActionBriefs,dayAt,bucket,operationalStaff}=require('../src/services/tk2m-staff-action-brief');
const {dailyBrief,acknowledgeDailyBrief}=require('../src/services/tk2m-communications-brief');
const {slotAt,deliveryPlan,runDueActionBriefs}=require('../src/services/tk2m-action-brief-delivery');
const {render}=require('../src/services/tk2m-action-brief-mail');
const {GERDA_PRIMARY_EMAIL}=require('../src/services/mailer');
const priorityQA=require('./qa-tk2m-staff-priorities');
const DB='tk2m_staff_action_brief_qa';
const morning=new Date('2026-12-11T05:00:00Z'),afternoon=new Date('2026-12-11T14:30:00Z'),evening=new Date('2026-12-11T16:00:00Z');
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||'')||!process.env.QA_CHROME||!process.env.QA_PLAYWRIGHT)throw Error('Disposable CI MariaDB and browser only');
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,namedPlaceholders:true,multipleStatements:true};
 const admin=await mysql.createConnection(cfg);try{await admin.query('CREATE DATABASE '+DB);}finally{await admin.end();}
 const db=mysql.createPool({...cfg,database:DB,connectionLimit:5});
 let browser;
 try{
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await db.query([
   "CREATE TABLE staff_users(id BIGINT PRIMARY KEY,full_name VARCHAR(120),role VARCHAR(20),is_active INT,deleted_at DATETIME NULL,password_hash VARCHAR(100),username VARCHAR(80),email VARCHAR(255))",
   "CREATE TABLE staff_digest_preferences(staff_id BIGINT PRIMARY KEY,work_digest_enabled INT)",
   "CREATE TABLE staff_tasks(id BIGINT PRIMARY KEY,type VARCHAR(20),title VARCHAR(180),priority VARCHAR(20),status VARCHAR(20),assigned_to BIGINT,created_by BIGINT,created_at DATETIME,due_at DATETIME NULL,completed_at DATETIME NULL)",
   "CREATE TABLE staff_task_workflow(task_id BIGINT PRIMARY KEY,workflow_state VARCHAR(40))",
   "CREATE TABLE staff_attention_acknowledgments(id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT UNSIGNED NOT NULL,source_kind VARCHAR(16) NOT NULL,source_id BIGINT UNSIGNED NOT NULL,source_key VARCHAR(80) NOT NULL,ack_method VARCHAR(16) NOT NULL,acknowledged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE KEY uq(staff_id,source_kind,source_id))",
   "CREATE TABLE staff_chat_messages(id BIGINT PRIMARY KEY,body TEXT,created_at DATETIME,sender_staff_id BIGINT,conversation_key VARCHAR(100))",
   "CREATE TABLE staff_chat_reads(staff_id BIGINT,conversation_key VARCHAR(100),last_read_message_id BIGINT)",
   "CREATE TABLE tk2m_upgrade_worklists(id BIGINT PRIMARY KEY,recipient_staff_id BIGINT,task_id BIGINT UNIQUE,created_at DATETIME)",
   "CREATE TABLE tk2m_upgrade_worklist_items(id BIGINT PRIMARY KEY,worklist_id BIGINT,revision INT,status VARCHAR(30),follow_up_date DATE NULL)",
   "CREATE TABLE tk2m_upgrade_worklist_events(id BIGINT PRIMARY KEY,item_id BIGINT,revision INT,recorded_at DATETIME,UNIQUE KEY item_rev(item_id,revision))",
   "CREATE TABLE calendar_personal_items(id BIGINT PRIMARY KEY,assigned_to BIGINT,starts_at DATETIME,created_at DATETIME,status VARCHAR(20))",
   "CREATE TABLE customer_followups(id BIGINT PRIMARY KEY,assigned_to BIGINT,scheduled_at DATETIME,created_at DATETIME,status VARCHAR(20),archived_at DATETIME NULL)",
   "CREATE TABLE customer_callbacks LIKE customer_followups",
   "CREATE TABLE inquiries(id BIGINT PRIMARY KEY,assigned_staff_id BIGINT,staff_id BIGINT,follow_up_at DATETIME,created_at DATETIME,status VARCHAR(30))",
   "CREATE TABLE staff_scheduled_communications(id BIGINT PRIMARY KEY,status VARCHAR(20),scheduled_for DATETIME)",
   "CREATE TABLE daily_email_log(id BIGINT AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT,recipient_email VARCHAR(255),email_type VARCHAR(30),digest_date DATE,scheduled_slot VARCHAR(20),item_count INT,status VARCHAR(20),message_id VARCHAR(255),error_message VARCHAR(500),sent_at DATETIME,UNIQUE KEY once_per_slot(recipient_email,email_type,digest_date,scheduled_slot))"
  ].join(';'));
  const domain=GERDA_PRIMARY_EMAIL.split('@')[1];
  const row=(id,name,role,email,active=1,username='qa_'+id)=>[id,name,role,active,null,'synthetic-only',username,email];
  await db.query('INSERT INTO staff_users VALUES ?',[[
   row(1,'QA Gerda','owner',GERDA_PRIMARY_EMAIL),row(2,'QA Manager','manager','qa-manager@'+domain),row(10,'QA Staff A','staff','qa-staff-a@'+domain),row(20,'QA Staff B','staff','qa-staff-b@'+domain),
   row(30,'ChatGPT CRM Test','staff','qa-test@'+domain,1,'chatgpt_crm_test'),row(31,'QA Inactive','staff','qa-inactive@'+domain,0),
   row(40,'QA Unverified Mailbox','staff','qa@example.invalid'),row(41,'QA Disabled Digest','staff','qa-disabled@'+domain)
  ]]);
  await db.query('INSERT INTO staff_digest_preferences VALUES(41,0)');
  const task=(id,title,state,created,due=null,complete=null,to=10)=>[id,'task',title,'normal',state,to,1,created,due,complete];
  await db.query('INSERT INTO staff_tasks VALUES ?',[[
   task(1,'Late-night instruction','unread','2026-12-10 23:50:00'),
   task(2,'Seen but not done','seen','2026-12-08 09:00:00'),
   task(3,'Old unfinished work','in_progress','2026-12-01 09:00:00'),
   task(4,'Work planned today','unread','2026-12-11 06:50:00','2026-12-11 12:00:00'),
   task(5,'Future instruction','unread','2026-12-10 11:00:00','2026-12-13 12:00:00'),
   task(6,'Submitted for review','completed','2026-12-10 09:00:00',null,'2026-12-11 06:30:00'),
   task(7,'Accepted completed work','completed','2026-12-10 09:00:00',null,'2026-12-11 06:40:00'),
   task(8,'Cancelled work','cancelled','2026-12-01 09:00:00'),
   task(9,'Upgrade worklist parent','unread','2026-12-10 12:00:00'),
   task(20,'Staff B private instruction','unread','2026-12-10 11:00:00',null,null,20)
  ]]);
  await db.query("INSERT INTO staff_task_workflow VALUES(6,'awaiting_sender_ack'),(7,'accepted')");
  await db.query("INSERT INTO tk2m_upgrade_worklists VALUES(100,10,9,'2026-12-10 12:00:00'),(200,20,NULL,'2026-12-10 12:00:00')");
  await db.query("INSERT INTO tk2m_upgrade_worklist_items VALUES(1,100,1,'pending',NULL),(2,100,1,'pending',NULL),(3,100,2,'follow_up','2026-12-11'),(4,100,2,'no_answer','2026-12-13'),(5,100,2,'upgraded',NULL),(6,100,2,'declined',NULL),(7,200,1,'pending',NULL)");
  await db.query("INSERT INTO tk2m_upgrade_worklist_events VALUES(1,5,2,'2026-12-11 06:10:00'),(2,6,2,'2026-12-11 06:11:00')");
  await db.query("INSERT INTO calendar_personal_items VALUES(1,10,'2026-12-11 10:00:00','2026-12-11 06:00:00','open'),(2,10,'2026-12-09 10:00:00','2026-12-11 06:00:00','completed')");
  await db.query("INSERT INTO customer_callbacks VALUES(1,10,'2026-12-01 10:00:00','2026-12-11 06:00:00','scheduled',NULL)");
  await db.query("INSERT INTO customer_followups VALUES(1,10,'2026-12-13 10:00:00','2026-12-11 06:00:00','open',NULL),(2,10,'2026-12-02 10:00:00','2026-12-11 06:00:00','open','2026-12-03')");
  await db.query("INSERT INTO inquiries VALUES(1,10,1,'2026-12-10 10:00:00','2026-12-11 06:00:00','follow_up')");
  await priorityQA.migrate(db);
  assert.equal(dayAt(new Date('2026-12-10T22:01:00Z')),'2026-12-11');
  assert.equal(bucket('2026-12-11','2026-12-04'),'previousWeek');assert.equal(bucket('2026-12-11','2026-12-03'),'older');
  assert.equal(slotAt(morning),'07:00');assert.equal(slotAt(evening),'18:00');assert.equal(slotAt(new Date('2026-12-11T05:15:00Z')),null);
  const briefs=await loadActionBriefs(db,[10,20],morning),a=briefs.get(10),b=briefs.get(20);
  assert.equal(a.open,13);assert.equal(a.dueOrEarlier,10);assert.equal(a.assignedYesterdayOpen,6);
  assert.deepEqual(a.byBucket,{yesterday:4,previousWeek:1,older:2,today:3,future:3});
  assert.equal(a.byKind.upgrade.open,4);assert.equal(a.byKind.upgrade.ready,3);
  assert.equal(a.awaitingAcceptance,1);assert.equal(a.completedToday,2);assert.equal(a.declinedToday,1);assert.equal(a.unread,3);assert.equal(a.inProgress,1);
  assert.ok(a.items.some(x=>x.title==='Late-night instruction'));assert.ok(a.items.some(x=>x.title==='Seen but not done'));assert.ok(!a.items.some(x=>/Cancelled|Upgrade worklist parent|Staff B private/.test(x.title||'')));assert.equal(b.open,2);
  const personnel=await operationalStaff(db);assert.deepEqual(personnel.map(x=>x.id).sort((a,b)=>a-b),[1,2,10,20,40,41]);
  const staffBrief=await dailyBrief(db,10,morning,{includeActions:true}),ownerBrief=await dailyBrief(db,1,morning,{includeActions:true,includeTeam:true});
  assert.equal(staffBrief.actionSummary.open,13);assert.equal(staffBrief.teamActionSummaries.length,0);assert.ok(staffBrief.prompts.morning.pending);assert.ok(ownerBrief.prompts.morning.pending);assert.equal(ownerBrief.teamActionSummaries.length,6);
  const later=await dailyBrief(db,10,afternoon,{includeActions:true});assert.ok(later.prompts.afternoon.pending);
  const sends=[],send=async(args)=>{sends.push({id:Number(args.staff.id),slot:args.slot,team:args.team.map(x=>x.staffId),content:render(args)});return {sent:true,messageId:'synthetic-'+args.staff.id+'-'+args.slot};};
  const opts={enabled:true,now:morning,send,mailReady:()=>true};
  assert.equal((await runDueActionBriefs(db,{...opts,enabled:false})).status,'not_due');
  await db.query("INSERT INTO staff_scheduled_communications VALUES(1,'pending','2000-01-01')");
  assert.equal((await runDueActionBriefs(db,opts)).status,'waiting_for_due_communications');assert.equal(sends.length,0);
  await db.query("UPDATE staff_scheduled_communications SET status='sent'");
  const deliveries=await Promise.all([runDueActionBriefs(db,opts),runDueActionBriefs(db,opts)]);
  assert.ok(deliveries.some(x=>x.status==='processed'));
  assert.equal(sends.length,4);assert.deepEqual(sends.map(x=>x.id).sort((a,b)=>a-b),[1,2,10,20]);
  assert.equal(sends.find(x=>x.id===1).team.length,6);
  assert.equal(sends.find(x=>x.id===10).team.length,0);assert.match(sends.find(x=>x.id===10).content.text,/Late-night instruction/);
  assert.doesNotMatch(sends.find(x=>x.id===10).content.text,/Staff B private instruction/);
  assert.match(sends.find(x=>x.id===1).content.text,/Staff B private instruction/);
  await runDueActionBriefs(db,opts);assert.equal(sends.length,4);
  await runDueActionBriefs(db,{...opts,now:evening});assert.equal(sends.length,8);
  const [[logs]]=await db.query("SELECT COUNT(*) n,SUM(status='sent') delivered FROM daily_email_log");assert.equal(Number(logs.n),8);assert.equal(Number(logs.delivered),8);
  const duplicate=[{id:1,role:'owner',email:GERDA_PRIMARY_EMAIL,enabled:1},{id:2,role:'staff',email:GERDA_PRIMARY_EMAIL,enabled:1}];assert.throws(()=>deliveryPlan(duplicate),/unavailable|ambiguous/);
  const {chromium}=require(process.env.QA_PLAYWRIGHT);
  browser=await chromium.launch({executablePath:process.env.QA_CHROME,headless:true,args:['--disable-dev-shm-usage']});
  const js=fs.readFileSync(path.join(__dirname,'../public/js/tk2m-quick-communications.js'),'utf8');
  const css=fs.readFileSync(path.join(__dirname,'../public/css/tk2m-quick-communications.css'),'utf8');
  async function visible(id,role,data,width,now=morning,kind='morning'){
   const context=await browser.newContext({viewport:{width,height:850}}),page=await context.newPage();const errors=[];
   page.on('pageerror',e=>errors.push(e.message));
   await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.hostname!=='crm.tk2m.co.za')return route.abort();
    if(url.pathname==='/qa-action-brief')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:{id,role},basePath:''})+'</script><script>'+js+'</script></body></html>'});
    if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending')return route.fulfill({json:{reminder:null}});
     if(url.pathname==='/api/tk2m/communications/brief')return route.fulfill({json:await dailyBrief(db,id,now,{includeActions:true,includeTeam:role==='owner'})});
    if(url.pathname==='/api/tk2m/communications/brief/ack'&&route.request().method()==='POST'){
     const kind=route.request().postDataJSON().kind;
     const result=await acknowledgeDailyBrief(db,id,kind,now,{includeActions:true,includeTeam:role==='owner'});
     return route.fulfill({status:result.status,json:{ok:result.status===200}});
    }
    return route.abort();
   });
   try{
    await page.goto('https://crm.tk2m.co.za/qa-action-brief');await page.locator('#tk2m-communications-brief').waitFor({state:'visible'});
    const heading=page.locator('#tk2m-brief-heading');await heading.waitFor({state:'visible'});
    assert.equal(await heading.innerText(),kind==='morning'?'TODAY’S WORK & OUTSTANDING INSTRUCTIONS':'STILL OUTSTANDING TODAY','Exact visible red reminder heading');
    assert.equal(await page.locator('[data-tk2m-brief-time]').innerText(),kind==='morning'?'DAILY START-UP REVIEW':'16:30 DAILY FOLLOW-UP');
    console.log('TK2M_ACTION_BRIEF_VISIBLE_HEADING',role,await heading.innerText());
    assert.equal(await page.locator('.tk2m-brief-red').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(56, 168, 174)');
    const bounds=await page.locator('.tk2m-brief-card').boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1);
    if(role==='owner'){
     const person=page.locator('details.tk2m-brief-person').filter({has:page.locator('summary',{hasText:'QA Staff A'})});
     await person.locator('summary').click();await person.getByText('Late-night instruction',{exact:true}).waitFor();await person.getByText('Upgrade lines open',{exact:true}).waitFor();
    }else{
     await page.getByText('Late-night instruction',{exact:true}).first().waitFor();assert.equal(await page.getByText('Staff accountability — select a staff member').count(),0);assert.equal(await page.getByText('Staff B private instruction',{exact:true}).count(),0);
    }
    fs.mkdirSync(path.join(process.cwd(),'qa-upgrade-browser-evidence'),{recursive:true});
    await page.screenshot({path:path.join(process.cwd(),'qa-upgrade-browser-evidence','staff-action-brief-'+role+'-'+kind+'-'+width+'.png'),fullPage:false});
    await page.getByRole('button',{name:'Received — continue'}).click();await page.locator('#tk2m-communications-brief').waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
   }finally{await context.close();}
  }
  await visible(1,'owner',ownerBrief,1280);await visible(10,'staff',staffBrief,390);
  await visible(10,'staff',await dailyBrief(db,10,afternoon,{includeActions:true}),390,afternoon,'afternoon');
  const [[unchanged]]=await db.query('SELECT status FROM staff_tasks WHERE id=1');assert.equal(unchanged.status,'unread');
  assert.equal((await loadActionBriefs(db,[10],morning)).get(10).open,13);
  console.log('TK2M_STAFF_ACTION_BRIEF_MARIADB_AND_EMAIL_ISOLATION_PASS');
  console.log('TK2M_RED_BRIEF_OWNER_EXPAND_STAFF_MOBILE_ACK_BROWSER_PASS');
  await priorityQA.exercise(db,browser);
 }finally{if(browser)await browser.close();await db.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
