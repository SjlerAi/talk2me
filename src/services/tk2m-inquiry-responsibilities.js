'use strict';
const crypto=require('node:crypto');
const db=require('../config/db');
const delegation=require('../middleware/tk2m-staff-delegation');
const OPEN=['open','follow_up','waiting_customer','waiting_network','waiting_supplier'];
const CAPS={coordinate:'work.inquiries_coordinate',resolve:'work.inquiries_resolve'};
const positive=v=>/^[1-9]\d*$/.test(String(v??''))&&Number.isSafeInteger(Number(v))?Number(v):0;
const fail=(status,message)=>Object.assign(Error(message),{status});
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function token(req){return req.session.inquiryResponsibilityCsrf||(req.session.inquiryResponsibilityCsrf=crypto.randomBytes(32).toString('hex'));}
function same(a,b){return typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
function localDate(v){
 if(v==='')return null;
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v))throw fail(400,'Enter a valid local follow-up date and time.');
 const d=new Date(v+':00Z');if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,16)!==v||v<'2000-01-01T00:00'||v>'2099-12-31T23:59')throw fail(400,'Enter a valid local follow-up date and time.');
 return v.replace('T',' ')+':00';
}
function text(value,max,required=false){
 if(typeof value!=='string')throw fail(400,'Supply the visible inquiry fields.');
 const s=value.trim();
 if(s.length>max||required&&s.length<12||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s))throw fail(400,required?'Record at least twelve characters of verified evidence.':'An inquiry detail exceeds the supported limit.');
 return s||null;
}
async function record(conn,id,lock=false){
 const n=positive(id);if(!n)throw fail(404,'Inquiry not found.');
 const suffix=lock?' FOR UPDATE':'';
 const [[row]]=await conn.execute("SELECT i.*,DATE_FORMAT(i.follow_up_at,'%Y-%m-%dT%H:%i') responsibility_due FROM inquiries i WHERE i.id=?"+suffix,[n]);
 if(!row)throw fail(404,'Inquiry not found.');
 if(!OPEN.includes(row.status)||row.completed_at||row.completed_by)throw fail(409,'Only a current unresolved inquiry can be maintained. Completed, cancelled and reopened cases are protected.');
 const responsible=positive(row.assigned_staff_id||row.staff_id);
 let person=null;
 if(responsible){
   [[person]]=await conn.execute('SELECT id,role,is_active,deleted_at,full_name FROM staff_users WHERE id=?'+suffix,[responsible]);
   if(!person||person.role==='owner')throw fail(403,'An owner-responsible inquiry requires management.');
 }
 return {row,person,revision:digest({row,person})};
}
async function read(req,res,id){
 const coordinate=await delegation.has(req,res,CAPS.coordinate,{log:false}),resolve=await delegation.has(req,res,CAPS.resolve,{log:false});
 if(!coordinate&&!resolve)throw fail(403,'This inquiry responsibility has not been granted.');
 const conn=await db.getConnection();
 try{
   await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
   const state=await record(conn,id);
   const [categories]=coordinate?await conn.query('SELECT id,category_name FROM inquiry_categories WHERE is_active=1 ORDER BY sort_order,category_name'):[[]];
   const [staff]=coordinate?await conn.query("SELECT id,full_name FROM staff_users WHERE role<>'owner' AND is_active=1 AND deleted_at IS NULL ORDER BY full_name,id"):[[]];
   const [notes]=await conn.execute('SELECT n.note,n.created_at,s.full_name staff_member FROM inquiry_notes n LEFT JOIN staff_users s ON s.id=n.staff_id WHERE n.inquiry_id=? ORDER BY n.created_at DESC,n.id DESC LIMIT 100',[state.row.id]);
   // The owner's private note and its metadata are not returned to the template.
   const row=state.row,inquiry={responsible_staff_id:positive(row.assigned_staff_id||row.staff_id),id:row.id,client_name:row.client_name,cell_number:row.cell_number,query_text:row.query_text,action_taken:row.action_taken,result_found:row.result_found,status:row.status,priority:row.priority,category_id:row.category_id,assigned_staff_id:row.assigned_staff_id,follow_up_at:row.responsibility_due,responsible_name:state.person?.full_name||'Unassigned'};
   return {inquiry,coordinate,resolve,categories,staff,notes,csrf:token(req),revision:state.revision};
 }finally{try{await conn.rollback();}finally{conn.release();}}
}
async function save(req,res,id){
 const body=req.body||{},action=body.inquiry_action,cap=CAPS[action];
 if(!cap||!same(body.inquiry_csrf,req.session.inquiryResponsibilityCsrf))throw fail(403,'Reopen the granted inquiry action.');
 const shared=['inquiry_action','inquiry_csrf','inquiry_revision','reason','panel'];
 const fields=action==='coordinate'?['category_id','priority','status','follow_up_at','assigned_staff_id']:['result_found','action_taken'];
 if(Object.keys(body).some(k=>!shared.includes(k)&&!fields.includes(k)))throw fail(403,'This action cannot change protected or unrelated inquiry fields.');
 const reason=text(body.reason,1000,true),conn=await db.getConnection();
 try{
   await conn.beginTransaction();
   if(!await delegation.inTransaction(req,res,conn,cap))throw fail(403,'The inquiry responsibility was withdrawn.');
   const state=await record(conn,id,true);
   if(!same(body.inquiry_revision,state.revision))throw fail(409,'The inquiry or responsibility changed. Review the current case again.');
   const row=state.row;
   let payload;
   if(action==='coordinate'){
     if(!OPEN.includes(body.status)||!['normal','urgent'].includes(body.priority))throw fail(403,'Coordination cannot resolve, cancel or reopen an inquiry.');
     const category=body.category_id===''?null:positive(body.category_id);
     if(body.category_id!==''&&!category)throw fail(400,'Choose a valid inquiry category.');
     if(category){const [[categoryRow]]=await conn.execute('SELECT id,is_active FROM inquiry_categories WHERE id=? FOR UPDATE',[category]);if(!categoryRow||Number(categoryRow.is_active)!==1)throw fail(409,'The selected inquiry category is no longer active.');}
     const recipient=positive(body.assigned_staff_id);
     if(!recipient)throw fail(400,'Choose an active non-owner staff member to be responsible.');
     if(recipient===positive(req.session.user.id)&&recipient!==positive(row.assigned_staff_id||row.staff_id))throw fail(403,'This responsibility cannot assign another employee’s inquiry to yourself. Request independent allocation.');
     const [[target]]=await conn.execute('SELECT id,role,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[recipient]);
     if(!target||target.role==='owner'||Number(target.is_active)!==1||target.deleted_at)throw fail(409,'Choose an active non-owner staff member.');
     payload={category_id:category,priority:body.priority,status:body.status,follow_up_at:localDate(body.follow_up_at),assigned_staff_id:recipient};
     await conn.execute('UPDATE inquiries SET category_id=?,priority=?,status=?,follow_up_at=?,assigned_staff_id=?,updated_at=NOW() WHERE id=?',[payload.category_id,payload.priority,payload.status,payload.follow_up_at,payload.assigned_staff_id,row.id]);
   }else{
     const result=text(body.result_found,4000,true),taken=text(body.action_taken,4000,true);
     payload={result_found:result,action_taken:taken,status:'resolved',completed_by:req.session.user.id};
     await conn.execute("UPDATE inquiries SET result_found=?,action_taken=?,status='resolved',completed_at=NOW(),completed_by=?,updated_at=NOW() WHERE id=?",[result,taken,req.session.user.id,row.id]);
   }
   const [[after]]=await conn.execute('SELECT * FROM inquiries WHERE id=?',[row.id]);
   const permitted=new Set([...Object.keys(payload),'updated_at','responsibility_due',...(action==='resolve'?['completed_at']:[])]);
   for(const [key,val] of Object.entries(row))if(!permitted.has(key)&&JSON.stringify(val)!==JSON.stringify(after[key]))throw fail(409,'A protected field changed; the inquiry was not saved.');
   await conn.execute('INSERT INTO inquiry_notes(inquiry_id,staff_id,note) VALUES(?,?,?)',[row.id,req.session.user.id,(action==='resolve'?'Resolution evidence: ':'Coordination evidence: ')+reason]);
   // Do not duplicate the owner's private reminder in a delegated audit event.
   const summaryBefore=Object.fromEntries(Object.keys(payload).map(key=>[key,row[key]??null]));
   const summaryAfter=Object.fromEntries([...Object.keys(payload),...(action==='resolve'?['completed_at']:[])].map(key=>[key,after[key]??null]));
   await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',[req.session.user.id,'delegated_inquiry_'+action,'inquiries',row.id,'Recorded delegated inquiry '+action,JSON.stringify(summaryBefore),JSON.stringify({...summaryAfter,reason}),String(req.ip||'').slice(0,64),String(req.get('user-agent')||'').slice(0,255)]);
   await conn.commit();
   return {id:row.id,resolved:action==='resolve'};
 }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}
module.exports={read,save};
