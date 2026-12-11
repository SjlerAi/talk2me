'use strict';
// Scoped routine approvals reuse the existing decision inbox and provisional
// approval service. No generic role substitution or approval of unknown types.
const crypto=require('node:crypto');
const {decodeProposal,requiresOwner}=require('./approval-proposal');
const {isProvisionalAccountRequest,normaliseOfficialAccountNumber,applyProvisionalAccountApproval}=require('./provisional-account-approval');
const scopes=Object.freeze({
  account:Object.freeze({name:'account',key:'approvals.account',tab:'account_changes',label:'Account Approvals'}),
  customer:Object.freeze({name:'customer',key:'approvals.customer',tab:'customer_changes',label:'Customer Approvals'}),
  tasks:Object.freeze({name:'tasks',key:'tasks.review',tab:'tasks',label:'Task Approvals'})
});
const customerFields=Object.freeze({client_name:180,cell_number:40,email:254,city_town:180,package_name:180,handset:180,line_status:30});
const statuses=new Set(['unknown','active','inactive','cancelled','suspended']);
const number=value=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
const norm=value=>String(value??'').trim().replace(/\s+/g,'').toUpperCase();
function fail(status,message){return Object.assign(Error(message),{status,expose:true});}
function scopeOf(value){return typeof value==='string'&&Object.hasOwn(scopes,value)?scopes[value]:null;}
function eligible(scope,request,user){
  const p=decodeProposal(request?.proposed_data_json);
  if(!scope||!p||requiresOwner(request,p)||request.status!=='pending_manager'||String(request.required_approval_role)!=='manager'||!number(request.requested_by)||number(request.requested_by)===number(user?.id)||request.entity_type!=='clients'||!number(request.client_id)||number(request.record_id)!==number(request.client_id))return false;
  if(scope.name==='account')return isProvisionalAccountRequest(request,p)&&(!p.fixed_service||(typeof p.fixed_service==='object'&&!Array.isArray(p.fixed_service)));
  return scope.name==='customer'&&request.request_type==='update_client'&&Object.keys(p).length>0&&Object.keys(p).every(k=>Object.hasOwn(customerFields,k)&&(p[k]===null||typeof p[k]==='string'));
}
function stable(value){
  if(value instanceof Date)return value.toISOString();
  if(Array.isArray(value))return value.map(stable);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));
  return value===undefined?null:value;
}
function revision(r){
  return crypto.createHash('sha256').update(JSON.stringify(stable([String(r.id),r.request_type,r.entity_type,String(r.record_id),String(r.client_id),r.account_number,r.summary,r.reason,r.status,r.required_approval_role,String(r.requested_by),r.created_at,decodeProposal(r.proposed_data_json)]))).digest('hex');
}
function customerRevision(c){return crypto.createHash('sha256').update(JSON.stringify(stable([String(c.id),String(c.account_id||''),c.account_number,c.is_active,c.updated_at,...Object.keys(customerFields).map(key=>c[key])]))).digest('hex');}
function token(req){if(!req.session.delegatedApprovalCsrf)req.session.delegatedApprovalCsrf=crypto.randomBytes(32).toString('hex');return req.session.delegatedApprovalCsrf;}
function tokenValid(req){
  const a=req.body?.delegated_approval_csrf,b=req.session.delegatedApprovalCsrf;
  return typeof a==='string'&&typeof b==='string'&&/^[0-9a-f]{64}$/.test(a)&&/^[0-9a-f]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
}
async function activePerson(conn,id){
  const [[row]]=await conn.execute('SELECT id,role,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[id]);
  return row&&Number(row.is_active)===1&&row.deleted_at==null&&['staff','admin','manager'].includes(row.role)?row:null;
}
async function assertIndependent(conn,user,request,clients,account=null){
  const actor=number(user.id),requester=number(request.requested_by);
  if(!await activePerson(conn,requester))throw fail(409,'The requesting employee is no longer eligible.');
  if(clients.some(c=>Number(c.is_active)!==1))throw fail(409,'An affected customer line is no longer active.');
  const ids=clients.map(c=>number(c.id));
  const [assignments]=await conn.execute('SELECT client_id,account_number,assigned_staff_id,is_active FROM client_assignments WHERE client_id IN ('+ids.map(()=>'?').join(',')+') ORDER BY client_id,assigned_staff_id FOR UPDATE',ids);
  const owners=[...new Set(assignments.filter(a=>Number(a.is_active)===1).map(a=>number(a.assigned_staff_id)).filter(Boolean))];
  if(owners.includes(actor)||number(account?.assigned_staff_id)===actor)throw fail(403,'You cannot approve a request benefiting your own assigned customer.');
  if(owners.length>1||(owners.length===1&&number(account?.assigned_staff_id)&&number(account.assigned_staff_id)!==owners[0]))throw fail(409,'Conflicting staff ownership must be resolved separately.');
  const assignee=owners[0]||requester;
  if(!await activePerson(conn,assignee))throw fail(409,'The current assigned employee is no longer eligible.');
  return {assignments,assignee};
}
async function customerContext(conn,user,request){
  const [[client]]=await conn.execute('SELECT * FROM clients WHERE id=? FOR UPDATE',[request.client_id]);
  if(!client||Number(client.is_active)!==1)throw fail(409,'The proposed customer is no longer active.');
  if(norm(request.account_number)!==norm(client.account_number))throw fail(409,'The customer’s account relationship changed. Return to management review.');
  let account=null;
  if(number(client.account_id)){
    [[account]]=await conn.execute('SELECT * FROM customer_accounts WHERE id=? FOR UPDATE',[client.account_id]);
    if(!account||norm(account.account_number)!==norm(client.account_number)||['inactive','cancelled'].includes(account.account_status))throw fail(409,'The linked account is no longer verified.');
  }
  await assertIndependent(conn,user,request,[client],account);
  return client;
}
function mobile(value){
  const digits=String(value??'').replace(/\D/g,'');
  if(/^0\d{9}$/.test(digits))return '27'+digits.slice(1);
  if(/^27\d{9}$/.test(digits))return digits;
  return null;
}
async function updateCustomer(conn,user,request,p,client){
  const values={};
  for(const [key,value] of Object.entries(p)){
    const v=value===null?'':value.trim();
    if(v.length>customerFields[key])throw fail(400,'A proposed customer field is too long.');
    if(key==='client_name'&&!v)throw fail(400,'The customer name cannot be blank.');
    if(key==='line_status'&&!statuses.has(v))throw fail(400,'Invalid line status.');
    if(key==='email'&&v&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))throw fail(400,'Invalid email address.');
    if(key==='cell_number'){
      const phone=mobile(v);
      if(!phone)throw fail(400,'A valid South African mobile number is required.');
      const local='0'+phone.slice(2);
      const [dupes]=await conn.execute("SELECT id FROM clients WHERE is_active=1 AND id<>? AND (cell_number_normalised IN (?,?) OR REGEXP_REPLACE(COALESCE(cell_number,''),'[^0-9]','') IN (?,?)) ORDER BY id FOR UPDATE",[client.id,phone,local,phone,local]);
      if(dupes.length)throw fail(409,'The proposed number is already recorded on another active line.');
      values.cell_number_normalised=phone;
    }
    values[key]=v||null;
  }
  const keys=Object.keys(values),before=Object.fromEntries(keys.map(k=>[k,client[k]??null]));
  const [changed]=await conn.execute('UPDATE clients SET '+keys.map(k=>k+'=?').join(',')+',updated_at=NOW() WHERE id=? AND is_active=1',[...Object.values(values),client.id]);
  if(Number(changed.affectedRows)!==1)throw fail(409,'Customer details changed; no approval was applied.');
  return {before,after:values};
}
async function provisionalClients(conn,request,p){
  const raw=[request.client_id,request.record_id,...(Array.isArray(p.provisional_client_ids)?p.provisional_client_ids:[]),...(p.provisional_line_id?[p.provisional_line_id]:[])];
  if(raw.length>52||raw.some(v=>!number(v)))throw fail(409,'The affected provisional record list is invalid.');
  const ids=[...new Set(raw.map(number))].sort((a,b)=>a-b);
  const [clients]=await conn.execute('SELECT * FROM clients WHERE id IN ('+ids.map(()=>'?').join(',')+') ORDER BY id FOR UPDATE',ids);
  if(clients.length!==ids.length)throw fail(409,'An affected provisional customer no longer exists.');
  return clients;
}
async function provisionalContext(conn,user,request,p,official){
  const clients=await provisionalClients(conn,request,p);
  const [[account]]=await conn.execute('SELECT * FROM customer_accounts WHERE account_number_normalised=? FOR UPDATE',[official]);
  if(account&&(['inactive','cancelled'].includes(account.account_status)||norm(account.account_number)!==official))throw fail(409,'The official account is not active and verified.');
  if([request.account_number,p.requested_account_number,p.account_number].some(v=>norm(v)&&norm(v)!==official))throw fail(409,'The entered number differs from captured evidence. Refer the discrepancy for review.');
  if(clients.some(c=>norm(c.account_number)&&norm(c.account_number)!==official||number(c.account_id)&&(!account||number(c.account_id)!==number(account.id))))throw fail(409,'An affected line has a conflicting trusted account relationship.');
  const {assignments,assignee}=await assertIndependent(conn,user,request,clients,account);
  if(assignments.some(a=>norm(a.account_number)&&norm(a.account_number)!==official))throw fail(409,'Existing assignment evidence conflicts with the entered account.');
  if(account&&number(account.assigned_staff_id)&&number(account.assigned_staff_id)!==assignee)throw fail(409,'The official account has a different staff owner. Resolve the conflict first.');
  if(p.fixed_service){
    const fields=['branch_name','order_number','solution_id','router_model','mac_address','sim_number','package_name','activation_date','service_status','cancellation_date','installation_address','technical_notes'];
    if(Object.keys(p.fixed_service).some(k=>!fields.includes(k))||p.fixed_service.service_status==='cancelled')throw fail(409,'The fixed-service request requires additional review.');
    if(account){
      const [fixed]=await conn.execute('SELECT id,assigned_staff_id FROM fixed_accounts WHERE account_id=? OR account_number_normalised=? ORDER BY id FOR UPDATE',[account.id,official]);
      if(fixed.length>1||fixed.some(r=>number(r.assigned_staff_id)&&number(r.assigned_staff_id)!==assignee))throw fail(409,'The fixed-account ownership evidence conflicts.');
    }
  }
}
async function auditDecision(conn,user,request,decision,comment,before,after){
  await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[user.id,'delegated_approval_'+decision,'data_change_requests',request.id,comment,JSON.stringify(before),JSON.stringify(after)]);
}
async function apply(conn,{scope,user,request,body,ip,userAgent,historyUrl}){
  if(!eligible(scope,request,user))throw fail(403,'This request is outside the granted responsibility or requires independent Owner review.');
  if(body.approval_revision!==revision(request))throw fail(409,'The request changed. Reload the approval before deciding.');
  const decision=String(body.decision||''),comment=typeof body.comment==='string'?body.comment.trim():'';
  if(!['approve','reject'].includes(decision)||comment.length<12||comment.length>2000||body.confirm_approval!=='yes')throw fail(400,'Confirm the decision and give a verification reason of at least 12 characters.');
  const p=decodeProposal(request.proposed_data_json);
  if(!await activePerson(conn,number(request.requested_by)))throw fail(409,'The requesting employee is no longer eligible.');
  if(scope.name==='account'&&decision==='approve'){
    let official;try{official=normaliseOfficialAccountNumber(body.account_number);}catch(e){throw fail(400,e.message);}
    await provisionalContext(conn,user,request,p,official);
    await applyProvisionalAccountApproval(conn,{request,proposal:p,officialAccountNumber:official,comment,user,ipAddress:ip,userAgent,historyUrl,delegated:true});
    await auditDecision(conn,user,request,'approve',comment,{status:request.status},{status:'applied',official_account_number:official});
    return 'applied';
  }
  if(scope.name==='account'){
    const clients=await provisionalClients(conn,request,p);
    for(const client of clients){
      let account=null;
      if(number(client.account_id))[[account]]=await conn.execute('SELECT * FROM customer_accounts WHERE id=? FOR UPDATE',[client.account_id]);
      else if(norm(client.account_number))[[account]]=await conn.execute('SELECT * FROM customer_accounts WHERE account_number_normalised=? FOR UPDATE',[norm(client.account_number)]);
      await assertIndependent(conn,user,request,[client],account);
    }
  }
  let result=null;
  if(scope.name==='customer'){
    const client=await customerContext(conn,user,request);
    if(body.approval_customer_revision!==customerRevision(client))throw fail(409,'Customer details changed. Reload the approval before deciding.');
    if(decision==='approve')result=await updateCustomer(conn,user,request,p,client);
  }
  const next=decision==='approve'?'applied':'rejected';
  const [changed]=await conn.execute("UPDATE data_change_requests SET status=?,reviewed_by=?,reviewed_at=NOW(),review_comment=?,applied_at=CASE WHEN ?='applied' THEN NOW() ELSE applied_at END WHERE id=? AND status='pending_manager'",[next,user.id,comment,next,request.id]);
  if(Number(changed.affectedRows)!==1)throw fail(409,'The approval is no longer pending.');
  await auditDecision(conn,user,request,decision,comment,{status:request.status,fields:result?.before||null},{status:next,fields:result?.after||null});
  return next;
}
module.exports={scopeOf,eligible,revision,customerRevision,token,tokenValid,apply};
