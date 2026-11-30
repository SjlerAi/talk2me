'use strict';
// Read-only overlay. The snapshot and original supplier relationship remain
// historical evidence. Never reinterpret an unresolved relationship.
const {normaliseSouthAfricanMobile}=require('./sa-phone-normalisation');
function currentServiceDisplay(service,line,accountId){
 if(!service||!line||service.link_state==='needs_conflict_review'||!accountId||
   Number(line.id)!==Number(service.crm_client_id)||Number(line.account_id)!==Number(accountId))return service;
 const snapshotPhone=String(service.phone||''),crmPhone=String(line.cell_number||'');
 const snapshotCanonical=normaliseSouthAfricanMobile(snapshotPhone),crmCanonical=normaliseSouthAfricanMobile(crmPhone);
 const differs=Boolean(crmPhone&&(snapshotCanonical&&crmCanonical?snapshotCanonical!==crmCanonical:snapshotPhone.trim()!==crmPhone.trim()));
 return {...service,current_phone:crmPhone||null,current_display_name:line.client_name||null,
   historical_phone:differs?snapshotPhone:null,source_phone_differs:differs};
}
function currentAccountDisplay(snapshot,account){
 if(!snapshot||!account||Number(snapshot.crm_account_id)!==Number(account.id))return snapshot;
 return {...snapshot,display_name:account.display_name||snapshot.display_name,account_number:account.account_number||snapshot.account_number};
}
module.exports={currentServiceDisplay,currentAccountDisplay};
