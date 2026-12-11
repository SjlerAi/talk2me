'use strict';
const db=require('../config/db');
const {requireAuth}=require('./auth');
const service=require('../services/tk2m-staff-delegations');
function enabled(res) {return Boolean(res.locals.isLive||res.locals.isStaging);}
function missing(e) {return e?.code==='ER_NO_SUCH_TABLE';}
async function has(req,res,key,{pool=db,log=true}={}){
  const user=req.session?.user;
  if(!user)return false;
  if(service.inherited(user.role,key))return true;
  if(!enabled(res))return false;
  try{return await service.allowed(pool,user,key,{log});}
  catch(e){if(missing(e))return false;throw e;}
}
async function inTransaction(req,res,conn,key,{log=true}={}){
  const user=req.session?.user;
  if(!user)return false;
  if(service.inherited(user.role,key))return true;
  if(!enabled(res))return false;
  try{return await service.allowedInTransaction(conn,user,key,{log});}
  catch(e){if(missing(e))return false;throw e;}
}
function guard(key,baselineRoles,existingGuard,options={}){
  return guardAny([key],baselineRoles,existingGuard,options);
}
function guardAny(keys,baselineRoles,existingGuard,{pool=db,authenticate=requireAuth}={}){
  if(!Array.isArray(keys)||!keys.length||keys.some(key=>!service.CATALOG.some(c=>c.key===key)))throw new Error('Unknown delegated capability');
  return (req,res,next)=>{
    // Preserve the original guard (including existing role and daily-session
    // policy) for all previously authorised requests.
    if(!req.session?.user||baselineRoles.includes(req.session.user.role)||!enabled(res))return existingGuard(req,res,next);
    return authenticate(req,res,()=>{
      (async()=>{for(const key of keys)if(await has(req,res,key,{pool}))return true;return false;})().then(ok=>{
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
  // My Responsibilities lists all named assignments. Keep inherited assignments out of the extra shortcut rail to avoid duplicating normal role navigation.
  try{return (await service.toolsFor(pool,req.session.user)).filter(tool=>!tool.inherited);}
  catch(e){if(!missing(e))console.error('Delegated navigation unavailable',e.code||e.name);return [];}
}
module.exports={guard,guardAny,has,inTransaction,panel,toolsFor,enabled,missing};
