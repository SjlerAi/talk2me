'use strict';
// Synthetic MariaDB and isolated Chromium only. The dispatch service, actual
// red reminder modules and Owner control page are exercised together.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),ejs=require('ejs');
const svc=require('../src/services/tk2m-owner-reminders'),priority=require('../src/services/tk2m-staff-priorities'),{dailyBrief}=require('../src/services/tk2m-communications-brief');
const owner={id:1,role:'owner'},manager={id:2,role:'manager'},staff={id:20,role:'staff'},other={id:10,role:'staff'};
const now=new Date('2026-12-11T14:45:00Z');
const opts={includeActions:true,includePriorities:true,includeEarly:true,includeTeam:false};
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
const op=()=>crypto.randomUUID();
async function exercise(db,browser){
 const [[identity]]=await db.query('SELECT DATABASE() db');assert.equal(identity.db,'tk2m_staff_action_brief_qa');
 const businessSnapshot=async()=>{const [rows]=await db.query("SELECT id,assigned_to,status FROM staff_tasks ORDER BY id");const [plans]=await db.query("SELECT id,staff_id,state FROM tk2m_staff_priorities ORDER BY id");const [acks]=await db.query("SELECT * FROM staff_attention_acknowledgments WHERE source_kind NOT IN ('morning','afternoon','owner_morn_req','owner_aft_req','owner_morn_cov','owner_aft_cov','early_brief_req','early_brief_done') ORDER BY id");return JSON.stringify({rows,plans,acks});};
 const baseline=await businessSnapshot(),a={clientId:op(),clientSince:0},b={clientId:op(),clientSince:0},fresh={clientId:op(),clientSince:0};
 const available=await svc.list(db,owner,now);assert.ok(available.recipients.some(x=>x.id===2));assert.ok(available.recipients.some(x=>x.id===20));assert.ok(!available.recipients.some(x=>[30,31].includes(x.id)));
 await assert.rejects(svc.list(db,manager,now),/Owner access/i);
 await assert.rejects(svc.send(db,manager,{kind:'afternoon',staffIds:[20],operationId:op()},now),/Owner access/i);
 await assert.rejects(svc.send(db,owner,{kind:'afternoon',staffIds:[2,30],operationId:op()},now),/no longer available/i);
 assert.equal((await svc.pending(db,manager,a,now)).reminder,null);
 // Legacy backlog: a previous-day dispatch replayed and dismissed today
 // must not suppress today's actual 16:30 review, or reappear on login.
 const yesterday=new Date('2026-12-10T14:45:00Z'),legacy={id:40,role:'staff'};
 const old=(await svc.send(db,owner,{kind:'afternoon',staffIds:[40],operationId:op()},yesterday)).requestIds[0];
 const oldPending=(await svc.send(db,owner,{kind:'afternoon',staffIds:[40],operationId:op()},yesterday)).requestIds[0];
 await db.execute("INSERT INTO tk2m_priority_audit (staff_id,actor_staff_id,business_day,context_kind,view_id,event_type,priority_id,detail) VALUES (40,40,'2026-12-11','afternoon',?,'dismissed',0,?)",[op(),'Owner reminder #'+old+' '+a.clientId+' dismissed; legacy replay']);
 assert.equal((await svc.pending(db,legacy,a,now)).reminder,null);
 assert.equal((await svc.pending(db,legacy,fresh,now)).reminder,null);
 await assert.rejects(svc.recipientRequest(db,legacy,oldPending,a.clientId,now),/unavailable/i);
 assert.equal(await svc.slotAcknowledged(db,40,'afternoon',now),false);
 assert.equal((await dailyBrief(db,40,now,opts)).prompts.afternoon.pending,true);
 assert.ok((await svc.list(db,owner,now)).history.find(x=>x.id===oldPending).expired);
 const first={kind:'afternoon',staffIds:[2],operationId:op()};
 const sent=await svc.send(db,owner,first,now),rid=sent.requestIds[0];assert.equal(sent.requested,1);assert.equal(sent.replayed,false);
 assert.deepEqual((await svc.send(db,owner,first,now)).requestIds,[rid]);
 await assert.rejects(svc.send(db,owner,{...first,staffIds:[2,20]},now),/different selection/i);
 assert.equal((await svc.pending(db,other,a,now)).reminder,null);
 await assert.rejects(svc.recipientRequest(db,other,rid,a.clientId,now),/unavailable/i);
 await assert.rejects(svc.observe(db,other,{requestId:rid,clientId:a.clientId,event:'displayed'},now),/unavailable/i);
 await assert.rejects(svc.observe(db,manager,{requestId:rid,clientId:a.clientId,event:'dismissed',viewId:op()},now),/not been observed/i);
 const display=async(rid,c)=>svc.observe(db,manager,{requestId:rid,clientId:c.clientId,event:'displayed'},now);
 const dismiss=async(rid,c,vid)=>svc.observe(db,manager,{requestId:rid,clientId:c.clientId,event:'dismissed',viewId:vid,elapsedMs:5},now);
 const va=await display(rid,a);assert.equal((await display(rid,a)).viewId,va.viewId);
 await assert.rejects(dismiss(rid,b,va.viewId),/not been observed/i);
 const vb=await display(rid,b);assert.notEqual(va.viewId,vb.viewId);
 // Both browsers already have the same review; two deliberate sends
 // while it remains open are covered by ONE genuine acknowledgement.
 const queued=await Promise.all([svc.send(db,owner,{kind:'afternoon',staffIds:[2],operationId:op()},now),svc.send(db,owner,{kind:'afternoon',staffIds:[2],operationId:op()},now)]);
 const queuedIds=queued.flatMap(x=>x.requestIds),latest=Math.max(...queuedIds);
 for(const c of [a,b,fresh])assert.equal((await svc.pending(db,manager,c,now)).reminder.id,latest);
 assert.equal((await svc.recipientRequest(db,manager,rid,a.clientId,now)).id,rid);
 assert.ok((await dismiss(rid,a,va.viewId)).acknowledged);
 for(const c of [a,b,fresh])assert.equal((await svc.pending(db,manager,c,now)).reminder,null);
 assert.equal((await dailyBrief(db,2,now,opts)).prompts.afternoon.pending,false);
 await assert.rejects(svc.recipientRequest(db,manager,latest,fresh.clientId,now),/unavailable/i);
 assert.equal((await display(latest,fresh)).closed,true);
 let history=(await svc.list(db,owner,now)).history;
 const actual=history.find(x=>x.id===rid);assert.equal(actual.displayed,2);assert.equal(actual.dismissed,1);assert.equal(actual.covered,true);
 for(const id of queuedIds){const h=history.find(x=>x.id===id);assert.equal(h.displayed,0);assert.equal(h.dismissed,0);assert.equal(h.covered,true);}
 // A new intentional send AFTER acknowledgement is deliverable, but a
 // stale already-open view must not consume it or manufacture another ack.
 const resend=(await svc.send(db,owner,{kind:'afternoon',staffIds:[2],operationId:op()},now)).requestIds[0];
 assert.equal((await svc.pending(db,manager,fresh,now)).reminder.id,resend);
 assert.equal((await dismiss(rid,b,vb.viewId)).replayed,true);
 assert.equal((await svc.pending(db,manager,b,now)).reminder.id,resend);
 const v=await display(resend,fresh);assert.ok((await dismiss(resend,fresh,v.viewId)).acknowledged);
 for(const c of [a,b,fresh])assert.equal((await svc.pending(db,manager,c,now)).reminder,null);
 const report=await priority.ownerAuditReport(db,owner,{first:'2026-12-11',last:'2026-12-11',days:1,staffId:2},[{id:2,full_name:'QA Manager'}]);
 assert.equal(report.rows[0].manualReminders.dismissed,2);assert.equal(report.rows[0].afternoon.dismissed,0);
 // Scheduled review and manual trigger share a slot; a late stale
 // scheduled close cannot consume an intentional resend.
 const morning=new Date('2026-12-11T05:00:00Z'),scheduled={id:41,role:'staff'};
 const scheduledA=await priority.observe(db,scheduled,{context:'morning',event:'displayed'},morning);
 const scheduledB=await priority.observe(db,scheduled,{context:'morning',event:'displayed'},morning);
 const concurrent=(await svc.send(db,owner,{kind:'morning',staffIds:[41],operationId:op()},morning)).requestIds[0];
 const afternoonRequest=(await svc.send(db,owner,{kind:'afternoon',staffIds:[41],operationId:op()},morning)).requestIds[0];
 assert.equal((await svc.pending(db,scheduled,a,morning)).reminder.id,concurrent);
 assert.ok((await priority.observe(db,scheduled,{context:'morning',event:'dismissed',viewId:scheduledA.viewId},morning)).acknowledged);
 assert.equal((await dailyBrief(db,41,morning,opts)).prompts.morning.pending,false);
 assert.equal((await svc.pending(db,scheduled,a,morning)).reminder.id,afternoonRequest,'Different slot must remain pending');
 const morningResend=(await svc.send(db,owner,{kind:'morning',staffIds:[41],operationId:op()},morning)).requestIds[0];
 assert.equal((await priority.observe(db,scheduled,{context:'morning',event:'dismissed',viewId:scheduledB.viewId},morning)).replayed,true);
 assert.equal((await svc.pending(db,scheduled,a,morning)).reminder.id,morningResend);
 for(const id of [morningResend,afternoonRequest]){
  const seen=await svc.observe(db,scheduled,{requestId:id,clientId:a.clientId,event:'displayed'},morning);
  assert.ok((await svc.observe(db,scheduled,{requestId:id,clientId:a.clientId,event:'dismissed',viewId:seen.viewId},morning)).acknowledged);
 }
 assert.equal((await svc.pending(db,scheduled,fresh,now)).reminder,null);
 assert.equal((await dailyBrief(db,41,now,opts)).prompts.afternoon.pending,false);
 history=(await svc.list(db,owner,now)).history;
 const combined=history.find(x=>x.id===concurrent);assert.equal(combined.covered,true);assert.equal(combined.displayed,0);assert.equal(combined.dismissed,0);
 assert.equal(await businessSnapshot(),baseline);
 console.log('TK2M_OWNER_REMINDER_GLOBAL_ACK_COALESCING_EXPIRY_DISTINCT_SLOTS_RESEND_AUTH_PASS');

 // Actual HTTP auth and CSRF (not merely direct service calls).
 const dbPath=require.resolve('../src/config/db'),cached=require.cache[dbPath],routePath=require.resolve('../src/routes/tk2m-staff-priorities'),oldRoute=require.cache[routePath],oldMode=process.env.CRM_LIVE_MODE;
 require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};delete require.cache[routePath];process.env.CRM_LIVE_MODE='true';
 const express=require('express'),{businessDate}=require('../src/middleware/auth'),app=express();app.use(express.json());
 const sessions={owner:{user:owner,loginDate:businessDate()},staff:{user:staff,loginDate:businessDate()},manager:{user:manager,loginDate:businessDate()}};
 app.use((req,res,next)=>{req.session=sessions[req.get('X-QA-Actor')]||{};next();});app.use(require(routePath));app.use((error,req,res,next)=>res.status(500).json({error:error.code||error.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise((r,j)=>{server.once('listening',r);server.once('error',j);});
 try{
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/tk2m/priorities/owner-reminders';
  const call=(who,body,csrf)=>fetch(endpoint,{redirect:'manual',method:body?'POST':'GET',headers:{'X-QA-Actor':who||'',...(body?{'Content-Type':'application/json','X-TK2M-Priority-CSRF':csrf||''}:{})},...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await call('')).status,302);assert.equal((await call('staff')).status,403);assert.equal((await call('manager')).status,403);
  const got=await call('owner');assert.equal(got.status,200);const data=await got.json();assert.match(data.csrf,/^[a-f0-9]{64}$/);
  assert.equal((await call('owner',{kind:'morning',staffIds:[20],operationId:op()},'bad')).status,403);
 }finally{await new Promise(r=>server.close(r));if(cached)require.cache[dbPath]=cached;else delete require.cache[dbPath];if(oldRoute)require.cache[routePath]=oldRoute;else delete require.cache[routePath];if(oldMode===undefined)delete process.env.CRM_LIVE_MODE;else process.env.CRM_LIVE_MODE=oldMode;}
 console.log('TK2M_OWNER_REMINDER_HTTP_AUTH_CSRF_PASS');

 const scripts=read('public/js/tk2m-staff-priorities.js')+'\n'+read('public/js/tk2m-quick-communications.js');
 const css=read('public/css/tk2m-quick-communications.css')+'\n'+read('public/css/tk2m-staff-priorities.css');
 const contexts=[],errors=[],seen=new Set();
 async function openRecipient(width){
  const context=await browser.newContext({viewport:{width,height:850}});contexts.push(context);const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  await context.route('**/*',async route=>{
   const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
   if(url.pathname==='/qa-owner-reminder-recipient')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:staff,basePath:''})+'</script><script>'+scripts+'</script></body></html>'});
   try{
    if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending'){seen.add(width);return route.fulfill({json:await svc.pending(db,staff,Object.fromEntries(url.searchParams),now)});}
    if(url.pathname==='/api/tk2m/communications/brief'){
     const manual=url.searchParams.has('reminderId')?await svc.recipientRequest(db,staff,url.searchParams.get('reminderId'),url.searchParams.get('clientId'),now):null;
     return route.fulfill({json:await dailyBrief(db,20,now,{...opts,manual})});
    }
    if(url.pathname==='/api/tk2m/priorities')return route.fulfill({json:{...await priority.getMine(db,staff,now),csrf:'synthetic-csrf'}});
    if(url.pathname==='/api/tk2m/priorities/owner-reminders/observe')return route.fulfill({json:await svc.observe(db,staff,route.request().postDataJSON(),now)});
   }catch(e){return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
   return route.abort();
  });
  await page.goto('https://crm.tk2m.co.za/qa-owner-reminder-recipient');return page;
 }
 try{
  const p1=await openRecipient(1280);
  for(let i=0;i<50&&!seen.has(1280);i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(seen.has(1280),'Recipient client must be polling before send');
  assert.equal(await p1.locator('#tk2m-communications-brief').isVisible(),false);
  const c=await browser.newContext({viewport:{width:900,height:800}});contexts.push(c);const admin=await c.newPage();
  admin.on('pageerror',e=>errors.push(e.message));
  await c.route('**/*',async route=>{
   const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
   if(url.pathname==='/qa-owner-reminder-control')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body>'+ejs.render(read('views/tk2m-owner-reminders.ejs'),{basePath:'',reminderCsrf:'synthetic-csrf',assetVersion:'qa'})+'</body></html>'});
   if(url.pathname==='/public/js/tk2m-owner-reminders.js')return route.fulfill({contentType:'application/javascript',body:read('public/js/tk2m-owner-reminders.js')});
   if(url.pathname==='/api/tk2m/priorities/owner-reminders')return route.fulfill({json:route.request().method()==='POST'?await svc.send(db,owner,route.request().postDataJSON(),now):{...await svc.list(db,owner,now),csrf:'synthetic-csrf'}});
   return route.abort();
  });
  await admin.goto('https://crm.tk2m.co.za/qa-owner-reminder-control');
  await admin.getByRole('checkbox',{name:'All active staff (including Owners)'}).check();assert.ok(await admin.getByRole('checkbox',{name:'QA Staff B (staff)'}).isChecked());
  await admin.getByRole('checkbox',{name:'All active staff (including Owners)'}).uncheck();
  await admin.getByRole('checkbox',{name:'QA Staff B (staff)'}).check();
  const sendButton=admin.getByRole('button',{name:'Send live pop-up now'});
  async function sendFromControl(){
   await admin.bringToFront();
   const [response]=await Promise.all([admin.waitForResponse(r=>r.url().endsWith('/api/tk2m/priorities/owner-reminders')&&r.request().method()==='POST'),sendButton.click()]);
   assert.equal(response.status(),200);await admin.getByText('1 live reminder(s) requested.',{exact:false}).waitFor();return (await response.json()).requestIds[0];
  }
  const firstBrowserRequest=await sendFromControl();
  await p1.bringToFront();await p1.locator('#tk2m-communications-brief').waitFor({state:'visible',timeout:18000});
  const combinedBrowserRequest=await sendFromControl();
  async function verifyAndDismiss(page,kind){
   await page.bringToFront();const dialog=page.locator('#tk2m-communications-brief');
   await dialog.waitFor({state:'visible',timeout:18000});
   await dialog.getByText(kind==='morning'?'DAILY START-UP REVIEW — OWNER REQUESTED':'16:30 DAILY FOLLOW-UP — OWNER REQUESTED',{exact:true}).waitFor();
   if(kind==='afternoon')await dialog.getByRole('heading',{name:'Set My Priorities for Tomorrow'}).waitFor();
   await dialog.getByRole('button',{name:/Received — continue|Dismiss without submitting/}).click();
   await dialog.waitFor({state:'hidden'});return dialog;
  }
  await verifyAndDismiss(p1,'afternoon');
  assert.equal((await svc.pending(db,staff,fresh,now)).reminder,null);
  await p1.context().close();
  // Fresh independent login on mobile cannot replay a covered dispatch.
  const p2=await openRecipient(390);await p2.bringToFront();
  for(let i=0;i<50&&!seen.has(390);i++)await new Promise(r=>setTimeout(r,100));
  assert.ok(seen.has(390));assert.equal(await p2.locator('#tk2m-communications-brief').isVisible(),false);
  const newAfternoon=await sendFromControl();await verifyAndDismiss(p2,'afternoon');
  assert.equal((await svc.pending(db,staff,fresh,now)).reminder,null);
  await admin.bringToFront();await admin.locator('#reminder-kind').selectOption('morning');
  const newMorning=await sendFromControl();await verifyAndDismiss(p2,'morning');
  assert.equal((await svc.pending(db,staff,fresh,now)).reminder,null);
  const rows=(await svc.list(db,owner,now)).history.filter(h=>h.staffId===20);assert.equal(rows.length,4);assert.equal(rows.filter(h=>h.kind==='afternoon').length,3);
  assert.ok(rows.every(h=>h.covered));
  for(const id of [firstBrowserRequest,newAfternoon,newMorning]){const h=rows.find(r=>r.id===id);assert.equal(h.displayed,1);assert.equal(h.dismissed,1);}
  const coalesced=rows.find(r=>r.id===combinedBrowserRequest);assert.equal(coalesced.displayed,0);assert.equal(coalesced.dismissed,0);
  assert.deepEqual(errors,[]);assert.equal(await businessSnapshot(),baseline);
 }finally{for(const c of contexts.reverse())await c.close().catch(()=>{});}
 console.log('TK2M_OWNER_REMINDER_REAL_CONTROL_COALESCED_RELOGIN_RESEND_MOBILE_BOTH_TYPES_PASS');
}
module.exports={exercise};
