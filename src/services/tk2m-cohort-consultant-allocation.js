'use strict';
// The owner is the temporary holding portfolio, not a consultant.
// Scope is the immutable audited 712-line original batch. No surname matching.
const crypto=require('node:crypto'),svc=require('./tk2m-customer-package-allocation'),op=require('./tk2m-cohort-operational-reconciliation'),ownership=require('./customer-ownership-evidence');
const workHandover=require('./tk2m-cohort-worklist-handover');
const historical=require('./tk2m-cohort-activity-evidence');
const OWNER=1,CLOSE_AT=op.CLOSE_AT,id=ownership.id,norm=ownership.number,clean=v=>String(v??'').trim(),uniq=xs=>[...new Set(xs.filter(Boolean))],sort=xs=>[...xs].sort((a,b)=>a-b);
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const keyAccount=v=>id(v)?'a:'+id(v):'',keyRef=v=>norm(v)?'b:'+norm(v):'',keyLine=v=>id(v)?'l:'+id(v):'';
const accountKeys=r=>uniq([keyAccount(r.account_id),keyRef(r.account_number),keyRef(r.master_account_number)]);
const personKeys=r=>uniq([...accountKeys(r),svc.identity(r.id_number)?'p:'+svc.identity(r.id_number):'',clean(r.master_customer_key)?'m:'+clean(r.master_customer_key):'']);
function index(rows,keys){const m=new Map();for(const r of rows)for(const k of uniq(keys(r))){if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;}
const hit=(m,keys)=>[...new Set(keys.flatMap(k=>m.get(k)||[]))];
async function bounded(c,sql,limit,params=[]){const [r]=await c.query('SET STATEMENT max_statement_time=4 FOR '+sql+' LIMIT '+(limit+1),params);if(!Array.isArray(r)||r.length>limit)throw fail(503,'Complete consultant evidence is unavailable. No transfer is allowed.');return r;}
async function load(c){
 const d=await op.load(c);
 const history=await bounded(c,"SELECT i.id,i.client_id,i.worklist_id,i.status,i.revision,i.updated_at,w.recipient_staff_id,w.task_id,t.assigned_to task_recipient,t.status task_status FROM tk2m_upgrade_worklist_items i LEFT JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id LEFT JOIN staff_tasks t ON t.id=w.task_id WHERE i.client_id IN (?) AND i.status IN ('upgraded','declined') ORDER BY i.id",20000,[d.cohort.ids]);
 const tasks=await bounded(c,"SELECT id,related_client_id,assigned_to,status,type,title FROM staff_tasks WHERE related_client_id IN (?) AND type='task' AND status IN ('unread','seen','in_progress') ORDER BY id",20000,[d.cohort.ids]);
 const activity=await historical.load(c,d);
 return {...d,history,tasks,activity};
}
async function snapshot(db,fn){const c=await db.getConnection();try{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');return await fn(await load(c));}finally{try{await c.rollback();}finally{c.release();}}}
function plan(d,actor){
 if(!svc.allowed(actor,d.staff))throw fail(403,'Only authorised owners may reconcile this batch.');
 if(!Array.isArray(d.history)||!Array.isArray(d.tasks)||!Array.isArray(d.workEvidence)||!Array.isArray(d.outside))throw fail(503,'Consultant evidence is unavailable.');
 const inv=svc.inventory(d),cohort=new Set(d.cohort.ids),names=new Map(inv.staff.map(s=>[s.id,s.name]));
 if(JSON.stringify(sort(d.outside.map(r=>id(r.id))))!==JSON.stringify(sort(d.externalLinks.map(r=>id(r.id))))||d.outside.some(r=>!id(r.id)||cohort.has(id(r.id))))throw fail(503,'Outside identity evidence is inconsistent.');
 const consultants=new Set(d.staff.filter(s=>['staff','manager'].includes(s.role)&&names.has(id(s.id))).map(s=>id(s.id)));
 const owners=new Set(d.staff.filter(s=>s.role==='owner'&&names.has(id(s.id))).map(s=>id(s.id)));
 const historyProof=historical.collect(d,consultants);
 const all=[...d.rows,...d.outside],outsideIndex=index(d.outside,personKeys),accountIndex=index(d.accounts,a=>[keyAccount(a.id),keyRef(a.account_number),keyRef(a.account_number_normalised)]),lineIndex=index(all,accountKeys),assignmentIndex=index(d.assignments,a=>[keyLine(a.client_id),keyRef(a.account_number)]);
 const fixedIndex=index(d.fixed,a=>[keyAccount(a.account_id),keyRef(a.account_number),keyRef(a.account_number_normalised),keyRef(a.linked_mobile_account_number),keyLine(a.linked_client_id)]);
 const claimIndex=index(d.claims,a=>[keyLine(a.client_id),a.request_type==='claim_account'?keyAccount(a.record_id):'',keyRef(a.account_number)]);
 const workIndex=index([...d.workEvidence,...d.history],w=>[keyLine(w.client_id)]),taskIndex=index(d.tasks,t=>[keyLine(t.related_client_id)]);
 const marks=new Set((d.markers||[]).map(x=>id(x.entity_id)));
 const totals={allocated:0,ready:0,unmatched:0,conflict:0,handover:0,unverified:0},rows=[],eligible=[],decisions=[],lists=new Map();
 const name=x=>names.get(id(x))||'Unknown/inactive staff';
 function actual(g,l){if(!lists.has(l.staffId))lists.set(l.staffId,{staffId:l.staffId,staff:name(l.staffId),lines:[]});lists.get(l.staffId).lines.push({group:g.id,customer:g.name,phone:l.phone,package:l.package,account:l.account});}
 function outsideProof(related,people,aa){
  if(!related.length)return {targets:[],revision:[]};
  if(people.length!==1||aa.some(a=>!a.clients.some(r=>svc.identity(r.id_number)===people[0]))||related.some(r=>!id(r.account_id)||clean(r.customer_type)!=='individual'||(clean(r.id_number)&&svc.identity(r.id_number)!==people[0])))return null;
  const result=[];
  for(const aId of uniq(related.map(r=>id(r.account_id)))){
   const found=d.accounts.filter(a=>id(a.id)===aId);if(found.length!==1||marks.has(aId))return null;
   const a=found[0],ak=uniq([keyAccount(aId),keyRef(a.account_number),keyRef(a.account_number_normalised)]),rr=hit(lineIndex,ak);
   if(!rr.length||rr.some(r=>cohort.has(id(r.id))||id(r.account_id)!==aId||clean(r.customer_type)!=='individual'||clean(r.lifecycle_status)!=='client'||clean(r.line_status)==='cancelled'||/conflict/i.test(clean(r.master_link_state))||clean(r.id_number)&&svc.identity(r.id_number)!==people[0])||!rr.some(r=>svc.identity(r.id_number)===people[0]))return null;
   const k=uniq([...ak,...rr.flatMap(r=>[...accountKeys(r),keyLine(r.id)])]),accounts=hit(accountIndex,k),assignments=hit(assignmentIndex,k),fixedAccounts=hit(fixedIndex,k),pendingClaims=hit(claimIndex,k);
   if(pendingClaims.length||fixedAccounts.some(ownership.activeFixed)||rr.some(r=>norm(r.master_account_number)&&norm(r.master_account_number)!==norm(a.account_number)))return null;
   const input={clients:rr,accounts,assignments,fixedAccounts,pendingClaims,accountNumber:a.account_number},e=ownership.inspect(input),target=id(a.assigned_staff_id);
   if(!e.verified||e.disputed||e.incomplete||e.owners.length!==1||e.owners[0].id!==target||!names.has(target)||assignments.length!==rr.length||rr.some(r=>assignments.filter(x=>id(x.client_id)===id(r.id)&&id(x.assigned_staff_id)===target).length!==1))return null;
   result.push({target,revision:hash([ownership.revision(input),rr.map(r=>[id(r.id),svc.identity(r.id_number),clean(r.master_link_state),norm(r.master_account_number)])])});
  }
  return {targets:uniq(result.map(r=>r.target)),revision:result.map(r=>r.revision)};
 }
 for(const g of inv.groups){
  const source=g.lines.filter(l=>l.staffId===OWNER),n=source.length,aa=[...g.byAccount.values()];
  const disputed=[];
  for(const l of g.lines.filter(l=>l.staffId!==OWNER)){
   const a=g.byAccount.get(l.accountId);
   const verified=l.direct&&consultants.has(l.staffId)&&a?.evidence.verified&&!g.reasons.length&&!a.issues.some(x=>!['Linked fixed service requires review','Pending ownership request','Open upgrade worklist'].includes(x));
   if(verified){totals.allocated++;actual(g,l);}
   else{totals.unverified++;disputed.push({kind:'Recorded owner',staff:name(l.staffId),reference:'Line ending '+clean(l.phone).slice(-4),administrative:owners.has(l.staffId)});}
  }
  if(disputed.length)rows.push({id:g.id,name:g.name,lines:disputed.length,evidence:disputed,target:null,targetName:null,choices:[],kind:'unverified',reason:'Current non-holding assignment requires verification. It has not been changed.'});
  if(!n)continue;
  const evidence=[],targets=new Set(),problems=[];
  for(const a of aa){
   evidence.push({kind:'Canonical account',staff:name(a.canonicalOwner),reference:'Account '+(a.account?.account_number||'unverified'),administrative:owners.has(a.canonicalOwner)});
   for(const l of a.clients)for(const x of a.assignments.filter(x=>id(x.client_id)===id(l.id)))evidence.push({kind:'Direct line assignment',staff:name(x.assigned_staff_id),reference:'Line ending '+clean(l.cell_number).slice(-4),administrative:owners.has(id(x.assigned_staff_id))});
  }
  function add(kind,target,reference){const t=id(target);evidence.push({kind,staff:name(t),reference,administrative:owners.has(t)});if(consultants.has(t))targets.add(t);else if(!owners.has(t))problems.push(kind+' has no verified active consultant');}
  const report={id:g.id,name:g.name,lines:n,evidence,target:null,targetName:null,choices:[]};
  const finish=(kind,reason)=>{totals[kind]+=n;rows.push({...report,kind,reason});};
  // Explicit later allocation is never silently reversed, even if a
  // historical worklist still mentions somebody else.
  if(aa.some(a=>a.marker)||g.lines.length!==n){finish('conflict','Existing consultant split or other owner needs a management decision.');continue;}
  const issues=uniq(aa.flatMap(a=>a.issues)).filter(x=>!['Ownership not complete and consistent','Linked fixed service requires review','Pending ownership request','Open upgrade worklist'].includes(x));
  if(g.reasons.length||issues.length||aa.some(a=>!a.account||!a.evidence.verified||a.evidence.issues.length||a.canonicalOwner!==OWNER||a.assignments.length!==a.lineIds.length||a.lineIds.some(i=>a.directOwners.get(i)!==OWNER))||source.some(l=>!l.direct)||n>svc.MAX_LINES){for(const reason of [...g.reasons,...issues])evidence.push({kind:'Verification',staff:'',reference:reason});finish('conflict','Canonical account, identity or exact ownership evidence needs verification.');continue;}
  const rr=aa.flatMap(a=>a.clients),people=uniq(rr.map(r=>svc.identity(r.id_number)));
  if(aa.length>1&&(people.length!==1||aa.some(a=>!a.clients.some(r=>svc.identity(r.id_number)===people[0]))||rr.some(r=>clean(r.id_number)&&svc.identity(r.id_number)!==people[0]))){finish('conflict','Cross-account identity needs verification.');continue;}
  const lineIds=source.map(l=>l.id),openIds=new Set(aa.flatMap(a=>a.work.map(w=>id(w.id)))),work=hit(workIndex,lineIds.map(keyLine)),claims=uniq(aa.flatMap(a=>a.pendingClaims)),fixed=uniq(aa.flatMap(a=>a.fixedAccounts.filter(ownership.activeFixed))),tasks=hit(taskIndex,lineIds.map(keyLine));
  const open=work.filter(w=>!['upgraded','declined'].includes(w.status)),fullOpen=aa.flatMap(a=>a.work);
  if(JSON.stringify(sort(open.map(w=>id(w.id))))!==JSON.stringify(sort([...openIds])))throw fail(503,'Open worklist scope changed.');
  for(const w of work){
   add(['upgraded','declined'].includes(w.status)?'Previous upgrade worklist':'Outstanding upgrade worklist',w.recipient_staff_id,'Worklist #'+id(w.worklist_id)+' · '+w.status);
   if(!id(w.worklist_id)||!id(w.task_id)||id(w.recipient_staff_id)!==id(w.task_recipient)||!['pending','contacted','no_answer','follow_up','upgraded','declined'].includes(w.status)||(!['upgraded','declined'].includes(w.status)&&!['unread','seen','in_progress'].includes(w.task_status))||w.task_status==='cancelled')problems.push('Worklist recipient or task is not verified');
  }
  for(const t of tasks)add('Assigned customer task',t.assigned_to,'Task #'+id(t.id));
  for(const r of claims){add('Pending ownership request',r.requested_by,'Request #'+id(r.id));if(!aa.some(a=>op.validClaim(r,a)))problems.push('Claim scope is not verified');}
  for(const f of fixed){add('Linked service',f.assigned_staff_id,'Service #'+id(f.id));}
  const activity=lineIds.flatMap(cid=>historyProof.byLine.get(cid)||[]).sort((a,b)=>a.clientId-b.clientId||a.kind.localeCompare(b.kind)||a.event-b.event||a.staffId-b.staffId);
  for(const e of activity)add(historical.LABELS[e.kind],e.staffId,e.reference+' · '+new Date(e.at).toISOString().slice(0,10));
  const related=hit(outsideIndex,rr.flatMap(personKeys)),seen=new Set(related),seenKeys=new Set(rr.flatMap(personKeys));
  for(let i=0;i<related.length;i++)for(const k of personKeys(related[i])){if(seenKeys.has(k))continue;seenKeys.add(k);for(const r of outsideIndex.get(k)||[])if(!seen.has(r)){seen.add(r);related.push(r);}}
  const outside=outsideProof(related,people,aa);
  if(!outside)problems.push('Potential other CRM portfolio cannot be verified');
  else for(const t of outside.targets)add('Existing verified CRM portfolio',t,'Exact personal identity and canonical ownership');
  if(problems.length){for(const reason of uniq(problems))evidence.push({kind:'Verification',staff:'',reference:reason});finish('conflict','Recorded consultant evidence requires verification.');continue;}
  if(!targets.size){
   if(fullOpen.some(w=>!workHandover.safe(w))){finish('conflict','No consultant relationship found, but the owner-held upgrade work requires verification before it can follow an allocation.');continue;}
   finish('unmatched','No verified non-owner consultant relationship. Owner-held work is not a consultant allocation.');continue;
  }
  if(!op.originalUntouched(d,g)){finish('conflict','A later decision or assignment cannot be safely overridden.');continue;}
  const makeEntry=(target,kind)=>{
   const revision=hash([id(actor.id),g.revision,target,kind,work,tasks,claims,fixed,outside.revision,activity,rr.map(r=>d.histories[id(r.id)])]);
   const p={ids:[g.id],source:OWNER,target,mode:'whole',count:n,groups:[{id:g.id,name:g.name,lines:source,otherLines:0}],accounts:aa.map(a=>({...a,selectedIds:a.lineIds,nextAssignments:a.lineIds.map(i=>[i,target]),nextCanonical:target,split:false})),fingerprint:revision,conflictDecision:kind==='decision'};
   return {id:g.id,target,revision,plan:p,claims,kind};
  };
  if(targets.size>1){
   // A verified owner decision may resolve competing staff evidence. It may
   // not silently move a fixed contract or alter unrelated account records.
   for(const target of [...targets].sort((a,b)=>a-b)){
    if(fixed.some(f=>id(f.assigned_staff_id)!==target)||fullOpen.some(w=>id(w.recipient_staff_id)!==target&&!workHandover.verified(w))||aa.some(a=>a.evidence.owners.some(o=>o.id!==OWNER&&o.id!==target)))continue;
    const entry=makeEntry(target,'decision');decisions.push(entry);
    report.choices.push({id:target,name:name(target),handover:fullOpen.filter(w=>id(w.recipient_staff_id)!==target).length,reject:claims.filter(c=>id(c.requested_by)!==target).length});
   }
   finish('conflict','Different consultants have recorded relationships. Gerda decides which consultant receives these lines.');continue;
  }
  const target=[...targets][0];report.target=target;report.targetName=name(target);
  // Fixed-service ownership cannot be overwritten; a neutral owner-held
  // fixed service is not a consultant link and needs controlled handover.
  if(fixed.some(f=>id(f.assigned_staff_id)!==target)||claims.some(r=>id(r.requested_by)!==target)||fullOpen.some(w=>id(w.recipient_staff_id)!==target&&!workHandover.safe(w))){
   finish('handover','Verified consultant found, but an unverified worklist or a linked service/claim requires a management decision. No service or unrelated work will be changed.');continue;
  }
  if(aa.some(a=>a.evidence.owners.some(o=>o.id!==OWNER&&o.id!==target))){finish('conflict','Canonical or linked-service ownership differs.');continue;}
  eligible.push(makeEntry(target,'auto'));finish('ready','All verified consultant relationships agree.');
 }
 const active=inv.groups.reduce((n,g)=>n+g.lines.length,0);
 if(Object.values(totals).reduce((n,x)=>n+x,0)!==active)throw fail(503,'Allocation totals do not agree.');
 const batch=[];let batchLines=0;
 for(const e of eligible.sort((a,b)=>a.id-b.id)){if(batch.length>=svc.MAX_GROUPS||batchLines+e.plan.count>svc.MAX_LINES)continue;batch.push(e);batchLines+=e.plan.count;}
 const recipients=uniq(batch.map(e=>e.target)).map(t=>({name:name(t),groups:batch.filter(e=>e.target===t).length,lines:batch.filter(e=>e.target===t).reduce((n,e)=>n+e.plan.count,0)}));
 const allocated=[...lists.values()].sort((a,b)=>a.staff.localeCompare(b.staff));
 for(const r of allocated){r.lines.sort((a,b)=>a.customer.localeCompare(b.customer)||a.phone.localeCompare(b.phone));r.customers=uniq(r.lines.map(l=>l.group)).length;}
 return {original:d.cohort.ids.length,active,totals,rows,allocated,batch,batchLines,recipients,decisions,historicalCoverage:historyProof.stats,fingerprint:hash([id(actor.id),batch.map(e=>[e.id,e.revision])])};
}
async function apply(db,actor,pending,now=Date.now()){
 if(now>=CLOSE_AT||!pending||id(actor?.id)!==pending.actor||now>=pending.expires)throw fail(409,'Allocation review expired. Reopen the page.');
 const c=await db.getConnection();
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await c.beginTransaction();await c.query('SELECT id FROM staff_users ORDER BY id FOR UPDATE');
  const p=plan(await load(c),actor);
  let entries,recipientSummary;
  if(pending.kind==='decision'){
   const entry=p.decisions.find(e=>e.id===pending.group&&e.target===pending.target);
   if(!entry||entry.revision!==pending.fingerprint||typeof pending.reason!=='string'||!pending.reason.trim()||pending.reason.length>500)throw fail(409,'Conflict evidence changed or decision reason is missing. Nothing was transferred.');
   entries=[{...entry,reason:pending.reason.trim()}];recipientSummary=[{name:p.rows.find(r=>r.id===entry.id)?.choices.find(c=>c.id===entry.target)?.name,groups:1,lines:entry.plan.count}];
  }else{
   if(!p.batchLines||p.fingerprint!==pending.fingerprint)throw fail(409,'Consultant evidence changed after review. Nothing was transferred.');
   entries=p.batch;recipientSummary=p.recipients;
  }
  for(const entry of entries){await svc.persistPlan(c,actor,entry.plan,{kind:entry.kind==='decision'?'owner-resolved-consultant-conflict':'owner-authorised-consultant-relationship',review:entry.revision,...(entry.kind==='decision'?{reason:entry.reason}:{})},{deferHandover:true});await op.closeClaims(c,actor,entry);}
  const handedOver=await workHandover.move(c,actor,entries.map(e=>e.plan));
  await c.commit();return {groups:entries.length,lines:entries.reduce((n,e)=>n+e.plan.count,0),recipients:recipientSummary,handedOver};
 }catch(e){await c.rollback();throw e;}finally{c.release();}
}
module.exports={CLOSE_AT,load,snapshot,plan,apply};
