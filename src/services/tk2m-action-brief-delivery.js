'use strict';
const {dayAt,staffSql,loadActionBriefs}=require('./tk2m-staff-action-brief');
const {sendActionBrief}=require('./tk2m-action-brief-mail');
const {GERDA_PRIMARY_EMAIL,tk2mTasksConfigured}=require('./mailer');
const APP_URL='https://crm.tk2m.co.za';
function slotAt(now=new Date()){
 const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Johannesburg',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
 // Small catch-up window for the existing one-minute dispatcher, not a new scheduler.
 return time>='07:00'&&time<'07:15'?'07:00':time>='18:00'&&time<'18:15'?'18:00':null;
}
const address=v=>String(v||'').trim().toLowerCase();
function deliveryPlan(rows){
 const gerda=rows.filter(s=>s.role==='owner'&&address(s.email)===address(GERDA_PRIMARY_EMAIL));
 if(gerda.length!==1)throw Error('One verified active Gerda Owner mailbox is required');
 const used=new Map();
 for(const s of rows){const e=address(s.email);if(e)used.set(e,(used.get(e)||0)+1);}
 const approvedDomain=address(GERDA_PRIMARY_EMAIL).split('@')[1];
 const result=rows.map(s=>{
  const email=address(s.email),manager=Number(s.id)===Number(gerda[0].id);
  let unavailable=null;
  // All business-directory addresses use the known company domain. Any
  // exception is reported for owner review, never guessed or sent elsewhere.
  const domain=email.split('@')[1],approved=domain===approvedDomain||(s.role==='owner'&&domain==='b4s.co.za');
  if(!/^[^\s@<>;,]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)||!approved)unavailable='unverified_mailbox';
  else if(used.get(email)!==1)unavailable='shared_mailbox';
  else if(Number(s.enabled)!==1)unavailable='digest_disabled';
  return {...s,email,manager,unavailable};
 });
 if(result.find(x=>x.manager)?.unavailable)throw Error('Gerda management mailbox is unavailable or ambiguous');
 return result;
}
async function runDueActionBriefs(db,{enabled=false,now=new Date(),appUrl=APP_URL,send=sendActionBrief,mailReady=tk2mTasksConfigured,budgetMs=24000}={}){
 const started=Date.now(),slot=slotAt(now);
 if(!enabled||!slot)return {status:'not_due',results:[]};
 if(appUrl!==APP_URL)throw Error('Staff action brief refused: wrong application URL');
 if(!mailReady())throw Error('Staff action brief refused: outbound SMTP not configured');
 const day=dayAt(now),lock='tk2m-action-brief:'+day+':'+slot,conn=await db.getConnection();
 let locked=false,transaction=false;
 try{
  const [[l]]=await conn.execute('SELECT GET_LOCK(?,0) acquired',[lock]);
  if(Number(l.acquired)!==1)return {status:'busy',results:[]};
  locked=true;
  const [[backlog]]=await conn.execute("SELECT COUNT(*) n FROM staff_scheduled_communications WHERE status='pending' AND scheduled_for<=NOW()");
  // Never send a morning brief before already-due late-night/scheduled work
  // has been materialised as the recipient's actual CRM instruction.
  if(Number(backlog.n)>0)return {status:'waiting_for_due_communications',results:[]};
  await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await conn.beginTransaction();transaction=true;
  const [rows]=await conn.execute("SELECT s.id,s.full_name,s.role,s.email,COALESCE(p.work_digest_enabled,1) enabled FROM staff_users s LEFT JOIN staff_digest_preferences p ON p.staff_id=s.id WHERE "+staffSql.replace(/\b(id|is_active|deleted_at|password_hash|role|username|full_name)\b/g,'s.$1')+" ORDER BY s.full_name,s.id");
  const plan=deliveryPlan(rows);
  const summaries=await loadActionBriefs(conn,plan.map(s=>s.id),now,{includePriorities:true,includeAudit:true});
  const team=plan.map(s=>({name:s.full_name,role:s.role,...summaries.get(Number(s.id))}));
  await conn.commit();transaction=false;
  const results=[];
  for(const staff of plan){
   if(Date.now()-started>=budgetMs){return {status:'partial',day,slot,results};}
   if(staff.unavailable){results.push({staffId:Number(staff.id),status:staff.unavailable});continue;}
   const summary=summaries.get(Number(staff.id));if(!summary)throw Error('Recipient summary unavailable');
   const [[current]]=await conn.execute("SELECT s.id,s.role,s.email,COALESCE(p.work_digest_enabled,1) enabled FROM staff_users s LEFT JOIN staff_digest_preferences p ON p.staff_id=s.id WHERE s.id=? AND s.is_active=1 AND s.deleted_at IS NULL AND s.password_hash IS NOT NULL",[staff.id]);
   if(!current||current.role!==staff.role||address(current.email)!==staff.email||Number(current.enabled)!==1){
    results.push({staffId:Number(staff.id),status:'recipient_changed'});continue;
   }
   const [[duplicate]]=await conn.execute("SELECT COUNT(*) n FROM staff_users WHERE is_active=1 AND deleted_at IS NULL AND LOWER(TRIM(email))=?",[staff.email]);
   if(Number(duplicate.n)!==1){results.push({staffId:Number(staff.id),status:'shared_mailbox'});continue;}
   let logId;
   try{
    const [row]=await conn.execute("INSERT INTO daily_email_log (staff_id,recipient_email,email_type,digest_date,scheduled_slot,item_count,status) VALUES (?,?,'staff_work',?,?,?,'pending')",[staff.id,staff.email,day,slot,staff.manager?team.reduce((n,s)=>n+s.open+s.awaitingAcceptance,0):summary.open+summary.awaitingAcceptance]);
    logId=row.insertId;
   }catch(error){if(error.code==='ER_DUP_ENTRY'){results.push({staffId:Number(staff.id),status:'already_reserved'});continue;}throw error;}
   let result;
   try{result=await send({staff,summary,team:staff.manager?team:[],slot,appUrl});}
   catch(error){result={sent:false,error:String(error.message||'Delivery error').slice(0,500)};}
   // A crash or uncertain SMTP outcome leaves an existing reservation; never
   // blindly resend it. Failed/pending logs require explicit reconciliation.
   await conn.execute("UPDATE daily_email_log SET status=?,message_id=?,error_message=?,sent_at=CASE WHEN ?=1 THEN NOW() ELSE NULL END WHERE id=?",[result.sent?'sent':'failed',result.messageId||null,result.sent?null:String(result.error||'Delivery failed').slice(0,500),result.sent?1:0,logId]);
   results.push({staffId:Number(staff.id),status:result.sent?'sent':'failed'});
  }
  return {status:'processed',day,slot,results};
 }finally{
  try{if(transaction)await conn.rollback();}finally{try{if(locked)await conn.execute('SELECT RELEASE_LOCK(?)',[lock]);}finally{conn.release();}}
 }
}
module.exports={slotAt,deliveryPlan,runDueActionBriefs};
