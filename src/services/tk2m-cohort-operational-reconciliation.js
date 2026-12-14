'use strict';
// Temporary original-batch operational reconciliation. Only Gerda's untouched
// original mobile lines may move. No customer/contract/fixed/worklist edits.
const crypto=require('node:crypto'),svc=require('./tk2m-customer-package-allocation'),prior=require('./tk2m-original-cohort-reconciliation'),ownership=require('./customer-ownership-evidence'),{decodeProposal}=require('./approval-proposal');
const SOURCE=1,CLOSE_AT=prior.CLOSE_AT;
const id=ownership.id,norm=ownership.number,clean=v=>String(v??'').trim(),unique=xs=>[...new Set(xs.filter(Boolean))],sort=xs=>[...xs].sort((a,b)=>a-b);
const stamp=v=>v==null?'':v instanceof Date?v.toISOString():String(v);
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const keys=r=>unique([id(r.account_id)&&'a:'+id(r.account_id),norm(r.account_number)&&'b:'+norm(r.account_number),norm(r.master_account_number)&&'b:'+norm(r.master_account_number),svc.identity(r.id_number)&&'p:'+svc.identity(r.id_number),clean(r.master_customer_key)&&'m:'+clean(r.master_customer_key)]);
const allowedWork=new Set(['pending','contacted','no_answer','follow_up']);
const pendingStatus=new Set(['pending_manager','pending_owner']);
async function bounded(c,sql,limit,params=[]){
 const [r]=await c.query('SET STATEMENT max_statement_time=4 FOR '+sql+' LIMIT '+(limit+1),params);
 if(!Array.isArray(r)||r.length>limit)throw fail(503,'Complete operational evidence is unavailable. No transfer is allowed.');
 return r;
}
async function load(c){
 const d=await prior.load(c);
 const work=await bounded(c,"SELECT i.id,i.client_id,i.worklist_id,i.status,i.revision,i.updated_at,w.recipient_staff_id,w.task_id,t.assigned_to task_recipient,t.status task_status FROM tk2m_upgrade_worklist_items i LEFT JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id LEFT JOIN staff_tasks t ON t.id=w.task_id WHERE i.status NOT IN ('upgraded','declined') ORDER BY i.id",20000);
 const claims=await bounded(c,"SELECT id,request_type,record_id,client_id,account_number,status,requested_by,proposed_data_json,updated_at FROM data_change_requests WHERE request_type IN ('claim_client','claim_account') AND status IN ('pending_manager','pending_owner') ORDER BY id",10000);
 if(JSON.stringify(sort(work.map(r=>id(r.id))))!==JSON.stringify(sort(d.open.map(r=>id(r.id))))||JSON.stringify(sort(claims.map(r=>id(r.id))))!==JSON.stringify(sort(d.claims.map(r=>id(r.id)))))throw fail(503,'Operational work or claim evidence changed. No transfer is allowed.');
 return {...d,workEvidence:work,claims};
}
async function snapshot(db,fn){
 const c=await db.getConnection();
 try{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');return await fn(await load(c));}
 finally{try{await c.rollback();}finally{c.release();}}
}
function originalUntouched(d,g){
 for(const a of g.byAccount.values()){
  if(a.marker||!a.account||!a.assignments.length)return false;
  for(const l of a.clients){
   const h=d.histories[id(l.id)],rows=a.assignments.filter(x=>id(x.client_id)===id(l.id));
   if(!h||!h.accounts.includes(a.id)||rows.length!==1||id(rows[0].assigned_staff_id)!==SOURCE)return false;
   const at=new Date(h.at).getTime(),updated=new Date(rows[0].updated_at).getTime(),confirmed=new Date(a.account.assignment_confirmed_at).getTime();
   if(!h.at||!rows[0].updated_at||!a.account.assignment_confirmed_at||![at,updated,confirmed].every(Number.isFinite)||updated>at||confirmed>at||d.decisions.some(x=>id(x.entity_id)===a.id&&id(x.id)>h.auditId))return false;
  }
 }
 return true;
}
function validClaim(r,a){
 const p=decodeProposal(r.proposed_data_json),ids=new Set(a.lineIds),account=norm(a.account.account_number);
 const anchor=r.request_type==='claim_account'?id(r.record_id)===a.id:r.request_type==='claim_client'&&ids.has(id(r.client_id||r.record_id));
 if(!p||!anchor||!pendingStatus.has(r.status)||!id(r.requested_by))return false;
 if(r.client_id&&!ids.has(id(r.client_id))||r.account_number&&norm(r.account_number)!==account)return false;
 if(p.account_id&&id(p.account_id)!==a.id||p.account_number&&norm(p.account_number)!==account||p.client_id&&!ids.has(id(p.client_id)))return false;
 if(p.claimant_id&&id(p.claimant_id)!==id(r.requested_by)||p.assigned_staff_id&&id(p.assigned_staff_id)!==id(r.requested_by))return false;
 if(p.linked_client_ids!=null&&(!Array.isArray(p.linked_client_ids)||!p.linked_client_ids.length||p.linked_client_ids.some(x=>!ids.has(id(x)))))return false;
 return true;
}
const bucketLabels={allocated:'Already allocated elsewhere',unverified:'No verified direct owner',free:'Ordinary allocation — no operational block',auto:'Safe upgrade-worklist allocation',approval:'Awaiting owner approval',conflict:'Competing or incomplete consultant evidence',discrepancy:'Customer/account verification required',changed:'Previously changed or deliberately split',same:'Worklist/linked service already with Gerda'};
function plan(d,actor){
 if(!svc.allowed(actor,d.staff))throw fail(403,'Only authorised owners may reconcile this batch.');
 if(!Array.isArray(d.workEvidence)||!Array.isArray(d.outside)||!d.histories||!Array.isArray(d.decisions))throw fail(503,'Operational evidence unavailable.');
 const inv=svc.inventory(d),names=new Map(inv.staff.map(s=>[s.id,s.name])),cohort=new Set(d.cohort.ids);
 if(d.outside.some(r=>!id(r.id)||cohort.has(id(r.id)))||JSON.stringify(sort(d.outside.map(r=>id(r.id))))!==JSON.stringify(sort(d.externalLinks.map(r=>id(r.id)))))throw fail(503,'Outside account evidence is inconsistent.');
 const outsideIndex=new Map();
 for(const r of d.outside)for(const k of keys(r)){if(!outsideIndex.has(k))outsideIndex.set(k,[]);outsideIndex.get(k).push(r);}
 const workIndex=new Map();
 for(const w of d.workEvidence){if(!workIndex.has(id(w.client_id)))workIndex.set(id(w.client_id),[]);workIndex.get(id(w.client_id)).push(w);}
 const buckets=Object.fromEntries(Object.entries(bucketLabels).map(([k,label])=>[k,{label,groups:0,lines:0}]));
 const rows=[],automatic=[],approvals=[];
 const staffName=x=>names.get(id(x))||'Unassigned or inactive';
 function count(k,n){buckets[k].groups++;buckets[k].lines+=n;}
 for(const g of inv.groups){
  const source=g.lines.filter(l=>l.staffId===SOURCE),n=source.length,others=g.lines.length-n;
  const allocated=g.lines.filter(l=>l.staffId!==SOURCE&&l.direct&&names.has(l.staffId)).length;
  if(allocated)count('allocated',allocated);
  if(others>allocated)count('unverified',others-allocated);
  if(!n)continue;
  const aa=[...g.byAccount.values()],accountIssues=unique(aa.flatMap(a=>a.issues)),work=aa.flatMap(a=>a.lineIds.flatMap(i=>workIndex.get(i)||[])),claims=unique(aa.flatMap(a=>a.pendingClaims)),fixed=unique(aa.flatMap(a=>a.fixedAccounts.filter(ownership.activeFixed)));
  const evidence=[];
  for(const a of aa){
   evidence.push({source:'Main account',staff:staffName(a.canonicalOwner),reference:'Account '+(a.account?.account_number||'not verified')});
   for(const l of a.clients){for(const x of a.assignments.filter(x=>id(x.client_id)===id(l.id)))evidence.push({source:'Mobile line',staff:staffName(x.assigned_staff_id),reference:'Line ending '+clean(l.cell_number).slice(-4)});}
  }
  for(const w of work)evidence.push({source:'Upgrade worklist',staff:staffName(w.recipient_staff_id),reference:'Worklist #'+(id(w.worklist_id)||'?')+' · '+w.status});
  for(const c of claims)evidence.push({source:'Pending ownership request',staff:staffName(c.requested_by),reference:'Request #'+id(c.id)+' · '+c.status});
  for(const f of fixed)evidence.push({source:'Linked fixed service',staff:staffName(f.assigned_staff_id),reference:'Service #'+id(f.id)});
  const report={id:g.id,name:g.name,lines:n,otherLines:others,evidence,reasons:unique([...g.reasons,...accountIssues]),target:null,targetName:null};
  const finish=(k,reason)=>{count(k,n);rows.push({...report,kind:k,reason});};
  if(aa.some(a=>a.marker)){finish('changed','A deliberate or subsequent allocation must not be overridden.');continue;}
  if(others){finish('conflict','Other line ownership exists or is unverified. Preserve those lines and review the evidence.');continue;}
  // Separate actual identity/link errors from consultant disagreement.
  const structural=accountIssues.filter(x=>!['Ownership not complete and consistent','Linked fixed service requires review','Pending ownership request','Open upgrade worklist'].includes(x));
  if(g.reasons.length||structural.length||aa.some(a=>!a.account||!a.evidence.verified||a.evidence.issues.length)||source.some(l=>!l.direct)||n>svc.MAX_LINES){finish('discrepancy','Correct the account, customer identity or exact assignment evidence before allocating.');continue;}
  if(!work.length&&!claims.length&&!fixed.length&&!accountIssues.length){finish('free','Use the normal customer allocation controls.');continue;}
  if(aa.some(a=>a.canonicalOwner!==SOURCE)){finish('conflict','Main-account and mobile-line owners disagree.');continue;}
  if(!originalUntouched(d,g)){finish('changed','Original assignment history has changed or cannot be verified.');continue;}
  const actualRows=aa.flatMap(a=>a.clients);
  // Multiple canonical accounts may only be moved as one person when every
  // account has the same exact validated personal ID. A single verified
  // canonical account does not need a surname or personal-ID guess.
  const people=unique(actualRows.map(r=>svc.identity(r.id_number)));
  if(unique(actualRows.map(r=>clean(r.id_number).replace(/[\s-]/g,''))).length>1&&actualRows.some(r=>clean(r.id_number)&&!svc.identity(r.id_number))){finish('discrepancy','Conflicting or invalid personal identity values need verification.');continue;}
  if(aa.length>1&&(people.length!==1||aa.some(a=>!a.clients.some(r=>svc.identity(r.id_number)===people[0]))||actualRows.some(r=>clean(r.id_number)&&svc.identity(r.id_number)!==people[0]))){finish('discrepancy','Cross-account personal identity needs verification.');continue;}
  const external=unique(actualRows.flatMap(r=>keys(r).flatMap(k=>outsideIndex.get(k)||[])));
  const seenOutside=new Set(external),seenKeys=new Set(actualRows.flatMap(keys));
  for(let i=0;i<external.length;i++)for(const k of keys(external[i])){if(seenKeys.has(k))continue;seenKeys.add(k);for(const r of outsideIndex.get(k)||[])if(!seenOutside.has(r)){seenOutside.add(r);external.push(r);}}
  // Do not infer approval across a second portfolio or inadvertently transfer
  // an outside account. Present that relationship for a management decision.
  if(external.length){
   const outsideOwners=unique(external.flatMap(r=>[...d.assignments.filter(a=>id(a.client_id)===id(r.id)).map(a=>id(a.assigned_staff_id)),...d.accounts.filter(a=>id(a.id)===id(r.account_id)).map(a=>id(a.assigned_staff_id))]));
   for(const target of outsideOwners)evidence.push({source:'Related CRM portfolio',staff:staffName(target),reference:'Potential matching identity — confirm in the CRM'});
   finish('conflict','Another CRM portfolio matches this customer; compare its owner before deciding.');continue;
  }
  if(aa.some(a=>a.canonicalOwner!==SOURCE||a.assignments.length!==a.lineIds.length||a.lineIds.some(i=>a.directOwners.get(i)!==SOURCE))){finish('conflict','Main-account and mobile-line owners disagree.');continue;}
  if(aa.some(a=>a.work.length!==a.lineIds.reduce((sum,i)=>sum+(workIndex.get(i)||[]).length,0))||work.some(w=>!allowedWork.has(w.status)||!id(w.worklist_id)||!id(w.task_id)||!names.has(id(w.recipient_staff_id))||id(w.task_recipient)!==id(w.recipient_staff_id)||!['unread','seen','in_progress'].includes(w.task_status))){finish('conflict','An outstanding worklist has missing or inconsistent recipient/task evidence.');continue;}
  if(aa.some(a=>a.pendingClaims.some(c=>!validClaim(c,a)))||fixed.some(f=>!names.has(id(f.assigned_staff_id)))||claims.some(c=>!names.has(id(c.requested_by)))){finish('discrepancy','The claimant or linked-service owner/relationship could not be verified.');continue;}
  const targets=unique([...work.map(w=>id(w.recipient_staff_id)),...claims.map(c=>id(c.requested_by)),...fixed.map(f=>id(f.assigned_staff_id))]);
  if(targets.length!==1){finish('conflict','Different worklists, requests or linked services point to different consultants.');continue;}
  const target=targets[0];
  if(target===SOURCE){finish('same','The verified operational responsibility is already with Gerda. No automatic transfer is necessary.');continue;}
  // The fixed service remains unchanged; after moving all mobile lines its
  // existing owner must match the canonical account and every line.
  if(aa.some(a=>a.evidence.owners.some(o=>o.id!==SOURCE&&o.id!==target)||a.fixedAccounts.filter(ownership.activeFixed).some(f=>id(f.assigned_staff_id)!==target))){finish('conflict','Existing account or service owners disagree with the proposed consultant.');continue;}
  const mode=claims.length||fixed.length?'approval':'auto';
  const p={ids:[g.id],source:SOURCE,target,mode:'whole',count:n,groups:[{id:g.id,name:g.name,lines:source,otherLines:0}],accounts:aa.map(a=>({...a,selectedIds:a.lineIds,nextAssignments:a.lineIds.map(i=>[i,target]),nextCanonical:target,split:false}))};
  const revision=hash([id(actor.id),g.revision,target,mode,work.map(w=>[id(w.id),id(w.worklist_id),id(w.recipient_staff_id),id(w.task_id),w.status,w.revision,stamp(w.updated_at),id(w.task_recipient),w.task_status]),claims.map(c=>[id(c.id),id(c.requested_by),c.status,stamp(c.updated_at),c.proposed_data_json]),fixed.map(f=>[id(f.id),id(f.assigned_staff_id),f.account_status]),actualRows.map(r=>d.histories[id(r.id)])]);
  p.fingerprint=revision;
  const entry={id:g.id,target,revision,plan:p,claims,kind:mode};
  report.target=target;report.targetName=staffName(target);report.revision=revision;
  if(mode==='auto'){automatic.push(entry);finish('auto','All open upgrade work is assigned to the same verified consultant.');}
  else{approvals.push(entry);finish('approval','Pending ownership request or linked service recommends this consultant. Owner approval required.');}
 }
 const active=inv.groups.reduce((n,g)=>n+g.lines.length,0);
 if(Object.values(buckets).reduce((n,b)=>n+b.lines,0)!==active)throw fail(503,'Operational reconciliation counts do not agree.');
 automatic.sort((a,b)=>a.id-b.id);approvals.sort((a,b)=>a.id-b.id);
 const batch=[];let batchLines=0;
 for(const e of automatic){if(batch.length>=svc.MAX_GROUPS||batchLines+e.plan.count>svc.MAX_LINES)continue;batch.push(e);batchLines+=e.plan.count;}
 const summary=unique(batch.map(e=>e.target)).map(t=>({name:staffName(t),groups:batch.filter(e=>e.target===t).length,lines:batch.filter(e=>e.target===t).reduce((n,e)=>n+e.plan.count,0)}));
 const fingerprint=hash([id(actor.id),batch.map(e=>[e.id,e.revision])]);
 return {original:d.cohort.ids.length,active,buckets,rows,automatic,approvals,batch,batchLines,summary,fingerprint};
}
const marks=xs=>xs.map(()=>'?').join(',');
// Finalise only the exact pending requests approved in this transaction, and
// complete only exact system-generated claim notifications. No upgrade task,
// external claim, or fixed-service record is touched.
async function closeClaims(c,actor,entry){
 if(!entry.claims.length)return;
 const p=entry.plan,ids=entry.claims.map(r=>id(r.id)),lineIds=p.accounts.flatMap(a=>a.lineIds),decision=entry.kind==='decision',comment=decision?'Owner resolved original-cohort competing consultant evidence: '+String(entry.reason||'').slice(0,500):'Owner approved original Johnny–Gerda cohort allocation to the verified requesting consultant.';
 if(decision&&!String(entry.reason||'').trim())throw fail(400,'A conflict decision reason is required.');
 for(const r of entry.claims){
  const proposal=decodeProposal(r.proposed_data_json),outcome=id(r.requested_by)===p.target?'applied':'rejected';
  if(outcome==='rejected'&&!decision)throw fail(409,'A competing claim requires an explicit owner decision.');
  const result={cohort:'johnny-gerda-2026-12-12',staff_id:p.target,reviewed_by:id(actor.id),client_ids:lineIds,revision:entry.revision,outcome};
  const [changed]=await c.execute("UPDATE data_change_requests SET status=?,reviewed_by=?,reviewed_at=NOW(),review_comment=?,applied_at=CASE WHEN ?='applied' THEN COALESCE(applied_at,NOW()) ELSE applied_at END,proposed_data_json=? WHERE id=? AND requested_by=? AND status=?",[outcome,id(actor.id),comment,outcome,JSON.stringify({...proposal,management_ownership_resolution:result}),id(r.id),id(r.requested_by),r.status]);
  if(changed.affectedRows!==1)throw fail(409,'Pending request changed. Nothing was transferred.');
  await c.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[id(actor.id),outcome==='applied'?'cohort_claim_approved':'cohort_claim_rejected','data_change_requests',id(r.id),comment,JSON.stringify({status:r.status,requested_by:id(r.requested_by)}),JSON.stringify({...result,status:outcome})]);
 }
 const [tasks]=await c.query("SELECT id,title,message,status FROM staff_tasks WHERE type='notification' AND title IN ('Client ownership conflict','Client claim awaiting approval') AND related_client_id IN ("+marks(lineIds)+") ORDER BY id FOR UPDATE",lineIds);
 const set=new Set(ids);
 const related=tasks.filter(t=>{const m=t.title==='Client ownership conflict'?clean(t.message).match(/\bResolve conflict #(\d+):/i):clean(t.message).match(/\brequest\s*#(\d+)\b/i);return m&&set.has(id(m[1]));});
 const open=related.filter(t=>!['completed','cancelled'].includes(t.status)).map(t=>id(t.id));
 if(open.length){
  await c.query("UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),completed_at=NOW(),completion_note=? WHERE id IN ("+marks(open)+")",[comment,...open]);
  for(const t of open)await c.execute('INSERT INTO staff_task_comments(task_id,staff_id,comment) VALUES (?,?,?)',[t,id(actor.id),comment]);
  await c.query("UPDATE staff_task_notifications SET resolved_at=COALESCE(resolved_at,NOW()),is_read=1,read_at=COALESCE(read_at,NOW()) WHERE task_id IN ("+marks(open)+")",open);
  await c.query("UPDATE staff_task_workflow SET workflow_state='accepted',completed_by=COALESCE(completed_by,?),completed_at=COALESCE(completed_at,NOW()),acknowledged_by=?,acknowledged_at=NOW() WHERE workflow_state NOT IN ('accepted','cancelled') AND task_id IN ("+marks(open)+")",[id(actor.id),id(actor.id),...open]);
 }
 const [proof]=await c.query("SELECT id,status,reviewed_by FROM data_change_requests WHERE id IN ("+marks(ids)+") ORDER BY id FOR UPDATE",ids);
 if(proof.length!==ids.length||proof.some(r=>r.status!==(id(entry.claims.find(x=>id(x.id)===id(r.id))?.requested_by)===p.target?'applied':'rejected')||id(r.reviewed_by)!==id(actor.id)))throw fail(409,'Claim verification failed. Nothing was transferred.');
}
async function apply(db,actor,pending,now=Date.now()){
 if(now>=CLOSE_AT||!pending||id(actor?.id)!==pending.actor||now>=pending.expires||!['auto','approval'].includes(pending.kind))throw fail(409,'Operational review expired. Reopen the page.');
 const c=await db.getConnection();
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await c.beginTransaction();
  await c.query('SELECT id FROM staff_users ORDER BY id FOR UPDATE');
  const report=plan(await load(c),actor);
  const entries=pending.kind==='auto'?report.batch:report.approvals.filter(e=>e.id===pending.group);
  const fingerprint=pending.kind==='auto'?report.fingerprint:entries[0]?.revision;
  if(!entries.length||fingerprint!==pending.fingerprint||pending.kind==='approval'&&entries.length!==1)throw fail(409,'Operational evidence changed after review. Nothing was transferred.');
  for(const entry of entries){
   await svc.persistPlan(c,actor,entry.plan,{kind:entry.kind==='auto'?'existing-upgrade-worklist':'owner-approved-claim-or-linked-service',review:entry.revision});
   if(entry.kind==='approval')await closeClaims(c,actor,entry);
  }
  await c.commit();
  return {groups:entries.length,lines:entries.reduce((n,e)=>n+e.plan.count,0),kind:pending.kind};
 }catch(e){await c.rollback();throw e;}finally{c.release();}
}
module.exports={CLOSE_AT,load,snapshot,plan,apply,originalUntouched,validClaim,closeClaims};
