'use strict';
const crypto=require('node:crypto');
const db=require('../config/db');
const delegation=require('../middleware/tk2m-staff-delegation');
const {resolveCustomerAccountForWrite}=require('../services/customer-account-link');
const {own,fail,dateInput,patchCustomer,numberString,phone,ACCOUNT,AUTHORITY}=require('../services/tk2m-customer-edit-contract');
const CAP='customers.account_details';
const roles=new Set(['owner','manager','admin','staff']);
const extended=role=>role==='owner'||role==='manager';
const accountRole=role=>extended(role)||role==='admin';
const active=c=>Number(c.is_active)===1&&c.lifecycle_status!=='archived';
const validId=value=>/^[1-9]\d*$/.test(String(value))&&Number.isSafeInteger(Number(value))?Number(value):0;
const nextService=value=>['mobile','fixed'].includes(value)?value:'';
const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
const seal=(key,data)=>crypto.createHmac('sha256',key).update(JSON.stringify(data)).digest('hex');
function token(req){return req.session.customerEditCsrf||(req.session.customerEditCsrf=crypto.randomBytes(32).toString('hex'));}
function role(req){return String(req.session.user?.role||'');}
function revision(req,snapshot){return seal(token(req),[req.session.user.id,role(req),snapshot]);}
function privatePage(res){res.set('Cache-Control','private, no-store');}
function panelSuffix(res){return res.locals.panelMode?'?panel=1':'';}
function detailPath(res,id,query={}){const p=new URLSearchParams(query);if(res.locals.panelMode)p.set('panel','1');return res.locals.basePath+'/customers/'+id+'/details'+(p.size?'?'+p.toString():'');}
function customerId(req){const id=validId(req.params.id);if(!id)throw fail(400,'Invalid customer record.');return id;}
async function actor(conn,req,lock=false){
 const [[row]]=await conn.execute('SELECT id,role,is_active,deleted_at FROM staff_users WHERE id=?'+(lock?' FOR UPDATE':''),[req.session.user?.id]);
 if(!row||Number(row.is_active)!==1||row.deleted_at||!roles.has(role(req))||row.role!==role(req))throw fail(403,'Your current staff access could not be verified. Sign in again.');
}
async function snapshot(conn,id,roleName,lock=false){
 const [[client]]=await conn.execute('SELECT * FROM clients WHERE id=?'+(lock?' FOR UPDATE':''),[id]);
 if(!client)throw fail(404,'Customer record not found.');
 let assignments=[],authorityRows=[];
 if(extended(roleName)){
  [assignments]=await conn.execute('SELECT * FROM client_assignments WHERE client_id=? ORDER BY id'+(lock?' FOR UPDATE':''),[id]);
  // Include all same-number and account-linked evidence. A conflicting
  // account_id must not be silently treated as a verified sibling.
  if(client.account_id||numberString(client.account_number)){
   [authorityRows]=await conn.execute("SELECT id,account_id,account_number,main_contact_name,main_contact_number,main_contact_number_normalised,account_authority_status,authority_notes,authority_verified_at,authority_verified_by FROM clients WHERE id<>:id AND ((:accountId>0 AND account_id=:accountId) OR (:number<>'' AND UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=:number)) ORDER BY id",{id,accountId:Number(client.account_id)||0,number:numberString(client.account_number)});
  }
 }
 return {client,assignments,authorityRows};
}
// Normalised legacy-number conflict detection is a read-only scan, never a
// locking table scan. The verified official account is already locked by
// resolveCustomerAccountForWrite. Lock each displayed sibling by primary key,
// compare its authority evidence, then re-read the complete account set under
// READ COMMITTED. Never lock the entire customers table.
async function lockAuthorityRows(conn,snap){
 const c=snap.client;
 if(!c.account_id)return;
 const columns='id,account_id,account_number,main_contact_name,main_contact_number,main_contact_number_normalised,account_authority_status,authority_notes,authority_verified_at,authority_verified_by';
 for(const row of snap.authorityRows){
  const [[locked]]=await conn.execute('SELECT '+columns+' FROM clients WHERE id=? FOR UPDATE',[row.id]);
  if(JSON.stringify(locked)!==JSON.stringify(row))throw fail(409,'The account authority evidence changed. Reopen Customer Details.');
 }
 const [latest]=await conn.execute("SELECT "+columns+" FROM clients WHERE id<>:id AND (account_id=:accountId OR UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=:number) ORDER BY id",{id:c.id,accountId:c.account_id,number:numberString(c.account_number)});
 if(JSON.stringify(latest)!==JSON.stringify(snap.authorityRows))throw fail(409,'The account line set changed. Reopen Customer Details.');
}
function currentAssignee(snap){
 const current=snap.assignments.filter(a=>Number(a.is_active)===1);
 if(current.length>1)return {conflict:true,id:null};
 return {conflict:false,id:current[0]?.assigned_staff_id||null};
}
async function renderForm(req,res,snap,{patch={},duplicates=[],error=null,duplicateSeal='',continuation='',delegated=false,status=200,draftAssignment=undefined,draftAuthorityScope=false}={}){
 const isManagement=accountRole(role(req)),managementExtras=extended(role(req)),staff=managementExtras?(await db.query('SELECT id,full_name FROM staff_users WHERE is_active=1 AND deleted_at IS NULL ORDER BY full_name'))[0]:[];
 const rev=revision(req,snap);
 const client={...snap.client,...patch};
 return res.status(status).render('tk2m-customer-edit',{title:'Edit Customer Details',client,isManagement,managementExtras,delegatedAccountDetails:delegated,
  customerEditCsrf:token(req),customerEditRevision:rev,accountDetailsCsrf:delegated?token(req):'',accountDetailsRevision:delegated?rev:'',
  saved:req.query.saved==='1',converted:req.query.converted==='1',duplicates,error,duplicateSeal,continuation,dateInput,
  originalLinked:Boolean(snap.client.account_id||numberString(snap.client.account_number)),editorRole:role(req),staff,assignedStaffId:draftAssignment===undefined?currentAssignee(snap).id:draftAssignment,authorityScope:draftAuthorityScope,assignmentConflict:currentAssignee(snap).conflict,authoritySiblingCount:snap.authorityRows.length,canConvert:active(snap.client)&&snap.client.lifecycle_status==='prospect'});
}
function handle(res,next,error){
 if(['ER_LOCK_DEADLOCK','ER_LOCK_WAIT_TIMEOUT'].includes(error.code))return res.status(409).render('error',{title:'Customer changed',message:'Another transaction changed or locked this account. Reopen the editor. No edit was committed.'});
 if(error.code==='ACCOUNT_LINK_REVIEW_REQUIRED')return res.status(409).render('error',{title:'Account review required',message:error.message});
 if(error.expose&&[400,403,404,409].includes(error.status))return res.status(error.status).render('error',{title:'Customer details not saved',message:error.message});
 return next(error);
}
async function get(req,res,next){
 try{
  privatePage(res);await actor(db,req);
  const snap=await snapshot(db,customerId(req),role(req));
  const delegated=!accountRole(role(req))&&active(snap.client)&&await delegation.has(req,res,CAP,{log:false});
  const continuation=extended(role(req))?nextService(req.query.account_required):'';
  return await renderForm(req,res,snap,{delegated,continuation});
 }catch(error){return handle(res,next,error);}
}
async function duplicatesFor(conn,client){
 const phoneValue=phone(client.cell_number),mail=String(client.email||'').trim().toLowerCase(),identity=String(client.id_number||'').trim(),accountId=Number(client.account_id)||0,number=numberString(client.account_number);
 const [rows]=await conn.execute("SELECT id,client_name,cell_number,email,id_number,account_number,account_id,lifecycle_status,updated_at FROM clients WHERE id<>:id AND NOT (:accountId>0 AND :number<>'' AND COALESCE(account_id,0)=:accountId AND UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=:number) AND ((:phone IS NOT NULL AND cell_number_normalised=:phone) OR (:mail<>'' AND LOWER(email)=:mail) OR (:identity<>'' AND id_number=:identity)) ORDER BY id DESC LIMIT 10",{id:client.id,phone:phoneValue,mail,identity,accountId,number});
 return rows;
}
async function audit(conn,req,id,action,before,after){
 await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES (?,?,?,?,?,?,?,?,?)',[req.session.user.id,action,'clients',id,'Canonical customer edit: '+action,JSON.stringify(before),JSON.stringify(after),String(req.ip||'').slice(0,64),String(req.headers['user-agent']||'').slice(0,255)]);
}
const dates=new Set(['birthday','previous_upgrade_date','next_upgrade_date','upgrade_date','cancellation_date']);
function equalField(k,a,b){if(dates.has(k))return a==null||b==null?a==null&&b==null:dateInput(a)===dateInput(b);if(k==='monthly_invoice_amount')return a==null||b==null?a==null&&b==null:Number(a)===Number(b);return a==null||b==null?a==null&&b==null:String(a)===String(b);}
async function writeFields(conn,id,patch){
 const keys=Object.keys(patch);
 if(!keys.length)return;
 // Keys originate exclusively in the field contract and explicit authority
 // and account handling below. No submitted column name is interpolated.
 if(keys.some(k=>!/^[a-z_]+$/.test(k)))throw new Error('Unexpected edit field');
 const values=keys.map(k=>patch[k]);
 const [result]=await conn.execute('UPDATE clients SET '+keys.map(k=>k+'=?').join(',')+',updated_at=NOW() WHERE id=?',[...values,id]);
 if(result.affectedRows!==1)throw Error('Customer details were not updated.');
 const [[saved]]=await conn.execute('SELECT * FROM clients WHERE id=?',[id]);
 if(!saved||keys.some(k=>!equalField(k,saved[k],patch[k])))throw Error('Customer details readback failed.');
}
async function applyAssignment(conn,req,snap,body,patch){
 if(!extended(role(req))||!own(body,'assigned_staff_id'))return;
 if(typeof body.assigned_staff_id!=='string')throw fail(400,'Invalid assigned staff selection.');
 const chosen=body.assigned_staff_id===''?null:validId(body.assigned_staff_id);
 if(chosen===0)throw fail(400,'Invalid assigned staff selection.');
 const before=currentAssignee(snap);
 if(before.conflict)throw fail(409,'Conflicting assignments require the reviewed Account Assignments workflow.');
 if(Number(before.id||0)===Number(chosen||0))return;
 if(snap.client.account_id||numberString(snap.client.account_number)||numberString(patch.account_number))throw fail(409,'Use Account Assignments for verified accounts. Save any new account link separately first.');
 if(chosen){
  const [[staff]]=await conn.execute('SELECT id FROM staff_users WHERE id=? AND is_active=1 AND deleted_at IS NULL FOR UPDATE',[chosen]);
  if(!staff)throw fail(409,'The selected staff member is not active.');
 }
 if(snap.assignments.length>1||snap.assignments.some(a=>numberString(a.account_number)))throw fail(409,'Existing assignment evidence requires management review.');
 if(!chosen)await conn.execute('UPDATE client_assignments SET is_active=0,updated_at=NOW() WHERE client_id=? AND is_active=1',[snap.client.id]);
 else if(snap.assignments.length)await conn.execute('UPDATE client_assignments SET account_number=NULL,assigned_staff_id=?,assigned_by=?,is_active=1,updated_at=NOW() WHERE id=? AND client_id=?',[chosen,req.session.user.id,snap.assignments[0].id,snap.client.id]);
 else await conn.execute('INSERT INTO client_assignments (client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,NULL,?,?,1)',[snap.client.id,chosen,req.session.user.id]);
 const [readback]=await conn.execute('SELECT assigned_staff_id FROM client_assignments WHERE client_id=? AND is_active=1',[snap.client.id]);
 if(readback.length!==(chosen?1:0)||(chosen&&Number(readback[0].assigned_staff_id)!==chosen))throw Error('Assignment readback failed.');
 await audit(conn,req,snap.client.id,'client_assignment_changed',{assigned_staff_id:before.id},{assigned_staff_id:chosen,scope:'client'});
}
// Serialize competing canonical editor requests for the same submitted
// contact identifiers before beginning their read snapshots. Lock names
// contain only a database-scoped digest, never contact information. This
// protects this edit path, not independent supplier imports or other writers.
async function acquireIdentityLocks(conn,body,held){
 const [[database]]=await conn.query('SELECT DATABASE() db');
 const fields=[
  ['phone',typeof body.cell_number==='string'?phone(body.cell_number):null],
  ['email',typeof body.email==='string'?body.email.trim().toLowerCase():null],
  ['identity',typeof body.id_number==='string'?body.id_number.trim():null]
 ];
 const names=[...new Set(fields.filter(([,v])=>v).map(([k,v])=>'tk2m:edit:'+crypto.createHash('sha256').update(JSON.stringify([database.db,k,v])).digest('hex').slice(0,48)))].sort();
 for(const name of names){
  let row;try{[[row]]=await conn.execute('SELECT GET_LOCK(?,2) acquired',[name]);}catch(error){conn.destroy();throw error;}
  if(Number(row.acquired)!==1)throw fail(409,'A matching customer edit is being processed. Reopen the form before saving.');
  held.push(name);
 }
}
async function releaseEditorConnection(conn,held){
 try{
  for(const name of held.reverse()){
   const [[row]]=await conn.execute('SELECT RELEASE_LOCK(?) released',[name]);
   if(Number(row.released)!==1)throw Error('Identity lock release could not be verified');
  }
  conn.release();
 }catch(_){conn.destroy();}
}
async function save(req,res,next){
 let conn,committed=false,started=false;const held=[];
 try{
  privatePage(res);if(String(req.body.panel||'')==='1')res.locals.panelMode=true;
  if(!same(req.body.customer_edit_csrf,req.session.customerEditCsrf))throw fail(403,'The edit form expired. Reopen Customer Details; nothing was changed.');
  const id=customerId(req),roleName=role(req),body=req.body;
  conn=await db.getConnection();await acquireIdentityLocks(conn,body,held);await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await conn.beginTransaction();started=true;await actor(conn,req,true);
  const requestedExtra=!accountRole(roleName)&&(ACCOUNT.some(k=>own(body,k))||own(body,'account_details_revision'));
  if(requestedExtra&&(!same(body.account_details_csrf,req.session.customerEditCsrf)||!await delegation.inTransaction(req,res,conn,CAP)))throw fail(403,'The account-details responsibility is not active.');
  const snap=await snapshot(conn,id,roleName,true),client=snap.client;
  if(requestedExtra&&!active(client))throw fail(403,'Only active records are eligible for delegated account changes.');
  const currentRev=revision(req,snap);
  if(!same(body.customer_edit_revision,currentRev)||(requestedExtra&&!same(body.account_details_revision,currentRev)))throw fail(409,'The customer changed after this form was opened. Reopen before saving.');
  const continuation=nextService(body.next_service);
  if(body.next_service&&!continuation)throw fail(400,'Invalid service continuation.');
  if(continuation&&!extended(roleName))throw fail(403,'Management must capture the account before continuing.');
  const patch=patchCustomer(client,body,{role:roleName,delegated:requestedExtra});
  const authorityChanged=AUTHORITY.some(k=>own(patch,k));
  if(authorityChanged&&own(patch,'account_number'))throw fail(409,'Save and verify the official account link before changing authority evidence.');
  if(authorityChanged&&snap.authorityRows.length){
   if(body.authority_scope!=='account')throw fail(409,'Confirm the authority change for all verified account lines, or leave the authority fields unchanged.');
   if(!client.account_id||snap.authorityRows.some(r=>Number(r.account_id)!==Number(client.account_id)||numberString(r.account_number)!==numberString(client.account_number)))throw fail(409,'Conflicting linked account evidence requires management review.');
  }
  // Validate the intended duplicate decision before any write. Link resolution
  // cannot widen the duplicate exemption: unlinked records are checked against
  // all matching records, even if they will later acquire an official link.
  let proposed={...client,...patch};
  let duplicates=await duplicatesFor(conn,proposed);
  let duplicateSeal=seal(token(req),[currentRev,patch,continuation,own(body,'assigned_staff_id')?body.assigned_staff_id:null,body.authority_scope==='account',duplicates]);
  if(duplicates.length&&!same(body.confirm_duplicate,duplicateSeal)){
   await conn.rollback();started=false;await releaseEditorConnection(conn,held);conn=null;
   return await renderForm(req,res,snap,{patch,duplicates,duplicateSeal,error:'Review the potential duplicate before saving. Existing customer records and contracts have not changed.',delegated:requestedExtra,continuation,status:409,draftAssignment:own(body,'assigned_staff_id')?body.assigned_staff_id:undefined,draftAuthorityScope:body.authority_scope==='account'});
  }
  const oldAccountId=client.account_id;
  if(own(patch,'account_number')||continuation||(authorityChanged&&client.account_id)){
   const link=await resolveCustomerAccountForWrite(conn,client,proposed.account_number,proposed.client_name,req.session.user.id);
   if(String(link.accountId||'')!==String(client.account_id||''))patch.account_id=link.accountId;
   if(String(link.accountNumber||'')!==String(client.account_number||''))patch.account_number=link.accountNumber;
   proposed={...client,...patch};
   if(continuation&&!proposed.account_id)throw fail(409,'Capture and verify the official account number before adding a service.');
   if(oldAccountId&&Number(proposed.account_id)!==Number(oldAccountId))throw Error('Existing linked account changed unexpectedly.');
  }
  if(authorityChanged){
   await lockAuthorityRows(conn,snap);
   // Explicit authority operation; only these fields may propagate. Never
   // copy identity, contract, task, ownership or history columns to siblings.
   const confirmed=proposed.account_authority_status==='confirmed';
   if(confirmed&&(!String(proposed.main_contact_name||'').trim()||!String(proposed.main_contact_number||'').trim()))throw fail(400,'Capture the authorised contact name and number before confirming authority.');
   const authorityPatch=Object.fromEntries(AUTHORITY.map(k=>[k,proposed[k]??null]));
   authorityPatch.main_contact_number_normalised=proposed.main_contact_number_normalised??null;
   // Use a second-precision value compatible with DATETIME and compare on
   // readback by timestamp. Avoid silently resetting verification on ordinary edits.
   const [[clock]]=await conn.query('SELECT NOW() verified_at');
   authorityPatch.authority_verified_at=confirmed?clock.verified_at:null;
   authorityPatch.authority_verified_by=confirmed?req.session.user.id:null;
   Object.assign(patch,authorityPatch);
   for(const sibling of snap.authorityRows){
    await writeFields(conn,sibling.id,authorityPatch);
    await audit(conn,req,sibling.id,'customer_account_authority_updated',{account_authority_status:sibling.account_authority_status,authority_verified_by:sibling.authority_verified_by},{account_authority_status:authorityPatch.account_authority_status,authority_verified_by:authorityPatch.authority_verified_by,changed_fields:Object.keys(authorityPatch)});
   }
  }
  await applyAssignment(conn,req,snap,body,patch);
  await writeFields(conn,id,patch);
  if(Object.keys(patch).length){
   const protectedMetadata=['account_id','account_number','lifecycle_status','line_status','lead_status','contract_term_months','previous_upgrade_date','next_upgrade_date','upgrade_date','cancellation_date','account_authority_status','authority_verified_at','authority_verified_by'];
   const fields=Object.keys(patch);const before=Object.fromEntries(fields.filter(k=>protectedMetadata.includes(k)).map(k=>[k,client[k]]));
   const after=Object.fromEntries(fields.filter(k=>protectedMetadata.includes(k)).map(k=>[k,patch[k]]));
   await audit(conn,req,id,'customer_details_updated',{...before,changed_fields:fields},{...after,changed_fields:fields});
   if(requestedExtra&&ACCOUNT.some(k=>own(patch,k)))await audit(conn,req,id,'delegated_customer_account_details_updated',{account_id:client.account_id,account_number:client.account_number,lifecycle_status:client.lifecycle_status,line_status:client.line_status},{account_id:proposed.account_id,account_number:proposed.account_number,lifecycle_status:proposed.lifecycle_status,line_status:proposed.line_status});
  }
  await conn.commit();committed=true;
  await releaseEditorConnection(conn,held);conn=null;
  if(continuation)return res.redirect(res.locals.basePath+'/customers/'+id+'/add-'+continuation+panelSuffix(res));
  return res.redirect(res.locals.basePath+'/customers/'+id+'/360?details_saved=1'+(res.locals.panelMode?'&panel=1':''));
 }catch(error){if(conn&&started&&!committed){try{await conn.rollback();}catch(rollbackError){conn.destroy();conn=null;return next(rollbackError);}}return handle(res,next,error);}finally{if(conn)await releaseEditorConnection(conn,held);}
}
async function convert(req,res,next){
 let conn,committed=false;
 try{
  privatePage(res);if(String(req.body.panel||'')==='1')res.locals.panelMode=true;if(!same(req.body.customer_edit_csrf,req.session.customerEditCsrf))throw fail(403,'The edit form expired.');
  const id=customerId(req);conn=await db.getConnection();await conn.beginTransaction();await actor(conn,req,true);
  const snap=await snapshot(conn,id,role(req),true),c=snap.client;
  if(!same(req.body.customer_edit_revision,revision(req,snap)))throw fail(409,'The record changed. Reopen Customer Details.');
  if(!active(c)||c.lifecycle_status!=='prospect')throw fail(409,'Only an active prospect can be converted here. Archived records require the protected restore workflow.');
  const patch={lifecycle_status:'client',lead_status:'converted'};
  await writeFields(conn,id,patch);await audit(conn,req,id,'prospect_converted_to_client',{lifecycle_status:c.lifecycle_status,lead_status:c.lead_status},patch);
  await conn.commit();committed=true;return res.redirect(res.locals.basePath+'/customers/'+id+'/360?converted=1'+(res.locals.panelMode?'&panel=1':''));
 }catch(e){if(conn&&!committed)await conn.rollback();return handle(res,next,e);}finally{if(conn)conn.release();}
}
function legacyGet(req,res){const id=validId(req.params.id);if(!id)return res.status(400).render('error',{title:'Invalid customer',message:'Invalid customer record.'});const q={};if(nextService(req.query.account_required))q.account_required=req.query.account_required;if(req.query.saved==='1')q.saved='1';return res.redirect(detailPath(res,id,q));}
module.exports={get,save,convert,legacyGet};
