'use strict';

// Read-only proposal. This module deliberately contains no INSERT, UPDATE,
// DELETE, migration, task handover or assignment application operation.
const crypto = require('node:crypto');
const ownership = require('./customer-ownership-evidence');
const id = value => Number.isSafeInteger(Number(value)) && Number(value)>0 ? Number(value) : 0;
const norm = ownership.number;
const iso = value => { const t = new Date(value).getTime(); return value && Number.isFinite(t) ? t : null; };
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value||'')) ? String(value) : '';
const index = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    const k = id(row[key]);
    if (!k) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
};
const uniqueMap = (rows, key) => new Map(rows.map(r => [id(r[key]), r]));
const parse = value => {
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch (_) { return null; }
};
const AUDIT_ACTIONS = ['client_assignment_changed','client_claim_applied',
  'temporary_johnny_individual_reassigned','account_reassigned',
  'account_ownership_reconciled','monthly_import_client_assignment_created',
  'tk2m_cohort_line_allocated'];
const LABELS = Object.freeze({
  ready: 'Proposed insert-only correction',
  canonical_only: 'Canonical owner consistent — further master corroboration',
  technical: 'Technical follow-up — preserve existing work or history',
  exception: 'Management / evidence exception',
  other_review: 'Other ownership review — no missing direct line'
});
const REASONS = Object.freeze({
  verified_master: 'Verified account and matching master account reference; no existing missing-line assignment row',
  master_absent: 'One or more linked lines have no current master reference (not a proven conflict)',
  disputed: 'Current ownership sources disagree',
  unverified: 'Account identity or linkage is unverified',
  unassigned: 'No current owner is established',
  canonical_owner: 'Recorded canonical owner does not match the sole current owner',
  unconfirmed: 'Active canonical ownership confirmation is absent',
  inactive_staff: 'Current owner is not an active operational staff profile',
  split: 'Intentional or historical split scope requires protected handling',
  pending: 'Pending claim or related change request must be resolved',
  incomplete: 'Group does not meet the current incomplete-ownership rule',
  revision: 'Exact ownership revision could not be verified',
  lifecycle: 'A linked record is not an active client lifecycle',
  history_row: 'Missing direct assignment already has a row; preserve its history',
  fixed: 'Linked fixed services need a separate verified reconciliation',
  same_upgrade: 'Open upgrade work is already assigned to the canonical owner',
  other_upgrade: 'Open upgrade work has a different or unresolved recipient',
  other_work: 'Open related task/follow-up has a different or unresolved recipient',
  later_audit: 'Recent explicit assignment history disagrees or is unresolved',
  consultant: 'Last-upgrade consultant evidence is not safely historical or matching',
  master_conflict: 'Master account reference explicitly disagrees or requires identity review',
  other_review: 'Ownership review has no missing direct mobile assignment'
});
function isOwnerPreview(user, view, requested) {
  return Boolean(requested && view==='review' && user?.role==='owner');
}
function latestAudit(rows) {
  const lines = new Map(), accounts = new Map(), splits = new Set();
  const put = (target, key, owner, when, seq) => {
    key=id(key); if(!key) return;
    const prev=target.get(key), time=iso(when);
    // Database rows are read ordered by created_at and id. Explicitly compare
    // chronology so a caller cannot accidentally reverse the latest evidence.
    if (!prev || (time??Infinity)>(prev.time??Infinity) ||
        ((time??Infinity)===(prev.time??Infinity) && id(seq)>=prev.seq)) {
      target.set(key,{owner:id(owner),time,seq:id(seq)});
    }
  };
  for (const row of rows) {
    if (!AUDIT_ACTIONS.includes(row.action_type)) continue;
    const j=parse(row.after_json);
    const accountEvent=row.entity_type==='customer_accounts';
    const accountKey=accountEvent?id(row.entity_id):0;
    if (row.action_type==='tk2m_cohort_line_allocated') {
      if(accountKey) splits.add(accountKey);
      continue;
    }
    if (!j || typeof j!=='object') {
      if(accountEvent) put(accounts,accountKey,0,row.created_at,row.id);
      else if(row.entity_type==='clients') put(lines,row.entity_id,0,row.created_at,row.id);
      continue;
    }
    const owner=id(j.assigned_staff_id||j.target_staff_id||j.assignedStaffId||j.staff_id);
    const pairs=Array.isArray(j.line_assignments)?j.line_assignments:[];
    const pairOwners=new Set(pairs.filter(Array.isArray).map(p=>id(p[1])).filter(Boolean));
    if(accountKey && (j.split===true || j.split===1 || pairOwners.size>1)) splits.add(accountKey);
    if(accountKey) put(accounts,accountKey,j.canonical_owner_id||owner,row.created_at,row.id);
    const keys=new Set([
      ...(Array.isArray(j.client_ids)?j.client_ids:[]),
      ...(row.entity_type==='clients'?[row.entity_id]:[]),j.clientId,j.client_id
    ].map(id).filter(Boolean));
    const mapped=new Set();
    for(const p of pairs) {
      if(!Array.isArray(p)||!id(p[0])) continue;
      mapped.add(id(p[0])); put(lines,p[0],p[1],row.created_at,row.id);
    }
    for(const key of keys) if(!mapped.has(key)) {
      // A partial per-line map must not be flattened into a generic recipient.
      put(lines,key,pairs.length?0:owner,row.created_at,row.id);
    }
  }
  return {lines,accounts,splits};
}
function masterEvidence(rows, account) {
  if (!rows || !rows.length) return 'absent';
  if(rows.length!==1) return 'conflict';
  const r=rows[0], accountId=id(account.id), number=norm(account.account_number);
  if (r.verification_state!=='account_reference' ||
      !['crm_customer_linked','verified_crm_supplier_link'].includes(r.link_state) ||
      (id(r.crm_account_id)&&id(r.crm_account_id)!==accountId) ||
      (id(r.customer_account_id)&&id(r.customer_account_id)!==accountId) ||
      (norm(r.account_number)&&norm(r.account_number)!==number) ||
      !(id(r.crm_account_id)===accountId || id(r.customer_account_id)===accountId ||
        (number&&norm(r.account_number)===number))) return 'conflict';
  return 'matched';
}

// Owner-only prioritisation of actual ownership exceptions, separate from the
// missing-direct-row proposal. This must not change the approved fingerprint,
// grant access, or convert a management decision into an automatic correction.
const INTEGRITY_LABELS=Object.freeze({
  disagreement:'Recorded ownership sources disagree',
  unavailable:'One or more recorded owners are unavailable',
  missing_canonical:'Active customer line(s) lack a recorded account owner',
  no_direct_or_canonical:'No direct or canonical owner recorded for one or more active customer lines',
  scoped_missing:'Historical individual-line scope lacks an exact direct owner',
  pending:'Pending ownership claim',
});
function priorityIntegrity(groups,evidence,audit){
  const clients=uniqueMap(evidence.clients,'id'),accounts=uniqueMap(evidence.accounts,'id'),staff=uniqueMap(evidence.staff,'id');
  const assignments=index(evidence.assignments.filter(a=>Number(a.is_active)===1),'client_id');
  const work=index(evidence.worklists,'client_id'),tasks=index(evidence.tasks,'client_id'),followups=index(evidence.followups,'client_id');
  const available=i=>{const s=staff.get(i);return Boolean(s&&Number(s.is_active)===1&&s.deleted_at==null);};
  const byGroup=new Map(),reasonCounts={};let linkedLines=0,operationalLines=0;
  for(const g of groups){
    const ids=(g.linked_client_ids||[]).map(id),live=ids.filter(i=>{
      const c=clients.get(i);
      return c?.lifecycle_status==='client'&&!['inactive','cancelled'].includes(String(c.line_status||'').toLowerCase());
    });
    const a=accounts.get(id(g.canonical_account_id)),canonical=id(a?.assigned_staff_id);
    const owners=new Set([canonical,id(g.assigned_staff_id),...(g.ownership_evidence||[]).map(x=>id(x.id)),...ids.flatMap(i=>(assignments.get(i)||[]).map(x=>id(x.assigned_staff_id)))].filter(Boolean));
    const missing=live.filter(i=>!(assignments.get(i)||[]).some(x=>id(x.assigned_staff_id)));
    const reasons=[];
    if(g.ownership_disputed)reasons.push('disagreement');
    if([...owners].some(i=>!available(i)))reasons.push('unavailable');
    if(live.length&&!canonical)reasons.push('missing_canonical');
    if(missing.length&&!canonical)reasons.push('no_direct_or_canonical');
    if(missing.length&&(g.intentional_line_allocation||audit.splits.has(id(a?.id))))reasons.push('scoped_missing');
    if(g.pending_claim_id)reasons.push('pending');
    if(!reasons.length)continue;
    const count=map=>ids.reduce((sum,i)=>sum+(map.get(i)||[]).length,0);
    const p={reasons,linkedLines:ids.length,operationalLines:live.length,
      withoutEither:canonical?0:missing.length,openUpgradeItems:count(work),openTasks:count(tasks),openFollowups:count(followups)};
    byGroup.set(g,p);linkedLines+=ids.length;operationalLines+=live.length;
    for(const reason of reasons){const n=reasonCounts[reason]??(reasonCounts[reason]={groups:0,linkedLines:0});n.groups++;n.linkedLines+=ids.length;}
  }
  return {groups:byGroup.size,linkedLines,operationalLines,byGroup,reasonCounts,labels:INTEGRITY_LABELS};
}

function createProposal(groups, evidence) {
  const clients=uniqueMap(evidence.clients,'id'), accounts=uniqueMap(evidence.accounts,'id');
  const staff=uniqueMap(evidence.staff,'id'), assignments=index(evidence.assignments,'client_id');
  const work=index(evidence.worklists,'client_id'), tasks=index(evidence.tasks,'client_id');
  const followups=index(evidence.followups,'client_id'), masters=index(evidence.master,'crm_client_id');
  const audit=latestAudit(evidence.audit), aliases=new Map();
  for(const person of evidence.staff) for(const name of new Set([person.full_name,person.first_name,person.surname].map(norm).filter(Boolean))){
    if(!aliases.has(name)) aliases.set(name,new Set());
    aliases.get(name).add(id(person.id));
  }
  const missing=new Set([...clients.keys()].filter(clientId =>
    !(assignments.get(clientId)||[]).some(r=>Number(r.is_active)===1 && r.assigned_staff_id!==null && r.assigned_staff_id!==undefined)));
  const seen=new Set(), byGroup=new Map(), categories={}, reasons={}, staffTotals={}, proposed=[];
  let reviewGroups=0, missingGroups=0, overlapGroups=0, overlapLines=0, otherReviews=0;
  const bump=(target,key,n)=>{const t=target[key]||(target[key]={groups:0,lines:0});t.groups++;t.lines+=n;};
  const newer=(event,owner,confirmed)=>Boolean(event && event.owner!==owner &&
    (event.time===null || confirmed===null || event.time>=confirmed));
  for (const group of groups) {
    const ids=(group.linked_client_ids||[]).map(id);
    for(const line of ids) {
      if(!line||!clients.has(line)||seen.has(line)) throw new Error('Ownership grouping does not uniquely cover active client records.');
      seen.add(line);
    }
    const absent=ids.filter(line=>missing.has(line));
    const review=Boolean(group.ownership_disputed||group.ownership_incomplete||group.pending_claim_id);
    if(review) reviewGroups++;
    if(!absent.length) {
      if(review) {
        otherReviews++;
        const rs=['other_review',...(group.ownership_disputed?['disputed']:[]),...(group.pending_claim_id?['pending']:[])];
        byGroup.set(group,{category:'other_review',missing:0,reasons:rs});
        bump(categories,'other_review',0); for(const r of rs)bump(reasons,r,0);
      }
      continue;
    }
    missingGroups++;
    if(review){overlapGroups++;overlapLines+=absent.length;}
    const account=accounts.get(id(group.canonical_account_id));
    const owner=id(account?.assigned_staff_id), person=staff.get(owner), confirmed=iso(account?.assignment_confirmed_at);
    const hard=new Set(), technical=new Set();
    if(group.ownership_disputed) hard.add('disputed');
    if(!group.ownership_verified) hard.add('unverified');
    if(!owner&&!id(group.assigned_staff_id)) hard.add('unassigned');
    else if(!owner||owner!==id(group.assigned_staff_id)) hard.add('canonical_owner');
    if(!account||account.account_status!=='active'||confirmed===null||!day(account.confirmed_day)) hard.add('unconfirmed');
    if(owner&&(!person||Number(person.is_active)!==1||person.deleted_at!=null||
      person.role==='owner'||/(^|\s)test(\s|$)|^staff member \d+$/i.test(String(person.full_name||'')))) hard.add('inactive_staff');
    if(group.intentional_line_allocation||audit.splits.has(id(account?.id))) hard.add('split');
    if(!group.ownership_incomplete) hard.add('incomplete');
    if(!/^[a-f0-9]{64}$/.test(String(group.ownership_revision||''))) hard.add('revision');
    const lineSet=new Set(ids);
    const pending=evidence.pending.some(r=>lineSet.has(id(r.client_id))||
      (r.entity_type==='clients'&&lineSet.has(id(r.record_id)))||
      (r.entity_type==='customer_accounts'&&id(r.record_id)===id(account?.id)&&id(account?.id))||
      (norm(group.account_number)&&norm(r.account_number)===norm(group.account_number)));
    if(group.pending_claim_id||pending) hard.add('pending');
    if(ids.some(line=>clients.get(line)?.lifecycle_status!=='client'||
      ['inactive','cancelled'].includes(String(clients.get(line)?.line_status||'').toLowerCase()))) hard.add('lifecycle');
    if(absent.some(line=>(assignments.get(line)||[]).length)) technical.add('history_row');
    if(Number(group.linked_fixed_count)>0) technical.add('fixed');
    if(ids.some(line=>(work.get(line)||[]).some(r=>id(r.recipient_staff_id)!==owner))) hard.add('other_upgrade');
    if(ids.some(line=>(work.get(line)||[]).some(r=>owner&&id(r.recipient_staff_id)===owner))) technical.add('same_upgrade');
    if(ids.some(line=>[...(tasks.get(line)||[]),...(followups.get(line)||[])].some(r=>id(r.assigned_to)!==owner))) hard.add('other_work');
    if(owner&&(ids.some(line=>newer(audit.lines.get(line),owner,confirmed))||
      newer(audit.accounts.get(id(account?.id)),owner,confirmed))) hard.add('later_audit');
    let masterAbsent=false, masterConflict=false;
    const masterCustomerKeys=new Set();
    if(account&&owner){
      for(const line of ids){
        const r=clients.get(line), name=norm(r.last_upgrade_consultant);
        const refs=masters.get(line)||[], state=masterEvidence(refs,account);
        if(state==='conflict') masterConflict=true;
        else if(state==='absent') masterAbsent=true;
        else if(refs[0].master_customer_key) masterCustomerKeys.add(String(refs[0].master_customer_key));
        if(name){
          const candidates=aliases.get(name);
          if(!(candidates?.size===1&&candidates.has(owner)) &&
              !(day(r.previous_day)&&day(account.confirmed_day)&&r.previous_day<account.confirmed_day)){
            hard.add('consultant');
          }
        }
      }
      if(masterCustomerKeys.size>1) masterConflict=true;
      if(masterConflict) hard.add('master_conflict');
    }
    const category=hard.size?'exception':technical.size?'technical':masterAbsent?'canonical_only':'ready';
    const rs=[...hard,...technical,...(masterAbsent?['master_absent']:[]),...(category==='ready'?['verified_master']:[])];
    const row={category,missing:absent.length,reasons:rs};
    byGroup.set(group,row); bump(categories,category,absent.length);
    for(const reason of rs)bump(reasons,reason,absent.length);
    if(category==='ready'){
      const s=staffTotals[owner]||(staffTotals[owner]={staff:person.full_name,groups:0,lines:0});
      s.groups++;s.lines+=absent.length;
      proposed.push([id(account.id),owner,group.ownership_revision,[...absent].sort((a,b)=>a-b)]);
    }
  }
  if(seen.size!==clients.size) throw new Error('Ownership grouping missed active client records.');
  const totalCategorised=Object.entries(categories).filter(([key])=>key!=='other_review').reduce((n,[,v])=>n+v.lines,0);
  if(totalCategorised!==missing.size) throw new Error('Ownership proposal did not account for every missing direct line.');
  const digest=crypto.createHash('sha256').update(JSON.stringify({schema:1,masterRun:evidence.masterRun||null,proposed:proposed.sort((a,b)=>a[0]-b[0])})).digest('hex');
  return {activeLines:clients.size,missingLines:missing.size,missingGroups,reviewGroups,overlapGroups,overlapLines,otherReviews,
    categories,reasons,staffTotals:Object.values(staffTotals).sort((a,b)=>b.lines-a.lines||String(a.staff).localeCompare(String(b.staff))),
    digest,byGroup,labels:LABELS,reasonLabels:REASONS,observedAt:evidence.observedAt,integrity:priorityIntegrity(groups,evidence,audit)};
}

// The existing group loader and all extra evidence reads share one immutable
// MariaDB snapshot. Never call a write helper or read outside this connection.
async function readPreview(database,loadAccountGroups){
  const conn=await database.getConnection();
  try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const select=async(sql,params)=>{
      if(!/^SELECT\b/i.test(sql.trim())) throw new Error('Ownership preview accepts SELECT only.');
      const [rows]=await conn.query(sql,params);return rows;
    };
    const groups=await loadAccountGroups({includeRevision:true,database:{query:(sql,params)=>{
      if(!/^SELECT\b/i.test(sql.trim()))throw new Error('Ownership inventory accepts SELECT only.');
      return conn.query(sql,params);
    }}});
    const [clock]=await select('SELECT NOW(6) observed_at');
    const evidence={
      observedAt:clock?.observed_at,
      clients:await select("SELECT id,lifecycle_status,line_status,last_upgrade_consultant,DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') previous_day FROM clients WHERE is_active=1"),
      accounts:await select("SELECT id,account_number,account_status,assigned_staff_id,assignment_confirmed_at,DATE_FORMAT(assignment_confirmed_at,'%Y-%m-%d') confirmed_day FROM customer_accounts"),
      assignments:await select('SELECT client_id,assigned_staff_id,is_active FROM client_assignments'),
      staff:await select('SELECT id,full_name,first_name,surname,role,is_active,deleted_at FROM staff_users'),
      worklists:await select("SELECT i.client_id,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.status NOT IN ('upgraded','declined')"),
      tasks:await select("SELECT related_client_id client_id,assigned_to FROM staff_tasks WHERE related_client_id IS NOT NULL AND status IN ('unread','seen','in_progress')"),
      followups:await select("SELECT client_id,assigned_to FROM customer_followups WHERE client_id IS NOT NULL AND status='open'"),
      pending:await select("SELECT client_id,record_id,entity_type,account_number FROM data_change_requests WHERE status IN ('pending_manager','pending_owner')"),
      audit:await select('SELECT id,entity_id,entity_type,action_type,created_at,after_json FROM audit_log WHERE action_type IN (?) ORDER BY created_at,id',[AUDIT_ACTIONS]),
      master:await select('SELECT s.crm_client_id,s.crm_account_id,s.master_customer_key,s.link_state,c.crm_account_id customer_account_id,c.account_number,c.verification_state FROM crm_master_active a JOIN crm_master_services s ON s.run_id=a.run_id LEFT JOIN crm_master_customers c ON c.run_id=s.run_id AND c.customer_key=s.master_customer_key WHERE s.crm_client_id IS NOT NULL')
    };
    const runs=await select('SELECT run_id FROM crm_master_active');
    if(runs.length>1) throw new Error('More than one active master snapshot.');
    evidence.masterRun=runs[0]?.run_id||null;
    return {groups,proposal:createProposal(groups,evidence)};
  }finally{
    try{await conn.rollback();}finally{conn.release();}
  }
}
module.exports={createProposal,readPreview,isOwnerPreview,latestAudit,masterEvidence,LABELS,REASONS};
