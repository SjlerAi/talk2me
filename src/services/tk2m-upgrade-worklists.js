'use strict';

const {date,buildReport,snapshot}=require('./tk2m-upgrade-report');
const PREFIX='Upgrade worklist — ';
const text=(v,n=255)=>String(v??'').trim().slice(0,n);
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const manager=u=>Boolean(u&&['owner','admin','manager'].includes(String(u.role||'').toLowerCase()));
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const eq=(a,b)=>String(a??'')===String(b??'');
const chunk=(rows,size=250)=>Array.from({length:Math.ceil(rows.length/size)},(_,i)=>rows.slice(i*size,(i+1)*size));
const placeholders=xs=>xs.map(()=>'?').join(',');
const counts=rows=>({total:rows.length,completed:rows.filter(r=>r.status==='upgraded').length,outstanding:rows.filter(r=>r.status!=='upgraded').length,review:rows.filter(r=>r.status!=='upgraded'&&r.review).length});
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
 const rows=[];
 for(const g of report.groups||[])for(const l of g.lines||[]){
  if(!id(l.id)||id(l.assigned_staff_id)!==recipient||!date(l.next_date))throw fail(409,'The selected report contains an invalid or differently assigned line.');
  rows.push({id:id(l.id),due:date(l.next_date),group:text(g.key),name:text(g.name),account:text(g.account,120),contact:text(g.contact?.name),phone:text(g.contact?.phone,80),email:text(g.contact?.email),evidence:text(g.contact?.note)});
 }
 if(!rows.length||rows.length!==report.selected||new Set(rows.map(r=>r.id)).size!==rows.length)throw fail(409,'The selected report is empty or inconsistent.');
 return rows.sort((a,b)=>a.id-b.id);
}
async function createAllocation(db,{actor,recipientId,report,requestKey}){
 const actorId=id(actor?.id),recipient=id(recipientId);
 if(!manager(actor)||!actorId||!recipient||String(report.filters.staff_id)!==String(recipient)||!/^[a-f0-9]{64}$/.test(requestKey))throw fail(403,'Management authorisation and one confirmed staff recipient are required.');
 const selected=flatten(report,recipient);
 return tx(db,async conn=>{
  const [users]=await conn.execute("SELECT id,role,is_active FROM staff_users WHERE id IN (?,?) ORDER BY id FOR UPDATE",[actorId,recipient]);
  if(!users.some(u=>id(u.id)===actorId&&Number(u.is_active)&&manager(u))||!users.some(u=>id(u.id)===recipient&&Number(u.is_active)))throw fail(403,'The manager or recipient is no longer active.');
  const [[existing]]=await conn.execute("SELECT id,task_id,created_by,recipient_staff_id FROM tk2m_upgrade_worklists WHERE request_key=?",[requestKey]);
  if(existing){if(id(existing.created_by)!==actorId||id(existing.recipient_staff_id)!==recipient)throw fail(409,'Invalid confirmation.');return {id:id(existing.id),taskId:id(existing.task_id),replayed:true};}
  if(await clock(conn)!==report.today)throw fail(409,'The reporting date changed. Run the report again.');
  await lockClients(conn,selected.map(r=>r.id));
  const current=await currentRows(conn,selected.map(r=>r.id));
  const candidates=[];
  let already=0;
  for(const r of selected){
   const live=current.get(r.id);
   if(!live||!Number(live.is_active)||id(live.current_staff_id)!==recipient||!eq(live.actionable_date,r.due)||await lockAssignment(conn,live)!==recipient)throw fail(409,'An upgrade date or staff assignment changed. Refresh the report before sending.');
   const [[prior]]=await conn.execute("SELECT id FROM tk2m_upgrade_worklist_items WHERE client_id=? AND (opportunity_date=? OR status<>'upgraded') LIMIT 1 FOR UPDATE",[r.id,r.due]);
   if(prior){already++;continue;}
   candidates.push({...r,rawPrevious:date(live.raw_previous)||null,rawNext:date(live.raw_next)||null});
  }
  if(!candidates.length)return {id:null,taskId:null,created:0,already};
  const [list]=await conn.execute("INSERT INTO tk2m_upgrade_worklists (created_by,recipient_staff_id,request_key,report_date,window_filter) VALUES (?,?,?,?,?)",[actorId,recipient,requestKey,report.today,report.filters.window]);
  const listId=id(list.insertId),title=PREFIX+report.today;
  const message=candidates.length+' upgrade lines are ready in your CRM worklist. Open the worklist and record each outcome. A contact attempt is not a completed upgrade.';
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
 return {outcome,note,revision,follow:follow||null,actual:null,term:null};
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
  const today=await clock(conn),data=validateOutcome(input,today);
  if(item.status==='upgraded'||Number(item.revision)!==data.revision)throw fail(409,'This item has already been changed. Refresh the worklist.');
  const live=(await currentRows(conn,[id(item.client_id)])).get(id(item.client_id));
  if(!live||!Number(live.is_active)||id(live.current_staff_id)!==actorId||await lockAssignment(conn,live)!==actorId)throw fail(403,'This line is no longer assigned to you. Ask management to review it.');
  if(!eq(live.actionable_date,item.due)||!eq(live.raw_previous,item.old_previous)||!eq(live.raw_next,item.old_next))throw fail(409,'Contract evidence changed after allocation. Management must review this item.');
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
  const [[remaining]]=await conn.execute("SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items WHERE worklist_id=? AND status<>'upgraded'",[listId]);
  const done=Number(remaining.n)===0;
  await conn.execute("UPDATE staff_tasks SET status=?,seen_at=COALESCE(seen_at,NOW()),started_at=COALESCE(started_at,NOW()),completed_at="+(done?'NOW()':'NULL')+",completion_note=? WHERE id=?",[done?'completed':'in_progress',done?'All individual upgrade lines have verified contract updates.':null,list.task_id]);
  await conn.execute("UPDATE staff_task_workflow SET workflow_state=?,completed_by=?,completed_at="+(done?'NOW()':'NULL')+" WHERE task_id=?",[done?(actorId===id(list.created_by)?'accepted':'awaiting_sender_ack'):'in_progress',done?actorId:null,list.task_id]);
  if(done){
   await conn.execute("INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (?,?,?)",[list.task_id,actorId,'All worklist lines have verified upgrade completions.']);
   await conn.execute("UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW()),resolved_at=COALESCE(resolved_at,NOW()) WHERE task_id=? AND recipient_staff_id=?",[list.task_id,actorId]);
   if(actorId!==id(list.created_by))await conn.execute("INSERT INTO staff_task_notifications (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required) VALUES (?,?,?,'completed',?,1)",[list.task_id,list.created_by,actorId,'All lines in the CRM upgrade worklist are completed. Review the recorded results.']);
  }
  return {status:data.outcome,next,outstanding:Number(remaining.n),done};
 });
}
async function taskWorklistId(db,task){
 if(!task||!String(task.title||'').startsWith(PREFIX))return null;
 const [[r]]=await db.execute('SELECT id FROM tk2m_upgrade_worklists WHERE task_id=?',[id(task.id)]);
 return id(r?.id);
}
async function listHeader(db,user,worklistId){
 const [[r]]=await db.execute("SELECT w.*,s.full_name staff_name,m.full_name creator_name,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day FROM tk2m_upgrade_worklists w LEFT JOIN staff_users s ON s.id=w.recipient_staff_id LEFT JOIN staff_users m ON m.id=w.created_by WHERE w.id=?",[id(worklistId)]);
 if(!r)throw fail(404,'Worklist not found.');
 if(!manager(user)&&id(r.recipient_staff_id)!==id(user.id))throw fail(403,'This worklist is not assigned to you.');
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
async function readWorklist(db,user,worklistId){
 const list=await listHeader(db,user,worklistId);
 const [items]=await db.execute("SELECT i.*,DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,DATE_FORMAT(i.follow_up_date,'%Y-%m-%d') follow_day,DATE_FORMAT(i.actual_upgrade_date,'%Y-%m-%d') actual_day,DATE_FORMAT(i.new_next_date,'%Y-%m-%d') next_day,"+currentFields+" FROM tk2m_upgrade_worklist_items i LEFT JOIN clients c ON c.id=i.client_id LEFT JOIN crm_v_master_actionable_upgrades v ON v.id=c.id "+assignmentJoin+" WHERE i.worklist_id=? ORDER BY i.account_name,i.account_key,i.opportunity_date,i.id",[id(list.id)]);
 if(new Set(items.map(r=>id(r.id))).size!==items.length)throw fail(409,'Conflicting upgrade rows require review.');
 const groups=new Map();
 const rows=items.map(r=>{
  const assigned=Number(r.is_active)&&id(r.current_staff_id)===id(list.recipient_staff_id);
  const review=r.status!=='upgraded'&&(!assigned||!eq(r.actionable_date,r.due)||!eq(r.raw_previous,r.old_previous)||!eq(r.raw_next,r.old_next));
  if(!manager(user)&&!assigned)return {id:r.id,status:r.status,review:true,restricted:true,account_key:'restricted',account_name:'Assignment changed — management review'};
  return {...r,review,canEdit:id(user.id)===id(list.recipient_staff_id)&&r.status!=='upgraded'&&!review};
 });
 for(const r of rows){if(!groups.has(r.account_key))groups.set(r.account_key,{name:r.account_name,account:r.account_reference,contact:r.contact_name,phone:r.contact_phone,email:r.contact_email,evidence:r.contact_evidence,items:[]});groups.get(r.account_key).items.push(r);}
 return {list,groups:[...groups.values()],counts:counts(rows)};
}
async function dashboard(db,user){
 const all=manager(user),params=all?[]:[id(user.id)];
 const [lists]=await db.execute("SELECT w.id,w.task_id,w.recipient_staff_id,DATE_FORMAT(w.report_date,'%Y-%m-%d') report_day,w.window_filter,s.full_name staff_name,t.status task_status,t.seen_at,COUNT(i.id) total,SUM(i.status='upgraded') completed,SUM(i.status<>'upgraded') outstanding,SUM(i.status='upgraded' AND DATE(i.completed_at)=CURRENT_DATE()) completed_today FROM tk2m_upgrade_worklists w JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id LEFT JOIN staff_users s ON s.id=w.recipient_staff_id LEFT JOIN staff_tasks t ON t.id=w.task_id "+(all?'':'WHERE w.recipient_staff_id=? ')+"GROUP BY w.id,w.task_id,w.recipient_staff_id,w.report_date,w.window_filter,s.full_name,t.status,t.seen_at ORDER BY w.id DESC",params);
 const byStaff=new Map();
 function staff(k,name){const key=id(k)||0;if(!byStaff.has(key))byStaff.set(key,{id:key,name:name||'Unassigned',actionable:0,overdue:0,total:0,completed:0,outstanding:0,completed_today:0,not_sent:0,overdue_not_sent:0,review:0});return byStaff.get(key);}
 for(const l of lists){const row=staff(l.recipient_staff_id,l.staff_name);for(const key of ['total','completed','outstanding','completed_today'])row[key]+=Number(l[key]||0);}
 if(all){
  const snap=await snapshot(db),report=buildReport(snap),[open]=await db.query("SELECT i.client_id,DATE_FORMAT(i.opportunity_date,'%Y-%m-%d') due,DATE_FORMAT(i.original_previous_date,'%Y-%m-%d') old_previous,DATE_FORMAT(i.original_next_date,'%Y-%m-%d') old_next,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.status<>'upgraded'");
  const action=new Map(snap.actions.map(r=>[id(r.id),r])),raw=new Map(snap.clients.map(r=>[id(r.id),r])),allocated=new Set(open.map(r=>id(r.client_id)));
  for(const r of open){const a=action.get(id(r.client_id)),c=raw.get(id(r.client_id));if(!a||!c||id(a.assigned_staff_id)!==id(r.recipient_staff_id)||!eq(a.next_date,r.due)||!eq(c.previous_date,r.old_previous)||!eq(c.next_date,r.old_next))staff(r.recipient_staff_id).review++;}
  for(const g of report.groups)for(const l of g.lines){const row=staff(l.assigned_staff_id,l.staff);row.actionable++;if(l.status==='Overdue')row.overdue++;if(!allocated.has(id(l.id))){row.not_sent++;if(l.status==='Overdue')row.overdue_not_sent++;}}
 }
 return {management:all,lists,staff:[...byStaff.values()].sort((a,b)=>a.name.localeCompare(b.name))};
}
// Read the immutable outcome ledger, not just the latest status of a line.
// Use the same recording calendar as NOW()/CURRENT_DATE() in the CRM database.
// A repeated contact is another recorded action, not another unique customer line.
async function dailyActivity(db,user,{day,page}={}){
 if(!manager(user))throw fail(403,'Management access is required.');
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
module.exports={PREFIX,manager,id,fail,flatten,validateOutcome,createAllocation,recordOutcome,taskWorklistId,markOpened,readWorklist,dashboard,dailyActivity};
