'use strict';
// A reviewed correction is evidence against re-materialising old supplier data.
// Use existing audit history; keep the original source rows unchanged.
const {normaliseAccountCore}=require('./base-details-reconciliation');
const {normaliseSouthAfricanMobile}=require('./sa-phone-normalisation');
function parse(value){if(!value)return {};if(typeof value==='object')return value;return JSON.parse(value);}
function retiredAccountCores(events){
 const cores=new Set();
 for(const event of events){
  const before=parse(event.before_json),after=parse(event.after_json);
  if(after.renumber!==true)continue;
  const old=normaliseAccountCore(before.account?.account_number_normalised||before.account?.account_number);
  const current=normaliseAccountCore(after.account?.account_number_normalised||after.account?.account_number);
  if(old&&current&&old!==current)cores.add(old);
 }
 return cores;
}
async function loadRetiredAccountCores(connection){
 const [events]=await connection.execute("SELECT before_json,after_json FROM audit_log WHERE entity_type='customer_accounts' AND action_type='account_intelligence_master_corrected'");
 return retiredAccountCores(events);
}
async function loadVerifiedClient(connection,id){
 const [[record]]=await connection.execute("SELECT c.id,c.account_id,c.account_number,c.cell_number,c.cell_number_normalised FROM clients c WHERE c.id=:id AND EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_type='clients' AND a.entity_id=c.id AND a.action_type='account_intelligence_contact_corrected') LIMIT 1 FOR UPDATE",{id});
 return record||null;
}
async function rejectRetiredPhone(connection,number){
 const canonical=normaliseSouthAfricanMobile(number);
 if(!canonical)return;
 const [rows]=await connection.execute("SELECT id FROM audit_log WHERE entity_type='clients' AND action_type='account_intelligence_contact_corrected' AND (JSON_UNQUOTE(JSON_EXTRACT(before_json,'$.cell_number_normalised'))=:phone OR JSON_UNQUOTE(JSON_EXTRACT(before_json,'$.cell_number')) IN (:phone,:national,:international)) AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.cell_number_normalised')),'')<>:phone LIMIT 1",{phone:canonical,national:'0'+canonical.slice(2),international:'+'+canonical});
 if(rows.length)throw new Error('Imported telephone matches a previously corrected CRM service. Management must review the identity before creating another customer.');
}
function verifySourceIdentity(record,values){
 const currentPhone=normaliseSouthAfricanMobile(record.cell_number_normalised||record.cell_number);
 const incomingPhone=normaliseSouthAfricanMobile(values.phone||values.cellNumber);
 const oldCore=normaliseAccountCore(record.account_number),sourceCore=normaliseAccountCore(values.accountNumber);
 if(!currentPhone||currentPhone!==incomingPhone||oldCore&&sourceCore&&oldCore!==sourceCore||
    record.account_id&&values.accountId&&Number(record.account_id)!==Number(values.accountId)){
  throw new Error('Imported service conflicts with management-verified CRM identity. Review the customer, account and telephone before materialising this source.');
 }
}
module.exports={retiredAccountCores,loadRetiredAccountCores,loadVerifiedClient,rejectRetiredPhone,verifySourceIdentity};
