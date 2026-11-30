'use strict';
// Only a fresh disposable GitHub Actions MariaDB service is permitted.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const mysql=require('mysql2/promise');
const ejs=require('ejs');
const correction=require('../src/services/account-intelligence-correction');
async function main(){
 assert.equal(process.env.GITHUB_ACTIONS,'true');
 const port=Number(process.env.QA_DB_PORT);
 assert.ok(Number.isInteger(port)&&port>0&&port<65536);
 assert.equal(process.env.QA_DB_PASSWORD,'synthetic-ci-only-not-a-production-secret');
 const db=mysql.createPool({host:'127.0.0.1',port,user:'root',password:process.env.QA_DB_PASSWORD,database:'tk2m_identity_correction_qa',namedPlaceholders:true,multipleStatements:true});
 const q=async(sql,p)=> (await db.query(sql,p))[0];
 const one=async(sql,p)=> (await q(sql,p))[0];
 try{
  const info=await one('SELECT DATABASE() db,VERSION() version');
  assert.equal(info.db,'tk2m_identity_correction_qa');
  assert.match(info.version,/MariaDB/i);
  assert.equal((await q('SHOW TABLES')).length,0,'Disposable database must be empty');
  await q(`
   CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(120) NOT NULL,account_number_normalised VARCHAR(120) UNIQUE,display_name VARCHAR(180),account_status VARCHAR(30),assigned_staff_id BIGINT UNSIGNED) ENGINE=InnoDB;
   CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(120),client_name VARCHAR(255),first_name VARCHAR(120),surname VARCHAR(120),company_name VARCHAR(255),cell_number VARCHAR(50),cell_number_normalised VARCHAR(30),alt_number VARCHAR(50),main_contact_name VARCHAR(255),main_contact_number VARCHAR(50),main_contact_number_normalised VARCHAR(30),email VARCHAR(255),city_town VARCHAR(150),id_number VARCHAR(30),birthday DATE,upgrade_date DATE,package_name VARCHAR(120),updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,INDEX(account_id),INDEX(cell_number_normalised)) ENGINE=InnoDB;
   CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(120),account_number_normalised VARCHAR(120) UNIQUE,customer_name VARCHAR(180),contact_name VARCHAR(160),contact_number VARCHAR(30),contact_number_normalised VARCHAR(30),email VARCHAR(190),authorised_contact_name VARCHAR(160),authorised_contact_number VARCHAR(30),authority_status VARCHAR(20),linked_mobile_account_number VARCHAR(120),assigned_staff_id BIGINT UNSIGNED,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,INDEX(account_id)) ENGINE=InnoDB;
   CREATE TABLE fixed_services(id BIGINT UNSIGNED PRIMARY KEY,fixed_account_id BIGINT UNSIGNED,solution_id VARCHAR(80),order_number VARCHAR(80),site_name VARCHAR(120)) ENGINE=InnoDB;
   CREATE TABLE client_assignments(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,account_number VARCHAR(120),assigned_staff_id BIGINT UNSIGNED,is_active TINYINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   CREATE TABLE audit_log(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT UNSIGNED,action_type VARCHAR(80),entity_type VARCHAR(60),entity_id BIGINT UNSIGNED,description VARCHAR(500),before_json JSON,after_json JSON,ip_address VARCHAR(64),user_agent VARCHAR(255),created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   INSERT INTO customer_accounts VALUES (101,'BQA0001','BQA0001','Synthetic old holder','active',31),(202,'BQA0002','BQA0002','Synthetic other holder','active',32);
   INSERT INTO clients(id,account_id,account_number,client_name,cell_number,cell_number_normalised,email,upgrade_date,package_name) VALUES
   (1001,101,'BQA0001','Synthetic old holder','0710000001','27710000001','old@example.invalid','2027-05-31','Synthetic plan A'),
   (1002,101,'BQA0001','Synthetic valid second line','0710000002','27710000002','second@example.invalid','2028-01-01','Synthetic plan B'),
   (2001,202,'BQA0002','Synthetic other holder','0710000003','27710000003','other@example.invalid','2029-02-01','Synthetic plan C');
   INSERT INTO fixed_accounts(id,account_id,account_number,account_number_normalised,customer_name,authority_status,linked_mobile_account_number,assigned_staff_id) VALUES(5001,101,'BQA0001','BQA0001','Synthetic old holder','unknown','BQA0001',31);
   INSERT INTO fixed_services VALUES (7001,5001,'SYN-SERVICE','SYN-ORDER','Synthetic site');
   INSERT INTO client_assignments(id,client_id,account_number,assigned_staff_id,is_active) VALUES(1,1001,'BQA0001',31,1),(2,1002,'BQA0001',33,1),(3,2001,'BQA0002',32,1),(4,1001,'BQA0001',99,0);
  `);
  await q(fs.readFileSync('migrations/039_account_intelligence.sql','utf8'));
  await q(`INSERT INTO account_intelligence_documents(id,account_number,original_filename,stored_filename,document_sha256,source_customer_name,uploaded_by) VALUES(1,'BQA0001','synthetic.pdf','00000000-0000-4000-8000-000000000001',REPEAT('a',64),'Synthetic old holder',1);
  INSERT INTO account_intelligence_account_links(account_number,crm_account_id,confirmed_by) VALUES('BQA0001',101,1);
  INSERT INTO account_intelligence_reviews(account_number,prior_month,current_month,match_key,status,reason,reviewer_id) VALUES('BQA0001','2026-10','2026-11','SYN','verified','Synthetic original review',1);`);
  const actor={id:11,role:'manager',ip:'127.0.0.1',ua:'synthetic'};
  const read=(id=101,contact='none')=>correction.readCorrection(db,{source:'BQA0001',id,contact});
  const fields={client:['client_name','first_name','surname','company_name','cell_number','alt_number','main_contact_name','main_contact_number','email','city_town','id_number','birthday'],fixed:['customer_name','contact_name','contact_number','email','authorised_contact_name','authorised_contact_number','authority_status']};
  const body=(f,override={})=>({account:f.source,crm_account_id:String(f.account.id),snapshot:f.token,contact:f.chosen.kind==='none'?'none':f.chosen.kind+':'+f.chosen.id,display_name:f.account.display_name,account_number:f.account.account_number,mode:'ownership_transfer',reason:'Synthetic verification evidence',confirm_change:'1',...Object.fromEntries((fields[f.chosen.kind]||[]).map(k=>['detail_'+k,String(f.row[k]??'')])),...override});
  const save=(f,override)=>correction.saveCorrection(db,body(f,override),actor);
  const originalDoc=await one('SELECT * FROM account_intelligence_documents');
  const originalReview=await one('SELECT * FROM account_intelligence_reviews');
  const unaffected=await one('SELECT * FROM clients WHERE id=1002');
  const unrelated=await one('SELECT * FROM clients WHERE id=2001');
  const fixedService=await one('SELECT * FROM fixed_services');
  const f=await read(101,'client:1001');
  const html=await ejs.renderFile('views/partials/account-intelligence-correction.ejs',{selected:'BQA0001',sourceName:'Synthetic old holder',month:'2026-11',basePath:'',crm:{status:'linked',account:f.account},correction:{...f,q:'',candidates:[]},csrf:'synthetic-token'});
  assert.match(html,/Save and update master CRM/);assert.match(html,/detail_cell_number/);
  await save(f,{display_name:'Synthetic current holder',detail_client_name:'Synthetic current holder',detail_cell_number:'0710000004',detail_main_contact_number:'0710000005',detail_email:'current@example.invalid'});
  const saved=await read(101,'client:1001');
  assert.equal(saved.account.display_name,'Synthetic current holder');
  assert.equal(saved.row.client_name,'Synthetic current holder');
  assert.equal(saved.row.cell_number_normalised,'27710000004');
  assert.equal(saved.row.main_contact_number_normalised,'27710000005');
  assert.equal(saved.row.email,'current@example.invalid');
  assert.deepEqual(await one('SELECT * FROM clients WHERE id=1002'),unaffected);
  assert.deepEqual(await one('SELECT * FROM clients WHERE id=2001'),unrelated);
  assert.equal((await one('SELECT package_name FROM clients WHERE id=1001')).package_name,'Synthetic plan A');
  assert.equal((await one('SELECT COUNT(*) n FROM audit_log')).n,2);
  assert.equal((await correction.searchAccounts(db,'current holder'))[0].id,101);
  await assert.rejects(save(f,{display_name:'Stale edit'}),{status:409});
  await assert.rejects(save(saved,{detail_cell_number:'0710000003'}),{status:409});
  await assert.rejects(read(101,'client:2001'),{status:409});
  const fixed=await read(101,'fixed:5001');
  await save(fixed,{detail_customer_name:'Synthetic current holder',detail_contact_number:'0210000001'});
  assert.equal((await read(101,'fixed:5001')).row.contact_number_normalised,'27210000001');
  assert.deepEqual(await one('SELECT * FROM fixed_services'),fixedService);
  const rn=await read();
  await assert.rejects(save(rn,{account_number:'BQA0002',confirm_number_change:'1'}),{status:409});
  await assert.rejects(save(rn,{account_number:'BQA0009'}),/Confirm/);
  await save(rn,{account_number:'BQA0009',confirm_number_change:'1'});
  const after=await read();
  assert.equal(after.account.account_number,'BQA0009');
  assert.ok(after.clients.every(x=>x.account_number==='BQA0009'));
  assert.equal(after.fixed[0].linked_mobile_account_number,'BQA0009');
  assert.deepEqual((await q('SELECT account_number,assigned_staff_id FROM client_assignments ORDER BY id')).map(x=>[x.account_number,x.assigned_staff_id]),[['BQA0009',31],['BQA0009',33],['BQA0002',32],['BQA0001',99]]);
  assert.equal(after.link.crm_account_id,101);
  const relink=await read(202);
  await save(relink,{mode:'wrong_match'});
  assert.equal((await read(202)).link.crm_account_id,202);
  const beforeFailure=await read(202);
  const auditCount=(await one('SELECT COUNT(*) n FROM audit_log')).n;
  await q("CREATE TRIGGER qa_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic audit failure'");
  await assert.rejects(save(beforeFailure,{display_name:'Must roll back'}),/Synthetic audit failure/);
  assert.equal((await read(202)).account.display_name,beforeFailure.account.display_name);
  assert.equal((await one('SELECT COUNT(*) n FROM audit_log')).n,auditCount);
  assert.deepEqual(await one('SELECT * FROM account_intelligence_documents'),originalDoc);
  assert.deepEqual(await one('SELECT * FROM account_intelligence_reviews'),originalReview);
  assert.deepEqual(await one('SELECT * FROM fixed_services'),fixedService);
  console.log('TK2M_IDENTITY_CORRECTION_MARIADB_PASS: master, selected contact, staff, other lines, search, rekey, relink, stale form, collision, rollback, original evidence');
 }finally{await db.end();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
