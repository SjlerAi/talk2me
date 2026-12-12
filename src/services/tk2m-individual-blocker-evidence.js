'use strict';
// Read-only evidence for the existing protected whole-account transfer queue.
// Never infer a correction, split an account, or relax any eligibility guard.
const MAX_ROWS=200,MAX_RELATED=500;
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const txt=v=>String(v??'').trim().slice(0,255);
const norm=v=>txt(v).replace(/\s+/g,'').toUpperCase();
const unique=xs=>[...new Set(xs.filter(v=>v!==null&&v!==''))];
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
  id:target,eligible:g.eligible===true,reasons:[...(g.reasons||[])],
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
function listGroups(groups,page){
 const ordered=groups.filter(g=>!g.eligible);
 const pages=Math.max(1,Math.ceil(ordered.length/25));
 const n=Math.max(1,Math.min(pages,Math.floor(Number(page)||1)));
 return {total:ordered.length,lines:ordered.reduce((s,g)=>s+g.lines.length,0),page:n,pages,rows:ordered.slice((n-1)*25,n*25).map(g=>({id:id(g.id),name:txt(g.name),lines:g.lines.length,reasons:g.reasons}))};
}
module.exports={reportGroup,listGroups};
