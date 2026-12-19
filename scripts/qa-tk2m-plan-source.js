'use strict';
// Disposable MariaDB only; exact application-pool adapter, no live endpoint.
const assert=require('node:assert/strict');
const mysql=require('mysql2/promise');
const {spawnSync}=require('node:child_process');
const {applyReviewedPlan}=require('./tk2m-plan-source');
const crypto=require('node:crypto');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const exact=process.argv.includes('--exact-chain');
const schema='tk2m_plan_node_qa',user='tk2m_plan_node_src',password='synthetic-node-plan-fixture-only';
const port=Number(process.env.QA_DB_PORT),CID=process.env.QA_DB_CONTAINER;
assert.match(CID||'',/^[a-f0-9]{12,64}$/);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.QA_DB_PASSWORD,'synthetic-ci-only-not-a-production-secret');
assert.ok(Number.isInteger(port)&&port>0&&port<65536);
const root=mysql.createPool({host:'127.0.0.1',port,user:'root',password:process.env.QA_DB_PASSWORD,connectionLimit:1});
const pool=mysql.createPool({host:'127.0.0.1',port,user,password,database:schema,connectionLimit:1,charset:'utf8mb4'});
const identity={schema,user,host:'%',allowExistingScopedAll:true};
const python="import copy,json\nimport test_tk2m_migration_plan as f\nimport tk2m_migration_plan as p\ndef check(sql, result): return {\"sql\":sql,\"sha256\":p.digest(result)}\npreserve=[\"SELECT id,role,is_active,deleted_at FROM staff_users ORDER BY id;\",\"SELECT id,label FROM fixture_customer ORDER BY id;\"]\ntable=\"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations';\"\ncolumn=\"SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_revision';\"\nd1=f.document()\nd1[\"migrations\"][0][\"before\"]=[check(table,b\"0\\n\")]\nd1[\"migrations\"][0][\"after\"]=[check(table,b\"1\\n\"),check(\"SELECT COUNT(*) FROM tk2m_staff_delegations;\",b\"0\\n\")]\nd1[\"migrations\"][0][\"preserve\"]=preserve\nactual=f.ROOT / \"migrations\" / \"plan.json\"\nif actual.exists():\n committed=json.loads(actual.read_bytes())\n d1=copy.deepcopy(committed)\n d1[\"migrations\"]=d1[\"migrations\"][:1]\n preserve=d1[\"migrations\"][0][\"preserve\"]\n assert (f.ROOT / f\"migrations/{f.FIRST_ID}.sql\").read_bytes()==f.FIRST\n import hashlib\n old=f.raw(d1)\n assert hashlib.sha1((\"blob %d\\0\" % len(old)).encode()+old).hexdigest()==\"7706de41dd9c759b604b3df6cf0d4cb158e7beba\"\n candidate=p.load_plan(actual.read_bytes(),p.repository_reader(str(f.ROOT.resolve())))\n assert candidate[:1]==p.load_plan(old,f.read_file)\n assert len(candidate)==8 and candidate[7].id=='048_repair_cellbase_links' and candidate[6].id=='047_repairs' and candidate[5].id=='046_cellbase_history' and candidate[4].id=='045_owner_priority_note_important' and candidate[3].id=='044_owner_priorities' and candidate[1].id==\"042_staff_daily_priorities\" and candidate[2].id==\"043_merge_proposal_storage\"\nd2=copy.deepcopy(d1)\nm=f.descriptor(f.SECOND_ID,f.SECOND,[])\nm[\"before\"]=[check(column,b\"0\\n\")]\nm[\"after\"]=[check(column,b\"1\\n\")]\nm[\"preserve\"]=preserve+[\"SELECT staff_id,capability,granted_role,starts_on,ends_on,granted_by,invalidated_at FROM tk2m_staff_delegations ORDER BY staff_id,capability;\"]\nd2[\"migrations\"].append(m)\nif __import__(\"sys\").argv[1]==\"exact\":\n prior=copy.deepcopy(committed)\n prior[\"migrations\"]=prior[\"migrations\"][:2]\n raw=(json.dumps(prior,sort_keys=True,separators=(\",\",\":\"))+\"\\n\").encode()\n assert p.digest(raw)==\"f3ad6b7c5cf5294aa432351dc8bcaf4c411af998e1fcb3be51ff6852ef515139\"\n reader=p.repository_reader(str(f.ROOT.resolve()))\n print(json.dumps([p.describe_plan(p.load_plan(x,reader),p.digest(x)) for x in [f.raw(d1),raw,(json.dumps(dict(committed,migrations=committed['migrations'][:3]),sort_keys=True,separators=(',',':'))+'\\n').encode(),(json.dumps(dict(committed,migrations=committed['migrations'][:4]),sort_keys=True,separators=(',',':'))+'\\n').encode(),(json.dumps(dict(committed,migrations=committed['migrations'][:5]),sort_keys=True,separators=(',',':'))+'\\n').encode(),(json.dumps(dict(committed,migrations=committed['migrations'][:6]),sort_keys=True,separators=(',',':'))+'\\n').encode(),(json.dumps(dict(committed,migrations=committed['migrations'][:7]),sort_keys=True,separators=(',',':'))+'\\n').encode(),actual.read_bytes()]]))\nelse:\n print(json.dumps([p.describe_plan(p.load_plan(f.raw(d),f.read_file),p.digest(f.raw(d))) for d in [d1,d2]]))";
const r=spawnSync('python3',['-c',python,exact?'exact':'generic'],{cwd:__dirname,encoding:'utf8',timeout:10000});
assert.equal(r.status,0,r.stderr);
const [first,second,third,fourth,fifth,sixth,seventh,eighth]=JSON.parse(r.stdout);
const tick=String.fromCharCode(96);
const mirror='tk2m_plan_node_recovery_qa';
function cli(sql){
  const x=spawnSync('docker',['exec','-i','-e','MYSQL_PWD='+process.env.QA_DB_PASSWORD,CID,
    'mariadb','-uroot','--batch','--skip-column-names','--raw','--binary-mode','--default-character-set=utf8mb4','--local-infile=0','--skip-reconnect',mirror],
    {input:sql,timeout:30000,maxBuffer:2*1024*1024});
  assert.equal(x.status,0,x.stderr.toString());return x.stdout;
}
function shape(name){
  const raw=cli('SHOW CREATE TABLE '+tick+name+tick+';').toString('utf8').replace(/ AUTO_INCREMENT=\d+(?= |[\r\n]|$)/g,'');
  return sha(Buffer.from(raw,'utf8'));
}
function contexts(){
  return Object.fromEntries(cli('SELECT TRIGGER_NAME,SQL_MODE,CHARACTER_SET_CLIENT,COLLATION_CONNECTION,DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;')
    .toString('utf8').split('\n').filter(Boolean).map(line=>{const [name,mode,...rest]=line.split('\t');return [name,[mode.split(',').sort().join(','),...rest]];}));
}
function rehearse(plan,created,changed){
  const m=plan.migrations.at(-1);
  const beforeSchemaSha256=Object.fromEntries(changed.map(n=>[n,shape(n)]));
  const beforeTriggerContext=contexts();
  const preservationSha256=m.preserve.map(s=>sha(cli(s)));
  for(const a of m.before)assert.equal(sha(cli(a.sql)),a.sha256);
  for(const sql of m.sql)cli(sql);
  for(const a of m.after)assert.equal(sha(cli(a.sql)),a.sha256);
  assert.deepEqual(m.preserve.map(s=>sha(cli(s))),preservationSha256);
  const afterSchemaSha256=Object.fromEntries([...changed,...created].map(n=>[n,shape(n)]));
  return {descriptorSha256:m.descriptorSha256,preservationSha256,beforeSchemaSha256,afterSchemaSha256,newTables:created,beforeTriggerContext,afterTriggerContext:contexts()};
}
async function main(){
  // Exact observed TK2M database defaults, without changing the UTF-8 client connection.
  await root.query('CREATE DATABASE '+tick+schema+tick+' CHARACTER SET latin1 COLLATE latin1_swedish_ci');
  await root.query('CREATE DATABASE '+tick+mirror+tick+' CHARACTER SET latin1 COLLATE latin1_swedish_ci');
  await root.query("CREATE USER '"+user+"'@'%' IDENTIFIED BY '"+password+"'");
  // Match existing TK2M's schema-local ALL PRIVILEGES; not global access.
  await root.query('GRANT ALL PRIVILEGES ON '+tick+schema.replaceAll('_','\\_')+tick+".* TO '"+user+"'@'%'");
  await pool.query("CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,role ENUM('owner','manager','staff') NOT NULL,is_active TINYINT NOT NULL,deleted_at DATETIME NULL) ENGINE=InnoDB");
  await pool.query('CREATE TABLE fixture_customer(id INT PRIMARY KEY,label VARCHAR(40)) ENGINE=InnoDB');
  await pool.query("INSERT INTO staff_users VALUES(1,'owner',1,NULL),(2,'staff',1,NULL)");
  await pool.query("INSERT INTO fixture_customer VALUES(1,'synthetic-a'),(2,'synthetic-b')");
  await pool.query("CREATE TABLE customer_accounts(id INT PRIMARY KEY) ENGINE=InnoDB");
  await pool.query("CREATE TABLE clients(id INT PRIMARY KEY,account_id INT) ENGINE=InnoDB");
  await pool.query("INSERT INTO customer_accounts VALUES(1),(2)");
  await pool.query("INSERT INTO clients VALUES(10,1),(20,2)");
  await pool.query('CREATE TABLE schema_migrations(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,migration_name VARCHAR(255) NOT NULL UNIQUE,checksum CHAR(64) NOT NULL,application_version VARCHAR(50),applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  for(const [name,checksum] of first.baseline)await pool.execute('INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES(?,?,?)',[name,checksum,'fixture']);
  // Build a matching independent fixture baseline via real MariaDB CLI, not
  // mysql2. This catches wire-output or canonical DDL hash differences.
  cli("CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,role ENUM('owner','manager','staff') NOT NULL,is_active TINYINT NOT NULL,deleted_at DATETIME NULL) ENGINE=InnoDB;"
      +"CREATE TABLE fixture_customer(id INT PRIMARY KEY,label VARCHAR(40)) ENGINE=InnoDB;"
      +"INSERT INTO staff_users VALUES(1,'owner',1,NULL),(2,'staff',1,NULL);"
      +"INSERT INTO fixture_customer VALUES(1,'synthetic-a'),(2,'synthetic-b');"
      +"CREATE TABLE customer_accounts(id INT PRIMARY KEY) ENGINE=InnoDB;CREATE TABLE clients(id INT PRIMARY KEY,account_id INT) ENGINE=InnoDB;"
      +"INSERT INTO customer_accounts VALUES(1),(2);INSERT INTO clients VALUES(10,1),(20,2);");
  const receipt1=rehearse(first,['tk2m_staff_delegations'],[]);
  const trigger=Object.keys(receipt1.afterTriggerContext)[0];
  assert.equal(receipt1.afterTriggerContext[trigger][3],'latin1_swedish_ci');
  function opts(plan,events,expectedRecovery){
    const m=plan.migrations.at(-1);
    return {expectedFile:m.file.split('/').at(-1),expectedSha:m.sha256,expectedPlanSha:plan.planSha256,
      expectedRecovery,guard:async()=>assert.equal(process.env.GITHUB_ACTIONS,'true'),
      record:async(stage,fields)=>events.push({stage,fields})};
  }
  let events=[];
  await assert.rejects(applyReviewedPlan(pool,first,{...identity,allowExistingScopedAll:false},opts(first,events)),/preflight refused/);
  assert.deepEqual(events,[]);
  await assert.rejects(applyReviewedPlan(pool,first,identity,opts(first,events,{...receipt1,preservationSha256:['0'.repeat(64)]})),/preflight refused/);
  assert.deepEqual(events,[]);
  // Hosting inventory 10 December: the existing CRM principal is also
  // granted ALL on a second schema. Prove this is a real preflight refusal
  // before any DDL or journal intent; do not weaken the exclusive-schema gate.
  const legacy='tk2m_plan_node_legacy_qa';
  const legacyScope=tick+legacy.replaceAll('_','\\_')+tick+'.*';
  await root.query('CREATE DATABASE '+tick+legacy+tick);
  await root.query('CREATE TABLE '+tick+legacy+tick+'.sentinel(id INT PRIMARY KEY)');
  await root.query('INSERT INTO '+tick+legacy+tick+'.sentinel VALUES(99)');
  await root.query('GRANT ALL PRIVILEGES ON '+legacyScope+" TO '"+user+"'@'%'");
  const [visible]=await pool.query('SHOW DATABASES');
  assert.ok(visible.some(x=>Object.values(x).includes(legacy)));
  await assert.rejects(applyReviewedPlan(pool,first,identity,opts(first,events,receipt1)),/preflight refused/);
  assert.deepEqual(events,[]);
  const [[notCreated]]=await pool.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations'");
  assert.equal(Number(notCreated.n),0);
  const [[ledger]]=await pool.query('SELECT COUNT(*) n FROM schema_migrations');
  assert.equal(Number(ledger.n),first.baseline.length);
  const [[sentinel]]=await root.query('SELECT id FROM '+tick+legacy+tick+'.sentinel');
  assert.equal(sentinel.id,99);
  await root.query('REVOKE ALL PRIVILEGES ON '+legacyScope+" FROM '"+user+"'@'%'");
  console.log('TK2M_REAL_SECOND_SCHEMA_GRANT_PREFLIGHT_REFUSAL_PASS');
  const mismatched={...receipt1,afterTriggerContext:{[trigger]:[...receipt1.afterTriggerContext[trigger].slice(0,3),'utf8mb4_unicode_ci']}};
  await assert.rejects(applyReviewedPlan(pool,first,identity,opts(first,events,mismatched)),/preflight refused/);
  assert.deepEqual(events,[]);
  const pre=await applyReviewedPlan(pool,first,identity,{...opts(first,events,receipt1),preflightOnly:true});
  assert.equal(pre.status,'preflight_verified');assert.deepEqual(events,[]);
  const [[beforePreflightDDL]]=await pool.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations'");
  assert.equal(Number(beforePreflightDDL.n),0);
  const [[beforePreflightLedger]]=await pool.query('SELECT COUNT(*) n FROM schema_migrations');
  assert.equal(Number(beforePreflightLedger.n),first.baseline.length);
  const result=await applyReviewedPlan(pool,first,identity,opts(first,events,receipt1));
  assert.equal(result.status,'applied');
  assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
  await pool.query("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) VALUES(2,'fixture-report','staff','2026-12-10',1)");
  cli("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) VALUES(2,'fixture-report','staff','2026-12-10',1);");
  if(exact){
    const fixture="CREATE TABLE staff_tasks(id INT PRIMARY KEY) ENGINE=InnoDB;CREATE TABLE tk2m_upgrade_worklist_items(id INT PRIMARY KEY) ENGINE=InnoDB;CREATE TABLE staff_attention_acknowledgments(id INT PRIMARY KEY) ENGINE=InnoDB;INSERT INTO staff_tasks VALUES(1);INSERT INTO tk2m_upgrade_worklist_items VALUES(2);INSERT INTO staff_attention_acknowledgments VALUES(3);";
    for(const statement of fixture.split(';').filter(Boolean))await pool.query(statement);
    cli(fixture);
  }
  const receipt2=rehearse(second,exact?['tk2m_priority_audit','tk2m_staff_priorities']:[],exact?[]:['tk2m_staff_delegations']);
  events=[];
  await assert.rejects(applyReviewedPlan(pool,second,identity,opts(second,events,{...receipt2,beforeSchemaSha256:{tk2m_staff_delegations:'0'.repeat(64)}})),/preflight refused/);
  assert.deepEqual(events,[]);
  await applyReviewedPlan(pool,second,identity,opts(second,events,receipt2));
  assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
  const [grant]=await pool.query('SELECT staff_id,capability,'+(exact?'':'qa_revision,')+'invalidated_at FROM tk2m_staff_delegations');
  assert.equal(grant.length,1);assert.equal(Number(grant[0].staff_id),2);assert.equal(grant[0].capability,'fixture-report');
  if(!exact)assert.equal(grant[0].qa_revision,0);assert.equal(grant[0].invalidated_at,null);
  events=[];
  await assert.rejects(applyReviewedPlan(pool,second,identity,opts(second,events,receipt2)),/preflight refused/);
  assert.deepEqual(events,[]);
  if(exact){
    const fixture="INSERT INTO tk2m_staff_priorities(staff_id,planned_for,priority_rank,source_kind,title) VALUES(2,'2026-12-11',1,'manual','Synthetic priority');INSERT INTO tk2m_priority_audit(staff_id,actor_staff_id,business_day,context_kind,view_id,event_type) VALUES(2,2,'2026-12-11','my_day','00000000-0000-4000-8000-000000000001','displayed');";
    for(const statement of fixture.split(';').filter(Boolean))await pool.query(statement);
    cli(fixture);
    const before=JSON.stringify(await Promise.all(['tk2m_staff_priorities','tk2m_priority_audit','staff_tasks','tk2m_upgrade_worklist_items','staff_attention_acknowledgments','clients','customer_accounts','tk2m_staff_delegations'].map(async t=>(await pool.query('SELECT * FROM '+t))[0])));
    const tables=['tk2m_merge_case_locks','tk2m_merge_proposal_history','tk2m_merge_proposals'];
    const receipt3=rehearse(third,tables,[]);
    events=[];
    const pre3=await applyReviewedPlan(pool,third,identity,{...opts(third,events,receipt3),preflightOnly:true});
    assert.equal(pre3.status,'preflight_verified');assert.deepEqual(events,[]);
    const applied=await applyReviewedPlan(pool,third,identity,opts(third,events,receipt3));
    assert.equal(applied.status,'applied');assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    for(const t of tables){const [[row]]=await pool.query('SELECT COUNT(*) n FROM '+t);assert.equal(Number(row.n),0);}
    const [[ledger]]=await pool.execute('SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=?',['043_merge_proposal_storage.sql',third.migrations.at(-1).sha256]);assert.equal(Number(ledger.n),1);
    assert.equal(JSON.stringify(await Promise.all(['tk2m_staff_priorities','tk2m_priority_audit','staff_tasks','tk2m_upgrade_worklist_items','staff_attention_acknowledgments','clients','customer_accounts','tk2m_staff_delegations'].map(async t=>(await pool.query('SELECT * FROM '+t))[0]))),before);
    events=[];await assert.rejects(applyReviewedPlan(pool,third,identity,opts(third,events,receipt3)),/preflight refused/);assert.deepEqual(events,[]);
    const receipt4=rehearse(fourth,['tk2m_owner_priorities'],[]);
    events=[];
    assert.equal((await applyReviewedPlan(pool,fourth,identity,opts(fourth,events,receipt4))).status,'applied');
    assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    // Exact 045: additive columns on an existing table with synthetic rows present.
    const ownerRows="INSERT INTO tk2m_owner_priorities(sender_id,request_id,staff_id,instruction,due_on,assigned_at) VALUES(1,'00000000-0000-4000-8000-000000000045',2,'Synthetic owner priority','2026-12-17','2026-12-17 08:00:00.000000')";
    await pool.query(ownerRows);cli(ownerRows+';');
    const ownerBefore=JSON.stringify((await pool.query('SELECT * FROM tk2m_owner_priorities ORDER BY id'))[0]);
    const receipt5=rehearse(fifth,[],['tk2m_owner_priorities']);
    events=[];
    assert.equal((await applyReviewedPlan(pool,fifth,identity,opts(fifth,events,receipt5))).status,'applied');
    assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    const [owned]=await pool.query('SELECT id,sender_id,request_id,staff_id,instruction,due_on,assigned_at,read_at,acknowledged_at,started_at,completed_at,important,waiting_note FROM tk2m_owner_priorities ORDER BY id');
    assert.equal(JSON.stringify(owned.map(({important,waiting_note,...rest})=>rest)),ownerBefore);
    assert.ok(owned.every(r=>Number(r.important)===0&&r.waiting_note===null));
    const [[ledger5]]=await pool.execute('SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=? AND application_version=?',['045_owner_priority_note_important.sql',fifth.migrations.at(-1).sha256,'tk2m-plan-v1']);assert.equal(Number(ledger5.n),1);
    events=[];await assert.rejects(applyReviewedPlan(pool,fifth,identity,opts(fifth,events,receipt5)),/preflight refused/);assert.deepEqual(events,[]);
    console.log('TK2M_EXACT_045_SOURCE_APPLY_ADDS_COLUMNS_PRESERVES_OWNER_PRIORITIES_PASS');
    // Exact 046: ten new empty Cellbase history tables; every existing table keeps its rows.
    const cbTables=['tk2m_cb_claims','tk2m_cb_customer_links','tk2m_cb_customers','tk2m_cb_devices','tk2m_cb_imeis','tk2m_cb_import_runs','tk2m_cb_invoice_lines','tk2m_cb_invoices','tk2m_cb_orders','tk2m_cb_repairs'];
    const before6=JSON.stringify(await Promise.all(['tk2m_owner_priorities','tk2m_staff_priorities','clients','customer_accounts','tk2m_staff_delegations'].map(async t=>(await pool.query('SELECT * FROM '+t))[0])));
    const receipt6=rehearse(sixth,cbTables,[]);
    events=[];
    assert.equal((await applyReviewedPlan(pool,sixth,identity,opts(sixth,events,receipt6))).status,'applied');
    assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    for(const t of cbTables){const [[row]]=await pool.query('SELECT COUNT(*) n FROM '+t);assert.equal(Number(row.n),0);}
    assert.equal(JSON.stringify(await Promise.all(['tk2m_owner_priorities','tk2m_staff_priorities','clients','customer_accounts','tk2m_staff_delegations'].map(async t=>(await pool.query('SELECT * FROM '+t))[0]))),before6);
    const [[ledger6]]=await pool.execute('SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=? AND application_version=?',['046_cellbase_history.sql',sixth.migrations.at(-1).sha256,'tk2m-plan-v1']);assert.equal(Number(ledger6.n),1);
    events=[];await assert.rejects(applyReviewedPlan(pool,sixth,identity,opts(sixth,events,receipt6)),/preflight refused/);assert.deepEqual(events,[]);
    console.log('TK2M_EXACT_046_SOURCE_APPLY_CREATES_EMPTY_CELLBASE_HISTORY_TABLES_PASS');
    // Exact 047: four new empty Repairs tables; Cellbase history and CRM rows unchanged.
    const rpTables=['tk2m_loan_devices','tk2m_repair_events','tk2m_repair_suppliers','tk2m_repairs'];
    const before7=JSON.stringify(await Promise.all(['tk2m_owner_priorities','clients','customer_accounts','tk2m_cb_repairs','tk2m_cb_customer_links'].map(async t=>(await pool.query('SELECT * FROM '+t))[0])));
    const receipt7=rehearse(seventh,rpTables,[]);
    events=[];
    assert.equal((await applyReviewedPlan(pool,seventh,identity,opts(seventh,events,receipt7))).status,'applied');
    assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    for(const t of rpTables){const [[row]]=await pool.query('SELECT COUNT(*) n FROM '+t);assert.equal(Number(row.n),0);}
    assert.equal(JSON.stringify(await Promise.all(['tk2m_owner_priorities','clients','customer_accounts','tk2m_cb_repairs','tk2m_cb_customer_links'].map(async t=>(await pool.query('SELECT * FROM '+t))[0]))),before7);
    const [[ledger7]]=await pool.execute('SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=? AND application_version=?',['047_repairs.sql',seventh.migrations.at(-1).sha256,'tk2m-plan-v1']);assert.equal(Number(ledger7.n),1);
    events=[];await assert.rejects(applyReviewedPlan(pool,seventh,identity,opts(seventh,events,receipt7)),/preflight refused/);assert.deepEqual(events,[]);
    console.log('TK2M_EXACT_047_SOURCE_APPLY_CREATES_EMPTY_REPAIRS_TABLES_PASS');
    // Exact 048: one new empty link table; Repairs, Cellbase history and CRM rows unchanged.
    // Same synthetic Repairs row in the source and in the independent CLI mirror.
    const rp8="INSERT INTO tk2m_repairs(id,customer_name,fault_description,status,booked_by,booked_at,updated_at) VALUES(1,'Synthetic','Synthetic fault','booked_in',1,'2026-12-19 00:00:00','2026-12-19 00:00:00');";
    await pool.query(rp8);cli(rp8);
    const keep8=['tk2m_owner_priorities','clients','customer_accounts','tk2m_cb_repairs','tk2m_cb_customer_links','tk2m_repairs','tk2m_repair_events','tk2m_repair_suppliers','tk2m_loan_devices'];
    const before8=JSON.stringify(await Promise.all(keep8.map(async t=>(await pool.query('SELECT * FROM '+t))[0])));
    const receipt8=rehearse(eighth,['tk2m_repair_cellbase_links'],[]);
    events=[];
    assert.equal((await applyReviewedPlan(pool,eighth,identity,opts(eighth,events,receipt8))).status,'applied');
    assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
    {const [[row]]=await pool.query('SELECT COUNT(*) n FROM tk2m_repair_cellbase_links');assert.equal(Number(row.n),0);}
    assert.equal(JSON.stringify(await Promise.all(keep8.map(async t=>(await pool.query('SELECT * FROM '+t))[0]))),before8);
    const [[ledger8]]=await pool.execute('SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=? AND application_version=?',['048_repair_cellbase_links.sql',eighth.migrations.at(-1).sha256,'tk2m-plan-v1']);assert.equal(Number(ledger8.n),1);
    events=[];await assert.rejects(applyReviewedPlan(pool,eighth,identity,opts(eighth,events,receipt8)),/preflight refused/);assert.deepEqual(events,[]);
    console.log('TK2M_EXACT_048_SOURCE_APPLY_CREATES_EMPTY_REPAIR_LINK_TABLE_PASS');
    console.log('TK2M_EXACT_043_SOURCE_APPLY_PRESERVES_042_PRIORITIES_AND_AUDIT_PASS');
  }
  await pool.query("UPDATE staff_users SET role='manager' WHERE id=2");
  await pool.query("UPDATE staff_users SET role='staff' WHERE id=2");
  const [[row]]=await pool.query('SELECT COUNT(*) n FROM tk2m_staff_delegations WHERE invalidated_at IS NOT NULL');
  assert.equal(Number(row.n),1);
  console.log('TK2M_REUSABLE_NODE_SOURCE_ADAPTER_TWO_RELEASES_PASS');
  console.log('TK2M_REAL_CLI_REHEARSAL_TO_NODE_SCHEMA_AND_DATA_BINDING_PASS');
  console.log('TK2M_REAL_READONLY_SOURCE_PREFLIGHT_BEFORE_MIGRATION_INTENT_PASS');
  console.log('TK2M_REAL_HOST_LATIN1_DATABASE_DEFAULT_TRIGGER_CONTEXT_PASS');
  // The second invocation uses the same explicitly admitted CI identity,
  // not a wider production guard. These fixture objects were created above
  // in this disposable service, and are removed only after a successful proof.
  await pool.end();
  await root.query("DROP USER 'tk2m_plan_node_src'@'%'");
  for(const n of [schema,mirror,legacy])await root.query('DROP DATABASE '+tick+n+tick);
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await pool.end().catch(()=>{});await root.end()});
