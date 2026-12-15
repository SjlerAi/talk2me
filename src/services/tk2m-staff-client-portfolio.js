'use strict';
// Permanent read-only portfolio. No dependence on the temporary transfer cohort.
const {id,number}=require('./customer-ownership-evidence');
// Same validated SA identity rule as allocation, without relying on its temporary cohort.
function identity(v){const s=String(v??'').trim().replace(/[\s-]/g,'');if(!/^\d{13}$/.test(s)||/^(\d)\1{12}$/.test(s))return '';let n=0;for(let i=0;i<13;i++){let d=Number(s[i]);if(i%2===1)d*=2;n+=d>9?d-9:d;}const yy=Number(s.slice(0,2)),mm=Number(s.slice(2,4)),dd=Number(s.slice(4,6)),date=new Date(Date.UTC(2000+yy,mm-1,dd));return n%10===0&&date.getUTCMonth()===mm-1&&date.getUTCDate()===dd?s:'';}
const clean=x=>String(x??'').trim(),key=x=>clean(x).toLowerCase();
const activeStaff=u=>Number(u.is_active)===1&&u.deleted_at==null&&['owner','manager','admin','staff'].includes(u.role)&&!['test','chatgpt crm test'].includes(key(u.full_name))&&!['test','chatgpt_crm_test'].includes(key(u.username));
const activeAccount=a=>a&&['active','provisional'].includes(key(a.account_status));
const fail=(status,message)=>Object.assign(Error(message),{status,expose:true});
const day=x=>typeof x==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(x)&&!isNaN(Date.parse(x+'T00:00:00Z'))&&new Date(x+'T00:00:00Z').toISOString().slice(0,10)===x;
const addDays=(x,n)=>new Date(Date.parse(x+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
function packageSelection(raw){
 const values=Array.isArray(raw)?raw:typeof raw==='string'?[raw]:[];
 if(values.length>200||values.some(v=>typeof v!=='string'||v.length>255))throw fail(400,'Choose valid package filters.');
 return [...new Set(values.map(key).filter(Boolean))];
}
function filters(raw,today){
 const rolling={today:1,d7:7,d30:30,d60:60,d90:90};
 const period=raw.period==='week'?'d7':raw.period==='month'?'d30':Object.hasOwn(rolling,raw.period)||raw.period==='custom'?raw.period:'d30';
 let from=addDays(today,-((rolling[period]||30)-1)),to=today;
 if(period==='custom'){from=raw.from;to=raw.to;if(!day(from)||!day(to)||from>to||to>today||Date.parse(to)-Date.parse(from)>365*86400000)throw fail(400,'Choose a valid date range of at most 366 days, ending today or earlier.');}
 const staff=raw.staff==null||raw.staff===''?'':raw.staff==='review'?'review':id(raw.staff);
 if(staff===null)throw fail(400,'Choose a valid staff member.');
 const status=['all','current','historical','prospect'].includes(raw.status)?raw.status:'all';
 return {period,from,to,staff,status,q:typeof raw.q==='string'?key(raw.q).slice(0,100):'',packages:packageSelection(raw.packages??raw.pkg),page:Math.max(1,Math.min(10000,Math.floor(Number(raw.page)||1)))};
}
const mapRows=(rows,f)=>{const m=new Map();for(const r of rows){const k=f(r);if(k==null||k==='')continue;if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;};
const uniq=x=>[...new Set(x.filter(Boolean))];
const json=x=>{try{return typeof x==='string'?JSON.parse(x):x;}catch{return null;}};
const mask=x=>clean(x)?'…'+clean(x).slice(-4):'—';
const packageName=x=>clean(x)||'Package not recorded';
function build(data,f){
 const chosen=packageSelection(f.packages?.length?f.packages:f.pkg),chosenSet=new Set(chosen);
 f={...f,packages:chosen};delete f.pkg;
 const staff=data.staff.filter(activeStaff).map(u=>({id:id(u.id),name:clean(u.full_name)})).sort((a,b)=>a.name.localeCompare(b.name));
 const staffById=new Map(staff.map(u=>[u.id,u]));
 if(f.staff!==''&&f.staff!=='review'&&!staffById.has(f.staff))throw fail(404,'Staff member not found.');
 const accountsById=new Map(data.accounts.map(a=>[id(a.id),a])),accountsByNumber=mapRows(data.accounts,a=>number(a.account_number_normalised||a.account_number));
 const direct=mapRows(data.assignments,a=>id(a.client_id)),fixedAccounts=new Map(data.fixedAccounts.map(a=>[id(a.id),a]));
 const seen=new Set(),items=[],mobileById=new Map(),directByNumber=mapRows(data.assignments,a=>number(a.account_number));
 function resolveAccount(aid,num){
  const n=number(num),a=accountsById.get(id(aid)),candidates=accountsByNumber.get(n)||[];
  if(aid!=null&&id(aid)&&!a)return {account:null,conflict:true};
  if(a&&(!activeAccount(a)||!n||number(a.account_number)!==n||number(a.account_number_normalised)!==n||candidates.length!==1))return {account:null,conflict:true};
  if(a)return {account:a,conflict:false};
  if(candidates.length===1&&activeAccount(candidates[0])&&number(candidates[0].account_number)===n)return {account:candidates[0],conflict:false};
  return {account:null,conflict:candidates.length>0};
 }
 function push(o){if(!o.id||seen.has(o.key))throw fail(503,'The service records could not be counted uniquely.');seen.add(o.key);items.push(o);}
 for(const r of data.mobile){
  const i=id(r.id),resolved=resolveAccount(r.account_id,r.account_number),a=resolved.account,aa=direct.get(i)||[];
  let staffId=null,evidence='Unassigned',issue=resolved.conflict;
  if(aa.length===1&&staffById.has(id(aa[0].assigned_staff_id))&&(!number(aa[0].account_number)||number(aa[0].account_number)===number(r.account_number))){
   staffId=id(aa[0].assigned_staff_id);evidence='Direct';
   if(a&&id(a.assigned_staff_id)&&id(a.assigned_staff_id)!==staffId){evidence='Direct — differs from account';issue=true;}
  }else if(aa.length){evidence='Direct ownership needs review';issue=true;}
  else if(a&&staffById.has(id(a.assigned_staff_id))&&!/conflict/i.test(clean(r.master_link_state))){
   const sibling=(directByNumber.get(number(r.account_number))||[]).filter(x=>id(x.client_id)!==i);
   if(sibling.some(x=>id(x.assigned_staff_id)!==id(a.assigned_staff_id))){evidence='Account and sibling ownership differ';issue=true;}
   else{staffId=id(a.assigned_staff_id);evidence='Account only — missing direct link';}
  }
  else if(resolved.conflict||a&&id(a.assigned_staff_id)){evidence='Ownership needs review';issue=true;}
  const person=key(r.customer_type)==='individual'?identity(r.id_number):'';
  const master=clean(r.master_customer_key)&&!/conflict|unlinked|missing|ambiguous/i.test(clean(r.master_link_state))&&(!number(r.master_account_number)||number(r.master_account_number)===number(r.account_number))?clean(r.master_customer_key):'';
  const keys=[a?'account:'+a.id:'',person?'person:'+person:'',master?'master:'+master:''];
  if(!keys.some(Boolean))issue=true;
  const lifecycle=key(r.lifecycle_status)||'client',status=key(r.line_status)||'unknown',current=Number(r.is_active??1)===1&&lifecycle==='client'&&['active','unknown'].includes(status);
  const o={key:'m:'+i,id:i,type:'Mobile',status,lifecycle,current,name:clean(r.client_name)||'Unnamed customer',package:packageName(r.effective_package||r.package_name),staffId,evidence,issue,identityIssue:resolved.conflict||/conflict/i.test(clean(r.master_link_state))||!keys.some(Boolean),keys,person,ref:mask(r.cell_number),upgrade:clean(r.upgrade_day),search:key([r.client_name,r.cell_number,r.account_number,r.id_number].join(' '))};
  push(o);mobileById.set(i,o);
 }
 for(const r of data.fixed){
  const i=id(r.id),fa=fixedAccounts.get(id(r.fixed_account_id));
  const resolved=fa?resolveAccount(fa.account_id,fa.linked_mobile_account_number||fa.account_number):{account:null,conflict:true},a=resolved.account;
  const link=fa&&mobileById.get(id(fa.linked_client_id));
  const linkConflict=Boolean(link&&a&&link.keys.some(k=>k.startsWith('account:'))&&!link.keys.includes('account:'+a.id));
  const valid=fa&&activeAccount(fa)&&staffById.has(id(fa.assigned_staff_id));
  const staffId=valid?id(fa.assigned_staff_id):null;
  const keys=[fa?'fixed-account:'+fa.id:'',a&&!linkConflict?'account:'+a.id:'',link&&!linkConflict?link.key:''];
  const issue=Boolean(!fa||!activeAccount(fa)||resolved.conflict||linkConflict||fa&&id(fa.assigned_staff_id)&&!valid);
  push({key:'f:'+i,id:i,type:'Fixed',status:key(r.service_status)||'active',lifecycle:'client',current:key(r.service_status||'active')==='active'&&!!fa&&activeAccount(fa),name:clean(fa?.customer_name)||'Fixed service customer',package:packageName(r.package_name),staffId,evidence:valid?'Fixed account':issue?'Fixed ownership needs review':'Unassigned',issue,identityIssue:!fa||resolved.conflict||linkConflict,keys,person:'',ref:mask(fa?.account_number),upgrade:'',search:key([fa?.customer_name,fa?.account_number,fa?.linked_mobile_account_number].join(' '))});
 }
 const parent=new Map(items.map(o=>[o.key,o.key])),byKey=new Map();
 function root(i){let j=i;while(parent.get(j)!==j)j=parent.get(j);while(parent.get(i)!==i){const n=parent.get(i);parent.set(i,j);i=n;}return j;}
 function join(a,b){a=root(a);b=root(b);if(a!==b)parent.set(b,a);}
 for(const o of items){byKey.set(o.key,o.key);for(const k of o.keys.filter(Boolean)){if(parent.has(k))join(o.key,k);else if(byKey.has(k))join(o.key,byKey.get(k));else byKey.set(k,o.key);}}
 const groups=new Map();
 for(const o of items){const r=root(o.key);if(!groups.has(r))groups.set(r,{id:r,name:o.name,services:[],identityReview:false});groups.get(r).services.push(o);}
 // A contradictory identity is visible, not silently represented as verified.
 for(const g of groups.values()){g.identityReview=g.services.some(s=>s.identityIssue)||uniq(g.services.map(s=>s.person)).length>1;g.shared=uniq(g.services.map(s=>s.staffId)).length>1;for(const s of g.services)s.group=g.id;}
 const byService=new Map(items.map(s=>[s.key,s])),gains=new Set(),moves=new Map(),movementCoverage={skipped:0};
 function recordMove(old,next){old=id(old);next=id(next);if(!old||!next||old===next)return;if(!moves.has(old))moves.set(old,{in:0,out:0});if(!moves.has(next))moves.set(next,{in:0,out:0});moves.get(old).out++;moves.get(next).in++;}
 for(const event of data.events){
  const action=event.action_type,b=json(event.before_json),a=json(event.after_json);
  if(['client_created','mobile_line_approved','prospect_converted_to_client'].includes(action)&&event.entity_type==='clients'&&byService.has('m:'+id(event.entity_id)))gains.add('m:'+id(event.entity_id));
  else if(action==='fixed_service_approved'&&event.entity_type==='fixed_services'&&byService.has('f:'+id(event.entity_id)))gains.add('f:'+id(event.entity_id));
  else if(['account_reassigned','tk2m_cohort_line_allocated'].includes(action)&&event.entity_type==='customer_accounts'){
   const valid=xs=>Array.isArray(xs)&&xs.length>0&&xs.every(p=>Array.isArray(p)&&p.length===2&&id(p[0])&&id(p[1]))&&new Set(xs.map(p=>id(p[0]))).size===xs.length;
   if(valid(b?.line_assignments)&&valid(a?.line_assignments)){const old=new Map(b.line_assignments.map(p=>p.map(Number))),next=new Map(a.line_assignments.map(p=>p.map(Number)));if(old.size===next.size&&[...old.keys()].every(i=>next.has(i))){for(const [i,s] of old)recordMove(s,next.get(i));}else movementCoverage.skipped++;}
   else movementCoverage.skipped++;
  }else if(action==='temporary_johnny_individual_reassigned'&&event.entity_type==='clients'){
   const ids=Array.isArray(a?.client_ids)?a.client_ids.map(id):[],old=Array.isArray(b?.client_ids)?b.client_ids.map(id):[];
   if(ids.length&&ids.every(Boolean)&&new Set(ids).size===ids.length&&ids.length===old.length&&ids.every(i=>old.includes(i)))for(const i of ids)recordMove(b.source_staff_id,a.target_staff_id);else movementCoverage.skipped++;
  }
 }
 function summarize(services){
  const ids=new Set(services.map(s=>s.group)),newServices=services.filter(s=>gains.has(s.key));
  const newGroups=[...ids].filter(i=>groups.get(i).services.every(s=>gains.has(s.key))).length;
  return {customers:ids.size,mobile:services.filter(s=>s.type==='Mobile').length,fixed:services.filter(s=>s.type==='Fixed').length,total:services.length,unknownStatus:services.filter(s=>s.type==='Mobile'&&s.status==='unknown').length,activeMobile:services.filter(s=>s.type==='Mobile'&&s.current).length,inactiveMobile:services.filter(s=>s.type==='Mobile'&&!s.current&&s.lifecycle!=='prospect'&&s.status!=='cancelled').length,cancelledMobile:services.filter(s=>s.type==='Mobile'&&s.lifecycle!=='prospect'&&s.status==='cancelled').length,current:services.filter(s=>s.current).length,historical:services.filter(s=>!s.current&&s.lifecycle!=='prospect').length,prospects:services.filter(s=>s.lifecycle==='prospect').length,accountOnly:services.filter(s=>s.evidence.startsWith('Account only')).length,review:services.filter(s=>s.issue||groups.get(s.group).identityReview).length,newServices:newServices.length,newGroups};
 }
 const rows=staff.map(u=>({...u,...summarize(items.filter(s=>s.staffId===u.id)),transferIn:moves.get(u.id)?.in||0,transferOut:moves.get(u.id)?.out||0}));
 rows.push({id:'review',name:'Unallocated / review',...summarize(items.filter(s=>!s.staffId)),transferIn:null,transferOut:null});
 const total=summarize(items),staffScope=f.staff===''?items:items.filter(s=>f.staff==='review'?!s.staffId:s.staffId===f.staff),scope=staffScope.filter(s=>f.status==='current'?s.current:f.status==='historical'?!s.current&&s.lifecycle!=='prospect':f.status==='prospect'?s.lifecycle==='prospect':true);
 const catalog=new Map(items.map(s=>[key(s.package),s.package]));
 for(const k of chosen)if(!catalog.has(k))catalog.set(k,k);
 const searchGroups=f.q?new Set(scope.filter(s=>s.search.includes(f.q)).map(s=>s.group)):null;
 const searched=scope.filter(s=>!searchGroups||searchGroups.has(s.group));
 const packages=new Map();
 for(const s of searched){const k=key(s.package);if(!packages.has(k))packages.set(k,[]);packages.get(k).push(s);}
 const packageOptions=[...catalog].map(([key,label])=>({key,label,...summarize(packages.get(key)||[])})).sort((a,b)=>a.label.localeCompare(b.label));
 const breakdown=packageOptions.filter(p=>chosenSet.size?chosenSet.has(p.key):p.total>0);
 const matches=searched.filter(s=>!chosenSet.size||chosenSet.has(key(s.package)));
 const selectedIds=new Set(matches.map(s=>s.group)),selected=[...groups.values()].filter(g=>selectedIds.has(g.id)).sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
 const pageSize=25,pages=Math.max(1,Math.ceil(selected.length/pageSize)),page=Math.min(f.page,pages);
 const matchSet=new Set(matches);
 const detail=selected.slice((page-1)*pageSize,page*pageSize).map(g=>({id:g.id,name:g.name,shared:g.shared,identityReview:g.identityReview,services:g.services.filter(s=>matchSet.has(s)).map(s=>({type:s.type,status:s.status,lifecycle:s.lifecycle,current:s.current,package:s.package,ref:s.ref,upgrade:s.upgrade,evidence:s.evidence,gain:gains.has(s.key),matches:matchSet.has(s)}))}));
 return {filters:{...f,page},rows,total,shared:[...groups.values()].filter(g=>g.shared).length,identityReview:[...groups.values()].filter(g=>g.identityReview).length,selectedStaff:rows.find(r=>r.id===f.staff)||null,scopeTotal:summarize(matches),packageOptions,breakdown,detail,matchingCustomers:selected.length,matchingServices:matches.length,pages,movementCoverage,excluded:data.excluded||[]};
}
async function load(db,f,actor){
 const c=await db.getConnection();
 try{
  await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await c.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
  async function read(sql,limit,params=[],seconds=5){const [rows]=await c.query('SET STATEMENT max_statement_time='+seconds+' FOR '+sql+' LIMIT '+(limit+1),params);if(rows.length>limit)throw fail(503,'Portfolio data exceeds the safe reporting limit. No partial totals are displayed.');return rows;}
  const staff=await read('SELECT id,full_name,username,role,is_active,deleted_at FROM staff_users ORDER BY id',1000);
  if(!staff.some(s=>id(s.id)===id(actor?.id)&&activeStaff(s)&&s.role===actor.role&&['owner','manager','admin'].includes(s.role)))throw fail(403,'Management access required.');
  const mobile=await read("SELECT c.id,c.account_id,c.account_number,c.client_name,c.id_number,c.cell_number,c.customer_type,c.is_active,c.lifecycle_status,c.line_status,c.package_name,DATE_FORMAT(c.next_upgrade_date,'%Y-%m-%d') upgrade_day,v.package_name effective_package,v.master_customer_key,v.master_account_number,v.master_link_state FROM clients c LEFT JOIN crm_v_master_clients v ON v.id=c.id ORDER BY c.id",20000,[],12);
  const excluded=[];
  const accounts=await read('SELECT id,account_number,account_number_normalised,account_status,assigned_staff_id FROM customer_accounts ORDER BY id',20000);
  const assignments=await read('SELECT client_id,account_number,assigned_staff_id FROM client_assignments WHERE is_active=1 ORDER BY client_id,id',30000);
  const fixedAccounts=await read('SELECT id,account_id,account_number,linked_mobile_account_number,linked_client_id,account_status,assigned_staff_id,customer_name FROM fixed_accounts ORDER BY id',15000);
  const fixed=await read("SELECT id,fixed_account_id,package_name,service_status FROM fixed_services ORDER BY id",20000);
  const events=await read("SELECT action_type,entity_type,entity_id,before_json,after_json FROM audit_log WHERE created_at>=? AND created_at<DATE_ADD(?,INTERVAL 1 DAY) AND action_type IN ('client_created','mobile_line_approved','fixed_service_approved','prospect_converted_to_client','account_reassigned','tk2m_cohort_line_allocated','temporary_johnny_individual_reassigned') ORDER BY id",50000,[f.from,f.to]);
  return build({staff,mobile,accounts,assignments,fixedAccounts,fixed,events,excluded},f);
 }finally{try{await c.rollback();}finally{c.release();}}
}
module.exports={filters,build,load};
