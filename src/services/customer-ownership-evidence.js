'use strict';
// Read and write paths share the same rule: a timestamp is not proof of ownership.
const crypto=require('node:crypto');
const number=value=>String(value??'').trim().replace(/\s+/g,'').toUpperCase();
const id=value=>{const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:null;};
const activeFixed=row=>!['inactive','cancelled'].includes(String(row.account_status||'').toLowerCase());
function inspect({clients,accounts,assignments,fixedAccounts,accountNumber}){
  const key=number(accountNumber),clientIds=new Set(clients.map(row=>id(row.id)));
  const canonicalIds=new Set(accounts.map(row=>id(row.id)));
  const issues=[];
  if(accounts.length>1)issues.push('More than one canonical account matches.');
  const account=accounts.length===1?accounts[0]:null;
  if(account&&['inactive','cancelled'].includes(String(account.account_status||'').toLowerCase()))issues.push('The canonical account is inactive.');
  if(account&&key&&(number(account.account_number)!==key||(number(account.account_number_normalised)&&number(account.account_number_normalised)!==key)))issues.push('The canonical account number differs.');
  if(clients.some(row=>id(row.account_id)&&(!account||id(row.account_id)!==id(account.id))))issues.push('Mobile lines refer to different canonical accounts.');
  if(clients.some(row=>key&&number(row.account_number)&&number(row.account_number)!==key))issues.push('Mobile lines have conflicting account numbers.');
  if(assignments.some(row=>!clientIds.has(id(row.client_id))||(key&&number(row.account_number)&&number(row.account_number)!==key)))issues.push('An active assignment refers to another line or account.');
  const activeFixedAccounts=fixedAccounts.filter(activeFixed);
  if(activeFixedAccounts.some(row=>(id(row.account_id)&&(!account||!canonicalIds.has(id(row.account_id))))||(id(row.linked_client_id)&&!clientIds.has(id(row.linked_client_id)))))issues.push('A fixed account has a conflicting customer link.');
  if(key&&activeFixedAccounts.some(row=>number(row.linked_mobile_account_number)&&number(row.linked_mobile_account_number)!==key))issues.push('A fixed account refers to a different mobile account number.');
  const byOwner=new Map();
  for(const [source,rows] of [['Main account',accounts],['Mobile lines',assignments],['Fixed accounts',activeFixedAccounts]]){
    for(const row of rows){
      const owner=id(row.assigned_staff_id);if(!owner)continue;
      if(!byOwner.has(owner))byOwner.set(owner,{id:owner,name:row.assigned_staff_name||null,sources:new Set()});
      const e=byOwner.get(owner);if(!e.name&&row.assigned_staff_name)e.name=row.assigned_staff_name;e.sources.add(source);
    }
  }
  const owners=[...byOwner.values()].sort((a,b)=>a.id-b.id).map(row=>({...row,sources:[...row.sources]}));
  const sole=owners.length===1?owners[0].id:null;
  const incomplete=Boolean(sole&&account&&(id(account.assigned_staff_id)!==sole||
    clients.some(c=>assignments.filter(a=>id(a.client_id)===id(c.id)&&id(a.assigned_staff_id)===sole).length!==1)||
    activeFixedAccounts.some(f=>id(f.assigned_staff_id)!==sole)));
  const verified=Boolean(account&&key&&['active','provisional'].includes(String(account.account_status||'').toLowerCase())&&
    number(account.account_number)===key&&number(account.account_number_normalised)===key&&
    !issues.length&&(clients.length||activeFixedAccounts.length)&&
    clients.every(c=>id(c.account_id)===id(account.id)&&number(c.account_number)===key)&&
    assignments.every(a=>number(a.account_number)===key)&&
    activeFixedAccounts.every(f=>(id(f.account_id)===id(account.id)||number(f.account_number_normalised||f.account_number)===key||
      (id(f.linked_client_id)&&clientIds.has(id(f.linked_client_id))))&&
      (!number(f.linked_mobile_account_number)||number(f.linked_mobile_account_number)===key)));
  return {account,owners,issues,disputed:owners.length>1||issues.length>0,incomplete,verified,fixedCount:activeFixedAccounts.length};
}
// Compare the exact visible ownership scope with the freshly locked database
// scope. No browser-supplied customer, service or assignment IDs are applied.
function revision({clients,accounts,assignments,fixedAccounts,accountNumber,pendingClaims=[]}){
  const stable=(rows,fn)=>rows.map(fn).sort((a,b)=>a[0]-b[0]);
  const stamp=v=>v instanceof Date?v.toISOString():v==null?'':String(v);
  const evidence=[number(accountNumber),
    stable(accounts,r=>[id(r.id),number(r.account_number),number(r.account_number_normalised),String(r.account_status||''),id(r.assigned_staff_id),stamp(r.assignment_confirmed_at)]),
    stable(clients,r=>[id(r.id),id(r.account_id),number(r.account_number),String(r.line_status||''),String(r.lifecycle_status||'')]),
    stable(assignments,r=>[id(r.id),id(r.client_id),number(r.account_number),id(r.assigned_staff_id),stamp(r.updated_at)]),
    stable(fixedAccounts.filter(activeFixed),r=>[id(r.id),id(r.account_id),number(r.account_number),number(r.account_number_normalised),id(r.linked_client_id),number(r.linked_mobile_account_number),String(r.account_status||''),id(r.assigned_staff_id)]),
    stable(pendingClaims,r=>[id(r.id),String(r.status||''),String(r.request_type||''),id(r.record_id),id(r.client_id),number(r.account_number),id(r.requested_by)])];
  return crypto.createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}
module.exports={inspect,revision,number,id,activeFixed};
