'use strict';

const express=require('express');
const multer=require('multer');
const crypto=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const db=require('../config/db');
const {requireOwner}=require('../middleware/auth');
const delegation=require('../middleware/tk2m-staff-delegation');
const {audit}=require('../services/audit');
const core=require('../services/account-intelligence-core');
const {extractPdfText}=require('../services/account-intelligence-pdf');
const presentation=require('../services/account-intelligence-presentation');
const identityCorrection=require('../services/account-intelligence-correction');
const identityReview=require('../services/account-intelligence-identity-review');
const importIdentityReview=require('../services/crm-import-identity-review');
const communication=require('../services/account-intelligence-communication-review');

const router=express.Router();
const URL='/backoffice/account-intelligence';
const roles=['owner','manager'];
const management=req=>roles.includes(req.session?.user?.role);
const billingAccess=delegation.guardAny(['billing.report','billing.upload','billing.investigate'],roles,requireOwner);
const sourceAccess=delegation.guardAny(['billing.report','billing.investigate'],roles,requireOwner);
const uploadAccess=delegation.guard('billing.upload',roles,requireOwner);
const investigationAccess=delegation.guard('billing.investigate',roles,requireOwner);
const fail=(status,message)=>Object.assign(Error(message),{status});
function billingError(res,e){return res.status(e.status).render('error',{title:'Account Intelligence',message:e.message});}
async function flags(req,res){const manager=management(req);const investigate=manager||await delegation.has(req,res,'billing.investigate',{log:false});return {manager,investigate,read:manager||investigate||await delegation.has(req,res,'billing.report',{log:false}),upload:manager||await delegation.has(req,res,'billing.upload',{log:false})};}
const MAX_FILES=6;
const upload=multer({storage:multer.memoryStorage(),
 limits:{files:MAX_FILES,fileSize:8*1024*1024,fields:5},
 fileFilter(req,file,cb){
   const name=String(file.originalname||'');
   // Vodafone's emailed copies sometimes have a .jsp name despite being real PDFs.
   if(!/\.(pdf|jsp)$/i.test(name))return cb(new Error('Only .pdf files or PDF content supplied as .jsp are supported'));
   cb(null,true);
 }}).array('documents',MAX_FILES);

function csrf(req) {
 if(!req.session.accountIntelCsrf)req.session.accountIntelCsrf=crypto.randomBytes(32).toString('hex');
 return req.session.accountIntelCsrf;
}
function csrfValid(req) {
 const a=String(req.session?.accountIntelCsrf||'');
 const b=String(req.body?.csrf||'');
 return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) &&
   crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
}
function cleanFilename(value) {
 return path.basename(String(value||'document.pdf')).replace(/[^a-zA-Z0-9_. -]/g,'_').slice(0,120)||'document.pdf';
}
function privateRoot() {
 const root=String(process.env.PRIVATE_UPLOAD_DIR||'').trim();
 if(!path.isAbsolute(root))throw new Error('Private document directory is not configured');
 return path.join(root,'account-intelligence');
}
function setNotice(req,value){req.session.accountIntelNotice=String(value||'').slice(0,250);}
function period(value) {return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value||''))?String(value):null;}
function previousMonth(month){
 const [year,m]=month.split('-').map(Number);
 return m===1?(year-1)+'-12':year+'-'+String(m-1).padStart(2,'0');
}
function invoiceDetails(text) {
 const number=String(text).match(/Invoice\s+number\s*:\s*(VT2-[A-Z0-9]+)/i)?.[1]||null;
 const total=String(text).match(/Invoice\s+total\s+R?\s*([\d,]+\.\d{2})/i)?.[1]||null;
 const issued=String(text).match(/Invoice\s+date\s*:\s*(\d{2}\/\d{2}\/\d{4})/i)?.[1]||null;
 const sourceDate=issued?issued.slice(6)+'-'+issued.slice(3,5)+'-'+issued.slice(0,2):null;
 return {number,totalCents:total?core.cents(total):null,sourceDate};
}
async function accountRows(accountNumber,conn=db,{lock=false,complete=false}={}) {
 const [rows]=await conn.execute(
  'SELECT e.billing_month month,e.transaction_date date,e.transaction_type type,'+
  'e.category,e.item_number itemNo,e.source_reference reference,e.match_key matchingKey,'+
  'e.amount_cents amountCents,e.source_line lineNo,d.id documentId,d.uploaded_at uploadedAt '+
  'FROM account_intelligence_entries e JOIN account_intelligence_documents d ON d.id=e.document_id '+
  'WHERE d.account_number=:account AND d.document_kind="statement" '+
  'ORDER BY d.uploaded_at DESC,d.id DESC,e.id ASC LIMIT '+(complete?40001:40000)+(lock?' FOR UPDATE':''),{account:accountNumber});
 if(complete&&rows.length>40000)throw fail(409,'The source exceeds the bounded verification scope. Management must investigate the complete evidence.');
 const seen=new Set(),unique=[];
 // Uploaded multi-month statements overlap. Keep the most recent copy of each source transaction.
 for (const r of rows){
   const signature=[r.date,r.type,r.itemNo,r.reference,r.amountCents].join('|');
   if(seen.has(signature))continue;
   seen.add(signature);
   unique.push({...r,amountCents:Number(r.amountCents)});
 }
 return unique;
}
async function crmSnapshot(accountNumber,conn=db) {
 // A confirmed statement association may intentionally point to a corrected
 // canonical CRM account number. Supplier evidence is never rewritten.
 const [[link]]=await conn.execute(
  'SELECT crm_account_id,confirmed_by,confirmed_at FROM account_intelligence_account_links WHERE account_number=:num LIMIT 1',
  {num:accountNumber});
 const [accounts]=await conn.execute(
   'SELECT ca.id,ca.account_number,ca.account_number_normalised,ca.display_name,ca.assigned_staff_id,'+
   's.full_name assigned_staff_name FROM customer_accounts ca '+
   'LEFT JOIN staff_users s ON s.id=ca.assigned_staff_id AND s.is_active=1 '+
   (link?'WHERE ca.id=:id LIMIT 2':'WHERE ca.account_number_normalised=:num OR ca.account_number=:num LIMIT 2'),
   link?{id:Number(link.crm_account_id)}:{num:accountNumber});
 if(accounts.length!==1)return {status:accounts.length?'ambiguous':'unlinked',lines:[],account:null};
 const account=accounts[0];
 const confirmed=link&&Number(link.crm_account_id)===Number(account.id);
 const canonicalNumber=account.account_number_normalised;
 const [lines]=await conn.execute(
   'SELECT id,cell_number,line_status,package_name,monthly_invoice_amount,created_at,'+
   'DATE_FORMAT(next_upgrade_date,"%Y-%m-%d") next_upgrade_date '+
   'FROM clients WHERE account_id=:id OR (account_id IS NULL AND account_number IS NOT NULL AND '+ 
   'UPPER(REPLACE(TRIM(account_number)," ",""))=:number) ORDER BY id LIMIT 5001',
   {id:account.id,number:canonicalNumber});
 const truncated=lines.length>5000;
 let fixedServices=null,fixedTruncated=false;
 try {
   const [rows]=await conn.execute(
     'SELECT fs.id,fs.service_title,fs.branch_name,fs.solution_id,fs.order_number,fs.package_name,'+
     'fs.service_status,DATE_FORMAT(fs.activation_date,"%Y-%m-%d") activation_date '+
     'FROM fixed_services fs JOIN fixed_accounts fa ON fa.id=fs.fixed_account_id '+
     'WHERE fa.account_id=:id OR (fa.account_id IS NULL AND fa.account_number_normalised=:number) '+
     'ORDER BY fs.id LIMIT 1001',{id:account.id,number:canonicalNumber});
   fixedTruncated=rows.length>1000;fixedServices=rows.slice(0,1000);
 }catch(e){fixedServices=null;}
 return {status:confirmed?'linked':'candidate',account,lines:lines.slice(0,5000),truncated,fixedServices,fixedTruncated,confirmedAt:link?.confirmed_at||null,link:confirmed?link:null};
}

async function accountActivity(crm,month,{includeTasks=true}={}) {
 if(crm?.status!=='linked')return {events:null,upcomingTasks:null,warnings:['CRM account identity is not verified']};
 const warnings=[];
 let events=null,upcomingTasks=null;
 // Source-imported events are audit evidence, not proof that a supplier processed a change.
 try {
   const [rows]=await db.execute(
     'SELECT event_type,DATE_FORMAT(event_date,"%Y-%m-%d") event_date,'+
     'description,msisdn_original,package_name FROM mobile_events '+
     'WHERE account_id=:account AND event_date>=:start AND event_date<DATE_ADD(:start,INTERVAL 1 MONTH) '+
     'ORDER BY event_date DESC,id DESC LIMIT 200',
     {account:crm.account.id,start:month+'-01'});
   events=rows;
 }catch(e){warnings.push('Monthly CRM event history is not available or could not be verified');}
 if(includeTasks)try {
   const [rows]=await db.execute(
     'SELECT t.id,t.title,DATE_FORMAT(t.due_at,"%Y-%m-%d %H:%i") due_at '+
     'FROM staff_tasks t WHERE t.related_client_id IN (SELECT c.id FROM clients c '+
     'WHERE c.account_id=:id OR (c.account_id IS NULL AND UPPER(REPLACE(TRIM(c.account_number)," ",""))=:account)) '+
     'AND t.completed_at IS NULL AND t.due_at>=NOW() AND t.due_at<DATE_ADD(NOW(),INTERVAL 28 DAY) '+
     'ORDER BY t.due_at ASC LIMIT 100',
     {id:crm.account.id,account:crm.account.account_number_normalised});
   upcomingTasks=rows;
 }catch(e){warnings.push('Scheduled CRM follow-up tasks are not available or could not be verified');}
 return {events,upcomingTasks,warnings};
}

function crmAnnotations(changes,lines) {
 return changes.map(c=>{
   const match=c.key.match(/^LINE:(\d{9})$/);
   if(!match)return {...c,crmState:'service-or-unmatched'};
   const found=lines.filter(x=>String(x.cell_number||'').replace(/\D/g,'').endsWith(match[1]));
   return {...c,crmState:found.length===1?'candidate':found.length>1?'ambiguous':'missing',
     crmLine:found.length===1?found[0]:null};
 });
}
async function investigationEvidence(conn,{account,month,actor,lock=false}){
 const prior=previousMonth(month);
 const [documents]=await conn.execute("SELECT id,document_sha256,document_kind,uploaded_by FROM account_intelligence_documents WHERE account_number=:account ORDER BY id"+(lock?' FOR UPDATE':''),{account});
 if(!documents.length)throw fail(404,'The original billing documents are no longer available.');
 const entries=await accountRows(account,conn,{lock,complete:true});
 const [reviews]=await conn.execute('SELECT id,match_key,status,reason,reviewer_id,reviewed_at FROM account_intelligence_reviews WHERE account_number=:account AND prior_month=:prior AND current_month=:month ORDER BY match_key'+(lock?' FOR UPDATE':''),{account,prior,month});
 const reviewByKey=new Map(reviews.map(row=>[row.match_key,row]));
 const comparison=core.compareMonths(entries,prior,month);
 const monthDocs=new Set(entries.filter(e=>e.month===prior||e.month===month).map(e=>Number(e.documentId)));
 const independent=monthDocs.size>0&&entries.some(e=>e.month===prior)&&entries.some(e=>e.month===month)&&documents.filter(d=>monthDocs.has(Number(d.id))).every(d=>Number(d.uploaded_by)>0&&Number(d.uploaded_by)!==Number(actor));
 const allowed=key=>{
   const existing=reviewByKey.get(key);
   return independent&&comparison.changes.some(c=>c.key===key)&&(!existing||existing.status!=='verified'&&Number(existing.reviewer_id)===Number(actor));
 };
 const revision=crypto.createHash('sha256').update(JSON.stringify({account,prior,month,documents,entries,reviews})).digest('hex');
 return {revision,allowed,comparison,reviews};
}
async function saveInvestigation(req,res,{account,month,prior,key,status,reason}){
 if(status!=='investigate'||reason.length<12||!csrfValid(req))throw fail(403,'This responsibility records internal investigation evidence only. Verification and external communication remain with management.');
 const conn=await db.getConnection();
 try{
   await conn.beginTransaction();
   if(!await delegation.inTransaction(req,res,conn,'billing.investigate'))throw fail(403,'The billing investigation responsibility was withdrawn.');
   const current=await investigationEvidence(conn,{account,month,actor:req.session.user.id,lock:true});
   const supplied=String(req.body.billing_revision||'');
   if(!/^[a-f0-9]{64}$/.test(supplied)||!crypto.timingSafeEqual(Buffer.from(supplied,'hex'),Buffer.from(current.revision,'hex')))throw fail(409,'Source or review evidence changed. Reopen the comparison; no investigation was saved.');
   if(!current.allowed(key))throw fail(403,'This comparison requires an independent reviewer or contains a protected decision.');
   const [[before]]=await conn.execute('SELECT * FROM account_intelligence_reviews WHERE account_number=:account AND prior_month=:prior AND current_month=:month AND match_key=:key FOR UPDATE',{account,prior,month,key});
   await conn.execute('INSERT INTO account_intelligence_reviews (account_number,prior_month,current_month,match_key,status,reason,reviewer_id) VALUES (:account,:prior,:month,:key,:status,:reason,:reviewer) ON DUPLICATE KEY UPDATE status=VALUES(status),reason=VALUES(reason),reviewer_id=VALUES(reviewer_id)',{account,prior,month,key,status,reason,reviewer:req.session.user.id});
   await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?)',[req.session.user.id,'delegated_billing_investigation','billing_comparison','Recorded internal billing investigation, not a verified customer explanation',JSON.stringify(before||null),JSON.stringify({account,prior,month,key,status,reason}),String(req.ip||'').slice(0,64),String(req.get('user-agent')||'').slice(0,255)]);
   await conn.commit();
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
 setNotice(req,'Internal investigation recorded. Management verification is still required; no CRM billing records changed.');
 return res.redirect(303,URL+'?account='+encodeURIComponent(account)+'&month='+encodeURIComponent(month)+'&view=investigate');
}
async function dashboard(req,res) {
 const message=req.session.accountIntelNotice||null;
 delete req.session.accountIntelNotice;
 const access=await flags(req,res);
 let investigation=null;
 if(!access.read){
   await db.execute('SELECT id FROM account_intelligence_documents LIMIT 0');
   res.set('Cache-Control','private,no-store');
   return res.render('account-intelligence',{title:'Account Intelligence',access,investigation,csrf:csrf(req),message,schemaRequired:false,documents:[],accounts:[],report:null});
 }
 const [documents]=await db.execute(
  'SELECT id,account_number,original_filename,document_kind,source_customer_name,invoice_number,total_cents,DATE_FORMAT(source_date,"%Y-%m-%d") source_date,uploaded_at,'+
  'extraction_warnings,(SELECT ca.display_name FROM account_intelligence_account_links al JOIN customer_accounts ca ON ca.id=al.crm_account_id WHERE al.account_number=account_intelligence_documents.account_number LIMIT 1) verified_customer_name FROM account_intelligence_documents ORDER BY uploaded_at DESC,id DESC LIMIT 80');
 const accounts=[...new Set(documents.map(x=>x.account_number))];
 const selected=String(req.query.account||accounts[0]||'').trim().toUpperCase();
 const month=period(req.query.month)||new Date().toISOString().slice(0,7);
 const prior=previousMonth(month);
 let report=null,crm=null,activity=null,reviews=[],sourceMatches=[],sourceName=null,displayCustomer=null,correction=null,identityProposal=null,communicationState=null;
 if(selected&&accounts.includes(selected)){
   const entries=await accountRows(selected);
   report=core.compareMonths(entries,prior,month);
   crm=await crmSnapshot(selected);
   sourceName=documents.find(x=>x.account_number===selected&&x.source_customer_name)?.source_customer_name||null;
   displayCustomer=presentation.customerName(crm,sourceName);
   if(access.manager){identityProposal=await identityReview.loadProposal(db,{source:selected,account:crm.account,link:crm.link});
   communicationState=await communication.context(db,{source:selected,month,crm,proposal:identityProposal});}
   if(access.manager&&req.query.correct==='1'){
     const q=String(req.query.q||'').slice(0,100);
     const candidates=await identityCorrection.searchAccounts(db,q);
     try{
       const form=await identityCorrection.readCorrection(db,{
         source:selected,id:req.query.crm_id||crm.account?.id||null,contact:req.query.contact||'none'
       });
       const approval=identityProposal&&!identityProposal.decision&&req.query.approve===identityProposal.fingerprint&&Number(form.account?.id)===Number(identityProposal.current.id)?identityProposal:null;
       correction={...form,q,candidates,error:null,approval};
     }catch(e){
       if(!(e instanceof identityCorrection.CorrectionError))throw e;
       correction={account:null,row:null,q,candidates,error:e.message};
     }
   }
   activity=await accountActivity(crm,month,{includeTasks:access.manager});
   report.top=crmAnnotations(report.top,crm.lines);
   const [existing]=await db.execute(
    'SELECT match_key,status,reason,reviewed_at FROM account_intelligence_reviews '+
    'WHERE account_number=:num AND prior_month=:prior AND current_month=:month',
    {num:selected,prior,month});
   reviews=existing;
   const byKey=new Map(existing.map(x=>[x.match_key,x]));
   report.top=report.top.map(x=>({...x,review:byKey.get(x.key)||null}));
   if(!access.manager&&access.investigate){
     const snapshot=await db.getConnection();
     try{
       await snapshot.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
       await snapshot.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
       investigation=await investigationEvidence(snapshot,{account:selected,month,actor:req.session.user.id});
       report=investigation.comparison;reviews=investigation.reviews;
       const currentByKey=new Map(reviews.map(x=>[x.match_key,x]));
       report.top=crmAnnotations(report.top,crm.lines).map(x=>({...x,review:currentByKey.get(x.key)||null,canInvestigate:investigation.allowed(x.key)}));
     }catch(e){if(e.status!==409)throw e;investigation={revision:'',limitReached:true};}
     finally{try{await snapshot.rollback();}finally{snapshot.release();}}
   }
   const statements=documents.filter(d=>d.account_number===selected&&d.document_kind==='statement');
   const invoiceDocs=documents.filter(d=>d.account_number===selected&&d.document_kind==='invoice'&&d.source_date&&String(d.source_date).slice(0,7)===month);
   // Supporting detailed invoices are evidence only, never double-counted as statement charges.
   const statementItems=entries.filter(x=>x.month===month&&x.category==='invoice');
   sourceMatches=invoiceDocs.map(x=>{
     const found=statementItems.filter(e=>e.itemNo===x.invoice_number);
     const sum=found.reduce((n,e)=>n+e.amountCents,0);
     return {...x,reconciled:found.length===1&&x.total_cents!==null&&sum===Number(x.total_cents),
       sourceFound:found.length>0,statementTotalCents:sum};
   });
   void statements;
 }
 res.set('Cache-Control','private,no-store');
 res.render('account-intelligence',{
   title:'Account Intelligence',access,investigation,csrf:csrf(req),documents,accounts,selected,month,prior,
   report,crm,activity,reviews,sourceMatches,sourceName,displayCustomer,correction,identityProposal,communicationState,message,schemaRequired:false,renderError:null,rand:core.rand,monthLabel:presentation.monthLabel
 });
}
router.get(URL,billingAccess,async(req,res,next)=>{
 try {await dashboard(req,res);}
 catch(e) {
   if(e.code==='ER_NO_SUCH_TABLE')return res.status(503).render('account-intelligence',{
     title:'Account Intelligence',access:await flags(req,res),investigation:null,csrf:csrf(req),documents:[],accounts:[],selected:'',month:'',prior:'',
     report:null,crm:null,activity:null,reviews:[],sourceMatches:[],sourceName:null,displayCustomer:null,correction:null,identityProposal:null,communicationState:null,message:null,schemaRequired:true,monthLabel:presentation.monthLabel,
     renderError:null,rand:core.rand
   });
   next(e);
 }
});
router.post(URL+'/upload',uploadAccess,(req,res,next)=>{
 upload(req,res,err=>err?res.status(400).type('text/plain').send('PDF upload rejected: '+String(err.message).slice(0,140)):next());
},async(req,res,next)=>{
 if(!csrfValid(req))return res.status(403).type('text/plain').send('Expired form. Reload and retry.');
 const files=req.files||[];
 if(!files.length)return res.status(400).type('text/plain').send('Select at least one PDF');
 const kind=req.body.kind==='invoice'?'invoice':'statement';
 const addedFiles=[];
 let connection=null,committed=false,commitAttempted=false;
 try {
   connection=await db.getConnection();
   await fs.mkdir(privateRoot(),{recursive:true,mode:0o700});
   await connection.beginTransaction();
   const delegated=!management(req);
   if(delegated&&!await delegation.inTransaction(req,res,connection,'billing.upload'))throw fail(403,'The source upload responsibility was withdrawn.');
   let imported=0,skipped=0;
   for(const file of files){
     const content=await extractPdfText(file.buffer);
     const parsed=core.parseStatement(content);

     if(!parsed.accountNumber)throw new Error('Account number not recognised in one of the PDFs');
     if(kind==='statement'&&!parsed.entries.length)throw new Error('No supported statement rows found');
     const sha=crypto.createHash('sha256').update(file.buffer).digest('hex');
     const [present]=await connection.execute(
       'SELECT id FROM account_intelligence_documents WHERE account_number=:account AND document_sha256=:sha LIMIT 1',
       {account:parsed.accountNumber,sha});
     if(present.length){skipped++;continue;}
     const stored=crypto.randomUUID();
     await fs.writeFile(path.join(privateRoot(),stored+'.pdf'),file.buffer,{flag:'wx',mode:0o600});
     addedFiles.push(stored);
     const invoice=invoiceDetails(content);
     const [created]=await connection.execute(
       'INSERT INTO account_intelligence_documents (account_number,original_filename,stored_filename,'+
       'document_sha256,document_kind,source_customer_name,invoice_number,total_cents,source_date,extraction_warnings,uploaded_by) '+
       'VALUES (:account,:name,:stored,:sha,:kind,:holder,:invoice,:total,:date,:warnings,:staff)',
       {account:parsed.accountNumber,name:cleanFilename(file.originalname),stored,sha,kind,
        holder:presentation.accountHolderFromText(content),
        invoice:kind==='invoice'?invoice.number:null,total:kind==='invoice'?invoice.totalCents:null,
        date:kind==='invoice'?invoice.sourceDate:null,
        warnings:parsed.notes.join('; ').slice(0,2000),staff:req.session.user.id});
     if(kind==='statement'){
       for(const r of parsed.entries){
         await connection.execute(
          'INSERT INTO account_intelligence_entries (document_id,billing_month,transaction_date,transaction_type,'+
          'category,item_number,source_reference,match_key,amount_cents,source_line) VALUES '+
          '(:doc,:month,:date,:type,:category,:item,:reference,:matchingKey,:amount,:line)',
          {doc:created.insertId,month:r.month,date:r.date,type:r.type,category:r.category,
           item:r.itemNo,reference:r.reference,matchingKey:r.matchingKey,amount:r.amountCents,line:r.lineNo});
       }
     }
     imported++;
   }
   if(delegated)await connection.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,description,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?)',[req.session.user.id,'delegated_billing_source_upload','billing_documents','Imported original supplier evidence only',JSON.stringify({imported,skipped,kind}),String(req.ip||'').slice(0,64),String(req.get('user-agent')||'').slice(0,255)]);
   commitAttempted=true;await connection.commit();committed=true;
   if(!delegated)try {await audit(req,{actionType:'account_intelligence_upload',entityType:'billing_documents',
     description:'Account intelligence billing source import',after:{imported,skipped,kind}});}catch(e){console.error('Account intelligence audit failed:',e.message);}
   setNotice(req,imported+' documents saved; '+skipped+' identical duplicates skipped. No CRM lines changed.');
   res.redirect(303,URL);
 }catch(e){
   if(connection&&!committed)try{await connection.rollback();}catch(_){}
   if(!committed)for(const name of addedFiles)try{
     if(commitAttempted){const [stored]=await db.execute('SELECT id FROM account_intelligence_documents WHERE stored_filename=? LIMIT 1',[name]);if(stored.length)continue;}
     await fs.unlink(path.join(privateRoot(),name+'.pdf'));
   }catch(_){} // Preserve a private file if the commit outcome cannot be verified.
   if(!management(req)&&e.status===403)return billingError(res,e);
   setNotice(req,'Import not completed: '+String(e.message||'unknown error').slice(0,180));
   res.redirect(303,URL);
 }finally{if(connection)connection.release();}
});
router.get(URL+'/source/:id',sourceAccess,async(req,res,next)=>{
 try {
   const id=Number(req.params.id);
   if(!Number.isSafeInteger(id)||id<=0)return res.sendStatus(404);
   const [[document]]=await db.execute(
     'SELECT stored_filename,original_filename FROM account_intelligence_documents WHERE id=:id LIMIT 1',{id});
   if(!document||!/^[a-f0-9-]{36}$/.test(document.stored_filename))return res.sendStatus(404);
   res.set('Cache-Control','private,no-store');
   res.set('X-Content-Type-Options','nosniff');
   res.download(path.join(privateRoot(),document.stored_filename+'.pdf'),cleanFilename(document.original_filename).replace(/\.(pdf|jsp)$/i,'')+'.pdf',
     err=>{if(err&&!res.headersSent)next(err)});
 }catch(e){next(e);}
});
router.post(URL+'/review',investigationAccess,async(req,res,next)=>{
 try {
   if(!csrfValid(req))return res.sendStatus(403);
   const account=core.normaliseAccount(req.body.account);
   const month=period(req.body.month);
   const prior=period(req.body.prior);
   const key=String(req.body.key||'');
   const status=String(req.body.status||'');
   const reason=String(req.body.reason||'').trim().slice(0,2000);
   if(!account||!month||prior!==previousMonth(month)||key.length>110||!key||
      !['pending','verified','investigate'].includes(status)||
      (status==='verified'&&!reason))return res.status(400).type('text/plain').send('Invalid review');
   if(!management(req))return await saveInvestigation(req,res,{account,month,prior,key,status,reason});
   const [docs]=await db.execute('SELECT id FROM account_intelligence_documents WHERE account_number=:num LIMIT 1',{num:account});
   if(!docs.length)return res.sendStatus(404);
   const entries=await accountRows(account);
   const comparison=core.compareMonths(entries,prior,month);
   if(!comparison.changes.some(x=>x.key===key))return res.sendStatus(404);
   await db.execute(
     'INSERT INTO account_intelligence_reviews (account_number,prior_month,current_month,match_key,status,reason,reviewer_id) '+
     'VALUES (:account,:prior,:month,:key,:status,:reason,:reviewer) '+
     'ON DUPLICATE KEY UPDATE status=VALUES(status),reason=VALUES(reason),reviewer_id=VALUES(reviewer_id)',
     {account,prior,month,key,status,reason:reason||null,reviewer:req.session.user.id});
   await audit(req,{actionType:'account_intelligence_review',entityType:'billing_comparison',
     description:'Management reviewed a monthly billing difference',after:{account,month,key,status}});
   setNotice(req,'Difference review recorded. No CRM billing records have been changed.');
   res.redirect(303,URL+'?account='+encodeURIComponent(account)+'&month='+encodeURIComponent(month));
 }catch(e){if(!management(req)&&[400,403,404,409].includes(e.status))return billingError(res,e);next(e);}
});

router.get(URL+'/customer-report',requireOwner,async(req,res,next)=>{
 try {
   const account=core.normaliseAccount(req.query.account),month=period(req.query.month);
   if(!account||!month)return res.sendStatus(400);
   const [exists]=await db.execute('SELECT id,source_customer_name FROM account_intelligence_documents WHERE account_number=:account ORDER BY id DESC LIMIT 1',{account});
   if(!exists.length)return res.sendStatus(404);
   const prior=previousMonth(month);
   const entries=await accountRows(account);
   const comparison=core.compareMonths(entries,prior,month);
   const crm=await crmSnapshot(account);
   const displayCustomer=presentation.customerName(crm,exists[0].source_customer_name);
   communication.requireReview(await communication.context(db,{source:account,month,crm}));
   const activity=await accountActivity(crm,month);
   const [reviewRows]=await db.execute(
    'SELECT match_key,status,reason FROM account_intelligence_reviews '+
    'WHERE account_number=:account AND prior_month=:prior AND current_month=:month',
    {account,prior,month});
   const reasons=new Map(reviewRows.map(x=>[x.match_key,x]));
   const changes=comparison.top.map(x=>({...x,review:reasons.get(x.key)||null}));
   res.set('Cache-Control','private,no-store');
   res.render('account-intelligence-customer-report',{
     layout:false,title:'Customer Account Review',account:crm.status==='linked'?crm.account.account_number:account,month,prior,comparison,crm,activity,changes,displayCustomer,monthLabel:presentation.monthLabel,rand:core.rand,
     generatedAt:new Date().toISOString()
   });
 }catch(e){if(e.status===409)return res.status(409).render('error',{title:'Customer report requires review',message:e.message});next(e);}
});


function safeEmail(value){
 const str=String(value||'').trim();
 return !str||str.length<=254&&/^[^\s@<>]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(str)&&!str.includes('..');
}
function safeSubject(value){
 const str=String(value||'').trim();
 return str.length>=1&&str.length<=180&&!/[\r\n\x00-\x1f]/.test(str);
}
router.post(URL+'/confirm-account',requireOwner,async(req,res,next)=>{
 let conn;
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const account=core.normaliseAccount(req.body.account),candidateId=Number(req.body.crm_account_id);
   if(!account||!Number.isSafeInteger(candidateId)||candidateId<1)return res.sendStatus(400);
   conn=await db.getConnection();
   await conn.beginTransaction();
   const [docs]=await conn.execute('SELECT id FROM account_intelligence_documents WHERE account_number=:account ORDER BY id LIMIT 1 FOR UPDATE',{account});
   if(!docs.length){await conn.rollback();return res.sendStatus(404);}
   const [[link]]=await conn.execute('SELECT crm_account_id,confirmed_by,confirmed_at FROM account_intelligence_account_links WHERE account_number=:num LIMIT 1 FOR UPDATE',{num:account});
   const [candidates]=await conn.execute(
     'SELECT id,display_name FROM customer_accounts WHERE id=:id AND '+
     '(account_number_normalised=:number OR account_number=:number) LIMIT 1 FOR UPDATE',
     {id:candidateId,number:account});
   if(candidates.length!==1||link&&Number(link.crm_account_id)!==candidateId){
     await conn.rollback();
     return res.status(409).type('text/plain').send('The account does not match the existing verified CRM identity. Use Edit / correct CRM customer details. No link was saved.');
   }
   await conn.execute(
     'INSERT INTO account_intelligence_account_links(account_number,crm_account_id,confirmed_by) '+
     'VALUES (:number,:id,:by) ON DUPLICATE KEY UPDATE crm_account_id=crm_account_id',
     {number:account,id:candidateId,by:req.session.user.id});
   await conn.execute(
     'INSERT INTO audit_log (staff_id,action_type,entity_type,description,before_json,after_json) '+
     'VALUES (:staff,:actionType,"account_intelligence_account_links",:description,:before,:after)',
     {staff:req.session.user.id,actionType:'account_intelligence_identity_confirmed',description:'Management confirmed supplier account to exact-number CRM account',
      before:JSON.stringify(link||null),after:JSON.stringify({account,crmAccountId:candidateId})});
   await conn.commit();
   setNotice(req,'Account identity confirmed. Existing CRM customers and staff assignments were not modified.');
   res.redirect(303,URL+'?account='+encodeURIComponent(account)+'&month='+encodeURIComponent(period(req.body.month)||new Date().toISOString().slice(0,7)));
 }catch(e){if(conn)try{await conn.rollback();}catch(_){}next(e);}
 finally{if(conn)conn.release();}
});
router.get(URL+'/identity-reviews',requireOwner,async(req,res,next)=>{
 try{
   const status=['pending','accepted','rejected'].includes(req.query.status)?req.query.status:'pending';
   const proposals=await importIdentityReview.listProposals(db,status);
   const message=req.session.accountIntelNotice||null;delete req.session.accountIntelNotice;
   res.set('Cache-Control','private,no-store');
   res.render('account-intelligence-import-reviews',{title:'Management identity reviews',csrf:csrf(req),status,proposals,message});
 }catch(e){next(e);}
});
router.post(URL+'/identity-reviews/decision',requireOwner,async(req,res,next)=>{
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   if(!/^[a-f0-9]{64}$/.test(String(req.body.proposal_key||'')))return res.sendStatus(400);
   const result=await identityCorrection.decideImportProposal(db,req.body,{
     id:req.session.user.id,role:req.session.user.role,ip:req.ip,ua:req.get('user-agent')
   });
   setNotice(req,result.proposalAccepted?'YES recorded. Verified supplier changes were saved to the selected master CRM record.':'NO recorded. The current CRM identity was retained.');
   res.redirect(303,URL+'/identity-reviews');
 }catch(e){
   if(e instanceof identityCorrection.CorrectionError||[400,403,404,409,422].includes(e.status))return res.status(e.status).render('error',{title:'Identity decision not saved',message:e.message});
   next(e);
 }
});
router.post(URL+'/reject-identity-proposal',requireOwner,async(req,res,next)=>{
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const month=period(req.body.month);
   if(!month)return res.sendStatus(400);
   const result=await identityCorrection.rejectProposal(db,req.body,{
     id:req.session.user.id,role:req.session.user.role,ip:req.ip,ua:req.get('user-agent')
   });
   setNotice(req,'NO recorded. Existing verified CRM identity retained; identical supplier details will not require another decision.');
   res.redirect(303,URL+'?account='+encodeURIComponent(result.source)+'&month='+encodeURIComponent(month));
 }catch(e){
   if(e instanceof identityCorrection.CorrectionError||[403,409,422].includes(e.status))return res.status(e.status).render('error',{title:'Identity decision not saved',message:e.message});
   next(e);
 }
});
router.post(URL+'/correct-account',requireOwner,async(req,res,next)=>{
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const month=period(req.body.month);
   if(!month)return res.sendStatus(400);
   const result=await identityCorrection.saveCorrection(db,req.body,{
     id:req.session.user.id,role:req.session.user.role,ip:req.ip,ua:req.get('user-agent')
   });
   setNotice(req,(result.proposalAccepted?'YES recorded. ':'')+'Verified CRM correction saved to the master record. Original statements and review history are unchanged. Review any earlier customer email drafts before using them.');
   res.redirect(303,URL+'?account='+encodeURIComponent(result.source)+'&month='+encodeURIComponent(month));
 }catch(e){
   if(e instanceof identityCorrection.CorrectionError)return res.status(e.status).render('error',{title:'CRM correction not saved',message:e.message});
   next(e);
 }
});
// Lock in the same source -> link -> canonical account order as identity correction.
async function lockCommunication(conn,account){
 const [docs]=await conn.execute('SELECT id FROM account_intelligence_documents WHERE account_number=:account ORDER BY id LIMIT 1 FOR UPDATE',{account});
 if(!docs.length)return false;
 const [[link]]=await conn.execute('SELECT crm_account_id FROM account_intelligence_account_links WHERE account_number=:num LIMIT 1 FOR UPDATE',{num:account});
 if(link)await conn.execute('SELECT id FROM customer_accounts WHERE id=:id FOR UPDATE',{id:Number(link.crm_account_id)});
 return true;
}
function communicationError(res,next,e){
 if([403,409,422].includes(e.status))return res.status(e.status).render('error',{title:'Customer communication requires review',message:e.message});
 next(e);
}
router.post(URL+'/approve-communication',requireOwner,async(req,res,next)=>{
 let conn;
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const account=core.normaliseAccount(req.body.account),month=period(req.body.month);
   if(!account||!month)return res.sendStatus(400);
   conn=await db.getConnection();await conn.beginTransaction();
   if(!await lockCommunication(conn,account)){await conn.rollback();return res.sendStatus(404);}
   const crm=await crmSnapshot(account,conn);
   const state=await communication.context(conn,{source:account,month,crm});
   await communication.approve(conn,{source:account,month,state,expectedRevision:req.body.revision,reason:req.body.reason,confirmed:req.body.confirm_scope,actor:{id:req.session.user.id,role:req.session.user.role,ip:req.ip,ua:req.get('user-agent')}});
   await conn.commit();
   setNotice(req,'Management verified the customer and billing period for communication. Enter and confirm a fresh recipient before saving a new email draft.');
   res.redirect(303,URL+'?account='+encodeURIComponent(account)+'&month='+encodeURIComponent(month));
 }catch(e){if(conn)try{await conn.rollback();}catch(_){}communicationError(res,next,e);}
 finally{if(conn)conn.release();}
});
async function draftContext(account,month,conn=db){
 const [docs]=await conn.execute(
  'SELECT id,source_customer_name FROM account_intelligence_documents WHERE account_number=:account ORDER BY id DESC LIMIT 1',{account});
 if(!docs.length)return null;
 const prior=previousMonth(month),entries=await accountRows(account,conn);
 const comparison=core.compareMonths(entries,prior,month);
 const crm=await crmSnapshot(account,conn);
 const displayCustomer=presentation.customerName(crm,docs[0].source_customer_name);
 const communicationState=await communication.context(conn,{source:account,month,crm});
 const canonicalAccount=crm.status==='linked'?crm.account.account_number:account;
 const defaultDraft=presentation.defaultEmail({customer:displayCustomer,account:canonicalAccount,previousMonth:prior,
  currentMonth:month,netChangeCents:comparison.netChangeCents,rand:core.rand});
 const [saved]=await conn.execute(
  'SELECT recipient_email,subject,body,edited_at FROM account_intelligence_email_drafts '+
  'WHERE account_number=:account AND billing_month=:month LIMIT 1',{account,month});
 const staleDraft=Boolean(saved[0]&&(communicationState.blocked||(communicationState.required&&!communicationState.draftVerified)));
 return {prior,comparison,crm,displayCustomer,canonicalAccount,defaultDraft,communicationState,staleDraft,saved:staleDraft?null:saved[0]||null};
}
router.get(URL+'/email-draft',requireOwner,async(req,res,next)=>{
 try{
   const account=core.normaliseAccount(req.query.account),month=period(req.query.month);
   if(!account||!month)return res.sendStatus(400);
   const context=await draftContext(account,month);
   if(!context)return res.sendStatus(404);
   const notice=req.session.accountIntelNotice||null;delete req.session.accountIntelNotice;
   res.set('Cache-Control','private,no-store');
   res.render('account-intelligence-email-draft',{
    title:'Customer email draft',account,month,csrf:csrf(req),monthLabel:presentation.monthLabel,rand:core.rand,
    notice,...context,deliveryEnabled:false
   });
 }catch(e){next(e);}
});
router.post(URL+'/email-draft',requireOwner,async(req,res,next)=>{
 let conn;
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const account=core.normaliseAccount(req.body.account),month=period(req.body.month);
   const recipient=String(req.body.recipient||'').trim(),subject=String(req.body.subject||'').trim();
   const body=String(req.body.body||'').trim();
   if(!account||!month||!safeEmail(recipient)||!safeSubject(subject)||!body||body.length>6000)
    return res.status(400).type('text/plain').send('Please enter a valid recipient, subject and message.');
   conn=await db.getConnection();await conn.beginTransaction();
   if(!await lockCommunication(conn,account)){await conn.rollback();return res.sendStatus(404);}
   const context=await draftContext(account,month,conn);
   if(!context){await conn.rollback();return res.sendStatus(404);}
   communication.requireReview(context.communicationState);
   if(context.communicationState.required&&(!recipient||req.body.confirm_recipient!=='1')){await conn.rollback();return res.status(422).type('text/plain').send('Enter and verify the current customer recipient.');}
   await communication.markDraft(conn,{source:account,month,state:context.communicationState,expectedRevision:req.body.revision});
   await conn.execute(
    'INSERT INTO account_intelligence_email_drafts(account_number,billing_month,recipient_email,subject,body,edited_by) '+
    'VALUES (:account,:month,:recipient,:subject,:body,:editor) '+
    'ON DUPLICATE KEY UPDATE recipient_email=VALUES(recipient_email),subject=VALUES(subject),'+
    'body=VALUES(body),edited_by=VALUES(edited_by)',
    {account,month,recipient:recipient||null,subject,body,editor:req.session.user.id});
   await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,description,before_json,after_json) VALUES (:staff,:action,:type,:description,NULL,:after)',{staff:req.session.user.id,action:'account_intelligence_email_draft_saved',type:'billing_email_draft',description:'Management saved an unsent client account email draft',after:JSON.stringify({account,month,recipientSet:Boolean(recipient),subjectLength:subject.length,bodyLength:body.length,identityRevision:context.communicationState.revision})});
   await conn.commit();
   setNotice(req,'Email draft saved. Nothing has been sent. Confirm recipient and attach the approved PDF before sending.');
   res.redirect(303,URL+'/email-draft?account='+encodeURIComponent(account)+'&month='+encodeURIComponent(month));
 }catch(e){if(conn)try{await conn.rollback();}catch(_){}communicationError(res,next,e);}
 finally{if(conn)conn.release();}
});
router.post(URL+'/email-draft/verify-export',requireOwner,async(req,res,next)=>{
 try{
   if(!csrfValid(req))return res.sendStatus(403);
   const account=core.normaliseAccount(req.body.account),month=period(req.body.month);
   if(!account||!month)return res.sendStatus(400);
   const context=await draftContext(account,month);
   if(!context)return res.sendStatus(404);
   const state=context.communicationState;
   if(!state.linked||state.blocked||!state.approved)return res.status(409).json({error:'Confirm the current customer and billing period in Back Office first.'});
   if(state.required&&(!state.draftVerified||req.body.revision!==state.revision||!context.saved||
    !context.saved.recipient_email||String(req.body.recipient||'').trim()!==context.saved.recipient_email||
    String(req.body.subject||'').trim()!==context.saved.subject||String(req.body.body||'').trim()!==context.saved.body)){
     return res.status(409).json({error:'Reload, review and save the current verified recipient and email before copying or opening it.'});
   }
   res.set('Cache-Control','private,no-store');res.json({ok:true});
 }catch(e){next(e);}
});
module.exports=router;
