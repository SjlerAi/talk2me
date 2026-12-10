'use strict';
const express=require('express');
const crypto=require('node:crypto');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const svc=require('../services/tk2m-staff-delegations');
const {enabled}=require('../middleware/tk2m-staff-delegation');
function sameToken(a,b){
  return typeof a==='string'&&typeof b==='string'&&/^[0-9a-f]{64}$/.test(a)&&/^[0-9a-f]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
}
function createRouter({pool=db,authenticate=requireAuth}={}){
  const router=express.Router();
  router.get('/my-responsibilities',authenticate,async(req,res,next)=>{
    if(!enabled(res))return res.sendStatus(404);
    res.set('Cache-Control','private, no-store');
    try{
      const tools=await svc.toolsFor(pool,req.session.user);
      res.render('my-responsibilities',{title:'My Responsibilities',tools});
    }catch(e){if(e.code==='ER_NO_SUCH_TABLE')return res.status(503).render('error',{title:'Unavailable',message:'Additional responsibilities are not installed.'});next(e);}
  });
  router.post('/backoffice/staff/:id/delegations',authenticate,async(req,res,next)=>{
    if(!enabled(res))return res.sendStatus(404);
    res.set('Cache-Control','private, no-store');
    if(req.session?.user?.role!=='owner'||!sameToken(req.body?.csrf,req.session.staffDelegationCsrf))return res.status(403).render('error',{title:'Access denied',message:'Only the Owner may save responsibilities from an open staff profile.'});
    try{
      await svc.save(pool,req.session.user,req.params.id,req.body);
      const panel=String(req.query.panel||req.body.panel||'')==='1'?'&panel=1':'';
      return res.redirect(303,(res.locals.basePath||'')+'/backoffice/staff/'+svc.staffId(req.params.id)+'?delegations_saved=1'+panel+'#staff-responsibilities');
    }catch(e){
      if(e.expose&&[400,403,409].includes(e.status))return res.status(e.status).render('error',{title:'Staff responsibilities',message:e.message});
      if(e.code==='ER_NO_SUCH_TABLE')return res.status(503).render('error',{title:'Unavailable',message:'Additional responsibilities are not installed. No grant was changed.'});
      next(e);
    }
  });
  return router;
}
module.exports={createRouter,sameToken};
