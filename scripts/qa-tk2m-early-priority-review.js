'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const early=require('../src/services/tk2m-early-priority-review'),priority=require('../src/services/tk2m-staff-priorities'),{dailyBrief}=require('../src/services/tk2m-communications-brief');
const now=new Date('2026-12-11T08:51:00Z'),after=new Date('2026-12-11T14:30:00Z');
const owner={id:1,role:'owner'},second={id:42,role:'owner'},staff={id:10,role:'staff'};
const options={includeActions:true,includePriorities:true,includeEarly:true,includeTeam:true};
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
async function exercise(db,browser){
 const [[identity]]=await db.query('SELECT DATABASE() db');assert.equal(identity.db,'tk2m_staff_action_brief_qa');
 await db.execute("INSERT INTO staff_users (id,full_name,role,is_active,deleted_at,password_hash,username,email) VALUES (42,'QA Second Owner','owner',1,NULL,'synthetic-only','qa_owner_two','qa-owner-two@example.invalid')");
 await db.execute("INSERT INTO staff_tasks (id,type,title,priority,status,assigned_to,created_by,created_at) VALUES (42,'task','Second Owner current work','normal','unread',42,1,'2026-12-11 09:00:00')");
 assert.deepEqual((await early.listOwners(db,owner,now)).recipients.map(x=>x.id).sort((a,b)=>a-b),[1,42]);
 await assert.rejects(early.listOwners(db,staff,now),/Owner access/i);
 await assert.rejects(early.requestEarlyReview(db,staff,{staffIds:[1]},now),/Owner access/i);
 await assert.rejects(early.requestEarlyReview(db,owner,{staffIds:[1,10]},now),/recipient is unavailable/i);
 assert.equal(await early.pendingEarlyReview(db,1,now),false);
 await assert.rejects(early.requestEarlyReview(db,owner,{staffIds:[1]},after),/normal 16:30/i);
 await assert.rejects(priority.observe(db,owner,{context:'early_afternoon',event:'displayed'},now),/No requested/i);
 assert.equal((await early.requestEarlyReview(db,owner,{staffIds:[1,42]},now)).created,2);
 assert.equal((await early.requestEarlyReview(db,second,{staffIds:[1,42]},now)).created,0);
 assert.equal(await early.pendingEarlyReview(db,10,now),false);
 for(const actor of [owner,second]){
  const b=await dailyBrief(db,actor.id,now,options);
  assert.equal(b.prompts.earlyAfternoon.pending,true);assert.equal(b.actionSummary.staffId,actor.id);assert.equal(b.prompts.afternoon.pending,false);
 }
 assert.ok((await dailyBrief(db,42,now,options)).actionSummary.items.some(i=>i.title==='Second Owner current work'));
 const a=await priority.observe(db,owner,{context:'early_afternoon',event:'displayed'},now);
 await assert.rejects(priority.observe(db,second,{context:'early_afternoon',event:'dismissed',viewId:a.viewId,elapsedMs:1},now),/session expired/i);
 await assert.rejects(priority.observe(db,owner,{context:'afternoon',event:'dismissed',viewId:a.viewId,elapsedMs:1},now),/session expired/i);
 await priority.observe(db,owner,{context:'early_afternoon',event:'dismissed',viewId:a.viewId,elapsedMs:1},now);
 assert.equal(await early.pendingEarlyReview(db,1,now),false);assert.equal(await early.pendingEarlyReview(db,42,now),true);
 assert.equal((await dailyBrief(db,1,after,options)).prompts.afternoon.pending,false);
 assert.equal((await early.requestEarlyReview(db,owner,{staffIds:[1]},now)).created,0);
 assert.equal((await early.listOwners(db,owner,now)).recipients.find(x=>x.id===1).status,'dismissed');
 const report=await priority.ownerAuditReport(db,owner,{first:'2026-12-11',last:'2026-12-11',days:1,staffId:1},[{id:1,full_name:'QA Gerda'}]);
 assert.equal(report.rows[0].earlyAfternoon.dismissed,1);assert.equal(report.rows[0].afternoon.dismissed,0);
 // Test actual Owner HTTP route permissions and CSRF; clock-independent reads.
 const dbPath=require.resolve('../src/config/db'),cached=require.cache[dbPath],routePath=require.resolve('../src/routes/tk2m-staff-priorities'),oldRoute=require.cache[routePath],oldMode=process.env.CRM_LIVE_MODE;
 require.cache[dbPath]={id:dbPath,filename:dbPath,loaded:true,exports:db};delete require.cache[routePath];process.env.CRM_LIVE_MODE='true';
 const express=require('express'),{businessDate}=require('../src/middleware/auth'),app=express();app.use(express.json());
 const sessions={owner:{user:owner,loginDate:businessDate()},staff:{user:staff,loginDate:businessDate()}};
 app.use((req,res,next)=>{req.session=sessions[req.get('X-QA-Actor')]||{};next();});app.use(require(routePath));
 app.use((error,req,res,next)=>res.status(500).json({error:error.code||error.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise((r,j)=>{server.once('listening',r);server.once('error',j);});
 try{
  const url='http://127.0.0.1:'+server.address().port+'/api/tk2m/priorities/early-review';
  const call=(actor,body,csrf)=>fetch(url,{redirect:'manual',method:body?'POST':'GET',headers:{'X-QA-Actor':actor||'',...(body?{'Content-Type':'application/json','X-TK2M-Priority-CSRF':csrf||''}:{})},...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await call('')).status,302);assert.equal((await call('staff')).status,403);
  const got=await call('owner');assert.equal(got.status,200);const result=await got.json();assert.match(result.csrf,/^[a-f0-9]{64}$/);assert.equal(result.recipients.length,2);
  assert.equal((await call('owner',{staffIds:[42]},'bad')).status,403);
 }finally{await new Promise(r=>server.close(r));if(cached)require.cache[dbPath]=cached;else delete require.cache[dbPath];if(oldRoute)require.cache[routePath]=oldRoute;else delete require.cache[routePath];if(oldMode===undefined)delete process.env.CRM_LIVE_MODE;else process.env.CRM_LIVE_MODE=oldMode;}
 console.log('TK2M_EARLY_REVIEW_TARGET_OWNER_ONLY_IDEMPOTENT_SHARED_1630_RECEIPT_PASS');
 const js=read('public/js/tk2m-staff-priorities.js')+'\n'+read('public/js/tk2m-quick-communications.js'),css=read('public/css/tk2m-quick-communications.css')+'\n'+read('public/css/tk2m-staff-priorities.css');
 const context=await browser.newContext({viewport:{width:1280,height:900}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/*',async route=>{
  const url=new URL(route.request().url());if(url.hostname!=='crm.tk2m.co.za')return route.abort();
  if(url.pathname==='/qa-early-review')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><div id="my-priorities"></div><script id="talk2me-os-config" type="application/json">'+JSON.stringify({user:second,basePath:''})+'</script><script>'+js+'</script><script>window.Talk2MePriorities.mount(document.getElementById("my-priorities"));</script></body></html>'});
  try{
   if(url.pathname==='/api/tk2m/priorities/owner-reminders/pending')return route.fulfill({json:{ok:true,reminder:null}});
   if(url.pathname==='/api/tk2m/communications/brief')return route.fulfill({json:await dailyBrief(db,42,now,options)});
   if(url.pathname==='/api/tk2m/priorities')return route.fulfill({json:{...await priority.getMine(db,second,now),csrf:'synthetic-csrf'}});
   if(url.pathname==='/api/tk2m/priorities/observe')return route.fulfill({json:await priority.observe(db,second,route.request().postDataJSON(),now)});
  }catch(e){console.error('Early review fixture service failure:',url.pathname,e.status||500,e.code||'',e.message);return route.fulfill({status:e.status||500,json:{ok:false,error:e.message}});}
  return route.abort();
 });
 try{
  // The production observer admits display only in an actually foreground browser.
  // Await its real database-backed receipt before exercising dismissal; do not
  // treat a rendered modal or a mock acknowledgement as proof of observation.
  const displayReceipt=page.waitForResponse(r=>r.url().endsWith('/api/tk2m/priorities/observe')&&r.request().postDataJSON()?.context==='early_afternoon'&&r.request().postDataJSON()?.event==='displayed');
  await page.goto('https://crm.tk2m.co.za/qa-early-review');await page.bringToFront();
  await page.waitForFunction(()=>document.visibilityState==='visible'&&document.hasFocus());
  const dialog=page.locator('#tk2m-communications-brief');await dialog.waitFor({state:'visible'});
  await dialog.getByText('16:30 DAILY FOLLOW-UP — REQUESTED EARLY',{exact:true}).waitFor();
  await dialog.getByRole('heading',{name:'Set My Priorities for Tomorrow'}).waitFor();
  assert.equal(await dialog.getByRole('combobox',{name:'Priority 1 source'}).count(),1);
  await dialog.getByRole('combobox',{name:'Priority 1 source'}).selectOption('task:42');
  assert.equal(await dialog.getByRole('combobox',{name:'Priority 1 source'}).inputValue(),'task:42');
  const displayed=await displayReceipt;assert.equal(displayed.status(),200);const observed=await displayed.json();assert.match(observed.viewId,/^[a-f0-9-]{36}$/);
  const ackReceipt=page.waitForResponse(r=>r.url().endsWith('/api/tk2m/priorities/observe')&&r.request().postDataJSON()?.context==='early_afternoon'&&r.request().postDataJSON()?.event==='dismissed');
  await dialog.getByRole('button',{name:'Dismiss without submitting'}).click();
  const acknowledged=await ackReceipt;assert.equal(acknowledged.status(),200);assert.equal((await acknowledged.json()).acknowledged,true);assert.equal(acknowledged.request().postDataJSON().viewId,observed.viewId);
  try{await dialog.waitFor({state:'hidden'});}catch(e){console.error('Early review modal after acknowledgement:',await dialog.locator('[data-tk2m-brief-error]').textContent());throw e;}assert.deepEqual(errors,[]);
 }finally{await context.close();}
 assert.equal(await early.pendingEarlyReview(db,42,now),false);
 assert.equal((await dailyBrief(db,42,after,options)).prompts.afternoon.pending,false);
 assert.equal((await priority.getMine(db,second,now)).summary.submissionCount,0);
 console.log('TK2M_EARLY_REVIEW_ACTUAL_RED_POPUP_NO_DUPLICATE_1630_PASS');
}
module.exports={exercise};
