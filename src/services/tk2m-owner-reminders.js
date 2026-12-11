'use strict';
// Owner dispatches are append-only, separate from scheduled brief acknowledgements.
// Existing namespaced attention rows hold each dispatch; priority audit records
// browser-specific observed display and dismissal. No business work is changed.
const crypto=require('node:crypto');
const {dayAt,shift,staffSql}=require('./tk2m-staff-action-brief');
const kinds={morning:'owner_morn_req',afternoon:'owner_aft_req'};
const sourceKinds=Object.values(kinds);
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
async function list(db,user){
 await actor(db,user,{owner:true});
 const [people]=await db.execute('SELECT id,full_name,role FROM staff_users WHERE '+staffSql+' ORDER BY full_name,id');
 const [rows]=await db.execute(`SELECT r.id,r.staff_id,r.source_kind,r.source_key,
  DATE_FORMAT(r.acknowledged_at,'%Y-%m-%d %H:%i:%s') requested_at,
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
   requestedAt:r.requested_at,displayed:Number(r.displayed),dismissed:Number(r.dismissed),lastDisplayed:r.last_displayed,lastDismissed:r.last_dismissed};
 })};
}
async function send(db,user,input){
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
   const [r]=await c.execute('INSERT INTO staff_attention_acknowledgments (staff_id,source_kind,source_id,source_key,ack_method) VALUES (?,?,?,?,\'requested\')',[id,kinds[kind],next,key]);
   requestIds.push(Number(r.insertId));
  }
  return {ok:true,requested:ids.length,replayed:false,requestIds};
 });
}
async function pending(db,user,query,now=new Date()){
 const staff=await actor(db,user),browser=client(query?.clientId),since=clientSince(query?.clientSince,now);
 // Active/reconnecting browsers receive every send since their own start,
 // independent of acknowledgement on another machine. A new browser also
 // gets recent sends and any older dispatch that nobody has acknowledged.
 const [[r]]=await db.execute(`SELECT r.id,r.source_kind FROM staff_attention_acknowledgments r
  WHERE r.staff_id=? AND r.source_kind IN (?,?) AND r.ack_method='requested'
    AND (r.acknowledged_at>=FROM_UNIXTIME(?) OR r.acknowledged_at>=DATE_SUB(NOW(),INTERVAL 1 DAY)
      OR NOT EXISTS (SELECT 1 FROM tk2m_priority_audit a WHERE a.staff_id=r.staff_id
        AND a.event_type='dismissed' AND a.detail LIKE CONCAT('Owner reminder #',r.id,' %')))
    AND NOT EXISTS (SELECT 1 FROM tk2m_priority_audit a WHERE a.staff_id=r.staff_id
      AND a.event_type='dismissed' AND a.detail LIKE CONCAT('Owner reminder #',r.id,' ',?,' %'))
  ORDER BY r.id LIMIT 1`,[staff,...sourceKinds,since,browser]);
 return {ok:true,reminder:r?{id:Number(r.id),kind:kindFor(r.source_kind)}:null};
}
async function recipientRequest(db,user,requestId,clientId){
 const staff=await actor(db,user),id=int(requestId),browser=client(clientId);
 if(!id)throw fail(400,'Invalid reminder request.');
 const [[r]]=await db.execute('SELECT id,source_kind FROM staff_attention_acknowledgments WHERE id=? AND staff_id=? AND source_kind IN (?,?) AND ack_method=\'requested\'',[id,staff,...sourceKinds]);
 if(!r)throw fail(404,'Reminder unavailable.');
 const [[closed]]=await db.execute("SELECT id FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='dismissed' LIMIT 1",[staff,viewId(staff,id,browser)]);
 if(closed)throw fail(409,'This browser already acknowledged that reminder.');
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
   if(start){if(start.detail!==marker+'displayed'||start.context_kind!==context)throw fail(409,'Reminder observation identity differs.');return {ok:true,viewId:vid,replayed:true};}
   await c.execute("INSERT INTO tk2m_priority_audit (staff_id,actor_staff_id,business_day,context_kind,view_id,event_type,priority_id,detail) VALUES (?,?,?,?,?,'displayed',0,?)",[staff,staff,dayAt(now),context,vid,marker+'displayed']);
   return {ok:true,viewId:vid,replayed:false};
  }
  if(input.viewId!==vid||!start||start.context_kind!==context||start.detail!==marker+'displayed')throw fail(409,'Reminder display has not been observed in this browser.');
  const [[closed]]=await c.execute("SELECT id FROM tk2m_priority_audit WHERE staff_id=? AND view_id=? AND event_type='dismissed' LIMIT 1",[staff,vid]);
  if(closed)return {ok:true,closed:true,replayed:true,acknowledged:event==='dismissed'};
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
  return {ok:true,acknowledged:event==='dismissed',replayed:!saved.affectedRows};
 });
}
module.exports={kinds,isManualEvent,list,send,pending,recipientRequest,observe};
