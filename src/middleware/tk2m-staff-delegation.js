'use strict';
const db=require('../config/db');
const {requireAuth}=require('./auth');
const service=require('../services/tk2m-staff-delegations');
function enabled(res) {return Boolean(res.locals.isLive||res.locals.isStaging);}
function missing(e) {return e?.code==='ER_NO_SUCH_TABLE';}
function guard(key,baselineRoles,existingGuard,{pool=db,authenticate=requireAuth}={}) {
  if(!service.CATALOG.some(c=>c.key===key))throw new Error('Unknown delegated capability: '+key);
  return (req,res,next)=>{
    // Preserve the original guard (including existing role and daily-session
    // policy) for all previously authorised requests.
    if(!req.session?.user||baselineRoles.includes(req.session.user.role)||!enabled(res))return existingGuard(req,res,next);
    return authenticate(req,res,()=>{
      service.allowed(pool,req.session.user,key).then(ok=>{
        if(!ok)return res.status(403).render('error',{title:'Access denied',message:'This responsibility has not been granted or has expired.'});
        res.set('Cache-Control','private, no-store');
        next();
      }).catch(e=>{
        if(missing(e))return res.status(403).render('error',{title:'Access denied',message:'Delegated responsibilities are not available.'});
        next(e);
      });
    });
  };
}
async function panel(req,res,id,pool=db){
  if(!enabled(res)||req.session?.user?.role!=='owner')return null;
  try{
    const data=await service.panel(pool,req.session.user,id);
    if(data?.available){
      const crypto=require('node:crypto');
      if(!req.session.staffDelegationCsrf)req.session.staffDelegationCsrf=crypto.randomBytes(32).toString('hex');
      data.csrf=req.session.staffDelegationCsrf;
    }
    return data;
  }catch(e){
    if(missing(e))return {available:false,reason:'Additional responsibilities are not yet installed.'};
    throw e;
  }
}
async function toolsFor(req,res,pool=db){
  if(!enabled(res)||!req.session?.user||req.session.user.role==='owner')return [];
  try{return await service.toolsFor(pool,req.session.user);}
  catch(e){if(!missing(e))console.error('Delegated navigation unavailable',e.code||e.name);return [];}
}
module.exports={guard,panel,toolsFor,enabled,missing};
