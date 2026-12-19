'use strict';
// Repairs: book a phone in, send it to a repairer, take it back and hand it to
// the customer. Same flow as Cellbase: Booked In -> Sent Away -> Received ->
// Completed -> Collected, with notes and a full history on every repair.
// Only the tk2m_repair* and tk2m_loan_devices tables are written here; CRM
// customers and the imported Cellbase repairs are read, never changed.
// Old Cellbase repairs show in the same list (marked Cellbase). One that is
// still open can be continued here: it is copied into a CRM repair once, and
// tk2m_repair_cellbase_links keeps the two together.

const STATUSES=Object.freeze(['booked_in','sent_away','received','completed','collected']);
const STATUS_LABELS=Object.freeze({booked_in:'Booked In',sent_away:'Sent Away',received:'Received',completed:'Completed',collected:'Collected'});
const PAGE_SIZE=25;

class RepairError extends Error{
 constructor(message,status=400){super(message);this.status=status;}
}

function text(value,max){
 const v=String(value==null?'':value).replace(/\s+/g,' ').trim();
 if(v.length>max)throw new RepairError('One of the fields is too long.');
 return v;
}
function longText(value,max){
 const v=String(value==null?'':value).replace(/\r\n/g,'\n').trim();
 if(v.length>max)throw new RepairError('The description is too long.');
 return v;
}
function phone9Of(value){
 const digits=String(value||'').replace(/[^0-9]/g,'');
 return digits.length>=9?digits.slice(-9):null;
}
function positiveId(value){
 const n=Number(value);
 return Number.isSafeInteger(n)&&n>0?n:null;
}
function now(){return new Date();}

async function suppliers(db,{activeOnly=true}={}){
 const [rows]=await db.query('SELECT id,name,is_active FROM tk2m_repair_suppliers'+(activeOnly?' WHERE is_active=1':'')+' ORDER BY name');
 return rows;
}

// Loan phones with the repair they are out on (a repair that is not yet collected).
async function loanDevices(db,{activeOnly=true}={}){
 const [rows]=await db.query(`SELECT d.id,d.phone,d.imei,d.is_active,
   (SELECT r.id FROM tk2m_repairs r WHERE r.loan_device_id=d.id AND r.status<>'collected' ORDER BY r.id DESC LIMIT 1) out_on_repair,
   (SELECT r.customer_name FROM tk2m_repairs r WHERE r.loan_device_id=d.id AND r.status<>'collected' ORDER BY r.id DESC LIMIT 1) out_with
  FROM tk2m_loan_devices d${activeOnly?' WHERE d.is_active=1':''} ORDER BY d.phone,d.id`);
 return rows;
}

// Cellbase stores the status as text; map it onto the CRM statuses.
const CB_STATUS_SQL=`CASE LOWER(REPLACE(TRIM(COALESCE(cb.ticket_status,'')),' ',''))
  WHEN 'bookedin' THEN 'booked_in' WHEN 'booked' THEN 'booked_in'
  WHEN 'sentaway' THEN 'sent_away' WHEN 'sent' THEN 'sent_away'
  WHEN 'received' THEN 'received'
  WHEN 'completed' THEN 'completed' WHEN 'complete' THEN 'completed'
  WHEN 'collected' THEN 'collected' ELSE 'other' END`;
// Open Cellbase repairs that can be continued here in one go (the phone is not back yet).
const CB_BULK_STATUSES=Object.freeze(['booked_in','sent_away','received']);
// Any Cellbase repair that is not collected can be continued one at a time.
const CB_CONTINUE_STATUSES=Object.freeze(['booked_in','sent_away','received','completed']);
function cbStatusOf(text){
 const k=String(text||'').toLowerCase().replace(/\s+/g,'');
 return {bookedin:'booked_in',booked:'booked_in',sentaway:'sent_away',sent:'sent_away',received:'received',
  completed:'completed',complete:'completed',collected:'collected'}[k]||'other';
}

// Both sources as one list: CRM repairs, and Cellbase repairs not yet continued here.
function unionSql(withCellbase){
 const c=(e)=>`CONVERT(${e} USING utf8mb4) COLLATE utf8mb4_unicode_ci`;
 const crm=`SELECT ${c("'crm'")} src,r.id id,${c('r.customer_name')} customer_name,${c('r.phone')} phone,${c('r.imei')} imei,
   ${c('r.cell_nr')} cell_nr,r.phone9 phone9,${c('r.status')} status,NULL cb_status_text,r.booked_at booked_at,
   ${c('s.name')} supplier_name,${c('d.phone')} loan_phone,${c('r.fault_description')} fault_description
  FROM tk2m_repairs r LEFT JOIN tk2m_repair_suppliers s ON s.id=r.supplier_id LEFT JOIN tk2m_loan_devices d ON d.id=r.loan_device_id`;
 if(!withCellbase)return crm;
 const cb=`SELECT ${c("'cellbase'")} src,cb.cellbase_id id,${c("COALESCE(cb.customer_name,'')")},${c('cb.phone')},${c('cb.imei')},
   ${c('cb.cell_nr')},cb.phone9,${c(CB_STATUS_SQL)},${c('cb.ticket_status')},cb.date_booked,
   ${c('cb.allocated_to')},${c('cb.loan_device')},${c('cb.fault_description')}
  FROM tk2m_cb_repairs cb WHERE NOT EXISTS (SELECT 1 FROM tk2m_repair_cellbase_links l WHERE l.cb_repair_id=cb.cellbase_id)`;
 return crm+' UNION ALL '+cb;
}
// Fall back to CRM repairs alone where the Cellbase tables are not there.
async function withSources(db,work){
 try{return await work(true);}
 catch(error){
  if(error.code!=='ER_NO_SUCH_TABLE')throw error;
  return work(false);
 }
}

async function counts(db){
 const [rows]=await withSources(db,cb=>db.query(`SELECT x.status,x.src,COUNT(*) n FROM (${unionSql(cb)}) x GROUP BY x.status,x.src`));
 const out=Object.fromEntries(STATUSES.map(s=>[s,0]));
 out.other=0;out.cellbase=0;
 for(const r of rows){
  const n=Number(r.n);
  if(r.status in out)out[r.status]+=n;else out.other+=n;
  if(r.src==='cellbase')out.cellbase+=n;
 }
 out.all=STATUSES.reduce((a,s)=>a+out[s],0)+out.other;
 out.open=out.booked_in+out.sent_away+out.received+out.completed;
 return out;
}

async function list(db,{status='open',q='',page=1}={}){
 const where=[],params=[];
 if(status==='open')where.push("x.status IN ('booked_in','sent_away','received','completed')");
 else if(STATUSES.includes(status)){where.push('x.status=?');params.push(status);}
 else status='all';
 const term=String(q||'').trim().slice(0,80);
 if(term.length>=2){
  const like='%'+term.replace(/[\\%_]/g,m=>'\\'+m)+'%';
  const p9=phone9Of(term);
  const parts=['x.customer_name LIKE ?','x.imei LIKE ?','x.phone LIKE ?','x.fault_description LIKE ?'];
  params.push(like,like,like,like);
  if(p9&&term.replace(/[^0-9]/g,'').length>=9){parts.push('x.phone9=?');params.push(p9);}
  if(/^\d{1,10}$/.test(term)){parts.push('x.id=?');params.push(Number(term));}
  where.push('('+parts.join(' OR ')+')');
 }
 const sqlWhere=where.length?' WHERE '+where.join(' AND '):'';
 return withSources(db,async cb=>{
  const from=`FROM (${unionSql(cb)}) x${sqlWhere}`;
  const [[{n}]]=await db.query('SELECT COUNT(*) n '+from,params);
  const pages=Math.max(1,Math.ceil(Number(n)/PAGE_SIZE));
  const current=Math.min(Math.max(1,Number(page)||1),pages);
  const [rows]=await db.query(`SELECT x.* ${from} ORDER BY x.booked_at DESC,x.src DESC,x.id DESC LIMIT ? OFFSET ?`,
   [...params,PAGE_SIZE,(current-1)*PAGE_SIZE]);
  return {rows,total:Number(n),page:current,pages,status,q:term};
 });
}

// CRM customers for the "find customer" box on the booking form (read only).
async function findClients(db,q){
 const term=String(q||'').trim().slice(0,80);
 if(term.length<3)return [];
 const like='%'+term.replace(/[\\%_]/g,m=>'\\'+m)+'%';
 const p9=phone9Of(term);
 const byPhone=p9&&term.replace(/[^0-9]/g,'').length>=9;
 const [rows]=await db.query(`SELECT c.id,c.client_name,c.cell_number,ca.account_number
  FROM clients c LEFT JOIN customer_accounts ca ON ca.id=c.account_id
  WHERE c.client_name LIKE ? OR c.company_name LIKE ?${byPhone?" OR RIGHT(REGEXP_REPLACE(COALESCE(NULLIF(c.cell_number_normalised,''),c.cell_number,''),'[^0-9]',''),9)=?":''}
  ORDER BY c.client_name,c.id LIMIT 15`,byPhone?[like,like,p9]:[like,like]);
 return rows;
}

async function client(db,id){
 const cid=positiveId(id);
 if(!cid)return null;
 const [[row]]=await db.query(`SELECT c.id,c.client_name,c.cell_number,ca.account_number
  FROM clients c LEFT JOIN customer_accounts ca ON ca.id=c.account_id WHERE c.id=?`,[cid]);
 return row||null;
}

function cleanBooking(body){
 const customer_name=text(body.customer_name,200);
 const fault_description=longText(body.fault_description,4000);
 if(!customer_name)throw new RepairError('Enter the customer name.');
 if(!fault_description)throw new RepairError('Describe the fault.');
 const status=String(body.status||'booked_in');
 if(!STATUSES.includes(status))throw new RepairError('Choose a valid status.');
 return {
  customer_name,fault_description,status,
  client_id:positiveId(body.client_id),
  phone:text(body.phone,160)||null,
  imei:text(body.imei,80).replace(/\s+/g,'')||null,
  cell_nr:text(body.cell_nr,60)||null,
  contact_nr:text(body.contact_nr,60)||null,
  supplier_id:positiveId(body.supplier_id),
  loan_device_id:positiveId(body.loan_device_id),
  lock_code:text(body.lock_code,80)||null,
 };
}

async function checkRefs(conn,data,repairId=null){
 if(data.client_id){
  const [[c]]=await conn.query('SELECT id FROM clients WHERE id=?',[data.client_id]);
  if(!c)throw new RepairError('That CRM customer no longer exists.');
 }
 if(data.supplier_id){
  const [[s]]=await conn.query('SELECT id FROM tk2m_repair_suppliers WHERE id=? AND is_active=1',[data.supplier_id]);
  if(!s)throw new RepairError('Choose an active repairer.');
 }
 if(data.loan_device_id){
  const [[d]]=await conn.query('SELECT id FROM tk2m_loan_devices WHERE id=? AND is_active=1 FOR UPDATE',[data.loan_device_id]);
  if(!d)throw new RepairError('Choose an available loan phone.');
  const [[busy]]=await conn.query("SELECT id FROM tk2m_repairs WHERE loan_device_id=? AND status<>'collected' AND id<>? LIMIT 1",[data.loan_device_id,repairId||0]);
  if(busy)throw new RepairError('That loan phone is already out on repair #'+busy.id+'.');
 }
}

async function supplierName(conn,id){
 if(!id)return null;
 const [[s]]=await conn.query('SELECT name FROM tk2m_repair_suppliers WHERE id=?',[id]);
 return s?s.name:null;
}

async function transaction(db,work){
 const conn=await db.getConnection();
 try{
  await conn.beginTransaction();
  const result=await work(conn);
  await conn.commit();
  return result;
 }catch(error){
  try{await conn.rollback();}catch(_){/* keep the original error */}
  throw error;
 }finally{conn.release();}
}

async function book(db,body,actor){
 const data=cleanBooking(body);
 if(data.status==='collected')throw new RepairError('A new repair cannot start as Collected.');
 return transaction(db,async conn=>{
  await checkRefs(conn,data);
  const at=now();
  const [r]=await conn.query(`INSERT INTO tk2m_repairs
   (client_id,customer_name,phone,imei,cell_nr,contact_nr,phone9,supplier_id,loan_device_id,fault_description,lock_code,status,booked_by,booked_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
   [data.client_id,data.customer_name,data.phone,data.imei,data.cell_nr,data.contact_nr,phone9Of(data.cell_nr||data.contact_nr),
    data.supplier_id,data.loan_device_id,data.fault_description,data.lock_code,data.status,actor.id,at,at]);
  const id=r.insertId;
  await conn.query('INSERT INTO tk2m_repair_events (repair_id,kind,to_status,supplier_name,note,staff_id,created_at) VALUES (?,?,?,?,?,?,?)',
   [id,'created',data.status,await supplierName(conn,data.supplier_id),'Repair ticket created.',actor.id,at]);
  return id;
 });
}

async function get(db,id){
 const rid=positiveId(id);
 if(!rid)return null;
 const [[repair]]=await db.query(`SELECT r.*,s.name supplier_name,d.phone loan_phone,d.imei loan_imei,
   b.full_name booked_by_name,c.client_name,ca.account_number
  FROM tk2m_repairs r
  LEFT JOIN tk2m_repair_suppliers s ON s.id=r.supplier_id
  LEFT JOIN tk2m_loan_devices d ON d.id=r.loan_device_id
  LEFT JOIN staff_users b ON b.id=r.booked_by
  LEFT JOIN clients c ON c.id=r.client_id
  LEFT JOIN customer_accounts ca ON ca.id=c.account_id
  WHERE r.id=?`,[rid]);
 if(!repair)return null;
 const [events]=await db.query(`SELECT e.*,u.full_name staff_name FROM tk2m_repair_events e
  LEFT JOIN staff_users u ON u.id=e.staff_id WHERE e.repair_id=? ORDER BY e.id DESC`,[rid]);
 // Earlier repairs of the same phone, here and in the Cellbase history.
 let earlier=[],cellbase=[];
 if(repair.imei){
  [earlier]=await db.query('SELECT id,status,booked_at,fault_description FROM tk2m_repairs WHERE imei=? AND id<>? ORDER BY id DESC LIMIT 10',[repair.imei,rid]);
  try{
   [cellbase]=await db.query('SELECT cellbase_id,ticket_status,date_booked,fault_description,allocated_to FROM tk2m_cb_repairs WHERE imei=? ORDER BY date_booked DESC LIMIT 10',[repair.imei]);
  }catch(error){if(error.code!=='ER_NO_SUCH_TABLE')throw error;}
 }
 let continuedFrom=null;
 try{
  const [[link]]=await db.query(`SELECT l.cb_repair_id,l.cb_status,cb.date_booked,cb.detail_text FROM tk2m_repair_cellbase_links l
   LEFT JOIN tk2m_cb_repairs cb ON cb.cellbase_id=l.cb_repair_id WHERE l.repair_id=?`,[rid]);
  continuedFrom=link||null;
 }catch(error){if(error.code!=='ER_NO_SUCH_TABLE')throw error;}
 if(continuedFrom)cellbase=cellbase.filter(c=>Number(c.cellbase_id)!==Number(continuedFrom.cb_repair_id));
 return {repair,events,earlier,cellbase,continuedFrom};
}

// One imported Cellbase repair, read only, with the CRM repair it was continued as (if any).
async function getCellbase(db,id){
 const cid=positiveId(id);
 if(!cid)return null;
 let row;
 try{
  [[row]]=await db.query('SELECT * FROM tk2m_cb_repairs WHERE cellbase_id=?',[cid]);
 }catch(error){if(error.code==='ER_NO_SUCH_TABLE')return null;throw error;}
 if(!row)return null;
 row.status=cbStatusOf(row.ticket_status);
 let continuedAs=null;
 try{
  const [[link]]=await db.query('SELECT repair_id FROM tk2m_repair_cellbase_links WHERE cb_repair_id=?',[cid]);
  continuedAs=link?Number(link.repair_id):null;
 }catch(error){if(error.code!=='ER_NO_SUCH_TABLE')throw error;}
 let client=null;
 if(row.cb_customer_id){
  const [[c]]=await db.query(`SELECT c.id,c.client_name,ca.account_number FROM tk2m_cb_customer_links l
   JOIN clients c ON c.id=l.client_id LEFT JOIN customer_accounts ca ON ca.id=c.account_id
   WHERE l.cb_customer_id=? AND l.match_state IN ('auto','confirmed') AND l.client_id IS NOT NULL`,[row.cb_customer_id]);
  client=c||null;
 }
 let earlier=[];
 if(row.imei){
  [earlier]=await db.query('SELECT cellbase_id,ticket_status,date_booked,fault_description FROM tk2m_cb_repairs WHERE imei=? AND cellbase_id<>? ORDER BY date_booked DESC LIMIT 10',[row.imei,cid]);
 }
 return {cb:row,continuedAs,client,earlier,canContinue:!continuedAs&&CB_CONTINUE_STATUSES.includes(row.status)};
}

async function supplierIdFor(conn,name,actor,at){
 const n=String(name||'').replace(/\s+/g,' ').trim().slice(0,160);
 if(!n)return null;
 const [[found]]=await conn.query('SELECT id FROM tk2m_repair_suppliers WHERE name=?',[n]);
 if(found)return found.id;
 const [r]=await conn.query('INSERT INTO tk2m_repair_suppliers (name,is_active,created_by,created_at) VALUES (?,1,?,?)',[n,actor.id,at]);
 return r.insertId;
}

// Copy one Cellbase repair into a CRM repair so it can be moved on to Collected here.
// The Cellbase record itself is never changed. Its notes stay on the Cellbase record
// (they can hold unlock codes), and the CRM repair links back to it.
async function continueOne(conn,cid,actor,allowed){
 const [[cb]]=await conn.query('SELECT * FROM tk2m_cb_repairs WHERE cellbase_id=? FOR UPDATE',[cid]);
 if(!cb)throw new RepairError('That Cellbase repair was not found.',404);
 const [[done]]=await conn.query('SELECT repair_id FROM tk2m_repair_cellbase_links WHERE cb_repair_id=? FOR UPDATE',[cid]);
 if(done)return {id:Number(done.repair_id),created:false};
 const status=cbStatusOf(cb.ticket_status);
 if(!allowed.includes(status))throw new RepairError('Only a Cellbase repair that is not collected yet can be continued here.');
 const at=now();
 let clientId=null;
 if(cb.cb_customer_id){
  const [[l]]=await conn.query(`SELECT l.client_id FROM tk2m_cb_customer_links l JOIN clients c ON c.id=l.client_id
   WHERE l.cb_customer_id=? AND l.match_state IN ('auto','confirmed')`,[cb.cb_customer_id]);
  clientId=l?l.client_id:null;
 }
 const supplierId=await supplierIdFor(conn,cb.allocated_to,actor,at);
 const name=String(cb.customer_name||'').trim().slice(0,200)||'Cellbase customer';
 const fault=String(cb.fault_description||'').trim()||'(No fault recorded in Cellbase.)';
 const bookedAt=cb.date_booked||at;
 const [r]=await conn.query(`INSERT INTO tk2m_repairs
  (client_id,customer_name,phone,imei,cell_nr,contact_nr,phone9,supplier_id,loan_device_id,fault_description,lock_code,status,booked_by,booked_at,updated_at)
  VALUES (?,?,?,?,?,?,?,?,NULL,?,NULL,?,?,?,?)`,
  [clientId,name,cb.phone?String(cb.phone).slice(0,160):null,cb.imei||null,cb.cell_nr||null,cb.contact_nr||null,
   cb.phone9||phone9Of(cb.cell_nr||cb.contact_nr),supplierId,fault,status,actor.id,bookedAt,at]);
 const id=r.insertId;
 await conn.query('INSERT INTO tk2m_repair_cellbase_links (repair_id,cb_repair_id,cb_status,linked_by,linked_at) VALUES (?,?,?,?,?)',
  [id,cid,cb.ticket_status||null,actor.id,at]);
 const parts=['Continued from Cellbase repair #'+cid+'.'];
 if(cb.date_booked)parts.push('Booked in Cellbase on '+new Date(cb.date_booked).toISOString().slice(0,10)+'.');
 parts.push('Status there: '+(cb.ticket_status||'unknown')+'.');
 if(cb.loan_device)parts.push('Cellbase loan phone: '+String(cb.loan_device).slice(0,160)+'.');
 parts.push('Cellbase notes stay on the Cellbase record.');
 await conn.query('INSERT INTO tk2m_repair_events (repair_id,kind,to_status,supplier_name,note,staff_id,created_at) VALUES (?,?,?,?,?,?,?)',
  [id,'created',status,await supplierName(conn,supplierId),parts.join(' '),actor.id,at]);
 return {id,created:true};
}

async function continueCellbase(db,id,actor){
 const cid=positiveId(id);
 if(!cid)throw new RepairError('That Cellbase repair was not found.',404);
 return transaction(db,conn=>continueOne(conn,cid,actor,CB_CONTINUE_STATUSES));
}

// Cellbase repairs that are booked in, sent away or received and not yet continued here.
async function openCellbase(db){
 try{
  const [rows]=await db.query(`SELECT cb.cellbase_id,cb.customer_name,cb.phone,cb.ticket_status,cb.date_booked,cb.allocated_to
   FROM tk2m_cb_repairs cb WHERE ${CB_STATUS_SQL} IN ('booked_in','sent_away','received')
   AND NOT EXISTS (SELECT 1 FROM tk2m_repair_cellbase_links l WHERE l.cb_repair_id=cb.cellbase_id)
   ORDER BY cb.date_booked,cb.cellbase_id LIMIT 200`);
  return rows;
 }catch(error){
  if(error.code==='ER_NO_SUCH_TABLE')return [];
  throw error;
 }
}

async function continueOpenCellbase(db,actor){
 const open=await openCellbase(db);
 let created=0;
 for(const row of open){
  const r=await transaction(db,conn=>continueOne(conn,Number(row.cellbase_id),actor,CB_BULK_STATUSES));
  if(r.created)created++;
 }
 return {created,checked:open.length};
}

async function lockedRepair(conn,id,revision){
 const [[row]]=await conn.query('SELECT * FROM tk2m_repairs WHERE id=? FOR UPDATE',[id]);
 if(!row)throw new RepairError('That repair was not found.',404);
 if(Number(revision)!==Number(row.revision))throw new RepairError('Someone else changed this repair a moment ago. Check it again and retry.',409);
 return row;
}

async function updateStatus(db,id,body,actor){
 const rid=positiveId(id);
 const to=String(body.status||'');
 if(!rid)throw new RepairError('That repair was not found.',404);
 if(!STATUSES.includes(to))throw new RepairError('Choose a valid status.');
 const supplier_id=body.supplier_id===undefined?undefined:positiveId(body.supplier_id);
 const note=longText(body.note,2000);
 return transaction(db,async conn=>{
  const row=await lockedRepair(conn,rid,body.revision);
  const newSupplier=supplier_id===undefined?row.supplier_id:supplier_id;
  if(newSupplier&&newSupplier!==row.supplier_id)await checkRefs(conn,{supplier_id:newSupplier});
  if(to===row.status&&newSupplier===row.supplier_id&&!note)throw new RepairError('Nothing changed.');
  const at=now();
  const collected=to==='collected';
  // A collected phone is back with the customer: free the loan phone and forget the unlock code.
  await conn.query(`UPDATE tk2m_repairs SET status=?,supplier_id=?,updated_at=?,revision=revision+1,
    collected_at=${collected?'COALESCE(collected_at,?)':'NULL'}${collected?',lock_code=NULL':''} WHERE id=?`,
   collected?[to,newSupplier,at,at,rid]:[to,newSupplier,at,rid]);
  const changed=to!==row.status;
  const sName=await supplierName(conn,newSupplier);
  const parts=[];
  if(changed)parts.push('Status changed from '+STATUS_LABELS[row.status]+' to '+STATUS_LABELS[to]+'.');
  if(newSupplier!==row.supplier_id)parts.push(sName?'Sent to '+sName+'.':'Repairer removed.');
  if(note)parts.push(note);
  await conn.query('INSERT INTO tk2m_repair_events (repair_id,kind,from_status,to_status,supplier_name,note,staff_id,created_at) VALUES (?,?,?,?,?,?,?,?)',
   [rid,'status',row.status,to,sName,parts.join(' '),actor.id,at]);
  return {from:row.status,to};
 });
}

async function addNote(db,id,body,actor){
 const rid=positiveId(id);
 if(!rid)throw new RepairError('That repair was not found.',404);
 const note=longText(body.note,2000);
 if(!note)throw new RepairError('Type a note first.');
 return transaction(db,async conn=>{
  const [[row]]=await conn.query('SELECT id FROM tk2m_repairs WHERE id=? FOR UPDATE',[rid]);
  if(!row)throw new RepairError('That repair was not found.',404);
  const at=now();
  await conn.query('UPDATE tk2m_repairs SET updated_at=? WHERE id=?',[at,rid]);
  await conn.query('INSERT INTO tk2m_repair_events (repair_id,kind,note,staff_id,created_at) VALUES (?,?,?,?,?)',[rid,'note',note,actor.id,at]);
 });
}

const EDIT_FIELDS=[['customer_name','Customer'],['client_id','CRM customer'],['phone','Phone'],['imei','IMEI'],['cell_nr','Cell number'],
 ['contact_nr','Contact number'],['supplier_id','Repairer'],['loan_device_id','Loan phone'],['fault_description','Fault']];

async function edit(db,id,body,actor){
 const rid=positiveId(id);
 if(!rid)throw new RepairError('That repair was not found.',404);
 const data=cleanBooking({...body,status:'booked_in'});
 return transaction(db,async conn=>{
  const row=await lockedRepair(conn,rid,body.revision);
  // Only check what changes: an existing repairer or loan phone that was later retired stays valid.
  await checkRefs(conn,{client_id:data.client_id&&data.client_id!==row.client_id?data.client_id:null,
   supplier_id:data.supplier_id&&data.supplier_id!==row.supplier_id?data.supplier_id:null,
   loan_device_id:data.loan_device_id&&data.loan_device_id!==row.loan_device_id?data.loan_device_id:null},rid);
  if(data.loan_device_id&&row.status==='collected'&&data.loan_device_id!==row.loan_device_id)
   throw new RepairError('This repair is collected, so it cannot take out a loan phone.');
  const changed=EDIT_FIELDS.filter(([k])=>String(row[k]??'')!==String(data[k]??'')).map(([,label])=>label);
  const lockChanged=data.lock_code!==null&&data.lock_code!==row.lock_code&&row.status!=='collected';
  if(!changed.length&&!lockChanged)throw new RepairError('Nothing changed.');
  const at=now();
  await conn.query(`UPDATE tk2m_repairs SET customer_name=?,client_id=?,phone=?,imei=?,cell_nr=?,contact_nr=?,phone9=?,supplier_id=?,loan_device_id=?,
    fault_description=?,lock_code=${lockChanged?'?':'lock_code'},updated_at=?,revision=revision+1 WHERE id=?`,
   [data.customer_name,data.client_id,data.phone,data.imei,data.cell_nr,data.contact_nr,phone9Of(data.cell_nr||data.contact_nr),data.supplier_id,
    data.loan_device_id,data.fault_description,...(lockChanged?[data.lock_code]:[]),at,rid]);
  // The unlock code itself is never written to the history.
  const labels=[...changed,...(lockChanged?['Unlock code']:[])];
  await conn.query('INSERT INTO tk2m_repair_events (repair_id,kind,note,staff_id,created_at) VALUES (?,?,?,?,?)',
   [rid,'edit','Details changed: '+labels.join(', ')+'.',actor.id,at]);
 });
}

async function addSupplier(db,body,actor){
 const name=text(body.name,160);
 if(!name)throw new RepairError('Type the repairer name.');
 try{
  await db.query('INSERT INTO tk2m_repair_suppliers (name,is_active,created_by,created_at) VALUES (?,1,?,?)',[name,actor.id,now()]);
 }catch(error){
  if(error.code==='ER_DUP_ENTRY')throw new RepairError('That repairer is already on the list.');
  throw error;
 }
}

async function setSupplierActive(db,id,active){
 const sid=positiveId(id);
 if(!sid)throw new RepairError('That repairer was not found.',404);
 const [r]=await db.query('UPDATE tk2m_repair_suppliers SET is_active=? WHERE id=?',[active?1:0,sid]);
 if(!r.affectedRows)throw new RepairError('That repairer was not found.',404);
}

// Repairers named on Cellbase repairs that are not on the CRM list yet.
async function cellbaseSuppliers(db){
 try{
  const [rows]=await db.query(`SELECT DISTINCT TRIM(cb.allocated_to) name FROM tk2m_cb_repairs cb
   WHERE TRIM(COALESCE(cb.allocated_to,''))<>'' AND NOT EXISTS (SELECT 1 FROM tk2m_repair_suppliers s WHERE s.name=TRIM(cb.allocated_to))
   ORDER BY name LIMIT 50`);
  return rows.map(r=>r.name);
 }catch(error){
  if(error.code==='ER_NO_SUCH_TABLE')return [];
  throw error;
 }
}

async function addLoanDevice(db,body,actor){
 const phone=text(body.phone,160);
 if(!phone)throw new RepairError('Type the loan phone model.');
 const imei=text(body.imei,80).replace(/\s+/g,'')||null;
 await db.query('INSERT INTO tk2m_loan_devices (phone,imei,is_active,created_by,created_at) VALUES (?,?,1,?,?)',[phone,imei,actor.id,now()]);
}

async function setLoanDeviceActive(db,id,active){
 const did=positiveId(id);
 if(!did)throw new RepairError('That loan phone was not found.',404);
 if(!active){
  const [[busy]]=await db.query("SELECT id FROM tk2m_repairs WHERE loan_device_id=? AND status<>'collected' LIMIT 1",[did]);
  if(busy)throw new RepairError('That loan phone is still out on repair #'+busy.id+'.');
 }
 const [r]=await db.query('UPDATE tk2m_loan_devices SET is_active=? WHERE id=?',[active?1:0,did]);
 if(!r.affectedRows)throw new RepairError('That loan phone was not found.',404);
}

module.exports={STATUSES,STATUS_LABELS,PAGE_SIZE,RepairError,phone9Of,
 suppliers,loanDevices,counts,list,findClients,client,book,get,updateStatus,addNote,edit,
 addSupplier,setSupplierActive,cellbaseSuppliers,addLoanDevice,setLoanDeviceActive,
 cbStatusOf,getCellbase,continueCellbase,openCellbase,continueOpenCellbase};
