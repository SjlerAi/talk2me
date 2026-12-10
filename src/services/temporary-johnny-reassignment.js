'use strict';
// Temporary TK2M owner-only customer redistribution, no schema changes.
const crypto=require('node:crypto');
const CLOSE_AT=Date.parse('2026-12-18T00:00:00+02:00');
const SOURCE=4;
const OWNERS=new Map([[1,'Gerda'],[9,'Stephan Le Roux']]);
const TARGETS=new Map([[1,'Gerda'],[5,'Brabant'],[6,'Van Zyl'],[7,'Sias'],[8,'Annazel'],[9,'Stephan Le Roux'],[10,'Gerhard']]);
const MAX_GROUPS=40,MAX_LINES=200;
const num=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):0;
const norm=v=>String(v??'').replace(/\s+/g,'').toUpperCase();
const clean=v=>String(v??'').trim();
const matchName=(a,b)=>clean(a).toLowerCase()===clean(b).toLowerCase();
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ph=xs=>xs.map(()=>'?').join(',');
function liveUser(row){return !!row&&Number(row.is_active)===1&&row.deleted_at==null;}
function allowed(actor,staff,now=Date.now()){
 const id=num(actor?.id),u=staff.find(s=>num(s.id)===id);
 return now<CLOSE_AT&&OWNERS.has(id)&&actor?.role==='owner'&&liveUser(u)&&u.role==='owner'&&matchName(u.full_name,OWNERS.get(id));
}
function targets(staff){return staff.filter(s=>TARGETS.has(num(s.id))&&liveUser(s)&&matchName(s.full_name,TARGETS.get(num(s.id)))&&['owner','manager','staff'].includes(s.role)).map(s=>({id:num(s.id),name:s.full_name})).sort((a,b)=>a.name.localeCompare(b.name));}
async function load(conn){
 const [staff]=await conn.query("SELECT id,full_name,role,is_active,deleted_at FROM staff_users ORDER BY id");
 const source=staff.find(s=>num(s.id)===SOURCE);
 if(!liveUser(source)||!matchName(source.full_name,'Johnny'))throw fail(409,'The original staff member is no longer active or identifiable.');
 const [lines]=await conn.query("SELECT c.id,c.account_id,c.account_number,c.client_name,c.cell_number,c.customer_type,v.master_customer_key,v.master_account_number,v.master_link_state,a.assigned_staff_id,DATE_FORMAT(u.next_date,'%Y-%m-%d') upgrade_date FROM clients c LEFT JOIN crm_v_master_clients v ON v.id=c.id LEFT JOIN (SELECT id,MIN(next_upgrade_date) next_date FROM crm_v_master_actionable_upgrades WHERE line_status<>'cancelled' AND next_upgrade_date IS NOT NULL GROUP BY id) u ON u.id=c.id LEFT JOIN client_assignments a ON a.id=(SELECT b.id FROM client_assignments b WHERE b.is_active=1 AND (b.client_id=c.id OR (b.account_number<>'' AND b.account_number=c.account_number)) ORDER BY (b.client_id=c.id) DESC,b.updated_at DESC,b.id DESC LIMIT 1) WHERE c.is_active=1 ORDER BY c.id");
 const [accounts]=await conn.query("SELECT id,account_number,account_number_normalised,display_name,assigned_staff_id,assigned_by,assignment_confirmed_at FROM customer_accounts ORDER BY id");
 const [assignments]=await conn.query("SELECT id,client_id,account_number,assigned_staff_id,assigned_by,updated_at FROM client_assignments WHERE is_active=1 ORDER BY id");
 const [claims]=await conn.query("SELECT id,client_id,record_id,account_number FROM data_change_requests WHERE request_type IN ('claim_client','claim_account') AND status IN ('pending_manager','pending_owner') ORDER BY id");
 const [fixed]=await conn.query("SELECT id,account_id,account_number,linked_mobile_account_number FROM fixed_accounts ORDER BY id");
 const [open]=await conn.query("SELECT id,client_id FROM tk2m_upgrade_worklist_items WHERE status NOT IN ('upgraded','declined') ORDER BY id");
 return {staff,lines,accounts,assignments,claims,fixed,open};
}
// Build connected account groups rather than moving one SIM from a multi-line account.
function groups(data){
 const rows=data.lines, parent=new Map(),keys=new Map(),duplicates=new Set();
 function root(i){let r=i;while(parent.get(r)!==r)r=parent.get(r);while(parent.get(i)!==i){const j=parent.get(i);parent.set(i,r);i=j;}return r;}
 function join(a,b){a=root(a);b=root(b);if(a!==b)parent.set(Math.max(a,b),Math.min(a,b));}
 const tokens=r=>[num(r.account_id)?'a:'+num(r.account_id):'',norm(r.account_number)?'n:'+norm(r.account_number):'',norm(r.master_account_number)?'n:'+norm(r.master_account_number):'',clean(r.master_customer_key)?'m:'+clean(r.master_customer_key):''].filter(Boolean);
 const accById=new Map(data.accounts.map(a=>[num(a.id),a]));
 const accByNum=new Map();
 for(const a of data.accounts){const n=norm(a.account_number_normalised||a.account_number);if(n){if(!accByNum.has(n))accByNum.set(n,[]);accByNum.get(n).push(a);}}
 for(const r of rows){const i=num(r.id);if(!i)throw fail(409,'Invalid line identity.');if(parent.has(i))duplicates.add(i);else parent.set(i,i);}
 for(const r of rows){
  const i=num(r.id),t=tokens(r),a=accById.get(num(r.account_id));
  if(a&&norm(a.account_number_normalised||a.account_number))t.push('n:'+norm(a.account_number_normalised||a.account_number));
  for(const k of t.slice())if(k.startsWith('n:'))for(const x of accByNum.get(k.slice(2))||[])t.push('a:'+num(x.id));
  for(const k of new Set(t)){if(keys.has(k))join(i,keys.get(k));else keys.set(k,i);}
 }
 const grouped=new Map();
 for(const r of rows){const k=root(num(r.id));if(!grouped.has(k))grouped.set(k,[]);grouped.get(k).push(r);}
 const result=[];
 for(const rs of grouped.values()){
  const johnny=rs.filter(r=>num(r.assigned_staff_id)===SOURCE&&r.customer_type==='individual');
  if(!johnny.length)continue;
  const ids=[...new Set(rs.map(r=>num(r.id)))].sort((a,b)=>a-b),set=new Set(ids),nums=new Set(),aids=new Set(),masters=new Set();
  for(const r of rs){
   for(const n of [r.account_number,r.master_account_number])if(norm(n))nums.add(norm(n));
   if(num(r.account_id))aids.add(num(r.account_id));if(clean(r.master_customer_key))masters.add(clean(r.master_customer_key));
  }
  const accounts=data.accounts.filter(a=>aids.has(num(a.id))||nums.has(norm(a.account_number_normalised||a.account_number)));
  for(const a of accounts){aids.add(num(a.id));if(norm(a.account_number_normalised||a.account_number))nums.add(norm(a.account_number_normalised||a.account_number));}
  const assignments=data.assignments.filter(a=>set.has(num(a.client_id))||nums.has(norm(a.account_number)));
  const pending=data.claims.filter(a=>set.has(num(a.client_id))||aids.has(num(a.record_id))||nums.has(norm(a.account_number)));
  const linkedFixed=data.fixed.filter(a=>aids.has(num(a.account_id))||nums.has(norm(a.account_number))||nums.has(norm(a.linked_mobile_account_number)));
  const open=data.open.filter(a=>set.has(num(a.client_id)));
  const reasons=[];
  if(rs.length!==ids.length||ids.some(i=>duplicates.has(i)))reasons.push('Conflicting master line records');
  if(rs.some(r=>r.customer_type!=='individual'))reasons.push('Mixed or unclassified account');
  if(rs.some(r=>num(r.assigned_staff_id)!==SOURCE))reasons.push('Other staff ownership on linked lines');
  if(accounts.length>1||nums.size>1||masters.size>1||aids.size>1||rs.some(r=>String(r.master_link_state||'').includes('conflict')))reasons.push('Conflicting account links');
  if([...aids].some(i=>!accounts.some(a=>num(a.id)===i)))reasons.push('Missing linked account');
  if(!nums.size&&!aids.size)reasons.push('Account identity requires review');
  if(accounts.some(a=>num(a.assigned_staff_id)&&num(a.assigned_staff_id)!==SOURCE))reasons.push('Account owner differs');
  if(assignments.some(a=>num(a.assigned_staff_id)!==SOURCE||(num(a.client_id)&&!set.has(num(a.client_id)))))reasons.push('Conflicting or historical assignment in account');
  if(pending.length)reasons.push('Pending ownership request');
  if(linkedFixed.length)reasons.push('Linked fixed service');
  if(open.length)reasons.push('Open upgrade worklist');
  const display=johnny.map(r=>({id:num(r.id),name:clean(r.client_name)||'Unnamed individual',phoneSuffix:clean(r.cell_number).slice(-4),upgrade:r.upgrade_date||null}));
  const accountRef=[...nums][0]||'';
  const name=accounts.length===1?clean(accounts[0].display_name)||display[0].name:display[0].name;
  // Never render names belonging to blocked, differently assigned customer rows.
  result.push({id:ids[0],name:reasons.length?display[0].name:name,ref:accountRef,lines:display,eligible:!reasons.length,reasons,ids,rows:rs,accounts,assignments,pending,linkedFixed,open});
 }
 return result.sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id);
}
function selection(data,actor,rawIds,target,now=Date.now()){
 if(!allowed(actor,data.staff,now))throw fail(403,'This temporary page is restricted to the authorised owners.');
 const ids=(Array.isArray(rawIds)?rawIds:[rawIds]).map(num);
 const recipient=targets(data.staff).find(s=>s.id===num(target));
 if(!recipient||!ids.length||ids.some(i=>!i)||new Set(ids).size!==ids.length||ids.length>MAX_GROUPS)throw fail(400,'Select one eligible recipient and 1 to '+MAX_GROUPS+' different accounts.');
 const all=groups(data),selected=ids.map(i=>all.find(g=>g.id===i));
 if(selected.some(g=>!g||!g.eligible))throw fail(409,'One or more selected accounts are no longer eligible. Refresh the list.');
 selected.sort((a,b)=>a.id-b.id);
 const count=selected.reduce((n,g)=>n+g.ids.length,0);
 if(count>MAX_LINES)throw fail(400,'Select no more than '+MAX_LINES+' lines per batch.');
 const fingerprint=hash({actor:num(actor.id),recipient:recipient.id,groups:selected.map(g=>({id:g.id,rows:g.rows.map(r=>[num(r.id),num(r.account_id),r.account_number,r.customer_type,r.master_customer_key,r.master_account_number,num(r.assigned_staff_id),r.upgrade_date]),accounts:g.accounts,assignments:g.assignments}))});
 return {ids:selected.map(g=>g.id),selected,recipient,count,fingerprint};
}
async function preview(db,actor,ids,target,now=Date.now()){
 return selection(await load(db),actor,ids,target,now);
}
async function apply(db,actor,pending,now=Date.now()){
 if(!pending||!pending.fingerprint||now>=pending.expires||num(actor?.id)!==pending.actor)throw fail(409,'The review expired. Select the accounts again.');
 const conn=await db.getConnection();
 try{
  // SERIALIZABLE protects all linked-identity and ownership predicates during
  // this bounded transaction. Any conflict/deadlock rolls back the whole batch.
  await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
  await conn.beginTransaction();
  await conn.execute('SELECT id FROM staff_users WHERE id IN (?,?,?) ORDER BY id FOR UPDATE',[num(actor.id),SOURCE,num(pending.target)]);
  const plan=selection(await load(conn),actor,pending.ids,pending.target,now);
  if(plan.fingerprint!==pending.fingerprint)throw fail(409,'Customer allocation or account details changed. Review again; nothing was saved.');
  const actorId=num(actor.id),target=plan.recipient.id;
  for(const g of plan.selected){
   if(g.assignments.length)await conn.execute('UPDATE client_assignments SET is_active=0,updated_at=NOW() WHERE id IN ('+ph(g.assignments)+') AND is_active=1',g.assignments.map(a=>num(a.id)));
   for(const r of g.rows){
    await conn.execute("INSERT INTO client_assignments (client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()",[num(r.id),r.account_number||null,target,actorId]);
   }
   for(const a of g.accounts)await conn.execute("UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=?",[target,actorId,num(a.id)]);
   const [[check]]=await conn.execute("SELECT COUNT(DISTINCT client_id) n FROM client_assignments WHERE is_active=1 AND assigned_staff_id=? AND client_id IN ("+ph(g.ids)+")",[target,...g.ids]);
   if(Number(check.n)!==g.ids.length)throw fail(409,'Assignment verification failed; nothing was saved.');
   if(g.accounts.length){const [[checkAccount]]=await conn.execute('SELECT COUNT(*) n FROM customer_accounts WHERE assigned_staff_id=? AND id IN ('+ph(g.accounts)+')',[target,...g.accounts.map(a=>num(a.id))]);if(Number(checkAccount.n)!==g.accounts.length)throw fail(409,'Account verification failed; nothing was saved.');}
   await conn.execute("INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,'temporary_johnny_individual_reassigned','clients',?,'Owner confirmed temporary individual account reassignment',?,?)",[actorId,g.id,JSON.stringify({source_staff_id:SOURCE,client_ids:g.ids,assignment_ids:g.assignments.map(a=>num(a.id)),account_ids:g.accounts.map(a=>num(a.id)),account_owners:g.accounts.map(a=>num(a.assigned_staff_id)||null)}),JSON.stringify({target_staff_id:target,client_ids:g.ids,account_ids:g.accounts.map(a=>num(a.id)),batch:pending.fingerprint})]);
  }
  await conn.commit();return {accounts:plan.selected.length,lines:plan.count,recipient:plan.recipient.name};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
module.exports={CLOSE_AT,SOURCE,MAX_GROUPS,MAX_LINES,allowed,targets,load,groups,selection,preview,apply};
