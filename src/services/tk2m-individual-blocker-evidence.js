'use strict';
// Read-only evidence for the existing protected whole-account transfer queue.
// Never infer a correction, split an account, or relax any eligibility guard.
const MAX_ROWS=200,MAX_RELATED=500;
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const txt=v=>String(v??'').trim().slice(0,255);
const norm=v=>txt(v).replace(/\s+/g,'').toUpperCase();
const unique=xs=>[...new Set(xs.filter(v=>v!==null&&v!==''))];
const CATEGORIES={
 source_only:'Master relationship flag only',
 identity_only:'Different account or master references',
 both:'Different references and master relationship flag',
 unclear:'Other unresolved account-link evidence',
 other:'Other transfer safeguards'
};
// Explain the existing canonical refusal, never recalculate eligibility.
function linkSignals(g){
 const rows=g.rows||[],accounts=g.accounts||[];
 const exactNorm=v=>String(v??'').replace(/\s+/g,'').toUpperCase();
 const ids=unique([...rows.map(r=>id(r.account_id)),...accounts.map(a=>id(a.id))]);
 const refs=unique([...rows.flatMap(r=>[exactNorm(r.account_number),exactNorm(r.master_account_number)]),...accounts.map(a=>exactNorm(a.account_number_normalised||a.account_number))]);
 const masters=unique(rows.map(r=>String(r.master_customer_key??'').trim()));
 const flagged=rows.filter(r=>String(r.master_link_state||'').includes('conflict')).length;
 const different=accounts.length>1||ids.length>1||refs.length>1||masters.length>1;
 const category=!(g.reasons||[]).includes('Conflicting account links')?'other':
  different&&flagged?'both':different?'identity_only':flagged?'source_only':'unclear';
 return {category,label:CATEGORIES[category],flagged,different};
}
function reportGroup(groups,rawId,staff,sourceId){
 const target=id(rawId);
 const matches=groups.filter(g=>id(g.id)===target);
 if(!target||matches.length!==1)return null;
 const g=matches[0],rows=g.rows||[],accounts=g.accounts||[],assignments=g.assignments||[];
 const claims=g.pending||[],fixed=g.linkedFixed||[],work=g.open||[];
 if(!rows.length||rows.length>MAX_ROWS||[accounts,assignments,claims,fixed,work].some(x=>x.length>MAX_RELATED))return {limited:true};
 const staffNames=new Map(staff.map(s=>[id(s.id),Number(s.is_active)===1&&s.deleted_at==null?txt(s.full_name):'Inactive or unavailable staff']));
 const owner=v=>id(v)?staffNames.get(id(v))||'Unavailable staff':'Not assigned';
 const visibleRows=rows.map(r=>({
  id:id(r.id),name:txt(r.client_name)||'Unnamed customer',type:txt(r.customer_type)||'unknown',
  accountId:id(r.account_id),accountNumber:txt(r.account_number),
  masterNumber:txt(r.master_account_number),masterKey:txt(r.master_customer_key),
  linkState:txt(r.master_link_state)||'unknown',owner:owner(r.assigned_staff_id),
  sourceIndividual:id(r.assigned_staff_id)===sourceId&&r.customer_type==='individual'
 }));
 const refs=unique([...visibleRows.flatMap(r=>[norm(r.accountNumber),norm(r.masterNumber)]),...accounts.map(a=>norm(a.account_number_normalised||a.account_number))]);
 const result={
  id:target,eligible:g.eligible===true,reasons:[...(g.reasons||[])],signals:linkSignals(g),
  individualLines:g.lines.length,rows:visibleRows,
  accountIds:unique([...visibleRows.map(r=>r.accountId),...accounts.map(a=>id(a.id))]),
  accountNumbers:refs,masterKeys:unique(visibleRows.map(r=>r.masterKey)),
  accounts:accounts.map(a=>({id:id(a.id),number:txt(a.account_number),normalised:txt(a.account_number_normalised),name:txt(a.display_name),owner:owner(a.assigned_staff_id)})),
  assignments:assignments.map(a=>({id:id(a.id),clientId:id(a.client_id),number:txt(a.account_number),owner:owner(a.assigned_staff_id)})),
  claims:claims.map(a=>({id:id(a.id),clientId:id(a.client_id),recordId:id(a.record_id),number:txt(a.account_number)})),
  fixed:fixed.map(a=>({id:id(a.id),accountId:id(a.account_id),number:txt(a.account_number),mobileNumber:txt(a.linked_mobile_account_number)})),
  work:work.map(a=>({id:id(a.id),clientId:id(a.client_id)})),
  executionAllowed:false
 };
 return result;
}
// Read the exact current master-service/source association in the same
// read-only transaction. A name, telephone or account is never used to guess
// which service to open. The existing canonical route owns all decisions.
async function attachMasterSourceLinks(conn,report){
 if(!report||report.limited)return report;
 const wanted=report.rows.filter(r=>r.id&&r.linkState==='needs_conflict_review');
 for(const r of wanted)r.masterSourceStatus='unavailable';
 if(!wanted.length)return report;
 const ids=unique(wanted.map(r=>r.id));
 let rows;
 try{
  [rows]=await conn.query(
   "SET STATEMENT max_statement_time=2 FOR SELECT v.id client_id,v.master_service_key service_key,v.master_link_state link_state,v.master_customer_key master_key,s.link_state service_state "+
   "FROM crm_v_master_clients v JOIN crm_master_active a ON a.singleton=1 "+
   "JOIN crm_master_services s ON s.run_id=a.run_id AND s.service_key=v.master_service_key "+
   "JOIN crm_master_service_sources src ON src.run_id=s.run_id AND src.service_key=s.service_key AND src.source_type='client' AND src.source_id=v.id "+
   "WHERE v.id IN (?) LIMIT ?",[ids,MAX_ROWS+1]);
 }catch(_){return report;}
 if(!Array.isArray(rows)||rows.length>MAX_ROWS)return report;
 for(const r of wanted){
  const matching=rows.filter(x=>id(x.client_id)===r.id);
  if(matching.length!==1)continue;
  const x=matching[0],key=x.service_key;
  if(x.link_state!==r.linkState||x.service_state!=='needs_conflict_review'||String(x.master_key??'').trim()!==r.masterKey||
    typeof key!=='string'||!key||key.length>100||key.trim()!==key||/[\u0000-\u001f\u007f]/.test(key))continue;
  try{
   r.masterSourcePath='/master-register/service/'+encodeURIComponent(key)+'#resolve-account';
   r.masterSourceStatus='verified_current_link';
  }catch(_){}
 }
 return report;
}
function listGroups(groups,page,rawCategory){
 const ordered=groups.filter(g=>!g.eligible).map(g=>({group:g,signals:linkSignals(g)}));
 const breakdown=Object.fromEntries(Object.entries(CATEGORIES).map(([key,label])=>[key,{label,groups:0,lines:0}]));
 for(const {group:g,signals} of ordered){const bucket=breakdown[signals.category];bucket.groups++;bucket.lines+=g.lines.length;}
 const category=typeof rawCategory==='string'&&Object.hasOwn(CATEGORIES,rawCategory)?rawCategory:'all';
 const filtered=category==='all'?ordered:ordered.filter(x=>x.signals.category===category);
 const pages=Math.max(1,Math.ceil(filtered.length/25));
 const n=Math.max(1,Math.min(pages,Math.floor(Number(page)||1)));
 return {total:ordered.length,lines:ordered.reduce((s,x)=>s+x.group.lines.length,0),filteredTotal:filtered.length,filteredLines:filtered.reduce((s,x)=>s+x.group.lines.length,0),category,breakdown,page:n,pages,rows:filtered.slice((n-1)*25,n*25).map(({group:g,signals})=>({id:id(g.id),name:txt(g.name),lines:g.lines.length,reasons:g.reasons,signals}))};
}
module.exports={reportGroup,listGroups,linkSignals,attachMasterSourceLinks};
