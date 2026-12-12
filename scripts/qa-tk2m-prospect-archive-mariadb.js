'use strict';
// Real SQL and actual archive service against disposable GitHub Actions MariaDB.
// Never imports the live DB configuration, .env or any customer data.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const {archiveProtections,changeProspect}=require('../src/services/tk2m-prospect-row-actions');
const DB='tk2m_prospect_archive_v41_qa';
const QA_PASSWORD='synthetic-ci-only-not-a-production-secret';
const owner={id:1,role:'owner'}, manager={id:2,role:'manager'}, staff={id:3,role:'staff'};
const tables=['clients','client_assignments','inquiries','staff_tasks','customer_followups','customer_callbacks',
  'mobile_base_current','mobile_events','fixed_accounts','monthly_import_rows','crm_master_services','crm_master_service_sources'];
const readSql=file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const number=id=>'27800'+String(id).padStart(6,'0');
const local=id=>'0'+number(id).slice(2);
const change=(db,id,action='archive',user=manager)=>changeProspect({db,user,clientId:id,action,reason:'Synthetic closed enquiry'});
async function rawRows(db){const [rows]=await db.query('SELECT * FROM clients ORDER BY id');return rows;}
async function exactReasons(db){
  // Observe only disposable-test SQL error categories, never SQL or values.
  const observed={};
  for(const method of ['query','execute'])observed[method]=async(...args)=>{
    try{return await db[method](...args)}catch(error){console.log('ARCHIVE_QA_SQL_ERROR '+method+' '+String(error.code||'UNKNOWN'));throw error;}
  };
  return archiveProtections(observed,await rawRows(db));
}
async function contents(db,name){const [rows]=await db.query('SELECT * FROM '+name+' ORDER BY 1');return JSON.stringify(rows);}
async function run(){
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!==QA_PASSWORD||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI database only');
  const config={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:QA_PASSWORD,namedPlaceholders:true,multipleStatements:true,charset:'utf8mb4'};
  const admin=await mysql.createConnection(config);
  try{await admin.query('CREATE DATABASE '+DB+' DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');}finally{await admin.end();}
  const db=mysql.createPool({...config,database:DB,connectionLimit:5});
  // Fixture DDL can contain comment punctuation; use literal SQL for setup,
  // leaving named placeholders enabled for the real service under test.
  const fixture=mysql.createPool({...config,database:DB,namedPlaceholders:false,connectionLimit:2});
  const raw=(sql,values=[])=>fixture.query(sql,values);
  try{
    const [[identity]]=await raw('SELECT DATABASE() db, VERSION() version');
    assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
    // Representative CRM tables with the exact columns the archive path uses.
    // Execute the repository's actual import, task and audit DDL where available.
    await raw(`
      CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,is_active TINYINT NOT NULL) ENGINE=InnoDB;
      CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
      CREATE TABLE clients(
        id BIGINT UNSIGNED PRIMARY KEY,client_name VARCHAR(100),account_number VARCHAR(60),
        account_id BIGINT UNSIGNED NULL,cell_number VARCHAR(30),cell_number_normalised VARCHAR(20),
        lifecycle_status VARCHAR(20) NOT NULL,lead_status VARCHAR(20),line_status VARCHAR(20),
        previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,cancellation_date DATE,
        package_name VARCHAR(100),handset VARCHAR(100),monthly_invoice_amount DECIMAL(10,2),
        is_active TINYINT NOT NULL,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        KEY(cell_number_normalised)
      ) ENGINE=InnoDB;
      CREATE TABLE client_assignments(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,
        account_number VARCHAR(60),assigned_staff_id BIGINT UNSIGNED,is_active TINYINT,
        KEY(client_id)) ENGINE=InnoDB;
      CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,status VARCHAR(40),KEY(client_id)) ENGINE=InnoDB;
      CREATE TABLE customer_followups(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,status VARCHAR(40),KEY(client_id)) ENGINE=InnoDB;
      CREATE TABLE customer_callbacks(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,status VARCHAR(40),KEY(client_id)) ENGINE=InnoDB;
      CREATE TABLE mobile_base_current(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,msisdn_normalised VARCHAR(20),KEY(client_id),KEY(msisdn_normalised)) ENGINE=InnoDB;
      CREATE TABLE mobile_events(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,msisdn_normalised VARCHAR(20),KEY(client_id),KEY(msisdn_normalised)) ENGINE=InnoDB;
      CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,contact_number_normalised VARCHAR(20),KEY(contact_number_normalised)) ENGINE=InnoDB;
      CREATE TABLE fixed_services(id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
      CREATE TABLE crm_master_runs(id BIGINT UNSIGNED PRIMARY KEY,state VARCHAR(20)) ENGINE=InnoDB;
      CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id BIGINT UNSIGNED) ENGINE=InnoDB;
      CREATE TABLE crm_master_customers(run_id BIGINT UNSIGNED,customer_key VARCHAR(80),crm_account_id BIGINT UNSIGNED,account_number VARCHAR(60),PRIMARY KEY(run_id,customer_key)) ENGINE=InnoDB;
      CREATE TABLE crm_master_services(run_id BIGINT UNSIGNED,service_key VARCHAR(80),master_customer_key VARCHAR(80),
        crm_client_id BIGINT UNSIGNED,phone VARCHAR(30),mobile_base_id BIGINT UNSIGNED,fixed_service_id BIGINT UNSIGNED,
        crm_account_id BIGINT UNSIGNED,link_state VARCHAR(80),PRIMARY KEY(run_id,service_key),KEY(crm_client_id),KEY(phone)) ENGINE=InnoDB;
      CREATE TABLE crm_master_service_sources(run_id BIGINT UNSIGNED,service_key VARCHAR(80),source_type VARCHAR(30),source_id VARCHAR(80),
        PRIMARY KEY(run_id,service_key,source_type,source_id)) ENGINE=InnoDB;
      INSERT INTO staff_users VALUES(1,1),(2,1),(3,1);
      INSERT INTO customer_accounts VALUES(100);
      INSERT INTO crm_master_runs VALUES(1,'ready');
      INSERT INTO crm_master_active VALUES(1,1);
    `);
    console.log("ARCHIVE_QA_BASE_SCHEMA_READY");
    await raw(readSql('sql/ONE_OFF_057_monthly_data_import.sql'));
    await raw(readSql('migrations/014_staff_tasks_notifications.sql'));
    const audit=readSql('migrations/019_v3_approvals_permissions_audit.sql');
    const auditStart=audit.indexOf('CREATE TABLE IF NOT EXISTS audit_log');
    assert.ok(auditStart>=0);await raw(audit.slice(auditStart));
    console.log("ARCHIVE_QA_EXISTING_DDL_READY");
    const records=Array.from({length:22},(_,i)=>[i+1,'Synthetic prospect '+(i+1),local(i+1),number(i+1),'prospect','new','unknown',1]);
    await raw('INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,lifecycle_status,lead_status,line_status,is_active) VALUES ?',[records]);
    await raw('INSERT INTO client_assignments VALUES (1,1,NULL,3,1),(2,2,NULL,3,1),(3,22,NULL,3,1)');
    await raw("UPDATE clients SET account_id=100,account_number='SYNTHETIC-100' WHERE id=3; UPDATE clients SET next_upgrade_date='2030-01-01' WHERE id=4; UPDATE clients SET line_status='active' WHERE id=5; UPDATE clients SET lead_status='converted' WHERE id=6; UPDATE clients SET cell_number_normalised='invalid',cell_number='invalid' WHERE id=19;");
    await raw("INSERT INTO mobile_base_current VALUES(1,7,NULL); INSERT INTO mobile_events VALUES(1,8,NULL); INSERT INTO fixed_accounts VALUES(1,NULL,?);",[number(9)]);
    await raw("INSERT INTO monthly_import_batches(id,import_type,source_system,original_filename,file_hash,status) VALUES(1,'upgrade','B12','synthetic.xlsx',REPEAT('a',64),'confirmed')");
    await raw("INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,phone_normalised,matched_client_id,raw_data_json) VALUES(1,1,1,REPEAT('b',64),'confirmed',NULL,10,'{}')");
    // Protect both a local-format master phone and a secondary source link.
    await raw("INSERT INTO crm_master_customers VALUES(1,'account',100,'SYNTHETIC-100'); INSERT INTO crm_master_services VALUES(1,'phone','account',NULL,?,NULL,NULL,NULL,'crm_customer_linked'),(1,'secondary','account',NULL,NULL,NULL,NULL,NULL,'crm_customer_linked'); INSERT INTO crm_master_service_sources VALUES(1,'secondary','client','12');",[local(11)]);
    await raw("INSERT INTO inquiries VALUES(1,13,'open'),(2,1,'resolved'); INSERT INTO staff_tasks(type,title,message,status,assigned_to,created_by,related_client_id) VALUES('task','Synthetic task','Synthetic','unread',3,2,14),('task','Closed task','Synthetic','completed',3,2,1); INSERT INTO customer_followups VALUES(1,15,'open'); INSERT INTO customer_callbacks VALUES(1,16,'scheduled')");
    // The exact old fixed-account SQL failed on schemas with no legacy column.
    await assert.rejects(db.execute('SELECT id FROM fixed_accounts WHERE linked_client_id=:id LIMIT 1',{id:1}),e=>e.code==='ER_BAD_FIELD_ERROR');
    const expected=new Map([[3,'Linked account'],[4,'Contract or sale'],[5,'Contract or sale'],[6,'Contract or sale'],[7,'Supplier service'],[8,'Activation or upgrade'],[9,'Fixed account'],[10,'Supplier import'],[11,'Master Register'],[12,'Master Register'],[13,'Open inquiries'],[14,'Open tasks'],[15,'Open follow-ups'],[16,'Scheduled callbacks'],[19,'Verify the contact']]);
    console.log("ARCHIVE_QA_FIXTURE_READY");
    let reasons=await exactReasons(db);
    for(const [id,reason] of expected){
      assert.ok(reasons.get(id)?.startsWith(reason),'Wrong page eligibility for '+id+': '+reasons.get(id));
      await assert.rejects(change(db,id),e=>e.code==='CONFLICT'&&e.message.startsWith(reason));
    }
    for(const id of [1,2,17,18,20,21,22])assert.equal(reasons.get(id),'','Eligible synthetic prospect '+id+' blocked');
    // Historical supplier/master tables may have different utf8mb4 collations.
    // The actual production pool uses charset:'utf8mb4', not a pinned table collation.
    await raw('ALTER TABLE crm_master_services MODIFY phone VARCHAR(30) COLLATE utf8mb4_general_ci NULL');
    await raw('ALTER TABLE crm_master_service_sources MODIFY source_id VARCHAR(80) COLLATE utf8mb4_bin NOT NULL');
    reasons=await exactReasons(db);
    for(const [id,reason] of expected)assert.ok(reasons.get(id)?.startsWith(reason),'Mixed-collation page eligibility '+id+': '+reasons.get(id));
    for(const id of [1,2,17,18,20,21,22])assert.equal(reasons.get(id),'','Mixed-collation eligible synthetic prospect '+id+' blocked');
    const nonClientBefore=new Map();for(const name of tables.filter(t=>t!=='clients'))nonClientBefore.set(name,await contents(db,name));
    await assert.rejects(change(db,1,'archive',staff),e=>e.code==='DENIED');
    const before=(await rawRows(db)).find(x=>x.id===1);
    assert.equal(await change(db,1),'prospect_archived');
    let after=(await rawRows(db)).find(x=>x.id===1);assert.equal(after.is_active,0);
    for(const field of Object.keys(before).filter(k=>!['is_active','updated_at'].includes(k)))assert.deepEqual(after[field],before[field],field);
    assert.equal(await change(db,1,'restore',owner),'prospect_restored');
    assert.equal((await rawRows(db)).find(x=>x.id===1).is_active,1);
    // Concurrent repeats are serialized; only one archive/audit commits.
    const concurrent=await Promise.allSettled([change(db,2),change(db,2)]);
    assert.equal(concurrent.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(concurrent.filter(x=>x.status==='rejected'&&x.reason.code==='CONFLICT').length,1);
    for(const [name,before] of nonClientBefore)assert.equal(await contents(db,name),before,'Existing evidence modified: '+name);
    const [auditRows]=await raw("SELECT entity_id,action_type,staff_id FROM audit_log ORDER BY id");
    assert.deepEqual(auditRows.map(r=>[Number(r.entity_id),r.action_type,Number(r.staff_id)]),[[1,'prospect_archived',2],[1,'prospect_restored',1],[2,'prospect_archived',2]]);
    // A stale screen cannot archive after new work appears.
    assert.equal((await exactReasons(db)).get(17),'');
    await raw("INSERT INTO customer_followups VALUES(2,17,'open')");
    await assert.rejects(change(db,17),e=>e.code==='CONFLICT'&&/Open follow-ups/.test(e.message));
    // Also support older schemas with a direct fixed-account client link.
    await raw('ALTER TABLE fixed_accounts ADD COLUMN linked_client_id BIGINT UNSIGNED NULL');
    await raw('INSERT INTO fixed_accounts(id,linked_client_id) VALUES(2,18)');
    assert.match((await exactReasons(db)).get(18),/^Fixed account/);
    await assert.rejects(change(db,18),e=>e.code==='CONFLICT');
    // Missing master readiness fails closed, but normal archive works again after readiness.
    await raw("UPDATE crm_master_runs SET state='building' WHERE id=1");
    assert.match((await exactReasons(db)).get(20),/^Master Register unavailable/);
    await assert.rejects(change(db,20),e=>e.code==='CONFLICT');
    await raw("UPDATE crm_master_runs SET state='ready' WHERE id=1");
    assert.equal(await change(db,20,'archive',owner),'prospect_archived');
    assert.equal(await change(db,22,'won_sale',manager),'prospect_converted_to_client');
    const [[won]]=await raw('SELECT lifecycle_status,lead_status,is_active FROM clients WHERE id=22');
    assert.deepEqual(won,{lifecycle_status:'client',lead_status:'converted',is_active:1});
    assert.equal((await rawRows(db)).length,22);
    console.log('TK2M_PROSPECT_ARCHIVE_REAL_MARIADB_PASS: original legacy-column error reproduced in alternate fixture; eligible archive/restore, Owner/Manager/Staff, all evidence guards, local master phone, secondary link, concurrency, audit preservation, stale-screen refusal, old/new fixed-account schema and won sale');
  }finally{await fixture.end();await db.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
