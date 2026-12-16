'use strict';
// Operational display and note-recipient suggestions only. Not an access
// policy, not an assignment writer, and not a work-transfer mechanism.
const {id,number}=require('./customer-ownership-evidence');
const scope=require('./tk2m-cohort-line-scope');
const yes=v=>Number(v)===1;
const state=(kind,ownerId=null,name=null)=>({kind,ownerId,name,canSuggest:Boolean(ownerId)&&['direct','scoped_direct','account_only'].includes(kind)});
function classify(rows){
 if(!rows.length)return state('unknown');
 if(rows.length!==1)return state('review');
 const r=rows[0],n=number(r.account_number),direct=id(r.direct_owner),canonical=id(r.canonical_owner),aid=id(r.account_id);
 if(!yes(r.is_active))return state('inactive');
 if((aid&&id(r.canonical_id)!==aid)||
    (aid&&(!n||number(r.canonical_number)!==n||number(r.canonical_normalised)!==n||
      !['active','provisional'].includes(String(r.canonical_status||'').toLowerCase())||Number(r.canonical_matches)!==1))||
    (!aid&&Number(r.canonical_matches)>0)||yes(r.master_conflict)||yes(r.pending_claim))return state('review');
 if(id(r.direct_row_id)){
  if(!direct||!yes(r.direct_staff_available)||
     (number(r.direct_number)&&number(r.direct_number)!==n))return state('review');
  // A durable intentional-scope marker never grants account-wide access.
  // Preserve a valid exact assignment despite intentionally different owners.
  if(yes(r.scoped))return state('scoped_direct',direct,r.direct_name);
  if((canonical&&(!yes(r.canonical_staff_available)||canonical!==direct))||
     yes(r.sibling_conflict)||yes(r.fixed_conflict))return state('review');
  return state('direct',direct,r.direct_name);
 }
 if(yes(r.scoped)||yes(r.sibling_conflict)||yes(r.fixed_conflict))return state('review');
 if(!canonical)return state('unassigned');
 if(!aid||!yes(r.canonical_staff_available))return state('review');
 return state('account_only',canonical,r.canonical_name);
}
const N=expr=>"UPPER(REPLACE(TRIM(COALESCE("+expr+",'')),' ',''))";
const available=alias=>alias+".id IS NOT NULL AND "+alias+".is_active=1 AND "+alias+".deleted_at IS NULL";
const key=N('c.account_number'),nonempty=key+"<>''";
const related=(expr,accountId)=>"("+nonempty+" AND "+N(expr)+"="+key+") OR (a.id IS NOT NULL AND "+accountId+"=a.id)";
const expected='COALESCE(d.assigned_staff_id,a.assigned_staff_id)';
// One statement: internally consistent evidence, no timestamp guessing.
// Keep this separate from any authorization predicate.
async function readOperationalOwnership(db,clientId){
 if(!id(clientId))return state('unknown');
 const sql=
 'SELECT c.id,c.is_active,c.account_id,c.account_number,'+
 'a.id canonical_id,a.account_number canonical_number,a.account_number_normalised canonical_normalised,a.account_status canonical_status,a.assigned_staff_id canonical_owner,cs.full_name canonical_name,'+
 '('+available('cs')+') canonical_staff_available,'+
 'd.id direct_row_id,d.account_number direct_number,d.assigned_staff_id direct_owner,ds.full_name direct_name,('+available('ds')+') direct_staff_available,'+
 '('+scope.clientScopedSql('c.id')+') scoped,'+
 '(SELECT COUNT(*) FROM customer_accounts ca WHERE '+nonempty+' AND ca.account_number_normalised='+key+') canonical_matches,'+
 "EXISTS(SELECT 1 FROM crm_v_master_clients mc WHERE mc.id=c.id AND LOWER(COALESCE(mc.master_link_state,'')) LIKE '%conflict%') master_conflict,"+
 "EXISTS(SELECT 1 FROM data_change_requests p LEFT JOIN clients pc ON pc.id=p.client_id WHERE p.status IN ('pending_manager','pending_owner') AND p.request_type IN ('claim_client','claim_account') AND (p.client_id=c.id OR (a.id IS NOT NULL AND pc.account_id=a.id) OR (p.entity_type='customer_accounts' AND a.id IS NOT NULL AND p.record_id=a.id) OR ("+nonempty+" AND "+N('p.account_number')+"="+key+"))) pending_claim,"+
 'EXISTS(SELECT 1 FROM client_assignments sa LEFT JOIN clients sc ON sc.id=sa.client_id LEFT JOIN staff_users ss ON ss.id=sa.assigned_staff_id WHERE sa.is_active=1 AND sa.client_id<>c.id AND ('+related('sa.account_number','sc.account_id')+' OR ('+nonempty+' AND '+N('sc.account_number')+'='+key+')) AND (NOT (sa.assigned_staff_id <=> '+expected+') OR NOT ('+available('ss')+') OR sc.id IS NULL OR sc.is_active<>1 OR (a.id IS NOT NULL AND NOT (sc.account_id <=> a.id)) OR ('+nonempty+' AND ('+N('sa.account_number')+'<>'+key+' OR '+N('sc.account_number')+'<>'+key+')))) sibling_conflict,'+
 "EXISTS(SELECT 1 FROM fixed_accounts f LEFT JOIN staff_users fs ON fs.id=f.assigned_staff_id WHERE COALESCE(LOWER(f.account_status),'') NOT IN ('inactive','cancelled') AND ("+related('f.linked_mobile_account_number','f.account_id')+" OR f.linked_client_id=c.id OR ("+nonempty+" AND f.account_number_normalised="+key+")) AND ((f.assigned_staff_id IS NOT NULL AND (NOT (f.assigned_staff_id <=> "+expected+") OR NOT ("+available('fs')+"))) OR (a.id IS NOT NULL AND f.account_id IS NOT NULL AND f.account_id<>a.id) OR ("+N('f.linked_mobile_account_number')+"<>'' AND "+N('f.linked_mobile_account_number')+"<>"+key+"))) fixed_conflict "+
 'FROM clients c LEFT JOIN customer_accounts a ON a.id=c.account_id LEFT JOIN staff_users cs ON cs.id=a.assigned_staff_id LEFT JOIN client_assignments d ON d.client_id=c.id AND d.is_active=1 LEFT JOIN staff_users ds ON ds.id=d.assigned_staff_id WHERE c.id=:id LIMIT 2';
 const [rows]=await db.execute(sql,{id:id(clientId)});
 return classify(rows);
}
function description(o){
 if(!o)return 'Ownership could not be verified';
 if(o.kind==='direct')return 'Direct line assignment';
 if(o.kind==='scoped_direct')return 'Individual line assignment';
 if(o.kind==='account_only')return 'Recorded account owner (direct line assignment missing)';
 if(o.kind==='review')return 'Ownership evidence needs review';
 if(o.kind==='inactive')return 'Inactive customer — review ownership if required';
 if(o.kind==='unassigned')return 'No confirmed owner';
 return 'Ownership could not be verified';
}
module.exports={readOperationalOwnership,classify,description};
