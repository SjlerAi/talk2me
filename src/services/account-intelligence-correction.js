'use strict';
// Management-verified identity corrections. No supplier documents, service
// histories, staff owners or unrelated customer records are rewritten.
const crypto=require('node:crypto');
const {normaliseOfficialAccountNumber}=require('./provisional-account-approval');
const identityReview=require('./account-intelligence-identity-review');
const importReview=require('./crm-import-identity-review');
const {normaliseSouthAfricanMobile}=require('./sa-phone-normalisation');
const MAX_ROWS=250;
const CLIENT_FIELDS={
 client_name:255,first_name:120,surname:120,company_name:255,cell_number:50,
 alt_number:50,main_contact_name:255,main_contact_number:50,email:255,
 city_town:150,id_number:30,birthday:10
};
const FIXED_FIELDS={
 customer_name:180,contact_name:160,contact_number:30,email:190,
 authorised_contact_name:160,authorised_contact_number:30,authority_status:20
};
class CorrectionError extends Error {
 constructor(message,status=422){super(message);this.name='CorrectionError';this.status=status;}
}
function fail(message,status){throw new CorrectionError(message,status);}
const value=v=>String(v??'').trim();
const norm=v=>value(v).replace(/\s/g,'').toUpperCase();
function positive(v){const n=Number(v);return Number.isSafeInteger(n)&&n>0&&/^\d+$/.test(value(v))?n:null;}
function field(v,max,label,required=false){
 if(typeof v!=='string')fail('Invalid or missing '+label+'.');
 const s=v.trim();
 if(s.length>max||/[\x00-\x1f\x7f]/.test(s)||required&&!s)fail('Invalid '+label+'.');
 return s;
}
function sourceKey(v){
 const s=norm(v);if(!/^[A-Z0-9][A-Z0-9._/-]{0,39}$/.test(s))fail('Invalid statement account.',400);return s;
}
function contactKey(v){
 if(!v||v==='none')return {kind:'none',id:null};
 const m=String(v).match(/^(client|fixed):([1-9]\d*)$/);
 if(!m||!positive(m[2]))fail('Invalid contact record.',400);
 return {kind:m[1],id:positive(m[2])};
}
function phone(v){
 const s=value(v);
 if(!s)return null;
 if(!/^[+\d ()-]+$/.test(s))fail('Enter a valid telephone or service number.');
 let n=s.replace(/\D/g,'');
 if(/^0\d{9}$/.test(n))n='27'+n.slice(1);
 if(!/^\d{7,15}$/.test(n))fail('Enter a valid telephone or service number.');
 return n;
}
function dateValid(v){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;
 const d=new Date(v+'T00:00:00.000Z');return !Number.isNaN(d.valueOf())&&d.toISOString().slice(0,10)===v;
}
function fingerprint(data){return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');}
function numberField(v){try{return normaliseOfficialAccountNumber(field(v,80,'CRM account number',true));}
 catch(e){if(e instanceof CorrectionError)throw e;fail(e.message);}}
function same(a,b){return value(a)===value(b);}
function pickRow(row,keys){return Object.fromEntries(keys.map(k=>[k,row[k]??null]));}
async function searchAccounts(conn,query){
 const q=value(query).slice(0,100);if(q.length<2)return [];
 // Escape LIKE wildcards; the user is looking up literal customer data.
 const like='%'+q.replace(/[!%_]/g,c=>'!'+c)+'%';
 const [rows]=await conn.execute(
  'SELECT ca.id,ca.account_number,ca.display_name,ca.account_status FROM customer_accounts ca '+
  'WHERE ca.display_name LIKE :like ESCAPE "!" OR ca.account_number LIKE :like ESCAPE "!" '+
  'OR EXISTS (SELECT 1 FROM clients c WHERE (c.account_id=ca.id OR (c.account_id IS NULL AND UPPER(REPLACE(TRIM(c.account_number)," ",""))=ca.account_number_normalised)) AND '+
  '(c.client_name LIKE :like ESCAPE "!" OR c.cell_number LIKE :like ESCAPE "!" OR c.main_contact_number LIKE :like ESCAPE "!" OR c.email LIKE :like ESCAPE "!")) '+
  'OR EXISTS (SELECT 1 FROM fixed_accounts f LEFT JOIN fixed_services s ON s.fixed_account_id=f.id WHERE '+
  '(f.account_id=ca.id OR (f.account_id IS NULL AND f.account_number_normalised=ca.account_number_normalised)) AND '+
  '(f.customer_name LIKE :like ESCAPE "!" OR f.contact_number LIKE :like ESCAPE "!" OR f.email LIKE :like ESCAPE "!" OR s.solution_id LIKE :like ESCAPE "!" OR s.order_number LIKE :like ESCAPE "!")) '+
  'ORDER BY ca.display_name,ca.id LIMIT 30',{like});
 return rows;
}
async function readCorrection(conn,{source,id,contact='none',lock=false,canonicalOnly=false}){
 const suffix=lock?' FOR UPDATE':'';
 let link=null;
 if(!canonicalOnly){
  source=sourceKey(source);
  const [[doc]]=await conn.execute(
   'SELECT id FROM account_intelligence_documents WHERE account_number=:source ORDER BY id LIMIT 1'+suffix,{source});
  if(!doc)fail('Statement account not found.',404);
  [[link]]=await conn.execute(
   'SELECT crm_account_id,confirmed_by,confirmed_at FROM account_intelligence_account_links WHERE account_number=:num LIMIT 1'+suffix,{num:source});
 }else source=null;
 const chosen=contactKey(contact);
 if(!id)return {source,link:link||null,account:null,clients:[],fixed:[],row:null,chosen,token:null};
 const accountId=positive(id);if(!accountId)fail('Invalid CRM account.',400);
 const [[account]]=await conn.execute(
  'SELECT id,account_number,account_number_normalised,display_name,account_status,assigned_staff_id FROM customer_accounts WHERE id=:id LIMIT 1'+suffix,{id:accountId});
 if(!account)fail('Selected CRM account no longer exists.',404);
 const p={id:accountId,number:account.account_number_normalised};
 const [clients]=await conn.execute(
  'SELECT id,account_id,account_number,client_name,cell_number,cell_number_normalised FROM clients '+
  'WHERE account_id=:id OR (account_id IS NULL AND UPPER(REPLACE(TRIM(account_number)," ",""))=:number) ORDER BY id LIMIT '+(MAX_ROWS+1)+suffix,p);
 const [fixed]=await conn.execute(
  'SELECT id,account_id,account_number,account_number_normalised,customer_name,contact_number,linked_mobile_account_number FROM fixed_accounts '+
  'WHERE account_id=:id OR (account_id IS NULL AND account_number_normalised=:number) ORDER BY id LIMIT '+(MAX_ROWS+1)+suffix,p);
 if(clients.length>MAX_ROWS||fixed.length>MAX_ROWS)fail('This account has too many records for a safe inline correction. Use the reviewed account administration workflow.',409);
 let row=null;
 if(chosen.kind!=='none'){
  const list=chosen.kind==='client'?clients:fixed;
  if(!list.some(x=>Number(x.id)===chosen.id))fail('Contact record does not belong to this selected account.',409);
  const sql=chosen.kind==='client'
   ?'SELECT id,account_id,account_number,client_name,first_name,surname,company_name,cell_number,cell_number_normalised,alt_number,main_contact_name,main_contact_number,main_contact_number_normalised,email,city_town,id_number,DATE_FORMAT(birthday,"%Y-%m-%d") birthday FROM clients WHERE id=:id LIMIT 1'
   :'SELECT id,account_id,account_number,account_number_normalised,customer_name,contact_name,contact_number,contact_number_normalised,email,authorised_contact_name,authorised_contact_number,authority_status,linked_mobile_account_number FROM fixed_accounts WHERE id=:id LIMIT 1';
  [[row]]=await conn.execute(sql+suffix,{id:chosen.id});
  if(!row)fail('Selected contact record no longer exists.',409);
 }
 const snapshot={source,link:link||null,account,clients,fixed,row,chosen};
 return {...snapshot,token:fingerprint(snapshot)};
}
function editsFor(row,kind,body){
 const fields=kind==='client'?CLIENT_FIELDS:FIXED_FIELDS;
 const changes={};
 for(const [k,max] of Object.entries(fields)){
  const raw=body['detail_'+k];
  // Unchanged legacy values are preserved exactly, even when a previous
  // import used an unusual format. Only intentionally edited fields change.
  if(typeof raw!=='string')fail('Missing contact detail '+k+'.');
  if(same(raw,row[k]))continue;
  const next=field(raw,max,k,['client_name','customer_name'].includes(k));
  if(k==='email'&&next&&!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(next))fail('Enter a valid email address.');
  if(k==='birthday'&&next&&!dateValid(next))fail('Enter a valid birth date.');
  if(k==='authority_status'&&!['unknown','confirmed','not_authorised'].includes(next))fail('Choose a valid authority status.');
  if(k==='cell_number'&&!next)fail('A service number cannot be cleared here.');
  if(['cell_number','contact_number','alt_number','main_contact_number','authorised_contact_number'].includes(k)){
   const normalized=phone(next);
   if(k==='cell_number'){
    const mobile=normaliseSouthAfricanMobile(next);
    if(!mobile)fail('Enter a valid South African mobile service number.');
    changes.cell_number_normalised=mobile;
   }
   if(k==='contact_number')changes.contact_number_normalised=normalized;
   if(k==='main_contact_number')changes.main_contact_number_normalised=normalized;
  }
  // Existing mobile edit code uses empty strings for these contact fields.
  changes[k]=k==='birthday'?next||null:kind==='fixed'&&k!=='customer_name'&&k!=='authority_status'?next||null:next;
 }
 return changes;
}
async function checkPhoneConflict(conn,row,changes){
 if(!Object.hasOwn(changes,'cell_number_normalised'))return;
 const canonical=changes.cell_number_normalised;
 const national=/^27\d{9}$/.test(canonical)?'0'+canonical.slice(2):canonical;
 const [other]=await conn.execute(
  'SELECT id FROM clients WHERE id<>:id AND (cell_number_normalised=:phone OR main_contact_number_normalised=:phone OR cell_number IN (:phone,:national,:international) OR main_contact_number IN (:phone,:national,:international) OR alt_number IN (:phone,:national,:international)) LIMIT 1 FOR UPDATE',
  {id:row.id,phone:canonical,national,international:'+'+canonical});
 if(other.length)fail('That service number is already recorded on another CRM line. Select the correct existing customer or resolve the duplicate first. No records were changed.',409);
}
async function checkRenumber(conn,form,next){
 const id=Number(form.account.id),old=form.account.account_number_normalised,p={id,old,number:next};
 if(form.clients.some(r=>Number(r.account_id)!==id||norm(r.account_number)!==old)||
    form.fixed.some(r=>Number(r.account_id)!==id||r.account_number_normalised!==old||norm(r.account_number)!==old))
  fail('The current account has unlinked or conflicting service references. Resolve those specific records before changing the account number.',409);
 const [accounts]=await conn.execute('SELECT id FROM customer_accounts WHERE id<>:id AND (account_number_normalised=:number OR UPPER(REPLACE(TRIM(account_number)," ",""))=:number) LIMIT 1 FOR UPDATE',p);
 if(accounts.length)fail('The new account number already exists. Search and select the correct existing account instead.',409);
 const [clients]=await conn.execute('SELECT id FROM clients WHERE (account_id IS NULL OR account_id<>:id) AND UPPER(REPLACE(TRIM(account_number)," ","")) IN (:old,:number) LIMIT 1 FOR UPDATE',p);
 const [fixed]=await conn.execute('SELECT id FROM fixed_accounts WHERE (account_id IS NULL OR account_id<>:id) AND (account_number_normalised IN (:old,:number) OR UPPER(REPLACE(TRIM(linked_mobile_account_number)," ","")) IN (:old,:number)) LIMIT 1 FOR UPDATE',p);
 if(clients.length||fixed.length)fail('Other records use the existing or proposed account number. No automatic reassignment or merge is allowed.',409);
 const [assignments]=await conn.execute(
  'SELECT a.id,a.client_id,a.account_number,a.assigned_staff_id,c.account_id FROM client_assignments a JOIN clients c ON c.id=a.client_id '+
  'WHERE a.is_active=1 AND (c.account_id=:id OR UPPER(REPLACE(TRIM(a.account_number)," ","")) IN (:old,:number)) ORDER BY a.id FOR UPDATE',p);
 if(assignments.some(a=>Number(a.account_id)!==id||(value(a.account_number)&&norm(a.account_number)!==old)))
  fail('Active staff assignments have conflicting account references. Resolve them before renumbering.',409);
 return assignments;
}
async function recordAudit(conn,actor,{action,type,id,before,after,reason,mode,source,accountId}){
 // Retain a dedicated append-only verification history even if general audit logs
 // are archived. This is written in the same transaction as the master change.
 const oldPhone=type==='clients'?normaliseSouthAfricanMobile(before.cell_number_normalised||before.cell_number)||null:null;
 const newPhone=type==='clients'?normaliseSouthAfricanMobile(after.cell_number_normalised||after.cell_number)||null:null;
 await conn.execute('INSERT INTO account_intelligence_identity_history (account_id,entity_type,entity_id,source_reference,verified_by,before_json,after_json,old_phone,new_phone) VALUES (:accountId,:type,:id,:source,:staff,:before,:after,:oldPhone,:newPhone)',{
  accountId,type,id,source,staff:actor.id,before:JSON.stringify(before),after:JSON.stringify({...after,sourceAccount:source}),oldPhone,newPhone
 });
 await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) '+
  'VALUES (:staff,:action,:type,:id,:description,:before,:after,:ip,:ua)',{
  staff:actor.id,action,type,id,description:('Account Intelligence '+mode+': '+reason).slice(0,500),
  before:JSON.stringify(before),after:JSON.stringify({...after,sourceAccount:source}),
  ip:value(actor.ip).slice(0,64),ua:value(actor.ua).slice(0,255)
 });
}
async function saveCorrection(db,body,actor,{importKey=null}={}){
 if(!positive(actor?.id)||!['owner','manager'].includes(actor.role))fail('Owner or manager access required.',403);
 if(body.confirm_change!=='1')fail('Confirm that the current owner and selected records have been verified.');
 let source=importKey?null:sourceKey(body.account),id=importKey?null:positive(body.crm_account_id);
 if(!importKey&&(!id||!/^[a-f0-9]{64}$/.test(value(body.snapshot))))fail('Invalid correction form. Reload the review.',400);
 const reason=field(body.reason,400,'correction reason',true);
 if(reason.length<12)fail('Enter at least 12 characters of verification evidence.');
 const mode=field(body.mode,30,'correction type',true);
 if(!['import_error','ownership_transfer','wrong_match','detail_update'].includes(mode))fail('Choose the correction type.');
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const canonicalOnly=Boolean(importKey);
  let imported=null,form;
  if(canonicalOnly){
   imported=await importReview.loadPending(conn,importKey);
   id=positive(imported.account_id);
   if(!id)fail('Invalid proposed CRM identity.',409);
   const contact=imported.client_id?'client:'+imported.client_id:'none';
   form=await readCorrection(conn,{source,id,contact,lock:true,canonicalOnly:true});
   importReview.assertCurrent(imported,form);
   body=importReview.correctionBody(imported,form,body);
  }else{
   form=await readCorrection(conn,{source,id,contact:body.contact,lock:true});
   if(form.token!==body.snapshot)fail('The account or contact changed while this form was open. Reload and review the current details.',409);
  }
  const name=field(body.display_name,180,'customer name',true),number=numberField(body.account_number);
  const auditSource=canonicalOnly?'monthly-import:'+imported.latest_source_row_id:source;
  const account=form.account,old=account.account_number_normalised;
  let proposal=null;
  if(!canonicalOnly&&body.proposal_token){
   try{
    proposal=identityReview.requirePending(await identityReview.loadProposal(conn,{source,account,link:form.link,lock:true}),body.proposal_token);
   }catch(e){if(e.status)fail(e.message,e.status);throw e;}
   if((proposal.nameChanged?identityReview.nameKey(name)!==identityReview.nameKey(proposal.supplier.name):!same(name,account.display_name))||
      number!==(proposal.numberChanged?proposal.supplier.number:old))
    fail('The approved details must match the proposed supplier identity. Use the manual correction editor for different verified details.',409);
  }
  if(!['active','unknown'].includes(account.account_status))fail('The selected account is inactive or cancelled. Review it in Customer Administration first.',409);
  if(norm(account.account_number)!==old)fail('The existing canonical account number is inconsistent. Review it before editing.',409);
  const renumber=number!==old,renamed=!same(account.display_name,name);
  const linkChanged=!canonicalOnly&&Number(form.link?.crm_account_id)!==id;
  let changes=form.row?editsFor(form.row,form.chosen.kind,body):{};
  const attach=Boolean(form.row&&form.row.account_id==null);
  if(attach&&body.attach_contact!=='1')fail('Explicitly confirm this previously unlinked record belongs to the selected account.');
  if(form.row&&norm(form.row.account_number)!==old)fail('The selected contact has a different account reference. Resolve this conflict separately.',409);
  if(form.row&&form.chosen.kind==='client')await checkPhoneConflict(conn,form.row,changes);
  if(!renamed&&!renumber&&!linkChanged&&!attach&&!Object.keys(changes).length)
   fail('No changes entered. Edit the details or choose a different CRM account.');
  let assignments=[];
  if(renumber){
   if(body.confirm_number_change!=='1')fail('Confirm the account-number correction and its linked current records.');
   assignments=await checkRenumber(conn,form,number);
  }
  const p={id,name,number,old,accountNumber:renumber?number:account.account_number};
  await conn.execute('UPDATE customer_accounts SET display_name=:name,account_number=:accountNumber,account_number_normalised=:number WHERE id=:id',p);
  if(renumber){
   await conn.execute('UPDATE clients SET account_number=:number,updated_at=NOW() WHERE account_id=:id',p);
   await conn.execute('UPDATE fixed_accounts SET account_number=:number,account_number_normalised=:number,linked_mobile_account_number=CASE WHEN UPPER(REPLACE(TRIM(linked_mobile_account_number)," ",""))=:old THEN :number ELSE linked_mobile_account_number END WHERE account_id=:id',p);
   await conn.execute('UPDATE client_assignments a JOIN clients c ON c.id=a.client_id SET a.account_number=:number,a.updated_at=NOW() WHERE a.is_active=1 AND c.account_id=:id',p);
  }
  if(form.row&&(attach||Object.keys(changes).length)){
   if(attach&&form.chosen.kind==='client'){
    const [existing]=await conn.execute('SELECT account_number,assigned_staff_id FROM client_assignments WHERE client_id=:id AND is_active=1 FOR UPDATE',{id:form.row.id});
    if(existing.some(a=>(value(a.account_number)&&norm(a.account_number)!==old)||(account.assigned_staff_id&&Number(a.assigned_staff_id)!==Number(account.assigned_staff_id))))
     fail('The unlinked contact has a conflicting staff assignment. Resolve it before attaching.',409);
   }
   if(attach){
    if(form.chosen.kind==='fixed'){
     const [[f]]=await conn.execute('SELECT assigned_staff_id FROM fixed_accounts WHERE id=:id FOR UPDATE',{id:form.row.id});
     if(account.assigned_staff_id&&f?.assigned_staff_id&&Number(account.assigned_staff_id)!==Number(f.assigned_staff_id))
      fail('The unlinked fixed account has a conflicting staff assignment.',409);
    }
    changes.account_id=id;
   }
   // Column names come only from the fixed server-side allowlists above.
   const table=form.chosen.kind==='client'?'clients':'fixed_accounts';
   const values={...changes,target:form.row.id};
   await conn.execute('UPDATE '+table+' SET '+Object.keys(changes).map(k=>k+'=:'+k).join(',')+',updated_at=NOW() WHERE id=:target',values);
  }
  if(!canonicalOnly)await conn.execute('INSERT INTO account_intelligence_account_links (account_number,crm_account_id,confirmed_by) VALUES (:source,:id,:staff) '+
   'ON DUPLICATE KEY UPDATE crm_account_id=VALUES(crm_account_id),confirmed_by=VALUES(confirmed_by),confirmed_at=NOW()',{source,id,staff:actor.id});
  const saved=await readCorrection(conn,{source,id,contact:body.contact,lock:true,canonicalOnly});
  if((!canonicalOnly&&Number(saved.link?.crm_account_id)!==id)||saved.account.display_name!==name||saved.account.account_number!==p.accountNumber||saved.account.account_number_normalised!==number||
     Number(saved.account.assigned_staff_id||0)!==Number(account.assigned_staff_id||0))throw new Error('CRM correction readback failed.');
  if(form.row)for(const [k,v] of Object.entries(changes)){
   if(!same(saved.row?.[k],v))throw new Error('Contact correction readback failed.');
  }
  if(renumber){
   if(saved.clients.length!==form.clients.length||saved.fixed.length!==form.fixed.length||
      saved.clients.some(r=>r.account_number!==number)||saved.fixed.some(r=>r.account_number!==number||r.account_number_normalised!==number))
    throw new Error('Account-number references did not reconcile.');
   const [afterAssignments]=await conn.execute('SELECT a.id,a.account_number,a.assigned_staff_id FROM client_assignments a JOIN clients c ON c.id=a.client_id WHERE a.is_active=1 AND c.account_id=:id ORDER BY a.id FOR UPDATE',{id});
   if(afterAssignments.length!==assignments.length||afterAssignments.some((a,i)=>Number(a.id)!==Number(assignments[i].id)||a.account_number!==number||Number(a.assigned_staff_id)!==Number(assignments[i].assigned_staff_id)))
    throw new Error('Staff assignment preservation readback failed.');
  }
  const before={account,link:form.link,numberReferences:renumber?{clients:form.clients.map(r=>pickRow(r,['id','account_id','account_number'])),fixed:form.fixed.map(r=>pickRow(r,['id','account_id','account_number','linked_mobile_account_number'])),assignments}:null};
  const after={account:saved.account,link:saved.link,renumber,renamed,linkChanged,contactKind:form.chosen.kind,contactId:form.chosen.id};
  await recordAudit(conn,actor,{action:'account_intelligence_master_corrected',type:'customer_accounts',id,before,after,reason,mode,source:auditSource,accountId:id});
  if(form.row&&Object.keys(changes).length)await recordAudit(conn,actor,{action:'account_intelligence_contact_corrected',type:form.chosen.kind==='client'?'clients':'fixed_accounts',id:form.chosen.id,before:form.row,after:saved.row,reason,mode,source:auditSource,accountId:id});
  if(proposal)await identityReview.recordDecision(conn,proposal,{decision:'accepted',reason,actor,result:{id:saved.account.id,name:saved.account.display_name,number:saved.account.account_number,contactKind:form.chosen.kind,contactId:form.chosen.id}});
  if(imported)await importReview.recordDecision(conn,imported,{decision:'accepted',reason,actor,result:{id:saved.account.id,name:saved.account.display_name,number:saved.account.account_number,contactId:saved.row?.id||null,changedFields:Object.keys(imported.proposed)}});
  await conn.commit();
  return {source,id,renumber,renamed,linkChanged,proposalAccepted:Boolean(proposal||imported)};
 }catch(e){try{await conn.rollback();}catch(_){}throw e;}
 finally{conn.release();}
}
async function rejectProposal(db,body,actor){
 const reason=identityReview.validateDecision(actor,body.reason);
 const source=sourceKey(body.account),id=positive(body.crm_account_id);
 if(!id||!/^[a-f0-9]{64}$/.test(value(body.proposal_token)))fail('Invalid identity proposal.',400);
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const form=await readCorrection(conn,{source,id,lock:true});
  const proposal=identityReview.requirePending(await identityReview.loadProposal(conn,{source,account:form.account,link:form.link,lock:true}),body.proposal_token);
  await identityReview.recordDecision(conn,proposal,{decision:'rejected',reason,actor,result:null});
  await conn.commit();
  return {source,id};
 }catch(e){try{await conn.rollback();}catch(_){}throw e;}
 finally{conn.release();}
}
async function decideImportProposal(db,body,actor){
 const reason=identityReview.validateDecision(actor,body.reason);
 if(!/^[a-f0-9]{64}$/.test(value(body.proposal_key)))fail('Invalid identity review.',400);
 if(body.decision==='yes')return saveCorrection(db,body,actor,{importKey:body.proposal_key});
 if(body.decision!=='no')fail('Choose YES or NO.',400);
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const p=await importReview.loadPending(conn,body.proposal_key);
  const form=await readCorrection(conn,{source:null,id:p.account_id,contact:p.client_id?'client:'+p.client_id:'none',lock:true,canonicalOnly:true});
  importReview.assertCurrent(p,form);
  await importReview.recordDecision(conn,p,{decision:'rejected',reason,actor});
  await conn.commit();
  return {id:Number(p.account_id),proposalAccepted:false};
 }catch(e){try{await conn.rollback();}catch(_){}throw e;}
 finally{conn.release();}
}
module.exports={CorrectionError,searchAccounts,readCorrection,saveCorrection,rejectProposal,decideImportProposal,contactKey,editsFor,phone};
