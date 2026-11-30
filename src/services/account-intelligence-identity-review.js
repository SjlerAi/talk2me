'use strict';
// Decisions attach to the exact compared identity, not each uploaded file.
// Different CRM identity or materially different supplier details require review.
const crypto=require('node:crypto');
const clean=v=>String(v??'').trim().replace(/\s+/g,' ');
const nameKey=v=>clean(v).toUpperCase();
const numberKey=v=>clean(v).replace(/\s/g,'').toUpperCase();
function proposalFor(source,account,document){
 if(!account||!document||!account.id||!document.id)return null;
 const current={id:String(account.id),name:clean(account.display_name),number:clean(account.account_number),normalised:numberKey(account.account_number_normalised||account.account_number)};
 const supplier={name:clean(document.source_customer_name),number:numberKey(source)};
 const nameChanged=Boolean(supplier.name)&&nameKey(supplier.name)!==nameKey(current.name);
 const numberChanged=supplier.number!==current.normalised;
 if(!nameChanged&&!numberChanged)return null;
 const fingerprint=crypto.createHash('sha256').update(JSON.stringify([current.id,nameKey(current.name),current.normalised,nameKey(supplier.name),supplier.number])).digest('hex');
 return {fingerprint,source:supplier.number,documentId:document.id,current,supplier,nameChanged,numberChanged,decision:null};
}
async function loadProposal(conn,{source,account,link,lock=false}){
 if(!account||Number(link?.crm_account_id)!==Number(account.id))return null;
 const suffix=lock?' FOR UPDATE':'';
 const [[doc]]=await conn.execute(
  "SELECT id,source_customer_name FROM account_intelligence_documents WHERE account_number=:account AND document_kind='statement' ORDER BY id DESC LIMIT 1"+suffix,{account:source});
 const proposal=proposalFor(source,account,doc);
 if(!proposal)return null;
 const [[decision]]=await conn.execute(
  'SELECT decision,decided_by,decided_at FROM account_intelligence_identity_decisions WHERE decision_key=:key LIMIT 1'+suffix,{key:proposal.fingerprint});
 return {...proposal,decision:decision||null};
}
function requirePending(proposal,token){
 if(!proposal||!token||proposal.fingerprint!==token||proposal.decision){
  const e=new Error('The proposed identity has changed or has already been decided. Reload and review the current details.');e.status=409;throw e;
 }
 return proposal;
}
function validateDecision(actor,reason){
 if(!Number.isSafeInteger(Number(actor?.id))||Number(actor.id)<1||!['owner','manager'].includes(actor.role)){
  const e=new Error('Owner or manager access required.');e.status=403;throw e;
 }
 if(typeof reason!=='string'||reason.trim().length<12||reason.trim().length>400||/[\x00-\x1f\x7f]/.test(reason)){
  const e=new Error('Enter 12–400 characters of verification evidence.');e.status=422;throw e;
 }
 return reason.trim();
}
async function recordDecision(conn,proposal,{decision,reason,actor,result=null}){
 reason=validateDecision(actor,reason);
 if(!['accepted','rejected'].includes(decision)||proposal.decision)throw new Error('Invalid identity decision.');
 // Unique key refuses a concurrent/replayed decision; caller owns transaction.
 await conn.execute(
  'INSERT INTO account_intelligence_identity_decisions (decision_key,source_account,crm_account_id,source_document_id,decision,current_identity_json,supplier_identity_json,result_identity_json,reason,decided_by) VALUES (:key,:source,:id,:doc,:decision,:current,:supplier,:result,:reason,:by)',
  {key:proposal.fingerprint,source:proposal.source,id:proposal.current.id,doc:proposal.documentId,decision,current:JSON.stringify(proposal.current),supplier:JSON.stringify(proposal.supplier),result:result?JSON.stringify(result):null,reason,by:actor.id});
 await conn.execute(
  'INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES (:staff,:action,:type,:id,:description,:before,:after,:ip,:ua)',
  {staff:actor.id,action:'account_intelligence_identity_'+decision,type:'customer_accounts',id:proposal.current.id,description:('Supplier identity '+decision+': '+reason).slice(0,500),before:JSON.stringify(proposal.current),after:JSON.stringify({decision,sourceAccount:proposal.source,documentId:proposal.documentId,fingerprint:proposal.fingerprint,supplier:proposal.supplier,result}),ip:String(actor.ip||'').slice(0,64),ua:String(actor.ua||'').slice(0,255)});
}
module.exports={proposalFor,loadProposal,requirePending,validateDecision,recordDecision,numberKey,nameKey};
