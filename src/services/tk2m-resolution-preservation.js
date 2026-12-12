'use strict';

// Read-only, case-specific inventory for the temporary owner workspace.
// This is evidence collection, NOT a merge/restore executor or safety approval.
// Only metadata-discovered identifiers are used, and all record IDs originate
// in a freshly loaded canonical review case. No user-supplied SQL or identifiers.
const CLIENT_REFS=new Set(['client_id','crm_client_id','customer_id','related_client_id','linked_client_id','source_client_id','target_client_id','primary_client_id','duplicate_client_id','merged_client_id','matched_client_id','proposed_client_id','original_client_id','surviving_client_id','replacement_client_id','old_client_id','new_client_id']);
const ACCOUNT_REFS=new Set(['account_id','crm_account_id','customer_account_id','linked_account_id','source_account_id','target_account_id','matched_account_id','proposed_account_id','original_account_id','old_account_id','new_account_id']);
const MAX_MEMBERS=40,MAX_REFS=128,MAX_MS=4500;
const integer=v=>{const n=Number(v);return Number.isSafeInteger(n)&&n>0?n:null;};
const unique=values=>[...new Set(values.map(integer).filter(Boolean))].sort((a,b)=>a-b);
const string=v=>v==null?'':v instanceof Date?v.toISOString().slice(0,10):String(v);
const name=v=>{if(!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(String(v)))throw Error('Unsupported schema identifier');return '\x60'+v+'\x60';};
const numTypes=new Set(['tinyint','smallint','mediumint','int','integer','bigint']);
const textTypes=new Set(['char','varchar']);
function scopeFor(item){
 if(!item||item.collision||!['duplicate_phone','identity'].includes(item.kind))throw Error('Unambiguous customer case required');
 const members=item.members||[];
 const clients=unique(members.map(m=>m.id));
 if(clients.length<1||clients.length>MAX_MEMBERS||clients.length!==members.length)throw Error('Case size or customer identity requires manual investigation');
 const accounts=unique(members.map(m=>m.account_id));
 const signatures=new Set(members.map(m=>JSON.stringify([m.account_id,m.account_number,m.cell_number_normalised||m.cell_number,m.package_name,m.line_status,m.previous_upgrade_date,m.next_upgrade_date,m.upgrade_date].map(string))));
 return {clients,accounts,contractSignatures:signatures.size,unlinked:members.filter(m=>!integer(m.account_id)).length,sourceHash:item.fingerprint};
}
function classifyReference(row){
 const table=String(row.table_name||''),column=String(row.column_name||'');
 if(row.fk_target==='clients'||(table==='clients'&&column==='id'))return {target:'client',basis:row.fk_target?'declared reference':'primary record'};
 if(row.fk_target==='customer_accounts'||(table==='customer_accounts'&&column==='id'))return {target:'account',basis:row.fk_target?'declared reference':'primary record'};
 if(CLIENT_REFS.has(column))return {target:'client',basis:'named reference — verify meaning'};
 if(ACCOUNT_REFS.has(column))return {target:'account',basis:'named reference — verify meaning'};
 return null;
}
async function inspectPreservation(conn,item,{clock=Date.now}={}){
 const scope=scopeFor(item),start=clock();
 const names=[...CLIENT_REFS,...ACCOUNT_REFS];
 // Discover declared references even when the column has an unconventional
 // name. Only base tables; derived views and JSON/phone joins need separate
 // investigation and are expressly not represented as covered.
 const [raw]=await conn.query(
  "SET STATEMENT max_statement_time=2 FOR SELECT c.TABLE_NAME table_name,c.COLUMN_NAME column_name,c.DATA_TYPE data_type,t.ENGINE engine,"+
  "(SELECT MIN(k.REFERENCED_TABLE_NAME) FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA=c.TABLE_SCHEMA AND k.TABLE_NAME=c.TABLE_NAME AND k.COLUMN_NAME=c.COLUMN_NAME AND k.REFERENCED_TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IN ('clients','customer_accounts') AND k.REFERENCED_COLUMN_NAME='id') fk_target,"+
  "EXISTS(SELECT 1 FROM information_schema.STATISTICS s WHERE s.TABLE_SCHEMA=c.TABLE_SCHEMA AND s.TABLE_NAME=c.TABLE_NAME AND s.COLUMN_NAME=c.COLUMN_NAME AND s.SEQ_IN_INDEX=1) indexed "+
  "FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA=c.TABLE_SCHEMA AND t.TABLE_NAME=c.TABLE_NAME "+
  "WHERE c.TABLE_SCHEMA=DATABASE() AND t.TABLE_TYPE='BASE TABLE' AND (c.COLUMN_NAME IN (?) OR (c.TABLE_NAME IN ('clients','customer_accounts') AND c.COLUMN_NAME='id') OR EXISTS(SELECT 1 FROM information_schema.KEY_COLUMN_USAGE k WHERE k.TABLE_SCHEMA=c.TABLE_SCHEMA AND k.TABLE_NAME=c.TABLE_NAME AND k.COLUMN_NAME=c.COLUMN_NAME AND k.REFERENCED_TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IN ('clients','customer_accounts') AND k.REFERENCED_COLUMN_NAME='id')) "+
  "ORDER BY (c.TABLE_NAME IN ('clients','customer_accounts','client_assignments','mobile_base_current','mobile_events','staff_tasks','inquiries','customer_followups','customer_callbacks','fixed_accounts','crm_master_services')) DESC,c.TABLE_NAME,c.COLUMN_NAME LIMIT ?",[names,MAX_REFS+1]);
 const references=[];
 for(const row of raw.slice(0,MAX_REFS)){
  const classified=classifyReference(row);
  if(!classified)continue;
  const ref={table:row.table_name,column:row.column_name,...classified,status:'not checked',counts:[]};
  references.push(ref);
  const ids=ref.target==='client'?scope.clients:scope.accounts;
  if(!ids.length){ref.status='no linked account identity';continue;}
  if(row.engine!=='InnoDB'){ref.status='non-transactional source';continue;}
  if(!Number(row.indexed)){ref.status='unindexed — manual inspection';continue;}
  if(!numTypes.has(row.data_type)&&!textTypes.has(row.data_type)){ref.status='unsupported reference type';continue;}
  if(clock()-start>=MAX_MS){ref.status='time limit — manual inspection';continue;}
  try{
   const table=name(row.table_name),column=name(row.column_name);
   const keys=textTypes.has(row.data_type)?ids.map(String):ids;
   const [counts]=await conn.query('SET STATEMENT max_statement_time=0.75 FOR SELECT '+column+' reference_id,COUNT(*) n FROM '+table+' WHERE '+column+' IN (?) GROUP BY '+column,[keys]);
   const seen=new Set();
   for(const count of counts){
    const referenceId=integer(count.reference_id),n=Number(count.n);
    if(!ids.includes(referenceId)||seen.has(referenceId)||!Number.isSafeInteger(n)||n<1)throw Error('Unexpected relationship count');
    seen.add(referenceId);ref.counts.push({id:referenceId,count:n});
   }
   ref.counts.sort((a,b)=>a.id-b.id);
   ref.status='counted';
  }catch(_){ref.counts=[];ref.status='unavailable — manual inspection';}
 }
 return {scope,references,truncated:raw.length>MAX_REFS,checked:references.filter(r=>r.status==='counted').length,
  outstanding:references.filter(r=>r.status!=='counted').length,executionAllowed:false,
  limitation:'Direct indexed identifiers only; phone, account-number, JSON, historical, indirect and semantic relationships still require verification. Reference counts can overlap and are not an execution approval.'};
}
module.exports={scopeFor,classifyReference,inspectPreservation,MAX_MEMBERS,MAX_REFS};
