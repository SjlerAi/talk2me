'use strict';
// Shared read-only action ledger for the existing red brief and email digest.
// Reading/acknowledging an instruction never closes its underlying work.
const TZ='Africa/Johannesburg';
const ACTIVE="('unread','seen','in_progress')";
const kinds=['task','upgrade','reminder','followup','callback','inquiry'];
const buckets=['yesterday','previousWeek','older','today','future'];
const int=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
function dayAt(now=new Date()){
 const p=new Intl.DateTimeFormat('en-GB',{timeZone:TZ,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
 const q=Object.fromEntries(p.map(x=>[x.type,x.value]));return q.year+'-'+q.month+'-'+q.day;
}
function shift(day,n){return new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);}
function bucket(day,due){return due>day?'future':due===day?'today':due===shift(day,-1)?'yesterday':due>=shift(day,-7)?'previousWeek':'older';}
const countMap=()=>Object.fromEntries(buckets.map(b=>[b,0]));
function empty(id,day){return {staffId:id,day,open:0,dueOrEarlier:0,assignedYesterdayOpen:0,unread:0,inProgress:0,awaitingAcceptance:0,completedToday:0,declinedToday:0,byBucket:countMap(),byKind:Object.fromEntries(kinds.map(k=>[k,{open:0,ready:0,...countMap()}])),items:[]};}
const staffSql="is_active=1 AND deleted_at IS NULL AND password_hash IS NOT NULL AND role IN ('owner','manager','admin','staff') AND LOWER(COALESCE(username,'')) NOT IN ('chatgpt_crm_test','test') AND LOWER(TRIM(full_name)) NOT IN ('chatgpt crm test','test')";
async function operationalStaff(db){
 const [rows]=await db.execute("SELECT id,full_name,role FROM staff_users WHERE "+staffSql+" ORDER BY full_name,id");
 return rows.map(r=>({id:int(r.id),name:String(r.full_name||'Staff'),role:String(r.role)})).filter(r=>r.id);
}
async function loadActionBriefs(db,staffIds,now=new Date(),{includePriorities=false,includeAudit=false}={}){
 const ids=[...new Set(staffIds.map(int).filter(Boolean))];if(!ids.length)return new Map();
 const day=dayAt(now),inSql=ids.map(()=>'?').join(',');
 const summaries=new Map(ids.map(id=>[id,empty(id,day)]));
 const [tasks]=await db.execute("SELECT t.id,t.assigned_to staff_id,t.title,t.priority,t.status,DATE_FORMAT(t.created_at,'%Y-%m-%d') assigned_day,DATE_FORMAT(COALESCE(t.due_at,t.created_at),'%Y-%m-%d') action_day,DATE_FORMAT(t.completed_at,'%Y-%m-%d') completed_day,w.workflow_state,CASE WHEN u.id IS NULL THEN 0 ELSE 1 END is_upgrade_parent FROM staff_tasks t LEFT JOIN staff_task_workflow w ON w.task_id=t.id LEFT JOIN tk2m_upgrade_worklists u ON u.task_id=t.id WHERE t.assigned_to IN ("+inSql+") AND t.type='task' AND (t.status IN "+ACTIVE+" OR (t.status='completed' AND (w.workflow_state='awaiting_sender_ack' OR DATE(t.completed_at)=?))) ORDER BY t.id",[...ids,day]);
 const [upgrades]=await db.execute("SELECT w.recipient_staff_id staff_id,w.id worklist_id,DATE_FORMAT(w.created_at,'%Y-%m-%d') assigned_day,DATE_FORMAT(CASE WHEN i.status='pending' THEN DATE(w.created_at) ELSE COALESCE(i.follow_up_date,DATE(w.created_at)) END,'%Y-%m-%d') action_day,i.status,DATE_FORMAT(e.recorded_at,'%Y-%m-%d') outcome_day,COUNT(*) n FROM tk2m_upgrade_worklists w JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id LEFT JOIN tk2m_upgrade_worklist_events e ON e.item_id=i.id AND e.revision=i.revision WHERE w.recipient_staff_id IN ("+inSql+") AND (i.status NOT IN ('upgraded','declined') OR DATE(e.recorded_at)=?) GROUP BY w.recipient_staff_id,w.id,assigned_day,action_day,i.status,outcome_day ORDER BY w.id,action_day,i.status",[...ids,day]);
 // Use the existing calendar/CRM records, not duplicate reminder or task rows.
 const [calendar]=await db.execute("SELECT id,assigned_to staff_id,'reminder' kind,DATE_FORMAT(starts_at,'%Y-%m-%d') action_day,DATE_FORMAT(created_at,'%Y-%m-%d') assigned_day,status FROM calendar_personal_items WHERE assigned_to IN ("+inSql+") AND status='open' UNION ALL SELECT id,assigned_to,'followup',DATE_FORMAT(scheduled_at,'%Y-%m-%d'),DATE_FORMAT(created_at,'%Y-%m-%d'),status FROM customer_followups WHERE assigned_to IN ("+inSql+") AND status='open' AND archived_at IS NULL UNION ALL SELECT id,assigned_to,'callback',DATE_FORMAT(scheduled_at,'%Y-%m-%d'),DATE_FORMAT(created_at,'%Y-%m-%d'),status FROM customer_callbacks WHERE assigned_to IN ("+inSql+") AND status='scheduled' AND archived_at IS NULL UNION ALL SELECT id,COALESCE(assigned_staff_id,staff_id),'inquiry',DATE_FORMAT(follow_up_at,'%Y-%m-%d'),DATE_FORMAT(created_at,'%Y-%m-%d'),status FROM inquiries WHERE COALESCE(assigned_staff_id,staff_id) IN ("+inSql+") AND follow_up_at IS NOT NULL AND status IN ('open','follow_up','waiting_customer','waiting_network','waiting_supplier')",[...ids,...ids,...ids,...ids]);
 function add(r,kind,n=1){
  const s=summaries.get(int(r.staff_id));if(!s||!n)return;
  if(!r.action_day||!/^\d{4}-\d{2}-\d{2}$/.test(r.action_day))throw Error('Invalid action date in staff briefing');
  const b=bucket(day,r.action_day),k=s.byKind[kind];
  s.open+=n;k.open+=n;s.byBucket[b]+=n;k[b]+=n;
  if(b!=='future'){s.dueOrEarlier+=n;k.ready+=n;}
  if(r.assigned_day===shift(day,-1))s.assignedYesterdayOpen+=n;
  if(kind==='task'&&r.status==='unread')s.unread+=n;
  if(kind==='task'&&r.status==='in_progress')s.inProgress+=n;
  // Upgrade summaries contain no customer contact data, even after reassignment.
  s.items.push({kind,id:int(kind==='upgrade'?r.worklist_id:r.id),date:r.action_day,bucket:b,status:r.status,count:n,title:kind==='task'?String(r.title||'Instruction').slice(0,180):undefined});
 }
 for(const r of tasks){
  const s=summaries.get(int(r.staff_id));if(!s)continue;
  if(r.status==='completed'){
   if(r.workflow_state==='awaiting_sender_ack'){s.awaitingAcceptance++;s.items.push({kind:'review',id:int(r.id),date:r.completed_day,status:'awaiting_sender_ack',count:1,title:Number(r.is_upgrade_parent)?'Upgrade worklist awaiting acceptance':String(r.title||'Instruction').slice(0,180)});}
   else if(!Number(r.is_upgrade_parent)&&r.completed_day===day)s.completedToday++;
  }else if(!Number(r.is_upgrade_parent))add(r,'task');
 }
 for(const r of upgrades){
  const s=summaries.get(int(r.staff_id)),n=Number(r.n)||0;if(!s||!n)continue;
  if(r.status==='upgraded'||r.status==='declined'){
   if(r.outcome_day===day){if(r.status==='upgraded')s.completedToday+=n;else s.declinedToday+=n;}
  }else add(r,'upgrade',n);
 }
 for(const r of calendar)add(r,r.kind);
 for(const s of summaries.values())s.items.sort((a,b)=>String(a.date||'').localeCompare(String(b.date||''))||a.kind.localeCompare(b.kind)||a.id-b.id);
 if(includePriorities){
  const priority=await require('./tk2m-staff-priorities').loadPriorityBriefs(db,ids,now,{includeAudit});
  for(const [id,summary] of summaries)summary.priorities=priority.get(id);
 }
 return summaries;
}
module.exports={TZ,dayAt,shift,bucket,operationalStaff,staffSql,loadActionBriefs};
