'use strict';
// Browser contract test for My List actions (retired red Communications pop-up).
// Loads the real priority-screen scripts and CSS in Chromium on a synthetic
// https://crm.tk2m.co.za page; every /api call is answered by an in-memory
// stand-in that enforces the same request contract as the unchanged server
// routes. Synthetic data only; no network leaves the browser.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');

function world(user){
  const today=new Date(),old=new Date(Date.now()-2*864e5);
  const items=[
    {kind:'task',id:101,direction:'received',sender:'QA Owner',recipient:user.name,subject:'TEST call client back',text:'TEST call client back',createdAt:today.toISOString(),status:'unread',acknowledged:false,canComplete:true},
    {kind:'legacy_chat',id:501,direction:'received',sender:'QA Staff B',recipient:user.name,text:'TEST old chat',conversation:'dm:10:20',createdAt:today.toISOString()},
    {kind:'task',id:102,direction:'sent',sender:user.name,recipient:'QA Staff B',subject:'TEST sent instruction',createdAt:old.toISOString(),status:'unread',acknowledged:false,canComplete:false},
    {kind:'task',id:103,direction:'received',sender:'QA Owner',recipient:user.name,subject:'TEST upgrade worklist',createdAt:old.toISOString(),status:'unread',acknowledged:true,canComplete:false,worklistTask:true,worklistId:7},
    {kind:'task',id:104,direction:'team',sender:'QA Staff B',recipient:'QA Staff A',subject:'TEST team instruction',createdAt:old.toISOString(),status:'unread',acknowledged:false,canComplete:true,completeOnBehalf:true}
  ];
  const calls=[];let morningPending=false;
  const isToday=i=>new Date(i.createdAt).toDateString()===today.toDateString();
  function myday(scope){
    const visible=items.filter(i=>!i.gone&&i.status!=='completed'&&(scope==='team'||i.direction!=='team'));
    const t=visible.filter(isToday),o=visible.filter(i=>!isToday(i));
    return {ok:true,scope,today:t,outstanding:o,counts:{today:t.length,outstanding:o.length}};
  }
  async function handle(method,url,body){
    const u=new URL(url),p=u.pathname;calls.push({method,path:p,search:u.search,body});
    const find=id=>items.find(i=>i.id===Number(id));
    if(p==='/api/usage/events')return {ok:true};
    if(p==='/api/tk2m/priorities/owner-reminders/pending')return {ok:true,reminder:null};
    if(p==='/api/tk2m/communications/brief'){
      const base={ok:true,day:'2026-12-18',localTime:'09:00',counts:{received:1,sent:1,receivedCarried:1,sentCarried:1},tasks:[],messages:[]};
      if(u.searchParams.get('view')==='current')return base;
      return {...base,prompts:{morning:{pending:morningPending},afternoon:{pending:false},earlyAfternoon:{pending:false}}};
    }
    if(p==='/api/tk2m/communications/brief/ack'){assert.equal(body.kind,'morning');morningPending=false;return {ok:true};}
    if(p==='/api/tk2m/communications/myday')return myday(u.searchParams.get('scope')==='team'?'team':'mine');
    if(p==='/api/staff-attention/ack'){assert.deepEqual(body,{kind:'task',id:body.id,method:'dismiss'});find(body.id).acknowledged=true;return {ok:true};}
    let m=/^\/api\/uat\/tasks\/(\d+)\/status$/.exec(p);
    if(m){assert.equal(body.status,'completed');assert.ok(body.completion_note);find(m[1]).status='completed';return {ok:true};}
    m=/^\/api\/uat\/tasks\/(\d+)\/comments$/.exec(p);
    if(m){assert.ok(String(body.comment||'').trim());return {ok:true};}
    if(p==='/api/uat/chat/messages'){assert.equal(body.conversation,'dm:10:20');assert.ok(body.body);return {ok:true};}
    if(p==='/api/tk2m/communications/clear'){assert.deepEqual(body,{kind:'legacy_chat',id:501});find(501).gone=true;return {ok:true};}
    if(p==='/api/tk2m/communications/hide-team'){assert.deepEqual(body,{kind:'task',id:104});find(104).gone=true;return {ok:true};}
    if(p==='/api/tk2m/communications/people')return {ok:true,people:[]};
    return null;
  }
  return {items,calls,handle,setMorning(v){morningPending=v;}};
}

async function page(browser,user){
  const w=world(user);
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  const pg=await context.newPage(),errors=[];
  pg.on('pageerror',e=>errors.push(e.message));
  pg.on('console',m=>{if(m.type()==='error'&&!/Talk2Me daily|owner reminder/.test(m.text()))errors.push(m.text());});
  const js=['public/js/tk2m-staff-priorities.js','public/js/tk2m-mylist-actions.js','public/js/tk2m-quick-communications.js'].map(read);
  const css=read('public/css/tk2m-quick-communications.css')+'\n'+read('public/css/tk2m-staff-priorities.css');
  const cfg={user:{id:user.id,full_name:user.name,role:user.role},basePath:'',isManagement:user.role!=='staff'};
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.hostname!=='crm.tk2m.co.za')return route.abort();
    if(url.pathname==='/qa-mylist')return route.fulfill({contentType:'text/html; charset=utf-8',body:
      '<!doctype html><html><head><meta charset="utf-8"><style>'+css+'</style></head><body><div class="t2m-os-launcher"><button data-os-app="work"><strong>Work</strong></button></div><div id="my-priorities"></div>'+
      '<script id="talk2me-os-config" type="application/json">'+JSON.stringify(cfg)+'</script>'+
      '<script>window.__upgrades=[];window.Talk2MeMyDayUpgrades={open(o){window.__upgrades.push(o);return true;}};</script>'+
      js.map(s=>'<script>'+s.replace(/<\/script/gi,'<\\/script')+'</script>').join('')+'</body></html>'});
    let body=null;
    const ct=req.headers()['content-type']||'';
    if(req.method()==='POST'){
      if(ct.includes('application/json'))body=req.postDataJSON();
      else if(ct.includes('multipart/form-data')){const raw=req.postData()||'';const mm=/name="comment"\r\n\r\n([\s\S]*?)\r\n--/.exec(raw);body={comment:mm?mm[1]:''};}
    }
    try{
      const out=await w.handle(req.method(),req.url(),body);
      if(out===null)return route.fulfill({status:404,json:{ok:false,error:'not in contract: '+url.pathname}});
      return route.fulfill({json:out});
    }catch(e){return route.fulfill({status:500,json:{ok:false,error:'contract: '+e.message}});}
  });
  await pg.goto('https://crm.tk2m.co.za/qa-mylist');
  return {pg,w,errors,context};
}
const posted=(w,p)=>w.calls.filter(c=>c.method==='POST'&&c.path===p);

async function exercise(browser){
  // ---------- staff ----------
  {
    const {pg,w,errors,context}=await page(browser,{id:10,name:'QA Staff A',role:'staff'});
    try{
      assert.equal(await pg.evaluate(()=>typeof window.Talk2MeUnifiedInbox),'undefined','red pop-up API is gone');
      assert.equal(await pg.locator('#tk2m-unified-communications').count(),0,'red pop-up overlay is gone');
      assert.equal(await pg.locator('[data-os-app="work"]').getAttribute('aria-label'),'Communications');
      await pg.evaluate(()=>window.Talk2MeCommunications.openMyList({view:'today'}));
      const dlg=pg.locator('#tk2m-communications-brief');await dlg.waitFor({state:'visible'});
      await dlg.getByRole('heading',{name:'MY CURRENT OUTSTANDING WORK'}).waitFor();
      assert.equal(await dlg.getByRole('button',{name:'Open Communications'}).count(),0,'no detour to the red pop-up');
      await dlg.getByText('2 communications today').waitFor();
      if(process.env.QA_SHOTS)await pg.screenshot({path:path.join(process.env.QA_SHOTS,'mylist-today-staff.png')});
      assert.equal(await dlg.locator('[data-tk2m-mylist-view="today"]').getAttribute('aria-pressed'),'true');
      const t101=dlg.locator('[data-communication-id="101"]');
      assert.equal(await t101.getByRole('button',{name:'Open CRM worklist'}).count(),0);
      // Received
      await t101.getByRole('button',{name:'Received'}).click();
      await dlg.getByText('Received and recorded').waitFor();
      assert.equal(posted(w,'/api/staff-attention/ack').length,1);
      await t101.getByText('Received — outstanding').waitFor();
      assert.equal(await t101.getByRole('button',{name:'Received'}).count(),0);
      // Reply: a refresh never wipes a draft and the list cannot be closed over it
      await t101.getByRole('button',{name:'Reply'}).click();
      await t101.getByRole('textbox',{name:'Reply'}).fill('TEST reply from My List');
      await pg.evaluate(()=>window.dispatchEvent(new Event('workspace:refresh')));
      await pg.waitForTimeout(300);
      assert.equal(await t101.getByRole('textbox',{name:'Reply'}).inputValue(),'TEST reply from My List','draft survives refresh');
      await dlg.getByRole('button',{name:'Close My List'}).click();
      await dlg.getByText('Send or cancel the open reply before closing.').waitFor();
      assert.ok(await dlg.isVisible(),'cannot close over an open reply');
      await t101.getByRole('button',{name:'Send reply'}).click();
      await dlg.getByText('Reply sent').waitFor();
      assert.equal(posted(w,'/api/uat/tasks/101/comments').length,1);
      // Done
      await t101.getByRole('button',{name:'Done'}).click();
      await dlg.getByText('Completed and recorded').waitFor();
      assert.equal(posted(w,'/api/uat/tasks/101/status')[0].body.completion_note,'Completed via My List');
      await t101.waitFor({state:'detached'});
      // Legacy chat: reply and clear
      const c501=dlg.locator('[data-communication-kind="legacy_chat"][data-communication-id="501"]');
      await c501.getByRole('button',{name:'Reply'}).click();
      await c501.getByRole('textbox',{name:'Reply'}).fill('TEST chat reply');
      await c501.getByRole('button',{name:'Send reply'}).click();
      await dlg.getByText('Reply sent').waitFor();
      assert.equal(posted(w,'/api/uat/chat/messages').length,1);
      await c501.getByRole('button',{name:'Clear'}).click();
      await dlg.getByText('Cleared from your list; history retained').waitFor();
      await c501.waitFor({state:'detached'});
      // Outstanding tab: sent item can be replied to only
      await dlg.locator('[data-tk2m-mylist-view="outstanding"]').click();
      const t102=dlg.locator('[data-communication-id="102"]');await t102.waitFor();
      assert.deepEqual(await t102.locator('.tk2m-mylist-action').allTextContents(),['Reply']);
      await t102.getByText('Waiting for QA Staff B').waitFor();
      assert.equal(await dlg.locator('[data-communication-id="104"]').count(),0,'staff never see team items');
      // Worklist opens the upgrades window and closes My List
      await dlg.locator('[data-communication-id="103"]').getByRole('button',{name:'Open CRM worklist'}).click();
      await dlg.waitFor({state:'hidden'});
      assert.deepEqual(await pg.evaluate(()=>window.__upgrades),[{worklist:7}]);
      // Focus from the calendar switches to the right tab and highlights the task
      await pg.evaluate(()=>window.Talk2MeCommunications.openMyList({focusTaskId:102}));
      await dlg.waitFor({state:'visible'});
      await dlg.locator('[data-communication-id="102"].is-focused').waitFor();
      assert.equal(await dlg.locator('[data-tk2m-mylist-view="outstanding"]').getAttribute('aria-pressed'),'true');
      // + Send closes My List and opens the composer
      await dlg.getByRole('button',{name:'+ Send'}).click();
      await dlg.waitFor({state:'hidden'});
      await pg.locator('#tk2m-quick-communication-modal').waitFor({state:'visible'});
      assert.deepEqual(errors,[]);
    }finally{await context.close();}
  }
  // ---------- scheduled morning review ----------
  {
    const {pg,w,errors,context}=await page(browser,{id:10,name:'QA Staff A',role:'staff'});
    try{
      w.setMorning(true);
      await pg.evaluate(()=>window.Talk2MeCommunications.refreshBrief());
      const dlg=pg.locator('#tk2m-communications-brief');await dlg.waitFor({state:'visible'});
      await dlg.getByRole('heading',{name:'TODAY’S WORK & OUTSTANDING INSTRUCTIONS'}).waitFor();
      await dlg.locator('[data-communication-id="103"]').waitFor();
      if(process.env.QA_SHOTS)await pg.screenshot({path:path.join(process.env.QA_SHOTS,'mylist-morning-review.png')});
      assert.equal(await dlg.locator('[data-tk2m-mylist-view="outstanding"]').getAttribute('aria-pressed'),'true','morning opens on Outstanding');
      assert.ok(await dlg.getByRole('button',{name:'+ Send'}).isHidden(),'no + Send during a scheduled review');
      await dlg.locator('[data-communication-id="103"]').getByRole('button',{name:'Open CRM worklist'}).click();
      await dlg.getByText('Finish this review first (Received — continue), then open the worklist from My List.').waitFor();
      assert.deepEqual(await pg.evaluate(()=>window.__upgrades),[]);
      await dlg.getByRole('button',{name:'Received — continue'}).click();
      await dlg.waitFor({state:'hidden'});
      assert.equal(posted(w,'/api/tk2m/communications/brief/ack').length,1);
      assert.deepEqual(errors,[]);
    }finally{await context.close();}
  }
  // ---------- management (team scope, Done on behalf, hide) ----------
  {
    const {pg,w,errors,context}=await page(browser,{id:1,name:'QA Owner',role:'owner'});
    try{
      await pg.evaluate(()=>window.Talk2MeCommunications.openMyList({view:'outstanding'}));
      const dlg=pg.locator('#tk2m-communications-brief');await dlg.waitFor({state:'visible'});
      const t104=dlg.locator('[data-communication-id="104"]');await t104.waitFor();
      if(process.env.QA_SHOTS)await pg.screenshot({path:path.join(process.env.QA_SHOTS,'mylist-owner-team.png')});
      assert.ok(w.calls.some(c=>c.path==='/api/tk2m/communications/myday'&&c.search==='?scope=team'),'management defaults to team');
      await t104.getByText('QA Staff B → QA Staff A').waitFor();
      let asked='';
      pg.once('dialog',d=>{asked=d.message();void d.dismiss();});
      await t104.getByRole('button',{name:'Done'}).click();
      await pg.waitForTimeout(200);
      assert.match(asked,/Done on behalf of QA Staff A/);
      assert.equal(posted(w,'/api/uat/tasks/104/status').length,0,'declined confirmation records nothing');
      await t104.getByRole('button',{name:'Hide from my view'}).click();
      await dlg.getByText('Hidden from your Team view; still outstanding for the staff involved').waitFor();
      await t104.waitFor({state:'detached'});
      assert.deepEqual(errors,[]);
    }finally{await context.close();}
  }
  console.log('TK2M_MYLIST_ACTIONS_BROWSER_PASS: Received, Reply (draft-protected), Done, legacy reply/clear, worklist, calendar focus, + Send, morning review guard and acknowledgement, team Done-on-behalf confirm and hide; red pop-up absent');
}

if(require.main===module){
  (async()=>{
    const pw=require(process.env.QA_PLAYWRIGHT||'playwright');
    const browser=await pw.chromium.launch({executablePath:process.env.QA_CHROME||'/usr/bin/google-chrome',args:['--no-sandbox']});
    try{await exercise(browser);}finally{await browser.close();}
  })().catch(e=>{console.error(e);process.exitCode=1;});
}
module.exports={exercise};
