'use strict';
const express=require('express'),crypto=require('node:crypto');
const svc=require('../services/tk2m-customer-package-allocation');
const PATH='/temporary/customer-package-allocation';
const token=()=>crypto.randomBytes(32).toString('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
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
 async function renderList(req,res,next,raw){
  try{
   const data=await svc.snapshot(db,d=>{if(!svc.allowed(req.session.user,d.staff))throw Object.assign(new Error('Access denied.'),{status:403,expose:true});return svc.list(d,raw);});
   const receipt=req.session.packageAllocationReceipt||null;delete req.session.packageAllocationReceipt;
   show(res,{view:'list',csrf:req.session.packageAllocationCsrf,receipt,...data});
  }catch(e){handle(res,e,next);}
 }
 router.get(PATH,(req,res,next)=>renderList(req,res,next,{}));
 router.post(PATH+'/filter',(req,res,next)=>{
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf))return deny(res,403,'Invalid form. Reopen the page.');
  return renderList(req,res,next,req.body);
 });
 router.post(PATH+'/review',async(req,res,next)=>{
  if(!equal(req.session.packageAllocationCsrf,req.body.csrf))return deny(res,403,'Invalid form. Reopen the page.');
  delete req.session.packageAllocationPending;
  try{
   const mode=req.body.mode,raw={mode,source:req.body.source,target:req.body.target,ids:mode==='whole'?req.body.group:req.body.line};
   const p=await svc.snapshot(db,d=>svc.selection(d,req.session.user,raw));
   const key=token();
   req.session.packageAllocationPending={key,actor:Number(req.session.user.id),ids:p.ids,mode:p.mode,source:p.source,target:p.target,fingerprint:p.fingerprint,expires:now()+600000};
   show(res,{view:'review',csrf:req.session.packageAllocationCsrf,key,plan:p});
  }catch(e){handle(res,e,next);}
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
