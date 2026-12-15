'use strict';
const express=require('express'),crypto=require('node:crypto');
const svc=require('../services/tk2m-customer-package-allocation');
const reconcile=require('../services/tk2m-original-cohort-reconciliation');
const operational=require('../services/tk2m-cohort-operational-reconciliation');
const consultants=require('../services/tk2m-cohort-consultant-allocation');
const PATH='/temporary/customer-package-allocation';
const token=()=>crypto.randomBytes(32).toString('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const chosenIds=value=>(Array.isArray(value)?value:[value]).filter(v=>typeof v==='string'&&/^[1-9]\d{0,14}$/.test(v)).map(Number);
function destinations(value){
 const values=(Array.isArray(value)?value:[value]).filter(v=>v!=null&&v!=='');
 if(values.length>svc.MAX_GROUPS||values.some(v=>typeof v!=='string'||! /^[1-9]\d{0,14}:[1-9]\d{0,14}$/.test(v)))throw Object.assign(new Error('Choose a valid consultant for each customer. Nothing was transferred.'),{status:400,expose:true});
 return values.map(v=>v.split(':').map(Number));
}
function reviewState(body){
 let choices=[];try{choices=destinations(body.destination)}catch{};return {choices,target:chosenIds(body.target)[0]||null,groups:body.quick==='1'?[]:chosenIds(body.group).slice(0,svc.MAX_GROUPS),lines:body.quick==='1'?[]:chosenIds(body.line).slice(0,svc.MAX_LINES),quickGroup:body.quick==='1'&&chosenIds(body.group).length===1?chosenIds(body.group)[0]:null};
}
const guidance=mode=>['whole','complete'].includes(mode)?'Tick at least one entire customer portfolio below, then choose Review entire customer transfer.':'Open View and select individual lines below a customer and tick at least one line, then choose Review selected lines. To move a whole customer, use the entire-customer checkbox and button instead.';
function createRouter({db,requireAuth,now=Date.now}){
 const router=express.Router(),show=(res,data)=>res.render('tk2m-customer-package-allocation',{layout:false,path:PATH,...data});
 const deny=(res,status,message)=>res.status(status).type('text/plain').send(message);
 const handle=(res,e,next)=>e.expose?deny(res,e.status,e.message):next(e);
 router.use(PATH,requireAuth,async(req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
  try{
   const [staff]=await db.query('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id IN (1,9)');
   if(!svc.allowed(req.session.user,staff))return deny(res,403,'Only the authorised owners may open this allocation page.');
   req.session.packageAllocationCsrf ||= token();next();
  }catch(e){next(e);}
 });
 async function renderList(req,res,next,raw,{notice=null,selection=null,status=200}={}){
  try{
   const data=await svc.snapshot(db,d=>{if(!svc.allowed(req.session.user,d.staff))throw Object.assign(new Error('Access denied.'),{status:403,expose:true});return svc.list(d,raw);});
   const receipt=req.session.packageAllocationReceipt||null;delete req.session.packageAllocationReceipt;
   show(res.status(status),{view:'list',csrf:req.session.packageAllocationCsrf,receipt,...data,reconciliationAvailable:now()<reconcile.CLOSE_AT,selectionNotice:notice,selectionState:selection|| (raw.destination?reviewState(raw):null)});
  }catch(e){handle(res,e,next);}
 }
 router.get(PATH,(req,res,next)=>{
  const resume=req.session.packageAllocationResume;delete req.session.packageAllocationResume;
  return renderList(req,res,next,resume||{source:'all',scope:'remaining'});
 });
 // The previous reconciliation methods remain available as tested services
 // for historical verification, not as alternative customer allocation forms.
 for(const previous of ['/reconcile','/operational']){
  router.get(PATH+previous,(req,res)=>res.redirect(303,PATH+'/results'));
  router.post(PATH+previous+'/confirm',(req,res)=>deny(res,409,'This review has been superseded. Open the consolidated allocation results. No changes saved.'));
 }
 router.get(PATH+'/results',async(req,res,next)=>{
  const registerOnly=req.query.view==='register';
  if(!registerOnly)delete req.session.packageConsultantPending;
  try{
   const p=await consultants.snapshot(db,d=>consultants.plan(d,req.session.user)),key=token(),open=now()<consultants.CLOSE_AT;
   if(!registerOnly&&open&&(p.batchLines||p.decisions.length))req.session.packageConsultantPending={key,actor:Number(req.session.user.id),fingerprint:p.fingerprint,decisions:Object.fromEntries(p.decisions.map(e=>[e.id+':'+e.target,e.revision])),expires:now()+600000};
   const receipt=registerOnly?null:req.session.packageConsultantReceipt||null;if(!registerOnly)delete req.session.packageConsultantReceipt;
   const {batch,fingerprint,decisions,...report}=p;
   const staffFilter=typeof req.query.staff==='string'&&/^\d+$/.test(req.query.staff)?Number(req.query.staff):null;
   if(registerOnly&&staffFilter)report.allocated=report.allocated.filter(r=>r.staffId===staffFilter);
   show(res,{view:'consultant-results',csrf:req.session.packageAllocationCsrf,key,report,receipt,open,registerOnly});
  }catch(e){handle(res,e,next);}
 });
 router.post(PATH+'/results/confirm',async(req,res,next)=>{
  const p=req.session.packageConsultantPending;
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf)||!p||!equal(p.key,req.body.key)||now()>=consultants.CLOSE_AT)return deny(res,409,'Invalid or expired allocation review. Reopen the results.');
  delete req.session.packageConsultantPending;
  try{
   const decision=req.body.kind==='decision',group=chosenIds(req.body.group)[0],target=chosenIds(req.body.target)[0],reason=typeof req.body.reason==='string'?req.body.reason.trim():'';
   const fingerprint=decision?p.decisions?.[group+':'+target]:p.fingerprint;
   if(decision&&(!fingerprint||!reason||reason.length>500))return deny(res,400,'Choose a verified conflict resolution and enter a reason. Nothing was transferred.');
   req.session.packageConsultantReceipt=await consultants.apply(db,req.session.user,decision?{...p,kind:'decision',group,target,reason,fingerprint}:p,now());res.redirect(303,PATH+'/results');}
  catch(e){if(e.expose)return renderList(req,res,next,{}, {notice:e.message,status:e.status});handle(res,e,next);}
 });
 router.post(PATH+'/filter',(req,res,next)=>{
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf))return deny(res,403,'Invalid form. Reopen the page.');
  return renderList(req,res,next,{...req.body,source:req.body.source||'all',scope:req.body.scope||'remaining'});
 });
 router.get(PATH+'/review',(req,res)=>res.redirect(303,PATH));
 router.get(PATH+'/cancel',(req,res)=>{const pending=req.session.packageAllocationPending;delete req.session.packageAllocationPending;req.session.packageAllocationResume=pending?.resume?{...pending.resume,destination:pending.mode==='mixed'?pending.destinations.map(p=>p.join(':')):undefined}:undefined;res.redirect(303,PATH);});
 router.post(PATH+'/review',async(req,res,next)=>{
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf))return deny(res,403,'Invalid form. Reopen the page.');
  delete req.session.packageAllocationPending;
  try{
   const mode=req.body.mode==='whole'?'complete':req.body.mode,raw={mode,source:req.body.source,target:req.body.target,ids:['whole','complete'].includes(mode)?req.body.group:req.body.line};
   if(mode==='mixed'){if(req.body.quick!=null||req.body.group!=null||req.body.line!=null||req.body.target!=null)throw Object.assign(new Error('Review only the per-customer consultant selections in this batch. Nothing was transferred.'),{status:400,expose:true});raw.destinations=destinations(req.body.destination);}
   if(req.body.quick==='1'&&(!['whole','complete'].includes(mode)||typeof req.body.group!=='string'||chosenIds(req.body.group).length!==1||req.body.line!=null))return renderList(req,res,next,req.body,{notice:'Choose exactly one customer and a consultant for this transfer. Nothing was transferred.',selection:reviewState(req.body),status:400});
   if(!['whole','complete','lines','mixed'].includes(mode))return renderList(req,res,next,req.body,{notice:'Choose whether to transfer entire customers or selected individual lines. Nothing was transferred.',selection:reviewState(req.body),status:400});
   if(mode!=='mixed'&&(raw.ids==null||raw.ids===''||(Array.isArray(raw.ids)&&!raw.ids.length)))return renderList(req,res,next,req.body,{notice:guidance(mode)+' Nothing was transferred.',selection:reviewState(req.body),status:400});
   const p=await svc.snapshot(db,d=>['complete','mixed'].includes(mode)?svc.completeSelection(d,req.session.user,raw):svc.selection(d,req.session.user,raw),{complete:['complete','mixed'].includes(mode)});
   const key=token();
   const resume={scope:['remaining','allocated','all'].includes(req.body.scope)?req.body.scope:'remaining',source:req.body.source||'all',q:typeof req.body.q==='string'?req.body.q.slice(0,100):'',packages:(Array.isArray(req.body.packages)?req.body.packages:[req.body.packages]).filter(v=>typeof v==='string'&&v.length<=255).slice(0,200),sort:req.body.sort,type:req.body.type,page:mode==='mixed'?(Number(req.body.page)||1):1};
   req.session.packageAllocationPending={key,actor:Number(req.session.user.id),ids:p.ids,mode:p.mode,source:p.source,target:p.target,destinations:p.destinations,fingerprint:p.fingerprint,expires:now()+600000,resume};
   show(res,{view:'review',csrf:req.session.packageAllocationCsrf,key,plan:p});
  }catch(e){
   if(e.expose&&[400,409].includes(e.status)){
    const notice=e.message==='Choose a valid, bounded set of customers or lines.'?'Choose a valid selection of up to '+(['whole','complete'].includes(req.body.mode)?svc.MAX_GROUPS+' customer groups':svc.MAX_LINES+' individual lines')+' per review. Nothing was transferred.':e.message;
    return renderList(req,res,next,req.body,{notice,selection:reviewState(req.body),status:e.status});
   }
   handle(res,e,next);
  }
 });
 router.post(PATH+'/confirm',async(req,res,next)=>{
  const p=req.session.packageAllocationPending;
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf)||!p||!equal(p.key,req.body.key))return deny(res,409,'Invalid or expired review. Reopen the page.');
  delete req.session.packageAllocationPending;
  if(p.mode==='whole')return deny(res,409,'The whole-customer transfer has changed. Reopen the allocation centre and review all services. Nothing was transferred.');
  try{
   const r=await (['complete','mixed'].includes(p.mode)?svc.applyComplete:svc.apply)(db,req.session.user,p,now());
   req.session.packageAllocationReceipt=r;req.session.packageAllocationResume=p.resume?{...p.resume,page:1}:undefined;res.redirect(303,PATH);
  }catch(e){
   // Only a confirmed rollback before any writes permits the same reviewed
   // selection to be retried. Keep its original expiry and fingerprint.
   if(e.retryablePreflight===true&&now()<p.expires){
    const key=token();req.session.packageAllocationPending={...p,key};
    return res.status(503).type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Transfer not saved</title></head><body style="font-family:system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:1rem;color:#17324d"><h1>Transfer not saved</h1><p>The database took too long to verify all linked accounts. No changes were saved.</p><p>Your reviewed selection is retained until its original expiry. Retry to check the current ownership and safety rules again.</p><form method="post" action="'+PATH+'/confirm"><input type="hidden" name="csrf" value="'+req.session.packageAllocationCsrf+'"><input type="hidden" name="key" value="'+key+'"><button type="submit" style="padding:.8rem 1.2rem;font:inherit">Retry verified transfer</button></form><p><a href="'+PATH+'">Return to allocation centre</a></p></body></html>');
   }
   handle(res,e,next);
  }
 });
 return router;
}
module.exports={PATH,createRouter};
