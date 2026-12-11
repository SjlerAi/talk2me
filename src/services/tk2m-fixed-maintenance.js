'use strict';
// The existing account/service edit screens share narrow, exact field lists.
// Identity, identifiers, dates, service/contract status, assignments, links,
// authorised contacts and source history cannot be changed through a grant.
const crypto=require('node:crypto');
const db=require('../config/db');
const delegation=require('../middleware/tk2m-staff-delegation');
const defs={
 account:{cap:'fixed.contact_details',table:'fixed_accounts',fields:{contact_name:160,contact_number:30,email:190,notes:2000}},
 service:{cap:'fixed.service_details',table:'fixed_services',fields:{branch_name:180,router_model:120,package_name:180,installation_address:255,technical_notes:2000}}
};
const positive=v=>/^[1-9]\d*$/.test(String(v??''))&&Number.isSafeInteger(Number(v))?Number(v):0;
const fail=(status,message)=>Object.assign(Error(message),{status});
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function token(req){return req.session.fixedMaintenanceCsrf||(req.session.fixedMaintenanceCsrf=crypto.randomBytes(32).toString('hex'));}
function same(a,b){return typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
async function current(conn,type,recordId,lock=false){
 const id=positive(recordId);if(!id||!defs[type])throw fail(404,'The requested fixed record does not exist.');
 const suffix=lock?' FOR UPDATE':'';
 let account,service=null;
 if(type==='account'){
   [[account]]=await conn.execute('SELECT * FROM fixed_accounts WHERE id=?'+suffix,[id]);
 }else{
   // Lock in account then service order; reject any relationship that changed
   // between finding the service and acquiring both locks.
   const [[pointer]]=await conn.execute('SELECT fixed_account_id FROM fixed_services WHERE id=?',[id]);
   if(!pointer)throw fail(404,'Fixed service not found.');
   [[account]]=await conn.execute('SELECT * FROM fixed_accounts WHERE id=?'+suffix,[pointer.fixed_account_id]);
   [[service]]=await conn.execute('SELECT * FROM fixed_services WHERE id=?'+suffix,[id]);
   if(!service||positive(service.fixed_account_id)!==positive(account?.id))throw fail(409,'The service relationship changed. No details were saved.');
 }
 if(!account)throw fail(404,'Fixed account not found.');
 if(account.account_status!=='active'||service&&!['active','pending','suspended'].includes(service.service_status)||service?.cancellation_date)throw fail(409,'Only a current active account and non-cancelled service may be maintained through this responsibility.');
 return {account,service,revision:digest({account,service})};
}
async function read(req,res,type,id){
 if(!await delegation.has(req,res,defs[type].cap,{log:false}))throw fail(403,'This fixed maintenance responsibility is not granted.');
 const conn=await db.getConnection();
 try{
   await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
   return {...await current(conn,type,id),csrf:token(req)};
 }finally{try{await conn.rollback();}finally{conn.release();}}
}
function values(type,body){
 const fields=defs[type].fields;
 if(!body||Object.keys(body).some(k=>!Object.hasOwn(fields,k)&&!['fixed_csrf','fixed_revision','fixed_reason','panel'].includes(k)))throw fail(403,'Only the granted detail fields may be submitted.');
 const out={};
 for(const [key,max] of Object.entries(fields)){
   if(typeof body[key]!=='string')throw fail(400,'Every visible detail field must be supplied.');
   const s=body[key].trim();
   if(s.length>max||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s))throw fail(400,'A detail contains invalid or excessive text.');
   out[key]=s||null;
 }
 if(type==='service'&&!out.branch_name)throw fail(400,'Enter the verified branch or site name.');
 if(type==='account'){
   const n=out.contact_number;
   if(n&&!/^(?:0\d{9}|\+?27\d{9})$/.test(n.replace(/[ ()-]/g,'')))throw fail(400,'Enter a valid South African contact telephone.');
   if(out.email&&!/^[^\s@<>]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(out.email))throw fail(400,'Enter a valid contact email.');
   if(out.email)out.email=out.email.toLowerCase();
   out.contact_number_normalised=n?n.replace(/\D/g,'').replace(/^0/,'27'):null;
 }else out.package_name_normalised=out.package_name?out.package_name.toUpperCase():null;
 return out;
}
async function save(req,res,type,recordId){
 if(!same(req.body?.fixed_csrf,req.session?.fixedMaintenanceCsrf))throw fail(403,'Reopen the fixed maintenance form.');
 const payload=values(type,req.body),reason=String(req.body.fixed_reason||'').trim();
 if(reason.length<12||reason.length>400)throw fail(400,'Record 12–400 characters of verification evidence.');
 const def=defs[type],conn=await db.getConnection();
 try{
   await conn.beginTransaction();
   if(!await delegation.inTransaction(req,res,conn,def.cap))throw fail(403,'This responsibility was withdrawn.');
   const snapshot=await current(conn,type,recordId,true);
   if(!same(req.body.fixed_revision,snapshot.revision))throw fail(409,'The fixed record changed. Reopen it before saving.');
   const before=type==='account'?snapshot.account:snapshot.service;
   const keys=Object.keys(payload);
   // Only server-owned, fixed allowlist identifiers are interpolated.
   await conn.execute('UPDATE '+def.table+' SET '+keys.map(k=>k+'=?').join(',')+',updated_at=NOW() WHERE id=?',[...keys.map(k=>payload[k]),before.id]);
   const [[after]]=await conn.execute('SELECT * FROM '+def.table+' WHERE id=?',[before.id]);
   for(const [key,value] of Object.entries(before)){
     if(!keys.includes(key)&&key!=='updated_at'&&JSON.stringify(value)!==JSON.stringify(after[key]))throw fail(409,'A protected field changed. No update was saved.');
   }
   for(const key of keys)if(String(after[key]??'')!==String(payload[key]??''))throw fail(409,'The stored detail did not match the verified input.');
   await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',[req.session.user.id,'delegated_fixed_'+type+'_details',def.table,before.id,('Verified fixed details: '+reason).slice(0,500),JSON.stringify(before),JSON.stringify(after),String(req.ip||'').slice(0,64),String(req.get('user-agent')||'').slice(0,255)]);
   await conn.commit();
   return {account:snapshot.account,id:before.id};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
module.exports={read,save};
