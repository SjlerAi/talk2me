'use strict';
// A bounded publishing responsibility, NOT approval or general bulk finalisation.
// All selected writes and audit records commit together after locked revalidation.
const crypto=require('node:crypto');
const db=require('../config/db');
const {loadMonthlyImportActions,completeMonthlyImportAction,writeAudit}=require('./monthly-import-finaliser');
const {loadSafetyEvidence,classifyBulkSafety,normaliseAccount}=require('./monthly-import-bulk-finaliser');
const {normaliseSouthAfricanMobile:phone}=require('./sa-phone-normalisation');
const historical=require('./tk2m-import-evidence-reconciliation');
const MAX=25,SCAN=100;
const id=value=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
const str=value=>String(value??'').trim();
const norm=value=>str(value).toUpperCase().replace(/[^A-Z0-9]/g,'');
const fail=(status,message)=>Object.assign(new Error(message),{status});
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const dateOkay=(existing,incoming)=>!str(existing)||str(existing)===str(incoming);
const consistent=(existing,incoming)=>!str(incoming)||!str(existing)||str(existing).toUpperCase()===str(incoming).toUpperCase();
function eligible(a,actor){
  // Never publish the separately reconciled historical cohort through a grant.
  if(id(a.batch_id)<=19||historical.historicalWriteHeld(a)||a.batch_status!=='confirmed'||a.import_status!=='confirmed'||a.applied_status!=='not_applied'||a.classification!=='exact_match'||Number(a.confidence_score)!==100||a.review_status!=='approved'||a.approval_status!=='approved'||!id(a.approved_by)||id(a.approved_by)!==id(a.reviewed_by)||id(a.approved_by)===id(actor)||!a.approved_at||!a.reviewed_at)return false;
  let candidates;try{candidates=typeof a.candidate_json==='string'?JSON.parse(a.candidate_json):a.candidate_json;}catch{return false;}
  if(!candidates||typeof candidates!=='object'||Array.isArray(candidates)||candidates.identityReview?.blocksImport)return false;
  const target=id(a.target_entity_id);
  return !!target&&(a.action_type==='link_mobile_client'&&['activation','upgrade'].includes(a.import_type)&&a.target_entity_type==='clients'&&target===id(a.proposed_client_id)||a.action_type==='link_fixed_service'&&a.import_type==='fixed_base'&&a.target_entity_type==='fixed_services'&&target===id(a.proposed_fixed_service_id));
}
async function currentEvidence(conn,a,actor,evidence,{lock=false}={}){
  if(!eligible(a,actor)||!classifyBulkSafety(a,evidence).safe)return null;
  const target=id(a.target_entity_id),suffix=lock?' FOR UPDATE':'';
  if(a.action_type==='link_mobile_client'){
    const [[c]]=await conn.execute("SELECT *,DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') pub_previous,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') pub_next,DATE_FORMAT(upgrade_date,'%Y-%m-%d') pub_upgrade FROM clients WHERE id=?"+suffix,[target]);
    const canonical=phone(a.phone_original||a.phone_normalised);
    if(!c||Number(c.is_active)!==1||c.lifecycle_status!=='client'||c.line_status!=='active'||c.cancellation_date||!canonical||phone(c.cell_number_normalised||c.cell_number)!==canonical||!id(c.account_id)||!consistent(c.package_name,a.package_name))return null;
    const [[account]]=await conn.execute('SELECT * FROM customer_accounts WHERE id=?'+suffix,[c.account_id]);
    const core=normaliseAccount(account?.account_number);
    if(!account||account.account_status!=='active'||!core||normaliseAccount(c.account_number)!==core||str(a.account_number)&&normaliseAccount(a.account_number)!==core||id(a.proposed_account_id)&&id(a.proposed_account_id)!==id(c.account_id))return null;
    if(a.import_type==='upgrade'){
      const term=Number(c.contract_term_months),day=a.transaction_day;
      if(!Number.isInteger(term)||term<1||term>120||!/^\d{4}-\d{2}-\d{2}$/.test(day||''))return null;
      const [[dates]]=await conn.execute("SELECT DATE_FORMAT(DATE_ADD(?,INTERVAL ? MONTH),'%Y-%m-%d') due",[day,term]);
      if(!dates.due||!dateOkay(c.pub_previous,day)||!dateOkay(c.pub_next,dates.due)||!dateOkay(c.pub_upgrade,dates.due))return null;
    }
    return {a,record:c,account};
  }
  const [[s]]=await conn.execute("SELECT *,DATE_FORMAT(activation_date,'%Y-%m-%d') pub_activation FROM fixed_services WHERE id=?"+suffix,[target]);
  if(!s||s.service_status!=='active'||!id(s.fixed_account_id)||!consistent(s.package_name,a.package_name))return null;
  const [[account]]=await conn.execute('SELECT * FROM fixed_accounts WHERE id=?'+suffix,[s.fixed_account_id]);
  const core=normaliseAccount(account?.account_number);
  if(!account||account.account_status!=='active'||!core||normaliseAccount(a.account_number)!==core||id(a.proposed_fixed_account_id)&&id(a.proposed_fixed_account_id)!==id(account.id)||id(a.proposed_account_id)&&id(a.proposed_account_id)!==id(account.account_id))return null;
  const order=str(a.order_number),solution=str(a.solution_id);
  // Require existing primary identifiers and reject all differing/missing
  // incoming identifiers. This responsibility never assigns new identifiers.
  if(!(order&&order===str(s.order_number)||solution&&solution===str(s.solution_id)))return null;
  for(const key of ['order_number','solution_id','mac_address','sim_number'])if(str(a[key])&&norm(a[key])!==norm(s[key]))return null;
  if(str(a.transaction_day)&&!dateOkay(s.pub_activation,a.transaction_day))return null;
  let customer=null;
  if(id(account.account_id)){
    [[customer]]=await conn.execute('SELECT * FROM customer_accounts WHERE id=?'+suffix,[account.account_id]);
    if(!customer||customer.account_status!=='active'||normaliseAccount(customer.account_number)!==core)return null;
  }
  return {a,record:s,account,customer};
}
const display=e=>({action_id:e.a.id,customer_name:e.a.customer_name||e.account.display_name||e.account.customer_name,reference:'Batch #'+e.a.batch_id+', row '+e.a.source_row_number,source:e.a.original_filename,target:e.a.target_entity_type+' #'+e.a.target_entity_id,approver:e.a.approved_by,reason:'Independently approved exact match; existing active record only.'});
async function previewExistingPublication(actor,input={}){
  const batch=input.batch===undefined||input.batch===''?0:id(input.batch);
  if(input.batch!==undefined&&input.batch!==''&&!batch)throw fail(400,'Choose a valid batch number.');
  const after=input.after===undefined||input.after===''?0:id(input.after);
  if(input.after!==undefined&&input.after!==''&&!after)throw fail(400,'Invalid preview position.');
  const conn=await db.getConnection();
  try{
    await conn.beginTransaction();
    const [candidates]=await conn.execute(`SELECT a.id FROM monthly_import_actions a JOIN monthly_import_matches m ON m.id=a.match_id JOIN monthly_import_rows r ON r.id=a.import_row_id JOIN monthly_import_batches b ON b.id=r.batch_id WHERE b.id>19 AND b.status='confirmed' AND r.import_status='confirmed' AND a.applied_status='not_applied' AND a.approval_status='approved' AND m.review_status='approved' AND m.classification='exact_match' AND m.confidence_score=100 AND a.approved_by=m.reviewed_by AND a.approved_by<>? AND a.action_type IN ('link_mobile_client','link_fixed_service') AND a.id>? ${batch?'AND b.id=?':''} ORDER BY a.id LIMIT ${SCAN+1}`,batch?[actor,after,batch]:[actor,after]);
    const ids=candidates.slice(0,SCAN).map(x=>id(x.id));
    const actions=await loadMonthlyImportActions(conn,ids);
    const evidence=await loadSafetyEvidence(conn,actions);
    const chosen=[],seen=new Set();let rejected=0;
    for(const a of actions){
      if(chosen.length>=MAX)break;
      const current=await currentEvidence(conn,a,actor,evidence);
      const key=a.target_entity_type+':'+a.target_entity_id;
      if(!current||seen.has(key)){rejected++;continue;}
      seen.add(key);chosen.push(current);
    }
    await conn.commit();
    return {rows:chosen.map(display),ids:chosen.map(x=>x.a.id),revision:digest(chosen),batch:batch||'',after:after||'',next:chosen.length>=MAX?0:candidates.length>SCAN?ids[ids.length-1]:0,rejected,scanned:ids.length};
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
async function publishExistingRecords(context,selection,authorize){
  const ids=selection?.ids;
  if(!Array.isArray(ids)||!ids.length||ids.length>MAX||ids.some(v=>!id(v))||new Set(ids.map(Number)).size!==ids.length||typeof authorize!=='function')throw fail(400,'Open a fresh publication preview.');
  const conn=await db.getConnection();
  try{
    await conn.beginTransaction();
    if(!await authorize(conn))throw fail(403,'This publication responsibility has been withdrawn.');
    const actions=await loadMonthlyImportActions(conn,ids,{lock:true});
    if(actions.length!==ids.length)throw fail(409,'Records changed. Open a fresh preview; no update was applied.');
    const evidence=await loadSafetyEvidence(conn,actions,{lock:true});
    const chosen=[],seen=new Set();
    for(const a of actions){
      const current=await currentEvidence(conn,a,context.userId,evidence,{lock:true}),key=a.target_entity_type+':'+a.target_entity_id;
      if(!current||seen.has(key))throw fail(409,'Records or approvals changed. Open a fresh preview; no update was applied.');
      seen.add(key);chosen.push(current);
    }
    if(digest(chosen)!==selection.revision)throw fail(409,'The preview is no longer current. No update was applied.');
    for(const item of chosen)await completeMonthlyImportAction(conn,item.a,context,{approvePending:false,auditActionType:'delegated_existing_import_applied',auditDescription:'Published an independently approved exact update to an existing record.'});
    await writeAudit(conn,context,'delegated_existing_import_publication','monthly_import_actions',null,'Published a bounded set of independently approved existing records.',null,{actionIds:ids,applied:ids.length});
    await conn.commit();
    return {applied:chosen.map(display),skipped:[],exceptions:[],failed:[],counts:{selected:chosen.length,applied:chosen.length,skipped:0,exception:0,failed:0}};
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
module.exports={eligible,previewExistingPublication,publishExistingRecords};
