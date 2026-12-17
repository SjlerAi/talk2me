'use strict';
// Planning references never create, complete or cancel the underlying CRM work.
// Personal priorities are separate work, with a required resolution note.
const crypto=require('node:crypto');
const {dayAt,shift,staffSql,loadActionBriefs}=require('./tk2m-staff-action-brief');
const int=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const clean=(v,max)=>typeof v==='string'?v.trim().replace(/\s+/g,' ').slice(0,max):'';
const normal=v=>clean(v,255).normalize('NFKC').toLowerCase();
const sourceKinds=new Set(['task','upgrade','reminder','followup','callback','inquiry']);
const sourceLabel={task:'Instruction',upgrade:'Upgrade worklist',reminder:'Calendar reminder',followup:'Customer follow-up',callback:'Callback',inquiry:'Inquiry follow-up'};
const terminal=new Set(['completed','cancelled']);
const views=new Set(['morning','afternoon','my_day','early_afternoon']);
const earlyReview=require('./tk2m-early-priority-review');
const {isManualEvent,slotAcknowledged,acknowledgeSlot}=require('./tk2m-owner-reminders');
const earlyDetail='Early 16:30 review: ';
const isEarlyEvent=e=>e.context_kind==='afternoon'&&String(e.detail||'').startsWith(earlyDetail);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const openInquiries=new Set(['open','follow_up','waiting_customer','waiting_network','waiting_supplier']);
const saMinutes=now=>{const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Johannesburg',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now).split(':');return Number(p[0])*60+Number(p[1]);};
const dateString=v=>v?String(v).slice(0,10):null;
const workKey=(kind,id)=>kind+':'+id;
function sourcePath(kind,id){
 if(kind==='task')return '/tasks/'+id+'?panel=1';
 if(kind==='upgrade')return '/my-upgrades?panel=1&worklist='+id;
 if(kind==='reminder')return '/calendar/items/'+id+'?panel=1';
 if(kind==='followup')return '/os/productivity/follow-up/'+id+'?panel=1';
 if(kind==='callback')return '/os/productivity/callback/'+id+'?panel=1';
 if(kind==='inquiry')return '/queries/'+id+'?panel=1';
 return null;
}
async function activeActor(conn,user,{lock=false,operational=false}={}){
 const staffId=int(user?.id);if(!staffId)throw fail(403,'Sign in first.');
 const [[r]]=await conn.execute("SELECT id,role FROM staff_users WHERE id=? AND "+(operational?staffSql:"is_active=1 AND deleted_at IS NULL AND role IN ('owner','manager','admin','staff')")+(lock?' FOR UPDATE':''),[staffId]);
 if(!r||r.role!==String(user.role||'').toLowerCase())throw fail(403,'Your account access has changed.');
 return {id:staffId,role:r.role};
}
async function tx(db,fn){
 const c=await db.getConnection();try{await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await c.beginTransaction();const result=await fn(c);await c.commit();return result;}catch(error){await c.rollback();throw error;}finally{c.release();}
}
async function appendAudit(conn,{staffId,actorId=staffId,day,context='my_day',viewId=crypto.randomUUID(),event,priorityId=0,elapsed=null,detail=null}){
 await conn.execute("INSERT INTO tk2m_priority_audit (staff_id,actor_staff_id,business_day,context_kind,view_id,event_type,priority_id,elapsed_ms,detail) VALUES (?,?,?,?,?,?,?,?,?)",[staffId,actorId,day,context,viewId,event,priorityId,elapsed,detail]);
}
function stateFor(p){
 if(p.state!=='open')return {status:p.state,when:p.resolved_when,canOpen:false};
 if(p.source_kind==='manual')return {status:'open',when:null,canOpen:false};
 if(!p.source_owner||Number(p.source_owner)!==Number(p.staff_id))return {status:'needs_review',when:null,canOpen:false};
 const state=String(p.source_status||'');
 if(p.source_kind==='upgrade'){
  if(Number(p.upgrade_total||0)===0)return {status:'needs_review',when:null,canOpen:false};
  if(Number(p.upgrade_open||0)>0)return {status:'open',when:null,canOpen:true};
  if(p.workflow_state==='awaiting_sender_ack')return {status:'awaiting_acceptance',when:null,canOpen:true};
  return p.workflow_state==='accepted'||state==='completed'?{status:'completed',when:p.source_when,canOpen:false}:{status:'needs_review',when:null,canOpen:false};
 }
 if(state==='cancelled')return {status:'cancelled',when:p.source_when,canOpen:false};
 if(state==='archived')return {status:'needs_review',when:null,canOpen:false};
 if(p.source_kind==='task'&&state==='completed'&&p.workflow_state==='awaiting_sender_ack')return {status:'awaiting_acceptance',when:null,canOpen:true};
 if(p.source_kind==='task'&&state==='completed'&&p.workflow_state&&!['accepted','awaiting_sender_ack'].includes(p.workflow_state))return {status:'needs_review',when:null,canOpen:false};
 if(state==='completed'||(p.source_kind==='inquiry'&&state==='resolved'))return {status:'completed',when:p.source_when,canOpen:false};
 if(p.source_kind==='inquiry'&&!openInquiries.has(state))return {status:'needs_review',when:null,canOpen:false};
 if(p.source_kind==='followup'&&p.source_archived)return {status:'needs_review',when:null,canOpen:false};
 if(p.source_kind==='callback'&&p.source_archived)return {status:'needs_review',when:null,canOpen:false};
 if(p.source_kind==='inquiry'&&!p.source_due)return {status:'needs_review',when:null,canOpen:false};
 const allowed=p.source_kind==='task'?['unread','seen','in_progress']:p.source_kind==='callback'?['scheduled']:p.source_kind==='inquiry'?[...openInquiries]:['open'];
 return allowed.includes(state)?{status:'open',when:null,canOpen:true}:{status:'needs_review',when:null,canOpen:false};
}
// A single scoped projection, without customer joins or contact data.
// Completed/reopened linked work remains tied to its real workflow.
async function priorityRows(db,ids){
 if(!ids.length)return [];
 const ph=ids.map(()=>'?').join(',');
 const [rows]=await db.execute(
 "SELECT p.id,p.staff_id,p.priority_rank,p.source_kind,p.source_id,p.title,p.state,p.outcome_note,p.resolved_by,DATE_FORMAT(p.planned_for,'%Y-%m-%d') planned_for,DATE_FORMAT(p.created_at,'%Y-%m-%d %H:%i:%s') created_when,DATE_FORMAT(p.resolved_at,'%Y-%m-%d %H:%i:%s') resolved_when,"+
 " CASE p.source_kind WHEN 'task' THEN t.assigned_to WHEN 'upgrade' THEN w.recipient_staff_id WHEN 'reminder' THEN r.assigned_to WHEN 'followup' THEN f.assigned_to WHEN 'callback' THEN c.assigned_to WHEN 'inquiry' THEN COALESCE(q.assigned_staff_id,q.staff_id) END source_owner,"+
 " CASE p.source_kind WHEN 'task' THEN t.status WHEN 'upgrade' THEN ut.status WHEN 'reminder' THEN r.status WHEN 'followup' THEN f.status WHEN 'callback' THEN c.status WHEN 'inquiry' THEN q.status END source_status,"+
 " CASE p.source_kind WHEN 'task' THEN tw.workflow_state WHEN 'upgrade' THEN uw.workflow_state END workflow_state,"+
 " DATE_FORMAT(CASE p.source_kind WHEN 'task' THEN t.completed_at WHEN 'upgrade' THEN ut.completed_at WHEN 'reminder' THEN r.completed_at WHEN 'followup' THEN f.completed_at WHEN 'callback' THEN c.completed_at WHEN 'inquiry' THEN q.completed_at END,'%Y-%m-%d %H:%i:%s') source_when,"+
 " CASE p.source_kind WHEN 'followup' THEN f.archived_at WHEN 'callback' THEN c.archived_at END source_archived,q.follow_up_at source_due,"+
 " (SELECT COUNT(*) FROM tk2m_upgrade_worklist_items i WHERE i.worklist_id=w.id) upgrade_total,"+
 " (SELECT COUNT(*) FROM tk2m_upgrade_worklist_items i WHERE i.worklist_id=w.id AND i.status NOT IN ('upgraded','declined')) upgrade_open"+
 " FROM tk2m_staff_priorities p"+
 " LEFT JOIN staff_tasks t ON p.source_kind='task' AND t.id=p.source_id AND t.type='task'"+
 " LEFT JOIN staff_task_workflow tw ON tw.task_id=t.id"+
 " LEFT JOIN tk2m_upgrade_worklists w ON p.source_kind='upgrade' AND w.id=p.source_id"+
 " LEFT JOIN staff_tasks ut ON ut.id=w.task_id"+
 " LEFT JOIN staff_task_workflow uw ON uw.task_id=ut.id"+
 " LEFT JOIN calendar_personal_items r ON p.source_kind='reminder' AND r.id=p.source_id"+
 " LEFT JOIN customer_followups f ON p.source_kind='followup' AND f.id=p.source_id"+
 " LEFT JOIN customer_callbacks c ON p.source_kind='callback' AND c.id=p.source_id"+
 " LEFT JOIN inquiries q ON p.source_kind='inquiry' AND q.id=p.source_id"+
 " WHERE p.staff_id IN ("+ph+") ORDER BY p.planned_for DESC,p.priority_rank,p.id",ids);
 return rows.map(p=>{
  const result=stateFor(p),restricted=p.source_kind!=='manual'&&Number(p.source_owner)!==Number(p.staff_id);
  return {id:int(p.id),staffId:int(p.staff_id),rank:Number(p.priority_rank),plannedFor:p.planned_for,createdAt:p.created_when,kind:p.source_kind,sourceId:int(p.source_id),title:restricted?'Linked work requires management review':p.title,status:result.status,resolvedAt:result.when,outcome:restricted?null:p.outcome_note,resolvedBy:int(p.resolved_by),path:result.canOpen&&!restricted?sourcePath(p.source_kind,int(p.source_id)):null};
 });
}
function summarise(rows,staffId,now){
 const day=dayAt(now),tomorrow=shift(day,1),own=rows.filter(p=>p.staffId===staffId);
 const outstanding=own.filter(p=>!terminal.has(p.status));
 const today=own.filter(p=>p.plannedFor===day).sort((a,b)=>a.rank-b.rank);
 const next=own.filter(p=>p.plannedFor===tomorrow).sort((a,b)=>a.rank-b.rank);
 const older=outstanding.filter(p=>p.plannedFor<day).sort((a,b)=>a.plannedFor.localeCompare(b.plannedFor)||a.rank-b.rank);
 const future=outstanding.filter(p=>p.plannedFor>tomorrow);
 const otherOpen=outstanding.filter(p=>p.plannedFor===day);
 const history=Array.from({length:7},(_,n)=>{const d=shift(day,-n);const p=own.filter(x=>x.plannedFor===d);return {day:d,submitted:p.length,open:p.filter(x=>!terminal.has(x.status)).length,completed:p.filter(x=>x.status==='completed').length,cancelled:p.filter(x=>x.status==='cancelled').length};});
 return {staffId,day,tomorrow,planDue:saMinutes(now)>=990,submitted:next.length===3,submissionCount:next.length,today,next,older,future,outstanding:outstanding.length,due:older.length+otherOpen.length,completedToday:own.filter(p=>p.status==='completed'&&dateString(p.resolvedAt)===day).length,cancelledToday:own.filter(p=>p.status==='cancelled'&&dateString(p.resolvedAt)===day).length,history};
}
async function loadPriorityBriefs(db,ids,now=new Date(),{includeAudit=false}={}){
 ids=[...new Set(ids.map(int).filter(Boolean))];const result=new Map();
 if(!ids.length)return result;
 const rows=await priorityRows(db,ids);
 for(const id of ids)result.set(id,summarise(rows,id,now));
 if(includeAudit){
  const ph=ids.map(()=>'?').join(',');
  const [events]=await db.execute("SELECT staff_id,DATE_FORMAT(business_day,'%Y-%m-%d') business_day,context_kind,event_type,priority_id,elapsed_ms,DATE_FORMAT(recorded_at,'%Y-%m-%d %H:%i:%s') recorded_at FROM tk2m_priority_audit WHERE staff_id IN ("+ph+") AND business_day>=? AND business_day<=? ORDER BY recorded_at,id",[...ids,shift(dayAt(now),-6),dayAt(now)]);
  for(const id of ids){
   const records=events.filter(e=>Number(e.staff_id)===id);
   const today=records.filter(e=>e.business_day===dayAt(now));
   result.get(id).audit={displayed:today.filter(e=>e.event_type==='displayed').length,opened:today.filter(e=>e.event_type==='item_opened').length,scrolled:today.filter(e=>e.event_type==='list_scrolled').length,dismissed:today.filter(e=>e.event_type==='dismissed').length,lastDismissal:today.filter(e=>e.event_type==='dismissed').at(-1)||null,recent:records.slice(-100).reverse()};
  }
 }
 return result;
}
async function candidates(db,staffId,now){
 const brief=(await loadActionBriefs(db,[staffId],now)).get(staffId);
 const rows=await priorityRows(db,[staffId]),used=new Set(rows.filter(r=>r.kind!=='manual').map(r=>workKey(r.kind,r.sourceId)));
 const map=new Map();
 for(const item of brief.items){
  if(!sourceKinds.has(item.kind)||!int(item.id))continue;
  const key=workKey(item.kind,item.id);if(used.has(key))continue;
  if(!map.has(key))map.set(key,{kind:item.kind,id:item.id,title:clean(item.title||sourceLabel[item.kind]+' #'+item.id,255),date:item.date,count:0});
  map.get(key).count+=Number(item.count||1);
 }
 return [...map.values()];
}
function validateChoices(input){
 if(!Array.isArray(input)||input.length!==3)throw fail(400,'Choose exactly three new priorities.');
 const seen=new Set();
 return input.map(c=>{
  if(!c||typeof c!=='object')throw fail(400,'Invalid priority.');
  const kind=String(c.kind||'');
  let item,key;
  if(kind==='manual'){
   const title=clean(c.title,255);if(!title||typeof c.title!=='string'||c.title.trim().length>255)throw fail(400,'Enter a priority of 1–255 characters.');
   item={kind,title,sourceId:null};key='manual:'+normal(title);
  }else{
   if(!sourceKinds.has(kind)||!int(c.id))throw fail(400,'Select a valid work item.');
   item={kind,sourceId:int(c.id)};key=workKey(kind,item.sourceId);
  }
  if(seen.has(key))throw fail(400,'Choose three different priorities.');seen.add(key);return item;
 });
}
async function getMine(db,user,now=new Date()){
 const actor=await activeActor(db,user);
 const all=await loadPriorityBriefs(db,[actor.id],now);
 return {ok:true,summary:all.get(actor.id),candidates:await candidates(db,actor.id,now)};
}
async function submitPlan(db,user,input,now=new Date()){
 const choices=validateChoices(input?.choices),day=dayAt(now),tomorrow=shift(day,1);
 const plannedFor=input?.plannedFor;
 // Allow first-time morning planning, without replacing a saved plan.
 if(plannedFor!==tomorrow&&(plannedFor!==day||saMinutes(now)>=990))throw fail(409,'The planning date changed. Refresh and try again.');
 return tx(db,async conn=>{
  const actor=await activeActor(conn,user,{lock:true});
  const rows=await priorityRows(conn,[actor.id]);
  const existing=rows.filter(p=>p.plannedFor===plannedFor);
  if(existing.length){
   const exact=existing.length===3&&existing.sort((a,b)=>a.rank-b.rank).every((p,i)=>p.kind===choices[i].kind&&(p.kind==='manual'?normal(p.title)===normal(choices[i].title):p.sourceId===choices[i].sourceId));
   if(exact)return {ok:true,replayed:true,summary:summarise(rows,actor.id,now)};
   throw fail(409,'Priorities for '+(plannedFor===day?'today':'tomorrow')+' have already been saved. They remain in your planning history.');
  }
  const available=new Map((await candidates(conn,actor.id,now)).map(c=>[workKey(c.kind,c.id),c]));
  const manual=new Set(rows.filter(p=>p.kind==='manual'&&!terminal.has(p.status)).map(p=>normal(p.title)));
  const viewId=crypto.randomUUID();
  for(const [i,choice] of choices.entries()){
   const selected=choice.kind==='manual'?null:available.get(workKey(choice.kind,choice.sourceId));
   if(choice.kind!=='manual'&&!selected)throw fail(409,'A selected work item is no longer available or is already planned. Refresh your list.');
   if(choice.kind==='manual'&&manual.has(normal(choice.title)))throw fail(409,'This personal priority is already outstanding. Choose a different priority.');
   const title=choice.kind==='manual'?choice.title:selected.title;
   const [r]=await conn.execute("INSERT INTO tk2m_staff_priorities (staff_id,planned_for,priority_rank,source_kind,source_id,title) VALUES (?,?,?,?,?,?)",[actor.id,plannedFor,i+1,choice.kind,choice.sourceId,title]);
   await appendAudit(conn,{staffId:actor.id,day,context:plannedFor===day?'morning':saMinutes(now)>=990?'afternoon':'my_day',viewId,event:'submitted',priorityId:Number(r.insertId),detail:'Planned for '+plannedFor+'; rank '+(i+1)});
  }
  return {ok:true,replayed:false,summary:(await loadPriorityBriefs(conn,[actor.id],now)).get(actor.id)};
 });
}
async function resolvePriority(db,user,input,now=new Date()){
 const id=int(input?.id),outcome=String(input?.outcome||''),note=clean(input?.note,1000);
 if(!id||!['completed','cancelled'].includes(outcome)||!note||typeof input.note!=='string'||input.note.trim().length>1000)throw fail(400,'A valid priority, outcome and reason are required.');
 return tx(db,async conn=>{
  const actor=await activeActor(conn,user,{lock:true});
  const [[p]]=await conn.execute("SELECT id,staff_id,source_kind,state FROM tk2m_staff_priorities WHERE id=? FOR UPDATE",[id]);
  if(!p||Number(p.staff_id)!==actor.id)throw fail(404,'Priority not available.');
  if(p.state!=='open')throw fail(409,'This priority has already been resolved.');
  if(p.source_kind!=='manual'&&outcome==='completed')throw fail(409,'Complete the underlying CRM work to resolve a linked priority.');
  if(p.source_kind!=='manual'&&outcome==='cancelled')throw fail(409,'Linked work must be resolved through its original CRM workflow.');
  const [updated]=await conn.execute("UPDATE tk2m_staff_priorities SET state=?,outcome_note=?,resolved_by=?,resolved_at=NOW(3) WHERE id=? AND staff_id=? AND state='open'",[outcome,note,actor.id,id,actor.id]);
  if(updated.affectedRows!==1)throw fail(409,'Priority changed. Refresh.');
  await appendAudit(conn,{staffId:actor.id,day:dayAt(now),event:outcome,priorityId:id,detail:note});
  return {ok:true,summary:(await loadPriorityBriefs(conn,[actor.id],now)).get(actor.id)};
 });
}
async function retireReference(db,user,input,now=new Date()){
 const id=int(input?.id),note=clean(input?.note,1000);
 if(!id||!note||typeof input.note!=='string'||input.note.trim().length>1000)throw fail(400,'A reason is required.');
 return tx(db,async conn=>{
  const actor=await activeActor(conn,user,{lock:true});
  if(actor.role!=='owner')throw fail(403,'Owner access required.');
  const [[p]]=await conn.execute("SELECT id,staff_id,source_kind,state FROM tk2m_staff_priorities WHERE id=? FOR UPDATE",[id]);
  if(!p||p.state!=='open'||p.source_kind==='manual')throw fail(409,'Linked priority unavailable.');
  const row=(await priorityRows(conn,[Number(p.staff_id)])).find(r=>r.id===id);
  if(!row||row.status!=='needs_review')throw fail(409,'Only a missing or reassigned reference may be retired.');
  await conn.execute("UPDATE tk2m_staff_priorities SET state='cancelled',outcome_note=?,resolved_by=?,resolved_at=NOW(3) WHERE id=? AND state='open'",[note,actor.id,id]);
  await appendAudit(conn,{staffId:Number(p.staff_id),actorId:actor.id,day:dayAt(now),event:'cancelled',priorityId:id,detail:('Owner retired unavailable reference: '+note).slice(0,1000)});
  return {ok:true};
 });
}
async function observe(db,user,input,now=new Date()){
 const event=String(input?.event||''),context=String(input?.context||''),day=dayAt(now);
 const early=context==='early_afternoon',storedContext=early?'afternoon':context;
 if(!views.has(context)||!['displayed','item_opened','list_scrolled','dismissed'].includes(event))throw fail(400,'Invalid review observation.');
 if(event==='displayed'){
  if(context==='morning'&&saMinutes(now)>=990||context==='afternoon'&&saMinutes(now)<990)throw fail(409,'Review time changed. Refresh.');
  return tx(db,async conn=>{
   const actor=await activeActor(conn,user,{lock:true});
   if(early&&actor.role!=='owner')throw fail(403,'Owner access required.');
   if(context!=='my_day'&&await slotAcknowledged(conn,actor.id,storedContext,now))return {ok:true,closed:true,replayed:true,alreadyAcknowledged:true};
   if(early&&!await earlyReview.pendingEarlyReview(conn,actor.id,now))throw fail(409,'No requested early review is pending.');
   const [[n]]=await conn.execute("SELECT COUNT(*) n FROM tk2m_priority_audit WHERE staff_id=? AND business_day=? AND event_type='displayed'",[actor.id,day]);
   if(Number(n.n)>=100)throw fail(429,'Daily review observation limit reached.');
   const viewId=crypto.randomUUID();
   await appendAudit(conn,{staffId:actor.id,day,context:storedContext,viewId,event,detail:early?earlyDetail+'displayed':null});
   return {ok:true,viewId};
  });
 }
 if(!uuid.test(String(input.viewId||'')))throw fail(400,'Review session unavailable.');
 return tx(db,async conn=>{
  const actor=await activeActor(conn,user,{lock:true}),viewId=input.viewId;
  if(early&&actor.role!=='owner')throw fail(403,'Owner access required.');
  const [[start]]=await conn.execute("SELECT DATE_FORMAT(business_day,'%Y-%m-%d') day,context_kind,detail,LEAST(86400000,GREATEST(0,TIMESTAMPDIFF(MICROSECOND,recorded_at,NOW(3)) DIV 1000)) elapsed FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='displayed' FOR UPDATE",[actor.id,viewId]);
  if(!start||start.context_kind!==storedContext||isEarlyEvent(start)!==early)throw fail(409,'Review session expired.');
  const [[closed]]=await conn.execute("SELECT id FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='dismissed' LIMIT 1",[actor.id,viewId]);
  if(closed||start.day!==day||(context!=='my_day'&&await slotAcknowledged(conn,actor.id,storedContext,now)))return {ok:true,closed:true,replayed:true,acknowledged:event==='dismissed'&&context!=='my_day'};
  let priorityId=0;
  if(event==='item_opened'){
   priorityId=int(input.priorityId);if(!priorityId)throw fail(400,'Invalid priority.');
   const [[p]]=await conn.execute("SELECT id FROM tk2m_staff_priorities WHERE id=? AND staff_id=?",[priorityId,actor.id]);
   if(!p)throw fail(404,'Priority not available.');
  }
  const elapsed=Math.min(Number(start.elapsed)||0,Math.max(0,Math.floor(Number(input.elapsedMs)||0)));
  let detail=event==='dismissed'?(input.destination==='communications'?'Opened communications':'Dismissed review'):null;
  if(event==='dismissed'&&(context==='afternoon'||early)){
   const [[n]]=await conn.execute('SELECT COUNT(*) n FROM tk2m_staff_priorities WHERE staff_id=? AND planned_for=?',[actor.id,shift(day,1)]);
   detail+='; next-day plan '+Number(n.n)+'/3';
  }
  const [[prior]]=await conn.execute("SELECT id FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type=? AND priority_id=?",[actor.id,viewId,event,priorityId]);
  if(early)detail=earlyDetail+(detail||event);
  if(!prior)await appendAudit(conn,{staffId:actor.id,day,context:storedContext,viewId,event,priorityId,elapsed,detail});
  const acknowledged=event==='dismissed'&&context!=='my_day';
  if(acknowledged&&early)await earlyReview.dismissEarlyReview(conn,actor.id,now);
  if(acknowledged)await acknowledgeSlot(conn,actor.id,storedContext,now);
  return {ok:true,acknowledged,replayed:Boolean(prior)};
 });
}
async function ownerHistory(db,user,{staffId,day,days=7}={},now=new Date()){
 const actor=await activeActor(db,user);
 if(actor.role!=='owner')throw fail(403,'Owner access required.');
 const selected=int(staffId),today=dayAt(now);days=Number(days);
 if(!selected||![1,7,30].includes(days)||typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||day>today||!Number.isFinite(Date.parse(day+'T00:00:00Z'))||new Date(day+'T00:00:00Z').toISOString().slice(0,10)!==day)throw fail(400,'Choose a staff member and reporting date.');
 const first=shift(day,1-days);
 const [[person]]=await db.execute('SELECT id,full_name FROM staff_users WHERE id=?',[selected]);if(!person)throw fail(404,'Staff member unavailable.');
 const rows=(await priorityRows(db,[selected])).filter(p=>p.plannedFor>=first&&p.plannedFor<=shift(day,1));
 const [events]=await db.execute("SELECT id,actor_staff_id,DATE_FORMAT(business_day,'%Y-%m-%d') business_day,context_kind,view_id,event_type,priority_id,elapsed_ms,detail,DATE_FORMAT(recorded_at,'%Y-%m-%d %H:%i:%s') recorded_at FROM tk2m_priority_audit WHERE staff_id=? AND business_day BETWEEN ? AND ? ORDER BY recorded_at,id",[selected,first,day]);
 return {ok:true,staff:{id:selected,name:person.full_name},first,day,priorities:rows,events:events.map(r=>({...r,elapsed_ms:r.elapsed_ms==null?null:Number(r.elapsed_ms)}))};
}
async function ownerAuditReport(db,user,filter,people){
 const actor=await activeActor(db,user);
 if(actor.role!=='owner')throw fail(403,'Owner access required.');
 const ids=[...new Set(people.map(p=>int(p.id)).filter(Boolean))];
 if(!ids.length)return {rows:[],events:[],priorities:[]};
 const first=filter.first,last=filter.last;
 if(![1,7,30].includes(Number(filter.days))||shift(first,Number(filter.days)-1)!==last)throw fail(400,'Invalid audit dates.');
 const ph=ids.map(()=>'?').join(',');
 const [events]=await db.execute("SELECT a.id,a.staff_id,a.actor_staff_id,DATE_FORMAT(a.business_day,'%Y-%m-%d') business_day,a.context_kind,a.view_id,a.event_type,a.priority_id,a.elapsed_ms,a.detail,DATE_FORMAT(a.recorded_at,'%Y-%m-%d %H:%i:%s') recorded_at,actor.full_name actor_name FROM tk2m_priority_audit a LEFT JOIN staff_users actor ON actor.id=a.actor_staff_id WHERE a.staff_id IN ("+ph+") AND a.business_day BETWEEN ? AND ? ORDER BY a.recorded_at,a.id",[...ids,first,last]);
 const priorities=await priorityRows(db,ids),rows=[];
 for(const person of people)for(let offset=0;offset<Number(filter.days);offset++){
  const day=shift(last,-offset),plannedFor=shift(day,1),own=priorities.filter(p=>p.staffId===Number(person.id)&&p.plannedFor===plannedFor);
  const observed=events.filter(e=>Number(e.staff_id)===Number(person.id)&&e.business_day===day);
  const summarize=context=>{
   const list=observed.filter(e=>context==='manual'?isManualEvent(e):context==='early_afternoon'?isEarlyEvent(e):e.context_kind===context&&!isEarlyEvent(e)&&!isManualEvent(e)),dismissals=list.filter(e=>e.event_type==='dismissed');
   return {displayed:list.filter(e=>e.event_type==='displayed').length,opened:list.filter(e=>e.event_type==='item_opened').length,scrolled:list.filter(e=>e.event_type==='list_scrolled').length,dismissed:dismissals.length,last:dismissals.at(-1)||null};
  };
  rows.push({staffId:Number(person.id),name:person.full_name,day,plannedFor,planned:own.length,open:own.filter(p=>!terminal.has(p.status)).length,completed:own.filter(p=>p.status==='completed').length,cancelled:own.filter(p=>p.status==='cancelled').length,morning:summarize('morning'),afternoon:summarize('afternoon'),earlyAfternoon:summarize('early_afternoon'),manualReminders:summarize('manual'),myDay:summarize('my_day')});
 }
 return {rows,events:filter.staffId?events:[],priorities:filter.staffId?priorities.filter(p=>p.plannedFor>=first&&p.plannedFor<=shift(last,1)):[]};
}
module.exports={saMinutes,priorityRows,summarise,loadPriorityBriefs,getMine,submitPlan,resolvePriority,retireReference,observe,ownerHistory,ownerAuditReport};

const delegation=require('./tk2m-staff-delegations');
const capability='work.assign_priorities';
const steps=['read_at','acknowledged_at','started_at','completed_at'];
const targets=staffSql+" AND role<>'owner'";
const times="DATE_FORMAT(p.assigned_at,'%Y-%m-%d %H:%i') assigned_when,DATE_FORMAT(p.acknowledged_at,'%Y-%m-%d %H:%i') acknowledged_when,"+
 "DATE_FORMAT(p.started_at,'%Y-%m-%d %H:%i') started_when,DATE_FORMAT(p.completed_at,'%Y-%m-%d %H:%i') completed_when";
async function assigned(db,user,query={}){
 const actor=await activeActor(db,user,{operational:true});
 const today=dayAt();
 const canAssign=actor.role==='owner'||await delegation.allowed(db,actor,capability,{log:false});
 const tracking=query.tracking==='1';
 if(tracking&&!canAssign)throw fail(403,'Assignment access required.');
 const owner=actor.role==='owner';
 // Per-staff overview for the Owner (all senders) or a delegate (own sends).
 if(tracking&&query.summary==='1'){
  const [people]=await db.execute(
   "SELECT s.id,s.full_name,"+
   "COALESCE(SUM(p.id IS NOT NULL AND p.completed_at IS NULL),0) open_count,"+
   "COALESCE(SUM(p.id IS NOT NULL AND p.completed_at IS NULL AND p.acknowledged_at IS NULL),0) not_acknowledged,"+
   "COALESCE(SUM(p.id IS NOT NULL AND p.completed_at IS NULL AND p.started_at IS NOT NULL),0) waiting,"+
   "COALESCE(SUM(p.id IS NOT NULL AND p.completed_at IS NULL AND p.due_on<?),0) overdue,"+
   "COALESCE(SUM(p.completed_at IS NOT NULL AND DATE(p.completed_at)=?),0) completed_today,"+
   "COALESCE(SUM(p.id IS NOT NULL AND p.completed_at IS NULL AND p.important=1),0) important_open "+
   "FROM staff_users s LEFT JOIN tk2m_owner_priorities p ON p.staff_id=s.id"+(owner?'':' AND p.sender_id=?')+
   " WHERE "+targets+" GROUP BY s.id,s.full_name ORDER BY s.full_name,s.id",
   owner?[today,today]:[today,today,actor.id]);
  return {ok:true,canAssign,today,people:people.map(r=>({id:int(r.id),name:r.full_name,open:Number(r.open_count),notAcknowledged:Number(r.not_acknowledged),waiting:Number(r.waiting),overdue:Number(r.overdue),completedToday:Number(r.completed_today),important:Number(r.important_open)}))};
 }
 let filter=tracking?(owner?'1=1':'p.sender_id=?'):'p.staff_id=?';
 const params=filter==='1=1'?[]:[actor.id];
 const person=tracking?int(query.staffId):null;
 if(person){filter+=' AND p.staff_id=?';params.push(person);}
 const history=query.history==='1';
 const cursor=int(query.before);
 const [items]=await db.execute(
  "SELECT p.id,p.staff_id,p.instruction,DATE_FORMAT(p.due_on,'%Y-%m-%d') due,s.full_name sender,t.full_name recipient,p.read_at,p.acknowledged_at,p.started_at,p.completed_at,p.important,p.waiting_note,"+times+" "+
  "FROM tk2m_owner_priorities p LEFT JOIN staff_users s ON s.id=p.sender_id LEFT JOIN staff_users t ON t.id=p.staff_id WHERE "+filter+
  (history?" AND p.completed_at IS NOT NULL "+(cursor?"AND p.id<? ":"")+"ORDER BY p.id DESC LIMIT 51":" AND p.completed_at IS NULL ORDER BY p.important DESC,p.due_on,p.id"),
  history&&cursor?[...params,cursor]:params);
 const more=history&&items.length>50;
 if(more)items.pop();
 for(const row of items)row.important=Number(row.important)===1;
 const staff=canAssign&&!tracking&&!history?(await db.execute('SELECT id,full_name FROM staff_users WHERE '+targets+' AND id<>? ORDER BY full_name,id',[actor.id]))[0]:[];
 return {ok:true,canAssign,today,staff,items,more};
}
async function assign(db,user,body={}){
 const {requestId,due,recipients}=body;
 if(body.important!==undefined&&typeof body.important!=='boolean')throw fail(400,'Invalid Important choice.');
 const important=body.important===true?1:0;
 const instruction=typeof body.instruction==='string'?body.instruction.trim():'';
 if(!Array.isArray(recipients)||!recipients.length||recipients.length>100||recipients.some(n=>!Number.isSafeInteger(n)||n<1||n===Number(user.id))||
    typeof requestId!=='string'||!uuid.test(requestId)||!instruction||instruction.length>500||
    typeof due!=='string'||!/^\d{4}-\d\d-\d\d$/.test(due)||!Number.isFinite(Date.parse(due))||new Date(due).toISOString().slice(0,10)!==due||due<dayAt())
   throw fail(400,'Select staff, enter an instruction and choose today or a later date.');
 const ids=[...new Set(recipients)].sort((a,b)=>a-b);
 return tx(db,async c=>{
  const actor=await activeActor(c,user,{lock:true,operational:true});
  if(actor.role!=='owner'&&!await delegation.allowedInTransaction(c,actor,capability))throw fail(403,'Assignment access required.');
  const [prior]=await c.execute("SELECT staff_id,instruction,DATE_FORMAT(due_on,'%Y-%m-%d') due,important FROM tk2m_owner_priorities WHERE sender_id=? AND request_id=? ORDER BY staff_id",[actor.id,requestId]);
  if(prior.length){
   if(prior.length===ids.length&&prior.every((row,i)=>Number(row.staff_id)===ids[i]&&row.instruction===instruction&&row.due===due&&Number(row.important)===important))return {ok:true,replayed:true};
   throw fail(409,'Request already used. Refresh before assigning.');
  }
  const [valid]=await c.execute('SELECT id FROM staff_users WHERE '+targets+' AND id IN ('+ids.map(()=>'?').join(',')+') ORDER BY id FOR UPDATE',ids);
  if(valid.length!==ids.length)throw fail(400,'Staff list changed. Refresh before assigning.');
  for(const id of ids)await c.execute('INSERT INTO tk2m_owner_priorities(sender_id,request_id,staff_id,instruction,due_on,important) VALUES(?,?,?,?,?,?)',[actor.id,requestId,id,instruction,due,important]);
  return {ok:true};
 });
}
// Staff flow: Acknowledge (records seen + accepted), optionally "Action taken -
// waiting", then Completed. Completed requires acknowledgement first. The older
// four single steps remain accepted for records already part-way through.
const transitions={
 acknowledge:{set:'read_at=COALESCE(read_at,CURRENT_TIMESTAMP(6)),acknowledged_at=CURRENT_TIMESTAMP(6)',when:'acknowledged_at IS NULL'},
 waiting:{set:'started_at=CURRENT_TIMESTAMP(6)',when:'acknowledged_at IS NOT NULL AND started_at IS NULL'},
 done:{set:'started_at=COALESCE(started_at,CURRENT_TIMESTAMP(6)),completed_at=CURRENT_TIMESTAMP(6)',when:'acknowledged_at IS NOT NULL'}
};
async function transition(db,user,id,step,note){
 if(!int(id))throw fail(400,'Invalid action.');
 const t=transitions[step];
 // Optional short note only when marking "Action taken - waiting".
 if(note!==undefined&&(step!=='waiting'||typeof note!=='string'||note.trim().length>500))throw fail(400,'Note must be 500 characters or fewer.');
 const text=step==='waiting'&&typeof note==='string'&&note.trim()?note.trim():null;
 return tx(db,async c=>{
  const actor=await activeActor(c,user,{lock:true,operational:true});
  const [result]=await c.execute('UPDATE tk2m_owner_priorities SET '+t.set+(step==='waiting'?',waiting_note=?':'')+' WHERE id=? AND staff_id=? AND completed_at IS NULL AND '+t.when,
   step==='waiting'?[text,id,actor.id]:[id,actor.id]);
  if(!result.affectedRows)throw fail(409,'Priority unavailable or changed. Refresh your list.');
  return {ok:true};
 });
}
async function advance(db,user,{id,step,note}={}){
 if(Object.hasOwn(transitions,String(step)))return transition(db,user,id,step,note);
 const index=steps.indexOf(step);
 if(!int(id)||index<0)throw fail(400,'Invalid action.');
 return tx(db,async c=>{
  const actor=await activeActor(c,user,{lock:true,operational:true});
  const [result]=await c.execute('UPDATE tk2m_owner_priorities SET '+step+'=CURRENT_TIMESTAMP(6) WHERE id=? AND staff_id=? AND '+step+' IS NULL'+
   (index?' AND '+steps[index-1]+' IS NOT NULL':''),[id,actor.id]);
  if(!result.affectedRows)throw fail(409,'Priority unavailable or changed. Refresh your list.');
  return {ok:true};
 });
}
async function setImportant(db,user,{id,important}={}){
 if(!int(id)||typeof important!=='boolean')throw fail(400,'Invalid action.');
 return tx(db,async c=>{
  const actor=await activeActor(c,user,{lock:true,operational:true});
  const owner=actor.role==='owner';
  if(!owner&&!await delegation.allowedInTransaction(c,actor,capability))throw fail(403,'Assignment access required.');
  const [result]=await c.execute('UPDATE tk2m_owner_priorities SET important=? WHERE id=? AND completed_at IS NULL'+(owner?'':' AND sender_id=?'),
   owner?[important?1:0,id]:[important?1:0,id,actor.id]);
  if(!result.affectedRows)throw fail(409,'Priority unavailable or changed. Refresh your list.');
  return {ok:true,important};
 });
}
Object.assign(module.exports,{assigned,assign,advance,setImportant});
