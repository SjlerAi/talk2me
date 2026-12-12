'use strict';
const {normaliseSouthAfricanMobile:phone}=require('./sa-phone-normalisation');
const clean=v=>String(v??'').trim();
const present=v=>clean(v)!=='';
function reject(code,msg){const e=new Error(msg);e.code=code;throw e;}
function protection(c){
  if(present(c.account_number)||Number(c.account_id)||present(c.master_account_number))return 'Linked account — review first';
  if(c.master_link_state==='needs_conflict_review')return 'Master review required';
  if(['active','suspended','cancelled','inactive'].includes(c.line_status)||c.previous_upgrade_date||c.next_upgrade_date||c.upgrade_date||c.cancellation_date||present(c.package_name)||present(c.handset)||Number(c.monthly_invoice_amount)>0||c.lead_status==='converted')return 'Contract or sale evidence — review first';
  return '';
}

// Use the same evidence checks for the read-only Customers screen and the
// locked archive transaction. Display-enriched fields are not raw client facts.
function archiveInput(c){
  const reason=protection(c);
  if(reason)return {reason};
  const cell=phone(c.cell_number||c.cell_number_normalised),stored=phone(c.cell_number_normalised);
  if((present(c.cell_number)||present(c.cell_number_normalised))&&(!cell||(stored&&stored!==cell)))return {reason:'Verify the contact number before archiving'};
  return {id:Number(c.id),phone:cell||null,localPhone:cell?'0'+cell.slice(2):null,reason:''};
}
async function archiveSchema(db){
  // Some fixed-account schema generations have a direct client reference;
  // others link through canonical accounts and the normalized contact number.
  // An optional legacy column must not make every otherwise eligible archive
  // request fail with ER_BAD_FIELD_ERROR. Keep the canonical checks in both.
  const [columns]=await db.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='fixed_accounts' AND COLUMN_NAME IN ('linked_client_id','contact_number_normalised')");
  const names=new Set(columns.map(c=>c.COLUMN_NAME));
  if(!names.has('contact_number_normalised'))reject('CONFLICT','Fixed account protection unavailable. No record changed.');
  return {legacyFixedLink:names.has('linked_client_id')};
}
function evidenceChecks(schema){
  return [
    ['id','mobile_base_current','client_id=:id OR msisdn_normalised IN (:phone,:localPhone)','Supplier service evidence exists'],
    ['id','mobile_events','client_id=:id OR msisdn_normalised IN (:phone,:localPhone)','Activation or upgrade history exists'],
    ['id','fixed_accounts',(schema.legacyFixedLink?'linked_client_id=:id OR ':'')+'contact_number_normalised IN (:phone,:localPhone)','Fixed account linked'],
    ['r.id','monthly_import_rows r JOIN monthly_import_batches b ON b.id=r.batch_id',"(r.matched_client_id=:id OR r.phone_normalised IN (:phone,:localPhone)) AND r.import_status='confirmed' AND b.import_type IN ('activation','upgrade','base_details')",'Supplier import evidence requires review'],
    ['s.service_key','crm_master_services s LEFT JOIN crm_master_customers m ON m.run_id=s.run_id AND m.customer_key=s.master_customer_key',"s.run_id=:runId AND (s.crm_client_id=:id OR s.phone IN (:phone,:localPhone) OR EXISTS (SELECT 1 FROM crm_master_service_sources src WHERE src.run_id=s.run_id AND src.service_key=s.service_key AND src.source_type='client' AND src.source_id=CAST(:id AS CHAR CHARACTER SET ascii))) AND (s.mobile_base_id IS NOT NULL OR s.fixed_service_id IS NOT NULL OR s.crm_account_id IS NOT NULL OR m.crm_account_id IS NOT NULL OR NULLIF(TRIM(m.account_number),'') IS NOT NULL OR s.link_state='needs_conflict_review')",'Master Register account/service or conflict evidence exists'],
    ['id','inquiries',"client_id=:id AND status IN ('open','follow_up','waiting_customer','waiting_network','waiting_supplier')",'Open inquiries must be resolved first'],
    ['id','staff_tasks',"related_client_id=:id AND status IN ('unread','seen','in_progress')",'Open tasks must be resolved first'],
    ['id','customer_followups',"client_id=:id AND status='open'",'Open follow-ups must be resolved first'],
    ['id','customer_callbacks',"client_id=:id AND status='scheduled'",'Scheduled callbacks must be resolved first']
  ];
}
const READY_SQL="SELECT r.id FROM crm_master_active a JOIN crm_master_runs r ON r.id=a.run_id AND r.state='ready' WHERE a.singleton=1";
async function lockedArchiveProtection(conn,c){
  const input=archiveInput(c);
  if(input.reason)return input.reason;
  const [[ready]]=await conn.query(READY_SQL+' LOCK IN SHARE MODE');
  if(!ready)return 'Master Register unavailable for protection checks';
  const schema=await archiveSchema(conn);
  const params={...input,runId:ready.id};
  for(const [field,table,where,reason] of evidenceChecks(schema)){
    const [rows]=await conn.execute('SELECT '+field+' FROM '+table+' WHERE '+where+' LIMIT 1 FOR UPDATE',params);
    if(rows.length)return reason;
  }
  return '';
}
// One bounded batched read, not a separate sequence of queries for each row.
// The mutation repeats these checks with locks; a stale screen cannot bypass
// protection. A missing or unavailable evidence source never becomes eligible.
async function archiveProtections(db,clients){
  const result=new Map(),pending=[];
  for(const c of clients){
    if(c.lifecycle_status!=='prospect'||Number(c.is_active)!==1)continue;
    const input=archiveInput(c);
    if(input.reason)result.set(Number(c.id),input.reason);
    else pending.push(input);
  }
  if(!pending.length)return result;
  if(pending.length>50)reject('INVALID','Archive eligibility page is too large.');
  try{
    const [[ready]]=await db.query(READY_SQL);
    if(!ready){for(const c of pending)result.set(c.id,'Master Register unavailable for protection checks');return result;}
    const schema=await archiveSchema(db),checks=evidenceChecks(schema),params={runId:ready.id};
    const derived=pending.map((c,i)=>{
      params['id'+i]=c.id;params['phone'+i]=c.phone;params['localPhone'+i]=c.localPhone;
      // Normalized contact numbers and client IDs contain ASCII digits only.
      // Use the common ASCII repertoire for derived values, letting each
      // evidence column's own utf8mb4 collation govern the comparison.
      // Comparing two implicit utf8mb4 collations can make all rows fail.
      return 'SELECT :id'+i+' candidate_id, CAST(:phone'+i+' AS CHAR CHARACTER SET ascii) candidate_phone, CAST(:localPhone'+i+' AS CHAR CHARACTER SET ascii) candidate_local_phone';
    }).join(' UNION ALL ');
    const cases=checks.map(([field,table,where],i)=>{
      const correlated=where.replace(/:id\b/g,'candidate.candidate_id').replace(/:phone\b/g,'candidate.candidate_phone').replace(/:localPhone\b/g,'candidate.candidate_local_phone');
      return 'WHEN EXISTS(SELECT 1 FROM '+table+' WHERE '+correlated+') THEN '+(i+1);
    }).join(' ');
    const [rows]=await db.execute('SELECT candidate.candidate_id, CASE '+cases+' ELSE 0 END evidence_code FROM ('+derived+') candidate',params);
    const seen=new Set();
    for(const row of rows){
      const id=Number(row.candidate_id),code=Number(row.evidence_code);
      if(!pending.some(p=>p.id===id)||seen.has(id)||!Number.isInteger(code)||code<0||code>checks.length)throw Error('Archive eligibility response invalid');
      seen.add(id);result.set(id,code?checks[code-1][3]:'');
    }
    if(seen.size!==pending.length)throw Error('Archive eligibility response incomplete');
  }catch(error){
    // Avoid hiding every action due to a generic page failure; clearly
    // distinguish an unavailable check from actual protection evidence.
    for(const c of pending)result.set(c.id,'Archive eligibility unavailable — review required');
  }
  return result;
}
async function changeProspect({db,user,clientId,action,reason,ip='',ua=''}){
  if(!['owner','manager'].includes(user?.role)||!Number.isSafeInteger(Number(user.id))||Number(user.id)<1)reject('DENIED','Only Owner or Manager may perform prospect actions.');
  if(!Number.isSafeInteger(clientId)||clientId<1||!['won_sale','archive','restore'].includes(action))reject('INVALID','Invalid prospect action.');
  const why=clean(reason);
  if(action==='archive'&&(!why||why.length>450))reject('INVALID','Enter an archive reason of 1–450 characters.');
  const conn=await db.getConnection();
  try{
    await conn.beginTransaction();
    const [[c]]=await conn.execute('SELECT * FROM clients WHERE id=:id LIMIT 1 FOR UPDATE',{id:clientId});
    if(!c)reject('NOT_FOUND','Prospect not found.');
    if(c.lifecycle_status!=='prospect')reject('CONFLICT','This is not a prospect. Review the customer instead.');
    const active=Number(c.is_active)===1;
    if(action==='restore'){
      if(active)reject('CONFLICT','This prospect is already active.');
      const [[last]]=await conn.execute("SELECT action_type FROM audit_log WHERE entity_type='clients' AND entity_id=:id AND action_type IN ('prospect_archived','prospect_restored') ORDER BY id DESC LIMIT 1",{id:clientId});
      if(last?.action_type!=='prospect_archived')reject('CONFLICT','Legacy inactive record requires protected review.');
    }else if(!active)reject('CONFLICT','Prospect is already inactive.');
    if(action==='won_sale'){
      const [assigned]=await conn.execute("SELECT DISTINCT a.assigned_staff_id FROM client_assignments a JOIN staff_users s ON s.id=a.assigned_staff_id AND s.is_active=1 WHERE a.is_active=1 AND (a.client_id=:id OR (:account<>'' AND a.account_number=:account))",{id:clientId,account:clean(c.account_number)});
      if(assigned.length!==1)reject('CONFLICT','Assign exactly one active staff member before confirming a sale.');
    }else if(action==='archive'){
      const reason=await lockedArchiveProtection(conn,c);
      if(reason)reject('CONFLICT',reason+'. No record changed.');
    }
    const before={is_active:Number(c.is_active),lifecycle_status:c.lifecycle_status,lead_status:c.lead_status};
    const after=action==='won_sale'?{...before,lifecycle_status:'client',lead_status:'converted'}:{...before,is_active:action==='archive'?0:1};
    const actionType=({won_sale:'prospect_converted_to_client',archive:'prospect_archived',restore:'prospect_restored'})[action];
    const description=action==='archive'?'Standalone prospect archived. Reason: '+why:action==='restore'?'Archived prospect restored.':'Won sale confirmed on existing CRM record.';
    const [changed]=await conn.execute("UPDATE clients SET is_active=:is_active,lifecycle_status=:lifecycle_status,lead_status=:lead_status,updated_at=NOW() WHERE id=:id AND lifecycle_status='prospect' AND is_active=:wasActive",{...after,id:clientId,wasActive:before.is_active});
    if(changed.affectedRows!==1)reject('CONFLICT','Prospect changed. Refresh and try again.');
    await conn.execute("INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES (:staffId,:actionType,'clients',:id,:description,:before,:after,:ip,:ua)",{staffId:Number(user.id),actionType,id:clientId,description,before:JSON.stringify(before),after:JSON.stringify(after),ip:clean(ip).slice(0,64),ua:clean(ua).slice(0,255)});
    await conn.commit();return actionType;
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
function returnFilters(input){const p=new URLSearchParams(String(input||'').slice(0,4000)),out=new URLSearchParams();for(const k of ['q','view','scope','staff_id','upgrade_month','date','from','to','work','status','sort','focus','birthday','contact','unallocated','page'])if(p.has(k))out.set(k,p.get(k));return out;}
module.exports={changeProspect,protection,returnFilters,archiveProtections,lockedArchiveProtection};
