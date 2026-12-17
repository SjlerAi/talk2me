'use strict';
// Called only by the existing disposable MariaDB + Chromium CI fixture.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const svc=require('../src/services/tk2m-staff-priorities');
const {dailyBrief}=require('../src/services/tk2m-communications-brief');
const {loadActionBriefs}=require('../src/services/tk2m-staff-action-brief');
const {render}=require('../src/services/tk2m-action-brief-mail');
const staff={id:10,role:'staff'},other={id:20,role:'staff'},owner={id:1,role:'owner'},manager={id:2,role:'manager'};
const afternoon=new Date('2026-12-11T14:30:00Z');
const day2=new Date('2026-12-12T14:30:00Z'),day3=new Date('2026-12-13T14:30:00Z'),morning4=new Date('2026-12-14T05:00:00Z');
const manual=title=>({kind:'manual',title});
const linked=(kind,id)=>({kind,id});
const plan=(plannedFor,choices)=>({plannedFor,choices});
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
async function migrate(db){
 const [[identity]]=await db.query('SELECT DATABASE() db');
 assert.equal(identity.db,'tk2m_staff_action_brief_qa');
 // Old synthetic fixtures intentionally omitted columns that exist in live.
 for(const table of ['calendar_personal_items','customer_followups','customer_callbacks','inquiries'])await db.query('ALTER TABLE '+table+' ADD COLUMN completed_at DATETIME NULL');
 const tables=['staff_users','staff_tasks','staff_task_workflow','tk2m_upgrade_worklists','tk2m_upgrade_worklist_items','tk2m_upgrade_worklist_events','staff_attention_acknowledgments','calendar_personal_items','customer_followups','customer_callbacks','inquiries','daily_email_log'];
 const snapshot=async()=>Object.fromEntries(await Promise.all(tables.map(async t=>{const [rows]=await db.query('SELECT * FROM '+t+' ORDER BY 1');return [t,JSON.stringify(rows)];})));
 const before=await snapshot();
 const sql=read('migrations/042_staff_daily_priorities.sql');
 await db.query(read('migrations/041_staff_delegations.sql').replaceAll('BIGINT UNSIGNED','BIGINT'));
 await db.query(read('migrations/044_owner_priorities.sql'));
 await db.query(read('migrations/045_owner_priority_note_important.sql'));
 await db.query('CREATE TABLE IF NOT EXISTS audit_log(staff_id INT,action_type TEXT,entity_type TEXT,entity_id INT,description TEXT,before_json TEXT,after_json TEXT)');
 await db.query(sql);assert.deepEqual(await snapshot(),before);
 const [[p]]=await db.query('SELECT COUNT(*) n FROM tk2m_staff_priorities'),[[a]]=await db.query('SELECT COUNT(*) n FROM tk2m_priority_audit');
 assert.equal(Number(p.n),0);assert.equal(Number(a.n),0);
 console.log('TK2M_PRIORITY_ADDITIVE_MIGRATION_EXISTING_ROWS_PRESERVED_PASS');
}
async function exercise(db,browser){
 const batch={requestId:require('crypto').randomUUID(),instruction:'Review stock',recipients:[10,20,10],due:'2099-12-31'};
 await assert.rejects(svc.assign(db,manager,batch),{status:403});
 await assert.rejects(svc.assign(db,owner,{...batch,recipients:[10,31]}),{status:400});
 await svc.assign(db,owner,batch);
 assert.ok((await svc.assign(db,owner,batch)).replayed);
 const assigned=(await svc.assigned(db,staff)).items;
 assert.equal(assigned.length,1);
 const assignedId=assigned[0].id;
 await assert.rejects(svc.advance(db,other,{id:assignedId,step:'read_at'}),{status:409});
 await assert.rejects(svc.advance(db,staff,{id:assignedId,step:'completed_at'}),{status:409});
 for(const step of ['read_at','acknowledged_at','started_at','completed_at'])await svc.advance(db,staff,{id:assignedId,step});
 assert.equal((await svc.assigned(db,owner,{tracking:'1',history:'1'})).items.length,1);
 // New staff flow: Acknowledge -> optional Action taken - waiting -> Completed.
 const flowStaff={id:41,role:'staff'};
 const flow={requestId:require('crypto').randomUUID(),instruction:'QA v2 flow',recipients:[41],due:'2099-12-31'};
 await svc.assign(db,owner,flow);
 const flowItem=(await svc.assigned(db,flowStaff)).items.find(r=>r.instruction==='QA v2 flow');
 await assert.rejects(svc.advance(db,flowStaff,{id:flowItem.id,step:'done'}),{status:409},'Completed needs acknowledgement first');
 await assert.rejects(svc.advance(db,flowStaff,{id:flowItem.id,step:'waiting'}),{status:409});
 await assert.rejects(svc.advance(db,other,{id:flowItem.id,step:'acknowledge'}),{status:409},'Only the recipient acknowledges');
 let summaryRow=(await svc.assigned(db,owner,{tracking:'1',summary:'1'})).people.find(p=>p.id===41);
 assert.equal(summaryRow.notAcknowledged,1);assert.equal(summaryRow.open,1);
 await svc.advance(db,flowStaff,{id:flowItem.id,step:'acknowledge'});
 await assert.rejects(svc.advance(db,flowStaff,{id:flowItem.id,step:'acknowledge'}),{status:409});
 await svc.advance(db,flowStaff,{id:flowItem.id,step:'waiting'});
 summaryRow=(await svc.assigned(db,owner,{tracking:'1',summary:'1'})).people.find(p=>p.id===41);
 assert.equal(summaryRow.notAcknowledged,0);assert.equal(summaryRow.waiting,1);
 const perStaff=await svc.assigned(db,owner,{tracking:'1',staffId:'41'});
 assert.ok(perStaff.items.length===1&&perStaff.items[0].started_when&&perStaff.items[0].acknowledged_when,'Per-staff list with times');
 assert.ok((await svc.assigned(db,owner,{tracking:'1',staffId:'20'})).items.every(r=>Number(r.staff_id)===20));
 await svc.advance(db,flowStaff,{id:flowItem.id,step:'done'});
 const [[flowRow]]=await db.query('SELECT read_at,acknowledged_at,started_at,completed_at FROM tk2m_owner_priorities WHERE id=?',[flowItem.id]);
 assert.ok(flowRow.read_at&&flowRow.acknowledged_at&&flowRow.started_at&&flowRow.completed_at);
 assert.ok(+flowRow.started_at<=+flowRow.completed_at,'Waiting time kept before completion');
 summaryRow=(await svc.assigned(db,owner,{tracking:'1',summary:'1'})).people.find(p=>p.id===41);
 assert.equal(summaryRow.open,0);
 await assert.rejects(svc.assigned(db,staff,{tracking:'1',summary:'1'}),{status:403},'Staff cannot see the per-staff overview');
 await db.query('DELETE FROM tk2m_owner_priorities WHERE instruction=?',['QA v2 flow']);
 console.log('TK2M_OWNER_PRIORITY_ACK_WAITING_COMPLETED_FLOW_PASS');
 // Note when waiting + Important (migration 045).
 const plain={requestId:require('crypto').randomUUID(),instruction:'QA plain',recipients:[41],due:'2099-12-01'};
 const star={requestId:require('crypto').randomUUID(),instruction:'QA important',recipients:[41],due:'2099-12-31',important:true};
 await svc.assign(db,owner,plain);await svc.assign(db,owner,star);
 assert.deepEqual(await svc.assign(db,owner,star),{ok:true,replayed:true},'Exact replay with the same Important choice');
 await assert.rejects(svc.assign(db,owner,{...star,important:false}),{status:409},'Changed Important on a used request is refused');
 await assert.rejects(svc.assign(db,owner,{...star,requestId:require('crypto').randomUUID(),important:'yes'}),{status:400});
 let starList=(await svc.assigned(db,flowStaff)).items.filter(r=>r.instruction.startsWith('QA '));
 assert.deepEqual(starList.map(r=>[r.instruction,r.important]),[['QA important',true],['QA plain',false]],'Important first even with a later due date');
 const starItem=starList[0],plainItem=starList[1];
 await svc.advance(db,flowStaff,{id:starItem.id,step:'acknowledge'});
 await assert.rejects(svc.advance(db,flowStaff,{id:starItem.id,step:'acknowledge',note:'x'}),{status:400},'Note only with waiting');
 await assert.rejects(svc.advance(db,flowStaff,{id:starItem.id,step:'waiting',note:'x'.repeat(501)}),{status:400});
 await svc.advance(db,flowStaff,{id:starItem.id,step:'waiting',note:'  Phoned client, waiting for reply  '});
 const tracked=(await svc.assigned(db,owner,{tracking:'1',staffId:'41'})).items.find(r=>r.id===starItem.id);
 assert.equal(tracked.waiting_note,'Phoned client, waiting for reply');assert.equal(tracked.important,true);
 assert.equal((await svc.assigned(db,owner,{tracking:'1',summary:'1'})).people.find(p=>p.id===41).important,1);
 await svc.advance(db,flowStaff,{id:plainItem.id,step:'acknowledge'});
 await svc.advance(db,flowStaff,{id:plainItem.id,step:'waiting'});
 const [[plainRow]]=await db.query('SELECT waiting_note,important FROM tk2m_owner_priorities WHERE id=?',[plainItem.id]);
 assert.equal(plainRow.waiting_note,null);assert.equal(Number(plainRow.important),0);
 await assert.rejects(svc.setImportant(db,flowStaff,{id:plainItem.id,important:true}),{status:403},'Staff cannot mark Important');
 await svc.setImportant(db,owner,{id:plainItem.id,important:true});
 await assert.rejects(svc.setImportant(db,owner,{id:plainItem.id,important:'1'}),{status:400});
 assert.ok((await svc.assigned(db,flowStaff)).items.filter(r=>r.instruction.startsWith('QA ')).every(r=>r.important));
 await svc.setImportant(db,owner,{id:starItem.id,important:false});
 await svc.advance(db,flowStaff,{id:starItem.id,step:'done'});
 await assert.rejects(svc.setImportant(db,owner,{id:starItem.id,important:true}),{status:409},'Completed items are not changed');
 await db.query('DELETE FROM tk2m_owner_priorities WHERE instruction IN (?,?)',['QA plain','QA important']);
 console.log('TK2M_OWNER_PRIORITY_WAITING_NOTE_AND_IMPORTANT_FLOW_PASS');
 await db.query("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) VALUES(2,'work.assign_priorities','manager','2020-01-01',1)");
 await svc.assign(db,manager,{...batch,recipients:[10]});
 assert.equal((await svc.assigned(db,manager,{tracking:'1'})).items.length,1);
 await db.query("UPDATE tk2m_staff_delegations SET invalidated_at=NOW() WHERE staff_id=2");
 await assert.rejects(svc.assign(db,manager,batch),{status:403});
 const mine=await svc.getMine(db,staff,afternoon);
 assert.ok(mine.candidates.some(x=>x.kind==='task'&&x.id===1));assert.ok(mine.candidates.some(x=>x.kind==='upgrade'&&x.id===100));
 assert.ok(!mine.candidates.some(x=>x.kind==='task'&&x.id===20));
 assert.ok(mine.summary.planDue);assert.equal(svc.saMinutes(new Date('2026-12-11T14:29:00Z')),989);
 await assert.rejects(svc.submitPlan(db,staff,plan('2026-12-12',[manual('One'),manual('Two')]),afternoon),/exactly three/i);
 await assert.rejects(svc.submitPlan(db,staff,plan('2026-12-12',[manual('Valid first'),linked('task',20),manual('Valid third')]),afternoon),/no longer available/i);
 assert.equal((await svc.getMine(db,staff,afternoon)).summary.outstanding,0,'Partial batch must roll back');
 const first=plan('2026-12-12',[linked('task',1),linked('upgrade',100),manual('Order stock discussed in the meeting')]);
 const submits=await Promise.all([svc.submitPlan(db,staff,first,afternoon),svc.submitPlan(db,staff,first,afternoon)]);
 assert.equal(submits.filter(x=>x.replayed).length,1);assert.equal(submits.filter(x=>!x.replayed).length,1);
 assert.equal((await svc.getMine(db,staff,afternoon)).summary.outstanding,3);
 await assert.rejects(svc.submitPlan(db,staff,plan('2026-12-12',[manual('Different 1'),manual('Different 2'),manual('Different 3')]),afternoon),/already been saved/i);
 await assert.rejects(svc.submitPlan(db,staff,plan('2026-12-13',[manual('  order STOCK discussed in the meeting  '),manual('Check alarm'),manual('Check stock')]),day2),/already outstanding/i);
 await assert.rejects(svc.submitPlan(db,staff,plan('2026-12-13',[linked('task',1),manual('Check alarm'),manual('Check stock')]),day2),/already planned/i);
 await svc.submitPlan(db,staff,plan('2026-12-13',[linked('task',2),manual('Check alarm'),manual('Count stock')]),day2);
 assert.equal((await svc.getMine(db,staff,day2)).summary.outstanding,6);
 await svc.submitPlan(db,staff,plan('2026-12-14',[linked('followup',1),manual('Prepare display'),manual('Review store supplies')]),day3);
 let s=(await svc.getMine(db,staff,morning4)).summary;assert.equal(s.outstanding,9);assert.equal(s.today.length,3);assert.equal(s.older.length,6);
 const personal=s.older.find(x=>x.kind==='manual'),task=s.older.find(x=>x.kind==='task'&&x.sourceId===1),upgrade=s.older.find(x=>x.kind==='upgrade');
 await assert.rejects(svc.resolvePriority(db,other,{id:personal.id,outcome:'completed',note:'Not my work'},morning4),/not available/i);
 await assert.rejects(svc.resolvePriority(db,staff,{id:task.id,outcome:'completed',note:'Cannot close original'},morning4),/underlying CRM work/i);
 await assert.rejects(svc.resolvePriority(db,staff,{id:personal.id,outcome:'completed',note:''},morning4),/reason/i);
 await svc.resolvePriority(db,staff,{id:personal.id,outcome:'completed',note:'Stock order submitted'},morning4);
 assert.equal((await svc.getMine(db,staff,morning4)).summary.outstanding,8);
 await db.query("UPDATE staff_tasks SET status='completed',completed_at='2026-12-14 08:00:00' WHERE id=1");
 await db.query("INSERT INTO staff_task_workflow VALUES(1,'awaiting_sender_ack')");
 s=(await svc.getMine(db,staff,morning4)).summary;assert.equal(s.older.find(x=>x.id===task.id).status,'awaiting_acceptance');assert.equal(s.outstanding,8);
 await db.query("UPDATE staff_task_workflow SET workflow_state='accepted' WHERE task_id=1");
 assert.equal((await svc.getMine(db,staff,morning4)).summary.outstanding,7);
 await db.query("UPDATE staff_tasks SET status='in_progress',completed_at=NULL WHERE id=1");
 await db.query("UPDATE staff_task_workflow SET workflow_state='returned' WHERE task_id=1");
 assert.equal((await svc.getMine(db,staff,morning4)).summary.outstanding,8);
 await db.query("UPDATE staff_tasks SET assigned_to=20 WHERE id=1");
 s=(await svc.getMine(db,staff,morning4)).summary;const moved=s.older.find(x=>x.id===task.id);assert.equal(moved.status,'needs_review');assert.equal(moved.path,null);assert.doesNotMatch(moved.title,/Late-night instruction/);
 await assert.rejects(svc.retireReference(db,manager,{id:task.id,note:'Wrong role'},morning4),/Owner access/i);
 await svc.retireReference(db,owner,{id:task.id,note:'Reassigned original work; retire reference only'},morning4);
 const [[source]]=await db.query('SELECT assigned_to,status FROM staff_tasks WHERE id=1');assert.equal(Number(source.assigned_to),20);assert.equal(source.status,'in_progress');
 await db.query("UPDATE tk2m_upgrade_worklist_items SET status='upgraded' WHERE worklist_id=100");
 await db.query("UPDATE staff_tasks SET status='completed',completed_at='2026-12-14 08:00:00' WHERE id=9");
 await db.query("INSERT INTO staff_task_workflow VALUES(9,'awaiting_sender_ack')");
 assert.equal((await svc.getMine(db,staff,morning4)).summary.older.find(x=>x.id===upgrade.id).status,'awaiting_acceptance');
 await db.query("UPDATE staff_task_workflow SET workflow_state='accepted' WHERE task_id=9");
 assert.equal((await svc.getMine(db,staff,morning4)).summary.outstanding,6);
 const owned=(await svc.getMine(db,staff,morning4)).summary.today[0];
 const a=await svc.observe(db,staff,{event:'displayed',context:'morning'},morning4);
 await assert.rejects(svc.observe(db,other,{event:'dismissed',context:'morning',viewId:a.viewId,elapsedMs:1},morning4),/expired/i);
 await svc.observe(db,staff,{event:'item_opened',context:'morning',viewId:a.viewId,priorityId:owned.id,elapsedMs:1000},morning4);
 await svc.observe(db,staff,{event:'list_scrolled',context:'morning',viewId:a.viewId,elapsedMs:1000},morning4);
 const dismiss=await svc.observe(db,staff,{event:'dismissed',context:'morning',viewId:a.viewId,elapsedMs:999999999},morning4);assert.ok(dismiss.acknowledged);
 assert.ok((await svc.observe(db,staff,{event:'dismissed',context:'morning',viewId:a.viewId,elapsedMs:1},morning4)).replayed);
 const [[ack]]=await db.query("SELECT COUNT(*) n FROM staff_attention_acknowledgments WHERE staff_id=10 AND source_kind='morning' AND source_id=20261214");assert.equal(Number(ack.n),1);
 await assert.rejects(svc.ownerHistory(db,staff,{staffId:20,day:'2026-12-14',days:7},morning4),/Owner access/i);
 const history=await svc.ownerHistory(db,owner,{staffId:10,day:'2026-12-14',days:7},morning4);
 assert.equal(history.events.filter(e=>e.event_type==='submitted').length,9);
 assert.equal(history.events.filter(e=>e.event_type==='dismissed').length,1);
 assert.ok(history.events.find(e=>e.event_type==='cancelled'&&Number(e.actor_staff_id)===1));
 assert.ok(history.events.find(e=>e.event_type==='dismissed').elapsed_ms<999999999);
 const audit=await svc.ownerAuditReport(db,owner,{first:'2026-12-08',last:'2026-12-14',days:7,staffId:10},[{id:10,full_name:'QA Staff A'}]);
 assert.equal(audit.rows.length,7);assert.ok(audit.events.some(e=>e.event_type==='item_opened'));
 const all=await loadActionBriefs(db,[1,10,20],morning4,{includePriorities:true,includeAudit:true});
 const personalEmail=render({staff:{full_name:'QA Staff A'},summary:all.get(10),slot:'07:00',appUrl:'https://crm.tk2m.co.za'});
 assert.match(personalEmail.text,/MY PRIORITIES/);assert.ok(personalEmail.text.indexOf('MY PRIORITIES')<personalEmail.text.indexOf('Total open:'));
 assert.match(personalEmail.text,/Prepare display/);assert.doesNotMatch(personalEmail.text,/Observed today:/);
 const team=[{name:'QA Staff A',...all.get(10)},{name:'QA Staff B',...all.get(20)}];
 const managerEmail=render({staff:{full_name:'QA Gerda'},summary:all.get(1),team,slot:'18:00',appUrl:'https://crm.tk2m.co.za'});
 assert.match(managerEmail.text,/NO COMPLETE THREE-PRIORITY SUBMISSION RECORDED|Not yet submitted/);
 assert.match(managerEmail.text,/Observed today:/);assert.match(managerEmail.text,/Prepare display/);
 console.log('TK2M_PRIORITY_3_6_9_ATOMIC_CARRY_LINKED_WORK_OWNER_AUDIT_EMAIL_PASS');
 // Real route module under synthetic sessions. No production configuration or network.
 const dbPath=require.resolve('../src/config/db'),previous=require.cache[dbPath],oldMode=process.env.CRM_LIVE_MODE;
 require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};
 process.env.CRM_LIVE_MODE='true';
 const express=require('express'),{businessDate}=require('../src/middleware/auth');
 const app=express();app.use(express.json());
 const sessions={staff:{user:staff,loginDate:businessDate()},owner:{user:owner,loginDate:businessDate()},manager:{user:manager,loginDate:businessDate()}};
 app.use((req,res,next)=>{req.session=sessions[req.get('X-QA-Actor')]||{};next();});
 app.use(require('../src/routes/tk2m-staff-priorities'));
 app.use((error,req,res,next)=>res.status(500).json({error:error.code||error.message}));
 const server=app.listen(0,'127.0.0.1');
 await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const call=(url,actor,body,csrf)=>fetch(base+url,{redirect:'manual',method:body?'POST':'GET',headers:{'X-QA-Actor':actor||'',...(body?{'Content-Type':'application/json','X-TK2M-Priority-CSRF':csrf||''}:{})},...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await call('/api/tk2m/priorities','')).status,302);
  const got=await call('/api/tk2m/priorities','staff');assert.equal(got.status,200);const {csrf}=await got.json();assert.match(csrf,/^[a-f0-9]{64}$/);
  assert.equal((await call('/api/tk2m/priorities/resolve','staff',{id:personal.id,outcome:'completed',note:'duplicate'},'wrong')).status,403);
  assert.equal((await call('/api/tk2m/priorities/resolve','staff',{id:personal.id,outcome:'completed',note:'duplicate'},csrf)).status,409);
  const foreign=(await svc.getMine(db,other,morning4)).summary;
  assert.equal(foreign.outstanding,0);
  assert.equal((await call('/api/tk2m/priorities/history?staffId=10&day='+businessDate()+'&days=7','manager')).status,403);
  assert.equal((await call('/api/tk2m/priorities/history?staffId=10&day='+businessDate()+'&days=7','owner')).status,200);
 }finally{await new Promise(r=>server.close(r));if(previous)require.cache[dbPath]=previous;else delete require.cache[dbPath];if(oldMode===undefined)delete process.env.CRM_LIVE_MODE;else process.env.CRM_LIVE_MODE=oldMode;}
 console.log('TK2M_PRIORITY_ACTUAL_ROUTE_AUTH_CSRF_OWNER_ISOLATION_PASS');
 // Render the exact client modules and styles with the real service and the
 // same disposable database. All other requests are intercepted/aborted.
 const js=read('public/js/tk2m-staff-priorities.js')+'\n'+read('public/js/tk2m-quick-communications.js');
 const css=read('public/css/tk2m-quick-communications.css')+'\n'+read('public/css/tk2m-staff-priorities.css');
 // Exercise the real priority-aware briefing query before rendering. A
 // database failure must fail at its cause rather than a modal timeout.
 const priorityBrief=await dailyBrief(db,20,afternoon,{includeActions:true,includePriorities:true});
 assert.equal(priorityBrief.prompts.afternoon.pending,true);
 assert.equal(priorityBrief.actionSummary.staffId,20);
 const context=await browser.newContext({viewport:{width:390,height:850}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',async route=>{
  const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
  if(url.pathname==='/qa-priority-brief')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:other,basePath:'',priorityPopup:false})+'</script><script>'+js+'</script></body></html>'});
  try{
   if(url.pathname==='/api/tk2m/priorities/assigned')return route.fulfill({json:await svc.assigned(db,other)});
   if(url.pathname==='/api/tk2m/communications/brief')return route.fulfill({json:await dailyBrief(db,20,afternoon,{includeActions:true,includePriorities:true})});
   if(url.pathname==='/api/tk2m/priorities')return route.fulfill({json:{...await svc.getMine(db,other,afternoon),csrf:'synthetic-csrf'}});
   const body=route.request().postDataJSON();
   if(url.pathname==='/api/tk2m/priorities/observe')return route.fulfill({json:await svc.observe(db,other,body,afternoon)});
   if(url.pathname==='/api/tk2m/priorities/submit')return route.fulfill({json:await svc.submitPlan(db,other,body,afternoon)});
  }catch(e){if(!e.status||e.status>=500)console.error('Priority browser fixture service failure:',url.pathname,e.code||'',e.message);return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
  return route.abort();
 });
 try{
  await page.goto('https://crm.tk2m.co.za/qa-priority-brief');await page.bringToFront();
  const dialog=page.locator('#tk2m-communications-brief');await dialog.waitFor({state:'visible'});
  await dialog.locator('[data-tk2m-brief-priorities]').getByText('Review stock',{exact:true}).waitFor();
  await dialog.getByRole('heading',{name:'Set My Priorities for Tomorrow'}).waitFor();
  await dialog.getByRole('combobox',{name:'Priority 1 source'}).selectOption('task:20');
  await dialog.getByRole('combobox',{name:'Priority 2 source'}).selectOption('manual');
  await dialog.getByRole('textbox',{name:'Own priority 2'}).fill('Order new stock');
  await dialog.getByRole('combobox',{name:'Priority 3 source'}).selectOption('manual');
  await dialog.getByRole('textbox',{name:'Own priority 3'}).fill('Check shop alarm');
  assert.equal(await dialog.getByRole('button',{name:'Dismiss without submitting'}).count(),1);
  const bounds=await dialog.locator('.tk2m-brief-card').boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=391);
  fs.mkdirSync(path.join(process.cwd(),'qa-upgrade-browser-evidence'),{recursive:true});
  await page.screenshot({path:path.join(process.cwd(),'qa-upgrade-browser-evidence','priority-16h30-mixed-plan-mobile.png'),fullPage:false});
  await dialog.getByRole('button',{name:'Save my three priorities'}).click();
  await dialog.getByText('Saved: 3 priorities for 2026-12-12.',{exact:false}).waitFor();
  await dialog.locator('.tk2m-prio-item').filter({hasText:'Order new stock'}).locator('summary').click();
  await dialog.getByRole('button',{name:'Received — continue'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
 }finally{await context.close();}
 const verified=(await svc.getMine(db,other,afternoon)).summary;assert.equal(verified.outstanding,3);assert.equal(verified.next.length,3);
 const [[dismissed]]=await db.query("SELECT COUNT(*) n FROM tk2m_priority_audit WHERE staff_id=20 AND event_type='dismissed' AND context_kind='afternoon' AND detail LIKE '%3/3'");assert.equal(Number(dismissed.n),1);
 console.log('TK2M_PRIORITY_RED_POPUP_MIXED_PLAN_MOBILE_DISMISSAL_PASS');
 await require('./qa-tk2m-early-priority-review').exercise(db,browser);
 await require('./qa-tk2m-owner-reminders').exercise(db,browser);
 // First-day/missed-plan recovery uses the same actual service and modal.
 // Run after existing fixtures so their independent planning counts are unchanged.
 const firstMorning=new Date('2026-12-15T05:00:00Z'),firstAfternoon=new Date('2026-12-15T14:30:00Z');
 const today='2026-12-15';
 const firstPlan=plan(today,[manual('QA morning order stationery'),manual('QA morning inspect supplies'),manual('QA morning prepare briefing')]);
 assert.equal((await svc.getMine(db,other,firstMorning)).summary.today.length,0);
 await assert.rejects(svc.submitPlan(db,other,firstPlan,firstAfternoon),/planning date changed/i);
 let currentBriefTime=firstMorning;
 const morningContext=await browser.newContext({viewport:{width:390,height:850}}),morningPage=await morningContext.newPage(),morningErrors=[];
 morningPage.on('pageerror',e=>morningErrors.push(e.message));
 await morningContext.route('**/*',async route=>{
  const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
  if(url.pathname==='/qa-morning-priority-brief')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><section id="qa-my-priorities"></section><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:other,basePath:'',priorityPopup:false})+'</script><script>'+js+'</script><script>window.Talk2MePriorities.mount(document.getElementById("qa-my-priorities"));</script></body></html>'});
  try{
   if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending')return route.fulfill({json:{ok:true,reminder:null}});
   if(url.pathname==='/api/tk2m/priorities/assigned')return route.fulfill({json:await svc.assigned(db,other)});
   if(url.pathname==='/api/tk2m/communications/brief')return route.fulfill({json:await dailyBrief(db,20,currentBriefTime,{includeActions:true,includePriorities:true,currentList:url.searchParams.get('view')==='current'})});
   if(url.pathname==='/api/tk2m/priorities')return route.fulfill({json:{...await svc.getMine(db,other,firstMorning),csrf:'synthetic-csrf'}});
   const body=route.request().postDataJSON();
   if(url.pathname==='/api/tk2m/priorities/observe')return route.fulfill({json:await svc.observe(db,other,body,firstMorning)});
   if(url.pathname==='/api/tk2m/priorities/submit')return route.fulfill({json:await svc.submitPlan(db,other,body,firstMorning)});
  }catch(e){if(!e.status||e.status>=500)console.error('Priority browser fixture service failure:',url.pathname,e.code||'',e.message);return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
  return route.abort();
 });
 try{
  await morningPage.goto('https://crm.tk2m.co.za/qa-morning-priority-brief');await morningPage.bringToFront();
  const dialog=morningPage.locator('#tk2m-communications-brief');await dialog.waitFor({state:'visible'});
  await dialog.locator('[data-tk2m-brief-priorities]').getByText('Review stock',{exact:true}).waitFor();
  await dialog.getByRole('heading',{name:'Set My Priorities for Today'}).waitFor();
  assert.equal(await dialog.locator('[data-tk2m-brief-priorities]').evaluate(node=>Boolean(node.compareDocumentPosition(document.querySelector('[data-tk2m-brief-planner]'))&Node.DOCUMENT_POSITION_FOLLOWING)),true);
  assert.equal(await dialog.locator('[data-tk2m-brief-list]').evaluate(node=>Boolean(node.compareDocumentPosition(document.querySelector('[data-tk2m-brief-planner]'))&Node.DOCUMENT_POSITION_FOLLOWING)),true);
  assert.equal(await dialog.getByRole('combobox',{name:'Priority 1 source'}).isVisible(),false,'Morning planner is optional and collapsed');
  await dialog.getByRole('button',{name:'Set my three priorities'}).click();
  for(let i=0;i<3;i++){
   await dialog.getByRole('combobox',{name:'Priority '+(i+1)+' source'}).selectOption('manual');
   await dialog.getByRole('textbox',{name:'Own priority '+(i+1)}).fill(firstPlan.choices[i].title);
  }
  await dialog.getByRole('button',{name:'Save my three priorities'}).click();
  await dialog.getByText('Saved: 3 priorities for '+today+'.',{exact:false}).waitFor();
  assert.equal((await svc.getMine(db,other,firstMorning)).summary.today.length,3);
  assert.equal((await svc.submitPlan(db,other,firstPlan,firstMorning)).replayed,true);
  await assert.rejects(svc.submitPlan(db,other,plan(today,[manual('Different A'),manual('Different B'),manual('Different C')]),firstMorning),/already been saved/i);
  await dialog.getByRole('button',{name:'Received — continue'}).click();
  await dialog.waitFor({state:'hidden'});
  const [[beforeReopen]]=await db.query("SELECT COUNT(*) n FROM tk2m_priority_audit WHERE staff_id=20 AND business_day=? AND context_kind='morning' AND event_type='dismissed'",[today]);
  assert.equal(Number(beforeReopen.n),1);
  await db.query("INSERT INTO staff_tasks VALUES (901,'task','Current list new instruction','normal','unread',20,10,CONCAT(?,' 07:01:00'),CONCAT(?,' 12:00:00'),NULL)",[today,today]);
  currentBriefTime=new Date('2026-12-15T05:01:00Z');
  const currentButton=morningPage.getByRole('button',{name:'View My List',exact:true});
  assert.equal(await currentButton.evaluate(b=>getComputedStyle(b).backgroundColor),'rgb(250, 240, 230)');
  assert.equal(await currentButton.evaluate(b=>getComputedStyle(b).color),'rgb(23, 101, 106)');
  assert.equal(await currentButton.evaluate(b=>getComputedStyle(b.parentElement).backgroundColor),'rgb(56, 168, 174)');
  const refreshButton=currentButton.locator('..').getByRole('button',{name:'Refresh',exact:true});
  assert.equal(await refreshButton.evaluate(b=>getComputedStyle(b).color),'rgb(23, 32, 43)');
  await currentButton.click();
  await dialog.getByRole('heading',{name:'MY CURRENT OUTSTANDING WORK'}).waitFor({state:'visible'});
  assert.equal(await dialog.locator('.tk2m-brief-red').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(56, 168, 174)');
  assert.equal(await dialog.locator('.tk2m-brief-red h2').evaluate(e=>getComputedStyle(e).color),'rgb(23, 32, 43)');
  assert.equal(await dialog.getByRole('button',{name:'Close My List',exact:true}).evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(56, 168, 174)');
  await dialog.getByText('CURRENT WORK — '+today+' 07:01 SAST',{exact:true}).waitFor();
  const card=dialog.locator('.tk2m-brief-card');
  const mobileBounds=await card.boundingBox();
  assert.ok(mobileBounds.x>=0&&mobileBounds.x+mobileBounds.width<=391,'Mobile card fits viewport');
  await morningPage.setViewportSize({width:1440,height:900});
  const desktopBounds=await card.boundingBox();
  assert.ok(Math.abs(desktopBounds.width-1440*.85)<=2,'Desktop popup fills 85% of viewport');
  assert.ok(desktopBounds.height<=900*.95+2,'Desktop popup fits 95% of viewport height');
  await morningPage.setViewportSize({width:1920,height:1080});
  const wideBounds=await card.boundingBox();
  assert.ok(Math.abs(wideBounds.width-1920*.85)<=2,'Full HD desktop scales with viewport');
  assert.equal(await dialog.locator('.tk2m-brief-actions').evaluate(e=>getComputedStyle(e).position),'sticky');
  await morningPage.setViewportSize({width:390,height:850});
  await dialog.locator('[data-tk2m-brief-list]').getByText('Current list new instruction',{exact:true}).waitFor();
  await dialog.locator('[data-tk2m-brief-accountability]').getByText('Current list new instruction',{exact:true}).waitFor();
  await dialog.getByRole('heading',{name:'Your work and upgrades'}).waitFor();
  await dialog.getByRole('heading',{name:'My Priorities',exact:true}).waitFor();
  assert.equal(await dialog.getByRole('heading',{name:'Set My Priorities for Today'}).count(),0);
  await dialog.getByRole('button',{name:'Close My List',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  const currentPriority=(await svc.getMine(db,other,firstMorning)).summary.today[0];
  await svc.resolvePriority(db,other,{id:currentPriority.id,outcome:'completed',note:'Synthetic completion after opening list'},firstMorning);
  await db.query("UPDATE staff_tasks SET status='completed',completed_at=CONCAT(?,' 07:02:00') WHERE id=901",[today]);
  await db.query("INSERT INTO staff_tasks VALUES (902,'task','Current list later instruction','normal','unread',20,10,CONCAT(?,' 07:03:00'),CONCAT(?,' 12:00:00'),NULL)",[today,today]);
  currentBriefTime=new Date('2026-12-15T05:03:00Z');
  await currentButton.click();
  await dialog.getByRole('heading',{name:'MY CURRENT OUTSTANDING WORK'}).waitFor();
  await dialog.getByText('CURRENT WORK — '+today+' 07:03 SAST',{exact:true}).waitFor();
  await dialog.locator('[data-tk2m-brief-list]').getByText('Current list later instruction',{exact:true}).waitFor();
  assert.equal(await dialog.getByText('Current list new instruction',{exact:true}).count(),0);
  assert.equal(await dialog.getByText(currentPriority.title,{exact:true}).count(),0);
  await dialog.getByRole('button',{name:'Close My List',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await db.query('DELETE FROM staff_tasks WHERE id IN (901,902)');
  const [[afterReopen]]=await db.query("SELECT COUNT(*) n FROM tk2m_priority_audit WHERE staff_id=20 AND business_day=? AND context_kind='morning' AND event_type='dismissed'",[today]);
  assert.equal(Number(afterReopen.n),1,'Voluntary view cannot create a duplicate morning acknowledgment');
  assert.equal((await svc.getMine(db,other,firstMorning)).summary.today.length,3);
  assert.deepEqual(morningErrors,[]);
  console.log('TK2M_REOPEN_MORNING_LIST_PRESERVES_SCHEDULED_ACK_AND_PRIORITIES_PASS');
 }finally{await morningContext.close();}
 console.log('TK2M_MORNING_OPTIONAL_BOTTOM_PLANNER_FIRST_DAY_ATOMIC_PRESERVATION_PASS');
 // Owner "Assign Priority" must open as a centred pop-up that stays fully
 // visible in a reduced desktop window and on a phone, then close on send.
 const ownerJs=read('public/js/tk2m-staff-priorities.js'),ownerCss=read('public/css/tk2m-staff-priorities.css');
 const popupInstruction='QA owner pop-up assignment',cancelledInstruction='QA cancelled pop-up draft';
 const ownerContext=await browser.newContext({viewport:{width:1024,height:560}}),ownerPage=await ownerContext.newPage(),ownerErrors=[];
 ownerPage.on('pageerror',e=>ownerErrors.push(e.message));
 await ownerContext.route('**/*',async route=>{
  const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
  if(url.pathname==='/qa-owner-assign')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+ownerCss+'</style></head><body style="margin:0"><div style="height:500px">Calendar placeholder</div><section id="qa-owner-priorities"></section><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:owner,basePath:''})+'</script><script>'+ownerJs+'</script><script>window.Talk2MePriorities.mount(document.getElementById("qa-owner-priorities"));</script></body></html>'});
  try{
   const method=route.request().method();
   if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending')return route.fulfill({json:{ok:true,reminder:null}});
   if(url.pathname==='/api/tk2m/priorities/assigned'&&method==='GET')return route.fulfill({json:{...await svc.assigned(db,owner,Object.fromEntries(url.searchParams)),csrf:'synthetic-csrf'}});
   if(url.pathname==='/api/tk2m/priorities'&&method==='GET')return route.fulfill({json:{...await svc.getMine(db,owner),csrf:'synthetic-csrf'}});
   if(url.pathname==='/api/tk2m/priorities/assigned'&&method==='POST')return route.fulfill({json:await svc.assign(db,owner,route.request().postDataJSON())});
   if(url.pathname==='/api/tk2m/priorities/assigned/important'&&method==='POST')return route.fulfill({json:await svc.setImportant(db,owner,route.request().postDataJSON())});
  }catch(e){if(!e.status||e.status>=500)console.error('Owner assign fixture service failure:',url.pathname,e.code||'',e.message);return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
  return route.abort();
 });
 try{
  await ownerPage.goto('https://crm.tk2m.co.za/qa-owner-assign');
  const open=ownerPage.getByRole('button',{name:'Assign Priority',exact:true});await open.waitFor();
  const popup=ownerPage.getByRole('dialog',{name:'Assign Priority'});
  const fits=async(width,height,label)=>{
   const box=await popup.boundingBox();
   assert.ok(box&&box.x>=0&&box.y>=0&&box.x+box.width<=width+1&&box.y+box.height<=height+1,label+': pop-up fits the window');
   assert.ok(Math.abs(box.x+box.width/2-width/2)<=2,label+': pop-up is centred');
   const sendBox=await popup.getByRole('button',{name:'Send priority',exact:true}).boundingBox();
   assert.ok(sendBox&&sendBox.y>=0&&sendBox.y+sendBox.height<=height+1,label+': Send is visible without scrolling the page');
  };
  await open.click();await popup.waitFor({state:'visible'});
  await fits(1024,560,'Reduced desktop window');
  // Same teal header as the other priority pop-ups; "Choose staff" sits inside its box.
  assert.equal(await popup.locator('.tk2m-prio-assign-head').evaluate(e=>getComputedStyle(e).backgroundColor),'rgb(56, 168, 174)','Assign pop-up header is priority teal');
  const fieldBox=await popup.locator('fieldset').boundingBox(),legendBox=await popup.locator('fieldset > legend').boundingBox();
  assert.ok(legendBox.y>=fieldBox.y+1&&legendBox.x>=fieldBox.x+1,'Choose staff is inside the staff box, not on its border');
  const firstChoice=await popup.getByRole('checkbox').first().boundingBox();
  assert.ok(firstChoice.y>=legendBox.y+legendBox.height-1,'Staff names start below Choose staff');
  await popup.getByRole('checkbox',{name:'QA Staff B'}).check();
  await popup.getByRole('textbox',{name:'Instruction'}).fill(cancelledInstruction);
  await popup.getByRole('button',{name:'Cancel',exact:true}).click();
  await popup.waitFor({state:'hidden'});
  await open.click();await popup.waitFor({state:'visible'});
  assert.equal(await popup.getByRole('checkbox',{name:'QA Staff B'}).isChecked(),false,'Cancelled draft recipients are cleared');
  assert.equal(await popup.getByRole('textbox',{name:'Instruction'}).inputValue(),'','Cancelled draft text is cleared');
  await ownerPage.keyboard.press('Escape');await popup.waitFor({state:'hidden'});
  await open.click();await popup.waitFor({state:'visible'});
  await popup.getByRole('textbox',{name:'Instruction'}).fill(popupInstruction);
  await popup.getByRole('button',{name:'Send priority',exact:true}).click();
  await popup.getByText('Choose at least one staff member.',{exact:true}).waitFor();
  assert.equal(await popup.isVisible(),true,'Validation stays inside the open pop-up');
  await popup.getByRole('checkbox',{name:'QA Staff B'}).check();
  await popup.getByRole('checkbox',{name:/Important — show first/}).check();
  await popup.getByRole('button',{name:'Send priority',exact:true}).click();
  await popup.waitFor({state:'hidden'});
  const [[starred]]=await db.query('SELECT important FROM tk2m_owner_priorities WHERE instruction=?',[popupInstruction]);
  assert.equal(Number(starred.important),1,'Important stored with the priority');
  await ownerPage.getByText('Priority assigned to 1 staff.',{exact:true}).waitFor();
  await ownerPage.getByText(popupInstruction,{exact:true}).first().waitFor();
  // Owner attention section lists the new, not yet acknowledged priority, and
  // each staff member has a button that opens a large pop-up with their list.
  const attentionBox=ownerPage.locator('.tk2m-prio-attention');
  await attentionBox.getByText(popupInstruction,{exact:true}).waitFor();
  await attentionBox.getByText(/1 not acknowledged|[0-9]+ not acknowledged/).first().waitFor();
  const firstAttention=attentionBox.locator('.tk2m-prio-card').first();
  await firstAttention.getByText(popupInstruction,{exact:true}).waitFor();
  await firstAttention.getByText('⭐ Important').waitFor();
  await attentionBox.getByRole('button',{name:/QA Staff B — /}).click();
  const staffPopup=ownerPage.getByRole('dialog',{name:'QA Staff B — Owner Priorities'});
  await staffPopup.waitFor({state:'visible'});
  await staffPopup.getByText(popupInstruction,{exact:true}).waitFor();
  await staffPopup.getByText(/Not acknowledged/).first().waitFor();
  const starCard=staffPopup.locator('.tk2m-prio-card').filter({hasText:popupInstruction});
  await starCard.getByRole('button',{name:'Remove important'}).click();
  await starCard.getByRole('button',{name:'⭐ Mark important'}).waitFor();
  const [[unstarred]]=await db.query('SELECT important FROM tk2m_owner_priorities WHERE instruction=?',[popupInstruction]);
  assert.equal(Number(unstarred.important),0,'Owner can remove Important from the per-staff pop-up');
  const staffBox=await staffPopup.boundingBox();
  assert.ok(staffBox.width>=1024*.85&&staffBox.x>=0&&staffBox.x+staffBox.width<=1025&&staffBox.y+staffBox.height<=561,'Per-staff pop-up is large and inside the window');
  await staffPopup.getByRole('button',{name:'Close',exact:true}).click();
  await staffPopup.waitFor({state:'detached'});
  // Staff acknowledges on another machine: Refresh must update the Owner view without a page reload.
  const [[sentRow]]=await db.query('SELECT id FROM tk2m_owner_priorities WHERE instruction=?',[popupInstruction]);
  await svc.advance(db,{id:20,role:'staff'},{id:sentRow.id,step:'acknowledge'});
  await ownerPage.getByRole('button',{name:'Refresh',exact:true}).click();
  await attentionBox.locator('.tk2m-prio-card').filter({hasText:popupInstruction}).getByText(/Acknowledged/).waitFor({timeout:5000});
  console.log('TK2M_OWNER_VIEW_REFRESHES_AFTER_STAFF_ACKNOWLEDGES_PASS');
  // Without any click, the shown Outstanding assignments list catches up on its own.
  await svc.advance(db,{id:20,role:'staff'},{id:sentRow.id,step:'waiting',note:'QA auto refresh'});
  const reportCard=ownerPage.locator('.tk2m-prio-assigned h4',{hasText:'Outstanding assignments'}).locator('xpath=..').locator('.tk2m-prio-card').filter({hasText:popupInstruction});
  await reportCard.getByText('Note: QA auto refresh',{exact:true}).waitFor({timeout:45000});
  console.log('TK2M_OUTSTANDING_ASSIGNMENTS_LIST_AUTO_REFRESH_PASS');
  console.log('TK2M_OWNER_ATTENTION_AND_PER_STAFF_POPUP_PASS');
  const [sent]=await db.query('SELECT sender_id,staff_id FROM tk2m_owner_priorities WHERE instruction=?',[popupInstruction]);
  assert.deepEqual(sent.map(r=>[Number(r.sender_id),Number(r.staff_id)]),[[1,20]],'Exactly one priority from the Owner to the chosen staff member');
  const [[cancelled]]=await db.query('SELECT COUNT(*) n FROM tk2m_owner_priorities WHERE instruction=?',[cancelledInstruction]);
  assert.equal(Number(cancelled.n),0,'Cancelled draft was never sent');
  // Staff: new Owner Priority pops up and must be acknowledged; then waiting / completed.
  const ackStaff={id:41,role:'staff'},ackInstruction='QA pop-up acknowledge';
  await svc.assign(db,owner,{requestId:require('crypto').randomUUID(),instruction:ackInstruction,recipients:[41],due:'2099-12-31',important:true});
  const ackContext=await browser.newContext({viewport:{width:1024,height:560}}),ackPage=await ackContext.newPage(),ackErrors=[];
  ackPage.on('pageerror',e=>ackErrors.push(e.message));
  await ackContext.route('**/*',async route=>{
   const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
   if(url.pathname==='/qa-staff-ack')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+ownerCss+'</style></head><body><section id="qa-staff-priorities"></section><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:ackStaff,basePath:''})+'</script><script>'+ownerJs+'</script><script>window.Talk2MePriorities.mount(document.getElementById("qa-staff-priorities"));</script></body></html>'});
   try{
    const method=route.request().method();
    if(url.pathname==='/api/tk2m/priorities/assigned'&&method==='GET')return route.fulfill({json:{...await svc.assigned(db,ackStaff,Object.fromEntries(url.searchParams)),csrf:'synthetic-csrf'}});
    if(url.pathname==='/api/tk2m/priorities'&&method==='GET')return route.fulfill({json:{...await svc.getMine(db,ackStaff),csrf:'synthetic-csrf'}});
    if(url.pathname==='/api/tk2m/priorities/assigned/status'&&method==='POST')return route.fulfill({json:await svc.advance(db,ackStaff,route.request().postDataJSON())});
   }catch(e){if(!e.status||e.status>=500)console.error('Staff acknowledge fixture service failure:',url.pathname,e.code||'',e.message);return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
   return route.abort();
  });
  try{
   await ackPage.goto('https://crm.tk2m.co.za/qa-staff-ack');
   const ackPopup=ackPage.getByRole('dialog',{name:'New priority from the Owner'});
   await ackPopup.waitFor({state:'visible',timeout:10000});
   await ackPopup.getByText(ackInstruction,{exact:true}).waitFor();
   await ackPopup.getByText('⭐ Important').waitFor();
   await ackPage.keyboard.press('Escape');
   assert.equal(await ackPopup.isVisible(),true,'Escape cannot skip acknowledgement');
   await ackPopup.getByRole('button',{name:'Acknowledge',exact:true}).click();
   await ackPopup.waitFor({state:'hidden'});
   const [[acked]]=await db.query('SELECT read_at,acknowledged_at,started_at,completed_at FROM tk2m_owner_priorities WHERE instruction=?',[ackInstruction]);
   assert.ok(acked.read_at&&acked.acknowledged_at&&!acked.started_at&&!acked.completed_at,'Acknowledge records seen and accepted only');
   const ackCard=ackPage.locator('.tk2m-prio-assigned .tk2m-prio-card').filter({hasText:ackInstruction});
   await ackCard.getByText(/· Acknowledged/).waitFor();
   assert.equal(await ackCard.getByRole('button',{name:'Acknowledge',exact:true}).count(),0);
   await ackCard.getByRole('button',{name:'Action taken – waiting',exact:true}).click();
   await ackCard.getByRole('textbox',{name:'Waiting note (optional)'}).fill('QA phoned client, waiting for reply');
   await ackCard.getByRole('button',{name:'Save – waiting',exact:true}).click();
   await ackCard.getByText(/Action taken – waiting since/).waitFor();
   await ackCard.getByText('Note: QA phoned client, waiting for reply',{exact:true}).waitFor();
   const [[noted]]=await db.query('SELECT waiting_note FROM tk2m_owner_priorities WHERE instruction=?',[ackInstruction]);
   assert.equal(noted.waiting_note,'QA phoned client, waiting for reply');
   assert.equal(await ackCard.getByRole('button').count(),1,'Only Completed remains while waiting');
   await ackCard.getByRole('button',{name:'Completed',exact:true}).click();
   await ackCard.waitFor({state:'detached'});
   const [[finished]]=await db.query('SELECT started_at,completed_at FROM tk2m_owner_priorities WHERE instruction=?',[ackInstruction]);
   assert.ok(finished.started_at&&finished.completed_at);
   assert.deepEqual(ackErrors,[]);
   console.log('TK2M_STAFF_ACKNOWLEDGE_POPUP_WAITING_COMPLETED_BROWSER_PASS');
  }finally{
   await ackContext.close();
   await db.query('DELETE FROM tk2m_owner_priorities WHERE instruction=?',[ackInstruction]);
  }
  await ownerPage.setViewportSize({width:390,height:700});
  await open.click();await popup.waitFor({state:'visible'});
  await fits(390,700,'Phone');
  await popup.getByRole('button',{name:'Cancel',exact:true}).click();await popup.waitFor({state:'hidden'});
  assert.deepEqual(ownerErrors,[]);
  console.log('TK2M_OWNER_ASSIGN_PRIORITY_CENTRED_POPUP_PASS');
 }finally{
  await ownerContext.close();
  await db.query('DELETE FROM tk2m_owner_priorities WHERE instruction IN (?,?)',[popupInstruction,cancelledInstruction]);
 }
}
module.exports={migrate,exercise};
