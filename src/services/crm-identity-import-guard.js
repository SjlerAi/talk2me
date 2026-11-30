'use strict';
// Management verification is kept in dedicated append-only history, not a
// general audit retention window. Do not rewrite original supplier evidence.
const {normaliseAccountCore}=require('./base-details-reconciliation');
const {normaliseSouthAfricanMobile}=require('./sa-phone-normalisation');
function parse(value){if(!value)return {};if(typeof value==='object')return value;return JSON.parse(value);}
function retiredAccountCores(events){
 const byAccount=new Map();
 for(const event of events){
  const before=parse(event.before_json),after=parse(event.after_json);
  if(after.renumber!==true)continue;
  const id=String(event.entity_id||after.account?.id||'');
  const old=normaliseAccountCore(before.account?.account_number_normalised||before.account?.account_number);
  const current=normaliseAccountCore(after.account?.account_number_normalised||after.account?.account_number);
  if(!id||!old||!current||old===current)continue;
  const retired=byAccount.get(id)||new Set();
  retired.add(old);
  // An explicitly re-verified return to this account's prior number is not a
  // retired number for this account. Other account histories remain protected.
  retired.delete(current);byAccount.set(id,retired);
 }
 return new Set([...byAccount.values()].flatMap(x=>[...x]));
}
async function loadRetiredAccountCores(connection){
 const [events]=await connection.execute("SELECT entity_id,before_json,after_json FROM account_intelligence_identity_history WHERE entity_type='customer_accounts' ORDER BY id");
 return retiredAccountCores(events);
}
async function loadVerifiedClient(connection,id){
 const [[record]]=await connection.execute("SELECT c.id,c.account_id,c.account_number,c.cell_number,c.cell_number_normalised,c.client_name FROM clients c WHERE c.id=:id AND EXISTS (SELECT 1 FROM account_intelligence_identity_history a WHERE a.entity_type='clients' AND a.entity_id=c.id) LIMIT 1 FOR UPDATE",{id});
 return record||null;
}
async function loadVerifiedAccount(connection,id){
 if(!id)return null;
 const [[record]]=await connection.execute("SELECT c.id,c.account_number,c.account_number_normalised,c.display_name FROM customer_accounts c WHERE c.id=:id AND EXISTS (SELECT 1 FROM account_intelligence_identity_history a WHERE a.entity_type='customer_accounts' AND a.entity_id=c.id) LIMIT 1 FOR UPDATE",{id});
 return record||null;
}
async function loadVerifiedFixedAccount(connection,fixedAccountId){
 if(!fixedAccountId)return null;
 const [[record]]=await connection.execute("SELECT c.id,c.account_number,c.account_number_normalised,c.display_name FROM fixed_accounts f JOIN customer_accounts c ON c.id=f.account_id WHERE f.id=:id AND EXISTS (SELECT 1 FROM account_intelligence_identity_history a WHERE a.entity_type='customer_accounts' AND a.entity_id=c.id) LIMIT 1 FOR UPDATE",{id:fixedAccountId});
 return record||null;
}
async function rejectRetiredPhone(connection,number){
 const canonical=normaliseSouthAfricanMobile(number);
 if(!canonical)return;
 const [rows]=await connection.execute("SELECT id FROM account_intelligence_identity_history WHERE entity_type='clients' AND old_phone=:phone AND (new_phone IS NULL OR new_phone<>:phone) LIMIT 1",{phone:canonical});
 if(rows.length)throw new Error('Imported telephone matches a previously corrected CRM service. Management must review the identity before creating another customer.');
}
async function rejectRetiredAccount(connection,number){
 const core=normaliseAccountCore(number);
 if(core&&(await loadRetiredAccountCores(connection)).has(core))throw new Error('Imported account number was previously corrected by management. Review the verified CRM identity before creating another account.');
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
const nameKey=value=>String(value??'').trim().replace(/\s+/g,' ').toUpperCase();
function verifyAccountNumber(record,number){
 const sourceCore=normaliseAccountCore(number),currentCore=normaliseAccountCore(record.account_number_normalised||record.account_number);
 if(sourceCore&&currentCore!==sourceCore)throw new Error('Imported account differs from the management-verified CRM account. Review the identity before applying this source.');
}
async function verifyNewServiceHolder(connection,record,supplierName){
 if(!nameKey(supplierName)||nameKey(supplierName)===nameKey(record.display_name))return;
 // A NO on the same account-only holder proposal permits separately reviewed
 // new service creation against the verified account, using the CRM name.
 // Never waive an account/telephone conflict or a different proposed name.
 const [rows]=await connection.execute("SELECT current_json,proposed_json FROM account_intelligence_identity_import_proposals WHERE account_id=:id AND client_id IS NULL AND decision='rejected'",{id:record.id});
 const rejected=rows.some(r=>{
  const current=parse(r.current_json),proposed=parse(r.proposed_json);
  return Object.keys(proposed).length===1&&Object.hasOwn(proposed,'display_name')&&
   nameKey(current.display_name)===nameKey(record.display_name)&&
   normaliseAccountCore(current.account_number)===normaliseAccountCore(record.account_number)&&
   nameKey(proposed.display_name)===nameKey(supplierName);
 });
 if(!rejected)throw new Error('Imported holder differs from the management-verified CRM customer. Review the identity before creating a service.');
}
module.exports={retiredAccountCores,loadRetiredAccountCores,loadVerifiedClient,loadVerifiedAccount,loadVerifiedFixedAccount,rejectRetiredPhone,rejectRetiredAccount,verifySourceIdentity,verifyAccountNumber,verifyNewServiceHolder};
