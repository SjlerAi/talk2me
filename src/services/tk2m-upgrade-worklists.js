'use strict';

const {date,buildReport,snapshot,decodePeriods,matchesPeriod,recordedPeriodLabel,REPORT_DAY_SQL}=require('./tk2m-upgrade-report');
const PREFIX='Upgrade worklist — ';
const text=(v,n=255)=>String(v??'').trim().slice(0,n);
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const manager=u=>Boolean(u&&['owner','admin','manager'].includes(String(u.role||'').toLowerCase()));
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const eq=(a,b)=>String(a??'')===String(b??'');
const chunk=(rows,size=250)=>Array.from({length:Math.ceil(rows.length/size)},(_,i)=>rows.slice(i*size,(i+1)*size));
const placeholders=xs=>xs.map(()=>'?').join(',');
const closed=status=>status==='upgraded'||status==='declined';
const counts=rows=>({total:rows.length,completed:rows.filter(r=>r.status==='upgraded').length,declined:rows.filter(r=>r.status==='declined').length,outstanding:rows.filter(r=>!closed(r.status)).length,review:rows.filter(r=>!closed(r.status)&&r.review).length});
const assignmentJoin="LEFT JOIN client_assignments a ON a.id=(SELECT a2.id FROM client_assignments a2 WHERE a2.is_active=1 AND (a2.client_id=c.id OR (a2.account_number<>'' AND a2.account_number=c.account_number)) ORDER BY (a2.client_id=c.id) DESC,a2.updated_at DESC,a2.id DESC LIMIT 1) LEFT JOIN staff_users assigned ON assigned.id=a.assigned_staff_id AND assigned.is_active=1";
const currentFields="c.id client_id,c.is_active,c.client_name,c.cell_number,c.account_number,c.package_name,c.handset,c.contract_term_months,DATE_FORMAT(c.previous_upgrade_date,'%Y-%m-%d') raw_previous,DATE_FORMAT(c.next_upgrade_date,'%Y-%m-%d') raw_next,DATE_FORMAT(v.next_upgrade_date,'%Y-%m-%d') actionable_date,assigned.id current_staff_id";
async function clock(conn){const [[r]]=await conn.query("SELECT DATE_FORMAT(CURRENT_DATE(),'%Y-%m-%d') today");if(!date(r?.today))throw Error('Reporting date unavailable');return r.today;}
async function tx(db,fn){
 const conn=await db.getConnection();
 try{await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await conn.beginTransaction();const r=await fn(conn);await conn.commit();return r;}
 catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
async function currentRows(conn,ids){
 const result=[];
 for(const xs of chunk(ids)){
  const [rows]=await conn.execute("SELECT "+currentFields+" FROM clients c LEFT JOIN crm_v_master_actionable_upgrades v ON v.id=c.id "+assignmentJoin+" WHERE c.id IN ("+placeholders(xs)+") ORDER BY c.id",xs);
  result.push(...rows);
 }
 if(new Set(result.map(r=>id(r.client_id))).size!==result.length)throw fail(409,'Conflicting upgrade records require management review.');
 return new Map(result.map(r=>[id(r.client_id),r]));
}
async function lockClients(conn,ids){
 for(const xs of chunk([...ids].sort((a,b)=>a-b))){
  const [rows]=await conn.execute("SELECT id FROM clients WHERE id IN ("+placeholders(xs)+") ORDER BY id FOR UPDATE",xs);
  if(rows.length!==xs.length)throw fail(409,'A customer line no longer exists. Refresh the report.');
 }
}
async function lockAssignment(conn,client){
 const [rows]=await conn.execute("SELECT a.assigned_staff_id FROM client_assignments a WHERE a.is_active=1 AND (a.client_id=? OR (a.account_number<>'' AND a.account_number=?)) ORDER BY (a.client_id=?) DESC,a.updated_at DESC,a.id DESC LIMIT 1 FOR UPDATE",[client.client_id,client.account_number||'',client.client_id]);
 return id(rows[0]?.assigned_staff_id);
}
async function audit(conn,actor,action,entity,entityId,description,before,after){
 await conn.execute("INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)",[actor,action,entity,entityId,description,before==null?null:JSON.stringify(before),after==null?null:JSON.stringify(after)]);
}
function flatten(report,recipient){
 const rows=[],periods=decodePeriods(report.filters.window);
 if(!date(report.today))throw fail(409,'The report date is unavailable.');
 for(const g of report.groups||[])for(const l of g.lines||[]){
  if(!id(l.id)||id(l.assigned_staff_id)!==recipient||!date(l.next_date)||!matchesPeriod(date(l.next_date),report.today,periods))throw fail(409,'The selected report contains an invalid, out-of-period or differently assigned line.');
  rows.push({id:id(l.id),due:date(l.next_date),group:text(g.key),name:text(g.name),account:text(g.account,120),contact:text(g.contact?.name),phone:text(g.contact?.phone,80),email:text(g.contact?.email),evidence:text(g.contact?.note)});
 }
 if(!rows.length||rows.length!==report.selected||new Set(rows.map(r=>r.id)).size!==rows.length)throw fail(409,'The selected report is empty or inconsistent.');
 return rows.sort((a,b)=>a.id-b.id);
}
async function createAllocation(db,{actor,recipientId,report,requestKey,allowDelegated=false}){
 const actorId=id(actor?.id),recipient=id(recipientId);
 if((!manager(actor)&&!allowDelegated)||!actorId||!recipient||String(report.filters.staff_id)!==String(recipient)||!/^[a-f0-9]{64}$/.test(requestKey))throw fail(403,'Management authorisation and one confirmed staff recipient are required.');
 const selected=flatten(report,recipient);
 return tx(db,async conn=>{
  const [users]=await conn.execute("SELECT id,role,is_active FROM staff_users WHERE id IN (?,?) ORDER BY id FOR UPDATE",[actorId,recipient]);
  const fresh=users.find(u=>id(u.id)===actorId&&Number(u.is_active));
  if(!fresh||!users.some(u=>id(u.id)===recipient&&Number(u.is_active)))throw fail(403,'The allocating staff member or recipient is no longer active.');
  if(!manager(actor)||!manager(fresh)){
   let authorised=false;
   if(allowDelegated&&!manager(actor))try{authorised=await require('./tk2m-staff-delegations').allowedInTransaction(conn,actor,'upgrades.allocate');}catch(e){if(e.code!=='ER_NO_SUCH_TABLE')throw e;}
   if(!authorised)throw fail(403,'Internal worklist allocation is not authorised or has expired.');
  }
  const [[existing]]=await conn.execute("SELECT id,task_id,created_by,recipient_staff_id FROM tk2m_upgrade_worklists WHERE request_key=?",[requestKey]);
  if(existing){if(id(existing.created_by)!==actorId||id(existing.recipient_staff_id)!==recipient)throw fail(409,'Invalid confirmation.');return {id:id(existing.id),taskId:id(existing.task_id),replayed:true};}
  const [[reportClock]]=await conn.query('SELECT '+REPORT_DAY_SQL+' today');
  if(reportClock.today!==report.today)throw fail(409,'The reporting date changed. Run the report again.');
  await lockClients(conn,selected.map(r=>r.id));
  const current=await currentRows(conn,selected.map(r=>r.id));
  const candidates=[];
  let already=0;
  for(const r of selected){
   const live=current.get(r.id);
   if(!live||!Number(live.is_active)||id(live.current_staff_id)!==recipient||!eq(live.actionable_date,r.due)||await lockAssignment(conn,live)!==recipient)throw fail(409,'An upgrade date or staff assignment changed. Refresh the report before sending.');
   const [[prior]]=await conn.execute("SELECT id FROM tk2m_upgrade_worklist_items WHERE client_id=? AND (opportunity_date=? OR status NOT IN ('upgraded','declined')) LIMIT 1 FOR UPDATE",[r.id,r.due]);
   if(prior){already++;continue;}
   candidates.push({...r,rawPrevious:date(live.raw_previous)||null,rawNext:date(live.raw_next)||null});
  }
  if(!candidates.length)return {id:null,taskId:null,created:0,already};
  const [list]=await conn.execute("INSERT INTO tk2m_upgrade_worklists (created_by,recipient_staff_id,request_key,report_date,window_filter) VALUES (?,?,?,?,?)",[actorId,recipient,requestKey,report.today,report.filters.window==='future'?'future90':report.filters.window]);
  const listId=id(list.insertId),title=PREFIX+report.today;
  const message=candidates.length+' upgrade lines are ready in My Upgrades on My Day. Open My Upgrades and record each response. Contact attempts remain open; declined and successfully upgraded lines close their current opportunity.';
  const [task]=await conn.execute("INSERT INTO staff_tasks (type,title,message,priority,status,assigned_to,created_by,related_client_id,due_at,email_status) VALUES ('task',?,?,'normal','unread',?,?,NULL,NULL,'not_configured')",[title,message,recipient,actorId]);
  const taskId=id(task.insertId);
  if(!listId||!taskId)throw Error('Missing allocation identity');
  await conn.execute("UPDATE tk2m_upgrade_worklists SET task_id=? WHERE id=?",[taskId,listId]);
  await conn.execute("INSERT INTO staff_task_workflow (task_id,workflow_state) VALUES (?,'active')",[taskId]);
  await conn.execute("INSERT INTO staff_task_notifications (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES (?,?,?,'upgrade_worklist',?,0)",[taskId,recipient,actorId,'New CRM upgrade worklist: '+candidates.length+' lines']);
  for(const xs of chunk(candidates)){
   const values=xs.map(r=>[listId,r.id,r.due,r.rawPrevious,r.rawNext,r.group,r.name,r.account||null,r.contact||null,r.phone||null,r.email||null,r.evidence||null]);
   await conn.query("INSERT INTO tk2m_upgrade_worklist_items (worklist_id,client_id,opportunity_date,original_previous_date,original_next_date,account_key,account_name,account_reference,contact_name,contact_phone,contact_email,contact_evidence) VALUES ?",[values]);
  }
  await audit(conn,actorId,'upgrade_worklist_dispatched','tk2m_upgrade_worklists',listId,'Confirmed staff worklist sent through the CRM.',null,{recipient_staff_id:recipient,task_id:taskId,line_count:candidates.length,existing_lines:already,report_date:report.today,window:report.filters.window});
  return {id:listId,taskId,created:candidates.length,already};
 });
}
function validateOutcome(input,today){
 const outcome=text(input.outcome,30),note=text(input.note,2000);
 if(!['contacted','no_answer','follow_up','declined','upgraded'].includes(outcome)||!note)throw fail(400,'Choose an outcome and enter a note.');
 const revision=id(input.revision);if(!revision)throw fail(400,'Refresh the worklist before saving.');
 const suppliedFollow=text(input.follow_up_date,10),follow=date(suppliedFollow);
 if(suppliedFollow&&(!follow||follow<today)||outcome==='follow_up'&&!follow)throw fail(400,'Enter a valid follow-up date from today onwards.');
 if(outcome==='upgraded'){
  const actual=date(input.actual_upgrade_date),term=Number(input.term_months);
  if(!actual||actual>today||![24,36].includes(term))throw fail(400,'Enter the actual completed upgrade date and select the confirmed 24- or 36-month contract term.');
  return {outcome,note,revision,follow:null,actual,term};
 }
 // Declined closes only this opportunity. Other responses retain a retry date.
 // Default attempts to tomorrow, so Save & Next does not immediately cycle back.
 const tomorrow=new Date(Date.parse(today+'T00:00:00Z')+86400000).toISOString().slice(0,10);
 return {outcome,note,revision,follow:outcome==='declined'?null:follow||tomorrow,actual:null,term:null};
}
// The indexed audit entry links an exact item to its CRM conversation.
// Neither free text nor notification retention controls the call hold.
const reviewJoin=` LEFT JOIN staff_tasks review_task ON review_task.id=(
 SELECT CAST(JSON_VALUE(al.after_json,'$.task_id') AS UNSIGNED)
 FROM audit_log al WHERE al.entity_type='upgrade_item' AND al.entity_id=i.id
 AND al.action_type='upgrade_owner_request' ORDER BY al.id DESC LIMIT 1
) `;
const pendingReview="review_task.status IN ('unread','seen','in_progress')";
const reviewFields="review_task.id review_task_id,review_task.status review_status,IF("+pendingReview+",1,0) awaiting_owner,";
const requests=new Map([
 ['request_transfer','Transfer line to another customer'],
 ['request_cancel','Verify line cancellation'],
 ['request_delete','Review deletion request']
]);
function validateRequest(input){
 const revision=id(input.revision);
 const note=typeof input.note==='string'?input.note.trim():'';
 const destination=typeof input.destination==='string'?input.destination.trim():'';
 if(!revision||!note||input.note.length>2000)throw fail(400,'Enter a reason and refresh if the form has expired.');
 if(input.outcome==='request_transfer'&&(!destination||destination.length>160))throw fail(400,'Identify the proposed destination customer.');
 if(input.follow_up_date||input.actual_upgrade_date||input.term_months)throw fail(400,'Record requests cannot include a call or contract change.');
 return {revision,note,outcome:input.outcome,destination:input.outcome==='request_transfer'?destination:null};
}
async function requestOwnerReview(conn,actorId,item,data){
 const [owners]=await conn.execute("SELECT id FROM staff_users WHERE role='owner' AND is_active=1 AND deleted_at IS NULL ORDER BY id LIMIT 2 FOR UPDATE");
 if(owners.length!==1)throw fail(409,'A single active CRM owner could not be identified. No request was sent.');
 const owner=id(owners[0].id),line=id(item.id),client=id(item.client_id),list=id(item.worklist_id);
 const title=requests.get(data.outcome)+' • Worklist #'+list+' / item #'+line;
 const message=[
  'Customer line #'+client+'. Review the linked customer record before acting.',
  data.destination?'Proposed customer: '+data.destination:null,
  'Reason: '+data.note,
  'Reply with your decision. Completing this task releases the call hold. It does not change or delete a customer. Only the owner may consider deletion under CRM protections.'
 ].filter(Boolean).join('\n');
 const [task]=await conn.execute("INSERT INTO staff_tasks (type,title,message,priority,status,assigned_to,created_by,related_client_id,due_at,email_status) VALUES ('task',?,?,'high','unread',?,?,?,NULL,'not_configured')",[title,message,owner,actorId,client]);
 const taskId=id(task.insertId);
 if(!taskId)throw Error('Missing review task identity');
 await conn.execute("INSERT INTO staff_task_workflow (task_id,workflow_state) VALUES (?,'active')",[taskId]);
 await conn.execute("INSERT INTO staff_task_notifications (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES (?,?,?,'upgrade_owner_request',?,0)",[taskId,owner,actorId,title]);
 const [changed]=await conn.execute("UPDATE tk2m_upgrade_worklist_items SET revision=revision+1 WHERE id=? AND revision=?",[line,data.revision]);
 if(changed.affectedRows!==1)throw fail(409,'Refresh this worklist before sending.');
 await audit(conn,actorId,'upgrade_owner_request','upgrade_item',line,title,null,{worklist_id:list,client_id:client,request:data.outcome,task_id:taskId,owner_id:owner,revision:data.revision+1});
 return {requestTaskId:taskId};
}
async function recordOutcome(db,{actor,worklistId,itemId,input}){
 const actorId=id(actor?.id),listId=id(worklistId),lineId=id(itemId);
 if(!actorId||!listId||!lineId)throw fail(404,'Worklist item not found.');
 return tx(db,async conn=>{
  const [[staff]]=await conn.execute("SELECT id,is_active FROM staff_users WHERE id=? FOR UPDATE",[actorId]);
  if(!staff||!Number(staff.is_active))throw fail(403,'Your staff account is not active.');
  const [[list]]=await conn.execute("SELECT * FROM tk2m_upgrade_worklists WHERE id=? FOR UPDATE",[listId]);
  if(!list||id(list.recipient_staff_id)!==actorId)throw fail(403,'Only the assigned staff member can record this work.');
  const [[identity]]=await conn.execute("SELECT client_id FROM tk2m_upgrade_worklist_items WHERE id=? AND worklist_id=?",[lineId,listId]);
  if(!identity)throw fail(404,'Worklist item not found.');
  await lockClients(conn,[id(identity.client_id)]);
  const [[item]]=await conn.execute("SELECT *,DATE_FORMAT(opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(original_next_date,'%Y-%m-%d') old_next FROM tk2m_upgrade_worklist_items WHERE id=? AND worklist_id=? FOR UPDATE",[lineId,listId]);
  if(!item)throw fail(404,'Worklist item not found.');
  const today=await clock(conn),data=requests.has(input.outcome)?validateRequest(input):validateOutcome(input,today);
  if(closed(item.status)||Number(item.revision)!==data.revision)throw fail(409,'This item has already been changed. Refresh the worklist.');
  const live=(await currentRows(conn,[id(item.client_id)])).get(id(item.client_id));
  if(!live||!Number(live.is_active)||id(live.current_staff_id)!==actorId||await lockAssignment(conn,live)!==actorId)throw fail(403,'This line is no longer assigned to you. Ask management to review it.');
  if(!eq(live.actionable_date,item.due)||!eq(live.raw_previous,item.old_previous)||!eq(live.raw_next,item.old_next))throw fail(409,'Contract evidence changed after allocation. Management must review this item.');
  const [[review]]=await conn.execute("SELECT "+reviewFields+"i.id FROM tk2m_upgrade_worklist_items i"+reviewJoin+"WHERE i.id=?",[lineId]);
  if(Number(review.awaiting_owner))throw fail(409,'This line is already waiting for owner review. Open the existing request.');
  if(requests.has(data.outcome))return requestOwnerReview(conn,actorId,item,data);
  let next=null;
  if(data.outcome==='upgraded'){
   if(live.raw_previous&&data.actual<=live.raw_previous)throw fail(400,'The actual upgrade date must be later than the recorded previous upgrade date.');
   const [[calculated]]=await conn.execute("SELECT DATE_FORMAT(DATE_ADD(?,INTERVAL ? MONTH),'%Y-%m-%d') next_date",[data.actual,data.term]);
   next=date(calculated.next_date);
   if(!next||next<=today||next<=item.due)throw fail(409,'The calculated next date does not advance the current opportunity. Management must review the contract.');
   const [change]=await conn.execute("UPDATE clients SET previous_upgrade_date=?,contract_term_months=?,next_upgrade_date=?,upgrade_date=?,updated_at=NOW() WHERE id=? AND is_active=1",[data.actual,data.term,next,next,item.client_id]);
   if(change.affectedRows!==1)throw Error('Customer upgrade update failed');
   const verified=(await currentRows(conn,[id(item.client_id)])).get(id(item.client_id));
   if(!verified||verified.raw_previous!==data.actual||verified.raw_next!==next||verified.actionable_date!==next||Number(verified.contract_term_months)!==data.term)throw fail(409,'The verified upgrade register did not reflect the new contract dates. Nothing was saved; management review is required.');
  }
  const complete=data.outcome==='upgraded',revision=data.revision+1;
  const [updated]=await conn.execute("UPDATE tk2m_upgrade_worklist_items SET status=?,revision=?,last_note=?,follow_up_date=?,actual_upgrade_date=?,new_next_date=?,new_term_months=?,completed_by=?,completed_at="+(complete?'NOW()':'NULL')+" WHERE id=? AND revision=?",[data.outcome,revision,data.note,data.follow,data.actual,next,data.term,complete?actorId:null,lineId,data.revision]);
  if(updated.affectedRows!==1)throw fail(409,'This item changed. Refresh before saving.');
  await conn.execute("INSERT INTO tk2m_upgrade_worklist_events (item_id,actor_staff_id,revision,outcome,note,follow_up_date,actual_upgrade_date,next_upgrade_date,term_months) VALUES (?,?,?,?,?,?,?,?,?)",[lineId,actorId,revision,data.outcome,data.note,data.follow,data.actual,next,data.term]);
  await audit(conn,actorId,complete?'upgrade_worklist_contract_completed':'upgrade_worklist_outcome','clients',id(item.client_id),complete?'Confirmed upgrade and next contract date saved atomically.':'Upgrade work outcome recorded; contract dates unchanged.',{status:item.status,previous_upgrade_date:live.raw_previous,next_upgrade_date:live.raw_next},{worklist_id:listId,item_id:lineId,revision,status:data.outcome,actual_upgrade_date:data.actual,next_upgrade_date:next,term_months:data.term,follow_up_date:data.follow});
  const [[remaining]]=await conn.execute("SELECT SUM(status NOT IN ('upgraded','declined')) n,SUM(status='upgraded') upgraded,SUM(status='declined') declined FROM tk2m_upgrade_worklist_items WHERE worklist_id=?",[listId]);
  const done=Number(remaining.n)===0;
  const completion=Number(remaining.declined)>0?'All individual upgrade lines resolved: '+Number(remaining.upgraded)+' successful, '+Number(remaining.declined)+' declined.':'All individual upgrade lines have verified contract updates.';
  await conn.execute("UPDATE staff_tasks SET status=?,seen_at=COALESCE(seen_at,NOW()),started_at=COALESCE(started_at,NOW()),completed_at="+(done?'NOW()':'NULL')+",completion_note=? WHERE id=?",[done?'completed':'in_progress',done?completion:null,list.task_id]);
  await conn.execute("UPDATE staff_task_workflow SET workflow_state=?,completed_by=?,completed_at="+(done?'NOW()':'NULL')+" WHERE task_id=?",[done?(actorId===id(list.created_by)?'accepted':'awaiting_sender_ack'):'in_progress',done?actorId:null,list.task_id]);
  if(done){
   await conn.execute("INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (?,?,?)",[list.task_id,actorId,completion]);
   await conn.execute("UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW()),resolved_at=COALESCE(resolved_at,NOW()) WHERE task_id=? AND recipient_staff_id=?",[list.task_id,actorId]);
   if(actorId!==id(list.created_by))await conn.execute("INSERT INTO staff_task_notifications (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES (?,?,?,'completed',?,1)",[list.task_id,list.created_by,actorId,'All lines in the CRM upgrade worklist are completed. Review the recorded results.']);
  }
  return {status:data.outcome,next,outstanding:Number(remaining.n),done};
 });
}
async function ownerReviewTask(db,task){
 if(!id(task?.related_client_id))return false;
 const [[row]]=await db.execute(`SELECT 1 found FROM audit_log al
 WHERE al.entity_type='upgrade_item' AND al.action_type='upgrade_owner_request'
 AND CAST(JSON_VALUE(al.after_json,'$.task_id') AS UNSIGNED)=? LIMIT 1`,[id(task.id)]);
 return !!row;
}
async function taskWorklistId(db,task){
 if(!task||!String(task.title||'').startsWith(PREFIX))return null;
 const [[r]]=await db.execute('SELECT id FROM tk2m_upgrade_worklists WHERE task_id=?',[id(task.id)]);
 return id(r?.id);
}
async function teamVisibility(db,user,allowDelegated=false){
 if(manager(user))return true;
 if(!allowDelegated)return false;
 try{return await require('./tk2m-staff-delegations').allowed(db,user,'upgrades.oversight');}
 catch(e){if(e.code==='ER_NO_SUCH_TABLE')return false;throw e;}
}
async function listHeader(db,user,worklistId,teamRead=false){
 const [[r]]=await db.execute("SELECT w.*,s.full_name staff_name,m.full_name creator_name,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day FROM tk2m_upgrade_worklists w LEFT JOIN staff_users s ON s.id=w.recipient_staff_id LEFT JOIN staff_users m ON m.id=w.created_by WHERE w.id=?",[id(worklistId)]);
 if(!r)throw fail(404,'Worklist not found.');
 if(!manager(user)&&!teamRead&&id(r.recipient_staff_id)!==id(user.id))throw fail(403,'This worklist is not assigned to you.');
 return r;
}
async function markOpened(db,user,list){
 const actor=id(user?.id);if(actor!==id(list.recipient_staff_id))return;
 return tx(db,async conn=>{
  const [seen]=await conn.execute("UPDATE staff_tasks SET status='seen',seen_at=COALESCE(seen_at,NOW()) WHERE id=? AND assigned_to=? AND status='unread'",[list.task_id,actor]);
  await conn.execute("UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW()) WHERE task_id=? AND recipient_staff_id=? AND action_required=0",[list.task_id,actor]);
  if(seen.affectedRows===1){
   await conn.execute("INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (?,?,?)",[list.task_id,actor,'Opened CRM upgrade worklist']);
   if(actor!==id(list.created_by))await conn.execute("INSERT INTO staff_task_notifications (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES (?,?,?,'seen',?,0)",[list.task_id,list.created_by,actor,'The assigned staff member opened the CRM upgrade worklist.']);
  }
 });
}
async function readWorklist(db,user,worklistId,{allowDelegated=false}={}){
 const teamRead=await teamVisibility(db,user,allowDelegated);
 const list=await listHeader(db,user,worklistId,teamRead);
 const [items]=await db.execute("SELECT i.*,"+reviewFields+"DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,DATE_FORMAT(i.follow_up_date,'%Y-%m-%d') follow_day,DATE_FORMAT(i.actual_upgrade_date,'%Y-%m-%d') actual_day,DATE_FORMAT(i.new_next_date,'%Y-%m-%d') next_day,"+currentFields+" FROM tk2m_upgrade_worklist_items i LEFT JOIN clients c ON c.id=i.client_id LEFT JOIN crm_v_master_actionable_upgrades v ON v.id=c.id "+assignmentJoin+reviewJoin+"WHERE i.worklist_id=? ORDER BY i.account_name,i.account_key,i.opportunity_date,i.id",[id(list.id)]);
 if(new Set(items.map(r=>id(r.id))).size!==items.length)throw fail(409,'Conflicting upgrade rows require review.');
 const groups=new Map();
 const rows=items.map(r=>{
  const assigned=Number(r.is_active)&&id(r.current_staff_id)===id(list.recipient_staff_id);
  const review=!closed(r.status)&&(!assigned||!eq(r.actionable_date,r.due)||!eq(r.raw_previous,r.old_previous)||!eq(r.raw_next,r.old_next));
  if(!teamRead&&!assigned)return {id:r.id,status:r.status,review:true,restricted:true,account_key:'restricted',account_name:'Assignment changed — management review'};
  return {...r,review,canEdit:!Number(r.awaiting_owner)&&id(user.id)===id(list.recipient_staff_id)&&!closed(r.status)&&!review};
 });
 for(const r of rows){if(!groups.has(r.account_key))groups.set(r.account_key,{name:r.account_name,account:r.account_reference,contact:r.contact_name,phone:r.contact_phone,email:r.contact_email,evidence:r.contact_evidence,items:[]});groups.get(r.account_key).items.push(r);}
 return {list:{...list,period_label:recordedPeriodLabel(list.window_filter)},groups:[...groups.values()],counts:counts(rows),teamRead};
}
async function dashboard(db,user,{allowDelegated=false}={}){
 const all=await teamVisibility(db,user,allowDelegated),params=all?[]:[id(user.id)];
 const [lists]=await db.execute("SELECT w.id,w.task_id,w.recipient_staff_id,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day,w.window_filter,s.full_name staff_name,t.status task_status,t.seen_at,COUNT(i.id) total,SUM(i.status='upgraded') completed,SUM(i.status='declined') declined,SUM(i.status NOT IN ('upgraded','declined')) outstanding,SUM(i.status='upgraded' AND DATE(i.completed_at)=CURRENT_DATE()) completed_today FROM tk2m_upgrade_worklists w JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id LEFT JOIN staff_users s ON s.id=w.recipient_staff_id LEFT JOIN staff_tasks t ON t.id=w.task_id "+(all?'':'WHERE w.recipient_staff_id=? ')+"GROUP BY w.id,w.task_id,w.recipient_staff_id,w.report_date,w.window_filter,s.full_name,t.status,t.seen_at ORDER BY w.id DESC",params);
 const byStaff=new Map();
 function staff(k,name){const key=id(k)||0;if(!byStaff.has(key))byStaff.set(key,{id:key,name:name||'Unassigned',actionable:0,overdue:0,total:0,completed:0,declined:0,outstanding:0,completed_today:0,not_sent:0,overdue_not_sent:0,review:0});return byStaff.get(key);}
 for(const l of lists){const row=staff(l.recipient_staff_id,l.staff_name);for(const key of ['total','completed','declined','outstanding','completed_today'])row[key]+=Number(l[key]||0);}
 if(all){
  const snap=await snapshot(db),report=buildReport(snap),[open]=await db.query("SELECT i.client_id,i.status,DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.status<>'upgraded'");
  const action=new Map(snap.actions.map(r=>[id(r.id),r])),raw=new Map(snap.clients.map(r=>[id(r.id),r])),allocated=new Set(open.filter(r=>!closed(r.status)||eq(action.get(id(r.client_id))?.next_date,r.due)).map(r=>id(r.client_id)));
  for(const r of open){if(closed(r.status))continue;const a=action.get(id(r.client_id)),c=raw.get(id(r.client_id));if(!a||!c||id(a.assigned_staff_id)!==id(r.recipient_staff_id)||!eq(a.next_date,r.due)||!eq(c.previous_date,r.old_previous)||!eq(c.next_date,r.old_next))staff(r.recipient_staff_id).review++;}
  for(const g of report.groups)for(const l of g.lines){const row=staff(l.assigned_staff_id,l.staff);row.actionable++;if(l.status==='Overdue')row.overdue++;if(!allocated.has(id(l.id))){row.not_sent++;if(l.status==='Overdue')row.overdue_not_sent++;}}
 }
 return {management:all,lists:lists.map(l=>({...l,period_label:recordedPeriodLabel(l.window_filter)})),staff:[...byStaff.values()].sort((a,b)=>a.name.localeCompare(b.name))};
}
// Read the immutable outcome ledger, not just the latest status of a line.
// Use the same recording calendar as NOW()/CURRENT_DATE() in the CRM database.
// A repeated contact is another recorded action, not another unique customer line.
async function dailyActivity(db,user,{day,page,allowDelegated=false}={}){
 if(!await teamVisibility(db,user,allowDelegated))throw fail(403,'Management access is required.');
 const conn=await db.getConnection();
 const pageSize=50;
 try{
  await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await conn.beginTransaction();
  const today=await clock(conn),selected=day==null||day===''?today:date(day);
  if(!selected||selected>today)throw fail(400,'Select a valid activity date up to today.');
  const range="e.recorded_at>=? AND e.recorded_at<DATE_ADD(?,INTERVAL 1 DAY)";
  const [actors]=await conn.query("SELECT id,full_name FROM staff_users WHERE is_active=1 ORDER BY full_name,id");
  const [rows]=await conn.execute("SELECT e.actor_staff_id id,s.full_name name,COUNT(*) actions,COUNT(DISTINCT i.client_id) lines_touched,SUM(e.outcome='contacted') contacted,SUM(e.outcome='no_answer') no_answer,SUM(e.outcome='follow_up') follow_up,SUM(e.outcome='declined') declined,SUM(e.outcome='upgraded') upgraded,DATE_FORMAT(MAX(e.recorded_at),'%H:%i:%s') last_action FROM tk2m_upgrade_worklist_events e JOIN tk2m_upgrade_worklist_items i ON i.id=e.item_id LEFT JOIN staff_users s ON s.id=e.actor_staff_id WHERE "+range+" GROUP BY e.actor_staff_id,s.full_name ORDER BY s.full_name,e.actor_staff_id",[selected,selected]);
  const keys=['actions','lines_touched','contacted','no_answer','follow_up','declined','upgraded'];
  const empty=(n,name)=>({id:Number(n),name:name||'Former staff #'+n,...Object.fromEntries(keys.map(k=>[k,0])),last_action:null});
  const staff=new Map(actors.map(r=>[Number(r.id),empty(r.id,r.full_name)]));
  for(const r of rows){const row=empty(r.id,r.name);for(const key of keys)row[key]=Number(r[key]||0);row.last_action=r.last_action;staff.set(row.id,row);}
  const totals=Object.fromEntries(keys.map(k=>[k,[...staff.values()].reduce((n,r)=>n+r[k],0)]));
  // Distinct lines across staff are not the sum of per-staff distinct lines.
  const [[unique]]=await conn.execute("SELECT COUNT(DISTINCT i.client_id) n FROM tk2m_upgrade_worklist_events e JOIN tk2m_upgrade_worklist_items i ON i.id=e.item_id WHERE "+range,[selected,selected]);
  totals.lines_touched=Number(unique.n);
  const pages=Math.max(1,Math.ceil(totals.actions/pageSize));
  const requested=Number(page),current=Number.isSafeInteger(requested)&&requested>0?Math.min(requested,pages):1;
  const [events]=await conn.execute("SELECT e.id,e.actor_staff_id,s.full_name staff_name,i.worklist_id,i.id item_id,i.account_name,c.client_name,e.outcome,e.note,DATE_FORMAT(e.recorded_at,'%H:%i:%s') recorded_time,DATE_FORMAT(e.follow_up_date,'%Y-%m-%d') follow_day,DATE_FORMAT(e.actual_upgrade_date,'%Y-%m-%d') actual_day,DATE_FORMAT(e.next_upgrade_date,'%Y-%m-%d') next_day,e.term_months FROM tk2m_upgrade_worklist_events e JOIN tk2m_upgrade_worklist_items i ON i.id=e.item_id LEFT JOIN clients c ON c.id=i.client_id LEFT JOIN staff_users s ON s.id=e.actor_staff_id WHERE "+range+" ORDER BY e.recorded_at DESC,e.id DESC LIMIT ? OFFSET ?",[selected,selected,pageSize,(current-1)*pageSize]);
  await conn.commit();
  return {day:selected,today,staff:[...staff.values()].sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id),totals,events,page:current,pages,pageSize};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
// All allocations share one personal queue. Counts never include another
// employee's allocation, even for a manager. The immutable ledger remains
// the sole source of outcome history; no copies of worklist rows are created.
const openStatus="i.status NOT IN ('upgraded','declined')";
const readyStatus="(i.status='pending' OR (i.status IN ('contacted','no_answer','follow_up') AND (i.follow_up_date IS NULL OR i.follow_up_date<=CURRENT_DATE())))";
const callable=condition=>"("+condition+") AND NOT COALESCE("+pendingReview+",0)";
const queueConditions={ready:callable(readyStatus),new:callable("i.status='pending'"),retry:callable("i.status IN ('contacted','no_answer')"),follow_up:callable("i.status='follow_up'"),requests:pendingReview,all:openStatus};
async function myUpgradeSummary(db,user){
 const actor=id(user?.id);if(!actor)throw fail(403,'Sign in to My Upgrades.');
 const [[row]]=await db.execute("SELECT DATE_FORMAT(CURRENT_DATE(),'%Y-%m-%d') today,COUNT(i.id) total,COUNT(DISTINCT CASE WHEN "+openStatus+" THEN i.client_id END) outstanding,SUM("+queueConditions.ready+") ready,SUM("+queueConditions.new+") new_count,SUM("+queueConditions.retry+") retry,SUM("+queueConditions.follow_up+") follow_up,SUM("+openStatus+" AND "+pendingReview+") requests,SUM(i.status='upgraded') upgraded,SUM(i.status='declined') declined FROM tk2m_upgrade_worklists w LEFT JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id"+reviewJoin+"WHERE w.recipient_staff_id=?",[actor]);
 const summary={today:row.today};for(const key of ['total','outstanding','ready','new_count','retry','follow_up','requests','upgraded','declined'])summary[key]=Number(row[key]||0);
 return summary;
}
async function personalQueue(db,user,{queue='ready',item,after,worklist}={}){
 const actor=id(user?.id);if(!actor)throw fail(403,'Sign in to My Upgrades.');
 const [[staff]]=await db.execute("SELECT id,is_active FROM staff_users WHERE id=?",[actor]);
 if(!staff||!Number(staff.is_active))throw fail(403,'Your staff account is not active.');
 if(!Object.prototype.hasOwnProperty.call(queueConditions,queue))throw fail(400,'Unknown upgrade queue.');
 const summary=await myUpgradeSummary(db,user);
 const base="SELECT i.id,i.worklist_id,i.client_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id"+reviewJoin+"WHERE w.recipient_staff_id=? AND "+openStatus;
 let chosen;
 if(item!=null&&item!==''){
  if(!id(item))throw fail(404,'Upgrade line not found.');
  [[chosen]]=await db.execute(base+" AND i.id=?",[actor,id(item)]);
  if(!chosen)throw fail(404,'This open upgrade line is not assigned to you.');
 }else{
  const skip=id(after),prefer=id(worklist);
  const where=base+" AND "+queueConditions[queue]+(skip?" AND i.id<>?":"");
  const params=skip?[actor,skip]:[actor];
  // Start with the selected notification's list, then continue across all
  // allocations. Stable keyset ordering permits Skip without losing the line.
  [[chosen]]=await db.execute(where+" ORDER BY (i.worklist_id=?) DESC,(i.id>?) DESC,i.id LIMIT 1",[...params,prefer||0,skip||0]);
 }
 if(!chosen)return {summary,queue,item:null};
 const list=await listHeader(db,user,id(chosen.worklist_id));
 if(id(list.recipient_staff_id)!==actor)throw fail(403,'This worklist is not assigned to you.');
 const [rows]=await db.execute("SELECT "+reviewFields+"i.id,i.worklist_id,i.client_id,i.status,i.revision,i.last_note,i.contact_name,i.contact_phone,i.contact_evidence,DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,DATE_FORMAT(i.follow_up_date,'%Y-%m-%d') follow_day,"+currentFields+" FROM tk2m_upgrade_worklist_items i LEFT JOIN clients c ON c.id=i.client_id LEFT JOIN crm_v_master_actionable_upgrades v ON v.id=c.id "+assignmentJoin+reviewJoin+"WHERE i.id=? AND i.worklist_id=?",[id(chosen.id),id(list.id)]);
 if(rows.length!==1)throw fail(409,'Conflicting upgrade records require management review.');
 const r=rows[0];if(closed(r.status))throw fail(409,'This line has already been resolved. Refresh My Upgrades.');
 const assigned=Number(r.is_active)&&id(r.current_staff_id)===actor;
 const review=!assigned||!eq(r.actionable_date,r.due)||!eq(r.raw_previous,r.old_previous)||!eq(r.raw_next,r.old_next);
 await markOpened(db,user,list);
 const safe={id:id(r.id),worklist_id:id(r.worklist_id),status:r.status,review:!!review,restricted:!assigned};
 if(review)return {summary,queue,item:safe};
 return {summary,queue,item:{...safe,reviewTaskId:id(r.review_task_id),reviewStatus:r.review_status,awaitingOwner:!!Number(r.awaiting_owner),canEditLine:['owner','manager'].includes(user.role),revision:Number(r.revision),client_id:id(r.client_id),client_name:r.client_name,cell_number:r.cell_number,account_number:r.account_number,package_name:r.package_name,handset:r.handset,contact_name:r.contact_name,contact_phone:r.contact_phone,contact_evidence:r.contact_evidence,due:r.due,raw_next:r.raw_next,follow_day:r.follow_day,last_note:r.last_note}};
}
// Project the existing follow-up dates onto the daily calendar. No second
// follow-up row or task is created; changing the outcome/date changes this
// projection automatically. Keep changed assignments/evidence out of staff view.
async function upgradeFollowUpEvents(db,user,{start,end,team=false,basePath=''}){
 const actor=id(user?.id);if(!actor)return [];
 const showTeam=team&&manager(user);
 const [tables]=await db.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('tk2m_upgrade_worklists','tk2m_upgrade_worklist_items')");
 if(tables.length!==2)return [];
 const [rows]=await db.execute("SELECT i.id,i.worklist_id,i.status,i.last_note,DATE_FORMAT(i.follow_up_date,'%Y-%m-%d') follow_day,DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,w.recipient_staff_id,assigned.full_name assigned_name,"+currentFields+" FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id JOIN clients c ON c.id=i.client_id LEFT JOIN crm_v_master_actionable_upgrades v ON v.id=c.id "+assignmentJoin+reviewJoin+"WHERE NOT COALESCE("+pendingReview+",0) AND i.status IN ('contacted','no_answer','follow_up') AND i.follow_up_date BETWEEN ? AND ?"+(showTeam?'':' AND w.recipient_staff_id=?'),showTeam?[start,end]:[start,end,actor]);
 const multiplicity=new Map(),seen=new Set(),events=[];
 for(const r of rows)multiplicity.set(id(r.id),(multiplicity.get(id(r.id))||0)+1);
 for(const r of rows){
  if(multiplicity.get(id(r.id))!==1||seen.has(id(r.id))||!Number(r.is_active)||id(r.current_staff_id)!==id(r.recipient_staff_id)||!eq(r.actionable_date,r.due)||!eq(r.raw_previous,r.old_previous)||!eq(r.raw_next,r.old_next))continue;
  seen.add(id(r.id));events.push({id:'upgrade-followup:'+r.id,source:'upgrade-followup',sourceId:id(r.id),type:'follow-up',title:'Upgrade follow-up · '+(r.client_name||'Customer'),details:r.last_note||'',date:r.follow_day,time:null,status:'open',assignedTo:id(r.recipient_staff_id),assignedName:r.assigned_name,clientId:id(r.client_id),clientName:r.client_name,url:id(r.recipient_staff_id)===actor?basePath+'/my-upgrades?item='+id(r.id):basePath+'/upgrade-worklists/'+id(r.worklist_id)+'#item-'+id(r.id),editable:false});
 }
 return events;
}
module.exports={PREFIX,ownerReviewTask,manager,teamVisibility,id,fail,flatten,validateOutcome,createAllocation,recordOutcome,taskWorklistId,markOpened,readWorklist,dashboard,dailyActivity,closed,myUpgradeSummary,personalQueue,upgradeFollowUpEvents};
