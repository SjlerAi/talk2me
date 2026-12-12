'use strict';
// A legacy early request is another trigger for the same afternoon slot.
// Explicit repeated sends use the Daily Reminder Control Centre. Neither
// review acknowledgement completes the underlying business work.
const {dayAt,staffSql}=require('./tk2m-staff-action-brief');
const {slotAcknowledged}=require('./tk2m-owner-reminders');
const REQUEST='early_brief_req',DONE='early_brief_done';
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const fail=(status,message)=>Object.assign(new Error(message),{status,expose:true});
const dayId=now=>Number(dayAt(now).replace(/-/g,''));
function beforeAfternoon(now){const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Johannesburg',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now).split(':');return Number(p[0])*60+Number(p[1])<990;}
async function assertOwner(db,user,lock=false){
 const actor=id(user?.id);
 if(!actor||String(user?.role||'').toLowerCase()!=='owner')throw fail(403,'Owner access required.');
 const [[r]]=await db.execute("SELECT id FROM staff_users WHERE id=? AND role='owner' AND "+staffSql+(lock?' FOR UPDATE':''),[actor]);
 if(!r)throw fail(403,'Active Owner access required.');
 return actor;
}
async function listOwners(db,user,now=new Date()){
 await assertOwner(db,user);
 const [rows]=await db.execute("SELECT s.id,s.full_name, r.acknowledged_at requested_at,d.acknowledged_at dismissed_at FROM staff_users s LEFT JOIN staff_attention_acknowledgments r ON r.staff_id=s.id AND r.source_kind=? AND r.source_id=? LEFT JOIN staff_attention_acknowledgments d ON d.staff_id=s.id AND d.source_kind=? AND d.source_id=? WHERE s.role='owner' AND "+staffSql.replace(/\b(id|is_active|deleted_at|password_hash|role|username|full_name)\b/g,'s.$1')+" ORDER BY s.full_name,s.id",[REQUEST,dayId(now),DONE,dayId(now)]);
 return {ok:true,available:beforeAfternoon(now),day:dayAt(now),recipients:await Promise.all(rows.map(async r=>({id:id(r.id),name:r.full_name,status:r.dismissed_at||await slotAcknowledged(db,Number(r.id),'afternoon',now)?'dismissed':r.requested_at?'requested':'not_requested'})))};
}
async function requestEarlyReview(db,user,input,now=new Date()){
 if(!beforeAfternoon(now))throw fail(409,'The normal 16:30 review is now available.');
 const ids=Array.isArray(input?.staffIds)?[...new Set(input.staffIds.map(id))]:[];
 if(!ids.length||ids.length>2||ids.some(x=>!x))throw fail(400,'Select one or two Owner recipients.');
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const actor=id(user?.id);
  if(!actor||String(user?.role||'').toLowerCase()!=='owner')throw fail(403,'Owner access required.');
  const locked=[...new Set([...ids,actor])].sort((a,b)=>a-b);
  const [rows]=await conn.execute("SELECT id FROM staff_users WHERE role='owner' AND "+staffSql+" AND id IN ("+locked.map(()=>'?').join(',')+") ORDER BY id FOR UPDATE",locked);
  if(!rows.some(r=>Number(r.id)===actor))throw fail(403,'Active Owner access required.');
  if(rows.length!==locked.length)throw fail(409,'An eligible Owner recipient is unavailable.');
  let created=0;
  for(const recipient of ids){
   if(await slotAcknowledged(conn,recipient,'afternoon',now))continue;
   const [r]=await conn.execute("INSERT IGNORE INTO staff_attention_acknowledgments (staff_id,source_kind,source_id,source_key,ack_method) VALUES (?,?,?,?,'requested')",[recipient,REQUEST,dayId(now),'owner-early-review:'+actor]);created+=r.affectedRows;
  }
  await conn.commit();return {ok:true,requested:ids.length,created};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
async function pendingEarlyReview(db,staffId,now=new Date()){
 if(!id(staffId)||!beforeAfternoon(now)||await slotAcknowledged(db,staffId,'afternoon',now))return false;
 const [[r]]=await db.execute("SELECT COUNT(*) n FROM staff_attention_acknowledgments a JOIN staff_users s ON s.id=a.staff_id AND s.is_active=1 AND s.deleted_at IS NULL AND s.role='owner' WHERE a.staff_id=? AND a.source_kind=? AND a.source_id=? AND NOT EXISTS (SELECT 1 FROM staff_attention_acknowledgments d WHERE d.staff_id=a.staff_id AND d.source_kind=? AND d.source_id=a.source_id)",[staffId,REQUEST,dayId(now),DONE]);
 return Number(r.n)===1;
}
async function dismissEarlyReview(conn,staffId,now){
 await conn.execute("INSERT IGNORE INTO staff_attention_acknowledgments (staff_id,source_kind,source_id,source_key,ack_method) VALUES (?,?,?,'owner-early-review','reviewed')",[staffId,DONE,dayId(now)]);
}
module.exports={REQUEST,DONE,beforeAfternoon,listOwners,requestEarlyReview,pendingEarlyReview,dismissEarlyReview};
