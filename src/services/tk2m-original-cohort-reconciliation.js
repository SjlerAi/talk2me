'use strict';
// One-off owner-authorised reconciliation. Never transfer an outside line,
// override a deliberate allocation, or infer a person from a surname.
const crypto=require('node:crypto'),svc=require('./tk2m-customer-package-allocation'),ownership=require('./customer-ownership-evidence'),scope=require('./tk2m-cohort-line-scope');
const SOURCE=1,CLOSE_AT=Date.parse('2026-12-18T00:00:00+02:00');
const id=ownership.id,norm=ownership.number,clean=v=>String(v??'').trim();
const unique=xs=>[...new Set(xs.filter(Boolean))],hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const when=v=>v==null?NaN:new Date(v).getTime();
const idKey=v=>id(v)?'a:'+id(v):'',refKey=v=>norm(v)?'b:'+norm(v):'',lineKey=v=>id(v)?'l:'+id(v):'';
const accountKeys=r=>unique([idKey(r.account_id),refKey(r.account_number),refKey(r.master_account_number)]);
const personKeys=r=>unique([...accountKeys(r),svc.identity(r.id_number)?'p:'+svc.identity(r.id_number):'',clean(r.master_customer_key)?'m:'+clean(r.master_customer_key):'']);
function index(rows,keys){
 const m=new Map();for(const r of rows)for(const k of unique(keys(r))){if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;
}
const hit=(m,keys)=>[...new Set(keys.flatMap(k=>m.get(k)||[]))];
async function bounded(c,sql,limit,params=[]){
 const [rows]=await c.query('SET STATEMENT max_statement_time=4 FOR '+sql+' LIMIT '+(limit+1),params);
 if(!Array.isArray(rows)||rows.length>limit)throw fail(503,'The complete reconciliation evidence cannot be verified. No transfer is allowed.');
 return rows;
}
async function load(c){
 const d=await svc.load(c);
 // Outside rows are never rendered: no names, phones, packages, or contracts
 // are requested. Exact IDs and links stay inside the protected server.
 const outside=await bounded(c,"SELECT c.id,c.account_id,c.account_number,c.id_number,c.customer_type,c.lifecycle_status,c.line_status,v.master_customer_key,v.master_account_number,v.master_link_state FROM clients c LEFT JOIN crm_v_master_clients v ON v.id=c.id WHERE c.is_active=1 AND c.id NOT IN (?) ORDER BY c.id",10000,[d.cohort.ids]);
 const original=await bounded(c,"SELECT id,staff_id,action_type,entity_type,entity_id,before_json,after_json,created_at FROM audit_log WHERE action_type='temporary_johnny_individual_reassigned' AND entity_type='clients' AND created_at>='2026-12-12 00:00:00' AND created_at<'2026-12-13 00:00:00' ORDER BY id",2000);
 const recovered=svc.parseCohort(original);
 if(JSON.stringify(recovered.ids)!==JSON.stringify(d.cohort.ids))throw fail(503,'Original batch audit changed. No transfer is allowed.');
 const histories=Object.create(null);
 for(const a of original){
  const after=typeof a.after_json==='string'?JSON.parse(a.after_json):a.after_json;
  for(const cid of after.client_ids)histories[id(cid)]={auditId:id(a.id),at:a.created_at,accounts:after.account_ids.map(id)};
 }
 const accountIds=unique(d.rows.map(r=>id(r.account_id)));
 const decisions=accountIds.length?await bounded(c,"SELECT id,entity_id,action_type FROM audit_log WHERE entity_type='customer_accounts' AND entity_id IN (?) AND action_type IN ('account_reassigned','account_ownership_reconciled','tk2m_cohort_line_allocated') AND created_at>='2026-12-12 00:00:00' ORDER BY id",10000,[accountIds]):[];
 return {...d,outside,histories,decisions};
}
async function snapshot(db,fn){
 const c=await db.getConnection();
 try{await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');return await fn(await load(c));}
 finally{try{await c.rollback();}finally{c.release();}}
}
const labels={already:'Already assigned elsewhere',changed:'Existing allocation or identity changed since original transfer',unmatched:'No matching existing consultant relationship',ambiguous:'Multiple, unavailable or unverified consultant/identity matches',protected:'Protected ownership, worklist, fixed service or claim',eligible:'Verified match ready to transfer'};
function plan(d,actor){
 if(!svc.allowed(actor,d.staff))throw fail(403,'Only the authorised owners may reconcile this batch.');
 if(!Array.isArray(d.outside)||!d.histories||!Array.isArray(d.decisions))throw fail(503,'Reconciliation evidence is unavailable.');
 const inv=svc.inventory(d),cohort=new Set(d.cohort.ids),staff=new Map(inv.staff.map(u=>[u.id,u.name]));
 if(d.outside.some(r=>!id(r.id)||cohort.has(id(r.id)))||new Set(d.outside.map(r=>id(r.id))).size!==d.outside.length)throw fail(503,'Outside identity scope is inconsistent. No transfer is allowed.');
 // Check the same outside membership read by the existing allocation guard.
 if(JSON.stringify(d.outside.map(r=>id(r.id)).sort((a,b)=>a-b))!==JSON.stringify(d.externalLinks.map(r=>id(r.id)).sort((a,b)=>a-b)))throw fail(503,'Outside account evidence is incomplete. No transfer is allowed.');
 const all=[...d.rows,...d.outside],byLine=new Map(d.rows.map(r=>[id(r.id),r]));
 const externalIndex=index(d.outside,personKeys),lineIndex=index(all,accountKeys);
 const accountIndex=index(d.accounts,a=>[idKey(a.id),refKey(a.account_number),refKey(a.account_number_normalised)]);
 const assignments=index(d.assignments,a=>[lineKey(a.client_id),refKey(a.account_number)]);
 const fixed=index(d.fixed,a=>[idKey(a.account_id),refKey(a.account_number),refKey(a.account_number_normalised),refKey(a.linked_mobile_account_number),lineKey(a.linked_client_id)]);
 const claims=index(d.claims,a=>[lineKey(a.client_id),a.request_type==='claim_account'?idKey(a.record_id):'',refKey(a.account_number)]);
 const markerAccounts=new Set((d.markers||[]).map(a=>id(a.entity_id)));
 const buckets=Object.fromEntries(Object.keys(labels).map(k=>[k,{label:labels[k],groups:0,lines:0}]));
 const eligible=[];
 function record(k,n){buckets[k].groups++;buckets[k].lines+=n;}
 const originalUnchanged=g=>{
  for(const a of g.byAccount.values()){
   if(markerAccounts.has(a.id)||!a.account||!a.assignments.length)return false;
   for(const l of a.clients){
    const h=d.histories[id(l.id)],as=a.assignments.filter(x=>id(x.client_id)===id(l.id));
    if(!h||!h.auditId||!h.accounts.includes(a.id)||as.length!==1||id(as[0].assigned_staff_id)!==SOURCE)return false;
    const at=when(h.at),updated=when(as[0].updated_at),confirmed=when(a.account.assignment_confirmed_at);
    if(!Number.isFinite(at)||!Number.isFinite(updated)||!Number.isFinite(confirmed)||updated>at||confirmed>at)return false;
    if(d.decisions.some(x=>id(x.entity_id)===a.id&&id(x.id)>h.auditId))return false;
   }
  }
  return true;
 };
 const verifiedExisting=(aId,personal)=>{
  const a=d.accounts.filter(x=>id(x.id)===aId);
  if(a.length!==1||markerAccounts.has(aId))return null;
  const arow=a[0],k=unique([idKey(aId),refKey(arow.account_number),refKey(arow.account_number_normalised)]);
  const rows=hit(lineIndex,k);
  // Never modify a mixed/shared canonical account or use it as automatic
  // ownership proof. Existing conflict resolution remains the manual route.
  if(!rows.length||rows.some(r=>cohort.has(id(r.id))||id(r.account_id)!==aId||clean(r.customer_type)!=='individual'||clean(r.lifecycle_status)!=='client'||clean(r.line_status)==='cancelled'||/conflict/i.test(clean(r.master_link_state))))return null;
  if(!rows.some(r=>svc.identity(r.id_number)===personal)||rows.some(r=>clean(r.id_number)&&svc.identity(r.id_number)!==personal))return null;
  const keys=unique([...k,...rows.flatMap(r=>[...accountKeys(r),lineKey(r.id)])]);
  const related=hit(accountIndex,keys),direct=hit(assignments,keys),f=hit(fixed,keys),p=hit(claims,keys);
  if(p.length||f.some(ownership.activeFixed)||rows.some(r=>norm(r.master_account_number)&&norm(r.master_account_number)!==norm(arow.account_number)))return null;
  const proof=ownership.inspect({clients:rows,accounts:related,assignments:direct,fixedAccounts:f,accountNumber:arow.account_number});
  const target=id(arow.assigned_staff_id);
  if(!proof.verified||proof.disputed||proof.incomplete||proof.owners.length!==1||proof.owners[0].id!==target||!staff.has(target)||direct.length!==rows.length||rows.some(r=>direct.filter(x=>id(x.client_id)===id(r.id)&&id(x.assigned_staff_id)===target).length!==1))return null;
  return {target,revision:hash([ownership.revision({clients:rows,accounts:related,assignments:direct,fixedAccounts:f,accountNumber:arow.account_number,pendingClaims:p}),rows.map(r=>[id(r.id),svc.identity(r.id_number),clean(r.master_customer_key),clean(r.master_link_state),norm(r.master_account_number)])])};
 };
 for(const g of inv.groups){
  const source=g.lines.filter(l=>l.staffId===SOURCE),n=source.length;
  if(g.lines.length>n)record('already',g.lines.length-n);
  if(!n)continue;
  if(n!==g.lines.length){record('changed',n);continue;}
  if(g.reasons.length||source.some(l=>!l.direct||l.issues.length)||n>svc.MAX_LINES){record('protected',n);continue;}
  if(!originalUnchanged(g)){record('changed',n);continue;}
  const rows=g.lines.map(l=>byLine.get(l.id)),keys=unique(rows.flatMap(personKeys));
  // Follow potential links in the outside evidence as well, so a second
  // consultant reached through a connected master/account key cannot be hidden.
  const related=hit(externalIndex,keys),seenOutside=new Set(related),seenKeys=new Set(keys);
  for(let i=0;i<related.length;i++)for(const k of personKeys(related[i])){
   if(seenKeys.has(k))continue;seenKeys.add(k);
   for(const other of externalIndex.get(k)||[])if(!seenOutside.has(other)){seenOutside.add(other);related.push(other);}
  }
  if(!related.length){record('unmatched',n);continue;}
  // Automatic cross-account identity requires one valid exact SA ID and
  // every transferred account anchored to it. Master keys/account refs
  // alone surface potential matches for review, not automatic transfer.
  const ids=unique(rows.map(r=>svc.identity(r.id_number)));
  if(ids.length!==1||rows.some(r=>clean(r.id_number)&&svc.identity(r.id_number)!==ids[0])||[...g.byAccount.values()].some(a=>!a.clients.some(r=>svc.identity(r.id_number)===ids[0]))){record('ambiguous',n);continue;}
  const personal=ids[0],externalAccounts=unique(related.map(r=>id(r.account_id)));
  if(!externalAccounts.length||related.some(r=>!id(r.account_id)||clean(r.customer_type)!=='individual'||(clean(r.id_number)&&svc.identity(r.id_number)!==personal))){record('ambiguous',n);continue;}
  const proofs=externalAccounts.map(a=>verifiedExisting(a,personal));
  if(proofs.some(x=>!x)||unique(proofs.map(x=>x.target)).length!==1){record('ambiguous',n);continue;}
  const target=proofs[0].target;
  if(target===SOURCE){record('unmatched',n);continue;}
  // Only the existing whole-customer selection contract may write.
  eligible.push({id:g.id,target,count:n,revision:hash([g.revision,proofs.map(x=>x.revision),rows.map(r=>d.histories[id(r.id)])])});
  record('eligible',n);
 }
 eligible.sort((a,b)=>a.id-b.id);
 const batch=[];let lines=0;
 for(const e of eligible){if(batch.length>=svc.MAX_GROUPS||lines+e.count>svc.MAX_LINES)continue;batch.push(e);lines+=e.count;}
 const targets=unique(batch.map(e=>e.target)).sort((a,b)=>a-b);
 const plans=targets.map(target=>svc.selection(d,actor,{mode:'whole',source:SOURCE,target,ids:batch.filter(e=>e.target===target).map(e=>e.id)}));
 const summary=targets.map(target=>({name:staff.get(target),groups:batch.filter(e=>e.target===target).length,lines:batch.filter(e=>e.target===target).reduce((n,e)=>n+e.count,0)}));
 const allRecipients=unique(eligible.map(e=>e.target)).map(target=>({name:staff.get(target),groups:eligible.filter(e=>e.target===target).length,lines:eligible.filter(e=>e.target===target).reduce((n,e)=>n+e.count,0)}));
 const fingerprint=hash({actor:id(actor.id),batch,plans:plans.map(p=>p.fingerprint)});
 const active=inv.groups.reduce((n,g)=>n+g.lines.length,0);
 if(Object.values(buckets).reduce((n,b)=>n+b.lines,0)!==active||lines!==plans.reduce((n,p)=>n+p.count,0))throw fail(503,'Reconciliation counts do not agree.');
 return {buckets,active,original:d.cohort.ids.length,eligibleGroups:eligible.length,eligibleLines:eligible.reduce((n,e)=>n+e.count,0),batchGroups:batch.length,batchLines:lines,summary,allRecipients,plans,fingerprint};
}
async function apply(db,actor,pending,now=Date.now()){
 if(now>=CLOSE_AT||!pending||id(actor?.id)!==pending.actor||now>=pending.expires)throw fail(409,'Reconciliation review expired. Reopen the page.');
 const c=await db.getConnection();
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await c.beginTransaction();
  await c.query('SELECT id FROM staff_users ORDER BY id FOR UPDATE');
  const p=plan(await load(c),actor);
  if(!p.batchLines||p.fingerprint!==pending.fingerprint)throw fail(409,'Reconciliation evidence changed after review. Nothing was transferred.');
  for(const sub of p.plans)await svc.persistPlan(c,actor,sub,{kind:'existing-consultant',review:p.fingerprint});
  await c.commit();
  return {groups:p.batchGroups,lines:p.batchLines,recipients:p.summary};
 }catch(e){await c.rollback();throw e;}finally{c.release();}
}
module.exports={CLOSE_AT,load,snapshot,plan,apply};
