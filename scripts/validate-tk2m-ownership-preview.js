'use strict';
const assert=require('node:assert/strict');
const {createProposal,isOwnerPreview,latestAudit}=require('../src/services/tk2m-ownership-reconciliation-preview');
const REV='a'.repeat(64);
function fixture(){
  const group={linked_client_ids:[1,2],canonical_account_id:10,account_number:'QA-ONE',
    assigned_staff_id:5,ownership_verified:true,ownership_incomplete:true,ownership_disputed:false,
    ownership_revision:REV,linked_fixed_count:0,pending_claim_id:null};
  const evidence={
    clients:[1,2].map(id=>({id,lifecycle_status:'client',line_status:'active',last_upgrade_consultant:null,previous_day:null})),
    accounts:[{id:10,account_number:'QA-ONE',account_status:'active',assigned_staff_id:5,
      assignment_confirmed_at:'2026-12-01T08:00:00Z',confirmed_day:'2026-12-01'}],
    assignments:[{client_id:1,assigned_staff_id:5,is_active:1}],
    staff:[{id:5,full_name:'Synthetic Consultant',first_name:'Synthetic',surname:'Consultant',role:'staff',is_active:1,deleted_at:null},
      {id:6,full_name:'Other Consultant',first_name:'Other',surname:'Consultant',role:'staff',is_active:1,deleted_at:null}],
    worklists:[],tasks:[],followups:[],pending:[],audit:[],
    master:[1,2].map(crm_client_id=>({crm_client_id,crm_account_id:10,customer_account_id:10,
      master_customer_key:'fixture',account_number:'QA-ONE',verification_state:'account_reference',link_state:'crm_customer_linked'})),
    masterRun:1,observedAt:'2026-12-15T08:00:00Z'
  };
  return {group,evidence};
}
function check(change,category,reason){
  const {group,evidence}=fixture();change(group,evidence);
  const p=createProposal([group],evidence),r=p.byGroup.get(group);
  assert.equal(r.category,category);
  assert.equal(r.missing,1);
  assert.ok(r.reasons.includes(reason),JSON.stringify(r));
  assert.equal(p.categories[category].groups,1);
  assert.equal(p.categories[category].lines,1);
  assert.equal(p.missingLines,1);
  if(category!=='ready')assert.equal(p.staffTotals.length,0);
  return p;
}
const first=check(()=>{},'ready','verified_master');
assert.deepEqual(first.staffTotals,[{staff:'Synthetic Consultant',groups:1,lines:1}]);
assert.equal(first.overlapGroups,1);assert.equal(first.overlapLines,1);
assert.match(first.digest,/^[a-f0-9]{64}$/);
assert.equal(check(()=>{},'ready','verified_master').digest,first.digest);
assert.notEqual(check(g=>{g.ownership_revision='b'.repeat(64);},'ready','verified_master').digest,first.digest);
check((g,e)=>{e.assignments.push({client_id:2,assigned_staff_id:6,is_active:0});},'technical','history_row');
check((g,e)=>{e.assignments.push({client_id:2,assigned_staff_id:null,is_active:1});},'technical','history_row');
check(g=>{g.linked_fixed_count=1;},'technical','fixed');
check((g,e)=>{e.worklists.push({client_id:1,recipient_staff_id:5});},'technical','same_upgrade');
check((g,e)=>{e.worklists.push({client_id:2,recipient_staff_id:6});},'exception','other_upgrade');
check((g,e)=>{e.tasks.push({client_id:1,assigned_to:6});},'exception','other_work');
check((g,e)=>{e.followups.push({client_id:2,assigned_to:6});},'exception','other_work');
check((g,e)=>{e.pending.push({client_id:2});},'exception','pending');
check((g,e)=>{e.pending.push({record_id:10,entity_type:'customer_accounts'});},'exception','pending');
check(g=>{g.pending_claim_id=9;},'exception','pending');
check(g=>{g.ownership_disputed=true;},'exception','disputed');
check(g=>{g.ownership_verified=false;},'exception','unverified');
check(g=>{g.ownership_revision=null;},'exception','revision');
check(g=>{g.intentional_line_allocation=true;},'exception','split');
check((g,e)=>{g.assigned_staff_id=null;e.accounts[0].assigned_staff_id=null;},'exception','unassigned');
check((g,e)=>{e.accounts[0].assigned_staff_id=null;},'exception','canonical_owner');
check((g,e)=>{e.accounts[0].assignment_confirmed_at=null;},'exception','unconfirmed');
check((g,e)=>{e.staff[0].is_active=0;},'exception','inactive_staff');
check((g,e)=>{e.staff[0].role='owner';},'exception','inactive_staff');
check((g,e)=>{e.clients[1].lifecycle_status='prospect';},'exception','lifecycle');
check((g,e)=>{e.master.pop();},'canonical_only','master_absent');
check((g,e)=>{e.master[1].verification_state='needs_identity_review';},'exception','master_conflict');
check((g,e)=>{e.master[1].crm_account_id=99;},'exception','master_conflict');
check((g,e)=>{e.master[1].master_customer_key='other';},'exception','master_conflict');
check((g,e)=>{e.master.push({...e.master[1]});},'exception','master_conflict');
check((g,e)=>{e.clients[1].last_upgrade_consultant='Other';e.clients[1].previous_day='2026-11-30';},'ready','verified_master');
check((g,e)=>{e.clients[1].last_upgrade_consultant='Synthetic';e.clients[1].previous_day='2026-12-15';},'ready','verified_master');
check((g,e)=>{e.clients[1].last_upgrade_consultant='Other';e.clients[1].previous_day='2026-12-01';},'exception','consultant');
check((g,e)=>{e.clients[1].last_upgrade_consultant='Ambiguous';},'exception','consultant');
const evt=(owner,created_at,id=1)=>({id,entity_type:'clients',entity_id:2,action_type:'client_assignment_changed',created_at,after_json:JSON.stringify({assigned_staff_id:owner})});
check((g,e)=>{e.audit.push(evt(6,'2026-11-30T08:00:00Z'));},'ready','verified_master');
check((g,e)=>{e.audit.push(evt(6,'2026-12-02T08:00:00Z'));},'exception','later_audit');
check((g,e)=>{e.audit.push(evt(5,'2026-12-03T08:00:00Z',2),evt(6,'2026-12-02T08:00:00Z',1));},'ready','verified_master');
check((g,e)=>{e.audit.push({id:7,entity_type:'customer_accounts',entity_id:10,action_type:'tk2m_cohort_line_allocated'});},'exception','split');
const mixed=latestAudit([{id:1,entity_type:'customer_accounts',entity_id:10,action_type:'account_reassigned',created_at:'2026-12-01',after_json:JSON.stringify({staff_id:5,client_ids:[1,2],line_assignments:[[1,5],[2,6]]})}]);
assert.equal(mixed.lines.get(2).owner,6);assert.ok(mixed.splits.has(10));
{
  const {group,evidence}=fixture();
  evidence.assignments.push({client_id:2,assigned_staff_id:5,is_active:1});
  const p=createProposal([group],evidence);
  assert.equal(p.missingLines,0);assert.equal(p.otherReviews,1);assert.equal(p.overlapGroups,0);
  assert.equal(p.byGroup.get(group).category,'other_review');
}
{
  const {group,evidence}=fixture();
  assert.throws(()=>createProposal([group,{...group}],evidence),/uniquely cover/);
  assert.throws(()=>createProposal([{...group,linked_client_ids:[1]}],evidence),/missed active/);
}

assert.equal(first.integrity.groups,0,'Ordinary safe account-only records are not priority exceptions');
{
 const {group,evidence}=fixture();
 group.ownership_disputed=true;
 evidence.worklists.push({client_id:1,recipient_staff_id:5});
 evidence.tasks.push({client_id:2,assigned_to:5});
 const p=createProposal([group],evidence),r=p.integrity.byGroup.get(group);
 assert.equal(p.integrity.groups,1);assert.equal(p.integrity.linkedLines,2);
 assert.deepEqual(r.reasons,['disagreement']);assert.equal(r.openUpgradeItems,1);assert.equal(r.openTasks,1);
}
{
 const {group,evidence}=fixture();
 group.assigned_staff_id=null;group.ownership_incomplete=false;group.ownership_evidence=[];
 evidence.accounts[0].assigned_staff_id=null;evidence.assignments=[];
 const p=createProposal([group],evidence),r=p.integrity.byGroup.get(group);
 assert.equal(p.reviewGroups,0,'Unowned group can fall outside ordinary evidence review');
 assert.equal(r.withoutEither,2);
 assert.deepEqual(r.reasons,['missing_canonical','no_direct_or_canonical']);
}
{
 const {group,evidence}=fixture();
 evidence.assignments.push({client_id:2,assigned_staff_id:5,is_active:1});
 group.ownership_incomplete=false;evidence.staff[0].deleted_at='2026-12-01';
 const p=createProposal([group],evidence);
 assert.equal(p.missingLines,0);assert.equal(p.reviewGroups,0);
 assert.deepEqual(p.integrity.byGroup.get(group).reasons,['unavailable']);
}
{
 const {group,evidence}=fixture();
 evidence.assignments.push({client_id:2,assigned_staff_id:6,is_active:1});
 group.intentional_line_allocation=true;group.ownership_incomplete=false;group.ownership_evidence=[{id:5},{id:6}];
 const p=createProposal([group],evidence);assert.equal(p.integrity.groups,0,'An intentional complete split is not a discrepancy');
}
{
 const {group,evidence}=fixture();
 group.assigned_staff_id=null;group.ownership_incomplete=false;evidence.accounts[0].assigned_staff_id=null;
 evidence.clients.forEach(c=>c.lifecycle_status='prospect');
 const p=createProposal([group],evidence);assert.equal(p.integrity.groups,0,'Unallocated prospects are not operational client owner exceptions');
}
console.log('TK2M_PRIORITY_INTEGRITY_CLASSIFICATION_PASS');

for(const role of ['manager','staff','admin'])assert.equal(isOwnerPreview({role},'review',true),false);
assert.equal(isOwnerPreview({role:'owner'},'review',true),true);
assert.equal(isOwnerPreview({role:'owner'},'manage',true),false);
assert.equal(isOwnerPreview({role:'owner'},'review',false),false);
console.log('TK2M_OWNERSHIP_PREVIEW_CLASSIFICATION_PASS: exclusive totals, exact scope, insert-only, history, split, fixed, work, identity, chronology, role and digest guards');
