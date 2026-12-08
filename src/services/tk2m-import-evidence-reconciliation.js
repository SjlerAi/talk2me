'use strict';

// TK2M's independently reconciled pre-December import cohort. The identifiers
// are scoped to the authoritative promoted TK2M database, not other projects.
// This is a live-evidence view, NOT a persisted approval or applied action.
const {normaliseSouthAfricanMobile:phone,MOBILE_PHONE_FIELDS}=require('./sa-phone-normalisation');
const {normaliseAccountCore:core}=require('./base-details-reconciliation');
const BASE_TYPES=new Set(['stage_base_new_service_existing_account','stage_base_existing_client','stage_base_existing_history']);
const GOOD_MASTER=new Set(['verified_crm_supplier_link','account_only_no_customer','crm_customer_linked']);
const str=v=>String(v??'').trim();
const id=v=>Number(v)||0;
const sameId=(a,b)=>id(a)>0&&id(a)===id(b);
const direct=c=>phone(c?.cell_number||c?.cell_number_normalised);
const validDirect=c=>Boolean(c&&direct(c)&&(!phone(c.cell_number_normalised)||!phone(c.cell_number)||phone(c.cell_number)===phone(c.cell_number_normalised)));
const indexed=(rows,key)=>{const m=new Map();for(const r of rows){const k=key(r);if(k){if(!m.has(k))m.set(k,[]);m.get(k).push(r)}}return m;};
const one=rows=>rows?.length===1?rows[0]:null;
const eligible=r=>Boolean(r.action_id&&r.match_id&&r.row_fingerprint&&r.applied_status==='not_applied'&&r.import_status==='confirmed'&&['pending','approved'].includes(r.review_status)&&['pending','approved'].includes(r.approval_status)&&r.classification!=='conflict');
function enabled(env=process.env){return env.CRM_LIVE_MODE==='true'&&env.CRM_STAGE_MODE==='false'&&env.DB_NAME==='talk_crm_stage'&&env.APP_URL==='https://crm.tk2m.co.za';}
function historicalAuto(row){
  const batch=Number(row.batch_id);
  return Number.isSafeInteger(batch)&&batch>=1&&batch<=19&&
    (String(row.action_type||'').startsWith('stage_base_')||['link_existing_mobile_base','link_mobile_client','create_mobile_record'].includes(row.action_type));
}
function historicalWriteHeld(row,active=enabled()){
  return active&&historicalAuto(row)&&['not_applied','failed'].includes(row.applied_status);
}
function blockHistoricalBulk(row,classification,active=enabled()){
  if(!active||!historicalAuto(row))return classification;
  if(classification.category==='evidence_only')return classification;
  if(['completed','failed','identity_rejected','missing_information','account_number'].includes(classification.category)||['rejected','deferred'].includes(row.approval_status)||['rejected','deferred'].includes(row.review_status)||row.applied_status!=='not_applied'||row.import_status!=='confirmed')return classification;
  let group,reason;
  if(String(row.action_type).startsWith('stage_base_')){
    group='historical_account';
    reason='Stored Base Details evidence still requires account, client or Master Register link verification. Preserve prior conflicts; do not import the service again.';
  }else if(row.action_type==='link_existing_mobile_base'){
    group='historical_transaction';
    reason='Verify the existing supplier-service relationship and matching original activation or upgrade transaction. Do not replay or overwrite historical dates.';
  }else if(classification.safe&&row.action_type==='create_mobile_record'){
    group='historical_customer';
    reason='Historical provisional creation requires verified identity and current supplier evidence; no new customer is created automatically.';
  }else if(classification.safe&&row.action_type==='link_mobile_client'){
    group='historical_transaction';
    reason='Historical customer update requires verified account and transaction evidence; automatic application is held.';
  }else return classification;
  return {safe:false,category:'historical_review',reconciliationGroup:group,reason,requiredAction:'Review historical evidence'};
}
function evidenceResult(reason){return {safe:false,category:'evidence_only',reason,requiredAction:'Evidence already present — no customer update'};}
function buildReconciliation(rows,{accounts,clients,base,master,events,decisions}){
  const byAccount=indexed(accounts,a=>core(a.account_number)),accountId=indexed(accounts,a=>id(a.id));
  const clientId=indexed(clients,c=>id(c.id)),directClients=indexed(clients,direct);
  const allPhones=new Map();
  for(const c of clients)for(const p of new Set(MOBILE_PHONE_FIELDS.map(f=>phone(c[f])).filter(Boolean))){if(!allPhones.has(p))allPhones.set(p,[]);allPhones.get(p).push(c);}
  const basePhone=indexed(base,b=>phone(b.msisdn_normalised));
  const masterSource=indexed(master,m=>id(m.source_id)),eventRows=indexed(events,e=>id(e.import_row_id));
  const blockedRows=new Set(),blockedAccounts=new Set(),blockedClients=new Set();
  for(const d of decisions){if(d.decision==='accepted')continue;for(const v of [d.original_source_row_id,d.latest_source_row_id])if(id(v))blockedRows.add(id(v));if(id(d.account_id))blockedAccounts.add(id(d.account_id));if(id(d.client_id))blockedClients.add(id(d.client_id));}
  const permitted=(r,account,client)=>!blockedRows.has(id(r.row_id))&&!blockedAccounts.has(id(account))&&!blockedClients.has(id(client));
  const uniqueAccount=(code,target)=>{const k=core(code);const a=k&&one(byAccount.get(k));return a&&sameId(a.id,target)?a:null;};
  const clientMatches=(c,p,a)=>validDirect(c)&&direct(c)===p&&sameId(c.account_id,a);
  const baseProof=new Map(),result=new Map(),uniqueRows=indexed(rows,r=>id(r.row_id));
  const uniqueSource=r=>one(uniqueRows.get(id(r.row_id)))===r;
  for(const r of rows){
    if(!historicalAuto(r)||!BASE_TYPES.has(r.action_type)||!eligible(r)||!uniqueSource(r))continue;
    const p=phone(r.phone_original||r.phone_normalised),b=p&&one(basePhone.get(p));
    if(!b||!sameId(b.source_row_id,r.row_id)||!sameId(b.source_batch_id,r.batch_id)||b.source_row_fingerprint!==r.row_fingerprint)continue;
    const a=uniqueAccount(r.account_number,b.account_id);
    if(!a||core(b.account_code)!==core(r.account_number)||!permitted(r,a.id,b.client_id))continue;
    const c=b.client_id?one(clientId.get(id(b.client_id))):null;
    if(b.client_id&&!clientMatches(c,p,a.id))continue;
    if((directClients.get(p)||[]).some(x=>!validDirect(x)||!sameId(x.account_id,a.id)))continue;
    const m=one(masterSource.get(id(b.id)));
    if(!m||!GOOD_MASTER.has(m.link_state)||!sameId(m.crm_account_id,a.id)||phone(m.phone)!==p||(m.mobile_base_id&&!sameId(m.mobile_base_id,b.id)))continue;
    if(m.crm_client_id&&!clientMatches(one(clientId.get(id(m.crm_client_id))),p,a.id))continue;
    if(r.action_type==='stage_base_new_service_existing_account'&&(r.target_entity_type!=='customer_accounts'||!sameId(r.target_entity_id,a.id)))continue;
    if(r.action_type==='stage_base_existing_client'&&(r.target_entity_type!=='clients'||!sameId(r.target_entity_id,b.client_id)||!sameId(r.proposed_client_id,b.client_id)))continue;
    if(r.action_type==='stage_base_existing_history'&&r.target_entity_id&&!sameId(r.target_entity_id,b.id))continue;
    baseProof.set(id(b.id),b);
    result.set(id(r.row_id),evidenceResult('Original supplier row, unique account and active Master Register service link agree. The stored evidence is retained; this does not certify current contract details or create a CRM client.'));
  }
  function exactEvent(r,p,a,c,b){
    const all=eventRows.get(id(r.row_id))||[];
    if(all.length!==1)return false;
    const es=all.filter(e=>sameId(e.batch_id,r.batch_id)&&e.source_row_fingerprint===r.row_fingerprint&&phone(e.msisdn_normalised)===p&&str(r.transaction_day)&&e.transaction_day===r.transaction_day);
    if(es.length!==1)return false;
    const e=es[0];
    return e.source_system===r.source_system&&e.event_type===r.import_type&&
      (!e.account_id||sameId(e.account_id,a.id))&&
      (!e.mobile_base_current_id||b&&sameId(e.mobile_base_current_id,b.id))&&
      (!e.client_id||(c?sameId(e.client_id,c.id):clientMatches(one(clientId.get(id(e.client_id))),p,a.id)))&&
      (!str(r.package_name)||str(e.package_name)===str(r.package_name));
  }
  for(const r of rows){
    if(!historicalAuto(r)||!eligible(r)||!uniqueSource(r))continue;
    const p=phone(r.phone_original||r.phone_normalised);
    if(!p)continue;
    const bs=basePhone.get(p)||[],b=one(bs);
    if(r.action_type==='link_existing_mobile_base'){
      if(!b||r.target_entity_type!=='mobile_base_current'||!sameId(b.id,r.target_entity_id)||!baseProof.has(id(b.id)))continue;
      const a=one(accountId.get(id(b.account_id)));
      if(!a||!permitted(r,a.id,b.client_id)||(core(r.account_number)&&core(r.account_number)!==core(a.account_number)))continue;
      if(exactEvent(r,p,a,null,b))result.set(id(r.row_id),evidenceResult('Original activation or upgrade transaction already exists with matching source, date, type and verified supplier-service link. No new transaction or contract update is required to preserve this evidence.'));
    }else if(r.action_type==='link_mobile_client'&&r.classification==='exact_match'){
      const c=one(allPhones.get(p)),a=c&&one(accountId.get(id(c.account_id)));
      if(!a||!clientMatches(c,p,a.id)||!Number(c.is_active)||r.target_entity_type!=='clients'||!sameId(r.target_entity_id,c.id)||!sameId(r.proposed_client_id,c.id)||!uniqueAccount(a.account_number,a.id)||!permitted(r,a.id,c.id))continue;
      if(core(r.account_number)&&core(r.account_number)!==core(a.account_number))continue;
      if(bs.length&&(!b||!baseProof.has(id(b.id))||!sameId(b.account_id,a.id)))continue;
      const writes=(!str(c.package_name)&&str(r.package_name))||(r.import_type==='upgrade'&&(!c.previous_upgrade_date||!c.next_upgrade_date||!c.upgrade_date||!Number(c.contract_term_months)||Number(c.contract_term_months)<0||!str(c.last_upgrade_consultant)));
      if(writes||!exactEvent(r,p,a,c,b))continue;
      result.set(id(r.row_id),evidenceResult('Existing customer and unique account match the recorded original transaction; no missing business fields would be filled by the old finaliser. This is not a fresh contract verification.'));
    }
  }
  return result;
}
async function loadReconciliation(connection,rows){
  const read=async sql=>(await connection.query(sql))[0];
  const accounts=await read('SELECT id,account_number FROM customer_accounts');
  const clients=await read('SELECT id,account_id,cell_number,cell_number_normalised,main_contact_number,main_contact_number_normalised,alt_number,is_active,package_name,previous_upgrade_date,next_upgrade_date,upgrade_date,contract_term_months,last_upgrade_consultant FROM clients');
  const base=await read('SELECT id,source_row_id,source_batch_id,source_row_fingerprint,msisdn_normalised,account_id,account_code,client_id FROM mobile_base_current');
  const master=await read("SELECT s.source_id,m.phone,m.mobile_base_id,m.crm_account_id,m.crm_client_id,m.link_state FROM crm_master_service_sources s JOIN crm_master_services m ON m.run_id=s.run_id AND m.service_key=s.service_key WHERE s.run_id=(SELECT run_id FROM crm_master_active WHERE singleton=1) AND s.source_type='mobile_base'");
  const events=await read("SELECT import_row_id,batch_id,msisdn_normalised,event_type,DATE_FORMAT(event_date,'%Y-%m-%d') transaction_day,source_system,source_row_fingerprint,account_id,client_id,mobile_base_current_id,package_name FROM mobile_events WHERE batch_id BETWEEN 1 AND 19");
  const decisions=await read('SELECT original_source_row_id,latest_source_row_id,account_id,client_id,decision FROM account_intelligence_identity_import_proposals');
  return buildReconciliation(rows,{accounts,clients,base,master,events,decisions});
}
module.exports={enabled,historicalAuto,historicalWriteHeld,blockHistoricalBulk,buildReconciliation,loadReconciliation};
