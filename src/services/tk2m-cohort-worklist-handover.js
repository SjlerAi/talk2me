'use strict';
// Transfer only the selected open items out of a verified owner-held upgrade
// worklist. Keep item IDs, outcome history, follow-up dates and contract data.
// The caller must hold the same serializable transaction as the allocation.
const crypto=require('node:crypto'),{id}=require('./customer-ownership-evidence');
const OWNER=1,openStatus=['pending','contacted','no_answer','follow_up'];
const fail=m=>Object.assign(new Error(m+' Nothing was transferred.'),{status:409,expose:true});
const marks=xs=>xs.map(()=>'?').join(',');
const unique=xs=>[...new Set(xs)];
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const sort=xs=>[...xs].sort((a,b)=>a-b);
const validDate=x=>/^\d{4}-\d{2}-\d{2}$/.test(String(x||''));
function verified(w){
 return Boolean(w&&id(w.id)&&id(w.client_id)&&id(w.worklist_id)&&id(w.task_id)&&id(w.created_by)&&id(w.revision)&&id(w.recipient_staff_id)&&id(w.task_recipient)===id(w.recipient_staff_id)&&w.task_type==='task'&&w.task_client_id==null&&openStatus.includes(w.status)&&['unread','seen','in_progress'].includes(w.task_status)&&['active','in_progress'].includes(w.workflow_state)&&validDate(w.report_day)&&String(w.window_filter||'').length>0);
}
const safe=w=>verified(w)&&id(w.recipient_staff_id)===OWNER;
function collect(plans){
 const groups=new Map(),seen=new Set();
 for(const p of plans)for(const a of p.accounts){
  const selected=new Set(a.selectedIds);
  for(const w of a.work||[]){
   if(!selected.has(id(w.client_id)))continue;
   if(id(w.recipient_staff_id)===p.target)continue;
   const complete=p.completeCustomer===true&&verified(w)&&id(w.recipient_staff_id)===p.source&&a.directOwners?.get(id(w.client_id))===p.source;
   if(!complete&&(p.source!==OWNER||(!safe(w)&&!(p.conflictDecision===true&&verified(w)))))throw fail('An open worklist requires a verified handover');
   const item=id(w.id);if(seen.has(item))throw fail('Worklist item scope overlaps');seen.add(item);
   const k=id(w.worklist_id)+':'+p.target;
   if(!groups.has(k))groups.set(k,{old:id(w.worklist_id),oldRecipient:id(w.recipient_staff_id),target:p.target,items:[]});
   groups.get(k).items.push(w);
  }
 }
 return [...groups.values()].sort((a,b)=>a.old-b.old||a.target-b.target);
}
async function move(c,actor,plans){
 const groups=collect(plans);
 if(!groups.length)return {items:0,lists:0};
 const oldLists=new Map();
 for(const g of groups){
  const [rows]=await c.query("SELECT w.id,w.created_by,w.recipient_staff_id,w.task_id,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day,w.window_filter,t.assigned_to task_recipient,t.type task_type,t.related_client_id task_client_id,t.status task_status,tw.workflow_state FROM tk2m_upgrade_worklists w JOIN staff_tasks t ON t.id=w.task_id JOIN staff_task_workflow tw ON tw.task_id=t.id WHERE w.id=? FOR UPDATE",[g.old]);
  if(rows.length!==1)throw fail('The original worklist or task cannot be verified');
  const old=rows[0],sample=g.items[0];
  if(!verified({...old,id:sample.id,client_id:sample.client_id,worklist_id:old.id,status:sample.status,revision:sample.revision})||id(old.recipient_staff_id)!==g.oldRecipient||id(old.task_id)!==id(sample.task_id)||old.report_day!==sample.report_day||old.window_filter!==sample.window_filter||id(old.created_by)!==id(sample.created_by))throw fail('Original worklist ownership changed');
  const itemIds=sort(g.items.map(w=>id(w.id))),[live]=await c.query("SELECT id,client_id,worklist_id,status,revision FROM tk2m_upgrade_worklist_items WHERE id IN ("+marks(itemIds)+") ORDER BY id FOR UPDATE",itemIds);
  const expected=[...g.items].sort((a,b)=>id(a.id)-id(b.id));
  const signature=xs=>xs.map(w=>[id(w.id),id(w.client_id),id(w.worklist_id),w.status,id(w.revision)]);
  if(!same(signature(live),signature(expected)))throw fail('Selected upgrade items changed');
  const request=crypto.createHash('sha256').update(JSON.stringify(['original-cohort-handover-v1',g.old,g.target,signature(expected),plans.map(p=>p.fingerprint)])).digest('hex');
  const [newList]=await c.execute("INSERT INTO tk2m_upgrade_worklists(created_by,recipient_staff_id,request_key,report_date,window_filter) VALUES(?,?,?,?,?)",[id(actor.id),g.target,request,old.report_day,old.window_filter]);
  const newId=id(newList.insertId);if(!newId)throw fail('New worklist identity missing');
  const note=g.items.length+' outstanding upgrade line(s) handed over with the original customer allocation. Existing response history, follow-ups and contract dates are preserved.';
  const [newTask]=await c.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,related_client_id,due_at,email_status) VALUES('task',?,?,'normal','unread',?,?,NULL,NULL,'not_configured')",['Upgrade worklist — '+old.report_day,note,g.target,id(actor.id)]);
  const taskId=id(newTask.insertId);if(!taskId)throw fail('New worklist task identity missing');
  const [attached]=await c.execute("UPDATE tk2m_upgrade_worklists SET task_id=? WHERE id=? AND task_id IS NULL",[taskId,newId]);if(Number(attached.affectedRows)!==1)throw fail('New task link not verified');
  await c.execute("INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(?,'active')",[taskId]);
  await c.execute("INSERT INTO staff_task_notifications(task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES(?,?,?,'upgrade_worklist',?,0)",[taskId,g.target,id(actor.id),'Upgrade worklist handover: '+g.items.length+' lines']);
  for(const w of expected){
   const [changed]=await c.execute("UPDATE tk2m_upgrade_worklist_items SET worklist_id=?,revision=revision+1 WHERE id=? AND client_id=? AND worklist_id=? AND revision=? AND status=?",[newId,id(w.id),id(w.client_id),g.old,id(w.revision),w.status]);
   if(Number(changed.affectedRows)!==1)throw fail('Upgrade item handover changed');
  }
  const [proof]=await c.query("SELECT i.id,i.client_id,i.worklist_id,i.status,i.revision,w.recipient_staff_id,w.task_id,t.assigned_to,t.status task_status FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id JOIN staff_tasks t ON t.id=w.task_id WHERE i.id IN ("+marks(itemIds)+") ORDER BY i.id FOR UPDATE",itemIds);
  if(proof.length!==expected.length||proof.some((w,i)=>id(w.id)!==id(expected[i].id)||id(w.client_id)!==id(expected[i].client_id)||id(w.worklist_id)!==newId||w.status!==expected[i].status||id(w.revision)!==id(expected[i].revision)+1||id(w.recipient_staff_id)!==g.target||id(w.task_id)!==taskId||id(w.assigned_to)!==g.target||w.task_status!=='unread'))throw fail('Handover verification failed');
  await c.execute("INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES(?,?,?,?,?,?,?)",[id(actor.id),'upgrade_worklist_handed_over','tk2m_upgrade_worklists',newId,'Original-cohort upgrade items handed over with customer allocation.',JSON.stringify({worklist_id:g.old,task_id:id(old.task_id),recipient_staff_id:g.oldRecipient,items:signature(expected)}),JSON.stringify({worklist_id:newId,task_id:taskId,recipient_staff_id:g.target,item_ids:itemIds,client_ids:expected.map(w=>id(w.client_id))})]);
  const history=oldLists.get(g.old)||{task:id(old.task_id),recipient:g.oldRecipient,moved:0};
  history.moved+=itemIds.length;oldLists.set(g.old,history);
 }
 // Complete the old *task* only if it has no remaining open work. No customer
 // outcome is marked upgraded/declined merely because it was handed over.
 for(const [old,history] of oldLists){
  const [[r]]=await c.query("SELECT COUNT(*) outstanding FROM tk2m_upgrade_worklist_items WHERE worklist_id=? AND status NOT IN ('upgraded','declined')",[old]);
  const outstanding=Number(r.outstanding);
  const note=history.moved+' outstanding upgrade item(s) handed to the newly allocated consultant(s); '+outstanding+' remain in this worklist. No upgrade outcome was changed.';
  await c.execute('INSERT INTO staff_task_comments(task_id,staff_id,comment) VALUES(?,?,?)',[history.task,id(actor.id),note]);
  if(outstanding===0){
   const [t]=await c.execute("UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),completed_at=NOW(),completion_note=? WHERE id=? AND assigned_to=? AND status IN ('unread','seen','in_progress')",[note,history.task,history.recipient]);
   if(Number(t.affectedRows)!==1)throw fail('Original empty worklist task changed');
   const [w]=await c.execute("UPDATE staff_task_workflow SET workflow_state='accepted',completed_by=?,completed_at=NOW(),acknowledged_by=?,acknowledged_at=NOW() WHERE task_id=? AND workflow_state IN ('active','in_progress')",[id(actor.id),id(actor.id),history.task]);
   if(Number(w.affectedRows)!==1)throw fail('Original worklist workflow changed');
   await c.execute("UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW()),resolved_at=COALESCE(resolved_at,NOW()) WHERE task_id=? AND recipient_staff_id=?",[history.task,history.recipient]);
  }
 }
 return {items:groups.reduce((n,g)=>n+g.items.length,0),lists:groups.length};
}
module.exports={safe,verified,collect,move};
