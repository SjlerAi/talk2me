'use strict';

// Read-only, case-specific inventory for the temporary owner workspace.
// This is evidence collection, NOT a merge/restore executor or safety approval.
// Only metadata-discovered identifiers are used, and all record IDs originate
// in a freshly loaded canonical review case. No user-supplied SQL or identifiers.
const CLIENT_REFS=new Set(['client_id','crm_client_id','customer_id','related_client_id','linked_client_id','source_client_id','target_client_id','primary_client_id','duplicate_client_id','merged_client_id','matched_client_id','proposed_client_id','original_client_id','surviving_client_id','replacement_client_id','old_client_id','new_client_id']);
const ACCOUNT_REFS=new Set(['account_id','crm_account_id','customer_account_id','linked_account_id','source_account_id','target_account_id','matched_account_id','proposed_account_id','original_account_id','old_account_id','new_account_id']);
const MAX_MEMBERS=40,MAX_REFS=128,MAX_MS=4500,MAX_UNINDEXED_ROWS=500;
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
// A production-sized information_schema is substantially larger than the
// synthetic fixture. Discover metadata with separate schema-scoped reads,
// without correlated information_schema scans or an unbounded retry.
const MAX_METADATA_ROWS=8192,MAX_TABLES=512;
const priorityTables=new Set(['clients','customer_accounts','client_assignments','mobile_base_current','mobile_events','staff_tasks','inquiries','customer_followups','customer_callbacks','fixed_accounts','crm_master_services']);
class MetadataUnavailable extends Error {
 constructor(stage,reason){super('Preservation metadata unavailable');this.stage=stage;this.reason=reason;}
}
function safeMetadataReason(error){
 if(['ER_STATEMENT_TIMEOUT','ER_QUERY_TIMEOUT','ER_QUERY_INTERRUPTED','PROTOCOL_SEQUENCE_TIMEOUT'].includes(error?.code)||[1317,1969,3024].includes(error?.errno))return 'the bounded metadata query did not finish';
 if(['ER_TABLEACCESS_DENIED_ERROR','ER_COLUMNACCESS_DENIED_ERROR','ER_DBACCESS_DENIED_ERROR','ER_SPECIFIC_ACCESS_DENIED_ERROR'].includes(error?.code))return 'the database account cannot inspect the required metadata';
 if(['ER_PARSE_ERROR','ER_NOT_SUPPORTED_YET'].includes(error?.code))return 'the metadata query was not supported by this database';
 return 'the metadata query could not be completed';
}
function preservationProblem(error){
 return error instanceof MetadataUnavailable?
  'Relationship inventory unavailable at '+error.stage+': '+error.reason+'. No preservation or execution approval can be inferred.':
  'Relationship inventory unavailable. No preservation or execution approval can be inferred.';
}
async function discoverMetadata(conn,scope,{clock,start}){
 const query=async(stage,sql,args=[],limit=MAX_METADATA_ROWS)=>{
  if(clock()-start>=MAX_MS)throw new MetadataUnavailable(stage,'the inspection time limit was reached');
  let rows;
  try{[rows]=await conn.query('SET STATEMENT max_statement_time=1.5 FOR '+sql,args);}
  catch(error){throw new MetadataUnavailable(stage,safeMetadataReason(error));}
  if(!Array.isArray(rows))throw new MetadataUnavailable(stage,'the database returned an unexpected metadata result');
  if(rows.length>limit)throw new MetadataUnavailable(stage,'the bounded metadata inventory was exceeded');
  return rows;
 };
 const schemas=await query('database identity','SELECT DATABASE() schema_name',[],1);
 const schema=schemas[0]?.schema_name;
 if(typeof schema!=='string'||!schema||schema.length>64)throw new MetadataUnavailable('database identity','the current database could not be verified');
 const tables=await query('base tables',"SELECT TABLE_NAME table_name,ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME LIMIT ?",[schema,MAX_TABLES+1],MAX_TABLES);
 const tableMap=new Map(tables.map(t=>[t.table_name,t.engine]));
 const fkRows=await query('declared references',"SELECT TABLE_NAME table_name,COLUMN_NAME column_name,REFERENCED_TABLE_NAME fk_target FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=? AND REFERENCED_TABLE_SCHEMA=? AND REFERENCED_TABLE_NAME IN ('clients','customer_accounts') AND REFERENCED_COLUMN_NAME='id' ORDER BY TABLE_NAME,COLUMN_NAME,REFERENCED_TABLE_NAME LIMIT ?",[schema,schema,MAX_METADATA_ROWS+1]);
 const key=(t,c)=>JSON.stringify([t,c]),foreign=new Map();
 for(const r of fkRows){
  if(!tableMap.has(r.table_name))continue;
  const k=key(r.table_name,r.column_name);
  if(foreign.has(k)&&foreign.get(k)!==r.fk_target)throw new MetadataUnavailable('declared references','a column has conflicting declared targets');
  foreign.set(k,r.fk_target);
 }
 const fkTables=[...new Set(fkRows.filter(r=>tableMap.has(r.table_name)).map(r=>r.table_name))];
 const names=[...CLIENT_REFS,...ACCOUNT_REFS];
 const columns=await query('reference columns',"SELECT TABLE_NAME table_name,COLUMN_NAME column_name,DATA_TYPE data_type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND (COLUMN_NAME IN (?) OR (TABLE_NAME IN ('clients','customer_accounts') AND COLUMN_NAME='id')"+(fkTables.length?' OR TABLE_NAME IN (?)':'')+") ORDER BY TABLE_NAME,COLUMN_NAME LIMIT ?",[schema,names,...(fkTables.length?[fkTables]:[]),MAX_METADATA_ROWS+1]);
 const raw=columns.filter(r=>tableMap.has(r.table_name)).map(r=>({...r,engine:tableMap.get(r.table_name),fk_target:foreign.get(key(r.table_name,r.column_name))||null})).filter(r=>classifyReference(r));
 const found=new Set(raw.map(r=>key(r.table_name,r.column_name)));
 if(!found.has(key('clients','id'))||(scope.accounts.length&&!found.has(key('customer_accounts','id')))||[...foreign.keys()].some(k=>!found.has(k)))throw new MetadataUnavailable('reference columns','required primary or declared reference metadata is missing');
 const relevantTables=[...new Set(raw.map(r=>r.table_name))];
 const indexes=await query('reference indexes',"SELECT TABLE_NAME table_name,COLUMN_NAME column_name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (?) AND SEQ_IN_INDEX=1 ORDER BY TABLE_NAME,COLUMN_NAME,INDEX_NAME LIMIT ?",[schema,relevantTables,MAX_METADATA_ROWS+1]);
 const indexed=new Set(indexes.map(r=>key(r.table_name,r.column_name)));
 return raw.map(r=>({...r,indexed:indexed.has(key(r.table_name,r.column_name))?1:0})).sort((a,b)=>Number(priorityTables.has(b.table_name))-Number(priorityTables.has(a.table_name))||a.table_name.localeCompare(b.table_name)||a.column_name.localeCompare(b.column_name));
}
async function inspectPreservation(conn,item,{clock=Date.now}={}){
 const scope=scopeFor(item),start=clock();
 const raw=await discoverMetadata(conn,scope,{clock,start});
 const references=[];
 // Preserve the existing indexed-evidence priority and budget before adding
 // optional complete scans. Retain the same bounded metadata selection.
 const selected=raw.slice(0,MAX_REFS).sort((a,b)=>Number(b.indexed)-Number(a.indexed));
 for(const row of selected){
  const classified=classifyReference(row);
  if(!classified)continue;
  const ref={table:row.table_name,column:row.column_name,...classified,status:'not checked',counts:[]};
  references.push(ref);
  const ids=ref.target==='client'?scope.clients:scope.accounts;
  if(!ids.length){ref.status='no linked account identity';continue;}
  if(row.engine!=='InnoDB'){ref.status='non-transactional source';continue;}
  if(!numTypes.has(row.data_type)&&!textTypes.has(row.data_type)){ref.status='unsupported reference type';continue;}
  if(clock()-start>=MAX_MS){ref.status='time limit — manual inspection';continue;}
  try{
   const table=name(row.table_name),column=name(row.column_name);
   const keys=textTypes.has(row.data_type)?ids.map(String):ids;
   // LIMIT is inside the derived table, so the aggregate never examines more
   // than 501 source rows. A full sentinel row means the sample is incomplete:
   // discard every count, including apparent zeroes. The route already uses a
   // consistent read-only snapshot; neither this path nor the indexed one writes.
   if(!Number(row.indexed)){
    const selectors=keys.map((_,i)=>'COALESCE(SUM(CASE WHEN reference_value = ? THEN 1 ELSE 0 END),0) c'+i);
    const [rows]=await conn.query('SET STATEMENT max_statement_time=0.75 FOR SELECT COUNT(*) total_rows,'+selectors.join(',')+' FROM (SELECT '+column+' reference_value FROM '+table+' LIMIT '+(MAX_UNINDEXED_ROWS+1)+') bounded_reference',keys);
    if(!Array.isArray(rows)||rows.length!==1)throw Error('Unexpected bounded result');
    const result=rows[0],countValue=value=>{
     if(!['number','string'].includes(typeof value)||!/^\d+$/.test(String(value)))throw Error('Unexpected bounded count');
     const n=Number(value);if(!Number.isSafeInteger(n))throw Error('Unexpected bounded count');return n;
    };
    const total=countValue(result.total_rows);
    if(total>MAX_UNINDEXED_ROWS+1)throw Error('Unexpected bounded row total');
    if(total>MAX_UNINDEXED_ROWS){ref.status='unindexed — exceeds bounded scan limit';continue;}
    const counts=ids.map((id,i)=>({id,count:countValue(result['c'+i])}));
    if(counts.some(c=>c.count>total)||counts.reduce((sum,c)=>sum+c.count,0)>total)throw Error('Unexpected bounded relationship count');
    ref.counts=counts.filter(c=>c.count>0);
    ref.method='bounded complete scan';
    ref.status='counted';
    continue;
   }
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
  limitation:'Direct indexed identifiers and complete small-table scans (at most 500 rows per source) only; oversized, unavailable or incomplete scans never report partial counts. Phone, account-number, JSON, historical, indirect and semantic relationships still require verification. Reference counts can overlap and are not an execution approval.'};
}
module.exports={scopeFor,classifyReference,inspectPreservation,preservationProblem,MAX_MEMBERS,MAX_REFS};
