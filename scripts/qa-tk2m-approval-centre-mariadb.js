'use strict';
// Real route handlers, disposable MariaDB, synthetic rows only.
// Test native mysql2 JSON objects as well as MariaDB text and Buffer results.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const Module=require('node:module');
const mysql=require('mysql2/promise');
const ejs=require('ejs');
const {decodeProposal,ownershipConflict,requiresOwner}=require('../src/services/approval-proposal');
const DB='tk2m_approval_centre_qa';
const owner={id:1,role:'owner',full_name:'Synthetic Owner'};
const manager={id:2,role:'manager',full_name:'Synthetic Manager'};
const staff={id:3,role:'staff',full_name:'Synthetic Staff'};
const admin={id:6,role:'admin',full_name:'Synthetic Admin'};
const reviewer={id:8,role:'staff',full_name:'Synthetic Delegated Reviewer'};
const token='a'.repeat(64);
const claimant={id:4,role:'staff',full_name:'Synthetic Claimant'};
const old={id:5,role:'staff',full_name:'Synthetic Current Staff'};
const fixtureSecret='synthetic-ci-only-not-a-production-secret';
const sqlFile=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
function route(router,method,pattern){
  const layer=router.stack.find(x=>x.route?.path===pattern&&x.route.methods[method]);
  assert.ok(layer,'Missing actual '+method+' '+pattern);
  return layer.route.stack.at(-1).handle;
}
async function invoke(handler,{id=1,user=owner,body={},query={}}={}){
  const reply={status:200};
  const req={params:{id:String(id)},body,query,session:{user,claimResolutionToken:token,delegatedTaskReviewCsrf:token,assignmentManagementCsrf:token,delegatedApprovalCsrf:token},headers:{'user-agent':'synthetic-qa'},ip:'127.0.0.1',get:()=>'',xhr:true};
  const res={locals:{basePath:'',isLive:true},set(){return this;},status(n){reply.status=n;return this;},
    render(view,locals){reply.view=view;reply.locals=locals;return this;},
    redirect(statusOrUrl,url){reply.status=typeof statusOrUrl==='number'?statusOrUrl:302;reply.redirect=typeof statusOrUrl==='number'?url:statusOrUrl;return this;},
    sendStatus(n){reply.status=n;return this;},
    json(data){reply.data=data;return this;}};
  await handler(req,res,e=>{if(e)throw e;throw Error('Unexpected next');});
  return reply;
}
async function run(){
  if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!==fixtureSecret||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI database only');
  const config={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:fixtureSecret,multipleStatements:true};
  const root=await mysql.createConnection(config);
  try{await root.query('CREATE DATABASE '+DB+' DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');}finally{await root.end();}
  const fixture=mysql.createPool({...config,database:DB,connectionLimit:2});
  const pool=mysql.createPool({...config,database:DB,namedPlaceholders:true,connectionLimit:5});
  let shape='object',failAudit=false,failTaskComment=false;
  function transform(result){
    if(!Array.isArray(result[0]))return result;
    for(const row of result[0]){
      if(row.proposed_data_json==null||typeof row.proposed_data_json!=='string')continue;
      if(shape==='buffer')row.proposed_data_json=Buffer.from(row.proposed_data_json);
      else if(shape==='object'){try{row.proposed_data_json=JSON.parse(row.proposed_data_json);}catch(_){}}
    }
    return result;
  }
  function wrap(conn){
    return {
      beginTransaction:()=>conn.beginTransaction(),commit:()=>conn.commit(),rollback:()=>conn.rollback(),release:()=>conn.release(),
      async execute(sql,params){
        if(failAudit&&sql.includes('INSERT INTO audit_log'))throw Error('synthetic audit failure');
        if(failTaskComment&&sql.includes('INSERT INTO staff_task_comments'))throw Error('synthetic comment failure');
        return transform(await conn.execute(sql,params));
      },
      async query(sql,params){return transform(await conn.query(sql,params));}
    };
  }
  const db={query:async(...args)=>transform(await pool.query(...args)),execute:async(...args)=>transform(await pool.execute(...args)),
    getConnection:async()=>wrap(await pool.getConnection())};
  try{
    const [[identity]]=await fixture.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
    await fixture.query(`
      CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20),is_active TINYINT NOT NULL) ENGINE=InnoDB;
      CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,account_number VARCHAR(80),client_name VARCHAR(100),cell_number VARCHAR(30),email VARCHAR(120),city_town VARCHAR(80),is_active TINYINT NOT NULL,account_authority_status VARCHAR(20),lifecycle_status VARCHAR(20),line_status VARCHAR(20),main_contact_name VARCHAR(80)) ENGINE=InnoDB;
      CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(80),account_number_normalised VARCHAR(80),assigned_staff_id BIGINT UNSIGNED,assigned_by BIGINT UNSIGNED,assignment_confirmed_at DATETIME,display_name VARCHAR(100),account_status VARCHAR(20) DEFAULT 'active') ENGINE=InnoDB;
      CREATE TABLE client_assignments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED,account_number VARCHAR(80),assigned_staff_id BIGINT UNSIGNED,assigned_by BIGINT UNSIGNED,is_active TINYINT,assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,UNIQUE KEY(client_id,assigned_staff_id)) ENGINE=InnoDB;
      CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,account_number VARCHAR(80),linked_mobile_account_number VARCHAR(80),assigned_staff_id BIGINT UNSIGNED,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,account_id BIGINT UNSIGNED,account_number_normalised VARCHAR(80),linked_client_id BIGINT UNSIGNED,account_status VARCHAR(20) DEFAULT 'active') ENGINE=InnoDB;
      CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY) ENGINE=InnoDB;
      CREATE TABLE data_change_requests(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,request_type VARCHAR(40),entity_type VARCHAR(40),record_id BIGINT UNSIGNED,client_id BIGINT UNSIGNED,account_number VARCHAR(80),summary VARCHAR(255),reason TEXT,proposed_data_json LONGTEXT,required_approval_role VARCHAR(20),status VARCHAR(30),requested_by BIGINT UNSIGNED,reviewed_by BIGINT UNSIGNED,reviewed_at DATETIME,review_comment TEXT,applied_at DATETIME,created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
      INSERT INTO staff_users VALUES(1,'Synthetic Owner','owner',1),(2,'Synthetic Manager','manager',1),(3,'Synthetic Staff','staff',1),(4,'Synthetic Claimant','staff',1),(5,'Synthetic Current Staff','staff',1),(6,'Synthetic Admin','admin',1),(7,'Inactive Staff','staff',0);
      INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(1,1,'QA-ONE','Synthetic Line One',1,'client','active'),(2,1,'QA-ONE','Synthetic Line Two',1,'client','active'),(3,2,'QA-TWO','Synthetic Unrelated',1,'client','active');
      INSERT INTO customer_accounts(id,account_number,account_number_normalised,assigned_staff_id,assigned_by,assignment_confirmed_at,display_name) VALUES(1,'QA-ONE','QA-ONE',5,1,NULL,'Synthetic One'),(2,'QA-TWO','QA-TWO',5,1,NULL,'Synthetic Two');
      INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(1,'QA-ONE',5,1,1),(2,'QA-ONE',5,1,1),(3,'QA-TWO',5,1,1);
      INSERT INTO fixed_accounts(id,account_number,linked_mobile_account_number,assigned_staff_id) VALUES(1,'QA-ONE','QA-ONE',5),(2,'QA-TWO','QA-TWO',5);
    `);
    await fixture.query("INSERT INTO staff_users VALUES(8,'Synthetic Delegated Reviewer','staff',1); ALTER TABLE staff_users ADD COLUMN deleted_at DATETIME NULL");
    await fixture.query(sqlFile('migrations/041_staff_delegations.sql'));
    await fixture.query(sqlFile('migrations/014_staff_tasks_notifications.sql'));
    const audit=sqlFile('migrations/019_v3_approvals_permissions_audit.sql');
    await fixture.query(audit.slice(audit.indexOf('CREATE TABLE IF NOT EXISTS audit_log')));
    const proposal=JSON.stringify({ownership_conflict:true,assigned_staff_id:4,linked_client_ids:[1,2],linked_line_count:2,scope:'account'});
    for(const id of [1,2,3,4,5,6,7,8]){
      const value=id===6?'not-json':id===7?'{"ownership_conflict":false}':proposal;
      await fixture.execute("INSERT INTO data_change_requests(id,request_type,entity_type,record_id,client_id,account_number,summary,reason,proposed_data_json,required_approval_role,status,requested_by) VALUES(?,'claim_client','clients',1,1,'QA-ONE',?,'Synthetic reason',?,'owner','pending_owner',4)",[id,'Synthetic claim '+id,value]);
    }
    // Load actual routers with the isolated pool. Authentication remains the
    // application middleware in production; these direct route invocations
    // supply only the authenticated synthetic identity.
    const original=Module._load;
    Module._load=function(request,parent,isMain){
      if(request==='../config/db'&&parent?.filename?.includes(path.sep+'src'+path.sep))return db;
      if(request==='../middleware/auth'&&parent?.filename?.includes(path.sep+'src'+path.sep))return {requireAuth:()=>{}};
      return original.apply(this,arguments);
    };
    let ar,cr,tr,approvalDecisions,importReport,claim,viralco;
    try{ar=require('../src/routes/approval-centre');approvalDecisions=require('../src/routes/approval-decisions-safe');cr=require('../src/routes/client-assignment-centre');tr=require('../src/routes/task-workflow');importReport=require('../src/routes/monthly-import-management');claim=require('../src/services/client-claim').claimClient;viralco=require('../src/services/viralco-review');}finally{Module._load=original;}
    const get=route(ar,'get','/approvals'),decide=route(cr,'post','/client-claims/:id/owner-decision');
    const accept=route(tr,'post','/tasks/:id/accept'),sendBack=route(tr,'post','/tasks/:id/return');
    const status=async id=>(await fixture.execute('SELECT status FROM data_change_requests WHERE id=?',[id]))[0][0].status;
    const assignments=async()=>(await fixture.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 ORDER BY client_id'))[0].map(r=>[Number(r.client_id),Number(r.assigned_staff_id)]);
    const initial=await assignments();
    for(const value of [proposal,Buffer.from(proposal),JSON.parse(proposal)])assert.ok(ownershipConflict(decodeProposal(value)));
    assert.equal(decodeProposal('not-json'),null);assert.equal(ownershipConflict(decodeProposal('{"ownership_conflict":false}')),false);
    assert.ok(requiresOwner({status:'pending_owner'},{}));
    // First queue read uses already-decoded objects, just as the failing screen did.
    const queue=await invoke(get,{query:{tab:'client_claims'}});
    const card=queue.locals.items.find(x=>x.id===1);
    assert.equal(card.actionUrl,'/client-claims/1/owner-decision');assert.equal(card.ownershipConflict,true);assert.equal(card.canReview,true);
    assert.equal(queue.locals.items.find(x=>x.id===6).canReview,false);
    const html=ejs.render(sqlFile('views/approval-centre.ejs'),{...queue.locals,basePath:'',panelMode:false,currentUser:owner,appVersion:'synthetic-ci'});
    assert.match(html,/action="\/approvals\/client-claims\/resolve"/);assert.match(html,/Assign selected accounts &amp; resolve conflicts/);assert.match(html,/name="request_ids\[\]" value="1"/);assert.match(html,/assignment-centre\?view=review/);
    const managerQueue=await invoke(get,{user:manager,query:{tab:'client_claims'}});
    assert.equal(managerQueue.locals.items.find(x=>x.id===1).canReview,false);
    assert.equal(managerQueue.locals.items.find(x=>x.id===1).canResolveOwnership,true);
    assert.equal(managerQueue.locals.items.filter(x=>x.canResolveOwnership).length,1);
    assert.equal((await invoke(decide,{id:1,user:manager,body:{decision:'reject'}})).status,403);
    assert.equal((await invoke(decide,{id:1,user:staff,body:{decision:'approve'}})).status,403);
    assert.equal(await status(1),'pending_owner');
    const oldAction=await invoke(decide,{id:1,body:{decision:'approve',comment:'Synthetic stale form'}});
    assert.equal(oldAction.status,303);assert.match(oldAction.redirect,/approvals\?tab=client_claims/);
    assert.equal(await status(1),'pending_owner');assert.deepEqual(await assignments(),initial);
    // Retain independent reject/keep-existing-ownership behaviour in the
    // existing safe claim service, not the retired duplicate writer.
    const safeDecision=require('../src/services/legacy-client-claim-decision').decideLegacyClaim;
    for(const [id,representation] of [[1,'object'],[2,'buffer'],[3,'text']]){
      shape=representation;
      const result=await safeDecision(id,'reject',{user:owner,reason:'Keep existing assignment'},db);
      assert.equal(result.classification,'rejected');assert.equal(await status(id),'rejected');
      assert.deepEqual(await assignments(),initial);
    }
    shape='object';
    await assert.rejects(()=>safeDecision(6,'approve',{user:owner},db),/stored claim details/);
    // A non-conflict legacy approval must not overwrite a trusted assignee.
    const nonConflict=await safeDecision(7,'approve',{user:owner},db);
    assert.equal(nonConflict.status,'conflict');assert.deepEqual(await assignments(),initial);
    failAudit=true;
    await assert.rejects(()=>safeDecision(4,'reject',{user:owner,reason:'Synthetic audit rollback'},db),/synthetic audit failure/);
    failAudit=false;assert.equal(await status(4),'pending_owner');assert.deepEqual(await assignments(),initial);
    const bulk=route(ar,'post','/approvals/client-claims/resolve');
    const selection=(ids,staffId=3)=>({request_ids:ids,staff_id:staffId,reason:'Verified current account consultant',
      confirm_resolution:'yes',claim_resolution_token:token});
    // The actual management workflow closes the complete related claim scope.
    await fixture.execute("UPDATE data_change_requests SET status='cancelled' WHERE id IN (6,7)");
    const firstResolution=await invoke(bulk,{user:owner,body:selection([5],4)});
    assert.equal(firstResolution.status,200);assert.equal(firstResolution.data.result.accounts,1);
    assert.equal(await status(5),'applied');assert.equal(await status(4),'applied');assert.equal(await status(8),'applied');
    assert.deepEqual(await assignments(),[[1,4],[2,4],[3,5]]);
    assert.equal((await invoke(bulk,{user:owner,body:selection([5],4)})).status,409);
    const [[claimAudit]]=await fixture.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='client_claim_conflict_resolved'");
    assert.equal(Number(claimAudit.n),1);
    assert.equal(Number((await fixture.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='legacy_client_claim_rejected'"))[0][0].n),3);
    // New management route: independent scope, all competing requests, exact task references.
    const addClaim=async(id,clientId,accountId,accountNumber,claimantId)=>{
      const p=JSON.stringify({ownership_conflict:true,claimant_id:claimantId,account_id:accountId,
        current_assignee_id:4,linked_line_count:clientId===1?2:1});
      await fixture.execute("INSERT INTO data_change_requests(id,request_type,entity_type,record_id,client_id,account_number,summary,reason,proposed_data_json,required_approval_role,status,requested_by) VALUES(?,'claim_client','clients',?,?,?,'Synthetic ownership conflict','Synthetic reason',?,'owner','pending_owner',?)",[id,clientId,clientId,accountNumber,p,claimantId]);
    };
    // Earlier owner path left malformed historical rows; isolate this test's new requests.
    await fixture.execute("UPDATE data_change_requests SET status='cancelled' WHERE id IN (6,7)");
    await addClaim(21,1,1,'QA-ONE',5);await addClaim(22,2,1,'QA-ONE',3);
    await addClaim(23,3,2,'QA-TWO',4);
    await fixture.execute("UPDATE fixed_accounts SET account_id=1,account_number_normalised='QA-ONE',linked_client_id=1 WHERE id=1");
    await fixture.execute("UPDATE fixed_accounts SET account_id=2,account_number_normalised='QA-TWO',linked_client_id=3 WHERE id=2");
    const addNotification=async(title,message,clientId)=>{
      const [r]=await fixture.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,related_client_id,email_status) VALUES('notification',?,?,'normal','unread',1,4,?,'not_configured')",[title,message,clientId]);
      return r.insertId;
    };
    const n1=await addNotification('Client ownership conflict','Synthetic. Resolve conflict #21: /approvals',1);
    const n2=await addNotification('Client claim awaiting approval','Synthetic request #22.',2);
    const unrelated=await addNotification('Client ownership conflict','Synthetic. Resolve conflict #230: /approvals',3);
    assert.equal((await invoke(bulk,{user:staff,body:selection([21])})).status,403);
    assert.equal((await invoke(bulk,{user:admin,body:selection([21])})).status,403);
    assert.equal((await invoke(bulk,{user:manager,body:{...selection([21]),claim_resolution_token:'bad'}})).status,403);
    assert.equal((await invoke(bulk,{user:manager,body:selection([21],7)})).status,409);
    assert.equal((await invoke(bulk,{user:manager,body:selection([21,99999])})).status,409);
    const beforeBatch=await assignments();
    failAudit=true;
    await assert.rejects(()=>invoke(bulk,{user:manager,body:selection([21,23])}),/synthetic audit failure/);
    failAudit=false;assert.deepEqual(await assignments(),beforeBatch);
    assert.equal(await status(21),'pending_owner');assert.equal(await status(22),'pending_owner');
    const result=await invoke(bulk,{user:manager,body:selection([21,22,23])});
    assert.equal(result.status,200);assert.equal(result.data.ok,true);
    assert.equal(result.data.result.accounts,2);assert.equal(result.data.result.closedClaims,3);
    assert.equal(await status(21),'rejected');assert.equal(await status(22),'applied');assert.equal(await status(23),'rejected');
    assert.deepEqual(await assignments(),[[1,3],[2,3],[3,3]]);
    const [fixed]=await fixture.query('SELECT assigned_staff_id FROM fixed_accounts ORDER BY id');
    assert.deepEqual(fixed.map(x=>Number(x.assigned_staff_id)),[3,3]);
    const [notices]=await fixture.query('SELECT id,status FROM staff_tasks WHERE id IN (?,?,?) ORDER BY id',[n1,n2,unrelated]);
    assert.deepEqual(notices.map(x=>x.status),['completed','completed','unread']);
    assert.equal((await invoke(bulk,{user:manager,body:selection([21],4)})).status,409);
    assert.deepEqual(await assignments(),[[1,3],[2,3],[3,3]]);
    const originalCount=(await fixture.query("SELECT COUNT(*) n FROM data_change_requests"))[0][0].n;
    const repeated=await claim(1,{claimant:{id:5,name:'Synthetic Current Staff'},basePath:''},db);
    assert.equal(repeated.status,'conflict');assert.equal(repeated.alreadyResolved,true);
    assert.equal(Number((await fixture.query("SELECT COUNT(*) n FROM data_change_requests"))[0][0].n),Number(originalCount));
    const fresh=await claim(1,{claimant:{id:5,name:'Synthetic Current Staff'},basePath:'',newDisputeReason:'New verified information'},db);
    assert.equal(fresh.status,'conflict');assert.notEqual(fresh.conflictId,21);
    assert.equal(await status(fresh.conflictId),'pending_owner');
    const [[freshRow]]=await fixture.execute('SELECT proposed_data_json FROM data_change_requests WHERE id=?',[fresh.conflictId]);
    assert.equal(JSON.parse(freshRow.proposed_data_json).new_dispute_reason,'New verified information');
    console.log('TK2M_MANAGEMENT_OWNERSHIP_BATCH_REAL_MARIADB_PASS');
    const delegation=require('../src/services/tk2m-staff-delegations');
    const cap='ownership.resolve',setGrant=async (person,on)=>{
      const p=await delegation.panel(db,owner,person.id);assert.equal(p.available,true);
      await delegation.save(db,owner,person.id,{role:person.role,revision:p.revision,selected:on?[cap]:[]});
    };
    assert.equal((await invoke(get,{user:reviewer,query:{tab:'client_claims'}})).status,403);
    assert.equal((await invoke(bulk,{user:reviewer,body:selection([fresh.conflictId],5)})).status,403);
    await setGrant(reviewer,true);await setGrant(admin,true);await setGrant(staff,true);
    const [[grant]]=await fixture.execute('SELECT granted_role,ends_on FROM tk2m_staff_delegations WHERE staff_id=? AND capability=?',[reviewer.id,cap]);
    assert.equal(grant.granted_role,'staff');assert.equal(grant.ends_on,null);
    for(const actor of [reviewer,admin]){
      const scoped=await invoke(get,{user:actor,query:{tab:'client_claims'}});
      assert.equal(scoped.locals.conflictsOnly,true);
      assert.deepEqual(scoped.locals.tabs,[['client_claims','Manage Conflicts']]);
      assert.ok(scoped.locals.items.every(i=>i.canResolveOwnership&&!i.canReview));
      const html=ejs.render(sqlFile('views/approval-centre.ejs'),{...scoped.locals,basePath:'',panelMode:false,currentUser:actor,appVersion:'synthetic-ci'});
      assert.match(html,/Manage Conflicts/);assert.match(html,/assignment-centre\?view=review/);assert.doesNotMatch(html,/Staff Requests|Task Approvals/);
    }
    assert.equal((await invoke(get,{user:reviewer,query:{tab:'all'}})).status,403);
    assert.equal((await invoke(decide,{id:fresh.conflictId,user:reviewer,body:{decision:'approve'}})).status,403);
    assert.equal((await invoke(bulk,{user:reviewer,body:selection([fresh.conflictId],reviewer.id)})).status,403);
    assert.equal((await invoke(bulk,{user:staff,body:selection([fresh.conflictId],5)})).status,403,'no review of own allocated account');
    const beforeDelegated=await assignments();
    failAudit=true;
    await assert.rejects(()=>invoke(bulk,{user:reviewer,body:selection([fresh.conflictId],5)}),/synthetic audit failure/);
    failAudit=false;assert.deepEqual(await assignments(),beforeDelegated);
    await setGrant(reviewer,false);
    assert.equal((await invoke(bulk,{user:reviewer,body:selection([fresh.conflictId],5)})).status,403);
    assert.equal(await status(fresh.conflictId),'pending_owner');
    await setGrant(reviewer,true);
    const delegatedResult=await invoke(bulk,{user:reviewer,body:selection([fresh.conflictId],5)});
    assert.equal(delegatedResult.status,200);assert.equal(delegatedResult.data.result.accounts,1);
    assert.equal(await status(fresh.conflictId),'applied');
    assert.deepEqual(await assignments(),[[1,5],[2,5],[3,3]]);
    assert.equal((await fixture.query('SELECT role FROM staff_users WHERE id=8'))[0][0].role,'staff');
    await setGrant(reviewer,false);await setGrant(admin,false);await setGrant(staff,false);
    assert.equal((await invoke(get,{user:reviewer,query:{tab:'client_claims'}})).status,403);
    assert.equal((await invoke(bulk,{user:admin,body:selection([fresh.conflictId],5)})).status,403);
    console.log('TK2M_DELEGATED_CONFLICT_RESOLUTION_REAL_MARIADB_PASS: owner indefinite grants, scoped Staff/Admin reads, separate protected approvals, own conflict refusal, transaction rollback, revocation, actual resolution and unchanged role');
    // Real stored report-review decisions: prior version, exact evidence, audit,
    // changed identity and report version all exercise the production service.
    await fixture.query('CREATE TABLE viralco_import_versions(id BIGINT PRIMARY KEY,account_id BIGINT,version_no INT,is_current TINYINT) ENGINE=InnoDB');
    await viralco.ensureReviewSchema(db);
    await fixture.execute('INSERT INTO viralco_import_versions VALUES(1,1,1,1)');
    const account={id:1,account_number:'QA-ONE',display_name:'Synthetic One'};
    const report={accountNumber:'QA-ONE',customerName:'Synthetic Provider'};
    const resultRows={nameMismatch:true,rows:[{action:'conflict',sourceRow:3,phone:'27820000001',subscriberName:'Synthetic Subscriber',packDesc:'QA Package',crmMatches:[{id:3,accountId:2,accountNumber:'QA-TWO',clientName:'Synthetic Unrelated'}]}],missingLines:[]};
    const issues=viralco.buildIssues(resultRows,report,account);
    const oldPreview='1'.repeat(36),newPreview='2'.repeat(36);
    const conn=await db.getConnection();
    try{
      await conn.beginTransaction();
      for(const [issue,choice] of [[issues[0],'verify_account'],[issues[1],'keep_crm']]){
        const stored=viralco.rememberedIssue(1,issue,choice,manager,'Verified source evidence');
        await viralco.saveDecision(conn,{accountId:1,previewId:oldPreview,issue:stored,choice,status:'resolved',note:'Verified source evidence',actorId:2});
      }
      await conn.execute('UPDATE viralco_review_issues SET version_id=1 WHERE preview_id=?',[oldPreview]);
      await conn.commit();
    }finally{conn.release();}
    const moved=viralco.buildIssues({...resultRows,rows:resultRows.rows.map(r=>({...r,sourceRow:99}))},report,account);
    const reused=await viralco.loadEffectiveDecisions(db,1,newPreview,moved);
    assert.equal(reused.get('line-99').choice,'keep_crm');assert.equal(reused.get('line-99').decided_by,2);assert.equal(viralco.assessIssues(moved,reused).ready,true);
    const changed=viralco.buildIssues({...resultRows,rows:resultRows.rows.map(r=>({...r,crmMatches:[{...r.crmMatches[0],accountId:9,accountNumber:'NEW-ACCOUNT'}]}))},report,account);
    assert.equal((await viralco.loadEffectiveDecisions(db,1,newPreview,changed)).has('line-3'),false);
    // A current preview decision can also become stale if an external account
    // changes between review and publish. Never fall back to the earlier rule.
    const staleConn=await db.getConnection();
    try{
      await staleConn.beginTransaction();
      await viralco.saveDecision(staleConn,{accountId:1,previewId:newPreview,issue:moved[1],choice:'keep_crm',status:'resolved',note:'Reviewed',actorId:2});
      await staleConn.commit();
    }finally{staleConn.release();}
    const changedCurrent=moved.map(i=>i.type==='cross_account'?{...i,crmMatches:[{...i.crmMatches[0],accountId:9,accountNumber:'NEW-ACCOUNT'}]}:i);
    assert.equal((await viralco.loadEffectiveDecisions(db,1,newPreview,changedCurrent)).has('line-99'),false);
    await fixture.execute('DELETE FROM viralco_review_issues WHERE preview_id=?',[newPreview]);
    await fixture.query('UPDATE viralco_import_versions SET is_current=0 WHERE id=1');
    await fixture.execute('INSERT INTO viralco_import_versions VALUES(2,1,2,1)');
    assert.equal((await viralco.loadEffectiveDecisions(db,1,newPreview,moved)).size,0);
    console.log('TK2M_VIRALCO_REMEMBERED_DECISIONS_REAL_MARIADB_PASS');
    // First accept request initializes the existing workflow tables and refuses
    // an absent task. No production DDL or data is involved.
    assert.equal((await invoke(accept,{id:99999})).status,404);
    const createTask=async(title,completed=true)=>{
      const [r]=await fixture.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,completion_note) VALUES('task',?,'Synthetic work','normal',?,3,2,'Synthetic completed note')",[title,completed?'completed':'in_progress']);
      const id=r.insertId;
      await fixture.execute('INSERT INTO staff_task_workflow(task_id,workflow_state) VALUES(?,?)',[id,completed?'awaiting_sender_ack':'active']);
      await fixture.execute("INSERT INTO staff_task_notifications(task_id,recipient_staff_id,event_type,notification_text,action_required) VALUES(?,2,'completed','Synthetic acceptance needed',1)",[id]);return id;
    };
    const task=await createTask('Synthetic completed task'),notReady=await createTask('Synthetic unfinished task',false),returned=await createTask('Synthetic return'),rollback=await createTask('Synthetic rollback');
    const state=async id=>(await fixture.execute('SELECT t.status,w.workflow_state,t.completion_note FROM staff_tasks t JOIN staff_task_workflow w ON w.task_id=t.id WHERE t.id=?',[id]))[0][0];
    assert.equal((await invoke(accept,{id:task,user:staff})).status,403);
    assert.equal((await invoke(accept,{id:notReady,user:manager})).status,409);
    failTaskComment=true;
    await assert.rejects(()=>invoke(accept,{id:rollback,user:manager}),/synthetic comment failure/);
    failTaskComment=false;assert.equal((await state(rollback)).workflow_state,'awaiting_sender_ack');
    const results=await Promise.all([invoke(accept,{id:task,user:manager}),invoke(accept,{id:task,user:owner})]);
    assert.ok(results.every(x=>x.status===302));assert.equal((await state(task)).workflow_state,'accepted');
    assert.equal((await state(task)).completion_note,'Synthetic completed note');
    const [[notes]]=await fixture.execute("SELECT COUNT(*) n FROM staff_task_comments WHERE task_id=? AND comment='Task accepted and archived'",[task]);assert.equal(Number(notes.n),1);
    assert.equal((await invoke(sendBack,{id:task,user:owner,body:{reason:'Stale action'}})).status,409);
    assert.equal((await invoke(sendBack,{id:returned,user:manager,body:{reason:'More work'}})).status,302);
    assert.equal((await state(returned)).workflow_state,'returned');
    assert.equal((await invoke(accept,{id:returned,user:owner})).status,409);
    // Upgrade worklists may not be accepted if any line is unfinished.
    await fixture.query('CREATE TABLE tk2m_upgrade_worklists(id BIGINT PRIMARY KEY,task_id BIGINT); CREATE TABLE tk2m_upgrade_worklist_items(id BIGINT PRIMARY KEY,worklist_id BIGINT,status VARCHAR(30))');
    const upgrade=await createTask(require('../src/services/tk2m-upgrade-worklists').PREFIX+'synthetic');
    await fixture.execute('INSERT INTO tk2m_upgrade_worklists VALUES(1,?)',[upgrade]);await fixture.query("INSERT INTO tk2m_upgrade_worklist_items VALUES(1,1,'pending')");
    assert.equal((await invoke(accept,{id:upgrade,user:owner})).status,409);
    assert.equal((await invoke(sendBack,{id:upgrade,user:owner,body:{reason:'No'}})).status,409);
    await fixture.query("UPDATE tk2m_upgrade_worklist_items SET status='upgraded' WHERE id=1");
    assert.equal((await invoke(accept,{id:upgrade,user:owner})).status,302);
    // Every named capability must survive the same real grant/withdraw path,
    // with no role elevation, no default grant, and independent authorization.
    const fullCatalogue=delegation.CATALOG;
    async function setKeys(person,keys){
      const p=await delegation.panel(db,owner,person.id);
      await delegation.save(db,owner,person.id,{role:person.role,revision:p.revision,selected:keys});
    }
    for(const person of [reviewer,admin,manager]){
      const initial=await delegation.panel(db,owner,person.id);
      assert.equal(initial.rows.filter(r=>r.editable).length,fullCatalogue.length-(person.role==='manager'?0:1),'every eligible responsibility individually selectable for '+person.role);
      for(const c of fullCatalogue.filter(x=>delegation.assignable(person.role,x.key))){
        await setKeys(person,[]);
        assert.equal(await delegation.allowed(db,person,c.key,{log:false}),false,c.key+' not granted');
        await setKeys(person,[c.key]);
        const tools=await delegation.toolsFor(db,person);
        assert.deepEqual(tools.map(t=>t.key),[c.key]);
        assert.equal(tools[0].inherited,delegation.inherited(person.role,c.key));
        assert.equal(await delegation.allowed(db,person,c.key,{log:false}),!delegation.inherited(person.role,c.key),c.key+' extra authorisation only when not already inherited');
        const [[grant]]=await fixture.execute('SELECT granted_role,ends_on FROM tk2m_staff_delegations WHERE staff_id=? AND capability=?',[person.id,c.key]);
        assert.equal(grant.granted_role,person.role);assert.equal(grant.ends_on,null);
        await setKeys(person,[]);
        assert.equal(await delegation.allowed(db,person,c.key,{log:false}),false,c.key+' withdrawn');
        assert.deepEqual(await delegation.toolsFor(db,person),[],c.key+' allocation withdrawn');
      }
    }
    // Multiple existing Manager duties are independently allocated, not
    // suppressed by baseline access; revoke one without revoking the other.
    await setKeys(manager,['ownership.resolve','customers.assign','tasks.coordinate']);
    assert.deepEqual((await delegation.toolsFor(db,manager)).map(t=>t.key).sort(),['customers.assign','ownership.resolve','tasks.coordinate']);
    await setKeys(manager,['customers.assign','tasks.coordinate']);
    assert.deepEqual((await delegation.toolsFor(db,manager)).map(t=>t.key).sort(),['customers.assign','tasks.coordinate']);
    assert.equal(delegation.inherited(manager.role,'ownership.resolve'),true);
    await setKeys(manager,[]);
    console.log('TK2M_INHERITED_DUTIES_INDIVIDUAL_ALLOCATION_MARIADB_PASS');
    const managerKey=delegation.MANAGER_DELEGATION;
    await assert.rejects(()=>setKeys(reviewer,[managerKey]),e=>e.status===400);
    await assert.rejects(()=>setKeys(admin,[managerKey]),e=>e.status===400);
    assert.equal(await delegation.allocationTargets(db,manager),null);
    await setKeys(manager,[managerKey]);
    assert.ok((await delegation.allocationTargets(db,manager)).some(p=>p.id===reviewer.id));
    await setKeys(reviewer,['contacts.prepare','reports.birthdays']);
    async function managerSave(person,keys){const p=await delegation.panel(db,manager,person.id);assert.ok(p?.available);return delegation.save(db,manager,person.id,{role:person.role,revision:p.revision,selected:keys});}
    await assert.rejects(()=>managerSave(reviewer,['contacts.prepare']),e=>e.status===403);
    await assert.rejects(()=>managerSave(reviewer,['reports.birthdays']),e=>e.status===403);
    await managerSave(reviewer,['ownership.resolve','tasks.coordinate']);
    assert.equal(await delegation.allowed(db,reviewer,'ownership.resolve',{log:false}),true);
    assert.equal(await delegation.allowed(db,reviewer,'tasks.coordinate',{log:false}),true);
    assert.equal(await delegation.allowed(db,reviewer,'contacts.prepare',{log:false}),true);
    assert.equal(await delegation.allowed(db,reviewer,'reports.birthdays',{log:false}),true);
    const [[issued]]=await fixture.execute('SELECT granted_by,ends_on FROM tk2m_staff_delegations WHERE staff_id=? AND capability=?',[reviewer.id,'ownership.resolve']);
    assert.equal(Number(issued.granted_by),manager.id);assert.equal(issued.ends_on,null);
    const staleManager=await delegation.panel(db,manager,reviewer.id);
    await managerSave(reviewer,['tasks.coordinate']);
    assert.equal(await delegation.allowed(db,reviewer,'ownership.resolve',{log:false}),false);
    await assert.rejects(()=>delegation.save(db,manager,reviewer.id,{role:reviewer.role,revision:staleManager.revision,selected:['ownership.resolve']}),e=>e.status===409);
    const beforeWithdraw=await delegation.panel(db,manager,reviewer.id);await setKeys(manager,[]);
    await assert.rejects(()=>delegation.save(db,manager,reviewer.id,{role:reviewer.role,revision:beforeWithdraw.revision,selected:[]}),e=>e.status===403);
    assert.equal(await delegation.allocationTargets(db,manager),null);
    assert.equal(await delegation.allowed(db,reviewer,'tasks.coordinate',{log:false}),true,'issued duties remain until withdrawn by Owner');
    await setKeys(reviewer,[]);assert.equal(await delegation.allowed(db,reviewer,'tasks.coordinate',{log:false}),false);
    console.log('TK2M_DESIGNATED_MANAGER_DELEGATION_MARIADB_PASS');
    // Exact approval queue and locked POST use the existing CRM routes.
    await fixture.query("ALTER TABLE clients ADD cell_number_normalised VARCHAR(30), ADD package_name VARCHAR(180), ADD handset VARCHAR(180), ADD updated_at DATETIME DEFAULT CURRENT_TIMESTAMP");
    await fixture.query("ALTER TABLE customer_accounts MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, ADD UNIQUE KEY(account_number_normalised)");
    await fixture.query("ALTER TABLE fixed_accounts MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, ADD customer_name VARCHAR(180), ADD source_system VARCHAR(50)");
    await fixture.query("CREATE TABLE fixed_services(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,fixed_account_id BIGINT UNSIGNED,service_title VARCHAR(180),branch_name VARCHAR(180),order_number VARCHAR(80),router_model VARCHAR(120),mac_address VARCHAR(40),mac_address_normalised VARCHAR(40),solution_id VARCHAR(80),sim_number VARCHAR(30),package_name VARCHAR(180),package_name_normalised VARCHAR(180),activation_date DATE,service_status VARCHAR(30),cancellation_date DATE,installation_address VARCHAR(255),technical_notes TEXT,source_row_hash CHAR(64),source_system VARCHAR(50),raw_import_json LONGTEXT) ENGINE=InnoDB");
    const scopedDecision=route(approvalDecisions,'post','/approvals/:id/delegated-decision');
    const newRequest=async({type='update_client',id=3,account='QA-TWO',proposal,by=4,role='manager',state='pending_manager'})=>{
      const [r]=await fixture.execute("INSERT INTO data_change_requests(request_type,entity_type,record_id,client_id,account_number,summary,reason,proposed_data_json,required_approval_role,status,requested_by) VALUES(?,'clients',?,?,?,'Synthetic routine approval','Verified synthetic evidence',?,?,?,?)",[type,id,id,account,JSON.stringify(proposal),role,state,by]);return r.insertId;
    };
    const ordinary=await newRequest({proposal:{email:'updated@example.invalid',city_town:'QA Town'}}),ownRequest=await newRequest({proposal:{email:'self@example.invalid'},by:reviewer.id}),protectedRequest=await newRequest({proposal:{id_number:'SYNTHETIC'},role:'owner',state:'pending_owner'}),wrongRequest=await newRequest({proposal:{account_number:'QA-OTHER'}});
    const qScope=(name,tab)=>invoke(get,{user:reviewer,query:{responsibility:name,tab}});
    assert.equal((await qScope('customer','customer_changes')).status,403);
    await setKeys(manager,[managerKey]);await managerSave(reviewer,['approvals.customer']);
    let customerQueue=await qScope('customer','customer_changes');
    assert.deepEqual(customerQueue.locals.items.map(i=>i.id),[ordinary]);
    const makeDecision=(item,extra={})=>({approval_scope:item.approvalScope,approval_revision:item.approvalRevision,approval_customer_revision:item.customerRevision,delegated_approval_csrf:token,confirm_approval:'yes',decision:'approve',comment:'Verified independent source evidence',...extra});
    const cItem=customerQueue.locals.items[0],cBody=makeDecision(cItem);
    assert.equal((await invoke(scopedDecision,{id:ordinary,user:reviewer,body:{...cBody,delegated_approval_csrf:'bad'}})).status,403);
    assert.equal((await invoke(scopedDecision,{id:protectedRequest,user:reviewer,body:cBody})).status,403);
    assert.equal((await invoke(scopedDecision,{id:ownRequest,user:reviewer,body:cBody})).status,403);
    assert.equal((await invoke(scopedDecision,{id:wrongRequest,user:reviewer,body:cBody})).status,403);
    failAudit=true;assert.equal((await invoke(scopedDecision,{id:ordinary,user:reviewer,body:cBody})).status,409);failAudit=false;
    assert.equal(await status(ordinary),'pending_manager');assert.equal((await fixture.execute('SELECT email FROM clients WHERE id=3'))[0][0].email,null);
    await fixture.execute("UPDATE data_change_requests SET reason='Revised synthetic evidence' WHERE id=?",[ordinary]);
    assert.equal((await invoke(scopedDecision,{id:ordinary,user:reviewer,body:cBody})).status,409);
    customerQueue=await qScope('customer','customer_changes');
    const staleCustomer=makeDecision(customerQueue.locals.items[0]);
    await fixture.execute("UPDATE clients SET city_town='Changed while reviewing' WHERE id=3");
    assert.equal((await invoke(scopedDecision,{id:ordinary,user:reviewer,body:staleCustomer})).status,409);
    customerQueue=await qScope('customer','customer_changes');
    assert.equal((await invoke(scopedDecision,{id:ordinary,user:reviewer,body:makeDecision(customerQueue.locals.items[0])})).status,200);
    assert.equal(await status(ordinary),'applied');assert.equal((await fixture.execute('SELECT email FROM clients WHERE id=3'))[0][0].email,'updated@example.invalid');
    await fixture.query("INSERT INTO clients(id,client_name,is_active,lifecycle_status,line_status) VALUES(30,'Synthetic Provisional',1,'client','active'),(31,'Synthetic Fixed Provisional',1,'client','active')");
    const provisionalId=await newRequest({type:'assign_account_number',id:30,account:null,proposal:{monthly_import_row_id:1,provisional_line_id:30,client_name:'Synthetic Provisional'}});
    const fixedProvisional=await newRequest({type:'assign_account_number',id:31,account:null,proposal:{provisional_client_ids:[31],client_name:'Synthetic Fixed Provisional',fixed_service:{branch_name:'Synthetic Branch',order_number:'QA-ORDER-31',solution_id:'QA-SOLUTION-31',service_status:'active',package_name:'QA Fixed'}}});
    assert.equal((await qScope('account','account_changes')).status,403);
    await managerSave(reviewer,['approvals.account','approvals.customer']);
    const accountQueue=await qScope('account','account_changes');
    assert.deepEqual(accountQueue.locals.items.map(i=>i.id).sort((a,b)=>a-b),[provisionalId,fixedProvisional].sort((a,b)=>a-b));
    const accountItem=accountQueue.locals.items.find(i=>i.id===provisionalId);
    assert.equal((await invoke(scopedDecision,{id:provisionalId,user:reviewer,body:makeDecision(accountItem,{account_number:'QA-TWO'})})).status,409,'existing unrelated staff ownership');
    assert.equal((await invoke(scopedDecision,{id:provisionalId,user:reviewer,body:makeDecision(accountItem,{account_number:'QA-NEW-30'})})).status,200);
    const [[newAccount]]=await fixture.execute("SELECT a.account_number,a.assigned_staff_id,c.account_id FROM clients c JOIN customer_accounts a ON a.id=c.account_id WHERE c.id=30");
    assert.equal(newAccount.account_number,'QA-NEW-30');assert.equal(Number(newAccount.assigned_staff_id),4);
    const fixedItem=accountQueue.locals.items.find(i=>i.id===fixedProvisional);
    assert.equal((await invoke(scopedDecision,{id:fixedProvisional,user:reviewer,body:makeDecision(fixedItem,{account_number:'QA-NEW-31'})})).status,200);
    const [[fixedProof]]=await fixture.query("SELECT f.account_number,s.solution_id FROM fixed_accounts f JOIN fixed_services s ON s.fixed_account_id=f.id WHERE s.solution_id='QA-SOLUTION-31'");
    assert.equal(fixedProof.account_number,'QA-NEW-31');
    assert.equal(await status(fixedProvisional),'applied');
    assert.equal(Number((await fixture.query("SELECT COUNT(*) n FROM audit_log WHERE staff_id=8 AND action_type='delegated_approval_approve'"))[0][0].n),3);
    await managerSave(reviewer,[]);assert.equal((await qScope('customer','customer_changes')).status,403);
    assert.equal((await invoke(scopedDecision,{id:provisionalId,user:reviewer,body:makeDecision(accountItem,{account_number:'QA-NEW-30'})})).status,403);
    await setKeys(manager,[]);
    console.log('TK2M_DELEGATED_ROUTINE_APPROVALS_MARIADB_PASS: exact customer, mobile account and fixed service approvals, independent reviewer, stale/CSRF/protected/scope denials, rollback and revocation');
    console.log('TK2M_ALL_CATALOGUE_GRANTS_REAL_MARIADB_PASS: '+fullCatalogue.length+' capabilities; individual allocation, list, extra authorization, indefinite expiry and withdrawal for each eligible role including inherited duties');
    // Exercise the mounted route guards against real persisted grants. The
    // report service and full template render are tested by the import validator.
    const importKey='imports.report';
    const reportPaths=['/backoffice/monthly-import-management','/backoffice/monthly-import-management/bulk/preview','/backoffice/monthly-import-management.csv'];
    const writePaths=['/backoffice/monthly-import-management/exceptions/:rowId/correct','/backoffice/monthly-import-management/exceptions/:rowId/link','/backoffice/monthly-import-management/exceptions/:rowId/decision','/backoffice/monthly-import-management/bulk/finalise','/backoffice/monthly-import-management/actions/:id/retry'];
    async function importGate(method,pattern,actor){
      const layer=importReport.stack.find(x=>x.route?.path===pattern&&x.route.methods[method]);
      assert.ok(layer,method+' '+pattern);
      const gate=layer.route.stack[1].handle;
      return new Promise((resolve,reject)=>{
        const req={session:{user:actor,loginDate:delegation.businessDay()},headers:{},query:{},body:{}};
        const res={locals:{isLive:true,basePath:''},set(){return this;},status(n){this.code=n;return this;},render(){resolve(this.code);return this;}};
        try{gate(req,res,e=>e?reject(e):resolve(200));}catch(e){reject(e);}
      });
    }
    for(const actor of [reviewer,admin]){
      for(const pathname of reportPaths)assert.equal(await importGate('get',pathname,actor),403);
      await setKeys(actor,[importKey]);
      for(const pathname of reportPaths)assert.equal(await importGate('get',pathname,actor),200);
      assert.equal(await importGate('get','/backoffice/monthly-import-management/exceptions',actor),403);
      for(const pathname of writePaths)assert.equal(await importGate('post',pathname,actor),403);
      assert.equal(await importGate('get',reportPaths[0],staff),403);
      await setKeys(actor,[]);
      for(const pathname of reportPaths)assert.equal(await importGate('get',pathname,actor),403);
    }
    for(const actor of [owner,manager])for(const pathname of reportPaths)assert.equal(await importGate('get',pathname,actor),200);
    console.log('TK2M_DELEGATED_IMPORT_REPORT_REAL_MARIADB_GATES_PASS');
    const reviewedTask=await createTask('Synthetic delegated team review');
    const sentBack=await createTask('Synthetic delegated return');
    await setKeys(reviewer,['tasks.review']);await setKeys(staff,['tasks.review']);
    const ownerTask=await createTask('Synthetic protected owner task');
    await fixture.execute('UPDATE staff_tasks SET created_by=1 WHERE id=?',[ownerTask]);
    const taskQueue=await qScope('tasks','tasks');
    assert.equal(taskQueue.status,200);
    assert.ok(taskQueue.locals.items.some(x=>x.id===reviewedTask));
    assert.ok(!taskQueue.locals.items.some(x=>x.id===ownerTask));
    assert.equal((await invoke(accept,{id:ownerTask,user:reviewer,body:{delegated_task_csrf:token}})).status,403);
    assert.equal((await invoke(accept,{id:reviewedTask,user:reviewer})).status,403);
    assert.equal((await invoke(accept,{id:reviewedTask,user:staff,body:{delegated_task_csrf:token}})).status,403);
    assert.equal((await invoke(accept,{id:reviewedTask,user:reviewer,body:{delegated_task_csrf:token}})).status,302);
    assert.equal((await state(reviewedTask)).workflow_state,'accepted');
    assert.equal((await invoke(sendBack,{id:sentBack,user:reviewer,body:{delegated_task_csrf:token,reason:'Synthetic correction'}})).status,302);
    const withdrawnTask=await createTask('Synthetic withdrawn review');
    await setKeys(reviewer,[]);await setKeys(staff,[]);
    assert.equal((await qScope('tasks','tasks')).status,403);
    assert.equal((await invoke(accept,{id:withdrawnTask,user:reviewer,body:{delegated_task_csrf:token}})).status,403);
    assert.equal((await state(withdrawnTask)).workflow_state,'awaiting_sender_ack');
    console.log('TK2M_DELEGATED_TASK_REVIEW_REAL_MARIADB_PASS');
    // New verified account reassignment uses the actual POST, including CSRF,
    // fresh delegation, locking and unchanged account/line records.
    await fixture.query("ALTER TABLE tk2m_upgrade_worklist_items ADD COLUMN client_id BIGINT NULL");
    await fixture.query("INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(40,40,'QA-REASSIGN','Synthetic reassignment line A',1,'client','active'),(41,40,'QA-REASSIGN','Synthetic reassignment line B',1,'client','active'); INSERT INTO customer_accounts(id,account_number,account_number_normalised,assigned_staff_id,assigned_by,display_name) VALUES(40,'QA-REASSIGN','QA-REASSIGN',5,1,'Synthetic reassignment account'); INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(40,'QA-REASSIGN',5,1,1),(41,'QA-REASSIGN',5,1,1)");
    const reassign=route(cr,'post','/clients/:id/reassign');
    const assignmentBody={csrf:token,confirm:'1',staff_id:'3',expected_client_ids:'40,41',expected_account:'QA-REASSIGN',expected_owner:'5',reason:'Synthetic team workload allocation',q:'QA-REASSIGN'};
    assert.equal((await invoke(reassign,{id:40,user:reviewer,body:assignmentBody})).status,403);
    await setKeys(reviewer,['customers.assign']);
    assert.equal((await invoke(reassign,{id:40,user:reviewer,body:{...assignmentBody,csrf:'bad'}})).status,403);
    assert.equal((await invoke(reassign,{id:40,user:reviewer,body:{...assignmentBody,staff_id:'8'}})).status,403);
    const staleAssignment=await invoke(reassign,{id:40,user:reviewer,body:{...assignmentBody,expected_client_ids:'40'}});
    assert.match(staleAssignment.redirect,/assignment_error=/);
    const worklist=await fixture.execute("INSERT INTO tk2m_upgrade_worklist_items(id,worklist_id,client_id,status) VALUES(90,1,40,'pending')");
    assert.match((await invoke(reassign,{id:40,user:reviewer,body:assignmentBody})).redirect,/assignment_error=/);
    await fixture.execute("UPDATE tk2m_upgrade_worklist_items SET status='declined' WHERE id=90");
    const originalLines=(await fixture.query('SELECT * FROM clients WHERE id IN (40,41) ORDER BY id'))[0];
    const reassignment=await invoke(reassign,{id:40,user:reviewer,body:assignmentBody});
    assert.match(reassignment.redirect,/reassigned=1/);
    assert.deepEqual((await fixture.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN (40,41) ORDER BY client_id'))[0].map(r=>[Number(r.client_id),Number(r.assigned_staff_id)]),[[40,3],[41,3]]);
    assert.deepEqual((await fixture.query('SELECT * FROM clients WHERE id IN (40,41) ORDER BY id'))[0],originalLines);
    assert.equal(Number((await fixture.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=40'))[0][0].assigned_staff_id),3);
    await setKeys(reviewer,[]);
    assert.equal((await invoke(reassign,{id:40,user:reviewer,body:{...assignmentBody,staff_id:'5',expected_owner:'3'}})).status,403);
    console.log('TK2M_DELEGATED_WHOLE_ACCOUNT_REASSIGNMENT_REAL_MARIADB_PASS');
    // Canonical ownership register must not trust the newest mobile line.
    await fixture.query('ALTER TABLE clients ADD created_at DATETIME DEFAULT CURRENT_TIMESTAMP, ADD next_upgrade_date DATE');
    await fixture.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,assigned_staff_id,display_name) VALUES(60,'QA-EVIDENCE','QA-EVIDENCE',5,'Synthetic ownership evidence'),(61,'QA-CANONICAL','QA-CANONICAL',5,'Synthetic canonical only'),(62,'QA-FIXED-EVIDENCE','QA-FIXED-EVIDENCE',NULL,'Synthetic fixed evidence'); INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(60,60,'QA-EVIDENCE','Synthetic disputed line A',1,'client','active'),(61,60,'QA-EVIDENCE','Synthetic disputed line B',1,'client','active'),(62,61,'QA-CANONICAL','Synthetic canonical only',1,'client','active'),(63,62,'QA-FIXED-EVIDENCE','Synthetic linked fixed',1,'client','active'); INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(60,'QA-EVIDENCE',5,1,1),(61,'QA-EVIDENCE',3,1,1); INSERT INTO fixed_accounts(id,account_number,account_number_normalised,linked_mobile_account_number,account_id,linked_client_id,assigned_staff_id,account_status) VALUES(60,'QA-FIXED-EVIDENCE','QA-FIXED-EVIDENCE','QA-FIXED-EVIDENCE',62,63,5,'active')");
    const assignmentGet=route(cr,'get','/clients/assignment-centre');
    const review=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-EVIDENCE'}});
    assert.equal(review.locals.clients.length,1);const disputed=review.locals.clients[0];
    assert.equal(disputed.ownership_disputed,true);assert.equal(disputed.assigned_staff_id,null);assert.equal(disputed.can_reallocate,false);assert.deepEqual(disputed.ownership_evidence.map(e=>e.id),[3,5]);
    assert.equal((await invoke(assignmentGet,{user:staff,query:{view:'unassigned',q:'QA-EVIDENCE'}})).locals.clients.length,0);
    assert.equal((await invoke(assignmentGet,{user:staff,query:{view:'review'}})).status,403);
    for(const q of ['QA-CANONICAL','QA-FIXED-EVIDENCE']){const r=await invoke(assignmentGet,{user:owner,query:{view:'all',q}});assert.equal(r.locals.clients.length,1);assert.equal(Number(r.locals.clients[0].assigned_staff_id),5);assert.equal(r.locals.clients[0].ownership_disputed,false);}
    const beforeEvidence=(await fixture.query('SELECT * FROM client_assignments WHERE client_id IN (60,61,62,63) ORDER BY id'))[0];
    const conflictFromClaim=await claim(61,{claimant:{id:3,name:'Synthetic Staff'},basePath:''},db);assert.equal(conflictFromClaim.status,'conflict');
    const fixedConflict=await claim(63,{claimant:{id:3,name:'Synthetic Staff'},basePath:''},db);assert.equal(fixedConflict.status,'conflict');
    assert.deepEqual((await fixture.query('SELECT * FROM client_assignments WHERE client_id IN (60,61,62,63) ORDER BY id'))[0],beforeEvidence);
    assert.equal(Number((await fixture.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id=60'))[0][0].assigned_staff_id),5);
    const visibleClaims=await invoke(get,{user:owner,query:{tab:'client_claims',q:'QA-EVIDENCE'}});assert.equal(visibleClaims.locals.items.filter(x=>x.canResolveOwnership).length,1);
    const resolveEvidence=await invoke(bulk,{user:manager,body:selection([conflictFromClaim.conflictId],3)});assert.equal(resolveEvidence.status,200);assert.equal(resolveEvidence.data.ok,true);
    const resolved=await invoke(assignmentGet,{user:owner,query:{view:'all',q:'QA-EVIDENCE'}});assert.equal(resolved.locals.clients.length,1);assert.equal(resolved.locals.clients[0].ownership_disputed,false);assert.equal(Number(resolved.locals.clients[0].assigned_staff_id),3);
    assert.equal((await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-EVIDENCE'}})).locals.clients.length,0);
    console.log('TK2M_CANONICAL_OWNERSHIP_EVIDENCE_MARIADB_PASS: canonical-only, mixed mobile ownership, fixed-only evidence, safe conflict creation, role boundary and management resolution readback');
    // Reconcile real ownership discrepancies without inventing a pending claim.
    await fixture.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,assigned_staff_id,display_name) VALUES(70,'QA-DIRECT','QA-DIRECT',5,'Synthetic direct conflict'),(71,'QA-FIXED-ONLY','QA-FIXED-ONLY',5,'Synthetic fixed only'),(72,'QA-AMBIGUOUS','QA-AMBIGUOUS',5,'Synthetic identity conflict'); INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(70,70,'QA-DIRECT','Synthetic direct A',1,'client','active'),(71,70,'QA-DIRECT','Synthetic direct B',1,'client','active'),(72,70,'QA-AMBIGUOUS','Synthetic incorrect link',1,'client','active'); INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(70,'QA-DIRECT',5,1,1),(71,'QA-DIRECT',4,1,1); INSERT INTO fixed_accounts(id,account_id,account_number,account_number_normalised,linked_mobile_account_number,linked_client_id,assigned_staff_id,account_status,customer_name) VALUES(70,70,'QA-DIRECT','QA-DIRECT','QA-DIRECT',70,4,'active','Synthetic mixed fixed'),(71,71,'QA-FIXED-ONLY','QA-FIXED-ONLY',NULL,NULL,5,'active','Synthetic fixed-only'),(72,71,'QA-FIXED-ONLY','QA-FIXED-ONLY',NULL,NULL,4,'cancelled','Synthetic inactive fixed')");
    // The incorrectly linked mobile line must prevent a broad account transfer.
    const directGet=async(view,q,user=owner)=>(await invoke(assignmentGet,{user,query:{view,q}})).locals.clients[0];
    const direct=route(cr,'post','/accounts/:id/ownership');
    const body=(card,operation,staffId='3')=>({csrf:token,confirm:'1',operation,staff_id:staffId,reason:'Synthetic verified ownership decision',ownership_revision:card.ownership_revision,q:card.account_number});
    let directCard=await directGet('review','QA-DIRECT');
    assert.equal(directCard.can_reconcile,false);assert.equal(directCard.ownership_disputed,true);
    assert.equal(directCard.linked_line_count,3);
    assert.equal(directCard.ownership_revision,null);
    assert.match((await invoke(direct,{id:70,user:manager,body:body({...directCard,ownership_revision:'a'.repeat(64)},'reconcile')})).redirect,/assignment_error=/);
    await fixture.execute('UPDATE clients SET account_id=72 WHERE id=72');
    directCard=await directGet('review','QA-DIRECT');assert.equal(directCard.can_reconcile,true);
    assert.equal((await invoke(direct,{id:70,user:reviewer,body:body(directCard,'reconcile')})).status,403);
    assert.equal((await invoke(direct,{id:70,user:manager,body:{...body(directCard,'reconcile'),csrf:'bad'}})).status,403);
    assert.match((await invoke(direct,{id:70,user:manager,body:body(directCard,'transfer')})).redirect,/assignment_error=/);
    await setKeys(reviewer,['ownership.resolve']);
    const directOriginal=(await fixture.query('SELECT * FROM clients WHERE id IN (70,71) ORDER BY id'))[0];
    const fixedOriginal=(await fixture.query('SELECT * FROM fixed_accounts WHERE id=70'))[0][0];
    failAudit=true;await assert.rejects(()=>invoke(direct,{id:70,user:reviewer,body:body(directCard,'reconcile')}),/synthetic audit failure/);failAudit=false;
    assert.equal(Number((await fixture.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=70'))[0][0].assigned_staff_id),5);
    await fixture.execute("UPDATE client_assignments SET assigned_staff_id=3,updated_at=NOW() WHERE client_id=71 AND is_active=1");
    assert.match((await invoke(direct,{id:70,user:reviewer,body:body(directCard,'reconcile')})).redirect,/assignment_error=/);
    directCard=await directGet('review','QA-DIRECT');
    assert.match((await invoke(direct,{id:70,user:reviewer,body:body(directCard,'reconcile')})).redirect,/reassigned=1/);
    assert.deepEqual((await fixture.query('SELECT * FROM clients WHERE id IN (70,71) ORDER BY id'))[0],directOriginal);
    const fixedAfter=(await fixture.query('SELECT * FROM fixed_accounts WHERE id=70'))[0][0];
    assert.deepEqual({...fixedAfter,assigned_staff_id:fixedOriginal.assigned_staff_id,updated_at:fixedOriginal.updated_at},fixedOriginal);
    assert.equal(Number(fixedAfter.assigned_staff_id),3);
    assert.equal(Number((await fixture.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=70'))[0][0].assigned_staff_id),3);
    assert.deepEqual((await fixture.query('SELECT assigned_staff_id FROM client_assignments WHERE client_id IN (70,71) AND is_active=1 ORDER BY client_id'))[0].map(r=>Number(r.assigned_staff_id)),[3,3]);
    assert.equal((await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-DIRECT'}})).locals.clients.length,0);
    assert.match((await invoke(direct,{id:70,user:reviewer,body:body(directCard,'reconcile')})).redirect,/assignment_error=/);
    await setKeys(reviewer,[]);
    const mixed=await directGet('manage','QA-DIRECT');assert.equal(mixed.linked_fixed_count,1);assert.equal(mixed.can_reallocate,true);
    const fixedOnly=await directGet('manage','QA-FIXED-ONLY');assert.equal(fixedOnly.fixed_only,true);assert.equal(fixedOnly.linked_line_count,0);assert.equal(fixedOnly.linked_fixed_count,1);
    await setKeys(reviewer,['customers.assign']);
    assert.match((await invoke(direct,{id:70,user:reviewer,body:body(mixed,'transfer','5')})).redirect,/reassigned=1/);
    assert.match((await invoke(direct,{id:71,user:reviewer,body:body(fixedOnly,'transfer','3')})).redirect,/reassigned=1/);
    assert.deepEqual((await fixture.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id IN (70,71,72) ORDER BY id'))[0].map(r=>Number(r.assigned_staff_id)),[5,3,4]);
    assert.equal(Number((await fixture.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=71'))[0][0].assigned_staff_id),3);
    await setKeys(reviewer,[]);
    const freshCard=await directGet('manage','QA-FIXED-ONLY');assert.equal((await invoke(direct,{id:71,user:reviewer,body:body(freshCard,'transfer','5')})).status,403);
    assert.equal(Number((await fixture.query("SELECT COUNT(*) n FROM audit_log WHERE action_type='account_ownership_reconciled' AND entity_id=70 AND staff_id=8"))[0][0].n),1);
    console.log('TK2M_DIRECT_CANONICAL_OWNERSHIP_MARIADB_PASS: no-claim reconciliation, verified mixed and fixed-only transfer, atomic audit failure, stale scope, exact active records, protected roles and revocation');
    const inherit=require('../src/services/legacy-client-claim-decision').inheritVerifiedLineAssignment;
    await fixture.query("INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(73,70,'QA-DIRECT','Synthetic newly linked line',1,'client','active')");
    const siblingBefore=(await fixture.query("SELECT * FROM client_assignments WHERE client_id IN (70,71) ORDER BY id"))[0];
    assert.equal(await inherit(73,3,1,db),5);
    assert.deepEqual((await fixture.query("SELECT * FROM client_assignments WHERE client_id IN (70,71) ORDER BY id"))[0],siblingBefore);
    assert.equal(Number((await fixture.query("SELECT assigned_staff_id FROM client_assignments WHERE client_id=73 AND is_active=1"))[0][0].assigned_staff_id),5);
    assert.equal(Number((await fixture.query("SELECT assigned_staff_id FROM customer_accounts WHERE id=70"))[0][0].assigned_staff_id),5);
    const legacyOwner=route(cr,'post','/client-claims/:id/owner-decision');
    const claimBefore=(await fixture.query('SELECT * FROM data_change_requests WHERE id=?',[fixedConflict.conflictId]))[0];
    assert.equal((await invoke(legacyOwner,{id:fixedConflict.conflictId,user:staff,body:{decision:'approve'}})).status,403);
    // Existing legacy endpoint must navigate to the one verified decision screen.
    assert.match((await invoke(legacyOwner,{id:fixedConflict.conflictId,user:owner,body:{decision:'approve'}})).redirect,/approvals\?tab=client_claims/);
    assert.deepEqual((await fixture.query('SELECT * FROM data_change_requests WHERE id=?',[fixedConflict.conflictId]))[0],claimBefore);
    console.log('TK2M_LEGACY_OWNERSHIP_ENTRYPOINT_PROTECTION_MARIADB_PASS');
    // Historical safe approval and immediate claiming must use identical
    // linked identity evidence and must not mutate cancelled fixed records.
    await fixture.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,display_name) VALUES(74,'QA-LEGACY-FIXED','QA-LEGACY-FIXED','Synthetic legacy claim'); INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(74,74,'QA-LEGACY-FIXED','Synthetic legacy line',1,'client','active'); INSERT INTO fixed_accounts(id,account_id,account_number,account_number_normalised,linked_mobile_account_number,linked_client_id,assigned_staff_id,account_status,customer_name) VALUES(74,74,'QA-LEGACY-FIXED','QA-LEGACY-FIXED','QA-WRONG-LINK',74,NULL,'active','Synthetic wrong mobile link'),(75,74,'QA-LEGACY-FIXED','QA-LEGACY-FIXED','QA-LEGACY-FIXED',74,5,'cancelled','Synthetic preserved cancelled fixed')");
    await fixture.execute("INSERT INTO data_change_requests(id,request_type,entity_type,record_id,client_id,account_number,summary,reason,proposed_data_json,required_approval_role,status,requested_by) VALUES(74001,'claim_client','clients',74,74,'QA-LEGACY-FIXED','Synthetic historical claim','Verified synthetic source','{}','manager','pending_manager',3)");
    await assert.rejects(()=>claim(74,{claimant:{id:3,name:'Synthetic Staff'},basePath:''},db),/different mobile account number/);
    await assert.rejects(()=>safeDecision(74001,'approve',{user:manager},db),/different mobile account number/);
    assert.equal(await status(74001),'pending_manager');
    assert.equal((await fixture.query('SELECT assigned_staff_id FROM customer_accounts WHERE id=74'))[0][0].assigned_staff_id,null);
    await fixture.execute("UPDATE fixed_accounts SET linked_mobile_account_number='QA-LEGACY-FIXED' WHERE id=74");
    const legacyFixedResult=await safeDecision(74001,'approve',{user:manager,reason:'Verified complete historical scope'},db);
    assert.equal(legacyFixedResult.classification,'safe_to_apply');
    assert.equal(await status(74001),'applied');
    assert.deepEqual((await fixture.query('SELECT assigned_staff_id FROM fixed_accounts WHERE id IN (74,75) ORDER BY id'))[0].map(x=>Number(x.assigned_staff_id)),[3,5]);
    console.log('TK2M_HISTORICAL_CLAIM_EXACT_LINKED_SCOPE_MARIADB_PASS');

    {
    // Actual owner preview against disposable MariaDB, using the same group
    // loader and EJS as the production screen. No application mutation.
    await fixture.query("ALTER TABLE staff_users ADD first_name VARCHAR(80), ADD surname VARCHAR(80); ALTER TABLE clients ADD last_upgrade_consultant VARCHAR(100), ADD previous_upgrade_date DATE; ALTER TABLE tk2m_upgrade_worklists ADD recipient_staff_id BIGINT NULL");
    await fixture.query("CREATE TABLE IF NOT EXISTS customer_followups(id BIGINT PRIMARY KEY,client_id BIGINT,assigned_to BIGINT,status VARCHAR(20)); CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id BIGINT); CREATE TABLE crm_master_customers(run_id BIGINT,customer_key VARCHAR(100),crm_account_id BIGINT,account_number VARCHAR(80),verification_state VARCHAR(40)); CREATE TABLE crm_master_services(run_id BIGINT,crm_client_id BIGINT,crm_account_id BIGINT,master_customer_key VARCHAR(100),link_state VARCHAR(40))");
    await fixture.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,assigned_staff_id,assignment_confirmed_at,display_name) VALUES(800,'QA-PREVIEW','QA-PREVIEW',5,'2026-12-01 08:00:00','Synthetic preview account'); INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(800,800,'QA-PREVIEW','Synthetic preview A',1,'client','active'),(801,800,'QA-PREVIEW','Synthetic preview B',1,'client','active'); INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES(800,'QA-PREVIEW',5,1,1); INSERT INTO crm_master_active VALUES(1,1); INSERT INTO crm_master_customers VALUES(1,'fixture-preview',800,'QA-PREVIEW','account_reference'); INSERT INTO crm_master_services VALUES(1,800,800,'fixture-preview','crm_customer_linked'),(1,801,800,'fixture-preview','verified_crm_supplier_link')");
    await setKeys(reviewer,['ownership.resolve']);
    const snapshot=async()=>{
      const out={};
      for(const table of ['clients','customer_accounts','client_assignments','fixed_accounts','data_change_requests','audit_log','staff_tasks','customer_followups','tk2m_upgrade_worklists','tk2m_upgrade_worklist_items','crm_master_active','crm_master_customers','crm_master_services']){
        const [rows]=await fixture.query('SELECT * FROM '+table);
        out[table]=rows.map(row=>JSON.stringify(row)).sort();
      }
      return out;
    };
    await fixture.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,display_name) VALUES(802,'QA-INTEGRITY-ONLY','QA-INTEGRITY-ONLY','Synthetic integrity only'); INSERT INTO clients(id,account_id,account_number,client_name,is_active,lifecycle_status,line_status) VALUES(802,802,'QA-INTEGRITY-ONLY','Synthetic no owner',1,'client','unknown')");
    const beforePreview=await snapshot();
    const preview=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-PREVIEW',proposal:'1'}});
    assert.equal(preview.status,200);
    assert.equal(preview.locals.clients.length,1);
    const proposedCard=preview.locals.clients[0],plan=preview.locals.ownershipProposal;
    assert.equal(plan.byGroup.get(proposedCard).category,'ready');
    assert.equal(plan.byGroup.get(proposedCard).missing,1);
    assert.equal(plan.categories.ready.lines,1);
    assert.match(plan.digest,/^[a-f0-9]{64}$/);
    const renderAssignments=(r,user)=>ejs.render(sqlFile('views/client-assignment-centre.ejs'),{...r.locals,basePath:'',panelMode:false,currentUser:user,isLive:true},{filename:path.join(__dirname,'..','views','client-assignment-centre.ejs')});
    const previewHtml=renderAssignments(preview,owner);
    assert.match(previewHtml,/Ownership reconciliation preview/);
    assert.match(previewHtml,/Preview complete — no customer data changed/);
    assert.match(previewHtml,/Proposed insert-only correction/);
    assert.match(previewHtml,/Proposed cohort fingerprint/);
    assert.doesNotMatch(previewHtml,/Apply reconciliation|Apply proposed corrections/);
    const again=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-PREVIEW',proposal:'1'}});
    assert.equal(again.locals.ownershipProposal.digest,plan.digest);
    for(const actor of [manager,staff,reviewer,admin]){
      assert.equal((await invoke(assignmentGet,{user:actor,query:{view:'review',proposal:'1'}})).status,403);
    }
    assert.equal((await invoke(assignmentGet,{user:owner,query:{view:'manage',proposal:'1'}})).status,403);
    const managerView=await invoke(assignmentGet,{user:manager,query:{view:'review',q:'QA-PREVIEW'}});
    assert.equal(managerView.status,200);
    assert.doesNotMatch(renderAssignments(managerView,manager),/Generate reconciliation preview/);
    const ordinary=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-INTEGRITY-ONLY',proposal:'1'}});
    assert.equal(ordinary.locals.clients.length,0);
    const focus=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-INTEGRITY-ONLY',proposal:'1',focus:'integrity'}});
    assert.equal(focus.status,200);assert.equal(focus.locals.clients.length,1);
    assert.equal(focus.locals.ownershipProposal.digest,plan.digest);
    const focusGroup=focus.locals.clients[0],priority=focus.locals.ownershipProposal.integrity.byGroup.get(focusGroup);
    assert.deepEqual(priority.reasons,['missing_canonical','no_direct_or_canonical']);
    assert.equal(priority.withoutEither,1);
    const focusHtml=renderAssignments(focus,owner);
    assert.match(focusHtml,/Showing priority cases only/);
    assert.match(focusHtml,/Priority integrity review/);
    assert.match(focusHtml,/name="focus" value="integrity"/);
    assert.match(focusHtml,/focus=integrity.*preview_refresh=/);
    assert.equal((await invoke(assignmentGet,{user:owner,query:{view:'review',focus:'integrity'}})).status,403);
    for(const actor of [manager,staff,reviewer,admin])assert.equal((await invoke(assignmentGet,{user:actor,query:{view:'review',proposal:'1',focus:'integrity'}})).status,403);
    const readyFocus=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-PREVIEW',proposal:'1',focus:'integrity'}});
    assert.equal(readyFocus.locals.clients.length,0);
    console.log('TK2M_PRIORITY_INTEGRITY_REAL_MARIADB_PASS: owner-only focused route, actual unowned group outside standard review, stable fingerprint, unchanged business tables');
    assert.deepEqual(await snapshot(),beforePreview);
    await fixture.query("UPDATE crm_master_customers SET verification_state='needs_identity_review' WHERE customer_key='fixture-preview'");
    const changed=await invoke(assignmentGet,{user:owner,query:{view:'review',q:'QA-PREVIEW',proposal:'1'}});
    assert.equal(changed.locals.ownershipProposal.byGroup.get(changed.locals.clients[0]).category,'exception');
    assert.notEqual(changed.locals.ownershipProposal.digest,plan.digest);
    assert.equal((await fixture.query('SELECT COUNT(*) n FROM client_assignments WHERE client_id=801'))[0][0].n,0);
    await setKeys(reviewer,[]);
    console.log('TK2M_OWNERSHIP_PREVIEW_REAL_MARIADB_PASS: actual owner GET and EJS, unique scope, master proof, stable fingerprint, manager/staff/admin/delegated denial, unchanged business tables');
    }

    const history=await invoke(get,{query:{tab:'history'}});
    assert.ok(history.locals.items.some(x=>x.id==='change-1'));
    assert.ok(history.locals.items.some(x=>x.id==='task-'+task&&x.decision==='Accepted & Archived'));
    const finalQueue=await invoke(get,{query:{tab:'all'}});
    assert.ok(!finalQueue.locals.items.some(x=>x.kind==='task'&&x.id===task));
    console.log('TK2M_APPROVAL_CENTRE_REAL_MARIADB_PASS: decoded JSON/text/Buffer, actual queue and owner approve/keep, roles, atomic audit rollback, all linked lines, task accept/archive/return, duplicate/stale denial and protected upgrade worklists.');
  }finally{await fixture.end();await pool.end();}
}
run().catch(e=>{console.error(e);process.exitCode=1});
