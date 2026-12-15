'use strict';
// Standalone portfolio allocation. Keep the existing canonical account ownership invariant.
// Deliberate splits are restricted to verified original-cohort accounts. Preserve
// canonical account identity and every unselected direct assignment.
const crypto=require('node:crypto');
const ownership=require('./customer-ownership-evidence');
const lineScope=require('./tk2m-cohort-line-scope');
const workHandover=require('./tk2m-cohort-worklist-handover');
const id=ownership.id, norm=ownership.number;
const clean=v=>String(v??'').trim();
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const active=u=>u&&Number(u.is_active)===1&&u.deleted_at==null&&['owner','manager','staff'].includes(u.role)&&!['chatgpt crm test','test'].includes(clean(u.full_name).toLowerCase())&&!['chatgpt_crm_test','test'].includes(clean(u.username).toLowerCase())&&u.login_ready!==0;
const ownerNames=new Map([[1,'gerda'],[9,'stephan le roux']]);
const PAGE_SIZE=25,MAX_LINES=200,MAX_GROUPS=40;
// Historical batch verified in the 12 December development journal. Counts are
// a fail-closed guard, not a guessed list or a substitute for the audit rows.
const ORIGINAL_LINES=712,ORIGINAL_GROUPS=476;
const ORIGINAL_ACTION='temporary_johnny_individual_reassigned';
const marks=xs=>xs.map(()=>'?').join(',');
const uniq=xs=>[...new Set(xs.filter(Boolean))];
const sortIds=xs=>[...xs].sort((a,b)=>a-b);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const stamp=v=>v instanceof Date?v.toISOString():String(v??'');
const digest=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
function allowed(actor,staff){
 const u=staff.find(x=>id(x.id)===id(actor?.id));
 return actor?.role==='owner'&&active(u)&&u.role==='owner'&&ownerNames.get(id(u.id))===clean(u.full_name).toLowerCase();
}
function staffOptions(staff){return staff.filter(active).map(u=>({id:id(u.id),name:clean(u.full_name)})).sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id);}
function identity(v){
 const s=clean(v).replace(/[\s-]/g,'');
 if(!/^\d{13}$/.test(s)||/^(\d)\1{12}$/.test(s))return '';
 let n=0;for(let i=0;i<13;i++){let d=Number(s[i]);if(i%2===1)d*=2;n+=d>9?d-9:d;}
 const yy=Number(s.slice(0,2)),mm=Number(s.slice(2,4)),dd=Number(s.slice(4,6));
 const d=new Date(Date.UTC(2000+yy,mm-1,dd));
 return n%10===0&&d.getUTCMonth()===mm-1&&d.getUTCDate()===dd?s:'';
}
const pkg=r=>clean(r.effective_package)||clean(r.package_name)||'';
const packageKey=v=>clean(v).toLocaleLowerCase('en-ZA');
function index(rows,keys){
 const m=new Map();for(const r of rows)for(const k of uniq(keys(r))) {if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;
}
function matches(m,keys){return [...new Map(keys.flatMap(k=>m.get(k)||[]).map(r=>[id(r.id),r])).values()];}
const aid=v=>id(v)?'a:'+id(v):'';
const ref=v=>norm(v)?'b:'+norm(v):'';
const line=v=>id(v)?'l:'+id(v):'';
function parseCohort(audits,{expectedLines=ORIGINAL_LINES,expectedGroups=ORIGINAL_GROUPS}={}){
 const lines=new Set(),groups=new Set(),auditIds=new Set();
 const invalid=()=>fail(503,'The original 12 December transfer batch could not be verified exactly. No customer records or transfers are available.');
 const parse=v=>typeof v==='string'?JSON.parse(v):v;
 const ids=(v,allowEmpty=false)=>Array.isArray(v)&&(allowEmpty||v.length>0)&&v.every(x=>id(x))&&new Set(v.map(id)).size===v.length?sortIds(v.map(id)):null;
 for(const r of audits){
  let before,after;try{before=parse(r.before_json);after=parse(r.after_json);}catch(e){throw invalid();}
  const b=ids(before?.client_ids),a=ids(after?.client_ids),ba=ids(before?.account_ids,true),aa=ids(after?.account_ids,true);
  const g=id(r.entity_id),audit=id(r.id);
  if(!audit||auditIds.has(audit)||!g||groups.has(g)||r.action_type!==ORIGINAL_ACTION||r.entity_type!=='clients'||![1,9].includes(id(r.staff_id))||
    id(before?.source_staff_id)!==4||id(after?.target_staff_id)!==1||!b||!a||!same(a,b)||g!==a[0]||!ba||!aa||!same(ba,aa)||a.some(x=>lines.has(x)))throw invalid();
  auditIds.add(audit);groups.add(g);for(const x of a)lines.add(x);
 }
 if(groups.size!==expectedGroups||lines.size!==expectedLines)throw invalid();
 return {ids:sortIds([...lines]),groupCount:groups.size};
}
// Keep finite per-statement budgets. The outside-cohort relationship scan joins
// the master view for every active outside line and is measurably more expensive.
// Do not omit that scan or weaken the relationship/ownership guards.
async function bounded(conn,sql,limit,params=[],seconds=4){
 const [rows]=await conn.query('SET STATEMENT max_statement_time='+seconds+' FOR '+sql+' LIMIT '+(limit+1),params);
 if(!Array.isArray(rows)||rows.length>limit)throw fail(503,'The inventory is too large to verify completely. No partial result or transfer is allowed.');
 return rows;
}
async function load(conn,{complete=false}={}){
 const staff=await bounded(conn,'SELECT id,full_name,username,role,is_active,deleted_at,(password_hash IS NOT NULL) login_ready FROM staff_users ORDER BY id',500);
 const audit=await bounded(conn,"SELECT id,staff_id,action_type,entity_type,entity_id,before_json,after_json FROM audit_log WHERE action_type=? AND entity_type='clients' AND created_at>='2026-12-12 00:00:00' AND created_at<'2026-12-13 00:00:00' ORDER BY id",2000,[ORIGINAL_ACTION]);
 const cohort=parseCohort(audit);
 const lineFields="SELECT c.id,c.account_id,c.account_number,c.client_name,c.id_number,c.cell_number,c.customer_type,c.lifecycle_status,c.line_status,c.package_name,c.next_upgrade_date,v.package_name effective_package,v.master_customer_key,v.master_account_number,v.master_link_state FROM clients c LEFT JOIN crm_v_master_clients v ON v.id=c.id WHERE c.is_active=1";
 // Complete review/confirmation needs the full relationship graph. Scan the
 // master view once in that transaction and partition the exact same snapshot.
 // Normal discovery/reconciliation still requests only outside link evidence.
 const completeRows=complete?await bounded(conn,lineFields+" ORDER BY c.id",15000,[],12):null;
 const cohortSet=new Set(cohort.ids);
 const rows=complete?completeRows.filter(r=>cohortSet.has(id(r.id))):await bounded(conn,lineFields+" AND c.id IN (?) ORDER BY c.id",10000,[cohort.ids]);
 const externalLinks=complete?completeRows.filter(r=>!cohortSet.has(id(r.id))).map(r=>({id:r.id,account_id:r.account_id,account_number:r.account_number,master_account_number:r.master_account_number})):await bounded(conn,"SELECT c.id,c.account_id,c.account_number,v.master_account_number FROM clients c LEFT JOIN crm_v_master_clients v ON v.id=c.id WHERE c.is_active=1 AND c.id NOT IN (?) ORDER BY c.id",10000,[cohort.ids],12);
 const accounts=await bounded(conn,'SELECT id,account_number,account_number_normalised,display_name,account_status,assigned_staff_id,assignment_confirmed_at FROM customer_accounts ORDER BY id',15000);
 const assignments=await bounded(conn,'SELECT id,client_id,account_number,assigned_staff_id,updated_at FROM client_assignments WHERE is_active=1 ORDER BY id',20000);
 const fixed=await bounded(conn,'SELECT id,account_id,account_number,account_number_normalised,linked_client_id,linked_mobile_account_number,account_status,assigned_staff_id FROM fixed_accounts ORDER BY id',10000);
 const claims=await bounded(conn,"SELECT id,request_type,record_id,client_id,account_number,status,requested_by FROM data_change_requests WHERE request_type IN ('claim_client','claim_account') AND status IN ('pending_manager','pending_owner') ORDER BY id",10000);
 const open=await bounded(conn,"SELECT i.id,i.client_id,i.worklist_id,i.status,i.revision,i.updated_at,w.created_by,w.recipient_staff_id,w.task_id,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day,w.window_filter,t.assigned_to task_recipient,t.type task_type,t.related_client_id task_client_id,t.status task_status,tw.workflow_state FROM tk2m_upgrade_worklist_items i LEFT JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id LEFT JOIN staff_tasks t ON t.id=w.task_id LEFT JOIN staff_task_workflow tw ON tw.task_id=t.id WHERE i.status NOT IN ('upgraded','declined') ORDER BY i.id",20000);
 const markers=await bounded(conn,"SELECT id,staff_id,action_type,entity_id,after_json FROM audit_log WHERE entity_type='customer_accounts' AND action_type=? ORDER BY id",10000,[lineScope.ACTION]);
 return {staff,rows,accounts,assignments,fixed,claims,open,cohort,externalLinks,markers,completeRows};
}
async function snapshot(db,fn,options={}){
 const c=await db.getConnection();try{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');return await fn(await load(c,options));}finally{try{await c.rollback();}finally{c.release();}}
}
function inventory(data){
 const rows=data.rows,byId=new Map(),parent=new Map(),keys=new Map();
 const cohort=new Set(data.cohort?.ids||[]);
 if(!cohort.size||!Array.isArray(data.externalLinks)||rows.some(r=>!cohort.has(id(r.id)))||data.externalLinks.some(r=>cohort.has(id(r.id))))throw fail(503,'Original batch scope is unavailable or inconsistent.');
 const externalIndex=index(data.externalLinks,r=>[aid(r.account_id),ref(r.account_number),ref(r.master_account_number)]);
 const accountIndex=index(data.accounts,a=>[aid(a.id),ref(a.account_number),ref(a.account_number_normalised)]);
 const assignmentIndex=index(data.assignments,a=>[line(a.client_id),ref(a.account_number)]);
 const fixedIndex=index(data.fixed,a=>[aid(a.account_id),ref(a.account_number),ref(a.account_number_normalised),ref(a.linked_mobile_account_number),line(a.linked_client_id)]);
 const claimIndex=index(data.claims,a=>[line(a.client_id),a.request_type==='claim_account'?aid(a.record_id):'',ref(a.account_number)]);
 const workIndex=index(data.open,a=>[line(a.client_id)]);
 const names=new Map(staffOptions(data.staff).map(u=>[u.id,u.name]));
 const packageCounts=new Map(),bad=new Set();
 function root(i){let j=i;while(parent.get(j)!==j)j=parent.get(j);while(parent.get(i)!==i){const k=parent.get(i);parent.set(i,j);i=k;}return j;}
 function join(a,b){a=root(a);b=root(b);if(a!==b)parent.set(Math.max(a,b),Math.min(a,b));}
 for(const r of rows){
  const i=id(r.id);if(!i)throw fail(409,'Invalid active customer identity.');
  if(byId.has(i))bad.add(i);else {byId.set(i,r);parent.set(i,i);}
 }
 // Account links, validated personal IDs and current master relationships are evidence.
 // Surnames, similar spelling, telephone numbers and packages never join groups.
 for(const r of rows){
  const i=id(r.id),person=r.customer_type==='individual'?identity(r.id_number):'';
  const k=[aid(r.account_id),ref(r.account_number),ref(r.master_account_number)];
  for(const a of matches(accountIndex,k.filter(Boolean)))k.push(aid(a.id),ref(a.account_number),ref(a.account_number_normalised));
  if(clean(r.master_customer_key))k.push('m:'+clean(r.master_customer_key));
  if(person)k.push('p:'+person);
  for(const x of uniq(k)){if(keys.has(x))join(i,keys.get(x));else keys.set(x,i);}
 }
 const groupsByRoot=new Map();
 for(const r of byId.values()){const k=root(id(r.id));if(!groupsByRoot.has(k))groupsByRoot.set(k,[]);groupsByRoot.get(k).push(r);}
 const groups=[];
 for(const rr of groupsByRoot.values()){
  const allIds=sortIds(rr.map(r=>id(r.id))),groupKeys=uniq(rr.flatMap(r=>[aid(r.account_id),ref(r.account_number),ref(r.master_account_number),line(r.id)]));
  const accounts=matches(accountIndex,groupKeys),allAssignments=matches(assignmentIndex,groupKeys);
  const byAccount=new Map(),reasons=[];
  const identities=uniq(rr.map(r=>r.customer_type==='individual'?identity(r.id_number):''));
  if(identities.length>1)reasons.push('Conflicting personal identity evidence');
  if(rr.some(r=>bad.has(id(r.id))))reasons.push('Repeated active source rows');
  if(rr.some(r=>/conflict/i.test(clean(r.master_link_state))))reasons.push('Unresolved master relationship');
  if(new Set(rr.map(r=>clean(r.customer_type))).size>1)reasons.push('Mixed customer types need review');
  if(rr.some(r=>clean(r.customer_type)!=='individual'))reasons.push('Original individual line now has a different or unclassified customer type');
  const groupedAccounts=new Map();
  for(const r of rr){const k=id(r.account_id)||0;if(!groupedAccounts.has(k))groupedAccounts.set(k,[]);groupedAccounts.get(k).push(r);}
  for(const [accountId,clients] of groupedAccounts){
   const lineIds=sortIds(clients.map(c=>id(c.id))), account=accounts.find(a=>id(a.id)===accountId);
   const accountNumber=norm(account?.account_number||clients[0].account_number);
   const kk=uniq([aid(accountId),ref(accountNumber),...clients.flatMap(c=>[line(c.id),ref(c.account_number),ref(c.master_account_number)])]);
   const relatedAccounts=matches(accountIndex,kk);
   const assignments=matches(assignmentIndex,kk);
   const fixedAccounts=matches(fixedIndex,kk);
   const pendingClaims=matches(claimIndex,kk);
   const work=matches(workIndex,clients.map(c=>line(c.id)));
   const input={clients,accounts:relatedAccounts,assignments,fixedAccounts,accountNumber,pendingClaims};
   const evidence=ownership.inspect(input);
   const owner=evidence.owners.length===1?evidence.owners[0].id:null;
   const marker=lineScope.scopedMarker(data.markers||[],accountId);
   const directOwners=new Map(assignments.map(a=>[id(a.client_id),id(a.assigned_staff_id)]));
   const canonicalOwner=id(account?.assigned_staff_id);
   const intentionalSplit=Boolean(marker&&evidence.verified&&!evidence.issues.length&&lineScope.validMarker(marker,account,assignments));
   const issues=[...evidence.issues];
   if(matches(externalIndex,kk).length)issues.push('Account includes lines outside the original transfer batch');
   if(!accountId||!evidence.verified||id(evidence.account?.id)!==accountId)issues.push('Canonical account not verified');
   if(clients.some(c=>norm(c.master_account_number)&&norm(c.master_account_number)!==accountNumber))issues.push('Master account reference differs');
   if((!intentionalSplit&&(evidence.disputed||evidence.incomplete||!owner||!names.has(owner)))||!canonicalOwner||!names.has(canonicalOwner))issues.push('Ownership not complete and consistent');
   if(assignments.length!==lineIds.length||clients.some(c=>assignments.filter(a=>id(a.client_id)===id(c.id)&&names.has(id(a.assigned_staff_id))).length!==1))issues.push('Exact active line assignments not verified');
   if(fixedAccounts.some(ownership.activeFixed))issues.push('Linked fixed service requires review');
   if(pendingClaims.length)issues.push('Pending ownership request');
   const ownerWorkHandover=work.length>0&&work.every(w=>workHandover.safe(w)&&directOwners.get(id(w.client_id))===1);
   if(work.length&&!ownerWorkHandover)issues.push('Open upgrade worklist');
   if(clients.some(c=>clean(c.lifecycle_status)!=='client'||clean(c.line_status)==='cancelled'))issues.push('Non-client or cancelled service requires review');
   byAccount.set(accountId,{id:accountId,account,owner,canonicalOwner,directOwners,marker,clients,lineIds,assignments,fixedAccounts,pendingClaims,work,ownerWorkHandover,evidence,issues:uniq(issues),revision:digest([ownership.revision(input),marker?.id||null,marker?.after_json||null,work])});
  }
  const display=rr.map(r=>{
   const a=byAccount.get(id(r.account_id)||0);
   const direct=allAssignments.filter(x=>id(x.client_id)===id(r.id));
   const staffIds=uniq(direct.map(x=>id(x.assigned_staff_id)));
   const current=staffIds.length===1?staffIds[0]:staffIds.length===0?id(a?.account?.assigned_staff_id):null;
   const packageName=pkg(r),key=packageKey(packageName);
   if(!packageCounts.has(key))packageCounts.set(key,{key,label:packageName||'Package not recorded',count:0});
   packageCounts.get(key).count++;
   return {id:id(r.id),name:clean(r.client_name)||'Unnamed customer',phone:clean(r.cell_number),account:clean(r.account_number),package:packageName||'Package not recorded',packageKey:key,staffId:current,staffName:names.get(current)||'Unassigned or disputed',direct:staffIds.length===1,upgrade:stamp(r.next_upgrade_date).slice(0,10),type:clean(r.customer_type),accountId:id(r.account_id),issues:a?.issues||['Account missing']};
  });
  const name=clean(rr[0].client_name)||'Unnamed customer';
  const totals=new Map();for(const l of display)totals.set(l.package,(totals.get(l.package)||0)+1);
  const accountIds=sortIds([...byAccount.keys()]);
  const groupRevision=digest({ids:allIds,rows:rr.map(r=>[id(r.id),id(r.account_id),norm(r.account_number),identity(r.id_number),clean(r.master_customer_key),clean(r.master_link_state),pkg(r),clean(r.customer_type),clean(r.lifecycle_status),clean(r.line_status)]),accounts:accountIds.map(k=>[k,byAccount.get(k).revision,byAccount.get(k).issues]),reasons});
  groups.push({id:allIds[0],name,lines:display,packages:[...totals].map(([label,count])=>({label,count})).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label)),reasons,byAccount,revision:groupRevision,search:rr.map(r=>[r.client_name,r.id_number,r.cell_number,r.account_number,r.master_account_number].map(clean).join(' ')).join(' ').toLowerCase()});
 }
 return {groups,packages:[...packageCounts.values()].sort((a,b)=>a.label.localeCompare(b.label)),staff:staffOptions(data.staff)};
}
function filters(raw={}){
 const list=Array.isArray(raw.packages)?raw.packages:raw.packages==null?[]:[raw.packages];
 return {scope:['remaining','allocated'].includes(raw.scope)?raw.scope:'all',q:typeof raw.q==='string'?raw.q.trim().toLowerCase().slice(0,100):'',packages:uniq(list.filter(x=>typeof x==='string'&&x.length<=255).map(x=>x==='__missing__'?'':packageKey(x))).concat(list.includes('__missing__')?['']:[]),source:raw.source==='all'?null:(id(raw.source)||1),type:['individual','business'].includes(raw.type)?raw.type:'all',sort:['lines','packages','name'].includes(raw.sort)?raw.sort:'name',page:Math.max(1,Math.floor(Number(raw.page)||1))};
}
function list(data,raw){
 const inv=inventory(data),f=filters(raw);
 const inScope=g=>f.scope==='remaining'?g.lines.some(l=>l.staffId===1||!l.direct||!l.staffId):f.scope==='allocated'?g.lines.every(l=>l.direct&&l.staffId&&l.staffId!==1):true;
 const matchesScope=inv.groups.filter(inScope);
 // Package discovery is independent of the optional staff filter; the
 // work queue determines which customers are eligible to appear.
 const selected=matchesScope.filter(g=>(!f.q||g.search.includes(f.q))&&(!f.source||g.lines.some(l=>l.staffId===f.source))&&g.lines.some(l=>(f.type==='all'||l.type===f.type)&&(!f.packages.length||f.packages.includes(l.packageKey))));
 const counts=new Map();for(const g of matchesScope)for(const l of g.lines)counts.set(l.packageKey,(counts.get(l.packageKey)||0)+1);
 const packages=inv.packages.map(p=>({...p,count:counts.get(p.key)||0}));
 selected.sort((a,b)=>(f.sort==='lines'?b.lines.length-a.lines.length:f.sort==='packages'?b.packages.length-a.packages.length:0)||a.name.localeCompare(b.name)||a.id-b.id);
 const pages=Math.max(1,Math.ceil(selected.length/PAGE_SIZE)),page=Math.min(f.page,pages);
 const staff=inv.staff.map(u=>({...u,lines:inv.groups.reduce((n,g)=>n+g.lines.filter(l=>l.staffId===u.id).length,0),customers:inv.groups.filter(g=>g.lines.some(l=>l.staffId===u.id)).length}));
 return {filters:f,staff,packages,remainingCustomers:inv.groups.filter(g=>g.lines.some(l=>l.staffId===1||!l.direct||!l.staffId)).length,remainingLines:inv.groups.reduce((n,g)=>n+g.lines.filter(l=>l.staffId===1||!l.direct||!l.staffId).length,0),groups:selected.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE).map(g=>({id:g.id,name:g.name,lines:g.lines,packages:g.packages,reasons:g.reasons})),page,pages,customerCount:selected.length,lineCount:selected.reduce((n,g)=>n+g.lines.length,0),totalCustomers:inv.groups.length,totalLines:inv.groups.reduce((n,g)=>n+g.lines.length,0),originalLines:data.cohort.ids.length,originalGroups:data.cohort.groupCount,unavailableLines:data.cohort.ids.length-inv.groups.reduce((n,g)=>n+g.lines.length,0)};
}
function selection(data,actor,raw){
 if(!allowed(actor,data.staff))throw fail(403,'This page is restricted to the authorised owners.');
 const source=id(raw.source),target=id(raw.target),mode=raw.mode;
 const inv=inventory(data),person=inv.staff.find(s=>s.id===source),recipient=inv.staff.find(s=>s.id===target);
 if(!person||!recipient||source===target||!['whole','lines'].includes(mode))throw fail(400,'Choose a current staff member, a different recipient and transfer mode.');
 const values=Array.isArray(raw.ids)?raw.ids:[raw.ids],ids=values.map(id);
 if(!ids.length||ids.some(x=>!x)||new Set(ids).size!==ids.length||ids.length>(mode==='whole'?MAX_GROUPS:MAX_LINES))throw fail(400,'Choose a valid, bounded set of customers or lines.');
 const requested=new Set(ids),selected=[],accounts=new Map(),seen=new Set();
 for(const g of inv.groups){
  const matched=mode==='whole'?requested.has(g.id):g.lines.some(l=>requested.has(l.id));if(!matched)continue;
  if(g.reasons.length)throw fail(409,'A selected customer has unresolved identity evidence. Nothing was transferred.');
  const chosen=mode==='whole'?g.lines.filter(l=>l.staffId===source):g.lines.filter(l=>requested.has(l.id));
  if(!chosen.length||chosen.some(l=>l.staffId!==source||!l.direct))throw fail(409,'A selected line is not currently assigned directly to the selected source staff member.');
  if(mode==='whole')seen.add(g.id);else for(const l of chosen)seen.add(l.id);
  const chosenIds=new Set(chosen.map(l=>l.id));
  for(const key of uniq(chosen.map(l=>l.accountId))){
   const a=g.byAccount.get(key);
   if(!a||a.issues.length)throw fail(409,'A selected account has unresolved ownership, linked service or worklist evidence. Nothing was transferred.');
   const selectedIds=a.lineIds.filter(i=>chosenIds.has(i));
   if(!selectedIds.length||selectedIds.some(i=>a.directOwners.get(i)!==source))throw fail(409,'Exact selected ownership changed. Nothing was transferred.');
   if(accounts.has(key))throw fail(409,'Account scope overlaps. Refresh and review.');
   const nextAssignments=a.lineIds.map(i=>[i,chosenIds.has(i)?target:a.directOwners.get(i)]);
   const nextOwners=uniq(nextAssignments.map(x=>x[1]));
   const nextCanonical=nextOwners.length===1?nextOwners[0]:a.canonicalOwner;
   accounts.set(key,{...a,selectedIds,nextAssignments,nextCanonical,split:nextOwners.length>1});
  }
  if(chosen.some(l=>!l.accountId))throw fail(409,'A selected line has no verified canonical account.');
  selected.push({id:g.id,name:g.name,lines:chosen,otherLines:g.lines.filter(l=>!chosenIds.has(l.id)).length,revision:g.revision});
 }
 if(seen.size!==ids.length||selected.reduce((n,g)=>n+g.lines.length,0)>MAX_LINES)throw fail(409,'Selection changed or exceeds the safe batch limit.');
 const count=selected.reduce((n,g)=>n+g.lines.length,0);
 const fingerprint=digest({actor:id(actor.id),source,target,mode,ids:sortIds(ids),groups:selected.map(g=>[g.id,g.revision,g.lines.map(l=>l.id)]),accounts:[...accounts].map(([k,a])=>[k,a.revision])});
 return {ids:sortIds(ids),mode,source,target,person,recipient,groups:selected,accounts:[...accounts.values()],count,fingerprint};
}
// Internal writer: the caller must hold a serializable transaction and have
// just rebuilt and verified the selection and its evidence fingerprint.
async function persistPlan(c,actor,p,reconciliation=null,{deferHandover=false}={}){
  for(const a of p.accounts){
   const [changed]=await c.query('UPDATE client_assignments SET assigned_staff_id=?,assigned_by=?,assigned_at=NOW(),updated_at=NOW() WHERE is_active=1 AND client_id IN ('+marks(a.selectedIds)+') AND assigned_staff_id=?',[p.target,id(actor.id),...a.selectedIds,p.source]);
   if(Number(changed.affectedRows)!==a.selectedIds.length)throw fail(409,'Assignment update count changed. Nothing was saved.');
   if(a.nextCanonical!==a.canonicalOwner){
    const [changedAccount]=await c.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=? AND assigned_staff_id=?',[a.nextCanonical,id(actor.id),a.id,a.canonicalOwner]);
    if(Number(changedAccount.affectedRows)!==1)throw fail(409,'Account ownership changed. Nothing was saved.');
   }
   const [proof]=await c.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN ('+marks(a.lineIds)+') ORDER BY client_id,id FOR UPDATE',a.lineIds);
   const [[account]]=await c.execute('SELECT assigned_staff_id FROM customer_accounts WHERE id=? FOR UPDATE',[a.id]);
   if(!same(lineScope.mapping(proof),a.nextAssignments)||id(account?.assigned_staff_id)!==a.nextCanonical)throw fail(409,'Assignment verification failed. Nothing was saved.');
   const action=a.split||a.marker?lineScope.ACTION:'account_reassigned';
   const before={version:1,cohort:lineScope.COHORT,account_id:a.id,canonical_owner_id:a.canonicalOwner,line_assignments:lineScope.mapping(a.assignments),client_ids:a.selectedIds,staff_id:p.source};
   const after={version:1,cohort:lineScope.COHORT,account_id:a.id,canonical_owner_id:a.nextCanonical,line_assignments:a.nextAssignments,client_ids:a.selectedIds,staff_id:p.target,mode:p.mode,split:a.split,batch:p.fingerprint,...(reconciliation?{reconciliation}: {})};
   await c.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[id(actor.id),action,'customer_accounts',a.id,reconciliation?'Owner-authorised original cohort existing consultant reconciliation':a.split?'Owner-confirmed original batch individual line allocation':'Standalone customer package allocation',JSON.stringify(before),JSON.stringify(after)]);
  }
  if(!deferHandover)await workHandover.move(c,actor,[p]);
}
async function apply(db,actor,pending,now=Date.now()){
 if(!pending||id(actor?.id)!==pending.actor||now>=pending.expires)throw fail(409,'Review expired. Reopen the page.');
 const c=await db.getConnection();
 let preflight=true;
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await c.beginTransaction();
  const staffIds=sortIds(uniq([id(actor.id),pending.source,pending.target]));
  await c.query('SELECT id FROM staff_users WHERE id IN ('+marks(staffIds)+') ORDER BY id FOR UPDATE',staffIds);
  const p=selection(await load(c),actor,pending);
  if(p.fingerprint!==pending.fingerprint)throw fail(409,'Allocation or customer identity changed after review. No changes were saved.');
  preflight=false; // Never offer an automatic replay once a write or commit may have started.
  await persistPlan(c,actor,p);
  await c.commit();return {customers:p.groups.length,lines:p.count,recipient:p.recipient.name};
 }catch(e){
  await c.rollback();
  if(preflight&&(Number(e?.errno)===1969||e?.code==='ER_STATEMENT_TIMEOUT')){
   throw Object.assign(fail(503,'The database took too long to verify linked accounts. No transfer was saved.'),{retryablePreflight:true});
  }
  throw e;
 }finally{c.release();}
}
// Complete-customer transfer is deliberately separate from the historical
// single-source transfer and reconciliation writers. The original batch
// authorises discovery, not arbitrary writes outside it.
function completeSelection(data,actor,raw){
 if(!allowed(actor,data.staff))throw fail(403,'This page is restricted to the authorised owners.');
 const mixed=raw.mode==='mixed',staff=staffOptions(data.staff),target=id(raw.target),recipient=staff.find(s=>s.id===target);
 const pairs=mixed?raw.destinations:null;
 if(mixed&&(!Array.isArray(pairs)||!pairs.length||pairs.length>MAX_GROUPS||pairs.some(p=>!Array.isArray(p)||p.length!==2||!id(p[0])||!staff.some(s=>s.id===id(p[1])))))throw fail(400,'Choose a valid consultant for each selected customer.');
 if(!mixed&&!recipient)throw fail(400,'Choose a receiving consultant.');
 const values=mixed?pairs.map(p=>p[0]):Array.isArray(raw.ids)?raw.ids:[raw.ids],ids=values.map(id);
 const destinations=new Map(mixed?pairs.map(p=>[id(p[0]),id(p[1])]):ids.map(i=>[i,target]));
 if(!ids.length||ids.some(x=>!x)||new Set(ids).size!==ids.length||ids.length>MAX_GROUPS)throw fail(400,'Choose a valid, bounded set of customers or lines.');
 const original=inventory(data),completeRows=data.completeRows;
 if(!Array.isArray(completeRows))throw fail(503,'Complete customer scope could not be verified.');
 const allIds=completeRows.map(r=>id(r.id)),allSet=new Set(allIds);
 if(allSet.size!==allIds.length||allIds.some(x=>!x)||data.rows.some(r=>!allSet.has(id(r.id)))||data.externalLinks.some(r=>!allSet.has(id(r.id)))||allIds.length!==data.rows.length+data.externalLinks.length)throw fail(409,'Complete customer scope changed. Nothing was transferred.');
 // Use the same exact relationship grouping over every active line. No
 // surname, phone, package or staff ownership is used to extend identity.
 const full=inventory({...data,rows:completeRows,cohort:{ids:allIds},externalLinks:[]});
 const byLine=new Map(full.groups.flatMap(g=>g.lines.map(l=>[l.id,g])));
 const selected=[],accounts=[],seenGroups=new Set(),seenAccounts=new Set(),seenFixed=new Set();
 const knownStaff=new Map(staff.map(s=>[s.id,s.name]));
 for(const seedId of sortIds(ids)){
  const target=destinations.get(seedId),recipient=staff.find(s=>s.id===target);
  const seed=original.groups.find(g=>g.id===seedId),g=byLine.get(seedId);
  if(!seed||!g||seed.lines.some(l=>byLine.get(l.id)!==g))throw fail(409,'Original customer selection changed. Nothing was transferred.');
  if(seenGroups.has(g.id))throw fail(409,'Two selected cards refer to the same complete customer. Select only one and review again.');
  seenGroups.add(g.id);
  if(g.reasons.length)throw fail(409,'A selected customer has unresolved identity evidence: '+g.reasons.join('; ')+'. Nothing was transferred.');
  const services=[];
  for(const a of g.byAccount.values()){
   if(seenAccounts.has(a.id))throw fail(409,'Account scope overlaps. Nothing was transferred.');
   seenAccounts.add(a.id);
   const fixed=a.fixedAccounts.filter(ownership.activeFixed);
   // A linked fixed service is no longer an automatic exclusion. The underlying
   // canonical identity, direct ownership and pending claims must still agree.
   const unresolved=a.issues.filter(x=>!['Linked fixed service requires review','Open upgrade worklist'].includes(x));
   if(unresolved.length)throw fail(409,'A selected account needs ownership review: '+unresolved.join('; ')+'. Nothing was transferred.');
   if(!a.lineIds.length||a.lineIds.some(i=>!knownStaff.has(a.directOwners.get(i)))||!knownStaff.has(a.canonicalOwner))throw fail(409,'Current line ownership cannot be verified. Nothing was transferred.');
   if(fixed.some(f=>!id(f.id)||!knownStaff.has(id(f.assigned_staff_id))))throw fail(409,'A linked fixed service has unverified ownership. Nothing was transferred.');
   for(const f of fixed){
    const fid=id(f.id);if(seenFixed.has(fid))throw fail(409,'Linked fixed service scope overlaps. Nothing was transferred.');
    seenFixed.add(fid);services.push({id:fid,account:clean(f.account_number),staffId:id(f.assigned_staff_id),staffName:knownStaff.get(id(f.assigned_staff_id))});
   }
   if(a.work.some(w=>!workHandover.verified(w)||id(w.recipient_staff_id)!==a.directOwners.get(id(w.client_id))))throw fail(409,'An open upgrade worklist has conflicting ownership or status. Nothing was transferred.');
   accounts.push({...a,fixed,target,selectedIds:a.lineIds,nextAssignments:a.lineIds.map(i=>[i,target]),nextCanonical:target,split:false});
  }
  if(g.lines.some(l=>!l.direct||!l.accountId||!knownStaff.has(l.staffId)))throw fail(409,'A selected customer has an unverified service. Nothing was transferred.');
  selected.push({id:seedId,name:g.name,lines:g.lines,fixed:services,otherLines:0,revision:g.revision,target,recipient:recipient.name});
 }
 const count=selected.reduce((n,g)=>n+g.lines.length,0),fixedCount=seenFixed.size;
 const movedLines=selected.reduce((n,g)=>n+g.lines.filter(l=>l.staffId!==g.target).length,0),movedFixed=selected.reduce((n,g)=>n+g.fixed.filter(f=>f.staffId!==g.target).length,0);
 if(count+fixedCount>MAX_LINES)throw fail(409,'Complete customer service count exceeds the safe batch limit. Select fewer customers.');
 const ordered=sortIds(ids).map(i=>[i,destinations.get(i)]),mode=mixed?'mixed':'complete';
 const fingerprint=digest({actor:id(actor.id),target,mode,ids:sortIds(ids),destinations:ordered,groups:selected.map(g=>[g.id,g.revision,g.lines.map(l=>l.id),g.fixed]),accounts:accounts.map(a=>[a.id,a.revision])});
 const recipients=staff.filter(s=>selected.some(g=>g.target===s.id)).map(s=>{const gs=selected.filter(g=>g.target===s.id);return {name:s.name,customers:gs.length,lines:gs.reduce((n,g)=>n+g.lines.length,0),fixedCount:gs.reduce((n,g)=>n+g.fixed.length,0)};});
 return {ids:sortIds(ids),mode,source:null,target,destinations:ordered,person:{name:'All current consultants'},recipient:recipient||{name:'the selected consultants'},recipients,groups:selected,accounts,count,fixedCount,movedLines,movedFixed,fingerprint};
}
async function persistComplete(c,actor,p){
 const handovers=new Map();
 for(const a of p.accounts){
  const target=a.target;
  const byOwner=new Map();
  for(const i of a.lineIds){const old=a.directOwners.get(i);if(old===target)continue;if(!byOwner.has(old))byOwner.set(old,[]);byOwner.get(old).push(i);}
  for(const [old,ids] of byOwner){
   const [changed]=await c.query('UPDATE client_assignments SET assigned_staff_id=?,assigned_by=?,assigned_at=NOW(),updated_at=NOW() WHERE is_active=1 AND client_id IN ('+marks(ids)+') AND assigned_staff_id=?',[target,id(actor.id),...ids,old]);
   if(Number(changed.affectedRows)!==ids.length)throw fail(409,'Assignment update count changed. Nothing was saved.');
   const handoverKey=old+':'+target;
   if(!handovers.has(handoverKey))handovers.set(handoverKey,{source:old,target,fingerprint:p.fingerprint,completeCustomer:true,accounts:[]});
   handovers.get(handoverKey).accounts.push({...a,selectedIds:ids});
  }
  if(a.canonicalOwner!==target){
   const [changed]=await c.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=? AND assigned_staff_id=?',[target,id(actor.id),a.id,a.canonicalOwner]);
   if(Number(changed.affectedRows)!==1)throw fail(409,'Account ownership changed. Nothing was saved.');
  }
  for(const f of a.fixed)if(id(f.assigned_staff_id)!==target){
   const [changed]=await c.execute('UPDATE fixed_accounts SET assigned_staff_id=?,updated_at=NOW() WHERE id=? AND assigned_staff_id=?',[target,id(f.id),id(f.assigned_staff_id)]);
   if(Number(changed.affectedRows)!==1)throw fail(409,'Fixed service ownership changed. Nothing was saved.');
  }
  const [proof]=await c.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN ('+marks(a.lineIds)+') ORDER BY client_id,id FOR UPDATE',a.lineIds);
  const [[account]]=await c.execute('SELECT assigned_staff_id FROM customer_accounts WHERE id=? FOR UPDATE',[a.id]);
  const fixedIds=sortIds(a.fixed.map(f=>id(f.id))),[fixedProof]=fixedIds.length?await c.query('SELECT id,assigned_staff_id FROM fixed_accounts WHERE id IN ('+marks(fixedIds)+') ORDER BY id FOR UPDATE',fixedIds):[[]];
  if(!same(lineScope.mapping(proof),a.nextAssignments)||id(account?.assigned_staff_id)!==target||!same(fixedProof.map(f=>[id(f.id),id(f.assigned_staff_id)]),fixedIds.map(i=>[i,target])))throw fail(409,'Complete service ownership verification failed. Nothing was saved.');
  if(!byOwner.size&&a.canonicalOwner===target&&a.fixed.every(f=>id(f.assigned_staff_id)===target))continue;
  const before={version:1,cohort:lineScope.COHORT,account_id:a.id,canonical_owner_id:a.canonicalOwner,line_assignments:lineScope.mapping(a.assignments),fixed_assignments:a.fixed.map(f=>[id(f.id),id(f.assigned_staff_id)]),client_ids:a.lineIds};
  const after={version:1,cohort:lineScope.COHORT,account_id:a.id,canonical_owner_id:target,line_assignments:a.nextAssignments,fixed_assignments:fixedIds.map(i=>[i,target]),client_ids:a.lineIds,staff_id:target,mode:'complete',split:false,batch:p.fingerprint};
  await c.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[id(actor.id),a.marker?lineScope.ACTION:'account_reassigned','customer_accounts',a.id,'Owner-confirmed complete customer portfolio allocation',JSON.stringify(before),JSON.stringify(after)]);
 }
 await workHandover.move(c,actor,[...handovers.values()]);
}
async function applyComplete(db,actor,pending,now=Date.now()){
 if(!pending||!['complete','mixed'].includes(pending.mode)||id(actor?.id)!==pending.actor||now>=pending.expires)throw fail(409,'Review expired. Reopen the page.');
 const c=await db.getConnection();let preflight=true;
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await c.beginTransaction();
  const targets=pending.mode==='mixed'?pending.destinations.map(p=>id(p[1])):[pending.target];
  const staffIds=sortIds(uniq([id(actor.id),...targets]));
  await c.query('SELECT id FROM staff_users WHERE id IN ('+marks(staffIds)+') ORDER BY id FOR UPDATE',staffIds);
  const p=completeSelection(await load(c,{complete:true}),actor,pending);
  if(p.fingerprint!==pending.fingerprint)throw fail(409,'Allocation or complete customer scope changed after review. No changes were saved.');
  preflight=false;await persistComplete(c,actor,p);await c.commit();
  return {customers:p.groups.length,lines:p.count,fixedCount:p.fixedCount,movedLines:p.movedLines,movedFixed:p.movedFixed,recipient:p.recipient.name,recipients:p.mode==='mixed'?p.recipients:undefined};
 }catch(e){await c.rollback();if(preflight&&(Number(e?.errno)===1969||e?.code==='ER_STATEMENT_TIMEOUT'))throw Object.assign(fail(503,'The database took too long to verify linked accounts. No transfer was saved.'),{retryablePreflight:true});throw e;}finally{c.release();}
}
module.exports={allowed,identity,inventory,list,selection,load,snapshot,apply,parseCohort,persistPlan,completeSelection,applyComplete,MAX_LINES,MAX_GROUPS};
