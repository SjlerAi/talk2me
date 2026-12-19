'use strict';
// Cellbase history screens: lookup for staff, import and link review for the Owner.
const express=require('express');
const crypto=require('node:crypto');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const history=require('../services/tk2m-cellbase-history');
const router=express.Router();
const HEX64=/^[a-f0-9]{64}$/;

function noStore(req,res,next){
 res.set('Cache-Control','private, no-store, max-age=0');
 res.set('X-Robots-Tag','noindex,nofollow,noarchive');
 next();
}
function roles(...allowed){
 return (req,res,next)=>{
  if(!allowed.includes(req.session.user?.role))
   return res.status(403).render('error',{title:'Access denied',message:'This area is not available for your role.'});
  next();
 };
}
function csrfToken(req){
 if(!req.session.tk2mCellbaseCsrf)req.session.tk2mCellbaseCsrf=crypto.randomBytes(32).toString('hex');
 return req.session.tk2mCellbaseCsrf;
}
function validCsrf(req){
 const actual=String(req.body?.csrf||''),expected=String(req.session.tk2mCellbaseCsrf||'');
 return HEX64.test(actual)&&HEX64.test(expected)&&crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(expected));
}
const viewers=[requireAuth,noStore,roles('owner','manager','staff')];
const managers=[requireAuth,noStore,roles('owner','manager')];
const owners=[requireAuth,noStore,roles('owner')];

router.get('/cellbase',viewers,async(req,res,next)=>{
 try{
  const result=await history.search(db,req.query.q);
  res.render('tk2m-cellbase-search',{title:'Cellbase history',result,user:req.session.user});
 }catch(error){next(error);}
});

router.get('/cellbase/customer/:id',viewers,async(req,res,next)=>{
 try{
  const data=await history.customerHistory(db,req.params.id);
  if(!data)return res.status(404).render('error',{title:'Not found',message:'That Cellbase customer was not found.'});
  res.render('tk2m-cellbase-customer',{title:'Cellbase customer',mode:'customer',data,user:req.session.user});
 }catch(error){next(error);}
});

router.get('/cellbase/client/:id',viewers,async(req,res,next)=>{
 try{
  const data=await history.accountHistory(db,req.params.id);
  if(!data)return res.status(404).render('error',{title:'Not found',message:'That CRM customer was not found.'});
  res.render('tk2m-cellbase-customer',{title:'Cellbase history',mode:'client',data,user:req.session.user});
 }catch(error){next(error);}
});

async function adminPage(req,res,{status=200,notice='',error='',result=null}={}){
 const data=await history.preview(db);
 const queue=await history.reviewQueue(db,100);
 res.status(status).render('tk2m-cellbase-admin',{title:'Cellbase import',data,queue,notice,error,result,
  csrf:csrfToken(req),user:req.session.user});
}

router.get('/cellbase/admin',managers,async(req,res,next)=>{
 try{await adminPage(req,res);}catch(error){next(error);}
});

router.post('/cellbase/admin/import',owners,async(req,res,next)=>{
 try{
  if(!validCsrf(req))return await adminPage(req,res,{status:403,error:'This form expired. Reload the page and try again.'});
  if(String(req.body.confirm||'')!=='yes')return await adminPage(req,res,{status:400,error:'Tick the box to confirm the import.'});
  let result;
  try{
   result=await history.runImport(db,{actor:req.session.user,expectedFingerprint:String(req.body.fingerprint||''),
    ip:req.ip,userAgent:req.get('user-agent')||''});
  }catch(error){
   return await adminPage(req,res,{status:409,error:error.message});
  }
  return await adminPage(req,res,{notice:'Import finished. Every Cellbase record is now in the CRM.',result});
 }catch(error){next(error);}
});

router.post('/cellbase/admin/relink',owners,async(req,res,next)=>{
 try{
  if(!validCsrf(req))return await adminPage(req,res,{status:403,error:'This form expired. Reload the page and try again.'});
  let result;
  try{
   result=await history.refreshLinks(db,{actor:req.session.user,ip:req.ip,userAgent:req.get('user-agent')||''});
  }catch(error){
   return await adminPage(req,res,{status:409,error:error.message});
  }
  const linked=(result.links.auto||0)+(result.links.confirmed||0),was=(result.beforeLinks.auto||0)+(result.beforeLinks.confirmed||0);
  return await adminPage(req,res,{notice:`Matches re-checked. Linked customers: ${linked.toLocaleString('en-ZA')} (was ${was.toLocaleString('en-ZA')}). Still to check: ${(result.links.review||0).toLocaleString('en-ZA')}.`});
 }catch(error){next(error);}
});

router.post('/cellbase/admin/link/:id',managers,async(req,res,next)=>{
 try{
  if(!validCsrf(req))return await adminPage(req,res,{status:403,error:'This form expired. Reload the page and try again.'});
  try{
   await history.decide(db,{actor:req.session.user,linkId:req.params.id,action:String(req.body.action||''),
    accountId:req.body.account_id,note:req.body.note,ip:req.ip,userAgent:req.get('user-agent')||''});
  }catch(error){
   return await adminPage(req,res,{status:409,error:error.message});
  }
  return await adminPage(req,res,{notice:'Saved.'});
 }catch(error){next(error);}
});

module.exports=router;
