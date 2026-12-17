'use strict';
const express=require('express');
const crypto=require('node:crypto');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const {trackEvent}=require('../services/usage-telemetry');
const priority=require('../services/tk2m-staff-priorities');
const early=require('../services/tk2m-early-priority-review');
const reminders=require('../services/tk2m-owner-reminders');
const router=express.Router();
const enabled=String(process.env.CRM_LIVE_MODE||'').toLowerCase()==='true';
function token(req){if(!req.session.tk2mPriorityCsrf)req.session.tk2mPriorityCsrf=crypto.randomBytes(32).toString('hex');return req.session.tk2mPriorityCsrf;}
function valid(req){const a=req.get('X-TK2M-Priority-CSRF'),b=req.session.tk2mPriorityCsrf;return typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
function handle(fn,{write=false}={}){
 return async(req,res,next)=>{
  if(!enabled)return res.sendStatus(404);
  res.set('Cache-Control','private, no-store');
  res.set('X-Content-Type-Options','nosniff');
  if(write&&!valid(req))return res.status(403).json({ok:false,error:'Refresh your planning screen before saving.'});
  try{const result=await fn(req);return res.json({...result,...(!write?{csrf:token(req)}:{})});}
  catch(error){if(error.expose&&[400,403,404,409,429].includes(error.status))return res.status(error.status).json({ok:false,error:error.message});return next(error);}
 };
}
router.get('/api/tk2m/priorities',requireAuth,handle(req=>priority.getMine(db,req.session.user)));
router.post('/api/tk2m/priorities/submit',requireAuth,handle(req=>priority.submitPlan(db,req.session.user,req.body),{write:true}));
router.post('/api/tk2m/priorities/resolve',requireAuth,handle(req=>priority.resolvePriority(db,req.session.user,req.body),{write:true}));
router.post('/api/tk2m/priorities/observe',requireAuth,handle(async req=>{
 const result=await priority.observe(db,req.session.user,req.body);
 if(result.acknowledged&&!result.replayed)await trackEvent({staffId:req.session.user.id,eventType:req.body?.context==='early_afternoon'?'early_brief_reviewed':'communications_brief_reviewed',screenKey:'communications-briefing',routePath:'/api/tk2m/priorities/observe',moduleName:'communications',httpMethod:'POST',httpStatus:200,metadata:{kind:String(req.body?.context||''),evidence:'observed_dismissal_not_proof_of_reading'}});
 return result;
},{write:true}));
router.post('/api/tk2m/priorities/retire-reference',requireAuth,handle(req=>priority.retireReference(db,req.session.user,req.body),{write:true}));
router.get('/api/tk2m/priorities/early-review',requireAuth,handle(req=>early.listOwners(db,req.session.user)));
router.post('/api/tk2m/priorities/early-review',requireAuth,handle(req=>early.requestEarlyReview(db,req.session.user,req.body),{write:true}));
router.get('/api/tk2m/priorities/history',requireAuth,handle(req=>priority.ownerHistory(db,req.session.user,req.query)));
router.get('/api/tk2m/priorities/owner-reminders',requireAuth,handle(req=>reminders.list(db,req.session.user)));
router.post('/api/tk2m/priorities/owner-reminders',requireAuth,handle(req=>reminders.send(db,req.session.user,req.body),{write:true}));
router.get('/api/tk2m/priorities/owner-reminders/pending',requireAuth,handle(req=>reminders.pending(db,req.session.user,req.query)));
router.post('/api/tk2m/priorities/owner-reminders/observe',requireAuth,handle(req=>reminders.observe(db,req.session.user,req.body),{write:true}));
router.get('/backoffice/daily-reminders',requireAuth,async(req,res,next)=>{
 if(!enabled)return res.sendStatus(404);
 res.set('Cache-Control','private, no-store');
 try{
  await reminders.list(db,req.session.user);
  return res.render('tk2m-owner-reminders',{title:'Daily Reminder Control Centre',reminderCsrf:token(req)});
 }catch(error){if(error.status===403)return res.sendStatus(403);return next(error);}
});
router.get('/api/tk2m/priorities/assigned',requireAuth,handle(req=>priority.assigned(db,req.session.user,req.query)));
router.post('/api/tk2m/priorities/assigned',requireAuth,handle(req=>priority.assign(db,req.session.user,req.body),{write:true}));
router.post('/api/tk2m/priorities/assigned/status',requireAuth,handle(req=>priority.advance(db,req.session.user,req.body),{write:true}));
router.post('/api/tk2m/priorities/assigned/important',requireAuth,handle(req=>priority.setImportant(db,req.session.user,req.body),{write:true}));
module.exports=router;
