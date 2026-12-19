'use strict';
// Cellbase history inside the CRM.
// The import copies Gerda's Cellbase records (already copied to their own
// database on the same server) into the tk2m_cb_* tables and links Cellbase
// customers to CRM customer accounts. It only ever writes tk2m_cb_* tables and
// one audit_log row: no existing CRM client, account, line or assignment is
// changed. Running it again refreshes the copy and adds new records.
const crypto=require('node:crypto');

const SOURCE_RE=/^[a-z][a-z0-9_]{0,63}$/;
const LOCK='tk2m_cellbase_history_import';
const MAX_CANDIDATES=10;

function sourceSchema(){
 const value=String(process.env.CELLBASE_SOURCE_DB||'talk_cellbase').trim();
 if(!SOURCE_RE.test(value))throw Error('The Cellbase source database name is not valid.');
 return value;
}
const tick=name=>'`'+name+'`';
// Last nine digits of a South African number, so 082…, 2782… and +27 82… agree.
const phone9=col=>`CASE WHEN CHAR_LENGTH(REGEXP_REPLACE(COALESCE(${col},''),'[^0-9]',''))>=9 THEN RIGHT(REGEXP_REPLACE(${col},'[^0-9]',''),9) ELSE NULL END`;
function phone9Of(value){
 const digits=String(value==null?'':value).replace(/\D/g,'');
 return digits.length>=9?digits.slice(-9):null;
}

// target table, source table, primary key columns, [target column, source expression], stamped
const TABLES=[
 {target:'tk2m_cb_customers',source:'customers',key:['cellbase_id'],stamped:true,cols:[
  ['cellbase_id','cellbase_id'],['account_ref','account_id'],['name','name'],['surname','surname'],
  ['company_name','company_name'],['email','email'],['cell','cell'],
  ['phone9',phone9("COALESCE(NULLIF(cell_normalised,''),cell)")],['tel','tel'],['id_nr','id_nr'],
  ['date_of_birth','date_of_birth'],['handset_preference','handset_preference'],['source','source'],
  ['status','status'],['detail_text','detail_text'],['raw_json','raw_json']]},
 {target:'tk2m_cb_imeis',source:'imeis',key:['cellbase_id'],stamped:true,cols:[
  ['cellbase_id','cellbase_id'],['imei','imei'],['is_imei','is_imei'],['sale_date','sale_date'],
  ['invoice_nr','invoice_nr'],['device_description','device_description'],['price','price'],
  ['allocated_to','allocated_to'],['msisdn','msisdn'],
  ['phone9',phone9("COALESCE(NULLIF(msisdn_normalised,''),msisdn)")],['customer_name','customer_name'],
  ['deal_sheet_number','deal_sheet_number'],['claim_status','claim_status'],['stock_code','stock_code'],
  ['activation_date','activation_date'],['upgrade_contract','upgrade_contract'],
  ['account_number_ref','account_number_id'],['raw_json','raw_json'],['edit_json','edit_json']]},
 {target:'tk2m_cb_repairs',source:'repairs',key:['cellbase_id'],stamped:true,cols:[
  ['cellbase_id','cellbase_id'],['cb_customer_id','customer_id'],['customer_name','customer_name'],
  ['phone','phone'],['imei','imei'],['cell_nr','cell_nr'],['contact_nr','contact_nr'],
  ['phone9',phone9("COALESCE(NULLIF(cell_normalised,''),cell_nr)")],['allocated_to','allocated_to'],
  ['loan_device','loan_device'],['fault_description','fault_description'],['ticket_status','ticket_status'],
  ['date_booked','date_booked'],['detail_text','detail_text'],['raw_json','raw_json']]},
 {target:'tk2m_cb_orders',source:'orders',key:['cellbase_id'],stamped:true,cols:[
  ['cellbase_id','cellbase_id'],['cb_customer_id','customer_id'],['customer_name','customer_name'],
  ['product_code','product_code'],['device_description','device_description'],['cell_nr','cell_nr'],
  ['phone9',phone9("COALESCE(NULLIF(cell_normalised,''),cell_nr)")],['note','note'],['status','status'],
  ['placed_by','placed_by'],['ordered_at','created_at'],['raw_json','raw_json']]},
 {target:'tk2m_cb_invoices',source:'invoices',key:['cellbase_id'],stamped:true,cols:[
  ['cellbase_id','cellbase_id'],['invoice_nr','invoice_nr'],['invoice_date','invoice_date'],
  ['total_excl','total_excl'],['line_count','line_count'],['status','status'],['created_on','created_at'],
  ['detail_text','detail_text'],['raw_json','raw_json']]},
 {target:'tk2m_cb_invoice_lines',source:'invoice_lines',key:['invoice_id','line_no'],stamped:false,cols:[
  ['invoice_id','invoice_id'],['line_no','line_no'],['device_description','device_description'],
  ['product_code','product_code'],['imei_serial','imei_serial'],['is_imei','is_imei'],['price','price']]},
 {target:'tk2m_cb_devices',source:'devices',key:['row_no'],stamped:false,cols:[
  ['row_no','row_no'],['product_code','product_code'],['bar_code','bar_code'],['manufacturer','manufacturer'],
  ['model','model'],['status','status'],['cost_excl','cost_excl'],['cost_incl','cost_incl'],
  ['rsp_excl','rsp_excl'],['rsp_incl','rsp_incl'],['created_on','created_at'],['raw_json','raw_json']]},
 {target:'tk2m_cb_claims',source:'unresolved_claims',key:['cellbase_id'],stamped:false,cols:[
  ['cellbase_id','cellbase_id'],['imei','imei'],['customer','customer'],['phone','phone'],
  ['phone9',phone9('phone')],['deal_sheet','deal_sheet'],['activation','activation'],['reason','reason'],
  ['claimed_at','created_at'],['raw_json','raw_json']]}
];

function copySql(spec,schema){
 const targetCols=spec.cols.map(c=>c[0]).concat(['import_run_id'],spec.stamped?['imported_at']:[]);
 const exprs=spec.cols.map(c=>c[1]).concat(['?'],spec.stamped?['?']:[]);
 const updates=targetCols.filter(c=>!spec.key.includes(c)).map(c=>`${tick(c)}=VALUES(${tick(c)})`);
 return `INSERT INTO ${tick(spec.target)} (${targetCols.map(tick).join(',')}) SELECT ${exprs.join(',')} FROM ${tick(schema)}.${tick(spec.source)} ON DUPLICATE KEY UPDATE ${updates.join(',')}`;
}

async function sourceCounts(conn,schema){
 const out={};
 for(const spec of TABLES){
  const [[row]]=await conn.query(`SELECT COUNT(*) n FROM ${tick(schema)}.${tick(spec.source)}`);
  out[spec.target]=Number(row.n);
 }
 return out;
}
async function targetCounts(conn){
 const out={};
 for(const spec of TABLES){
  const [[row]]=await conn.query(`SELECT COUNT(*) n FROM ${tick(spec.target)}`);
  out[spec.target]=Number(row.n);
 }
 return out;
}
function fingerprint(schema,counts){
 return crypto.createHash('sha256').update(JSON.stringify({schema,counts})).digest('hex');
}

const lettersOnly=v=>String(v==null?'':v).toLowerCase().normalize('NFKD').replace(/[^a-z]/g,'');
const nameWords=v=>String(v==null?'':v).toLowerCase().normalize('NFKD').split(/[^a-z]+/).filter(w=>w.length>=3);
function namesAgree(customer,client){
 const surname=lettersOnly(customer.surname);
 const company=lettersOnly(customer.company_name);
 const words=new Set([...nameWords(client.surname),...nameWords(client.client_name),...nameWords(client.company_name)]);
 if(surname.length>=3&&(lettersOnly(client.surname)===surname||words.has(surname)))return true;
 if(company.length>=4&&(lettersOnly(client.company_name)===company||lettersOnly(client.client_name)===company))return true;
 return false;
}

// Pure matching rules, kept separate so they can be tested without a database.
// imeiAccounts: phone9 -> Set of CRM account ids whose mobile events carry an
// IMEI that Cellbase sold on that same number. Same number plus same device on
// one account is a definite match even when the name is spelled differently.
function planLinks(customers,clients,existing,imeiAccounts=new Map()){
 const byPhone=new Map(),byId=new Map();
 for(const c of clients){
  const p=phone9Of(c.cell_number_normalised||c.cell_number);
  if(p&&c.account_id!=null){if(!byPhone.has(p))byPhone.set(p,[]);byPhone.get(p).push(c);}
  const idn=String(c.id_number||'').replace(/\D/g,'');
  if(idn.length===13&&c.account_id!=null){if(!byId.has(idn))byId.set(idn,[]);byId.get(idn).push(c);}
 }
 const accounts=rows=>[...new Set(rows.map(r=>Number(r.account_id)))].sort((a,b)=>a-b);
 const decided=new Set(existing.filter(l=>['confirmed','rejected'].includes(l.match_state)).map(l=>Number(l.cb_customer_id)));
 const upserts=[],clear=[];
 // Exactly one IMEI-confirmed account, and it must be one the number already
 // points to; anything else stays for a person to check.
 const imeiAccount=(p,candidates)=>{
  const set=p?imeiAccounts.get(p):null;
  if(!set||set.size!==1)return null;
  const only=[...set][0];
  return candidates.includes(only)?only:null;
 };
 const firstClient=(rows,account)=>Number(rows.filter(r=>Number(r.account_id)===account).sort((a,b)=>a.id-b.id)[0].id);
 for(const cust of customers){
  const id=Number(cust.cellbase_id);
  if(decided.has(id))continue;
  const idn=String(cust.id_nr||'').replace(/\D/g,'');
  const idRows=idn.length===13?(byId.get(idn)||[]):[];
  const phoneRows=cust.phone9?(byPhone.get(cust.phone9)||[]):[];
  const idAccounts=accounts(idRows),phoneAccounts=accounts(phoneRows);
  let link=null;
  if(idAccounts.length===1){
   const client=idRows.slice().sort((a,b)=>a.id-b.id)[0];
   link={method:'id_number',state:'auto',account:idAccounts[0],client:Number(client.id),candidates:idAccounts};
  }else if(phoneAccounts.length===1){
   const sorted=phoneRows.slice().sort((a,b)=>a.id-b.id);
   const agreeing=sorted.find(r=>namesAgree(cust,r));
   const imei=imeiAccount(cust.phone9,phoneAccounts);
   link=agreeing
    ?{method:'phone_surname',state:'auto',account:phoneAccounts[0],client:Number(agreeing.id),candidates:phoneAccounts}
    :imei!==null
     ?{method:'phone_imei',state:'auto',account:imei,client:firstClient(phoneRows,imei),candidates:phoneAccounts}
     :{method:'phone_name_differs',state:'review',account:null,client:null,candidates:phoneAccounts};
  }else if(idAccounts.length>1||phoneAccounts.length>1){
   const all=[...new Set([...idAccounts,...phoneAccounts])].sort((a,b)=>a-b);
   const imei=idAccounts.length>1?null:imeiAccount(cust.phone9,phoneAccounts);
   link=imei!==null
    ?{method:'phone_imei',state:'auto',account:imei,client:firstClient(phoneRows,imei),candidates:all}
    :{method:idAccounts.length>1?'id_multiple':'phone_multiple',state:'review',account:null,client:null,candidates:all};
  }
  if(link)upserts.push({cb_customer_id:id,...link,candidates:link.candidates.slice(0,MAX_CANDIDATES),candidate_count:link.candidates.length});
  else clear.push(id);
 }
 return {upserts,clear};
}

// The CRM login normally has no access to the Cellbase copy: the guarded
// release refuses any neighbouring database grant. Access is switched on only
// while an Owner runs the import. Without it the page still shows the CRM
// copy, the last runs and the review queue; it never widens access itself.
const SOURCE_UNAVAILABLE=new Set(['ER_TABLEACCESS_DENIED_ERROR','ER_DBACCESS_DENIED_ERROR','ER_BAD_DB_ERROR','ER_NO_SUCH_TABLE']);
async function preview(db){
 const schema=sourceSchema();
 const conn=await db.getConnection();
 try{
  let source=null;
  try{source=await sourceCounts(conn,schema);}
  catch(error){if(!SOURCE_UNAVAILABLE.has(error&&error.code))throw error;}
  const target=await targetCounts(conn);
  const [states]=await conn.query('SELECT match_state,COUNT(*) n FROM tk2m_cb_customer_links GROUP BY match_state');
  const [runs]=await conn.query('SELECT id,started_by,started_at,finished_at,status,counts_json FROM tk2m_cb_import_runs ORDER BY id DESC LIMIT 5');
  let lastCounts=null;
  const [[done]]=await conn.query("SELECT counts_json FROM tk2m_cb_import_runs WHERE status='completed' AND source_schema<>'crm-copy' ORDER BY id DESC LIMIT 1");
  if(done&&done.counts_json){try{lastCounts=JSON.parse(done.counts_json);}catch(_){lastCounts=null;}}
  return {schema,source,sourceAvailable:source!==null,target,lastCounts,
   links:Object.fromEntries(states.map(r=>[r.match_state,Number(r.n)])),runs,
   fingerprint:source===null?'':fingerprint(schema,source)};
 }finally{conn.release();}
}

const imeiKey=v=>{const d=String(v==null?'':v).replace(/\D/g,'');return d.length>=14&&d.length<=17?d:null;};
async function imeiEvidence(conn){
 let events=[];
 try{
  [events]=await conn.query("SELECT imei,account_id FROM mobile_events WHERE imei IS NOT NULL AND imei<>'' AND account_id IS NOT NULL");
 }catch(error){if(error&&error.code==='ER_NO_SUCH_TABLE')return new Map();throw error;}
 const byImei=new Map();
 for(const e of events){const k=imeiKey(e.imei);if(!k)continue;if(!byImei.has(k))byImei.set(k,new Set());byImei.get(k).add(Number(e.account_id));}
 const out=new Map();
 if(!byImei.size)return out;
 const [sold]=await conn.query('SELECT imei,phone9 FROM tk2m_cb_imeis WHERE phone9 IS NOT NULL');
 for(const r of sold){
  const k=imeiKey(r.imei);if(!k||!byImei.has(k))continue;
  if(!out.has(r.phone9))out.set(r.phone9,new Set());
  for(const a of byImei.get(k))out.get(r.phone9).add(a);
 }
 return out;
}
// Plans and writes customer links from the CRM copy only. Confirmed and
// rejected decisions are never touched; nothing outside tk2m_cb_customer_links changes.
async function writeLinks(conn,runId,now){
 const [customers]=await conn.query('SELECT cellbase_id,name,surname,company_name,phone9,id_nr FROM tk2m_cb_customers');
 const [clients]=await conn.query('SELECT id,account_id,id_number,first_name,surname,client_name,company_name,cell_number,cell_number_normalised FROM clients');
 const [existing]=await conn.query('SELECT cb_customer_id,match_state FROM tk2m_cb_customer_links');
 const plan=planLinks(customers,clients,existing,await imeiEvidence(conn));
 for(const l of plan.upserts){
  await conn.query(`INSERT INTO tk2m_cb_customer_links(cb_customer_id,account_id,client_id,match_method,match_state,candidate_count,candidates_json,import_run_id,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE account_id=VALUES(account_id),client_id=VALUES(client_id),match_method=VALUES(match_method),
   match_state=VALUES(match_state),candidate_count=VALUES(candidate_count),candidates_json=VALUES(candidates_json),import_run_id=VALUES(import_run_id),updated_at=VALUES(updated_at)`,
   [l.cb_customer_id,l.account,l.client,l.method,l.state,l.candidate_count,JSON.stringify(l.candidates),runId,now,now]);
 }
 if(plan.clear.length){
  for(let i=0;i<plan.clear.length;i+=500)
   await conn.query("DELETE FROM tk2m_cb_customer_links WHERE match_state IN ('auto','review') AND cb_customer_id IN (?)",[plan.clear.slice(i,i+500)]);
 }
}

// Owner-only: re-check the matches from the CRM copy (no Cellbase access
// needed), e.g. after new CRM lines or IMEIs arrive. Recorded as its own run.
async function refreshLinks(db,{actor,ip='',userAgent=''}){
 if(!actor||actor.role!=='owner')throw Error('Only an Owner can re-check the matches.');
 const conn=await db.getConnection();
 let locked=false;
 try{
  const [[lock]]=await conn.query('SELECT GET_LOCK(?,0) ok',[LOCK]);
  if(Number(lock.ok)!==1)throw Error('A Cellbase import is already running. Wait for it to finish.');
  locked=true;
  const [[prior]]=await conn.query("SELECT COUNT(*) n FROM tk2m_cb_import_runs WHERE status='completed'");
  if(!Number(prior.n))throw Error('Run the Cellbase import first.');
  const [beforeStates]=await conn.query('SELECT match_state,COUNT(*) n FROM tk2m_cb_customer_links GROUP BY match_state');
  const beforeLinks=Object.fromEntries(beforeStates.map(r=>[r.match_state,Number(r.n)]));
  const now=new Date();
  await conn.beginTransaction();
  try{
   const [run]=await conn.query('INSERT INTO tk2m_cb_import_runs(started_by,started_at,source_schema,source_fingerprint,status) VALUES(?,?,?,?,?)',
    [actor.id,now,'crm-copy','relink','running']);
   const runId=run.insertId;
   await writeLinks(conn,runId,now);
   const [states]=await conn.query('SELECT match_state,COUNT(*) n FROM tk2m_cb_customer_links GROUP BY match_state');
   const links=Object.fromEntries(states.map(r=>[r.match_state,Number(r.n)]));
   const counts={relink:true,beforeLinks,links};
   await conn.query("UPDATE tk2m_cb_import_runs SET status='completed',finished_at=?,counts_json=? WHERE id=?",[new Date(),JSON.stringify(counts),runId]);
   await conn.query('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
    [actor.id,'cellbase_links_refresh','tk2m_cb_import_runs',runId,'Re-checked Cellbase customer links from the CRM copy. No existing CRM record was changed.',
     JSON.stringify(beforeLinks),JSON.stringify(links),String(ip).slice(0,64),String(userAgent).slice(0,255)]);
   await conn.commit();
   return {runId,beforeLinks,links};
  }catch(error){
   await conn.rollback().catch(()=>{});
   throw error;
  }
 }finally{
  if(locked)await conn.query('SELECT RELEASE_LOCK(?)',[LOCK]).catch(()=>{});
  conn.release();
 }
}

async function runImport(db,{actor,expectedFingerprint,ip='',userAgent=''}){
 if(!actor||actor.role!=='owner')throw Error('Only an Owner can run the Cellbase import.');
 const schema=sourceSchema();
 const conn=await db.getConnection();
 let locked=false;
 try{
  const [[lock]]=await conn.query('SELECT GET_LOCK(?,0) ok',[LOCK]);
  if(Number(lock.ok)!==1)throw Error('A Cellbase import is already running. Wait for it to finish.');
  locked=true;
  const source=await sourceCounts(conn,schema);
  if(fingerprint(schema,source)!==String(expectedFingerprint||''))
   throw Error('Cellbase changed since you opened this page. Reload it, check the counts and try again.');
  const before=await targetCounts(conn);
  const now=new Date();
  await conn.beginTransaction();
  try{
   const [run]=await conn.query('INSERT INTO tk2m_cb_import_runs(started_by,started_at,source_schema,source_fingerprint,status) VALUES(?,?,?,?,?)',
    [actor.id,now,schema,fingerprint(schema,source),'running']);
   const runId=run.insertId;
   for(const spec of TABLES){
    const params=spec.stamped?[runId,now]:[runId];
    await conn.query(copySql(spec,schema),params);
   }
   await writeLinks(conn,runId,now);
   const after=await targetCounts(conn);
   for(const spec of TABLES){
    if(after[spec.target]<source[spec.target])throw Error('Readback failed for '+spec.target+': fewer rows than Cellbase.');
   }
   const [states]=await conn.query('SELECT match_state,COUNT(*) n FROM tk2m_cb_customer_links GROUP BY match_state');
   const links=Object.fromEntries(states.map(r=>[r.match_state,Number(r.n)]));
   const counts={source,before,after,links};
   await conn.query("UPDATE tk2m_cb_import_runs SET status='completed',finished_at=?,counts_json=? WHERE id=?",[new Date(),JSON.stringify(counts),runId]);
   await conn.query('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
    [actor.id,'cellbase_history_import','tk2m_cb_import_runs',runId,'Imported Cellbase history into the CRM and refreshed customer links. No existing CRM record was changed.',
     JSON.stringify(before),JSON.stringify({after,links}),String(ip).slice(0,64),String(userAgent).slice(0,255)]);
   await conn.commit();
   return {runId,...counts};
  }catch(error){
   await conn.rollback().catch(()=>{});
   throw error;
  }
 }finally{
  if(locked)await conn.query('SELECT RELEASE_LOCK(?)',[LOCK]).catch(()=>{});
  conn.release();
 }
}

const like=v=>'%'+String(v).replace(/[\\%_]/g,m=>'\\'+m)+'%';
const LIMIT=50;

async function linkedAccounts(db,customerIds){
 if(!customerIds.length)return new Map();
 const [rows]=await db.query(`SELECT l.cb_customer_id,l.match_state,l.match_method,l.account_id,l.client_id,
   ca.account_number,ca.display_name,c.client_name
  FROM tk2m_cb_customer_links l
  LEFT JOIN customer_accounts ca ON ca.id=l.account_id
  LEFT JOIN clients c ON c.id=l.client_id
  WHERE l.cb_customer_id IN (?)`,[customerIds]);
 return new Map(rows.map(r=>[Number(r.cb_customer_id),r]));
}

async function search(db,query){
 const q=String(query||'').trim().slice(0,80);
 const empty={q,customers:[],imeis:[],repairs:[],orders:[],claims:[],invoices:[]};
 if(q.length<3)return empty;
 const digits=q.replace(/\D/g,'');
 const result={...empty};
 if(/^\d{14,17}$/.test(q)){
  [result.imeis]=await db.query('SELECT * FROM tk2m_cb_imeis WHERE imei=? ORDER BY sale_date DESC LIMIT ?',[q,LIMIT]);
  [result.repairs]=await db.query('SELECT * FROM tk2m_cb_repairs WHERE imei=? ORDER BY date_booked DESC LIMIT ?',[q,LIMIT]);
  [result.claims]=await db.query('SELECT * FROM tk2m_cb_claims WHERE imei=? LIMIT ?',[q,LIMIT]);
  [result.invoices]=await db.query(`SELECT i.*,l.line_no,l.device_description line_description,l.price line_price FROM tk2m_cb_invoice_lines l
    JOIN tk2m_cb_invoices i ON i.cellbase_id=l.invoice_id WHERE l.imei_serial=? LIMIT ?`,[q,LIMIT]);
 }else if(/^[\d\s+()-]{9,16}$/.test(q)&&digits.length>=9&&digits.length<=12){
  const p=digits.slice(-9);
  [result.customers]=await db.query('SELECT * FROM tk2m_cb_customers WHERE phone9=? LIMIT ?',[p,LIMIT]);
  [result.imeis]=await db.query('SELECT * FROM tk2m_cb_imeis WHERE phone9=? ORDER BY sale_date DESC LIMIT ?',[p,LIMIT]);
  [result.repairs]=await db.query('SELECT * FROM tk2m_cb_repairs WHERE phone9=? ORDER BY date_booked DESC LIMIT ?',[p,LIMIT]);
  [result.orders]=await db.query('SELECT * FROM tk2m_cb_orders WHERE phone9=? ORDER BY ordered_at DESC LIMIT ?',[p,LIMIT]);
  [result.claims]=await db.query('SELECT * FROM tk2m_cb_claims WHERE phone9=? LIMIT ?',[p,LIMIT]);
 }else{
  const pattern=like(q);
  [result.customers]=await db.query(`SELECT * FROM tk2m_cb_customers WHERE CONCAT_WS(' ',name,surname) LIKE ? OR company_name LIKE ? OR email LIKE ? OR id_nr=?
    ORDER BY surname,name LIMIT ?`,[pattern,pattern,pattern,q,LIMIT]);
  [result.imeis]=await db.query('SELECT * FROM tk2m_cb_imeis WHERE customer_name LIKE ? OR invoice_nr=? OR deal_sheet_number=? ORDER BY sale_date DESC LIMIT ?',[pattern,q,q,LIMIT]);
  [result.invoices]=await db.query('SELECT * FROM tk2m_cb_invoices WHERE invoice_nr=? LIMIT ?',[q,LIMIT]);
  [result.repairs]=await db.query('SELECT * FROM tk2m_cb_repairs WHERE customer_name LIKE ? ORDER BY date_booked DESC LIMIT ?',[pattern,LIMIT]);
  [result.orders]=await db.query('SELECT * FROM tk2m_cb_orders WHERE customer_name LIKE ? ORDER BY ordered_at DESC LIMIT ?',[pattern,LIMIT]);
 }
 const links=await linkedAccounts(db,result.customers.map(c=>Number(c.cellbase_id)));
 result.customers=result.customers.map(c=>({...c,link:links.get(Number(c.cellbase_id))||null}));
 return result;
}

async function customerHistory(db,cellbaseId){
 const id=Number(cellbaseId);
 if(!Number.isSafeInteger(id)||id<1)return null;
 const [[customer]]=await db.query('SELECT * FROM tk2m_cb_customers WHERE cellbase_id=?',[id]);
 if(!customer)return null;
 const link=(await linkedAccounts(db,[id])).get(id)||null;
 const p=customer.phone9;
 const [imeis]=p?await db.query('SELECT * FROM tk2m_cb_imeis WHERE phone9=? ORDER BY sale_date DESC LIMIT 500',[p]):[[]];
 const [repairs]=await db.query('SELECT * FROM tk2m_cb_repairs WHERE cb_customer_id=? OR (? IS NOT NULL AND phone9=?) ORDER BY date_booked DESC LIMIT 500',[id,p,p]);
 const [orders]=await db.query('SELECT * FROM tk2m_cb_orders WHERE cb_customer_id=? OR (? IS NOT NULL AND phone9=?) ORDER BY ordered_at DESC LIMIT 500',[id,p,p]);
 const imeiList=[...new Set(imeis.map(r=>r.imei).filter(Boolean))];
 const [claims]=await db.query('SELECT * FROM tk2m_cb_claims WHERE (? IS NOT NULL AND phone9=?)'+(imeiList.length?' OR imei IN (?)':'')+' LIMIT 200',
  imeiList.length?[p,p,imeiList]:[p,p]);
 return {customer,link,imeis,repairs,orders,claims};
}

// Everything Cellbase knows about one CRM customer account, from confirmed or
// automatic links and from the phone numbers of the account's own lines.
async function accountHistory(db,clientId){
 const id=Number(clientId);
 if(!Number.isSafeInteger(id)||id<1)return null;
 const [[client]]=await db.query('SELECT id,account_id,client_name,cell_number,cell_number_normalised FROM clients WHERE id=?',[id]);
 if(!client)return null;
 const [lines]=client.account_id==null?[[client]]:await db.query('SELECT id,client_name,cell_number,cell_number_normalised FROM clients WHERE account_id=?',[client.account_id]);
 const phones=[...new Set(lines.map(l=>phone9Of(l.cell_number_normalised||l.cell_number)).filter(Boolean))];
 const [linked]=client.account_id==null?[[]]:await db.query("SELECT cb_customer_id FROM tk2m_cb_customer_links WHERE account_id=? AND match_state IN ('auto','confirmed')",[client.account_id]);
 const ids=linked.map(r=>Number(r.cb_customer_id));
 const where=[],params=[];
 if(ids.length){where.push('cellbase_id IN (?)');params.push(ids);}
 if(phones.length){where.push('phone9 IN (?)');params.push(phones);}
 if(!where.length)return {client,lines,customers:[],imeis:[],repairs:[],orders:[],claims:[]};
 const [customers]=await db.query('SELECT * FROM tk2m_cb_customers WHERE '+where.join(' OR ')+' LIMIT 200',params);
 const custIds=[...new Set([...ids,...customers.map(c=>Number(c.cellbase_id))])];
 const byCustomer=(table,order)=>{
  const w=[],pr=[];
  if(custIds.length){w.push('cb_customer_id IN (?)');pr.push(custIds);}
  if(phones.length){w.push('phone9 IN (?)');pr.push(phones);}
  return db.query(`SELECT * FROM ${table} WHERE ${w.join(' OR ')} ORDER BY ${order} DESC LIMIT 500`,pr);
 };
 const [imeis]=phones.length?await db.query('SELECT * FROM tk2m_cb_imeis WHERE phone9 IN (?) ORDER BY sale_date DESC LIMIT 500',[phones]):[[]];
 const [repairs]=await byCustomer('tk2m_cb_repairs','date_booked');
 const [orders]=await byCustomer('tk2m_cb_orders','ordered_at');
 const [claims]=phones.length?await db.query('SELECT * FROM tk2m_cb_claims WHERE phone9 IN (?) LIMIT 200',[phones]):[[]];
 return {client,lines,customers,imeis,repairs,orders,claims};
}

async function reviewQueue(db,limit=100){
 const [rows]=await db.query(`SELECT l.*,c.name,c.surname,c.company_name,c.cell,c.id_nr FROM tk2m_cb_customer_links l
   JOIN tk2m_cb_customers c ON c.cellbase_id=l.cb_customer_id WHERE l.match_state='review' ORDER BY l.candidate_count,c.surname,c.name LIMIT ?`,[Math.min(Number(limit)||100,500)]);
 const accountIds=[...new Set(rows.flatMap(r=>{try{return JSON.parse(r.candidates_json||'[]');}catch{return [];}}).map(Number))];
 const accounts=new Map();
 if(accountIds.length){
  const [acc]=await db.query(`SELECT ca.id,ca.account_number,ca.display_name,
     (SELECT GROUP_CONCAT(DISTINCT cl.client_name ORDER BY cl.id SEPARATOR ', ') FROM clients cl WHERE cl.account_id=ca.id) names
    FROM customer_accounts ca WHERE ca.id IN (?)`,[accountIds]);
  for(const a of acc)accounts.set(Number(a.id),a);
 }
 const [[{total}]]=await db.query("SELECT COUNT(*) total FROM tk2m_cb_customer_links WHERE match_state='review'");
 return {total:Number(total),rows:rows.map(r=>{
  let cands=[];try{cands=JSON.parse(r.candidates_json||'[]');}catch{}
  return {...r,candidates:cands.map(Number).map(id=>accounts.get(id)||{id,account_number:'',display_name:'(account not found)',names:''})};
 })};
}

async function decide(db,{actor,linkId,action,accountId,note,ip='',userAgent=''}){
 if(!actor||!['owner','manager'].includes(actor.role))throw Error('Only an Owner or manager can decide Cellbase links.');
 const id=Number(linkId);
 if(!Number.isSafeInteger(id)||id<1)throw Error('Unknown link.');
 if(!['confirm','reject'].includes(action))throw Error('Choose confirm or reject.');
 const text=String(note||'').trim().slice(0,500);
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const [[link]]=await conn.query('SELECT * FROM tk2m_cb_customer_links WHERE id=? FOR UPDATE',[id]);
  if(!link){throw Error('Unknown link.');}
  if(link.match_state!=='review')throw Error('This match was already decided. Reload the page.');
  let candidates=[];try{candidates=JSON.parse(link.candidates_json||'[]').map(Number);}catch{}
  let account=null,client=null;
  if(action==='confirm'){
   account=Number(accountId);
   if(!candidates.includes(account))throw Error('Choose one of the suggested CRM accounts.');
   const [[row]]=await conn.query('SELECT MIN(id) id FROM clients WHERE account_id=?',[account]);
   client=row&&row.id!=null?Number(row.id):null;
  }
  const state=action==='confirm'?'confirmed':'rejected';
  const now=new Date();
  await conn.query('UPDATE tk2m_cb_customer_links SET match_state=?,account_id=?,client_id=?,decided_by=?,decided_at=?,decision_note=?,updated_at=? WHERE id=?',
   [state,account,client,actor.id,now,text||null,now,id]);
  await conn.query('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
   [actor.id,'cellbase_link_'+state,'tk2m_cb_customer_links',id,
    state==='confirmed'?'Linked a Cellbase customer to a CRM account.':'Kept a Cellbase customer as history only.',
    JSON.stringify({match_state:link.match_state,candidates}),JSON.stringify({match_state:state,account_id:account,client_id:client,note:text||null}),
    String(ip).slice(0,64),String(userAgent).slice(0,255)]);
  await conn.commit();
  return {id,state,account,client};
 }catch(error){
  await conn.rollback().catch(()=>{});
  throw error;
 }finally{conn.release();}
}

module.exports={TABLES,sourceSchema,phone9Of,namesAgree,planLinks,copySql,preview,runImport,refreshLinks,search,customerHistory,accountHistory,reviewQueue,decide};
