'use strict';
// Dispatches and observed browser audit events remain append-only. A review
// acknowledgement covers the current recipient/day/slot, including outstanding
// same-slot dispatches. Separate coverage receipts are not browser observations.
const crypto=require('node:crypto');
const {dayAt,shift,staffSql}=require('./tk2m-staff-action-brief');
const kinds={morning:'owner_morn_req',afternoon:'owner_aft_req'};
const sourceKinds=Object.values(kinds);
const coverageKinds={morning:'owner_morn_cov',afternoon:'owner_aft_cov'};
const kindFor=v=>sourceKinds.includes(v)?Object.keys(kinds).find(k=>kinds[k]===v):null;
const int=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const prefix='Owner reminder #';
const auditPrefix=(id,client)=>prefix+id+' '+client+' ';
const isManualEvent=e=>String(e.detail||'').startsWith(prefix);
function client(value){if(typeof value!=='string'||!uuid.test(value))throw fail(400,'Reminder browser identity unavailable. Refresh the CRM.');return value.toLowerCase();}
function clientSince(value,now=new Date()){
 const n=Number(value);if(!Number.isSafeInteger(n)||n<0||n>Math.floor(now.getTime()/1000)+300)throw fail(400,'Invalid reminder browser start.');
 return n;
}
function viewId(staff,id,clientId){
 const h=crypto.createHash('sha256').update('tk2m-owner-reminder:'+staff+':'+id+':'+clientId).digest('hex');
 return h.slice(0,8)+'-'+h.slice(8,12)+'-4'+h.slice(13,16)+'-8'+h.slice(17,20)+'-'+h.slice(20,32);
}
async function actor(db,user,{owner=false,lock=false}={}){
 const id=int(user?.id),role=String(user?.role||'').toLowerCase();
 if(!id||(owner&&role!=='owner'))throw fail(403,'Owner access required.');
 const [[row]]=await db.execute('SELECT id,role FROM staff_users WHERE id=? AND '+staffSql+(lock?' FOR UPDATE':''),[id]);
 if(!row||row.role!==role||(owner&&row.role!=='owner'))throw fail(403,'Your account access has changed.');
 return id;
}
async function tx(db,fn){
 const c=await db.getConnection();try{await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await c.beginTransaction();const value=await fn(c);await c.commit();return value;}catch(error){await c.rollback();throw error;}finally{c.release();}
}
// South Africa has a fixed UTC+02:00 business-day boundary. FROM_UNIXTIME
// converts to the database session's own timezone, including UTC CI.
function dayWindow(now){
 const day=dayAt(now),start=Date.parse(day+'T00:00:00+02:00')/1000;
 return {day,start,end:start+86400,dayId:Number(day.replace(/-/g,''))};
}
async function slotAcknowledged(db,staff,kind,now){
 const {day,dayId,start,end}=dayWindow(now);
 const [[r]]=await db.execute(`SELECT EXISTS(SELECT 1 FROM staff_attention_acknowledgments
  WHERE staff_id=? AND source_id=? AND (source_kind=? OR (?='afternoon' AND source_kind='early_brief_done')))
  OR EXISTS(SELECT 1 FROM tk2m_priority_audit a JOIN staff_attention_acknowledgments q
   ON q.staff_id=a.staff_id AND a.detail LIKE CONCAT('Owner reminder #',q.id,' %')
   WHERE a.staff_id=? AND a.business_day=? AND a.context_kind=? AND a.event_type='dismissed'
    AND q.source_kind=? AND q.ack_method='requested'
    AND q.acknowledged_at>=FROM_UNIXTIME(?) AND q.acknowledged_at<FROM_UNIXTIME(?)) acknowledged`,
 [staff,dayId,kind,kind,staff,day,kind,kinds[kind],start,end]);
 return Boolean(Number(r.acknowledged));
}
// Caller holds the recipient staff row lock. The receipt covers all sends
// for this slot that existed at acknowledgement, but never a later resend.
async function acknowledgeSlot(conn,staff,kind,now){
 const {day,start,end,dayId}=dayWindow(now);
 await conn.execute("INSERT IGNORE INTO staff_attention_acknowledgments (staff_id,source_kind,source_id,source_key,ack_method) VALUES (?,?,?,'communications-brief','reviewed')",[staff,kind,dayId]);
 await conn.execute(`INSERT IGNORE INTO staff_attention_acknowledgments
  (staff_id,source_kind,source_id,source_key,ack_method)
  SELECT r.staff_id,?,r.id,?,'covered' FROM staff_attention_acknowledgments r
  WHERE r.staff_id=? AND r.source_kind=? AND r.ack_method='requested'
   AND r.acknowledged_at>=FROM_UNIXTIME(?) AND r.acknowledged_at<FROM_UNIXTIME(?)`,
 [coverageKinds[kind],'daily-review:'+day,staff,kinds[kind],start,end]);
}
async function acknowledgeLegacyBrief(db,staff,kind,now){
 return tx(db,async c=>{
  const [[person]]=await c.execute("SELECT id FROM staff_users WHERE id=? AND is_active=1 AND deleted_at IS NULL AND role IN ('owner','manager','admin','staff') FOR UPDATE",[staff]);
  if(!person)throw fail(403,'Your account access has changed.');
  if(await slotAcknowledged(c,staff,kind,now))return {status:200,replayed:true};
  await acknowledgeSlot(c,staff,kind,now);
  return {status:200};
 });
}
// A historical actual dismissal also suppresses older dispatches in that
// day's slot. Never infer a display/dismissal for a coalesced request.
const outstandingSql=`r.staff_id=? AND r.source_kind IN (?,?) AND r.ack_method='requested'
 AND r.acknowledged_at>=FROM_UNIXTIME(?) AND r.acknowledged_at<FROM_UNIXTIME(?)
 AND NOT EXISTS (SELECT 1 FROM staff_attention_acknowledgments c
  WHERE c.staff_id=r.staff_id AND c.source_kind=CASE r.source_kind WHEN 'owner_morn_req' THEN 'owner_morn_cov' ELSE 'owner_aft_cov' END
    AND c.source_id=r.id AND c.ack_method='covered')
 AND NOT EXISTS (SELECT 1 FROM tk2m_priority_audit a JOIN staff_attention_acknowledgments q
  ON q.staff_id=a.staff_id AND a.detail LIKE CONCAT('Owner reminder #',q.id,' %')
  WHERE a.staff_id=r.staff_id AND q.source_kind=r.source_kind AND q.id>=r.id AND q.ack_method='requested'
   AND a.business_day=? AND a.event_type='dismissed')`;
function outstandingParams(staff,now){const {day,start,end}=dayWindow(now);return [staff,...sourceKinds,start,end,day];}
async function outstandingRequest(db,staff,id,now){
 const [[r]]=await db.execute('SELECT r.id,r.source_kind FROM staff_attention_acknowledgments r WHERE '+outstandingSql+' AND r.id=?',[...outstandingParams(staff,now),id]);
 return r||null;
}
async function list(db,user,now=new Date()){
 await actor(db,user,{owner:true});
 const [people]=await db.execute('SELECT id,full_name,role FROM staff_users WHERE '+staffSql+' ORDER BY full_name,id');
 const [rows]=await db.execute(`SELECT r.id,r.staff_id,r.source_kind,r.source_key,
  DATE_FORMAT(r.acknowledged_at,'%Y-%m-%d %H:%i:%s') requested_at,
  UNIX_TIMESTAMP(r.acknowledged_at) requested_epoch,
  EXISTS(SELECT 1 FROM staff_attention_acknowledgments c WHERE c.staff_id=r.staff_id
   AND c.source_kind=CASE r.source_kind WHEN 'owner_morn_req' THEN 'owner_morn_cov' ELSE 'owner_aft_cov' END
   AND c.source_id=r.id AND c.ack_method='covered') covered,
  EXISTS(SELECT 1 FROM tk2m_priority_audit e JOIN staff_attention_acknowledgments q
   ON q.staff_id=e.staff_id AND e.detail LIKE CONCAT('Owner reminder #',q.id,' %')
   WHERE e.staff_id=r.staff_id AND e.event_type='dismissed' AND q.source_kind=r.source_kind
    AND q.ack_method='requested' AND q.id>r.id
    AND (UNIX_TIMESTAMP(q.acknowledged_at)+7200) DIV 86400=(UNIX_TIMESTAMP(r.acknowledged_at)+7200) DIV 86400) superseded,
  COALESCE(SUM(a.event_type='displayed'),0) displayed,
  COALESCE(SUM(a.event_type='dismissed'),0) dismissed,
  DATE_FORMAT(MAX(CASE WHEN a.event_type='displayed' THEN a.recorded_at END),'%Y-%m-%d %H:%i:%s') last_displayed,
  DATE_FORMAT(MAX(CASE WHEN a.event_type='dismissed' THEN a.recorded_at END),'%Y-%m-%d %H:%i:%s') last_dismissed
  FROM (SELECT id,staff_id,source_kind,source_key,acknowledged_at FROM staff_attention_acknowledgments
    WHERE source_kind IN (?,?) AND ack_method='requested' ORDER BY id DESC LIMIT 200) r
  LEFT JOIN tk2m_priority_audit a ON a.staff_id=r.staff_id AND a.event_type IN ('displayed','dismissed')
    AND a.detail LIKE CONCAT('Owner reminder #',r.id,' %')
  GROUP BY r.id,r.staff_id,r.source_kind,r.source_key,r.acknowledged_at ORDER BY r.id DESC`,sourceKinds);
 const names=new Map(people.map(p=>[Number(p.id),p.full_name]));
 return {ok:true,recipients:people.map(p=>({id:Number(p.id),name:p.full_name,role:p.role})),history:rows.map(r=>{
  const senderId=int(String(r.source_key).split(':')[1]);
  return {id:Number(r.id),staffId:Number(r.staff_id),name:names.get(Number(r.staff_id))||'Inactive staff #'+r.staff_id,
   kind:kindFor(r.source_kind),sender:names.get(senderId)||'Owner #'+senderId,
   requestedAt:r.requested_at,displayed:Number(r.displayed),dismissed:Number(r.dismissed),covered:Boolean(Number(r.covered)),superseded:Boolean(Number(r.superseded)),expired:Number(r.requested_epoch)<dayWindow(now).start,lastDisplayed:r.last_displayed,lastDismissed:r.last_dismissed};
 })};
}
async function send(db,user,input,now=new Date()){
 const kind=String(input?.kind||''),raw=input?.staffIds,op=String(input?.operationId||'').toLowerCase(),sender=int(user?.id);
 if(String(user?.role||'').toLowerCase()!=='owner'||!sender)throw fail(403,'Owner access required.');
 if(!Object.hasOwn(kinds,kind)||!uuid.test(op)||!Array.isArray(raw)||!raw.length||raw.length>200||raw.some(x=>!int(x)))throw fail(400,'Choose a reminder and at least one active staff member.');
 const ids=[...new Set(raw.map(int))].sort((a,b)=>a-b);
 return tx(db,async c=>{
  // Consistent row-lock order serializes sends to the same recipients, and
  // makes role/active-account validation atomic with the dispatch.
  const locked=[...new Set([...ids,sender])].sort((a,b)=>a-b);
  const [people]=await c.execute('SELECT id,role FROM staff_users WHERE '+staffSql+' AND id IN ('+locked.map(()=>'?').join(',')+') ORDER BY id FOR UPDATE',locked);
  if(!people.some(p=>Number(p.id)===sender&&p.role==='owner'))throw fail(403,'Active Owner access required.');
  if(ids.some(id=>!people.some(p=>Number(p.id)===id)))throw fail(409,'A selected recipient is no longer available. Refresh the list.');
  const key='owner:'+sender+':'+op;
  const [prior]=await c.execute('SELECT id,staff_id,source_kind FROM staff_attention_acknowledgments WHERE source_kind IN (?,?) AND source_key=? AND ack_method=\'requested\' ORDER BY staff_id',[...sourceKinds,key]);
  if(prior.length){
   if(prior.length!==ids.length||prior.some((r,i)=>Number(r.staff_id)!==ids[i]||r.source_kind!==kinds[kind]))throw fail(409,'This send token belongs to a different selection.');
   return {ok:true,requested:ids.length,replayed:true,requestIds:prior.map(r=>Number(r.id))};
  }
  const requestIds=[];
  for(const id of ids){
   const [[m]]=await c.execute('SELECT COALESCE(MAX(source_id),0) n FROM staff_attention_acknowledgments WHERE staff_id=? AND source_kind=?',[id,kinds[kind]]);
   const next=Number(m.n)+1;if(!Number.isSafeInteger(next)||next<1)throw fail(409,'Reminder sequence unavailable.');
   const [r]=await c.execute('INSERT INTO staff_attention_acknowledgments (staff_id,source_kind,source_id,source_key,ack_method,acknowledged_at) VALUES (?,?,?,?,\'requested\',FROM_UNIXTIME(?))',[id,kinds[kind],next,key,Math.floor(now.getTime()/1000)]);
   requestIds.push(Number(r.insertId));
  }
  return {ok:true,requested:ids.length,replayed:false,requestIds};
 });
}
async function pending(db,user,query,now=new Date()){
 const staff=await actor(db,user);client(query?.clientId);clientSince(query?.clientSince);
 // Latest outstanding request per kind represents a single current-day
 // review. Browser identity is evidence only, never a delivery cursor.
 const [[r]]=await db.execute('SELECT r.id,r.source_kind FROM staff_attention_acknowledgments r WHERE '+outstandingSql+
  " ORDER BY CASE r.source_kind WHEN 'owner_morn_req' THEN 0 ELSE 1 END,r.id DESC LIMIT 1",outstandingParams(staff,now));
 return {ok:true,reminder:r?{id:Number(r.id),kind:kindFor(r.source_kind)}:null};
}
async function recipientRequest(db,user,requestId,clientId,now=new Date()){
 const staff=await actor(db,user),id=int(requestId);client(clientId);
 if(!id)throw fail(400,'Invalid reminder request.');
 const r=await outstandingRequest(db,staff,id,now);
 if(!r)throw fail(404,'Reminder unavailable or already covered.');
 return {id,kind:kindFor(r.source_kind)};
}
async function observe(db,user,input,now=new Date()){
 const id=int(input?.requestId),browser=client(input?.clientId),event=String(input?.event||'');
 if(!id||!['displayed','item_opened','list_scrolled','dismissed'].includes(event))throw fail(400,'Invalid reminder observation.');
 return tx(db,async c=>{
  const staff=await actor(c,user,{lock:true}),vid=viewId(staff,id,browser);
  const [[r]]=await c.execute('SELECT id,source_kind FROM staff_attention_acknowledgments WHERE id=? AND staff_id=? AND source_kind IN (?,?) AND ack_method=\'requested\'',[id,staff,...sourceKinds]);
  if(!r)throw fail(404,'Reminder unavailable.');
  const context=kindFor(r.source_kind),marker=auditPrefix(id,browser);
  const [[start]]=await c.execute("SELECT DATE_FORMAT(business_day,'%Y-%m-%d') day,context_kind,detail,LEAST(86400000,GREATEST(0,TIMESTAMPDIFF(MICROSECOND,recorded_at,NOW(3)) DIV 1000)) elapsed FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='displayed' FOR UPDATE",[staff,vid]);
  if(event==='displayed'){
   if(!await outstandingRequest(c,staff,id,now))return {ok:true,closed:true,replayed:true,alreadyAcknowledged:true};
   if(start){if(start.detail!==marker+'displayed'||start.context_kind!==context)throw fail(409,'Reminder observation identity differs.');return {ok:true,viewId:vid,replayed:true};}
   await c.execute("INSERT INTO tk2m_priority_audit (staff_id,actor_staff_id,business_day,context_kind,view_id,event_type,priority_id,detail) VALUES (?,?,?,?,?,'displayed',0,?)",[staff,staff,dayAt(now),context,vid,marker+'displayed']);
   return {ok:true,viewId:vid,replayed:false};
  }
  if(input.viewId!==vid||!start||start.context_kind!==context||start.detail!==marker+'displayed')throw fail(409,'Reminder display has not been observed in this browser.');
  const [[closed]]=await c.execute("SELECT id FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='dismissed' LIMIT 1",[staff,vid]);
  if(closed||start.day!==dayAt(now)||!await outstandingRequest(c,staff,id,now))return {ok:true,closed:true,replayed:true,acknowledged:event==='dismissed'};
  let priorityId=0;
  if(event==='item_opened'){
   priorityId=int(input.priorityId);if(!priorityId)throw fail(400,'Invalid priority.');
   const [[p]]=await c.execute('SELECT id FROM tk2m_staff_priorities WHERE id=? AND staff_id=?',[priorityId,staff]);
   if(!p)throw fail(404,'Priority unavailable.');
  }
  let detail=marker+event;
  if(event==='dismissed'){
   detail+=input.destination==='communications'?'; opened communications':'; dismissed review';
   if(context==='afternoon'){
    const [[n]]=await c.execute('SELECT COUNT(*) n FROM tk2m_staff_priorities WHERE staff_id=? AND planned_for=?',[staff,shift(dayAt(now),1)]);
    detail+='; next-day plan '+Number(n.n)+'/3';
   }
  }
  const elapsed=Math.min(Number(start.elapsed)||0,Math.max(0,Math.floor(Number(input.elapsedMs)||0)));
  const [saved]=await c.execute('INSERT IGNORE INTO tk2m_priority_audit (staff_id,actor_staff_id,business_day,context_kind,view_id,event_type,priority_id,elapsed_ms,detail) VALUES (?,?,?,?,?,?,?,?,?)',[staff,staff,start.day,context,vid,event,priorityId,elapsed,detail]);
  if(event==='dismissed'&&saved.affectedRows)await acknowledgeSlot(c,staff,context,now);
  return {ok:true,acknowledged:event==='dismissed',replayed:!saved.affectedRows};
 });
}
module.exports={kinds,isManualEvent,list,send,pending,recipientRequest,observe,slotAcknowledged,acknowledgeSlot,acknowledgeLegacyBrief};
