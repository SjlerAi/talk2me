'use strict';
const crypto = require('node:crypto');

// Explicit route contracts, not a wildcard or simulated role. Unreviewed
// operational and owner-only capabilities cannot be granted by this candidate.
const MANAGER_DELEGATION='staff.delegate_operational';
const CATALOG = Object.freeze([
  Object.freeze({key:'work.assign_priorities',label:'Assign Priority - send instructions and track your assignments in My Day',group:'Staff & team work',path:'/workspace',icon:'!',baseline:Object.freeze(['owner'])}),
  Object.freeze({key:MANAGER_DELEGATION,label:'Allocate staff responsibilities — designated Manager, operational grants only (no Owner permissions, onward delegation or staff identity changes)',group:'Staff & team work',path:'/my-responsibilities?allocate=1',icon:'✓',baseline:Object.freeze(['owner']),eligibleRoles:Object.freeze(['manager'])}),
  Object.freeze({key:'approvals.account',label:'Account Approvals — independently review manager-level provisional mobile/fixed official account-number requests (no Owner decisions or ownership conflict)',group:'Conflicts & approvals',path:'/approvals?tab=account_changes&responsibility=account',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'approvals.customer',label:'Customer Approvals — approve or reject another employee’s ordinary customer details proposal (no protected identity, account linkage or contract-date changes)',group:'Conflicts & approvals',path:'/approvals?tab=customer_changes&responsibility=customer',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'library.publish',label:'Library — publish new all-staff documents in standard categories (no Manuals, Deals, private documents, replacement or deletion)',group:'Library & deals',path:'/library?responsibility=publish',icon:'▤',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'deals.publish',label:'Deals — publish new all-staff deal documents (no other Library categories, replacement or deletion)',group:'Library & deals',path:'/library?category=Deals&responsibility=publish',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'campaign.report',label:'Black Friday Campaign — team calling-list progress and current source evidence (read only)',group:'Upgrades',path:'/black-friday?view=team',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'campaign.allocate',label:'Black Friday Campaign — allocate verified due lines to their existing active staff owner (no new import, unassigned or conflicting ownership, or external communication)',group:'Upgrades',path:'/black-friday?view=allocation',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'work.inquiries_coordinate',label:'Team Inquiry Coordination — manage open inquiry category, deadline, priority and staff assignment (no customer ownership, closure or owner notes)',group:'Staff & team work',path:'/work-centre?view=all',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'work.inquiries_resolve',label:'Team Inquiry Resolution — record results and resolve open non-owner inquiries with evidence (no reassignment, cancellation or reopening)',group:'Staff & team work',path:'/work-centre?view=all',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'fixed.contact_details',label:'Fixed Account Contacts — maintain operational contact name, telephone, email and notes (no identity, authority or assignment changes)',group:'Customers & assignments',path:'/fixed-centre?view=maintenance',icon:'C',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'fixed.service_details',label:'Fixed Service Technical Details — maintain site, router model, package, address and technical notes (no identifiers, contract status or account changes)',group:'Customers & assignments',path:'/fixed-centre?view=maintenance',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'billing.report',label:'Account Intelligence — internal billing comparison and original source documents (no correction, review or customer communication)',group:'Data & verification',path:'/backoffice/account-intelligence',icon:'▦',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'billing.upload',label:'Account Intelligence — upload original supplier statements and invoices into evidence only (no review or CRM changes)',group:'Data & verification',path:'/backoffice/account-intelligence?view=upload',icon:'▤',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'billing.investigate',label:'Account Intelligence — investigate independently uploaded billing differences and record internal evidence (no verified external explanation or identity approval)',group:'Data & verification',path:'/backoffice/account-intelligence?view=investigate',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'work.command_report',label:'Shop Command Centre — operational summary counts only (no private tasks, approvals or management agent)',group:'Staff & team work',path:'/command-centre',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'work.inquiries_report',label:'Work Centre — view the team’s open, overdue, due and unassigned inquiries (no assignment or editing authority)',group:'Staff & team work',path:'/work-centre?view=all',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'reports.birthdays',label:'Birthday Report — view and print grouped customer birthdays by date or missing date',group:'Reports',path:'/reports?type=birthdays&window=month',icon:'▤',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'fixed.report',label:'Fixed Services Centre — report and export fixed accounts, packages and missing installation information (no edits)',group:'Reports',path:'/fixed-centre',icon:'▤',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'imports.publish_existing',label:'Monthly Import — publish independently approved exact updates to existing customers and fixed services (no creation, conflict approval or retry)',group:'Data & verification',path:'/backoffice/monthly-import-management/bulk/preview?view=publish',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'imports.source_evidence',label:'Refresh Original Import Evidence — restore raw source rows from the identical verified original file (no match, approval or customer changes)',group:'Data & verification',path:'/backoffice/data-import/source-evidence',icon:'▦',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'base_details.report',label:'Base Details Centre — review current mobile-base totals, batch evidence and event statistics (read only)',group:'Data & verification',path:'/backoffice/base-details',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'base_details.reconcile',label:'Base Details Reconciliation — match pending rows of one confirmed Base Details batch (no publication, account creation or CRM changes)',group:'Data & verification',path:'/backoffice/base-details?view=reconcile',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'base_details.rematch',label:'Re-match Pending Mobile Imports — recheck undecided activation/upgrade proposals against current source evidence (no approval or application)',group:'Data & verification',path:'/backoffice/base-details?view=rematch',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'upgrades.grouped_verify',label:'Grouped Telephone-Line Verification — verify an exact existing mobile link or classify a non-mobile service (no merge, account move or customer creation)',group:'Upgrades',path:'/grouped-upgrade-accounts?mode=review',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'upgrades.dispatch_excel',label:'Upgrade Excel Delivery — send a confirmed private workbook to one selected staff member (no CRM worklist allocation or external email)',group:'Upgrades',path:'/upgrade-centre?view=excel',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'office.documents',label:'Office Documents — generate and download own Word/Excel documents (no email, inbox or other staff files)',group:'Staff & team work',path:'/backoffice/office-tools',icon:'▤',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'tasks.coordinate',label:'Team Task Coordination — adjust deadlines and priority, or cancel ordinary active staff tasks with a reason (no private messages, owner tasks or contract outcomes)',group:'Staff & team work',path:'/tasks?view=coordinate',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'upgrades.grouped_report',label:'Grouped Upgrade Accounts — view account groups, telephone lines and review CSV (no corrections or customer creation)',group:'Upgrades',path:'/grouped-upgrade-accounts',icon:'▦',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'imports.correct',label:'Monthly Import — correct and recheck unresolved staging rows (no approvals or publication)',group:'Data & verification',path:'/backoffice/monthly-import-management/exceptions',icon:'▦',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'imports.review',label:'Monthly Import — resolve pending match conflicts or defer/reject other staff’s staging records (no fixed creation approval or publication)',group:'Data & verification',path:'/backoffice/monthly-import-management/exceptions',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'imports.process',label:'Monthly Import — process and automatically approve deterministic exact matches only (no manual approvals or finalisation)',group:'Data & verification',path:'/backoffice/data-import/process',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'customers.account_details',label:'Customer Details — set verified account number, lifecycle and line status (no merge, archive or linked-account reassignment)',group:'Customers & assignments',path:'/customers/account-details',icon:'C',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'imports.upload',label:'Monthly Import — upload supplier reports into staging only (no matching, decisions or finalisation)',group:'Data & verification',path:'/backoffice/data-import/upload',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'attendance.leave',label:'Attendance — manage leave for other active non-owner staff (no time corrections or system settings)',group:'Staff & team work',path:'/backoffice/attendance?tab=leave',icon:'◷',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'attendance.time',label:'Attendance — add and correct time records for other active non-owner staff (no leave or system settings)',group:'Staff & team work',path:'/backoffice/attendance?tab=time',icon:'◷',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'upgrades.reconcile',label:'Supplier Upgrade Reconciliation — compare supplier workbook with CRM and download discrepancies (no CRM changes or staff delivery)',group:'Upgrades',path:'/upgrade-centre?view=reconciliation',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'imports.report',label:'Monthly Import Management — view all imported records, safety previews and CSV (no approvals or finalisation)',group:'Data & verification',path:'/backoffice/monthly-import-management',icon:'▦',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'customers.assign',label:'Account Assignments — reallocate verified customer accounts and linked lines',group:'Customers & assignments',path:'/clients/assignment-centre?view=manage',icon:'C',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'attendance.report',label:'Login & Attendance — all staff session hours, login history and CSV (including device details)',group:'Staff & team work',path:'/backoffice/attendance/login-report',icon:'◷',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'tasks.review',label:'Team Tasks — oversee active team tasks and review completion (excludes private messages and attachments)',group:'Staff & team work',path:'/tasks?view=all',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'claims.history',label:'Historical Claim Review — view and export',group:'Customers & assignments',path:'/backoffice/legacy-client-claim-reconciliation',icon:'✓',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'reviews.decide',label:'Data Review Centre — review all cases and record non-destructive decisions',group:'Data & verification',path:'/data-review',icon:'✓',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'register.read',label:'Master Customer Register — all accounts, services and upgrade holds (view only)',group:'Data & verification',path:'/master-register',icon:'C',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'register.resolve',label:'Master Service Conflicts — verify and correct one service relationship',group:'Data & verification',path:'/grouped-upgrade-accounts/master-review',icon:'◆',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'reports.inquiries',label:'Inquiry Reporting Centre — view and CSV export',group:'Reports',path:'/backoffice/inquiries',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'reports.new_contacts',label:'New Walk-in Contacts — view and filter all staff',group:'Reports',path:'/backoffice/reports/new-contacts',icon:'▤',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'reports.birthday_corrections',label:'Birthday Correction Report — includes customer identity evidence (view only)',group:'Reports',path:'/backoffice/reports/birthday-corrections',icon:'▤',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'ownership.resolve',label:'Manage conflicts — client ownership and competing claims',group:'Conflicts & approvals',path:'/approvals?tab=client_claims',icon:'◆',baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'upgrades.oversight',label:'Upgrade Work Management — team progress and worklist history (view only)',group:'Upgrades',path:'/upgrade-worklists',icon:'▦',baseline:Object.freeze(['owner','manager','admin'])}),
  Object.freeze({key:'staff.usage.daily', label:'Daily Screen Usage (including CSV)', group:'Reports', path:'/backoffice/staff-usage/daily', icon:'▤', baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'staff.usage.weekly', label:'Weekly Detailed Staff Audit (including CSV)', group:'Reports', path:'/backoffice/staff-usage', icon:'▦', baseline:Object.freeze(['owner','manager'])}),
  Object.freeze({key:'contacts.prepare', label:'Customer Contact Lists (all records: view, copy and export only)', group:'Customers', path:'/backoffice/contact-lists', icon:'☷', baseline:Object.freeze(['owner'])}),
  Object.freeze({key:'upgrades.allocate',label:'Upgrade Centre (all actionable lines, reports and internal CRM worklist allocation)',group:'Upgrades',path:'/upgrade-centre',icon:'↗',baseline:Object.freeze(['owner','manager','admin'])})
]);
const PROTECTED = Object.freeze([
  'Appoint or withdraw a designated Manager’s delegation authority; grant Owner-only responsibilities', 'Change staff identity, access level or password',
  'Owner-protected archive and destructive actions', 'Protected approvals and self-approval restrictions',
  'Owner email, Zippy identity and external customer sending', 'Global working-hours and attendance rule configuration'
]);
const PENDING = Object.freeze([
  'Protected account identity corrections and additional customer workflows',
  'Merge Planner proposal storage and independent approval','Monthly import protected creation, conflict publication, legacy individual decisions and retry','Protected task/assignment workflows',
  'Grouped account identity corrections, protected creation/merge and other historical workflows','Protected external communication workflows'
]);
const BY_KEY = new Map(CATALOG.map(c=>[c.key,c]));
const validRole = role => ['owner','manager','staff','admin'].includes(role);
function staffId(value) {
  const s=String(value??'');
  return /^[1-9]\d{0,15}$/.test(s)&&Number.isSafeInteger(Number(s))?Number(s):0;
}
function fail(status,message) { return Object.assign(new Error(message),{status,expose:true}); }
function date(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<'2000-01-01'||value>'2099-12-31')return null;
  const d=new Date(value+'T00:00:00Z');
  return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===value?value:null;
}
function businessDay(now=new Date()) {
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Johannesburg',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).filter(v=>v.type!=='literal').map(v=>[v.type,v.value]));
  return p.year+'-'+p.month+'-'+p.day;
}
function inherited(role,key) {
  const c=BY_KEY.get(key);
  return Boolean(c&&c.baseline.includes(role));
}
// Allocation is an explicit named duty, independent of the employee's ordinary
// role. An inherited duty may be allocated and later withdrawn without removing
// the employee's pre-existing role access. The extra-authorization predicate
// stays narrower, so recording an inherited assignment never elevates a role.
function assignable(role,key) {
  const c=BY_KEY.get(key);
  return Boolean(c&&validRole(role)&&role!=='owner'&&(!c.eligibleRoles||c.eligibleRoles.includes(role)));
}
function grantable(role,key) {return assignable(role,key)&&!inherited(role,key);}
function managerGrantable(role,key) {return key!==MANAGER_DELEGATION&&inherited('manager',key)&&assignable(role,key);}
function active(grant,role,day) {
  return Boolean(grant&&assignable(role,grant.capability)&&grant.granted_role===role&&!grant.invalidated_at&&staffId(grant.granted_by)>0&&grant.starts_on<=day&&(!grant.ends_on||day<=grant.ends_on));
}
function normalize(rows) {
  return rows.map(r=>({capability:String(r.capability),granted_role:String(r.granted_role),starts_on:String(r.starts_on),ends_on:r.ends_on==null?null:String(r.ends_on),granted_by:staffId(r.granted_by),invalidated_at:r.invalidated_at==null?null:String(r.invalidated_at)})).sort((a,b)=>a.capability.localeCompare(b.capability));
}
function revision(rows,history=0) { return crypto.createHash('sha256').update(JSON.stringify({rows:normalize(rows),history:String(history)})).digest('hex'); }
function selection(body,role) {
  if(!validRole(role)||role==='owner')throw fail(403,'Additional permissions are available only for eligible non-owner staff.');
  const selected=body?.selected===undefined?[]:Array.isArray(body.selected)?body.selected:[body.selected];
  if(selected.length>CATALOG.length||selected.some(v=>typeof v!=='string')||new Set(selected).size!==selected.length)throw fail(400,'Invalid permission selection.');
  const starts=body?.starts||{},ends=body?.ends||{};
  for(const fields of [starts,ends]) {
    if(!fields||typeof fields!=='object'||Array.isArray(fields)||Object.keys(fields).some(k=>!BY_KEY.has(k)))throw fail(400,'Unknown permission field.');
  }
  return selected.map(key=>{
    if(!assignable(role,key))throw fail(400,'Unknown, protected or ineligible responsibility.');
    const start=starts[key]===undefined||starts[key]===''?businessDay():date(starts[key]),end=ends[key]===''||ends[key]===undefined?null:date(ends[key]);
    if(!start||((ends[key]!==''&&ends[key]!==undefined)&&!end)||end&&end<start)throw fail(400,'Choose valid start and end dates for every selected responsibility.');
    return {capability:key,granted_role:role,starts_on:start,ends_on:end};
  }).sort((a,b)=>a.capability.localeCompare(b.capability));
}
async function people(conn,ids,lock=false) {
  const values=[...new Set(ids.map(staffId))].filter(Boolean).sort((a,b)=>a-b);
  if(!values.length)return [];
  const [rows]=await conn.execute('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id IN ('+values.map(()=>'?').join(',')+') ORDER BY id'+(lock?' FOR UPDATE':''),values);
  return rows;
}
function eligible(row) { return Boolean(row&&Number(row.is_active)===1&&row.deleted_at==null&&validRole(row.role)); }
function sameActor(row,user) { return eligible(row)&&staffId(row.id)===staffId(user?.id)&&row.role===user?.role; }
async function grants(conn,id,lock=false) {
  const [rows]=await conn.execute("SELECT capability,granted_role,DATE_FORMAT(starts_on,'%Y-%m-%d') starts_on,DATE_FORMAT(ends_on,'%Y-%m-%d') ends_on,granted_by,DATE_FORMAT(invalidated_at,'%Y-%m-%d %H:%i:%s.%f') invalidated_at FROM tk2m_staff_delegations WHERE staff_id=? ORDER BY capability"+(lock?' FOR UPDATE':''),[id]);
  return normalize(rows);
}
async function history(conn,id) {
  const [[row]]=await conn.execute("SELECT COALESCE(MAX(id),0) revision FROM audit_log WHERE entity_type='staff_delegation' AND entity_id=? AND action_type IN ('staff_permission_granted','staff_permission_revoked','staff_permission_changed')",[id]);
  return row.revision;
}
async function audit(conn,actor,subject,action,key,before,after) {
  await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',
    [actor,action,'staff_delegation',subject,action+': '+key,before===null?null:JSON.stringify(before),after===null?null:JSON.stringify(after)]);
}
async function panel(pool,user,targetId,day=businessDay()) {
  const id=staffId(targetId),actor=staffId(user?.id);
  if(!id||!actor||id===actor||!['owner','manager'].includes(user.role))return null;
  if(user.role==='manager'&&!await allowed(pool,user,MANAGER_DELEGATION,{day,log:false}))return null;
  const rows=await people(pool,[actor,id]);
  if(!sameActor(rows.find(r=>staffId(r.id)===actor),user))return null;
  const target=rows.find(r=>staffId(r.id)===id);
  if(!eligible(target)||target.role==='owner')return {available:false,reason:'Owner, inactive and deleted staff accounts cannot receive additional responsibilities.'};
  const current=await grants(pool,id);
  if(current.some(r=>!BY_KEY.has(r.capability)))return {available:false,reason:'A newer or unknown grant exists. Review the permissions configuration before saving.'};
  const manager=user.role==='manager';
  return {available:true,manager,role:target.role,revision:revision(current,await history(pool,id)),day,rows:CATALOG.filter(c=>!manager||managerGrantable(target.role,c.key)).map(c=>{
    const g=current.find(r=>r.capability===c.key);
    return {...c,inherited:inherited(target.role,c.key),editable:assignable(target.role,c.key)&&(!manager||!g||g.granted_by===actor),lockedByOther:Boolean(manager&&g&&g.granted_by!==actor),selected:Boolean(g&&g.granted_role===target.role&&!g.invalidated_at&&g.granted_by),status:g?(g.invalidated_at||!g.granted_by?'Invalidated — new Owner approval required':active(g,target.role,day)?'Active allocation':g.granted_role!==target.role?'Role changed':g.starts_on>day?'Scheduled':'Expired'):'Not allocated',starts_on:g?.starts_on||day,ends_on:g?.ends_on||''};
  }),protected:PROTECTED,pending:PENDING};
}
async function save(pool,user,targetId,body) {
  const actor=staffId(user?.id),id=staffId(targetId);
  if(!actor||!id||actor===id||!['owner','manager'].includes(user.role))throw fail(403,'Only the Owner or an explicitly authorised Manager can grant additional responsibilities to another eligible staff member.');
  const conn=await pool.getConnection();
  try{
    await conn.beginTransaction();
    const rows=await people(conn,[actor,id],true),target=rows.find(r=>staffId(r.id)===id);
    if(!sameActor(rows.find(r=>staffId(r.id)===actor),user)||!eligible(target)||target.role==='owner')throw fail(403,'The grantor or staff account is no longer eligible.');
    const manager=user.role==='manager';
    if(manager&&!active((await grants(conn,actor,true)).find(g=>g.capability===MANAGER_DELEGATION),user.role,businessDay()))throw fail(403,'Manager delegation authority is not active.');
    const old=await grants(conn,id,true);
    if(old.some(r=>!BY_KEY.has(r.capability)))throw fail(409,'Unknown existing permissions. Nothing was changed.');
    if(typeof body?.revision!=='string'||body.revision!==revision(old,await history(conn,id))||body.role!==target.role)throw fail(409,'Permissions or role changed. Reopen the staff profile before saving.');
    const desired=selection(body,target.role);
    if(manager&&desired.some(item=>!managerGrantable(target.role,item.capability)||old.some(g=>g.capability===item.capability&&g.granted_by!==actor)))throw fail(403,'You may allocate only your own routine Manager responsibilities; existing grants from another grantor are protected.');
    for(const c of CATALOG){
      const before=old.find(r=>r.capability===c.key)||null;
      const item=desired.find(r=>r.capability===c.key)||null;
      if(manager&&(!managerGrantable(target.role,c.key)||(before&&before.granted_by!==actor)))continue;
      if(!before&&!item)continue;
      if(before&&item&&!before.invalidated_at&&before.granted_by&&before.granted_role===item.granted_role&&before.starts_on===item.starts_on&&before.ends_on===item.ends_on)continue;
      if(!item){
        await conn.execute('DELETE FROM tk2m_staff_delegations WHERE staff_id=? AND capability=?',[id,c.key]);
        await audit(conn,actor,id,'staff_permission_revoked',c.key,before,null);
      }else{
        const after={...item,granted_by:actor};
        await conn.execute('INSERT INTO tk2m_staff_delegations (staff_id,capability,granted_role,starts_on,ends_on,granted_by) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE granted_role=VALUES(granted_role),starts_on=VALUES(starts_on),ends_on=VALUES(ends_on),granted_by=VALUES(granted_by),granted_at=CURRENT_TIMESTAMP(6),invalidated_at=NULL',[id,c.key,item.granted_role,item.starts_on,item.ends_on,actor]);
        await audit(conn,actor,id,before?'staff_permission_changed':'staff_permission_granted',c.key,before,after);
      }
    }
    await conn.commit();
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
// Do not store effective authority in the session. Recheck active account,
// role at grant, business dates and exact permission on every delegated request.
// Recheck extra authority under the existing business transaction's actor lock.
async function allowedInTransaction(conn,user,key,{day=businessDay(),log=true}={}) {
  const c=BY_KEY.get(key),id=staffId(user?.id);
  if(!c||!id||!grantable(user.role,key))return false;
  const row=(await people(conn,[id],true))[0];
  if(!sameActor(row,user))return false;
  const g=(await grants(conn,id,true)).find(x=>x.capability===key);
  if(!active(g,row.role,day))return false;
  if(log)await audit(conn,id,id,'delegated_permission_authorised',key,null,{capability:key,granted_by:g.granted_by,starts_on:g.starts_on,ends_on:g.ends_on});
  return true;
}
async function allowed(pool,user,key,{day=businessDay(),log=true}={}) {
  const c=BY_KEY.get(key),id=staffId(user?.id);
  if(!c||!id||!validRole(user.role)||user.role==='owner')return false;
  const conn=await pool.getConnection();
  try{
    await conn.beginTransaction();
    const result=await allowedInTransaction(conn,user,key,{day,log});
    if(!result){await conn.rollback();return false;}
    await conn.commit();return true;
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
async function allocationTargets(pool,user,day=businessDay()) {
  if(user?.role!=='manager'||!await allowed(pool,user,MANAGER_DELEGATION,{day,log:false}))return null;
  const [rows]=await pool.execute("SELECT id,full_name,role FROM staff_users WHERE is_active=1 AND deleted_at IS NULL AND role IN ('staff','admin','manager') AND id<>? ORDER BY full_name,id",[staffId(user.id)]);
  return rows.filter(r=>validRole(r.role)&&CATALOG.some(c=>managerGrantable(r.role,c.key))).map(r=>({id:staffId(r.id),full_name:r.full_name,role:r.role}));
}
async function toolsFor(pool,user,day=businessDay()) {
  const id=staffId(user?.id);
  if(!id||!validRole(user.role)||user.role==='owner')return [];
  const row=(await people(pool,[id]))[0];
  if(!sameActor(row,user))return [];
  const current=await grants(pool,id);
  return CATALOG.filter(c=>assignable(row.role,c.key)&&active(current.find(g=>g.capability===c.key),row.role,day)).map(c=>({key:c.key,label:c.label,group:c.group,path:c.path,icon:c.icon,inherited:inherited(row.role,c.key)}));
}
module.exports={CATALOG,PROTECTED,PENDING,staffId,businessDay,date,inherited,assignable,grantable,managerGrantable,MANAGER_DELEGATION,active,revision,selection,panel,save,allowed,allowedInTransaction,allocationTargets,toolsFor};
