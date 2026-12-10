'use strict';

const express=require('express');
const crypto=require('crypto');
const multer=require('multer');
const db=require('../config/db');
const {requireAuth}=require('../middleware/auth');
const {audit}=require('../services/audit');
const {snapshot,buildReport,parseSupplier,reconcile,reportFingerprint,reportFilters}=require('../services/tk2m-upgrade-report');
const {makeUpgradeWorkbook,makeReconciliationWorkbook,XLSX_MIME}=require('../services/tk2m-upgrade-workbook');
const {storeUploadedFile,createWorkDispatch,createInternalWorkbookDispatch}=require('../services/work-dispatch');
const router=express.Router();
const management=new Set(['owner','manager','admin']);
const pending=new Map();
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:4*1024*1024,files:1,fields:4}}).single('supplier_file');

function authorised(req,res,next){
  if(!management.has(String(req.session?.user?.role||'')))return res.status(403).render('error',{title:'Access denied',message:'The Upgrade Centre is a management report.'});
  res.set('Cache-Control','private, no-store');
  next();
}
const staffDelegation=require('../middleware/tk2m-staff-delegation');
const allocationAccess=staffDelegation.guard('upgrades.allocate',[...management],authorised);
const reconciliationAccess=staffDelegation.guard('upgrades.reconcile',[...management],authorised);
const excelDeliveryAccess=staffDelegation.guard('upgrades.dispatch_excel',[...management],authorised);
const centreAccess=staffDelegation.guardAny(['upgrades.allocate','upgrades.reconcile','upgrades.dispatch_excel'],[...management],authorised);
const reportAccess=staffDelegation.guardAny(['upgrades.allocate','upgrades.dispatch_excel'],[...management],authorised);
function csrf(req){
  if(!req.session.upgradeReportCsrf)req.session.upgradeReportCsrf=crypto.randomBytes(32).toString('hex');
  return req.session.upgradeReportCsrf;
}
function validCsrf(req){
  const a=String(req.body?.upgrade_csrf||''),b=String(req.session.upgradeReportCsrf||'');
  return /^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
}
function error(res,status,message){return res.status(status).render('error',{title:'Upgrade Centre',message});}
const load=async (input,connection=null)=>{const filters=reportFilters(input);return buildReport(await snapshot(db,{connection}),filters);};
function filterFailure(res,next,e){if(e?.status===400&&e.expose)return error(res,400,e.message);return next(e);}
function filename(report){return 'TK2M_Upgrades_'+report.today+(report.filters.staff_id==='all'?'':'_staff_'+report.filters.staff_id)+'.xlsx';}
function excel(res,name,buffer){res.set('Content-Type',XLSX_MIME);res.set('Content-Disposition','attachment; filename="'+name+'"');return res.send(buffer);}
async function render(req,res,report,confirmation=null){
  const inherited=management.has(String(req.session?.user?.role||''));
  const canReconcile=inherited||await staffDelegation.has(req,res,'upgrades.reconcile',{log:false});
  const canAllocate=inherited||await staffDelegation.has(req,res,'upgrades.allocate',{log:false});
  const canExcel=inherited||await staffDelegation.has(req,res,'upgrades.dispatch_excel',{log:false});
  if(!report){
    if(!canReconcile)return error(res,403,'Supplier reconciliation has not been granted.');
    return res.render('upgrade-centre',{title:'Supplier Upgrade Reconciliation',reconciliationOnly:true,canReconcile,upgradeCsrf:csrf(req)});
  }
  const size=50,pages=Math.max(1,Math.ceil(report.groups.length/size));
  const page=Math.min(pages,Math.max(1,parseInt(req.query?.page,10)||1));
  const queryFor=(changes={})=>new URLSearchParams({...report.filters,...changes}).toString();
  const delegatedAllocation=!inherited;
  const allocationReceipt=delegatedAllocation?req.session.delegatedAllocationReceipt||null:null;
  if(allocationReceipt)delete req.session.delegatedAllocationReceipt;
  return res.render('upgrade-centre',{title:'Upgrade Centre',report,groups:report.groups.slice((page-1)*size,page*size),page,pages,queryFor,upgradeCsrf:csrf(req),confirmation,sent:req.query?.sent==='1',delegatedAllocation,allocationReceipt,canReconcile,canAllocate,canExcel,reconciliationOnly:false});
}
router.get('/upgrade-centre',requireAuth,centreAccess,async(req,res,next)=>{
  try{
    const canAllocate=await staffDelegation.has(req,res,'upgrades.allocate',{log:false});
    const canExcel=await staffDelegation.has(req,res,'upgrades.dispatch_excel',{log:false});
    if(req.query.view==='reconciliation'||!canAllocate&&!canExcel)return await render(req,res,null);
    return await render(req,res,await load(req.query));
  }catch(e){filterFailure(res,next,e);}
});
router.get('/upgrade-centre.xlsx',requireAuth,reportAccess,async(req,res,next)=>{
  try{const report=await load(req.query);return excel(res,filename(report),makeUpgradeWorkbook(report));}catch(e){filterFailure(res,next,e);}
});
// Keep the previous CSV endpoint and its column contract for existing workflows.
router.get('/upgrade-centre.csv',requireAuth,reportAccess,async(req,res,next)=>{
  try{
    const report=await load(req.query);
    const esc=v=>{let s=String(v??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';};
    const rows=[['Client','Account','Cellphone','Package','Handset','Previous Upgrade','Term Months','Next Upgrade','Previous Consultant','Line Status']];
    for(const g of report.groups)for(const l of g.lines)rows.push([l.client_name,g.account,l.cell_number,l.package_name,l.handset,l.previous_date,l.term,l.next_date,l.last_consultant,l.line_status]);
    res.set('Content-Type','text/csv; charset=utf-8');res.set('Content-Disposition','attachment; filename="talk2me-upgrades.csv"');return res.send('\ufeff'+rows.map(r=>r.map(esc).join(',')).join('\n'));
  }catch(e){filterFailure(res,next,e);}
});
router.post('/upgrade-centre/reconcile',requireAuth,reconciliationAccess,(req,res,next)=>{
  upload(req,res,async uploadError=>{
    if(uploadError)return error(res,400,'Select one supplier file smaller than 4 MB.');
    if(!validCsrf(req))return error(res,403,'The form expired. Reopen the Upgrade Centre.');
    if(!req.file)return error(res,400,'Select the original supplier workbook or comparison CSV.');
    let source;
    try{source=parseSupplier(req.file.buffer,req.file.originalname);}
    catch(e){return error(res,400,String(e.message||'The supplier workbook could not be read.').slice(0,300));}
    try{
      // The upload can take time; check the current grant again before the read-only snapshot.
      if(!await staffDelegation.has(req,res,'upgrades.reconcile',{log:false}))return error(res,403,'Supplier reconciliation has not been granted or has been withdrawn.');
      const result=reconcile(source,await snapshot(db));
      return excel(res,'TK2M_Supplier_Reconciliation_'+result.today+'.xlsx',makeReconciliationWorkbook(result));
    }catch(e){filterFailure(res,next,e);}
  });
});
router.post('/upgrade-centre/dispatch/preview',requireAuth,excelDeliveryAccess,async(req,res,next)=>{
  if(!validCsrf(req))return error(res,403,'The form expired. Reopen the Upgrade Centre.');
  try{
    const report=await load(req.body),staff=report.staff.find(s=>String(s.id)===report.filters.staff_id);
    if(!staff||!report.selected)return error(res,400,'Choose one active staff member with matching upgrade lines before sending.');
    const now=Date.now();
    for(const [k,v] of pending)if(v.expires<=now)pending.delete(k);
    if(pending.size>=1000)return error(res,503,'Too many pending confirmations. Reopen the report later.');
    const token=crypto.randomBytes(32).toString('hex');
    pending.set(token,{userId:Number(req.session.user.id),sessionId:req.sessionID,expires:now+10*60000,filters:report.filters,fingerprint:reportFingerprint(report),recipient:staff.id});
    return await render(req,res,report,{token,staffName:staff.full_name,lines:report.selected,accounts:report.groups.length});
  }catch(e){filterFailure(res,next,e);}
});
router.post('/upgrade-centre/dispatch/confirm',requireAuth,excelDeliveryAccess,async(req,res,next)=>{
  if(!validCsrf(req))return error(res,403,'The form expired. Reopen the Upgrade Centre.');
  const token=String(req.body?.dispatch_token||''),item=pending.get(token);
  if(!item||item.expires<=Date.now()||item.sessionId!==req.sessionID||item.userId!==Number(req.session.user.id))return error(res,409,'The confirmation is invalid or expired. Review the current report again.');
  // Consume before the first await. A double-click/replay cannot create another delivery.
  pending.delete(token);
  try{
    if(!management.has(String(req.session.user.role||''))){
      const result=await createInternalWorkbookDispatch({createdBy:item.userId,recipientId:item.recipient,
        authorize:conn=>staffDelegation.inTransaction(req,res,conn,'upgrades.dispatch_excel'),
        prepare:async conn=>{
          const report=await load(item.filters,conn);
          if(String(item.recipient)!==report.filters.staff_id||!report.selected||reportFingerprint(report)!==item.fingerprint)throw Object.assign(Error('The selected report changed. Review the current report again before sending.'),{status:409});
          return {buffer:makeUpgradeWorkbook(report),originalName:filename(report),mimeType:XLSX_MIME,subject:'Upgrade allocation - '+report.today,
            message:'Your assigned upgrade lines, grouped by account. '+report.selected+' lines across '+report.groups.length+' accounts. Please open the attached Excel workbook in Messages & Tasks.',
            audit:{report_date:report.today,line_count:report.selected,account_count:report.groups.length,filter:report.filters.window}};
        }
      });
      return res.redirect(res.locals.basePath+'/tasks/'+result.taskId);
    }
    const report=await load(item.filters);
    if(String(item.recipient)!==report.filters.staff_id||!report.selected||reportFingerprint(report)!==item.fingerprint)return error(res,409,'The selected report changed. Review the current report again before sending.');
    const buffer=makeUpgradeWorkbook(report);
    const file=await storeUploadedFile({buffer,originalName:filename(report),mimeType:XLSX_MIME,userId:item.userId});
    const result=await createWorkDispatch({createdBy:item.userId,action:{type:'work_dispatch',channel:'internal',recipientId:item.recipient,subject:'Upgrade allocation - '+report.today,instruction:'Your assigned upgrade lines, grouped by account. '+report.selected+' lines across '+report.groups.length+' accounts. Please open the attached Excel workbook in Messages & Tasks.',attachmentIds:[file.id],items:[],sourceKind:'upgrade_report',priority:'normal',requireReply:false,requireCompletion:false}});
    await audit(req,{actionType:'upgrade_report_dispatched',entityType:'work_dispatches',entityId:result.dispatchId,description:'Account-grouped upgrade report sent through CRM to the confirmed staff recipient.',after:{recipient_staff_id:item.recipient,task_id:result.taskId,report_date:report.today,line_count:report.selected,account_count:report.groups.length,filter:report.filters.window}});
    return res.redirect(res.locals.basePath+'/tasks/'+result.taskId);
  }catch(e){
    if([403,409].includes(e?.status))return error(res,e.status,e.message);
    // Delivery may have started in the existing work-dispatch service. Never auto-retry.
    return error(res,500,'The delivery could not be fully verified. Check Messages & Tasks and the dispatch history before sending again.');
  }
});
module.exports=router;
