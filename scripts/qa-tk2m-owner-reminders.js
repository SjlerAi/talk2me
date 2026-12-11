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
 const businessSnapshot=async()=>{const [rows]=await db.query("SELECT id,assigned_to,status FROM staff_tasks ORDER BY id");const [plans]=await db.query("SELECT id,staff_id,state FROM tk2m_staff_priorities ORDER BY id");const [acks]=await db.query("SELECT * FROM staff_attention_acknowledgments WHERE source_kind IN ('morning','afternoon') ORDER BY id");return JSON.stringify({rows,plans,acks});};
 const baseline=await businessSnapshot(),a={clientId:op(),clientSince:0},b={clientId:op(),clientSince:0};
 const available=await svc.list(db,owner);assert.ok(available.recipients.some(x=>x.id===2));assert.ok(available.recipients.some(x=>x.id===20));assert.ok(!available.recipients.some(x=>[30,31].includes(x.id)));
 await assert.rejects(svc.list(db,manager),/Owner access/i);
 await assert.rejects(svc.send(db,manager,{kind:'afternoon',staffIds:[20],operationId:op()}),/Owner access/i);
 await assert.rejects(svc.send(db,owner,{kind:'afternoon',staffIds:[2,30],operationId:op()}),/no longer available/i);
 assert.equal((await svc.pending(db,manager,a)).reminder,null);
 const first={kind:'afternoon',staffIds:[2],operationId:op()};
 const sent=await svc.send(db,owner,first),rid=sent.requestIds[0];assert.equal(sent.requested,1);assert.equal(sent.replayed,false);
 assert.deepEqual((await svc.send(db,owner,first)).requestIds,[rid]);
 await assert.rejects(svc.send(db,owner,{...first,staffIds:[2,20]}),/different selection/i);
 assert.equal((await svc.pending(db,other,a)).reminder,null);
 await assert.rejects(svc.recipientRequest(db,other,rid,a.clientId),/unavailable/i);
 await assert.rejects(svc.observe(db,other,{requestId:rid,clientId:a.clientId,event:'displayed'},now),/unavailable/i);
 await assert.rejects(svc.observe(db,manager,{requestId:rid,clientId:a.clientId,event:'dismissed',viewId:op()},now),/not been observed/i);
 const display=async(rid,c)=>svc.observe(db,manager,{requestId:rid,clientId:c.clientId,event:'displayed'},now);
 const dismiss=async(rid,c,vid)=>svc.observe(db,manager,{requestId:rid,clientId:c.clientId,event:'dismissed',viewId:vid,elapsedMs:5},now);
 const va=await display(rid,a);assert.equal((await display(rid,a)).viewId,va.viewId);
 await assert.rejects(dismiss(rid,b,va.viewId),/not been observed/i);
 await dismiss(rid,a,va.viewId);assert.equal((await svc.pending(db,manager,a)).reminder,null);
 assert.equal((await svc.pending(db,manager,b)).reminder.id,rid);
 const vb=await display(rid,b);assert.notEqual(va.viewId,vb.viewId);
 const second=await svc.send(db,owner,{kind:'afternoon',staffIds:[2],operationId:op()});assert.notEqual(second.requestIds[0],rid);
 assert.equal((await svc.pending(db,manager,a)).reminder.id,second.requestIds[0]);assert.equal((await svc.pending(db,manager,b)).reminder.id,rid);
 await dismiss(rid,b,vb.viewId);
 for(const c of [a,b]){const v=await display(second.requestIds[0],c);await dismiss(second.requestIds[0],c,v.viewId);}
 const history=(await svc.list(db,owner)).history.find(x=>x.id===rid);assert.equal(history.displayed,2);assert.equal(history.dismissed,2);
 const report=await priority.ownerAuditReport(db,owner,{first:'2026-12-11',last:'2026-12-11',days:1,staffId:2},[{id:2,full_name:'QA Manager'}]);
 assert.equal(report.rows[0].manualReminders.dismissed,4);assert.equal(report.rows[0].afternoon.dismissed,0);
 assert.equal(await businessSnapshot(),baseline);
 console.log('TK2M_OWNER_REMINDER_TARGETING_RESEND_IDEMPOTENCY_BROWSER_ACK_ISOLATION_PASS');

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
    if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending'){seen.add(width);return route.fulfill({json:await svc.pending(db,staff,Object.fromEntries(url.searchParams))});}
    if(url.pathname==='/api/tk2m/communications/brief'){
     const manual=url.searchParams.has('reminderId')?await svc.recipientRequest(db,staff,url.searchParams.get('reminderId'),url.searchParams.get('clientId')):null;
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
  const p1=await openRecipient(1280),p2=await openRecipient(390);
  for(let i=0;i<50&&seen.size<2;i++)await new Promise(r=>setTimeout(r,100));
  assert.equal(seen.size,2,'Both independent browser clients must be polling before send');
  assert.equal(await p1.locator('#tk2m-communications-brief').isVisible(),false);
  assert.equal(await p2.locator('#tk2m-communications-brief').isVisible(),false);
  const c=await browser.newContext({viewport:{width:900,height:800}});contexts.push(c);const admin=await c.newPage();
  admin.on('pageerror',e=>errors.push(e.message));
  await c.route('**/*',async route=>{
   const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
   if(url.pathname==='/qa-owner-reminder-control')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><body>'+ejs.render(read('views/tk2m-owner-reminders.ejs'),{basePath:'',reminderCsrf:'synthetic-csrf',assetVersion:'qa'})+'</body></html>'});
   if(url.pathname==='/public/js/tk2m-owner-reminders.js')return route.fulfill({contentType:'application/javascript',body:read('public/js/tk2m-owner-reminders.js')});
   if(url.pathname==='/api/tk2m/priorities/owner-reminders')return route.fulfill({json:route.request().method()==='POST'?await svc.send(db,owner,route.request().postDataJSON()):{...await svc.list(db,owner),csrf:'synthetic-csrf'}});
   return route.abort();
  });
  await admin.goto('https://crm.tk2m.co.za/qa-owner-reminder-control');
  await admin.getByRole('checkbox',{name:'All active staff (including Owners)'}).check();assert.ok(await admin.getByRole('checkbox',{name:'QA Staff B (staff)'}).isChecked());
  await admin.getByRole('checkbox',{name:'All active staff (including Owners)'}).uncheck();
  await admin.getByRole('checkbox',{name:'QA Staff B (staff)'}).check();
  const sendButton=admin.getByRole('button',{name:'Send live pop-up now'});
  await sendButton.click();await admin.getByText('1 live reminder(s) requested.',{exact:false}).waitFor();
  async function verifyAndDismiss(page,kind){
   await page.bringToFront();const dialog=page.locator('#tk2m-communications-brief');
   await dialog.waitFor({state:'visible',timeout:18000});
   await dialog.getByText(kind==='morning'?'DAILY START-UP REVIEW — OWNER REQUESTED':'16:30 DAILY FOLLOW-UP — OWNER REQUESTED',{exact:true}).waitFor();
   if(kind==='afternoon')await dialog.getByRole('heading',{name:'Set My Priorities for Tomorrow'}).waitFor();
   await dialog.getByRole('button',{name:/Received — continue|Dismiss without submitting/}).click();
   await dialog.waitFor({state:'hidden'});return dialog;
  }
  await verifyAndDismiss(p1,'afternoon');
  // Acknowledging on machine one must never suppress the other machine.
  await verifyAndDismiss(p2,'afternoon');
  await admin.bringToFront();await sendButton.click();await admin.getByText('1 live reminder(s) requested.',{exact:false}).waitFor();
  await verifyAndDismiss(p1,'afternoon');await verifyAndDismiss(p2,'afternoon');
  await admin.bringToFront();await admin.locator('#reminder-kind').selectOption('morning');await sendButton.click();await admin.getByText('1 live reminder(s) requested.',{exact:false}).waitFor();
  await verifyAndDismiss(p1,'morning');await verifyAndDismiss(p2,'morning');
  const rows=(await svc.list(db,owner)).history.filter(h=>h.staffId===20);assert.equal(rows.length,3);assert.equal(rows.filter(h=>h.kind==='afternoon').length,2);assert.ok(rows.every(h=>h.displayed===2&&h.dismissed===2));
  assert.deepEqual(errors,[]);assert.equal(await businessSnapshot(),baseline);
 }finally{for(const c of contexts.reverse())await c.close();}
 console.log('TK2M_OWNER_REMINDER_REAL_CONTROL_TWO_BROWSERS_AUTOMATIC_REPEAT_BOTH_TYPES_PASS');
}
module.exports={exercise};
