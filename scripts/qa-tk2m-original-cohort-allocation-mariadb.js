'use strict';
// Actual isolated MariaDB transaction + scope verification. No application
// configuration, live environment variables, or real customer records loaded.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),mysql=require('mysql2/promise');
const svc=require('../src/services/tk2m-customer-package-allocation'),scope=require('../src/services/tk2m-cohort-line-scope');
const DATABASE='tk2m_original_cohort_allocation_qa';
const owner={id:1,role:'owner'},staff={id:4,role:'staff'};
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI MariaDB only');
 const config={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true,namedPlaceholders:true};
 const admin=await mysql.createConnection(config);try{await admin.query('CREATE DATABASE '+DATABASE);}finally{await admin.end();}
 const db=mysql.createPool({...config,database:DATABASE,connectionLimit:3});
 try{
  const [[env]]=await db.query('SELECT DATABASE() db');assert.equal(env.db,DATABASE);
  await db.query("CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,full_name VARCHAR(100),username VARCHAR(100),role VARCHAR(20),is_active TINYINT,deleted_at DATETIME,password_hash VARCHAR(100)) ENGINE=InnoDB; CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(100),client_name VARCHAR(100),id_number VARCHAR(30),cell_number VARCHAR(30),customer_type VARCHAR(20),lifecycle_status VARCHAR(20),line_status VARCHAR(20),package_name VARCHAR(100),next_upgrade_date DATE,is_active TINYINT,master_customer_key VARCHAR(100),master_account_number VARCHAR(100),master_link_state VARCHAR(100),KEY(account_id),KEY(account_number)) ENGINE=InnoDB; CREATE VIEW crm_v_master_clients AS SELECT * FROM clients; CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(100),account_number_normalised VARCHAR(100),display_name VARCHAR(100),account_status VARCHAR(20),assigned_staff_id BIGINT UNSIGNED,assigned_by BIGINT UNSIGNED,assignment_confirmed_at DATETIME,KEY(account_number_normalised)) ENGINE=InnoDB; CREATE TABLE client_assignments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED UNIQUE,account_number VARCHAR(100),assigned_staff_id BIGINT UNSIGNED,assigned_by BIGINT UNSIGNED,is_active TINYINT,assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,KEY(account_number,is_active)) ENGINE=InnoDB; CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(100),account_number_normalised VARCHAR(100),linked_client_id BIGINT UNSIGNED,linked_mobile_account_number VARCHAR(100),account_status VARCHAR(20),assigned_staff_id BIGINT UNSIGNED) ENGINE=InnoDB; CREATE TABLE data_change_requests(id BIGINT UNSIGNED PRIMARY KEY,request_type VARCHAR(30),record_id BIGINT UNSIGNED,client_id BIGINT UNSIGNED,account_number VARCHAR(100),status VARCHAR(30),requested_by BIGINT UNSIGNED) ENGINE=InnoDB; CREATE TABLE tk2m_upgrade_worklist_items(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,status VARCHAR(30)) ENGINE=InnoDB");
  await db.query("ALTER TABLE tk2m_upgrade_worklist_items ADD COLUMN worklist_id BIGINT UNSIGNED,ADD COLUMN revision INT DEFAULT 1,ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP; CREATE TABLE tk2m_upgrade_worklists(id BIGINT UNSIGNED PRIMARY KEY,recipient_staff_id BIGINT UNSIGNED,task_id BIGINT UNSIGNED) ENGINE=InnoDB; ALTER TABLE data_change_requests ADD COLUMN proposed_data_json TEXT,ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,ADD COLUMN reviewed_by BIGINT UNSIGNED,ADD COLUMN reviewed_at DATETIME,ADD COLUMN review_comment TEXT,ADD COLUMN applied_at DATETIME; CREATE TABLE staff_tasks(id BIGINT UNSIGNED PRIMARY KEY,type VARCHAR(30),title VARCHAR(100),message TEXT,status VARCHAR(30),assigned_to BIGINT UNSIGNED,related_client_id BIGINT UNSIGNED,seen_at DATETIME,completed_at DATETIME,completion_note TEXT) ENGINE=InnoDB; CREATE TABLE staff_task_comments(task_id BIGINT UNSIGNED,staff_id BIGINT UNSIGNED,comment TEXT) ENGINE=InnoDB; CREATE TABLE staff_task_notifications(task_id BIGINT UNSIGNED,resolved_at DATETIME,is_read TINYINT DEFAULT 0,read_at DATETIME) ENGINE=InnoDB; CREATE TABLE staff_task_workflow(task_id BIGINT UNSIGNED,workflow_state VARCHAR(30),completed_by BIGINT UNSIGNED,completed_at DATETIME,acknowledged_by BIGINT UNSIGNED,acknowledged_at DATETIME) ENGINE=InnoDB");
  const auditSQL=fs.readFileSync(path.join(__dirname,'../migrations/019_v3_approvals_permissions_audit.sql'),'utf8');
  await db.query(auditSQL.slice(auditSQL.indexOf('CREATE TABLE IF NOT EXISTS audit_log')));
  await db.query("INSERT INTO staff_users VALUES(1,'Gerda','qa-owner','owner',1,NULL,'fixture'),(4,'Synthetic Recipient','qa-recipient','staff',1,NULL,'fixture'),(5,'Synthetic Other','qa-other','staff',1,NULL,'fixture'),(9,'Stephan Le Roux','qa-owner2','owner',1,NULL,'fixture'),(99,'Test','test','staff',1,NULL,'fixture')");
  const rows=[],accounts=[],assignments=[],audits=[];let n=1;
  for(let i=1;i<=476;i++){
   const account='QA-'+i,ids=[];
   accounts.push([i,account,account,'Synthetic group '+i,'active',1,9,'2026-12-12 10:00:00']);
   for(let j=0;j<(i<=236?2:1);j++){
    const id=n++;ids.push(id);
    rows.push([id,i,account,'Synthetic group '+i,null,'QA-phone-'+id,'individual','client','active',j?'Premium':'Basic','2027-03-01',1,'QA-master-'+i,account,'linked']);
    assignments.push([id,account,1,9,1]);
   }
   audits.push([9,'temporary_johnny_individual_reassigned','clients',ids[0],'Synthetic original audit',JSON.stringify({source_staff_id:4,client_ids:ids,account_ids:[i]}),JSON.stringify({target_staff_id:1,client_ids:ids,account_ids:[i]}),'2026-12-12 10:00:00']);
  }
  assert.equal(rows.length,712);
  accounts.push([900,'QA-outside','QA-OUTSIDE','Synthetic outside','active',5,9,'2026-12-12 10:00:00']);
  rows.push([900,900,'QA-outside','Synthetic outside',null,'QA-outside-phone','individual','client','active','Outside package','2027-03-01',1,'QA-outside-master','QA-outside','linked']);
  assignments.push([900,'QA-outside',5,9,1]);
  await db.query('INSERT INTO customer_accounts VALUES ?',[accounts]);
  await db.query('INSERT INTO clients VALUES ?',[rows]);
  await db.query('INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES ?',[assignments]);
  await db.query('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,created_at) VALUES ?',[audits]);
  const list=await svc.snapshot(db,d=>svc.list(d,{source:'all',packages:'Premium'}));
  assert.equal(list.originalLines,712);assert.equal(list.originalGroups,476);assert.equal(list.totalLines,712);assert.equal(list.customerCount,236);
  assert.deepEqual(list.packages.map(p=>[p.label,p.count]),[['Basic',476],['Premium',236]]);
  assert.ok(!JSON.stringify(list).includes('Outside package'));assert.ok(!list.staff.some(s=>s.id===99));
  const before=await db.query('SELECT * FROM clients ORDER BY id');
  const preview=raw=>svc.snapshot(db,d=>svc.selection(d,owner,raw));
  const confirm=(p,actor=owner)=>svc.apply(db,actor,{actor:actor.id,ids:p.ids,source:p.source,target:p.target,mode:p.mode,fingerprint:p.fingerprint,expires:Date.now()+60000});
  const p=await preview({mode:'lines',source:1,target:4,ids:[1]});assert.deepEqual(p.accounts[0].nextAssignments,[[1,4],[2,1]]);
  await assert.rejects(()=>confirm(p,staff),/restricted/);
  await confirm(p);
  const [lineProof]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (1,2,900) ORDER BY client_id');
  assert.deepEqual(scope.mapping(lineProof),[[1,4],[2,1],[900,5]]);
  const [[canonical]]=await db.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=1');assert.equal(Number(canonical.assigned_staff_id),1);
  const [work]=await db.execute(`SELECT c.id FROM clients c JOIN client_assignments a ON a.is_active=1 AND a.assigned_staff_id=:staff AND (a.client_id=c.id OR (a.account_number=c.account_number AND ${scope.fallbackGuard('a')})) WHERE c.id IN (1,2,900) ORDER BY c.id`,{staff:4});
  assert.deepEqual(work.map(r=>Number(r.id)),[1]);
  const [gerdaWork]=await db.execute(`SELECT c.id FROM clients c JOIN client_assignments a ON a.is_active=1 AND a.assigned_staff_id=:staff AND (a.client_id=c.id OR (a.account_number=c.account_number AND ${scope.fallbackGuard('a')})) WHERE c.id IN (1,2,900) ORDER BY c.id`,{staff:1});
  assert.deepEqual(gerdaWork.map(r=>Number(r.id)),[2]);
  assert.equal(await scope.assertScopedLineAccess(db,1,staff),true);
  assert.equal(await scope.assertScopedLineAccess(db,2,staff),false);
  const guardConn=await db.getConnection();
  try{await guardConn.beginTransaction();await assert.rejects(()=>scope.rejectMixedAccountWrite(guardConn,[{id:1}],lineProof.filter(r=>Number(r.client_id)!==900)),/intentional line allocations/);await guardConn.rollback();}finally{guardConn.release();}
  await assert.rejects(()=>confirm(p),/source staff member|ownership changed|Selection changed/);
  await assert.rejects(()=>preview({mode:'lines',source:5,target:4,ids:[900]}),/Selection changed/);
  const reunite=await preview({mode:'whole',source:1,target:4,ids:[1]});
  assert.equal(reunite.count,1);assert.equal(reunite.accounts[0].nextCanonical,4);
  await confirm(reunite);
  const [[afterAccount]]=await db.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=1');assert.equal(Number(afterAccount.assigned_staff_id),4);
  const [afterLines]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (1,2,900) ORDER BY client_id');
  assert.deepEqual(scope.mapping(afterLines),[[1,4],[2,4],[900,5]]);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],before[0],'No customer, package, contract or line record modified');
  const [[markers]]=await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='tk2m_cohort_line_allocated'");assert.equal(Number(markers.n),2);
  const stale=await preview({mode:'whole',source:1,target:4,ids:[3]});
  await db.query("UPDATE clients SET package_name='Synthetic changed' WHERE id=3");
  await assert.rejects(()=>confirm(stale),/changed after review/);
  const [[unchanged]]=await db.query('SELECT assigned_staff_id FROM client_assignments WHERE client_id=3');assert.equal(Number(unchanged.assigned_staff_id),1);
  // Actual one-off reconciliation, using the exact same 712-line historic
  // fixture and a separate verified external consultant account.
  const recon=require('../src/services/tk2m-original-cohort-reconciliation');
  const personal=Array.from({length:10},(_,i)=>'900101000008'+i).find(svc.identity);
  await db.query('UPDATE clients SET id_number=? WHERE id IN (5,6,900)',[personal]);
  await db.query("UPDATE client_assignments SET updated_at='2026-12-12 10:00:00' WHERE client_id IN (5,6)");
  const beforeRecon=(await db.query('SELECT * FROM clients ORDER BY id'))[0];
  const outsideBefore=(await db.query('SELECT * FROM client_assignments WHERE client_id=900'))[0];
  const proposal=await recon.snapshot(db,d=>recon.plan(d,owner));
  assert.equal(proposal.eligibleLines,2);assert.equal(proposal.batchGroups,1);assert.equal(proposal.plans[0].target,5);
  const pending={actor:1,fingerprint:proposal.fingerprint,expires:Date.parse('2026-12-17T12:00:00Z')},applyAt=Date.parse('2026-12-14T13:00:00Z');
  await db.query('UPDATE customer_accounts SET assigned_staff_id=4 WHERE id=900');
  await assert.rejects(()=>recon.apply(db,owner,pending,applyAt),/changed after review/);
  await db.query('UPDATE customer_accounts SET assigned_staff_id=5 WHERE id=900');
  const result=await recon.apply(db,owner,pending,applyAt);assert.equal(result.lines,2);
  const [newAssignments]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (5,6,900) ORDER BY client_id');
  assert.deepEqual(scope.mapping(newAssignments),[[5,5],[6,5],[900,5]]);
  assert.deepEqual((await db.query('SELECT * FROM client_assignments WHERE client_id=900'))[0],outsideBefore);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],beforeRecon);
  await assert.rejects(()=>recon.apply(db,owner,pending,applyAt),/changed after review/);
  const remaining=await recon.snapshot(db,d=>recon.plan(d,owner));assert.equal(remaining.eligibleLines,0);
  console.log('TK2M_ORIGINAL_COHORT_RECONCILIATION_PASS exact_identity=true outsider_untouched=true stale_rollback=true replay_denied=true');
  // Actual operational transaction: worklist-only moves, a claim requires
  // owner approval, a fixed service requires approval and remains unchanged.
  const op=require('../src/services/tk2m-cohort-operational-reconciliation');
  await db.query("UPDATE client_assignments SET updated_at='2026-12-12 10:00:00' WHERE client_id BETWEEN 7 AND 16");
  await db.query("INSERT INTO staff_tasks(id,type,title,message,status,assigned_to,related_client_id) VALUES(101,'task','Synthetic upgrade work','Keep this task','unread',4,7),(102,'notification','Client claim awaiting approval','Synthetic request #201.','unread',1,9),(103,'notification','Client claim awaiting approval','Unrelated request #999.','unread',1,9)");
  await db.query("INSERT INTO tk2m_upgrade_worklists VALUES(101,4,101); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id) VALUES(101,7,'pending',101)");
  await db.query("INSERT INTO data_change_requests(id,request_type,record_id,client_id,account_number,status,requested_by,proposed_data_json) VALUES(201,'claim_client',9,9,'QA-5','pending_owner',5,'{\"claimant_id\":5,\"account_id\":5,\"linked_client_ids\":[9,10]}')");
  await db.query("INSERT INTO staff_task_notifications(task_id) VALUES(102),(103); INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(102,'open'),(103,'open'); INSERT INTO fixed_accounts VALUES(301,6,'QA-6','QA-6',11,'QA-6','active',5)");
  const preOperational=(await db.query('SELECT * FROM clients ORDER BY id'))[0],preWork=(await db.query('SELECT * FROM tk2m_upgrade_worklist_items'))[0],preFixed=(await db.query('SELECT * FROM fixed_accounts'))[0];
  const opPreview=()=>op.snapshot(db,d=>op.plan(d,owner));
  const applyOp=(p,kind,group)=>op.apply(db,owner,{actor:1,kind,group,fingerprint:kind==='auto'?p.fingerprint:p.approvals.find(e=>e.id===group).revision,expires:Date.parse('2026-12-17T12:00:00Z')},applyAt);
  const first=await opPreview();assert.equal(first.batchLines,2);assert.equal(first.buckets.approval.lines,4);
  await db.query("UPDATE tk2m_upgrade_worklists SET recipient_staff_id=5 WHERE id=101");
  await assert.rejects(()=>applyOp(first,'auto'),/changed after review/);
  await db.query("UPDATE tk2m_upgrade_worklists SET recipient_staff_id=4 WHERE id=101");
  assert.equal((await applyOp(first,'auto')).lines,2);
  assert.deepEqual((await db.query('SELECT * FROM tk2m_upgrade_worklist_items'))[0],preWork);
  const [autoLines]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (7,8,9,10,11,12,900) ORDER BY client_id');
  assert.deepEqual(scope.mapping(autoLines),[[7,4],[8,4],[9,1],[10,1],[11,1],[12,1],[900,5]]);
  const claimReview=await opPreview();assert.equal(claimReview.batchLines,0);
  assert.equal((await applyOp(claimReview,'approval',9)).lines,2);
  const [[request]]=await db.query('SELECT status,reviewed_by FROM data_change_requests WHERE id=201');assert.equal(request.status,'applied');assert.equal(Number(request.reviewed_by),1);
  const [tasks]=await db.query('SELECT id,status FROM staff_tasks ORDER BY id');assert.deepEqual(tasks.map(t=>[Number(t.id),t.status]),[[101,'unread'],[102,'completed'],[103,'unread']]);
  const [notes]=await db.query('SELECT task_id,is_read FROM staff_task_notifications ORDER BY task_id');assert.deepEqual(notes.map(t=>[Number(t.task_id),Number(t.is_read)]),[[102,1],[103,0]]);
  const fixedReview=await opPreview();assert.equal((await applyOp(fixedReview,'approval',11)).lines,2);
  assert.deepEqual((await db.query('SELECT * FROM fixed_accounts'))[0],preFixed);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],preOperational);
  const [finalOps]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (7,8,9,10,11,12,900) ORDER BY client_id');assert.deepEqual(scope.mapping(finalOps),[[7,4],[8,4],[9,5],[10,5],[11,5],[12,5],[900,5]]);
  assert.equal((await opPreview()).buckets.approval.lines,0);
  await assert.rejects(()=>applyOp(claimReview,'approval',9),/changed after review/);
  console.log('TK2M_OPERATIONAL_COHORT_PASS worklist_unchanged=true claims_approved_only=true fixed_unchanged=true unrelated_preserved=true stale_rollback=true');
  await db.query("UPDATE clients SET account_id=2,account_number='QA-2',master_account_number='QA-2' WHERE id=900");
  await assert.rejects(()=>preview({mode:'whole',source:1,target:4,ids:[3]}),/unresolved ownership/);
  console.log('TK2M_ORIGINAL_712_COHORT_MARIADB_PASS partial_line_scope=true reunification=true outsider_denied=true stale_rollback=true preserved=true');
 }finally{await db.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
