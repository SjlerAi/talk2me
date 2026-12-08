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
      if(protection(c))reject('CONFLICT',protection(c)+'. No record changed.');
      const cell=phone(c.cell_number||c.cell_number_normalised),stored=phone(c.cell_number_normalised);
      if((present(c.cell_number)||present(c.cell_number_normalised))&&(!cell||(stored&&stored!==cell)))reject('CONFLICT','Verify the contact number before archiving.');
      const [[ready]]=await conn.query("SELECT r.id FROM crm_master_active a JOIN crm_master_runs r ON r.id=a.run_id AND r.state='ready' WHERE a.singleton=1");
      if(!ready)reject('CONFLICT','Master Register unavailable for protection checks.');
      const params={id:clientId,phone:cell||null,runId:ready.id};
      const checks=[
        ['SELECT id FROM mobile_base_current WHERE client_id=:id OR msisdn_normalised=:phone LIMIT 1 FOR UPDATE','Supplier service evidence exists'],
        ['SELECT id FROM mobile_events WHERE client_id=:id OR msisdn_normalised=:phone LIMIT 1 FOR UPDATE','Activation or upgrade history exists'],
        ['SELECT id FROM fixed_accounts WHERE linked_client_id=:id LIMIT 1 FOR UPDATE','Fixed account linked'],
        ["SELECT r.id FROM monthly_import_rows r JOIN monthly_import_batches b ON b.id=r.batch_id WHERE (r.matched_client_id=:id OR r.phone_normalised=:phone) AND r.import_status='confirmed' AND b.import_type IN ('activation','upgrade','base_details') LIMIT 1 FOR UPDATE",'Supplier import evidence requires review'],
        ["SELECT service_key FROM crm_master_services WHERE run_id=:runId AND (crm_client_id=:id OR phone=:phone) AND (mobile_base_id IS NOT NULL OR fixed_service_id IS NOT NULL OR crm_account_id IS NOT NULL OR link_state='needs_conflict_review') LIMIT 1 FOR UPDATE",'Master Register account/service or conflict evidence exists'],
        ["SELECT id FROM inquiries WHERE client_id=:id AND status IN ('open','follow_up','waiting_customer','waiting_network','waiting_supplier') LIMIT 1 FOR UPDATE",'Open inquiries must be resolved first'],
        ["SELECT id FROM staff_tasks WHERE related_client_id=:id AND status IN ('unread','seen','in_progress') LIMIT 1 FOR UPDATE",'Open tasks must be resolved first'],
        ["SELECT id FROM customer_followups WHERE client_id=:id AND status='open' LIMIT 1 FOR UPDATE",'Open follow-ups must be resolved first'],
        ["SELECT id FROM customer_callbacks WHERE client_id=:id AND status='scheduled' LIMIT 1 FOR UPDATE",'Scheduled callbacks must be resolved first']
      ];
      for(const [sql,msg] of checks){const [rows]=await conn.execute(sql,params);if(rows.length)reject('CONFLICT',msg+'. No record changed.');}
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
module.exports={changeProspect,protection,returnFilters};
