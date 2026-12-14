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
function reviewState(body){
 return {target:chosenIds(body.target)[0]||null,groups:body.quick==='1'?[]:chosenIds(body.group).slice(0,svc.MAX_GROUPS),lines:body.quick==='1'?[]:chosenIds(body.line).slice(0,svc.MAX_LINES),quickGroup:body.quick==='1'&&chosenIds(body.group).length===1?chosenIds(body.group)[0]:null};
}
const guidance=mode=>mode==='whole'?'Tick at least one entire customer portfolio below, then choose Review entire customer transfer.':'Open View and select individual lines below a customer and tick at least one line, then choose Review selected lines. To move a whole customer, use the entire-customer checkbox and button instead.';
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
   show(res.status(status),{view:'list',csrf:req.session.packageAllocationCsrf,receipt,...data,reconciliationAvailable:now()<reconcile.CLOSE_AT,selectionNotice:notice,selectionState:selection});
  }catch(e){handle(res,e,next);}
 }
 router.get(PATH,(req,res,next)=>renderList(req,res,next,{}));
 router.get(PATH+'/reconcile',async(req,res,next)=>{
  if(now()>=reconcile.CLOSE_AT)return res.redirect(303,PATH);
  delete req.session.packageReconciliationPending;
  try{
   const p=await reconcile.snapshot(db,d=>reconcile.plan(d,req.session.user));
   const key=token();
   if(p.batchLines)req.session.packageReconciliationPending={key,actor:Number(req.session.user.id),fingerprint:p.fingerprint,expires:now()+600000};
   const receipt=req.session.packageReconciliationReceipt||null;delete req.session.packageReconciliationReceipt;
   // Do not render identity evidence, outside records, or internal plans.
   const {plans,fingerprint,...report}=p;
   show(res,{view:'reconcile',csrf:req.session.packageAllocationCsrf,key,report,receipt});
  }catch(e){handle(res,e,next);}
 });
 router.post(PATH+'/reconcile/confirm',async(req,res,next)=>{
  const p=req.session.packageReconciliationPending;
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf)||!p||!equal(p.key,req.body.key)||now()>=reconcile.CLOSE_AT)return deny(res,409,'Invalid or expired reconciliation. Reopen the allocation page.');
  delete req.session.packageReconciliationPending;
  try{
   req.session.packageReconciliationReceipt=await reconcile.apply(db,req.session.user,p,now());
   res.redirect(303,PATH+'/reconcile');
  }catch(e){if(e.expose)return renderList(req,res,next,{}, {notice:e.message,status:e.status});handle(res,e,next);}
 });
 router.get(PATH+'/operational',async(req,res,next)=>{
  if(now()>=operational.CLOSE_AT)return res.redirect(303,PATH);
  delete req.session.packageOperationalPending;
  try{
   const p=await operational.snapshot(db,d=>operational.plan(d,req.session.user));
   const key=token(),kind=typeof req.query.kind==='string'&&Object.hasOwn(p.buckets,req.query.kind)?req.query.kind:'all';
   const wanted=kind==='all'?p.rows:p.rows.filter(r=>r.kind===kind);
   const pages=Math.max(1,Math.ceil(wanted.length/25)),page=Math.min(pages,Math.max(1,Math.floor(Number(req.query.page)||1)));
   const candidates=Object.fromEntries(p.approvals.map(e=>[e.id,e.revision]));
   req.session.packageOperationalPending={key,actor:Number(req.session.user.id),fingerprint:p.fingerprint,candidates,expires:now()+600000};
   const receipt=req.session.packageOperationalReceipt||null;delete req.session.packageOperationalReceipt;
   show(res,{view:'operational',csrf:req.session.packageAllocationCsrf,key,report:{original:p.original,active:p.active,buckets:p.buckets,batchLines:p.batchLines,summary:p.summary,rows:wanted.slice((page-1)*25,page*25),kind,page,pages},receipt});
  }catch(e){handle(res,e,next);}
 });
 router.post(PATH+'/operational/confirm',async(req,res,next)=>{
  const p=req.session.packageOperationalPending,kind=req.body.kind,group=chosenIds(req.body.group)[0];
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf)||!p||!equal(p.key,req.body.key)||now()>=operational.CLOSE_AT||!['auto','approval'].includes(kind)||kind==='approval'&&(!group||!Object.hasOwn(p.candidates,group)))return deny(res,409,'Invalid or expired operational review. Reopen the allocation page.');
  delete req.session.packageOperationalPending;
  try{
   req.session.packageOperationalReceipt=await operational.apply(db,req.session.user,{...p,kind,group,fingerprint:kind==='auto'?p.fingerprint:p.candidates[group]},now());
   res.redirect(303,PATH+'/operational');
  }catch(e){if(e.expose)return renderList(req,res,next,{}, {notice:e.message,status:e.status});handle(res,e,next);}
 });
 router.get(PATH+'/results',async(req,res,next)=>{
  delete req.session.packageConsultantPending;
  try{
   const p=await consultants.snapshot(db,d=>consultants.plan(d,req.session.user)),key=token(),open=now()<consultants.CLOSE_AT;
   if(open&&(p.batchLines||p.decisions.length))req.session.packageConsultantPending={key,actor:Number(req.session.user.id),fingerprint:p.fingerprint,decisions:Object.fromEntries(p.decisions.map(e=>[e.id+':'+e.target,e.revision])),expires:now()+600000};
   const receipt=req.session.packageConsultantReceipt||null;delete req.session.packageConsultantReceipt;
   const {batch,fingerprint,decisions,...report}=p;
   const registerOnly=req.query.view==='register';const staffFilter=typeof req.query.staff==='string'&&/^\d+$/.test(req.query.staff)?Number(req.query.staff):null;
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
  return renderList(req,res,next,req.body);
 });
 router.get(PATH+'/review',(req,res)=>res.redirect(303,PATH));
 router.post(PATH+'/review',async(req,res,next)=>{
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf))return deny(res,403,'Invalid form. Reopen the page.');
  delete req.session.packageAllocationPending;
  try{
   const mode=req.body.mode,raw={mode,source:req.body.source,target:req.body.target,ids:mode==='whole'?req.body.group:req.body.line};
   if(req.body.quick==='1'&&(mode!=='whole'||typeof req.body.group!=='string'||chosenIds(req.body.group).length!==1||req.body.line!=null))return renderList(req,res,next,req.body,{notice:'Choose exactly one customer and a consultant for this transfer. Nothing was transferred.',selection:reviewState(req.body),status:400});
   if(!['whole','lines'].includes(mode))return renderList(req,res,next,req.body,{notice:'Choose whether to transfer entire customers or selected individual lines. Nothing was transferred.',selection:reviewState(req.body),status:400});
   if(raw.ids==null||raw.ids===''||(Array.isArray(raw.ids)&&!raw.ids.length))return renderList(req,res,next,req.body,{notice:guidance(mode)+' Nothing was transferred.',selection:reviewState(req.body),status:400});
   const p=await svc.snapshot(db,d=>svc.selection(d,req.session.user,raw));
   const key=token();
   req.session.packageAllocationPending={key,actor:Number(req.session.user.id),ids:p.ids,mode:p.mode,source:p.source,target:p.target,fingerprint:p.fingerprint,expires:now()+600000};
   show(res,{view:'review',csrf:req.session.packageAllocationCsrf,key,plan:p});
  }catch(e){
   if(e.expose&&[400,409].includes(e.status)){
    const notice=e.message==='Choose a valid, bounded set of customers or lines.'?'Choose a valid selection of up to '+(req.body.mode==='whole'?svc.MAX_GROUPS+' customer groups':svc.MAX_LINES+' individual lines')+' per review. Nothing was transferred.':e.message;
    return renderList(req,res,next,req.body,{notice,selection:reviewState(req.body),status:e.status});
   }
   handle(res,e,next);
  }
 });
 router.post(PATH+'/confirm',async(req,res,next)=>{
  const p=req.session.packageAllocationPending;
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf)||!p||!equal(p.key,req.body.key))return deny(res,409,'Invalid or expired review. Reopen the page.');
  delete req.session.packageAllocationPending;
  try{
   const r=await svc.apply(db,req.session.user,p,now());
   req.session.packageAllocationReceipt=r;res.redirect(303,PATH);
  }catch(e){handle(res,e,next);}
 });
 return router;
}
module.exports={PATH,createRouter};
