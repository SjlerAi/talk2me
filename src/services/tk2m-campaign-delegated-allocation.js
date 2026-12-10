'use strict';
// Delegated current-campaign allocation only. It never creates a customer,
// edits a supplier file, transfers ownership, or dispatches external messages.
const crypto=require('node:crypto');
const db=require('../config/db');
const campaign=require('./black-friday-campaign');
const delegation=require('../middleware/tk2m-staff-delegation');
const {businessDate}=require('../middleware/auth');
const {normaliseSouthAfricanMobile:phone,MOBILE_PHONE_FIELDS}=require('./sa-phone-normalisation');
const id=v=>/^[1-9]\d*$/.test(String(v??''))&&Number.isSafeInteger(Number(v))?Number(v):0;
const fail=(status,message)=>Object.assign(Error(message),{status});
const key=v=>String(v??'').trim().toUpperCase().replace(/\s/g,'');
const dueLabel=v=>String(v??'').trim().toLowerCase()==='due';
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const dateValue=v=>campaign.date(v)||null;
function seal(row,client,source,staff){
 return crypto.createHash('sha256').update(JSON.stringify([id(row.id),id(row.batch_id),row.msisdn,row.source_name||null,row.source_email||null,dateValue(row.eligible_at),row.source_upgrade_label,Number(row.source_row_count),row.review_flags||null,row.match_status,id(row.matched_client_id),id(client.id),id(client.account_id),key(client.account_number),phone(client.cell_number_normalised||client.cell_number),client.client_name,client.package_name||null,client.handset||null,client.account_authority_status||null,client.line_status,client.lifecycle_status,dateValue(client.next_upgrade_date),source,id(staff)])).digest('hex');
}
function candidate(row,staff){
 const c=row.crm;
 return Boolean(row.can_select_for_dispatch&&row.match_status==='matched'&&c&&id(c.account_id)&&key(c.account_number)&&c.line_status==='active'&&c.lifecycle_status==='client'&&phone(c.cell_number_normalised||c.cell_number)===phone(row.msisdn)&&phone(row.msisdn)&&Number(row.source_row_count)===1&&row.source_lines.length===1&&phone(row.source_lines[0].msisdn)===phone(row.msisdn)&&dueLabel(row.source_lines[0].upgrade_label)&&dateValue(row.source_lines[0].eligible_at)===dateValue(row.eligible_at)&&dueLabel(row.source_upgrade_label)&&dateValue(row.eligible_at)&&dateValue(row.eligible_at)<=businessDate()&&dateValue(c.next_upgrade_date)&&dateValue(c.next_upgrade_date)<=businessDate()&&!row.owner.review&&id(row.owner.staff_id)===id(staff));
}
async function prepare(req,batch,page,staff){
 const eligible={},possible=page.rows.filter(row=>candidate(row,staff));
 const clientIds=[...new Set(possible.map(row=>id(row.crm.id)))];
 const [actionable]=clientIds.length?await db.execute('SELECT id,COUNT(*) n FROM crm_v_master_actionable_upgrades WHERE id IN ('+clientIds.map(()=>'?').join(',')+') GROUP BY id',clientIds):[[]];
 const approved=new Set(actionable.filter(row=>Number(row.n)===1).map(row=>id(row.id)));
 for(const row of page.rows){row.can_select_for_dispatch=candidate(row,staff)&&approved.has(id(row.crm.id));if(row.can_select_for_dispatch)eligible[id(row.id)]=seal(row,row.crm,row.source_lines,staff);}
 const token=crypto.randomBytes(32).toString('hex');
 req.session.campaignDelegatedPreview={token,actor:id(req.session.user.id),staff:id(staff),batch:id(batch.id),expires:Date.now()+10*60*1000,eligible};
 return token;
}
function validDeadline(v){
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v))return null;
 const d=new Date(v+':00Z');if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,16)!==v||v.slice(0,10)<businessDate()||v>'2099-12-31T23:59')return null;
 return v.replace('T',' ')+':00';
}
async function dispatch(req,res){
 const pending=req.session.campaignDelegatedPreview,body=req.body||{},staff=id(body.bulk_staff_id),due=validDeadline(body.due_at);
 if(!pending||pending.actor!==id(req.session.user.id)||!same(body.delegated_campaign_token,pending.token)||pending.expires<=Date.now()||staff!==pending.staff||body.mode!=='owner'||body.pool!=='own'||body.confirm_verified!=='yes')throw fail(403,'Review the selected staff member and confirm a current verified campaign preview.');
 const ids=(Array.isArray(body.contacts)?body.contacts:[body.contacts]).map(id);
 if(!ids.length||ids.length>25||new Set(ids).size!==ids.length||ids.some(n=>!n||!Object.hasOwn(pending.eligible,n))||!due)throw fail(400,'Select up to 25 verified visible customers and a valid follow-up deadline.');
 const note=String(body.note||'').trim();
 if(note.length>750)throw fail(400,'The instructions exceed 750 characters.');
 delete req.session.campaignDelegatedPreview;
 const conn=await db.getConnection();
 try{
   await conn.beginTransaction();
   if(!await delegation.inTransaction(req,res,conn,'campaign.allocate'))throw fail(403,'The campaign allocation responsibility was withdrawn.');
   const [[recipient]]=await conn.execute('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[staff]);
   if(!recipient||recipient.role==='owner'||Number(recipient.is_active)!==1||recipient.deleted_at)throw fail(409,'The existing staff owner is no longer eligible.');
   const [[current]]=await conn.execute('SELECT batch_id FROM bf26_current WHERE id=1 FOR UPDATE');
   if(!current||id(current.batch_id)!==pending.batch)throw fail(409,'The current campaign changed; reopen the calling list.');
   const [[latestGrouped]]=await conn.execute('SELECT id FROM ga26_batches ORDER BY id DESC LIMIT 1 FOR UPDATE');
   const applied=[];
   for(const contactId of [...ids].sort((a,b)=>a-b)){
     const [[row]]=await conn.execute('SELECT * FROM bf26_contacts WHERE id=? AND batch_id=? FOR UPDATE',[contactId,pending.batch]);
     const [[prior]]=await conn.execute('SELECT * FROM bf26_actions WHERE contact_id=? FOR UPDATE',[contactId]);
     const canonical=phone(row?.msisdn);
     if(!row||prior||!canonical||row.match_status!=='matched'||!id(row.matched_client_id)||row.review_flags||!dueLabel(row.source_upgrade_label)||Number(row.source_row_count)!==1||!dateValue(row.eligible_at)||dateValue(row.eligible_at)>businessDate())throw fail(409,'A selected campaign number requires review or already has a recorded action. No tasks were created.');
     const aliases=[canonical,'0'+canonical.slice(2),'+'+canonical];
     const [candidates]=await conn.execute('SELECT * FROM clients WHERE '+MOBILE_PHONE_FIELDS.map(k=>k+' IN (?,?,?)').join(' OR ')+' ORDER BY id FOR UPDATE',MOBILE_PHONE_FIELDS.flatMap(()=>aliases));
     if(candidates.length!==1)throw fail(409,'A selected number no longer uniquely identifies an existing CRM line.');
     const c=candidates[0];
     if(id(c.id)!==id(row.matched_client_id)||Number(c.is_active)!==1||c.lifecycle_status!=='client'||c.line_status!=='active'||c.cancellation_date||phone(c.cell_number_normalised||c.cell_number)!==canonical||!id(c.account_id)||!dateValue(c.next_upgrade_date)||dateValue(c.next_upgrade_date)>businessDate())throw fail(409,'The selected mobile contract is no longer a verified current due line.');
     const [actionable]=await conn.execute('SELECT id FROM crm_v_master_actionable_upgrades WHERE id=? FOR UPDATE',[c.id]);
     if(actionable.length!==1)throw fail(409,'The selected line is not actionable in the master upgrade register. No tasks were created.');
     const [[a]]=await conn.execute('SELECT * FROM customer_accounts WHERE id=? FOR UPDATE',[c.account_id]);
     const account=key(a?.account_number);
     if(!a||a.account_status!=='active'||!account||key(c.account_number)!==account)throw fail(409,'The selected CRM account is not independently established.');
     const [siblings]=await conn.execute("SELECT id,account_id,account_number FROM clients WHERE account_id=? OR UPPER(REPLACE(TRIM(account_number),' ',''))=? ORDER BY id FOR UPDATE",[a.id,account]);
     if(siblings.some(s=>id(s.account_id)!==id(a.id)||key(s.account_number)!==account))throw fail(409,'Another customer relationship needs review.');
     const clientIds=siblings.map(s=>id(s.id));
     const [assignments]=await conn.execute("SELECT assigned_staff_id FROM client_assignments WHERE is_active=1 AND (client_id IN ("+clientIds.map(()=>'?').join(',')+") OR UPPER(REPLACE(TRIM(account_number),' ',''))=?) FOR UPDATE",[...clientIds,account]);
     const owners=new Set([a.assigned_staff_id,...assignments.map(x=>x.assigned_staff_id)].map(id).filter(Boolean));
     if(owners.size!==1||!owners.has(staff))throw fail(409,'The selected customer does not belong uniquely to the chosen staff member.');
     const [groups]=await conn.execute("SELECT l.review_required,l.service_type,g.account_number,g.crm_account_id FROM ga26_lines l JOIN ga26_accounts g ON g.id=l.ga_account_id WHERE l.batch_id=? AND l.phone IN (?,?,?) FOR UPDATE",[latestGrouped?.id||0,...aliases]);
     if(groups.length>1||groups.some(g=>Number(g.review_required)!==0||g.service_type!=='mobile'||id(g.crm_account_id)!==id(a.id)||key(g.account_number)!==account))throw fail(409,'Grouped telephone evidence is unresolved or conflicting.');
     const [sourceRows]=await conn.execute('SELECT source_payload FROM bf26_lines WHERE contact_id=? ORDER BY source_excel_row FOR UPDATE',[contactId]);
     let source;try{source=sourceRows.map(s=>JSON.parse(s.source_payload));}catch{throw fail(409,'The original campaign source evidence is invalid.');}
     if(source.length!==1||phone(source[0].msisdn)!==canonical||!dueLabel(source[0].upgrade_label)||dateValue(source[0].eligible_at)!==dateValue(row.eligible_at)||!same(pending.eligible[contactId],seal(row,c,source,staff)))throw fail(409,'The selected source or CRM evidence changed. Reopen the calling list.');
     for(const sql of [
       "SELECT id FROM staff_tasks WHERE related_client_id=? AND type='task' AND status IN ('unread','seen','in_progress') FOR UPDATE",
       "SELECT id FROM customer_followups WHERE client_id=? AND status='open' FOR UPDATE",
       "SELECT id FROM customer_callbacks WHERE client_id=? AND status='scheduled' FOR UPDATE",
       "SELECT id FROM inquiries WHERE client_id=? AND status IN ('open','follow_up','waiting_customer','waiting_network','waiting_supplier') FOR UPDATE"
     ]){const [open]=await conn.execute(sql,[c.id]);if(open.length)throw fail(409,'A selected customer already has open CRM work. No tasks were created.');}
     const message=['Black Friday 2026 — verify eligibility, approved deals and available stock before quoting.','Customer: '+(row.source_name||c.client_name),'Telephone: '+row.msisdn,'Verified CRM account: '+a.account_number,'Existing staff owner: '+recipient.full_name,'Original source: '+[source[0].tariff_description||source[0].tariff,source[0].eligible_at,source[0].upgrade_label].filter(Boolean).join(' | '),'Record the call outcome and next action.',note?'Coordinator note: '+note:''].filter(Boolean).join('\n');
     const [task]=await conn.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,related_client_id,due_at,email_status) VALUES('task',?,?,?,?,?,?,?,?,?)",['Black Friday follow-up: '+String(row.source_name||row.msisdn).slice(0,120),message,'high','unread',staff,req.session.user.id,c.id,due,'not_configured']);
     await conn.execute("INSERT INTO bf26_actions(contact_id,assigned_staff_id,task_id,call_status,call_note,due_at,updated_by) VALUES(?,?,?,'assigned',?,?,?)",[contactId,staff,task.insertId,note||null,due,req.session.user.id]);
     await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?)',[req.session.user.id,'delegated_campaign_followup_allocated','bf26_contacts',contactId,'Created an internal calling task for the existing verified staff owner',JSON.stringify({batchId:pending.batch,taskId:task.insertId,clientId:c.id,staffId:staff}),String(req.ip||'').slice(0,64),String(req.get('user-agent')||'').slice(0,255)]);
     applied.push(task.insertId);
   }
   await conn.commit();return {applied,staff};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
module.exports={prepare,dispatch};
