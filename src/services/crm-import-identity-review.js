'use strict';
// Only suggest changes to an explicitly management-verified, unambiguously
// identified current CRM record. Never infer a new telephone from a name.
const crypto=require('node:crypto');
const {normaliseAccountCore}=require('./base-details-reconciliation');
const {normaliseSouthAfricanMobile}=require('./sa-phone-normalisation');
const {nameKey,numberKey,validateDecision}=require('./account-intelligence-identity-review');
const clean=v=>String(v??'').trim();
const json=v=>typeof v==='string'?JSON.parse(v):v||{};
const hash=v=>crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const keyOf=(k,v)=>k==='account_number'?numberKey(v):k==='detail_cell_number'?normaliseSouthAfricanMobile(v):k==='detail_email'?clean(v).toLowerCase():nameKey(v);
function add(map,key,id){
 if(!key||!id)return;
 const set=map.get(key)||new Set();set.add(Number(id));map.set(key,set);
}
function single(map,key){const set=map.get(key);return set?.size===1?[...set][0]:null;}
function sourceIdentity(row){
 const raw=json(row.raw_data_json),base=row.import_type==='base_details'?(raw.baseDetails||{}):{};
 return {
  kind:row.import_type==='base_details'?'base':row.import_type==='fixed_base'?'fixed':'mobile',
  account:clean(row.account_number||base.accountCode),
  phone:normaliseSouthAfricanMobile(row.phone_original||row.phone_normalised||base.msisdn),
  accountName:row.import_type==='base_details'?clean(base.accountName):row.import_type==='fixed_base'?clean(row.customer_name):'',
  clientName:row.import_type==='base_details'?clean([base.firstName,base.surname].filter(Boolean).join(' ')):row.import_type==='fixed_base'?'':clean(row.customer_name),
  firstName:clean(base.firstName),surname:clean(base.surname),
  email:clean(base.emailAddress),idNumber:clean(base.idNumber)
 };
}
function sourceSignature(row){const s=sourceIdentity(row);return hash([s.kind,numberKey(s.account),s.phone,nameKey(s.accountName),nameKey(s.clientName),nameKey(s.firstName),nameKey(s.surname),s.email.toLowerCase(),s.idNumber]);}
function buildReferences(events,accounts,clients){
 const accountMap=new Map(accounts.map(a=>[Number(a.id),a])),clientMap=new Map(clients.map(c=>[Number(c.id),c]));
 const oldAccounts=new Map(),oldPhones=new Map(),currentAccounts=new Map();
 for(const a of accounts)add(currentAccounts,normaliseAccountCore(a.account_number),a.id);
 for(const e of events){
  if(e.entity_type==='customer_accounts'){
   const a=accountMap.get(Number(e.entity_id)),before=json(e.before_json),after=json(e.after_json);
   if(a&&after.renumber===true){
    const old=normaliseAccountCore(before.account?.account_number);
    if(old&&old!==normaliseAccountCore(a.account_number))add(oldAccounts,old,a.id);
   }
  }else if(e.entity_type==='clients'){
   const c=clientMap.get(Number(e.entity_id));
   if(c&&e.old_phone&&e.old_phone!==normaliseSouthAfricanMobile(c.cell_number_normalised||c.cell_number))add(oldPhones,e.old_phone,c.id);
  }
 }
 return {accounts:accountMap,clients:clientMap,currentAccounts,oldAccounts,oldPhones};
}
async function loadReviewReferences(conn){
 const [events]=await conn.execute('SELECT entity_type,entity_id,before_json,after_json,old_phone,new_phone FROM account_intelligence_identity_history ORDER BY id');
 if(!events.length)return buildReferences([],[],[]);
 const [accounts]=await conn.execute("SELECT c.id,c.account_number,c.account_number_normalised,c.display_name FROM customer_accounts c WHERE EXISTS(SELECT 1 FROM account_intelligence_identity_history h WHERE h.entity_type='customer_accounts' AND h.entity_id=c.id)");
 const [clients]=await conn.execute("SELECT c.id,c.account_id,c.account_number,c.client_name,c.first_name,c.surname,c.email,c.id_number,c.cell_number,c.cell_number_normalised FROM clients c WHERE EXISTS(SELECT 1 FROM account_intelligence_identity_history h WHERE h.entity_type='clients' AND h.entity_id=c.id)");
 return buildReferences(events,accounts,clients);
}
function detectProposal(row,result,refs){
 if(!refs||!row.id)return null;
 const s=sourceIdentity(row),phone=s.phone,core=normaliseAccountCore(s.account);
 let client=refs.clients.get(Number(result.proposedClientId))||null;
 const candidates=result.candidates?.clients||[];
 // Retired telephone can identify a prior verified line only if no other
 // current CRM line claims that telephone. Ambiguous targets stay in the
 // existing exception workflow, not an automatically proposed correction.
 if(!client&&phone&&!candidates.length&&!result.proposedClientId){
  const old=single(refs.oldPhones,phone);
  if(old)client=refs.clients.get(old)||null;
 }
 if(client&&candidates.some(x=>Number(x.id)!==Number(client.id)))return null;
 if(client&&phone!==normaliseSouthAfricanMobile(client.cell_number_normalised||client.cell_number)&&single(refs.oldPhones,phone)!==Number(client.id)){
  // A match via main contact or alternative phone is not a service transfer.
  client=null;
 }
 const accountCandidates=new Set();
 if(client?.account_id)accountCandidates.add(Number(client.account_id));
 if(result.proposedAccountId)accountCandidates.add(Number(result.proposedAccountId));
 if(!accountCandidates.size&&core){
  const all=refs.allAccountCores?.get(core)||[];
  if(all.length>1)return null;
  const current=single(refs.currentAccounts,core),old=single(refs.oldAccounts,core);
  if(all.length===1&&Number(all[0].id)!==(current||old))return null;
  if(current&&old&&current!==old)return null;
  // Never propose a retired alias for a different account that is now known
  // to own the source number.
  if(result.candidates?.accounts?.some(a=>Number(a.id)!==(current||old)))return null;
  if(current||old)accountCandidates.add(current||old);
 }
 if(accountCandidates.size!==1)return null;
 const account=refs.accounts.get([...accountCandidates][0]);
 if(!account||client&&Number(client.account_id)!==Number(account.id))return null;
 const before={display_name:account.display_name||'',account_number:account.account_number||''};
 if(client){
  for(const k of ['client_name','first_name','surname','email','id_number','cell_number'])before['detail_'+k]=client[k]??'';
 }
 const proposed={};
 function change(k,v,max){if(clean(v)&&clean(v).length<=max&&keyOf(k,v)!==keyOf(k,before[k]))proposed[k]=clean(v);}
 // Legacy /check digit aliases are not an account-number discrepancy.
 if(core&&core!==normaliseAccountCore(account.account_number))change('account_number',numberKey(s.account),80);
 change('display_name',s.accountName,180);
 if(client){
  if(s.kind==='mobile')change('detail_client_name',s.clientName,255);
  // Base personal name columns are distinct from the account holder name.
  if(s.kind==='base'){
   change('detail_first_name',s.firstName,120);change('detail_surname',s.surname,120);
   change('detail_email',s.email,255);change('detail_id_number',s.idNumber,30);
  }
  if(phone)change('detail_cell_number',phone,50);
 }
 if(!Object.keys(proposed).length)return null;
 const changes=Object.keys(proposed).sort();
 const current={display_name:before.display_name,account_number:before.account_number};
 if(client)current.detail_cell_number=before.detail_cell_number;
 for(const k of changes)current[k]=before[k];
 const fingerprint=hash([Number(account.id),client?Number(client.id):null,Object.keys(current).sort().map(k=>[k,keyOf(k,current[k])]),changes.map(k=>[k,keyOf(k,proposed[k])])]);
 return {fingerprint,accountId:Number(account.id),clientId:client?Number(client.id):null,sourceRowId:Number(row.id),signature:sourceSignature(row),current,proposed};
}
async function saveProposal(conn,p){
 await conn.execute('INSERT INTO account_intelligence_identity_import_proposals (proposal_key,account_id,client_id,original_source_row_id,latest_source_row_id,source_signature,current_json,proposed_json) VALUES (:key,:accountId,:clientId,:row,:row,:signature,:current,:proposed) ON DUPLICATE KEY UPDATE latest_source_row_id=VALUES(latest_source_row_id),source_signature=VALUES(source_signature),last_seen=CURRENT_TIMESTAMP',
  {key:p.fingerprint,accountId:p.accountId,clientId:p.clientId,row:p.sourceRowId,signature:p.signature,current:JSON.stringify(p.current),proposed:JSON.stringify(p.proposed)});
 const [[r]]=await conn.execute('SELECT decision,decided_at,decided_by FROM account_intelligence_identity_import_proposals WHERE proposal_key=:key LIMIT 1',{key:p.fingerprint});
 return {...p,decision:r?.decision||'pending',decidedAt:r?.decided_at||null,decidedBy:r?.decided_by||null};
}
function conflict(message,status=409){const e=new Error(message);e.status=status;throw e;}
function hydrate(row){return {...row,current:json(row.current_json),proposed:json(row.proposed_json)};}
async function loadPending(conn,key){
 if(!/^[a-f0-9]{64}$/.test(String(key||'')))conflict('Invalid identity review.',400);
 const [[p]]=await conn.execute('SELECT * FROM account_intelligence_identity_import_proposals WHERE proposal_key=:key FOR UPDATE',{key});
 if(!p||p.decision!=='pending')conflict('This supplier identity has already been decided or is unavailable.');
 const [[source]]=await conn.execute("SELECT r.*,b.import_type,b.status batch_status FROM monthly_import_rows r JOIN monthly_import_batches b ON b.id=r.batch_id WHERE r.id=:id FOR UPDATE",{id:p.latest_source_row_id});
 if(!source||source.batch_status!=='confirmed'||source.import_status!=='confirmed'||sourceSignature(source)!==p.source_signature)
  conflict('The source spreadsheet row has changed. Reprocess the confirmed import before deciding.');
 return hydrate(p);
}
function assertCurrent(p,form){
 if(Number(form.account?.id)!==Number(p.account_id)||Number(form.row?.id||0)!==Number(p.client_id||0)||form.row&&Number(form.row.account_id)!==Number(p.account_id))conflict('The selected CRM identity no longer matches this review.');
 for(const [k,v] of Object.entries(p.current)){
  const actual=k.startsWith('detail_')?form.row?.[k.slice(7)]:form.account?.[k];
  if(keyOf(k,actual)!==keyOf(k,v))conflict('The CRM identity has changed since this proposal. Reprocess the import before deciding.');
 }
}
function correctionBody(p,form,body){
 // The server, not hidden form fields, supplies the exact proposed values.
 const fields=['client_name','first_name','surname','company_name','cell_number','alt_number','main_contact_name','main_contact_number','email','city_town','id_number','birthday'];
 return {...body,display_name:form.account.display_name,account_number:form.account.account_number,contact:form.row?'client:'+form.row.id:'none',...Object.fromEntries(form.row?fields.map(k=>['detail_'+k,String(form.row[k]??'')]):[]),...p.proposed};
}
// An identifier-changing proposal cannot be safely applied as an ordinary import.
// Reflect the management NO in matching/action status without deleting supplier evidence.
// The same transaction records the original decision and closes every matching pending row.
function isResolvedIdentityRejection(row){
 let review;
 try{review=json(row.candidate_json).identityReview;}catch{return false;}
 return row.review_status==='rejected'&&row.approval_status==='rejected'
   &&row.applied_status==='not_applied'&&review?.blocksImport===true&&review.decision==='rejected';
}
async function syncRejectedIdentity(conn,key){
 await conn.execute(`
  UPDATE monthly_import_matches m
  JOIN monthly_import_actions a ON a.match_id=m.id AND a.import_row_id=m.import_row_id
  JOIN account_intelligence_identity_import_proposals p
    ON p.proposal_key=JSON_UNQUOTE(JSON_EXTRACT(m.candidate_json,'$.identityReview.key'))
  SET m.review_status='rejected',m.reviewed_by=p.decided_by,m.reviewed_at=p.decided_at,
      m.review_notes=CONCAT('Identity review NO: ',p.proposal_key),
      m.candidate_json=JSON_SET(m.candidate_json,'$.identityReview.decision','rejected'),
      a.approval_status='rejected',a.approved_by=p.decided_by,a.approved_at=p.decided_at
  WHERE p.proposal_key=:key AND p.decision='rejected'
    AND JSON_UNQUOTE(JSON_EXTRACT(m.candidate_json,'$.identityReview.blocksImport'))='true'
    AND a.applied_status='not_applied'
    AND m.review_status='pending' AND a.approval_status='pending'
 `,{key});
}
async function recordDecision(conn,p,{decision,reason,actor,result=null}){
 reason=validateDecision(actor,reason);
 if(!['accepted','rejected'].includes(decision))conflict('Invalid management decision.',400);
 const [write]=await conn.execute('UPDATE account_intelligence_identity_import_proposals SET decision=:decision,reason=:reason,decided_by=:by,decided_at=NOW(),result_json=:result WHERE proposal_key=:key AND decision="pending"',{key:p.proposal_key,decision,reason,by:actor.id,result:result?JSON.stringify(result):null});
 if(write.affectedRows!==1)conflict('This review has already been decided.');
 if(decision==='rejected')await syncRejectedIdentity(conn,p.proposal_key);
 await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES (:staff,:action,:type,:id,:description,:before,:after,:ip,:ua)',{
  staff:actor.id,action:'crm_import_identity_'+decision,type:'customer_accounts',id:p.account_id,description:('Imported identity '+decision+': '+reason).slice(0,500),
  before:JSON.stringify(p.current),after:JSON.stringify({proposalKey:p.proposal_key,sourceRowId:p.latest_source_row_id,supplier:p.proposed,decision,result}),ip:clean(actor.ip).slice(0,64),ua:clean(actor.ua).slice(0,255)
 });
}
async function listProposals(conn,status='pending'){
 if(!['pending','accepted','rejected'].includes(status))status='pending';
 const [rows]=await conn.execute('SELECT * FROM account_intelligence_identity_import_proposals WHERE decision=:status ORDER BY last_seen DESC,proposal_key LIMIT 100',{status});
 return rows.map(hydrate);
}
module.exports={sourceIdentity,sourceSignature,buildReferences,loadReviewReferences,detectProposal,saveProposal,loadPending,assertCurrent,correctionBody,recordDecision,listProposals,syncRejectedIdentity,isResolvedIdentityRejection};
