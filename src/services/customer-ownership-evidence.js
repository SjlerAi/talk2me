'use strict';
// Read and write paths share the same rule: a timestamp is not proof of ownership.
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
  if(account&&key&&number(account.account_number)!==key)issues.push('The canonical account number differs.');
  if(clients.some(row=>id(row.account_id)&&(!account||id(row.account_id)!==id(account.id))))issues.push('Mobile lines refer to different canonical accounts.');
  if(clients.some(row=>key&&number(row.account_number)&&number(row.account_number)!==key))issues.push('Mobile lines have conflicting account numbers.');
  if(assignments.some(row=>!clientIds.has(id(row.client_id))||(key&&number(row.account_number)&&number(row.account_number)!==key)))issues.push('An active assignment refers to another line or account.');
  const activeFixedAccounts=fixedAccounts.filter(activeFixed);
  if(activeFixedAccounts.some(row=>(id(row.account_id)&&(!account||!canonicalIds.has(id(row.account_id))))||(id(row.linked_client_id)&&!clientIds.has(id(row.linked_client_id)))))issues.push('A fixed account has a conflicting customer link.');
  const byOwner=new Map();
  for(const [source,rows] of [['Main account',accounts],['Mobile lines',assignments],['Fixed accounts',activeFixedAccounts]]){
    for(const row of rows){
      const owner=id(row.assigned_staff_id);if(!owner)continue;
      if(!byOwner.has(owner))byOwner.set(owner,{id:owner,name:row.assigned_staff_name||null,sources:new Set()});
      const e=byOwner.get(owner);if(!e.name&&row.assigned_staff_name)e.name=row.assigned_staff_name;e.sources.add(source);
    }
  }
  const owners=[...byOwner.values()].sort((a,b)=>a.id-b.id).map(row=>({...row,sources:[...row.sources]}));
  return {account,owners,issues,disputed:owners.length>1||issues.length>0,fixedCount:activeFixedAccounts.length};
}
module.exports={inspect,number,id,activeFixed};
