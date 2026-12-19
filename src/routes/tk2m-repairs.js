'use strict';
// Repairs screens: list, book in, repair page (status, notes, history), edit,
// print card, and repairers / loan phones for managers.
const express=require('express');
const crypto=require('node:crypto');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const repairs=require('../services/tk2m-repairs');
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
 if(!req.session.tk2mRepairsCsrf)req.session.tk2mRepairsCsrf=crypto.randomBytes(32).toString('hex');
 return req.session.tk2mRepairsCsrf;
}
function csrfCheck(req,res,next){
 const actual=String(req.body?.csrf||''),expected=String(req.session.tk2mRepairsCsrf||'');
 if(HEX64.test(actual)&&HEX64.test(expected)&&crypto.timingSafeEqual(Buffer.from(actual),Buffer.from(expected)))return next();
 return res.status(403).render('error',{title:'Form expired',message:'This form expired. Go back, reload the page and try again.'});
}
const staff=[requireAuth,noStore,roles('owner','manager','staff')];
const managers=[requireAuth,noStore,roles('owner','manager')];
const parse=express.urlencoded({extended:false,limit:'64kb'});

// Same stand-alone portal design as Data Review and Cellbase, not the legacy layout.
function portal(req,res,locals){
 return {layout:false,basePath:res.locals.basePath||'',assetVersion:res.locals.assetVersion,
  user:req.session.user,currentUser:req.session.user,csrf:csrfToken(req),
  STATUSES:repairs.STATUSES,STATUS_LABELS:repairs.STATUS_LABELS,notice:'',error:'',...locals};
}
function panelQuery(res,extra=''){
 const p=res.locals.panelMode?'panel=1':'';
 return [p,extra].filter(Boolean).join('&');
}
function go(res,path,extra=''){
 const q=panelQuery(res,extra);
 return res.redirect(303,(res.locals.basePath||'')+path+(q?(path.includes('?')?'&':'?')+q:''));
}
function actor(req){return {id:req.session.user.id,role:req.session.user.role};}
function handle(error,next,onUserError){
 if(error instanceof repairs.RepairError)return onUserError(error);
 return next(error);
}

router.get('/repairs',staff,async(req,res,next)=>{
 try{
  const status=['open','all',...repairs.STATUSES].includes(req.query.status)?req.query.status:'open';
  const [data,counts]=await Promise.all([repairs.list(db,{status,q:req.query.q,page:req.query.page}),repairs.counts(db)]);
  const notice=req.query.saved==='1'?'Saved.':'';
  res.render('tk2m-repairs-list',portal(req,res,{title:'Repairs',data,counts,notice}));
 }catch(error){next(error);}
});

async function bookForm(req,res,{status=200,error='',form={}}={}){
 const [suppliers,loans]=await Promise.all([repairs.suppliers(db),repairs.loanDevices(db)]);
 const picked=await repairs.client(db,form.client_id||req.query.client);
 const find=String(req.query.find||'').trim().slice(0,80);
 const matches=find?await repairs.findClients(db,find):[];
 res.status(status).render('tk2m-repairs-form',portal(req,res,{title:'Book in a repair',mode:'new',error,find,matches,picked,
  suppliers,loans:loans.filter(d=>!d.out_on_repair),
  form:{customer_name:picked?picked.client_name:'',cell_nr:picked?picked.cell_number:'',status:'booked_in',...form}}));
}

router.get('/repairs/new',staff,async(req,res,next)=>{
 try{await bookForm(req,res);}catch(error){next(error);}
});

router.post('/repairs',staff,parse,csrfCheck,async(req,res,next)=>{
 try{
  const id=await repairs.book(db,req.body,actor(req));
  return go(res,'/repairs/'+id,'saved=1');
 }catch(error){
  handle(error,next,e=>bookForm(req,res,{status:e.status,error:e.message,form:req.body}).catch(next));
 }
});

router.get('/repairs/setup',managers,async(req,res,next)=>{
 try{await setupPage(req,res);}catch(error){next(error);}
});

async function setupPage(req,res,{status=200,error='',notice=''}={}){
 const [suppliers,loans,fromCellbase,openCellbase]=await Promise.all([repairs.suppliers(db,{activeOnly:false}),repairs.loanDevices(db,{activeOnly:false}),
  repairs.cellbaseSuppliers(db),repairs.openCellbase(db)]);
 const moved=Number(req.query.continued);
 res.status(status).render('tk2m-repairs-setup',portal(req,res,{title:'Repairers and loan phones',suppliers,loans,fromCellbase,openCellbase,error,
  notice:notice||(Number.isSafeInteger(moved)&&moved>=0&&req.query.continued!==undefined?moved+' open Cellbase repair'+(moved===1?' is':'s are')+' now live repairs here.':'')
   ||(req.query.saved==='1'?'Saved.':'')}));
}
function setupAction(work){
 return [...managers,parse,csrfCheck,async(req,res,next)=>{
  try{await work(req);return go(res,'/repairs/setup','saved=1');}
  catch(error){handle(error,next,e=>setupPage(req,res,{status:e.status,error:e.message}).catch(next));}
 }];
}
router.post('/repairs/setup/suppliers',...setupAction(req=>repairs.addSupplier(db,req.body,actor(req))));
router.post('/repairs/setup/suppliers/:id/active',...setupAction(req=>repairs.setSupplierActive(db,req.params.id,req.body.active==='1')));
router.post('/repairs/setup/loan-devices',...setupAction(req=>repairs.addLoanDevice(db,req.body,actor(req))));
router.post('/repairs/setup/continue-cellbase',...managers,parse,csrfCheck,async(req,res,next)=>{
 try{const r=await repairs.continueOpenCellbase(db,actor(req));return go(res,'/repairs/setup','continued='+r.created);}
 catch(error){handle(error,next,e=>setupPage(req,res,{status:e.status,error:e.message}).catch(next));}
});
router.post('/repairs/setup/loan-devices/:id/active',...setupAction(req=>repairs.setLoanDeviceActive(db,req.params.id,req.body.active==='1')));

async function repairPage(req,res,{status=200,error=''}={}){
 const data=await repairs.get(db,req.params.id);
 if(!data)return res.status(404).render('error',{title:'Not found',message:'That repair was not found.'});
 const suppliers=await repairs.suppliers(db);
 const notice=req.query.saved==='1'?'Saved.':'';
 res.status(status).render('tk2m-repairs-detail',portal(req,res,{title:'Repair #'+data.repair.id,data,suppliers,error,notice}));
}

router.get('/repairs/:id(\\d+)',staff,async(req,res,next)=>{
 try{await repairPage(req,res);}catch(error){next(error);}
});

function repairAction(work){
 return [...staff,parse,csrfCheck,async(req,res,next)=>{
  try{await work(req);return go(res,'/repairs/'+Number(req.params.id),'saved=1');}
  catch(error){handle(error,next,e=>repairPage(req,res,{status:e.status,error:e.message}).catch(next));}
 }];
}
router.post('/repairs/:id(\\d+)/status',...repairAction(req=>repairs.updateStatus(db,req.params.id,req.body,actor(req))));
router.post('/repairs/:id(\\d+)/notes',...repairAction(req=>repairs.addNote(db,req.params.id,req.body,actor(req))));

// An old Cellbase repair, read only, with a button to continue it here while it is not collected.
async function cellbasePage(req,res,{status=200,error=''}={}){
 const data=await repairs.getCellbase(db,req.params.id);
 if(!data)return res.status(404).render('error',{title:'Not found',message:'That Cellbase repair was not found.'});
 res.status(status).render('tk2m-repairs-cellbase',portal(req,res,{title:'Cellbase repair #'+data.cb.cellbase_id,data,error}));
}
router.get('/repairs/cellbase/:id(\\d+)',staff,async(req,res,next)=>{
 try{await cellbasePage(req,res);}catch(error){next(error);}
});
router.post('/repairs/cellbase/:id(\\d+)/continue',staff,parse,csrfCheck,async(req,res,next)=>{
 try{const r=await repairs.continueCellbase(db,req.params.id,actor(req));return go(res,'/repairs/'+r.id,'saved=1');}
 catch(error){handle(error,next,e=>cellbasePage(req,res,{status:e.status,error:e.message}).catch(next));}
});

async function editForm(req,res,{status=200,error='',form=null}={}){
 const data=await repairs.get(db,req.params.id);
 if(!data)return res.status(404).render('error',{title:'Not found',message:'That repair was not found.'});
 const [suppliers,loans]=await Promise.all([repairs.suppliers(db),repairs.loanDevices(db)]);
 const r=data.repair;
 const keepSupplier=r.supplier_id&&!suppliers.some(s=>s.id===r.supplier_id)?[{id:r.supplier_id,name:r.supplier_name+' (retired)'}]:[];
 const picked=await repairs.client(db,(form&&form.client_id)||r.client_id);
 res.status(status).render('tk2m-repairs-form',portal(req,res,{title:'Edit repair #'+r.id,mode:'edit',repair:r,error,find:'',matches:[],picked,
  suppliers:[...suppliers,...keepSupplier],loans:loans.filter(d=>!d.out_on_repair||d.out_on_repair===r.id),
  form:form||{customer_name:r.customer_name,client_id:r.client_id,phone:r.phone,imei:r.imei,cell_nr:r.cell_nr,contact_nr:r.contact_nr,
   supplier_id:r.supplier_id,loan_device_id:r.loan_device_id,fault_description:r.fault_description,revision:r.revision}}));
}
router.get('/repairs/:id(\\d+)/edit',staff,async(req,res,next)=>{
 try{await editForm(req,res);}catch(error){next(error);}
});
router.post('/repairs/:id(\\d+)/edit',staff,parse,csrfCheck,async(req,res,next)=>{
 try{await repairs.edit(db,req.params.id,req.body,actor(req));return go(res,'/repairs/'+Number(req.params.id),'saved=1');}
 catch(error){handle(error,next,e=>editForm(req,res,{status:e.status,error:e.message,form:req.body}).catch(next));}
});

router.get('/repairs/:id(\\d+)/print',staff,async(req,res,next)=>{
 try{
  const data=await repairs.get(db,req.params.id);
  if(!data)return res.status(404).render('error',{title:'Not found',message:'That repair was not found.'});
  res.render('tk2m-repairs-print',portal(req,res,{title:'Repair card #'+data.repair.id,data}));
 }catch(error){next(error);}
});

module.exports=router;
