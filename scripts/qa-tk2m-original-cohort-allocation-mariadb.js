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
  await db.query("ALTER TABLE tk2m_upgrade_worklists MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,ADD COLUMN created_by BIGINT UNSIGNED DEFAULT 1,ADD COLUMN request_key CHAR(64) UNIQUE,ADD COLUMN report_date DATE DEFAULT '2026-12-12',ADD COLUMN window_filter VARCHAR(30) DEFAULT '30'; ALTER TABLE staff_tasks MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,ADD COLUMN priority VARCHAR(30),ADD COLUMN created_by BIGINT UNSIGNED,ADD COLUMN due_at DATETIME,ADD COLUMN email_status VARCHAR(30); ALTER TABLE staff_task_notifications ADD COLUMN recipient_staff_id BIGINT UNSIGNED,ADD COLUMN actor_staff_id BIGINT UNSIGNED,ADD COLUMN event_type VARCHAR(30),ADD COLUMN notification_text TEXT,ADD COLUMN action_required TINYINT DEFAULT 0; ALTER TABLE tk2m_upgrade_worklist_items ADD COLUMN last_note TEXT,ADD COLUMN follow_up_date DATE");
  await db.query("CREATE TABLE tk2m_upgrade_worklist_events(id BIGINT UNSIGNED PRIMARY KEY,item_id BIGINT UNSIGNED,actor_staff_id BIGINT UNSIGNED,revision INT,outcome VARCHAR(30),note TEXT,follow_up_date DATE,recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB; CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,staff_id BIGINT UNSIGNED,assigned_staff_id BIGINT UNSIGNED,completed_by BIGINT UNSIGNED,status VARCHAR(30),created_at DATETIME,updated_at DATETIME,completed_at DATETIME,action_taken TEXT) ENGINE=InnoDB");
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
  await db.query("INSERT INTO tk2m_upgrade_worklists(id,recipient_staff_id,task_id) VALUES(101,4,101); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id) VALUES(101,7,'pending',101)");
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
  // Actual owner-holding worklist transfer: one selected item moves, its
  // outcome/follow-up and unrelated item remain intact. No false upgrade.
  const consultants=require('../src/services/tk2m-cohort-consultant-allocation');
  await db.query("INSERT INTO staff_tasks(id,type,title,message,status,assigned_to,created_by) VALUES(104,'task','Upgrade worklist — 2026-12-12','Owner holding work','in_progress',1,1); INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(104,'in_progress'); INSERT INTO staff_task_notifications(task_id,recipient_staff_id,is_read) VALUES(104,1,0); INSERT INTO tk2m_upgrade_worklists(id,recipient_staff_id,task_id,created_by) VALUES(104,1,104,1); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id,last_note,follow_up_date) VALUES(104,13,'follow_up',104,'Existing note','2026-12-15'),(105,15,'pending',104,NULL,NULL); INSERT INTO data_change_requests(id,request_type,record_id,client_id,account_number,status,requested_by,proposed_data_json) VALUES(202,'claim_client',13,13,'QA-7','pending_owner',4,'{\"claimant_id\":4,\"account_id\":7,\"linked_client_ids\":[13,14]}')");
  await db.query("INSERT INTO tk2m_upgrade_worklist_events(id,item_id,actor_staff_id,revision,outcome,note,follow_up_date) VALUES(1,104,1,1,'follow_up','Existing note','2026-12-15')");
  const eventBefore=(await db.query('SELECT * FROM tk2m_upgrade_worklist_events'))[0];
  const consultPreview=()=>consultants.snapshot(db,d=>consultants.plan(d,owner));
  const beforeHandoff=await consultPreview();
  assert.equal(beforeHandoff.batchLines,2);assert.equal(beforeHandoff.batch[0].target,4);
  const consultPending={actor:1,fingerprint:beforeHandoff.fingerprint,expires:Date.parse('2026-12-17T12:00:00Z')};
  await db.query("UPDATE tk2m_upgrade_worklist_items SET revision=2 WHERE id=104");
  await assert.rejects(()=>consultants.apply(db,owner,consultPending,applyAt),/changed after review/);
  await db.query("UPDATE tk2m_upgrade_worklist_items SET revision=1 WHERE id=104");
  // Refresh after intentionally changing the audit timestamp.
  const fresh=await consultPreview();const done=await consultants.apply(db,owner,{...consultPending,fingerprint:fresh.fingerprint},applyAt);assert.equal(done.lines,2);assert.equal(done.handedOver.items,1);
  const [[moved]]=await db.query("SELECT i.*,w.recipient_staff_id,w.task_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.id=104");
  assert.equal(Number(moved.recipient_staff_id),4);assert.notEqual(Number(moved.worklist_id),104);assert.equal(moved.status,'follow_up');assert.equal(moved.last_note,'Existing note');assert.equal(Number(moved.revision),2);
  const [[untouched]]=await db.query("SELECT worklist_id,status FROM tk2m_upgrade_worklist_items WHERE id=105");assert.equal(Number(untouched.worklist_id),104);assert.equal(untouched.status,'pending');
  const [[oldTask]]=await db.query("SELECT status FROM staff_tasks WHERE id=104");assert.equal(oldTask.status,'in_progress');
  const [[claim202]]=await db.query("SELECT status FROM data_change_requests WHERE id=202");assert.equal(claim202.status,'applied');
  const afterHandoff=await consultPreview();assert.ok(afterHandoff.allocated.some(r=>r.staffId===4&&r.lines.some(l=>l.group===13)));
  assert.equal(afterHandoff.batchLines,0);
  // Manual allocation of remaining owner-held work now follows the same writer.
  const manual=await preview({mode:'whole',source:1,target:5,ids:[15]});assert.equal(manual.count,2);await confirm(manual);
  const [[remainingMoved]]=await db.query("SELECT i.status,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.id=105");assert.equal(remainingMoved.status,'pending');assert.equal(Number(remainingMoved.recipient_staff_id),5);
  const [[closedTask]]=await db.query("SELECT status,completion_note FROM staff_tasks WHERE id=104");assert.equal(closedTask.status,'completed');assert.match(closedTask.completion_note,/No upgrade outcome was changed/);
  const [[handoffAudits]]=await db.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='upgrade_worklist_handed_over'");assert.equal(Number(handoffAudits.n),2);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],preOperational);
  assert.deepEqual((await db.query('SELECT * FROM tk2m_upgrade_worklist_events'))[0],eventBefore);
  // Competing claim and dispatched upgrade recipient: owner decision only.
  await db.query("UPDATE client_assignments SET updated_at='2026-12-12 10:00:00' WHERE client_id IN (17,18); INSERT INTO staff_tasks(id,type,title,message,status,assigned_to,created_by) VALUES(501,'task','Upgrade worklist — 2026-12-12','Existing consultant work','unread',4,1); INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(501,'active'); INSERT INTO staff_task_notifications(task_id,recipient_staff_id,is_read) VALUES(501,4,0); INSERT INTO tk2m_upgrade_worklists(id,recipient_staff_id,task_id,created_by) VALUES(501,4,501,1); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id) VALUES(501,17,'pending',501); INSERT INTO data_change_requests(id,request_type,record_id,client_id,account_number,status,requested_by,proposed_data_json) VALUES(203,'claim_client',17,17,'QA-9','pending_owner',5,'{\"claimant_id\":5,\"account_id\":9,\"linked_client_ids\":[17,18]}'),(204,'claim_client',18,18,'QA-9','pending_owner',4,'{\"claimant_id\":4,\"account_id\":9,\"linked_client_ids\":[17,18]}')");
  const conflict=await consultPreview();assert.equal(conflict.batchLines,0);assert.equal(conflict.totals.conflict,2);
  const option=conflict.decisions.find(e=>e.id===17&&e.target===5);assert.ok(option);
  const decision={...consultPending,kind:'decision',group:17,target:5,reason:'Synthetic owner decision',fingerprint:option.revision};
  await assert.rejects(()=>consultants.apply(db,owner,{...decision,reason:''},applyAt),/reason/);
  assert.equal((await consultants.apply(db,owner,decision,applyAt)).lines,2);
  const [resolvedClaims]=await db.query('SELECT id,status FROM data_change_requests WHERE id IN (203,204) ORDER BY id');assert.deepEqual(resolvedClaims.map(r=>[Number(r.id),r.status]),[[203,'applied'],[204,'rejected']]);
  const [[movedConflict]]=await db.query("SELECT i.status,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.id=501");assert.equal(movedConflict.status,'pending');assert.equal(Number(movedConflict.recipient_staff_id),5);
  await assert.rejects(()=>consultants.apply(db,owner,decision,applyAt),/changed/);
  console.log('TK2M_CONSULTANT_HANDOVER_PASS selected_only=true existing_history=true owner_task_closed_only_when_empty=true claim_applied=true manual_handover=true explicit_conflict_decision=true');
  // Five isolated historical activity sources: each covers a different
  // original customer group. All timestamps precede the holding transfer.
  await db.query("UPDATE client_assignments SET updated_at='2026-12-12 10:00:00' WHERE client_id BETWEEN 19 AND 28; INSERT INTO staff_tasks(id,type,title,message,status,assigned_to,created_by,related_client_id,completed_at) VALUES(601,'task','Synthetic historical upgrade','Done','completed',1,1,NULL,'2026-12-11 10:00:00'),(602,'task','Synthetic completed work','Done','completed',5,1,23,'2026-12-11 10:00:00'); INSERT INTO staff_task_workflow(task_id,workflow_state,completed_by,completed_at) VALUES(601,'accepted',1,'2026-12-11 10:00:00'),(602,'accepted',5,'2026-12-11 10:00:00'); INSERT INTO tk2m_upgrade_worklists(id,recipient_staff_id,task_id,created_by) VALUES(601,1,601,1); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id) VALUES(601,19,'upgraded',601); INSERT INTO tk2m_upgrade_worklist_events(id,item_id,actor_staff_id,revision,outcome,recorded_at) VALUES(601,601,5,1,'upgraded','2026-12-11 10:00:00'); INSERT INTO inquiries VALUES(601,21,5,5,5,'resolved','2026-12-11 09:00:00','2026-12-11 10:00:00','2026-12-11 10:00:00','Synthetic work'); INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,created_at) VALUES(5,'customer_details_updated','clients',25,'Synthetic work','{}','{\"changed_fields\":[\"package_name\"]}','2026-12-11 10:00:00'),(1,'client_assignment_changed','clients',27,'Synthetic explicit assignment','{}','{\"scope\":\"client\",\"assigned_staff_id\":5}','2026-12-11 10:00:00')");
  const hist=await consultPreview();assert.equal(hist.batchLines,10);assert.ok(hist.batch.every(e=>e.target===5));assert.equal(Object.values(hist.historicalCoverage).reduce((n,r)=>n+r.lines,0),5);
  const beforeHistorical=(await db.query('SELECT * FROM clients ORDER BY id'))[0],beforeHistoricalEvents=(await db.query('SELECT * FROM tk2m_upgrade_worklist_events'))[0];
  const historicalPending={...consultPending,fingerprint:hist.fingerprint};
  await db.query("UPDATE inquiries SET completed_by=4 WHERE id=601");
  await assert.rejects(()=>consultants.apply(db,owner,historicalPending,applyAt),/changed after review/);
  await db.query("UPDATE inquiries SET completed_by=5 WHERE id=601");
  const checked=await consultPreview();assert.equal((await consultants.apply(db,owner,{...historicalPending,fingerprint:checked.fingerprint},applyAt)).lines,10);
  const [historicalOwners]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id BETWEEN 19 AND 28 ORDER BY client_id');assert.equal(historicalOwners.length,10);assert.ok(historicalOwners.every(r=>Number(r.assigned_staff_id)===5));
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],beforeHistorical);
  assert.deepEqual((await db.query('SELECT * FROM tk2m_upgrade_worklist_events'))[0],beforeHistoricalEvents);
  assert.equal((await consultPreview()).batchLines,0);
  // The immediate-claim audit and the verified legacy approval also count
  // as explicit historical assignments, not merely old holding ownership.
  await db.query("UPDATE client_assignments SET updated_at='2026-12-12 10:00:00' WHERE client_id BETWEEN 29 AND 32; INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,created_at) VALUES(5,'client_claim_applied','clients',29,'Synthetic prior claim','{}','{\"assigned_staff_id\":5,\"client_ids\":[29,30],\"account_id\":15}','2026-12-11 09:00:00'); INSERT INTO data_change_requests(id,request_type,record_id,client_id,account_number,status,requested_by,proposed_data_json,reviewed_by,reviewed_at,applied_at) VALUES(301,'claim_client',31,31,'QA-16','applied',5,'{}',1,'2026-12-11 09:00:00','2026-12-11 09:00:00'); INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json,created_at) VALUES(1,'legacy_client_claim_approved','data_change_requests',301,'Synthetic prior approval','{}','{\"resulting_assignment\":{\"staff_id\":5,\"client_ids\":[31,32],\"account_id\":16}}','2026-12-11 09:00:00')");
  const claimHistory=await consultPreview();assert.equal(claimHistory.batchLines,4);assert.equal(claimHistory.historicalCoverage.ownership.lines,4);
  assert.equal((await consultants.apply(db,owner,{...consultPending,fingerprint:claimHistory.fingerprint},applyAt)).lines,4);
  assert.equal((await consultPreview()).batchLines,0);
  console.log('TK2M_HISTORICAL_CONSULTANT_EVIDENCE_PASS all_five_sources=true exact_scope=true stale_rollback=true history_preserved=true approved_claim_history=true');
  await db.query("UPDATE clients SET account_id=2,account_number='QA-2',master_account_number='QA-2' WHERE id=900");
  await assert.rejects(()=>preview({mode:'whole',source:1,target:4,ids:[3]}),/unresolved ownership/);
  console.log('TK2M_ORIGINAL_712_COHORT_MARIADB_PASS partial_line_scope=true reunification=true outsider_denied=true stale_rollback=true preserved=true');
  // Complete transfer: selected original customer spans a deliberately split
  // canonical account, nonmatching package, outside verified account and fixed
  // service. An unrelated record must remain unchanged.
  const personal2=Array.from({length:10},(_,i)=>'900102000008'+i).find(svc.identity);
  await db.query("ALTER TABLE fixed_accounts ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP");
  await db.query("UPDATE clients SET id_number=? WHERE id IN (33,34)",[personal2]);
  await db.query("INSERT INTO customer_accounts VALUES(901,'QA-901','QA-901','Synthetic linked','active',4,9,NOW()),(902,'QA-902','QA-902','Synthetic unrelated','active',4,9,NOW())");
  await db.query("INSERT INTO clients VALUES(901,901,'QA-901','Synthetic linked',?,'QA-phone-901','individual','client','active','Other package','2027-03-01',1,'QA-master-901','QA-901','linked'),(902,902,'QA-902','Synthetic unrelated',NULL,'QA-phone-902','individual','client','active','Other package','2027-03-01',1,'QA-master-902','QA-902','linked')",[personal2]);
  await db.query("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(901,'QA-901',4,9,1),(902,'QA-902',4,9,1)");
  const split=await preview({mode:'lines',source:1,target:4,ids:[33]});await confirm(split);
  await db.query("INSERT INTO fixed_accounts(id,account_id,account_number,account_number_normalised,linked_client_id,linked_mobile_account_number,account_status,assigned_staff_id) VALUES(901,17,'QA-fixed-901','QA-FIXED-901',33,'QA-17','active',1)");
  await db.query("INSERT INTO staff_tasks(id,type,title,message,status,assigned_to,created_by) VALUES(901,'task','Upgrade worklist','Synthetic open work','unread',4,1); INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(901,'active'); INSERT INTO tk2m_upgrade_worklists(id,recipient_staff_id,task_id,created_by) VALUES(901,4,901,1); INSERT INTO tk2m_upgrade_worklist_items(id,client_id,status,worklist_id) VALUES(901,33,'pending',901)");
  const completePreview=(ids=[33])=>svc.snapshot(db,d=>svc.completeSelection(d,owner,{mode:'complete',target:5,ids,packages:'Premium'}),{complete:true});
  const completeConfirm=(p,actor=owner)=>svc.applyComplete(db,actor,{actor:actor.id,ids:p.ids,mode:p.mode,target:p.target,destinations:p.destinations,fingerprint:p.fingerprint,expires:Date.now()+60000});
  const complete=await completePreview();
  assert.equal(complete.count,3);assert.equal(complete.fixedCount,1);
  assert.deepEqual(complete.groups[0].lines.map(l=>l.id),[33,34,901]);
  await assert.rejects(()=>completePreview([902]),/Original customer selection/);
  await assert.rejects(()=>completeConfirm(complete,staff),/restricted/);
  await db.query("UPDATE clients SET package_name='Synthetic changed outside' WHERE id=901");
  await assert.rejects(()=>completeConfirm(complete),/changed after review/);
  const freshComplete=await completePreview(),beforeComplete=(await db.query('SELECT * FROM clients ORDER BY id'))[0],unrelatedBefore=(await db.query('SELECT * FROM client_assignments WHERE client_id=902'))[0];
  const beforeFailedWrite=(await db.query('SELECT * FROM client_assignments ORDER BY id'))[0],beforeFailedAccount=(await db.query('SELECT * FROM customer_accounts ORDER BY id'))[0];
  await db.query("CREATE TRIGGER qa_refuse_fixed_move BEFORE UPDATE ON fixed_accounts FOR EACH ROW BEGIN IF OLD.id=901 AND NEW.assigned_staff_id=5 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic fixed transfer refused'; END IF; END");
  try{await assert.rejects(()=>completeConfirm(freshComplete),/Synthetic fixed transfer refused/);}finally{await db.query('DROP TRIGGER qa_refuse_fixed_move');}
  assert.deepEqual((await db.query('SELECT * FROM client_assignments ORDER BY id'))[0],beforeFailedWrite);
  assert.deepEqual((await db.query('SELECT * FROM customer_accounts ORDER BY id'))[0],beforeFailedAccount);
  const outcome=await completeConfirm(freshComplete);assert.equal(outcome.lines,3);assert.equal(outcome.fixedCount,1);assert.equal(outcome.movedLines,3);assert.equal(outcome.movedFixed,1);
  const [completedLines]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (33,34,901,902) ORDER BY client_id');
  assert.deepEqual(scope.mapping(completedLines),[[33,5],[34,5],[901,5],[902,4]]);
  const [completedAccounts]=await db.query('SELECT id,assigned_staff_id FROM customer_accounts WHERE id IN (17,901,902) ORDER BY id');
  assert.deepEqual(completedAccounts.map(r=>[Number(r.id),Number(r.assigned_staff_id)]),[[17,5],[901,5],[902,4]]);
  const [[completedFixed]]=await db.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id=901');assert.equal(Number(completedFixed.assigned_staff_id),5);
  const [[completedWork]]=await db.query('SELECT i.status,w.recipient_staff_id FROM tk2m_upgrade_worklist_items i JOIN tk2m_upgrade_worklists w ON w.id=i.worklist_id WHERE i.id=901');assert.equal(completedWork.status,'pending');assert.equal(Number(completedWork.recipient_staff_id),5);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],beforeComplete);
  assert.deepEqual((await db.query('SELECT * FROM client_assignments WHERE client_id=902'))[0],unrelatedBefore);
  await assert.rejects(()=>completeConfirm(freshComplete),/changed after review/);
  const batch=await completePreview([33,35]);assert.equal(batch.count,5);assert.equal(batch.fixedCount,1);assert.equal(batch.movedLines,2);assert.equal(batch.movedFixed,0);
  const batchResult=await completeConfirm(batch);assert.equal(batchResult.movedLines,2);
  const [batchProof]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (33,34,35,36,901,902) ORDER BY client_id');assert.deepEqual(scope.mapping(batchProof),[[33,5],[34,5],[35,5],[36,5],[901,5],[902,4]]);
  // Mixed recipients must commit as one transaction, including rollback
  // of the first recipient if a later selected fixed service is refused.
  const mixedPreview=()=>svc.snapshot(db,d=>svc.completeSelection(d,owner,{mode:'mixed',destinations:[[33,4],[35,1]]}),{complete:true});
  const mixed=await mixedPreview();assert.equal(mixed.groups.length,2);assert.equal(mixed.count,5);assert.equal(mixed.fixedCount,1);
  assert.deepEqual(mixed.groups.map(g=>[g.id,g.target]),[[33,4],[35,1]]);
  const beforeMixed=(await db.query('SELECT * FROM client_assignments ORDER BY id'))[0];
  const beforeMixedAccounts=(await db.query('SELECT * FROM customer_accounts ORDER BY id'))[0];
  await db.query("CREATE TRIGGER qa_refuse_second_recipient BEFORE UPDATE ON client_assignments FOR EACH ROW BEGIN IF OLD.client_id=35 AND NEW.assigned_staff_id=1 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic second recipient refused'; END IF; END");
  try{await assert.rejects(()=>completeConfirm(mixed),/Synthetic second recipient refused/);}finally{await db.query('DROP TRIGGER qa_refuse_second_recipient');}
  assert.deepEqual((await db.query('SELECT * FROM client_assignments ORDER BY id'))[0],beforeMixed);
  assert.deepEqual((await db.query('SELECT * FROM customer_accounts ORDER BY id'))[0],beforeMixedAccounts);
  const [[fixedAfterRollback]]=await db.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id=901');assert.equal(Number(fixedAfterRollback.assigned_staff_id),5);
  const resultMixed=await completeConfirm(mixed);assert.equal(resultMixed.customers,2);assert.equal(resultMixed.recipients.length,2);
  const [mixedProof]=await db.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE client_id IN (33,34,35,36,901,902) ORDER BY client_id');assert.deepEqual(scope.mapping(mixedProof),[[33,4],[34,4],[35,1],[36,1],[901,4],[902,4]]);
  const [[mixedFixed]]=await db.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id=901');assert.equal(Number(mixedFixed.assigned_staff_id),4);
  await assert.rejects(()=>completeConfirm(mixed),/changed after review/);
  // Permanent full-CRM reporting: actual disposable MariaDB schema and
  // consistent read-only snapshot, not the temporary cohort fixture totals.
  await db.query("ALTER TABLE fixed_accounts ADD COLUMN customer_name VARCHAR(100); CREATE TABLE fixed_services(id BIGINT UNSIGNED PRIMARY KEY,fixed_account_id BIGINT UNSIGNED,package_name VARCHAR(100),service_status VARCHAR(20)) ENGINE=InnoDB");
  await db.query("UPDATE fixed_accounts SET customer_name='Synthetic fixed customer' WHERE id=901; INSERT INTO fixed_services VALUES (101,901,'Fibre','active'),(102,901,'Fibre','active'),(103,901,'Cancelled fibre','cancelled')");
  await db.query("INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,created_at) VALUES(1,'mobile_line_approved','clients',33,'QA recorded gain','2026-12-15 10:00:00'),(1,'fixed_service_approved','fixed_services',101,'QA fixed gain','2026-12-15 10:00:00')");
  await db.query("UPDATE clients SET line_status='unknown' WHERE id IN (33,34,901); UPDATE clients SET line_status='cancelled' WHERE id=902");
  const portfolio=require('../src/services/tk2m-staff-client-portfolio'),pf=portfolio.filters({},'2026-12-15');
  const tables=['clients','client_assignments','customer_accounts','fixed_accounts','fixed_services','audit_log'];
  const snapshotRows=async()=>{const rows={};for(const t of tables)rows[t]=(await db.query('SELECT * FROM '+t+' ORDER BY id'))[0];return rows;};
  const beforePortfolio=await snapshotRows(),overview=await portfolio.load(db,pf,owner);
  const [[countMobile]]=await db.query('SELECT COUNT(*) n FROM clients');
  const [[currentMobile]]=await db.query("SELECT COUNT(*) n FROM clients WHERE is_active=1 AND lifecycle_status='client' AND COALESCE(line_status,'unknown') IN ('active','unknown','')");
  assert.equal(overview.total.mobile,Number(countMobile.n));assert.ok(overview.total.mobile>712);
  assert.equal(overview.total.unknownStatus,3);assert.equal(overview.total.fixed,3);assert.equal(overview.total.total,overview.total.mobile+3);assert.equal(overview.total.current,Number(currentMobile.n)+2);assert.equal(overview.total.current+overview.total.historical+overview.total.prospects,overview.total.total);assert.equal(overview.total.newServices,2);
  assert.equal(overview.rows.reduce((n,r)=>n+r.total,0),overview.total.total);
  const detail=await portfolio.load(db,{...pf,staff:4,pkg:'fibre'},owner);assert.equal(detail.matchingCustomers,1);assert.equal(detail.matchingServices,2);
  assert.equal(detail.selectedStaff.fixed,3);assert.equal(detail.detail[0].services.filter(s=>s.type==='Fixed').length,2);
  const multi=await portfolio.load(db,portfolio.filters({staff:'4',packages:['fibre','cancelled fibre'],period:'d7'},'2026-12-15'),owner);
  assert.equal(multi.matchingServices,3);assert.equal(multi.scopeTotal.total,3);assert.equal(multi.total.total,overview.total.total);
  const other=await portfolio.load(db,{...multi.filters,staff:5},owner);
  assert.equal(other.matchingServices,0);assert.equal(other.scopeTotal.total,0);assert.equal(other.breakdown.length,2);assert.ok(other.breakdown.every(p=>p.total===0));
  assert.equal(overview.total.activeMobile,Number(currentMobile.n));assert.ok(overview.total.cancelledMobile>=1);
  const historical=await portfolio.load(db,{...pf,staff:4,status:'historical',pkg:'cancelled fibre'},owner);assert.equal(historical.matchingServices,1);assert.equal(historical.total.total,overview.total.total);
  const today=await portfolio.load(db,portfolio.filters({period:'today'},'2026-12-15'),owner);assert.equal(today.total.total,overview.total.total);assert.equal(today.total.newServices,2);
  await assert.rejects(()=>portfolio.load(db,pf,staff),/Management access required/);
  await assert.rejects(()=>portfolio.load(db,pf,{id:4,role:'manager'}),/Management access required/);
  assert.deepEqual(await snapshotRows(),beforePortfolio);
  console.log('TK2M_STAFF_PORTFOLIO_REAL_MARIADB_PASS full_crm=true fixed_services=true recorded_gains=true roles=true readonly=true');
  console.log('TK2M_MIXED_RECIPIENT_BATCH_PASS distinct_recipients=true whole_customer=true atomic_rollback=true fixed=true');
  console.log('TK2M_COMPLETE_CUSTOMER_TRANSFER_PASS split=true verified_outside=true fixed=true non_owner_worklist=true unrelated_preserved=true stale_rejected=true');
 }finally{await db.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
