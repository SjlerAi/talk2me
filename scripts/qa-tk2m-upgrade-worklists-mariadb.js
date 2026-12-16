'use strict';
// Runs only on the disposable GitHub Actions MariaDB service. Never loads .env or CRM DB configuration.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const crypto=require('node:crypto');
const zlib=require('node:zlib');
const {execFileSync}=require('node:child_process');
const svc=require('../src/services/tk2m-upgrade-worklists');
const DATABASE='tk2m_upgrade_worklist_qa';
const manager={id:1,role:'manager'},staff={id:10,role:'staff'},other={id:20,role:'staff'};
const BEFORE='tk2m_upgrade_worklist_restore_before_qa',AFTER='tk2m_upgrade_worklist_restore_after_qa';
const oldTables=['staff_users','clients','client_assignments','staff_tasks','staff_task_comments','staff_task_workflow','staff_task_notifications','audit_log'];
const newTables=['tk2m_upgrade_worklists','tk2m_upgrade_worklist_items','tk2m_upgrade_worklist_events'];
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
async function fingerprint(db,tables){
 const result={};
 for(const table of tables){const [rows]=await db.query('SELECT * FROM `'+table+'` ORDER BY 1');result[table]={count:rows.length,digest:sha(JSON.stringify(rows))};}
 return result;
}
function backupSynthetic(){
 const container=process.env.QA_DB_CONTAINER;
 if(process.env.GITHUB_ACTIONS!=='true'||!(/^[a-f0-9]{12,64}$/.test(container||'')))throw Error('Disposable MariaDB container identity missing');
 const raw=execFileSync('docker',['exec','-e','MYSQL_PWD='+process.env.QA_DB_PASSWORD,container,'mariadb-dump','-uroot','--single-transaction','--quick','--skip-add-drop-table',DATABASE],{maxBuffer:16*1024*1024});
 assert.ok(raw.length>1000);
 const archive=zlib.gzipSync(raw),verified=zlib.gunzipSync(archive);assert.equal(sha(verified),sha(raw));
 return archive;
}
async function verifyRestore(config,archive,target,expected,expectLedger){
 if(![BEFORE,AFTER].includes(target))throw Error('Only isolated restore targets allowed');
 const admin=await mysql.createConnection(config);try{await admin.query('CREATE DATABASE '+target);}finally{await admin.end();}
 execFileSync('docker',['exec','-i','-e','MYSQL_PWD='+process.env.QA_DB_PASSWORD,process.env.QA_DB_CONTAINER,'mariadb','-uroot',target],{input:zlib.gunzipSync(archive),maxBuffer:16*1024*1024});
 const restore=mysql.createPool({...config,database:target,connectionLimit:2});
 try{
  const [[identity]]=await restore.query('SELECT DATABASE() db');assert.equal(identity.db,target);
  assert.deepEqual(await fingerprint(restore,Object.keys(expected)),expected);
  const [ledger]=await restore.execute('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME IN (?,?,?) ORDER BY TABLE_NAME',[target,...newTables]);
  assert.equal(ledger.length,expectLedger?3:0);
  const [[before]]=await restore.query("SELECT DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') due FROM crm_v_master_actionable_upgrades WHERE id=1");
  await restore.query("UPDATE clients SET next_upgrade_date='2099-01-01' WHERE id=1");
  const [[after]]=await restore.query("SELECT DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') due FROM crm_v_master_actionable_upgrades WHERE id=1");
  assert.notEqual(before.due,'2099-01-01');assert.equal(after.due,'2099-01-01','Restored view must read from the isolated restored schema');
 }finally{await restore.end();}
}
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('This transaction fixture is restricted to the disposable CI database');
 const config={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true};
 const admin=await mysql.createConnection(config);
 try{await admin.query('CREATE DATABASE '+DATABASE);}finally{await admin.end();}
 const db=mysql.createPool({...config,database:DATABASE,connectionLimit:5});
 try{
  const [[environment]]=await db.query('SELECT DATABASE() db');assert.equal(environment.db,DATABASE);
  await db.query("CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20),is_active TINYINT NOT NULL) ENGINE=InnoDB; CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB; CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,client_name VARCHAR(100),cell_number VARCHAR(30),account_number VARCHAR(30),package_name VARCHAR(100),handset VARCHAR(100),is_active TINYINT NOT NULL,previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,contract_term_months INT,override_next_date DATE NULL,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB; CREATE TABLE client_assignments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED,account_number VARCHAR(30),assigned_staff_id BIGINT UNSIGNED,is_active TINYINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,KEY(client_id),KEY(account_number)) ENGINE=InnoDB; CREATE VIEW crm_v_master_actionable_upgrades AS SELECT id,COALESCE(override_next_date,next_upgrade_date) next_upgrade_date FROM clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL");
  const taskSQL=fs.readFileSync(path.join(__dirname,'../migrations/014_staff_tasks_notifications.sql'),'utf8');await db.query(taskSQL);
  const auditSQL=fs.readFileSync(path.join(__dirname,'../migrations/019_v3_approvals_permissions_audit.sql'),'utf8');await db.query(auditSQL.slice(auditSQL.indexOf('CREATE TABLE IF NOT EXISTS audit_log')));
  await db.query("CREATE TABLE staff_task_workflow(task_id BIGINT UNSIGNED PRIMARY KEY,workflow_state VARCHAR(40),completed_by BIGINT UNSIGNED NULL,completed_at DATETIME NULL) ENGINE=InnoDB; CREATE TABLE staff_task_notifications(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,task_id BIGINT UNSIGNED,recipient_staff_id BIGINT UNSIGNED,actor_staff_id BIGINT UNSIGNED,event_type VARCHAR(50),notification_text VARCHAR(500),action_required TINYINT,is_read TINYINT DEFAULT 0,read_at DATETIME NULL,resolved_at DATETIME NULL) ENGINE=InnoDB");
  const migration=fs.readFileSync(path.join(__dirname,'../sql/ONE_OFF_111_tk2m_upgrade_worklists.sql'),'utf8');
  const statements=migration.split(/\r?\n/).filter(l=>!l.trimStart().startsWith('--')).join('\n').split(/;\s*(?:\r?\n|$)/).map(s=>s.trim()).filter(Boolean);
  assert.deepEqual(statements.map(s=>s.match(/^CREATE TABLE IF NOT EXISTS ([a-z][a-z0-9_]*)\s*\(/)?.[1]),newTables,'Only the three exact additive ledger tables are in scope');
  await db.query("INSERT INTO staff_users VALUES (1,'Synthetic Manager','manager',1),(10,'Synthetic Staff A','staff',1),(20,'Synthetic Staff B','staff',1)");
  const [[d]]=await db.query("SELECT DATE_FORMAT(CURRENT_DATE(),'%Y-%m-%d') today,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 25 MONTH),'%Y-%m-%d') old_previous,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 1 MONTH),'%Y-%m-%d') due,DATE_FORMAT(DATE_ADD(CURRENT_DATE(),INTERVAL 24 MONTH),'%Y-%m-%d') next");
  const customers=Array.from({length:57},(_,i)=>[i+1,'Synthetic Client '+(i+1),'070'+String(i+1).padStart(7,'0'),'SYNTHETIC','Test Package','Test Device',1,d.old_previous,d.due,d.due,24]);
  await db.query('INSERT INTO clients (id,client_name,cell_number,account_number,package_name,handset,is_active,previous_upgrade_date,next_upgrade_date,upgrade_date,contract_term_months) VALUES ?',[customers]);
  await db.query('INSERT INTO client_assignments (client_id,account_number,assigned_staff_id,is_active) VALUES ?',[customers.map(r=>[r[0],r[3],10,1])]);
  const preMigration=await fingerprint(db,oldTables);
  const preBackup=backupSynthetic();
  await verifyRestore(config,preBackup,BEFORE,preMigration,false);
  assert.deepEqual(await fingerprint(db,oldTables),preMigration,'Restore must not change source fixture');
  await db.query(migration);
  assert.deepEqual(await fingerprint(db,oldTables),preMigration,'Additive migration must preserve every pre-existing row');
  const report=ids=>({today:d.today,filters:{staff_id:'10',window:'overdue'},selected:ids.length,groups:[{key:'synthetic',name:'Synthetic Business',account:'SYNTHETIC',contact:{name:'Test Contact',phone:'0110000000',email:'test@example.invalid',note:'Synthetic confirmed'},lines:ids.map(i=>({id:i,next_date:d.due,assigned_staff_id:10}))}]});
  const send=(ids,key)=>svc.createAllocation(db,{actor:manager,recipientId:10,report:report(ids),requestKey:key.repeat(64)});
  await assert.rejects(()=>svc.createAllocation(db,{actor:staff,recipientId:10,report:report([1]),requestKey:'a'.repeat(64)}),/Management authorisation/);
  const sent=await Promise.all([send([1,2],'a'),send([1,2],'b')]);
  const first=sent.find(x=>x.created===2),duplicate=sent.find(x=>x.created===0);
  assert.ok(first);assert.equal(duplicate.already,2);
  const [[n]]=await db.query('SELECT COUNT(*) n FROM staff_tasks');assert.equal(Number(n.n),1);
  const replay=await svc.createAllocation(db,{actor:manager,recipientId:10,report:report([1,2]),requestKey:sent[0].created===2?'a'.repeat(64):'b'.repeat(64)});
  assert.equal(replay.id,first.id);assert.equal(replay.replayed,true);
  await assert.rejects(()=>svc.readWorklist(db,other,first.id),/not assigned/);
  let work=await svc.readWorklist(db,staff,first.id);assert.equal(work.counts.total,2);assert.equal(work.groups[0].contact,'Test Contact');
  await svc.markOpened(db,staff,work.list);await svc.markOpened(db,staff,work.list);
  const [[opens]]=await db.query("SELECT COUNT(*) n FROM staff_task_comments WHERE comment='Opened CRM upgrade worklist'");assert.equal(Number(opens.n),1);
  let a=work.groups[0].items.find(x=>Number(x.client_id)===1),b=work.groups[0].items.find(x=>Number(x.client_id)===2);
  const save=(actor,item,outcome,revision,extra={})=>svc.recordOutcome(db,{actor,worklistId:first.id,itemId:Number(item.id),input:{outcome,revision,note:'Synthetic test',...extra}});
  await assert.rejects(()=>save(other,a,'no_answer',1),/Only the assigned/);
  await save(staff,a,'no_answer',1,{actual_upgrade_date:d.today,term_months:24});
  let [[c1]]=await db.query("SELECT DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') prev,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') next FROM clients WHERE id=1");
  assert.deepEqual(c1,{prev:d.old_previous,next:d.due});
  await assert.rejects(()=>save(staff,a,'no_answer',1),/already been changed/);
  await assert.rejects(()=>save(staff,a,'follow_up',2),/follow-up date/);
  await save(staff,a,'follow_up',2,{follow_up_date:d.today});
  await save(staff,a,'upgraded',3,{actual_upgrade_date:d.today,term_months:24});
  [[c1]]=await db.query("SELECT DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') prev,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') next FROM clients WHERE id=1");
  assert.deepEqual(c1,{prev:d.today,next:d.next});
  work=await svc.readWorklist(db,staff,first.id);assert.equal(work.counts.completed,1);assert.equal(work.counts.outstanding,1);
  await db.query('UPDATE client_assignments SET assigned_staff_id=20 WHERE client_id=2');
  work=await svc.readWorklist(db,staff,first.id);assert.ok(work.groups.some(g=>g.items.some(r=>r.restricted&&!r.cell_number&&!r.contact_email)));
  assert.equal((await svc.readWorklist(db,manager,first.id)).counts.review,1);
  await assert.rejects(()=>save(staff,b,'upgraded',1,{actual_upgrade_date:d.today,term_months:24}),/no longer assigned/);
  await db.query('UPDATE client_assignments SET assigned_staff_id=10 WHERE client_id=2');
  await db.execute('UPDATE clients SET override_next_date=? WHERE id=2',[d.due]);
  await assert.rejects(()=>save(staff,b,'upgraded',1,{actual_upgrade_date:d.today,term_months:24}),/Nothing was saved/);
  const [[c2]]=await db.query("SELECT DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') prev,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') next FROM clients WHERE id=2");
  assert.deepEqual(c2,{prev:d.old_previous,next:d.due});
  await db.query('UPDATE clients SET override_next_date=NULL WHERE id=2');
  const result=await save(staff,b,'upgraded',1,{actual_upgrade_date:d.today,term_months:24});
  assert.equal(result.done,true);assert.equal(result.outstanding,0);
  const [[task]]=await db.execute("SELECT t.status,w.workflow_state FROM staff_tasks t JOIN staff_task_workflow w ON w.task_id=t.id WHERE t.id=?",[first.taskId]);
  assert.deepEqual(task,{status:'completed',workflow_state:'awaiting_sender_ack'});
  const [[events]]=await db.query('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_events');assert.equal(Number(events.n),4);
  const [[audits]]=await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='upgrade_worklist_contract_completed'");assert.equal(Number(audits.n),2);
  const large=await send(Array.from({length:55},(_,i)=>i+3),'c');assert.equal(large.created,55);
  await db.query(migration);
  const [[preserved]]=await db.query('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items');assert.equal(Number(preserved.n),57);
  const dashboard=await svc.dashboard(db,staff);assert.equal(dashboard.lists.length,2);assert.equal(dashboard.staff[0].completed,2);assert.equal(dashboard.staff[0].outstanding,55);
  await db.query("ALTER TABLE staff_users ADD deleted_at DATETIME NULL");
  // Real staff task, audit and worklist rows. A review must never invent a call.
  const queue=await svc.personalQueue(db,staff,{worklist:large.id});
  const line=queue.item,protectedTables=['clients','client_assignments','tk2m_upgrade_worklist_events'];
  const preservedData=await fingerprint(db,protectedTables);
  const submit=(actor,outcome,extra={})=>svc.recordOutcome(db,{actor,worklistId:large.id,itemId:line.id,input:{outcome,note:'Synthetic reason',revision:line.revision,...extra}});
  await assert.rejects(()=>submit(staff,'request_delete'),/single active CRM owner/);
  await db.query("INSERT INTO staff_users(id,full_name,role,is_active) VALUES (30,'Synthetic Owner','owner',1),(31,'Inactive Owner','owner',0)");
  for(const actor of [manager,other,{id:30,role:'owner'}])await assert.rejects(()=>submit(actor,'request_delete'),/assigned staff/);
  await assert.rejects(()=>submit(staff,'request_transfer'),/destination/);
  await assert.rejects(()=>submit(staff,'request_cancel',{note:'  '}),/reason/);
  await assert.rejects(()=>submit(staff,'request_delete',{term_months:24}),/contract change/);
  const concurrent=await Promise.allSettled([submit(staff,'request_delete',{assigned_to:1,client_id:1}),submit(staff,'request_delete')]);
  assert.equal(concurrent.filter(x=>x.status==='fulfilled').length,1);
  const taskId=concurrent.find(x=>x.status==='fulfilled').value.requestTaskId;
  const [reviews]=await db.execute("SELECT t.id,t.created_by,t.assigned_to,t.related_client_id,t.message FROM staff_tasks t JOIN staff_task_notifications n ON n.task_id=t.id WHERE n.event_type='upgrade_owner_request' AND n.recipient_staff_id=30");
  assert.equal(reviews.length,1);assert.equal(Number(reviews[0].id),taskId);
  assert.equal(Number(reviews[0].assigned_to),30);assert.equal(Number(reviews[0].created_by),staff.id);
  assert.equal(Number(reviews[0].related_client_id),line.client_id);assert.match(reviews[0].message,/Synthetic reason/);
  const pending=await svc.personalQueue(db,staff,{queue:'requests'});
  assert.equal(pending.item.reviewTaskId,taskId);assert.equal(pending.summary.requests,1);
  assert.equal(pending.summary.outstanding,55);assert.equal(pending.summary.ready,54);
  assert.equal(pending.item.awaitingOwner,true);assert.equal(pending.item.status,'pending');
  for(const action of ['request_delete','declined'])await assert.rejects(()=>submit(staff,action,{revision:pending.item.revision}),/waiting for owner/);
  await db.execute("UPDATE staff_tasks SET status='completed',completion_note='Keep line' WHERE id=?",[taskId]);
  const resumed=await svc.personalQueue(db,staff,{item:line.id});
  assert.equal(resumed.item.awaitingOwner,false);assert.equal(resumed.item.reviewTaskId,taskId);
  assert.equal(resumed.summary.ready,55);
  const transfer=await submit(staff,'request_transfer',{revision:resumed.item.revision,destination:'Synthetic Customer B'});
  const [[m]]=await db.execute('SELECT message FROM staff_tasks WHERE id=?',[transfer.requestTaskId]);
  assert.match(m.message,/Synthetic Customer B/);
  await db.execute("UPDATE staff_tasks SET status='cancelled' WHERE id=?",[transfer.requestTaskId]);
  await submit(staff,'request_cancel',{revision:resumed.item.revision+1});
  assert.deepEqual(await fingerprint(db,protectedTables),preservedData);
  console.log('TK2M_OWNER_LINE_REVIEW_MARIADB_PASS');
  const postMigration=await fingerprint(db,[...oldTables,...newTables]);
  const postBackup=backupSynthetic();
  await verifyRestore(config,postBackup,AFTER,postMigration,true);
  assert.deepEqual(await fingerprint(db,[...oldTables,...newTables]),postMigration,'Restoring a populated worklist must not change source customer or event data');
  console.log('TK2M_UPGRADE_WORKLIST_MARIADB_BACKUP_RESTORE_PASS before and after, exact row fingerprints, isolated view readback');
  console.log('TK2M_UPGRADE_WORKLIST_MARIADB_ATOMICITY_AND_ROLE_ISOLATION_PASS');
 }finally{await db.end();}
}
run().then(()=>{require('node:child_process').execFileSync(process.execPath,[require('node:path').join(__dirname,'qa-temporary-johnny-reassignment-mariadb.js')],{stdio:'inherit'});}).catch(e=>{console.error(e);process.exitCode=1;});
