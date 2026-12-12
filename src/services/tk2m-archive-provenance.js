'use strict';
// Read-only triage of legacy inactive records. Documented history is evidence,
// not an instruction or authorisation to restore a customer or a contract.
const clean=v=>String(v??'').trim();
const positive=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const flag=(v,n)=>(typeof v==='number'||typeof v==='string')&&String(v)===String(n);
const parse=v=>{try{const o=typeof v==='string'?JSON.parse(v):v;return o&&typeof o==='object'&&!Array.isArray(o)?o:null;}catch(_){return null;}};
const STATES=Object.freeze({
 prospect:'Existing prospect restoration route',
 legacy:'Documented legacy archive — review required',
 protected:'Contract / cancellation or inconsistent lifecycle evidence',
 unknown:'Unknown or changed archive provenance'
});
function classifyArchive(row){
 const result=(state,reason)=>({state,label:STATES[state],reason,restoreAllowed:false});
 if(!row||!positive(row.id)||!flag(row.is_active,0))return result('protected','The current physical record is not a confirmed inactive CRM record.');
 const life=clean(row.lifecycle_status).toLowerCase(),status=clean(row.line_status).toLowerCase();
 if(row.cancellation_date||['cancelled','canceled','terminated','suspended'].includes(status)||['cancelled','canceled','merged','superseded','terminated'].includes(life))
  return result('protected','Cancellation, supersession or service-status evidence requires separate verification.');
 const action=clean(row.audit_action);
 const before=parse(row.audit_before),after=parse(row.audit_after);
 if(action==='prospect_archived'&&life==='prospect'&&before&&after&&flag(before.is_active,1)&&flag(after.is_active,0)&&before.lifecycle_status==='prospect'&&after.lifecycle_status==='prospect')
  return result('prospect','An audited prospect archive was found. Use the existing protected prospect workflow, not this report.');
 if(action!=='client_archived'||!before||!after||positive(before.id)!==positive(row.id)||!flag(before.is_active,1)||!flag(after.is_active,0)||after.lifecycle_status!=='inactive'||life!=='inactive')
  return result('unknown','The latest client audit does not prove the exact legacy archive transition. Inspect history before any restoration.');
 if(!['client','prospect'].includes(clean(before.lifecycle_status).toLowerCase()))
  return result('protected','The prior lifecycle was not a verified ordinary client or prospect state.');
 if(row.active_assignments==null||!Number.isSafeInteger(Number(row.active_assignments))||Number(row.active_assignments)!==0)
  return result('protected','Active assignment evidence conflicts with the legacy archive. Reconcile ownership first.');
 if(clean(before.account_number)!==clean(row.account_number)||Number(before.account_id||0)!==Number(row.account_id||0)||clean(before.cell_number_normalised)!==clean(row.cell_number_normalised))
  return result('unknown','Identity or account evidence differs from the archived snapshot.');
 return result('legacy','The latest audit records an intentional active-to-inactive legacy archive. Confirm identity, contracts, current account authority, staff and all history before any separate approved restoration.');
}
async function listArchiveEvidence(conn,{page=1,state='all'}={}){
 // Load the bounded inactive inventory only; never rely on a stale master view
 // to determine physical lifecycle. No audit JSON is returned to the browser.
 const [rows]=await conn.query(
  "SET STATEMENT max_statement_time=3 FOR SELECT c.id,c.client_name,c.account_id,c.account_number,c.cell_number_normalised,c.lifecycle_status,c.is_active,c.line_status,c.cancellation_date,"+
  "a.id audit_id,a.action_type audit_action,a.before_json audit_before,a.after_json audit_after,"+
  "(SELECT COUNT(*) FROM client_assignments ca WHERE ca.client_id=c.id AND ca.is_active=1) active_assignments "+
  "FROM clients c LEFT JOIN audit_log a ON a.id=(SELECT MAX(h.id) FROM audit_log h WHERE h.entity_type='clients' AND h.entity_id=c.id) "+
  "WHERE c.is_active=0 OR c.lifecycle_status='archived' ORDER BY c.id LIMIT 1001");
 const truncated=rows.length>1000,counts=Object.fromEntries(Object.keys(STATES).map(k=>[k,0]));
 const cases=rows.slice(0,1000).map(row=>{
  const decision=classifyArchive(row);counts[decision.state]++;
  return {id:row.id,customerLabel:row.client_name||'Unnamed record',lifecycle:row.lifecycle_status||'unknown',auditId:row.audit_id||null,auditAction:row.audit_action||'No client audit found',...decision};
 });
 const filter=typeof state==='string'&&Object.hasOwn(STATES,state)?state:'all';
 const filtered=cases.filter(c=>filter==='all'||c.state===filter);
 const pages=Math.max(1,Math.ceil(filtered.length/25));
 const current=Math.max(1,Math.min(pages,Math.floor(Number(page)||1)));
 return {total:cases.length,truncated,counts,states:STATES,state:filter,page:current,pages,filtered:filtered.length,rows:filtered.slice((current-1)*25,current*25),executionAllowed:false};
}
module.exports={STATES,classifyArchive,listArchiveEvidence};
