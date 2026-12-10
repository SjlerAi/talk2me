'use strict';
const express=require('express');
const crypto=require('node:crypto');
const svc=require('../services/temporary-johnny-reassignment');
const PATH='/temporary/johnny-individual-reassignment';
const token=()=>crypto.randomBytes(32).toString('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
function createRouter({db,requireAuth,now=Date.now}){
 const router=express.Router();
 const show=(res,data)=>res.render('temporary-johnny-reassignment',{layout:false,path:PATH,...data});
 const deny=(res,status,message)=>res.status(status).type('text/plain').send(message);
 router.use(PATH,requireAuth,async(req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer'});
  if(now()>=svc.CLOSE_AT)return deny(res,410,'The temporary reassignment page has expired.');
  try{
   const [staff]=await db.query('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id IN (1,9)');
   if(!svc.allowed(req.session.user,staff,now()))return deny(res,403,'This temporary page is restricted to the authorised owners.');
   if(!req.session.johnnyReassignCsrf)req.session.johnnyReassignCsrf=token();
   next();
  }catch(e){next(e);}
 });
 const handle=(res,e,next)=>e.expose?deny(res,e.status,e.message):next(e);
 router.get(PATH,async(req,res,next)=>{
  try{
   const data=await svc.load(db);
   if(!svc.allowed(req.session.user,data.staff,now()))return deny(res,403,'Access denied.');
   const all=svc.groups(data);
   const q=String(req.query.q||'').trim().slice(0,100),needle=q.toLowerCase();
   const mode=req.query.mode==='blocked'?'blocked':req.query.mode==='all'?'all':'eligible';
   const filtered=all.filter(g=>(mode==='all'||(mode==='eligible'?g.eligible:!g.eligible))&&(!needle||[g.name,g.ref,...g.lines.map(l=>l.name)].some(v=>String(v).toLowerCase().includes(needle))));
   const size=svc.MAX_GROUPS,pages=Math.max(1,Math.ceil(filtered.length/size)),page=Math.min(pages,Math.max(1,Math.floor(Number(req.query.page)||1)));
   const count=xs=>xs.reduce((n,g)=>n+g.lines.length,0);
   const receipt=req.session.johnnyReassignReceipt||null;delete req.session.johnnyReassignReceipt;
   show(res,{view:'list',csrf:req.session.johnnyReassignCsrf,q,mode,page,pages,groups:filtered.slice((page-1)*size,page*size),filtered:filtered.length,totalAccounts:all.length,totalLines:count(all),eligibleLines:count(all.filter(g=>g.eligible)),blockedLines:count(all.filter(g=>!g.eligible)),targets:svc.targets(data.staff),receipt,maxLines:svc.MAX_LINES});
  }catch(e){handle(res,e,next);}
 });
 router.post(PATH+'/review',async(req,res,next)=>{
  try{
   if(!equal(req.session.johnnyReassignCsrf,req.body.csrf))return deny(res,403,'Invalid or expired form. Reopen the page.');
   delete req.session.johnnyReassignPending;
   const plan=await svc.preview(db,req.session.user,req.body.group,req.body.target,now());
   const key=token();req.session.johnnyReassignPending={key,actor:Number(req.session.user.id),target:plan.recipient.id,ids:plan.ids,fingerprint:plan.fingerprint,expires:now()+10*60*1000};
   show(res,{view:'review',csrf:req.session.johnnyReassignCsrf,key,plan});
  }catch(e){handle(res,e,next);}
 });
 router.post(PATH+'/confirm',async(req,res,next)=>{
  try{
   const pending=req.session.johnnyReassignPending;
   if(!equal(req.session.johnnyReassignCsrf,req.body.csrf)||!pending||!equal(pending.key,req.body.key))return deny(res,409,'Invalid or expired review. Reopen the page.');
   delete req.session.johnnyReassignPending;
   const result=await svc.apply(db,req.session.user,pending,now());
   req.session.johnnyReassignReceipt=result;
   res.redirect(303,PATH);
  }catch(e){handle(res,e,next);}
 });
 return router;
}
module.exports={PATH,createRouter};
