'use strict';
// Read only the five types of historical customer evidence, scoped to the
// immutable original allocation cohort. No free-text notes, contact details,
// or unstructured audit payloads leave these queries.
const {id}=require('./customer-ownership-evidence');
const LABELS={upgrade:'Last recorded upgrade action',contact:'Last recorded customer contact / inquiry',task:'Last completed customer task',update:'Last substantive customer update',ownership:'Previous explicit customer assignment'};
const fail=()=>Object.assign(new Error('Complete historical consultant evidence is unavailable. No transfer is allowed.'),{status:503,expose:true});
const unique=xs=>[...new Set(xs.filter(Boolean))];
const time=x=>{if(x==null||x==='')return NaN;const n=new Date(x).getTime();return Number.isFinite(n)?n:NaN;};
const json=x=>{try{return typeof x==='string'?JSON.parse(x):x;}catch(_){return null;}};
const substantive=new Set(['email','cell_number','alt_number','notes','package_name','handset','monthly_invoice_amount','previous_upgrade_date','contract_term_months','next_upgrade_date','upgrade_date']);
async function bounded(c,sql,params){
 const [rows]=await c.query('SET STATEMENT max_statement_time=4 FOR '+sql+' LIMIT 20001',params);
 if(!Array.isArray(rows)||rows.length>20000)throw fail();
 return rows;
}
async function load(c,d){
 const ids=d.cohort.ids,accounts=unique(d.rows.map(r=>id(r.account_id)));
 const upgrades=await bounded(c,"SELECT e.id,i.client_id,e.actor_staff_id staff_id,e.outcome,e.recorded_at occurred_at FROM tk2m_upgrade_worklist_events e JOIN tk2m_upgrade_worklist_items i ON i.id=e.item_id WHERE i.client_id IN (?) AND e.outcome IN ('contacted','no_answer','follow_up','upgraded','declined') ORDER BY e.id",[ids]);
 const contacts=await bounded(c,"SELECT id,client_id,staff_id,assigned_staff_id,completed_by,status,created_at,updated_at,completed_at,COALESCE(completed_at,updated_at,created_at) occurred_at,(LENGTH(TRIM(COALESCE(action_taken,'')))>0) has_action FROM inquiries WHERE client_id IN (?) AND status IN ('open','resolved','follow_up','waiting_customer','waiting_network','waiting_supplier') ORDER BY id",[ids]);
 const tasks=await bounded(c,"SELECT t.id,t.related_client_id client_id,t.assigned_to,w.completed_by staff_id,w.completed_at occurred_at FROM staff_tasks t JOIN staff_task_workflow w ON w.task_id=t.id WHERE t.related_client_id IN (?) AND t.type='task' AND t.status='completed' AND w.workflow_state IN ('accepted','awaiting_sender_ack') AND w.completed_by IS NOT NULL AND w.completed_at IS NOT NULL ORDER BY t.id",[ids]);
 const updates=await bounded(c,"SELECT id,entity_id client_id,staff_id,created_at occurred_at,JSON_EXTRACT(after_json,'$.changed_fields') changed_fields,JSON_EXTRACT(after_json,'$.email_updated') email_updated FROM audit_log WHERE entity_type='clients' AND entity_id IN (?) AND action_type='customer_details_updated' ORDER BY id",[ids]);
 const ownership=await bounded(c,"SELECT id,entity_type,entity_id,staff_id,action_type,created_at occurred_at,JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.assigned_staff_id')) assigned_staff_id,JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.staff_id')) target_staff_id,JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.scope')) scope,JSON_EXTRACT(after_json,'$.client_ids') client_ids,JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.cohort')) cohort,JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.account_id')) account_id FROM audit_log WHERE ((entity_type='clients' AND entity_id IN (?) AND action_type IN ('client_assignment_changed','client_claim_applied')) OR (entity_type='customer_accounts' AND entity_id IN (?) AND action_type IN ('account_reassigned','account_ownership_reconciled'))) AND created_at<'2026-12-13 00:00:00' ORDER BY id",[ids,accounts.length?accounts:[0]]);
 // Historical legacy approvals are authoritative only if the applied
 // request and the server's verified resulting assignment agree.
 const approved=await bounded(c,"SELECT a.id,a.entity_type,a.entity_id,a.action_type,a.staff_id,a.created_at occurred_at,r.client_id request_client_id,r.record_id request_record_id,r.request_type,r.requested_by,JSON_UNQUOTE(JSON_EXTRACT(a.after_json,'$.resulting_assignment.staff_id')) target_staff_id,JSON_EXTRACT(a.after_json,'$.resulting_assignment.client_ids') client_ids,JSON_UNQUOTE(JSON_EXTRACT(a.after_json,'$.resulting_assignment.account_id')) account_id FROM audit_log a JOIN data_change_requests r ON r.id=a.entity_id WHERE a.entity_type='data_change_requests' AND a.action_type IN ('legacy_client_claim_approved','legacy_client_claim_satisfied') AND r.status='applied' AND r.request_type IN ('claim_client','claim_account') AND (r.client_id IN (?) OR (r.request_type='claim_account' AND r.record_id IN (?))) AND a.created_at<'2026-12-13 00:00:00' ORDER BY a.id",[ids,accounts.length?accounts:[0]]);
 return {upgrades,contacts,tasks,updates,ownership:[...ownership,...approved]};
}
function collect(d,consultants){
 if(!(consultants instanceof Set))throw fail();
 const data=d.activity;
 if(!data||!['upgrades','contacts','tasks','updates','ownership'].every(k=>Array.isArray(data[k])))throw fail();
 const cohort=new Set(d.cohort.ids),byClient=new Map(d.rows.map(r=>[id(r.id),r]));
 const staff=new Map(d.staff.map(r=>[id(r.id),r]));
 const administrative=t=>staff.get(t)?.role==='owner';
 const latest=new Map();
 // Ignore owner administrative actions, not the actual event date. Retain
 // the latest meaningful non-owner action per line per source and all tied
 // actors. A departed/inactive staff member never becomes a recipient.
 function add(kind,client,person,reference,occurred,sourceId,{retainOwner=false}={}){
  const cid=id(client),target=id(person),at=time(occurred),event=id(sourceId);
  if(!cohort.has(cid)||!byClient.has(cid)||!event||!Number.isFinite(at))return;
  if(!retainOwner&&(!target||administrative(target)))return;
  const key=kind+':'+cid,entry={kind,clientId:cid,staffId:target,reference,at,event};
  const old=latest.get(key);
  if(!old||at>old[0].at)latest.set(key,[entry]);
  else if(at===old[0].at&&!old.some(r=>r.event===event&&r.staffId===target))old.push(entry);
 }
 for(const r of data.upgrades)if(['contacted','no_answer','follow_up','upgraded','declined'].includes(r.outcome))
  add('upgrade',r.client_id,r.staff_id,'Upgrade event #'+id(r.id)+' · '+r.outcome,r.occurred_at,r.id);
 for(const r of data.contacts){
  if(!['open','resolved','follow_up','waiting_customer','waiting_network','waiting_supplier'].includes(r.status))continue;
  // A captured interaction is actual work, not a screen view. A recorded
  // completion is attributed to the person who completed it. An outstanding
  // inquiry also has a current handler. Do not mistake an owner for staff.
  if(Number(r.has_action)===1||r.status!=='resolved')add('contact',r.client_id,r.staff_id,'Inquiry #'+id(r.id)+' · captured',r.created_at,r.id);
  if(r.status==='resolved'&&r.completed_at&&id(r.completed_by)){
   add('contact',r.client_id,r.completed_by,'Inquiry #'+id(r.id)+' · completed',r.completed_at,r.id);
  }else if(r.status!=='resolved'){
   add('contact',r.client_id,r.assigned_staff_id,'Inquiry #'+id(r.id)+' · current handler',r.occurred_at,r.id);
   // If a different active staff member captured an unresolved inquiry,
   // retain their actual relationship at the same review time as its handler.
   if(Number(r.has_action)===1)add('contact',r.client_id,r.staff_id,'Inquiry #'+id(r.id)+' · recorded action',r.occurred_at,r.id);
  }
 }
 for(const r of data.tasks){
  add('task',r.client_id,r.staff_id,'Completed task #'+id(r.id),r.occurred_at,r.id);
  // A different recorded assignee and completion actor should not silently
  // be treated as the same consultant.
  if(id(r.staff_id)!==id(r.assigned_to))add('task',r.client_id,r.assigned_to,'Completed task #'+id(r.id)+' · assigned consultant',r.occurred_at,r.id);
 }
 for(const r of data.updates){
  const fields=json(r.changed_fields),email=json(r.email_updated);
  if(Array.isArray(fields)&&fields.some(f=>substantive.has(f))||email===true)
   add('update',r.client_id,r.staff_id,'Verified customer update #'+id(r.id),r.occurred_at,r.id);
 }
 for(const r of data.ownership){
  // Only explicit recorded assignments before the original holding transfer.
  // The original bulk Johnny assignment is not independent evidence.
  if(r.cohort)continue;
  let lines=[],target=null;
  if(r.entity_type==='clients'&&r.action_type==='client_assignment_changed'&&r.scope==='client'){
   lines=[id(r.entity_id)];target=id(r.assigned_staff_id);
  }else if(r.entity_type==='clients'&&r.action_type==='client_claim_applied'){
   const raw=json(r.client_ids),cid=id(r.entity_id),aid=id(r.account_id),claimant=id(r.assigned_staff_id);
   if(!Array.isArray(raw)||!raw.length||!raw.map(id).includes(cid)||!claimant||id(r.staff_id)!==claimant||raw.some(x=>!cohort.has(id(x))||!byClient.has(id(x))||(aid?id(byClient.get(id(x))?.account_id)!==aid:id(x)!==cid)))continue;
   lines=unique(raw.map(id));target=claimant;
  }else if(r.entity_type==='data_change_requests'&&['legacy_client_claim_approved','legacy_client_claim_satisfied'].includes(r.action_type)){
   const raw=json(r.client_ids),aid=id(r.account_id),claimant=id(r.requested_by),anchor=id(r.request_client_id||r.request_record_id);
   if(!Array.isArray(raw)||!raw.length||!claimant||claimant!==id(r.target_staff_id)||raw.some(x=>!cohort.has(id(x))||!byClient.has(id(x))||(aid?id(byClient.get(id(x))?.account_id)!==aid:id(x)!==anchor)))continue;
   if(r.request_type==='claim_account'?(!aid||id(r.request_record_id)!==aid||r.request_client_id&&!raw.map(id).includes(id(r.request_client_id))):r.request_type!=='claim_client'||!raw.map(id).includes(anchor))continue;
   lines=unique(raw.map(id));target=claimant;
  }else if(r.entity_type==='customer_accounts'&&['account_reassigned','account_ownership_reconciled'].includes(r.action_type)){
   const raw=json(r.client_ids),aid=id(r.entity_id);
   if(!Array.isArray(raw)||!raw.length||raw.some(x=>!id(x)||!cohort.has(id(x))||id(byClient.get(id(x))?.account_id)!==aid)||r.account_id&&id(r.account_id)!==aid)continue;
   lines=unique(raw.map(id));target=id(r.target_staff_id);
  }else continue;
  for(const cid of lines){
   const h=d.histories?.[cid];
   if(!h||!Number.isFinite(time(h.at))||!Number.isFinite(time(r.occurred_at))||time(r.occurred_at)>time(h.at)||time(r.occurred_at)===time(h.at)&&id(r.id)>=id(h.auditId))continue;
   // Retain the newest explicit assignment even if later revoked or changed
   // to the holding owner: never resurrect a superseded historical owner.
   add('ownership',cid,target,'Prior explicit assignment audit #'+id(r.id),r.occurred_at,r.id,{retainOwner:true});
  }
 }
 const byLine=new Map(),stats=Object.fromEntries(Object.entries(LABELS).map(([key,label])=>[key,{label,lines:0,customers:0}]));
 const current=new Set(d.assignments.filter(a=>id(a.assigned_staff_id)===1).map(a=>id(a.client_id)));
 for(const entries of latest.values())for(const e of entries){
  if(!consultants.has(e.staffId))continue;
  // Returning someone to the original bulk owner requires independent
  // substantive work, not only a historical assignment back to Johnny.
  if(e.kind==='ownership'&&e.staffId===4)continue;
  if(!byLine.has(e.clientId))byLine.set(e.clientId,[]);
  byLine.get(e.clientId).push(e);
 }
 for(const key of Object.keys(stats)){
  const lines=[...byLine].filter(([cid,entries])=>current.has(cid)&&entries.some(e=>e.kind===key)).map(([cid])=>cid);
  stats[key].lines=lines.length;stats[key].customers=unique(lines.map(cid=>id(byClient.get(cid)?.account_id))).length;
 }
 return {byLine,stats};
}
module.exports={load,collect,LABELS};
