'use strict';
const express=require('express');
const crypto=require('crypto');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const {snapshot,buildReport,reportFingerprint,reportFilters}=require('../services/tk2m-upgrade-report');
const {manager,teamVisibility,id,fail,createAllocation,recordOutcome,markOpened,readWorklist,dashboard,dailyActivity,myUpgradeSummary,personalQueue}=require('../services/tk2m-upgrade-worklists');
const router=express.Router();
const token=()=>crypto.randomBytes(32).toString('hex');
const user=req=>req.session.user;
const filters=reportFilters;
// The OS frame reloads any URL without panel=1 as a GET. Keep the panel
// flag through every form action and redirect, including older posted forms.
function panelRequested(req){return String(req.query?.panel||req.body?.panel||'')==='1';}
function workUrl(req,res,path,params={},hash=''){
 const query=new URLSearchParams(params);if(panelRequested(req))query.set('panel','1');
 const qs=query.toString();return res.locals.basePath+path+(qs?'?'+qs:'')+hash;
}
function privatePage(req,res,next){res.set('Cache-Control','private, no-store');if(panelRequested(req))res.locals.panelMode=true;next();}
function management(req,res,next){if(!manager(user(req)))return res.status(403).render('error',{title:'Access denied',message:'Management access is required.'});next();}
const delegation=require('../middleware/tk2m-staff-delegation');
const allocationAccess=delegation.guard('upgrades.allocate',['owner','manager','admin'],management);
function safeToken(a,b){a=String(a||'');b=String(b||'');return /^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
function reportCsrf(req){if(!safeToken(req.body.upgrade_csrf,req.session.upgradeReportCsrf))throw fail(403,'The report form expired. Reopen the Upgrade Centre.');}
function workCsrf(req){if(!req.session.upgradeWorklistCsrf)req.session.upgradeWorklistCsrf=token();return req.session.upgradeWorklistCsrf;}
function handle(res,next,e){if(e.expose&&[400,403,404,409].includes(e.status))return res.status(e.status).render('error',{title:'Upgrade worklist',message:e.message});return next(e);}
// Personal My Day entry points use only the authenticated recipient, never a
// browser-supplied staff identity. The summary does not mark allocations seen.
function jsonError(res,next,e){if(e.expose&&[400,403,404,409].includes(e.status))return res.status(e.status).json({ok:false,error:e.message});return next(e);}
router.get('/api/tk2m/my-upgrades/summary',requireAuth,privatePage,async(req,res,next)=>{
 try{res.json({ok:true,summary:await myUpgradeSummary(db,user(req))});}catch(e){jsonError(res,next,e);}
});
router.get('/api/tk2m/my-upgrades',requireAuth,privatePage,async(req,res,next)=>{
 try{const data=await personalQueue(db,user(req),{queue:String(req.query.queue||'ready'),item:req.query.item,after:req.query.after,worklist:req.query.worklist});return res.json({ok:true,...data,csrf:workCsrf(req)});}catch(e){jsonError(res,next,e);}
});
router.post('/api/tk2m/my-upgrades/:worklistId/:itemId/outcome',requireAuth,privatePage,async(req,res,next)=>{
 try{
  if(!safeToken(req.body.worklist_csrf,req.session.upgradeWorklistCsrf))throw fail(403,'The worklist form expired. Refresh My Upgrades.');
  const result=await recordOutcome(db,{actor:user(req),worklistId:id(req.params.worklistId),itemId:id(req.params.itemId),input:req.body});
  // A successful save is returned independently of the next read, avoiding
  // false failure/replay if subsequent queue loading is interrupted.
  return res.json({ok:true,result});
 }catch(e){jsonError(res,next,e);}
});
router.get('/my-upgrades',requireAuth,privatePage,(req,res)=>{
 // Direct links (including old task links) can open the same workspace; panel
 // links use its same component rather than nesting a new CRM work window.
 const params=new URLSearchParams();
 if(id(req.query.item))params.set('item',String(id(req.query.item)));
 if(id(req.query.worklist))params.set('worklist',String(id(req.query.worklist)));
 if(String(req.query.panel)==='1'){
  return res.render('my-upgrades',{title:'My Upgrades',item:id(req.query.item),worklist:id(req.query.worklist)});
 }
 params.set('upgrades','1');
 return res.redirect(res.locals.basePath+'/workspace?'+params.toString());
});
router.get('/upgrade-worklists',requireAuth,privatePage,async(req,res,next)=>{
 try{const allowDelegated=delegation.enabled(res),data=await dashboard(db,user(req),{allowDelegated});const activity=data.management?await dailyActivity(db,user(req),{day:req.query.activity_day,page:req.query.activity_page,allowDelegated}):null;const canAllocate=manager(user(req))||(data.management&&allowDelegated&&await require('../services/tk2m-staff-delegations').allowed(db,user(req),'upgrades.allocate',{log:false}));return res.render('upgrade-worklists',{title:data.management?'Upgrade Work Management':'My Upgrades',...data,activity,canAllocate,notice:req.query.existing==='1'?'These lines already have recorded worklists. No duplicate task was created.':'',created:Math.max(0,Number(req.query.created)||0),already:Math.max(0,Number(req.query.already)||0)});}catch(e){handle(res,next,e);}
});
router.post('/upgrade-worklists/preview',requireAuth,allocationAccess,privatePage,async(req,res,next)=>{
 try{
  reportCsrf(req);
  const report=buildReport(await snapshot(db),filters(req.body)),recipient=report.staff.find(s=>String(s.id)===report.filters.staff_id);
  if(!recipient||!report.selected)throw fail(400,'Select one active staff member and a non-empty upgrade period.');
  const requestKey=token();
  req.session.upgradeWorklistPreview={requestKey,actor:id(user(req).id),recipient:id(recipient.id),expires:Date.now()+10*60000,filters:report.filters,fingerprint:reportFingerprint(report)};
  // POST/Redirect/GET makes the review safe to refresh in the OS panel.
  return res.redirect(303,workUrl(req,res,'/upgrade-worklists/preview'));
 }catch(e){handle(res,next,e);}
});
router.get('/upgrade-worklists/preview',requireAuth,allocationAccess,privatePage,async(req,res,next)=>{
 try{
  const pending=req.session.upgradeWorklistPreview;
  if(!pending||pending.actor!==id(user(req).id)||pending.expires<=Date.now())throw fail(409,'The confirmation expired. Review the report again.');
  const report=buildReport(await snapshot(db),pending.filters);
  const recipient=report.staff.find(s=>id(s.id)===pending.recipient);
  if(!recipient||reportFingerprint(report)!==pending.fingerprint)throw fail(409,'The selected report changed. Review it again before sending.');
  return res.render('upgrade-worklist-confirm',{title:'Review upgrade worklist',recipient,report,requestKey:pending.requestKey,csrf:req.session.upgradeReportCsrf});
 }catch(e){handle(res,next,e);}
});
router.post('/upgrade-worklists/confirm',requireAuth,allocationAccess,privatePage,async(req,res,next)=>{
 try{
  reportCsrf(req);
  const pending=req.session.upgradeWorklistPreview;
  if(!pending||pending.actor!==id(user(req).id)||pending.expires<=Date.now()||!safeToken(req.body.request_key,pending.requestKey))throw fail(409,'The confirmation expired. Review the report again.');
  delete req.session.upgradeWorklistPreview;
  const report=buildReport(await snapshot(db),pending.filters);
  if(reportFingerprint(report)!==pending.fingerprint)throw fail(409,'The selected report changed. Review it again before sending.');
  const result=await createAllocation(db,{actor:user(req),recipientId:pending.recipient,report,requestKey:pending.requestKey,allowDelegated:!manager(user(req))&&delegation.enabled(res)});
  // Do not grant team worklist-detail access. This server-generated receipt
  // is distinct from an unverified client-supplied success query parameter.
  if(!manager(user(req))){req.session.delegatedAllocationReceipt={created:Number(result.created||0),already:Number(result.already||0),replayed:Boolean(result.replayed)};return res.redirect(303,workUrl(req,res,'/upgrade-centre'));}
  if(!result.id)return res.redirect(303,workUrl(req,res,'/upgrade-worklists',{existing:'1'}));
  return res.redirect(303,workUrl(req,res,'/upgrade-worklists/'+result.id,{created:Number(result.created||0),already:Number(result.already||0)}));
 }catch(e){handle(res,next,e);}
});
router.get('/upgrade-worklists/task/:taskId',requireAuth,privatePage,async(req,res,next)=>{
 try{
  const taskId=id(req.params.taskId);if(!taskId)throw fail(404,'Worklist not found.');
  const [[row]]=await db.execute('SELECT id,recipient_staff_id FROM tk2m_upgrade_worklists WHERE task_id=?',[taskId]);
  if(!row)throw fail(404,'Worklist not found.');
  if(id(row.recipient_staff_id)!==id(user(req).id)&&!await teamVisibility(db,user(req),delegation.enabled(res)))throw fail(403,'This worklist is not assigned to you.');
  return res.redirect(id(row.recipient_staff_id)===id(user(req).id)?workUrl(req,res,'/my-upgrades',{worklist:row.id}):workUrl(req,res,'/upgrade-worklists/'+row.id));
 }catch(e){handle(res,next,e);}
});
router.get('/upgrade-worklists/:id',requireAuth,privatePage,async(req,res,next)=>{
 try{
  const worklistId=id(req.params.id);if(!worklistId)throw fail(404,'Worklist not found.');
  const data=await readWorklist(db,user(req),worklistId,{allowDelegated:delegation.enabled(res)});
  await markOpened(db,user(req),data.list);
  return res.render('upgrade-worklist-detail',{title:'CRM Upgrade Worklist',...data,csrf:workCsrf(req),management:data.teamRead,canOpenOriginalTask:manager(user(req)),created:Math.max(0,Number(req.query.created)||0),already:Math.max(0,Number(req.query.already)||0),saved:req.query.saved==='1'});
 }catch(e){handle(res,next,e);}
});
router.post('/upgrade-worklists/:id/items/:itemId/outcome',requireAuth,privatePage,async(req,res,next)=>{
 try{
  if(!safeToken(req.body.worklist_csrf,req.session.upgradeWorklistCsrf))throw fail(403,'The worklist form expired. Open the worklist again.');
  const worklistId=id(req.params.id),itemId=id(req.params.itemId);
  await recordOutcome(db,{actor:user(req),worklistId,itemId,input:req.body});
  return res.redirect(303,workUrl(req,res,'/upgrade-worklists/'+worklistId,{saved:'1'},'#item-'+itemId));
 }catch(e){handle(res,next,e);}
});
module.exports=router;
