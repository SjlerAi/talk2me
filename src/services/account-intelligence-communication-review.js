'use strict';
// External drafts/reports are scoped to the exact management-verified identity
// and imported evidence. A previous customer's unsent draft is not prefilled.
const crypto=require('node:crypto');
const identity=require('./account-intelligence-identity-review');
function denied(message,status=409){const e=new Error(message);e.status=status;throw e;}
async function context(conn,{source,month,crm,proposal=undefined}){
 if(crm?.status!=='linked'||!crm.account)return {linked:false,required:false,blocked:false,approved:false,revision:null,draftVerified:false};
 if(proposal===undefined)proposal=await identity.loadProposal(conn,{source,account:crm.account,link:crm.link});
 const [[history]]=await conn.execute('SELECT COALESCE(MAX(id),0) revision_id FROM account_intelligence_identity_history WHERE account_id=:id OR source_reference=:source',{id:crm.account.id,source});
 const required=Number(history?.revision_id||0)>0||Boolean(proposal);
 const blocked=Boolean(proposal&&!proposal.decision);
 if(!required&&!blocked)return {linked:true,required:false,blocked:false,approved:true,revision:null,draftVerified:true};
 const [[documents]]=await conn.execute('SELECT COALESCE(MAX(id),0) last_document_id FROM account_intelligence_documents WHERE account_number=:source',{source});
 const [explanations]=await conn.execute('SELECT match_key,status,reason FROM account_intelligence_reviews WHERE account_number=:source AND current_month=:month ORDER BY match_key',{source,month});
 const revision=crypto.createHash('sha256').update(JSON.stringify([source,month,String(crm.account.id),crm.account.account_number,crm.account.display_name,String(history?.revision_id||0),String(documents?.last_document_id||0),proposal?.fingerprint||null,proposal?.decision?.decision||null,explanations])).digest('hex');
 const [[approved]]=await conn.execute('SELECT approved_by,approved_at,draft_saved_at FROM account_intelligence_communication_reviews WHERE source_account=:source AND billing_month=:month AND identity_revision=:revision LIMIT 1',{source,month,revision});
 return {linked:true,required,blocked,revision,approved:!blocked&&Boolean(approved),draftVerified:!blocked&&Boolean(approved?.draft_saved_at),approvedAt:approved?.approved_at||null};
}
function requireReview(state){
 if(state.blocked)denied('Decide the outstanding supplier identity discrepancy first. The original evidence remains available to management.');
 if(state.required&&!state.approved)denied('Management must verify this historical billing period and current customer before preparing an external report or email.');
}
async function approve(conn,{source,month,state,expectedRevision,reason,actor,confirmed}){
 reason=identity.validateDecision(actor,reason);
 if(!state.linked||!state.required||state.blocked||!state.revision||state.revision!==expectedRevision)denied('The identity or supplier evidence changed. Reload the reconciliation before confirming.');
 if(confirmed!=='1')denied('Confirm that the selected customer is entitled to the statement period, service details, explanations and intended communication.',422);
 await conn.execute('INSERT INTO account_intelligence_communication_reviews (source_account,billing_month,identity_revision,approved_by,reason) VALUES (:source,:month,:revision,:by,:reason) ON DUPLICATE KEY UPDATE identity_revision=identity_revision',{source,month,revision:state.revision,by:actor.id,reason});
 await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,description,before_json,after_json,ip_address,user_agent) VALUES (:by,:action,:type,:description,NULL,:after,:ip,:ua)',{
  by:actor.id,action:'account_intelligence_communication_reverified',type:'billing_comparison',description:('Management reverified historical billing/communication scope: '+reason).slice(0,500),after:JSON.stringify({source,month,revision:state.revision}),ip:String(actor.ip||'').slice(0,64),ua:String(actor.ua||'').slice(0,255)
 });
}
async function markDraft(conn,{source,month,state,expectedRevision}){
 requireReview(state);
 if(!state.required)return;
 if(expectedRevision!==state.revision)denied('The identity changed while the email editor was open. Reload and prepare a fresh draft.');
 const [write]=await conn.execute('UPDATE account_intelligence_communication_reviews SET draft_saved_at=NOW() WHERE source_account=:source AND billing_month=:month AND identity_revision=:revision',{source,month,revision:state.revision});
 // MySQL can report zero affected rows on an identical same-second save. The
 // independently verified approval row must still exist.
 if(!write.affectedRows){
  const [[row]]=await conn.execute('SELECT draft_saved_at FROM account_intelligence_communication_reviews WHERE source_account=:source AND billing_month=:month AND identity_revision=:revision',{source,month,revision:state.revision});
  if(!row?.draft_saved_at)denied('The communication approval is no longer valid.');
 }
}
module.exports={context,requireReview,approve,markDraft};
