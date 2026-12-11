'use strict';
// Disposable MariaDB only; exact application-pool adapter, no live endpoint.
const assert=require('node:assert/strict');
const mysql=require('mysql2/promise');
const {spawnSync}=require('node:child_process');
const {applyReviewedPlan}=require('./tk2m-plan-source');
const crypto=require('node:crypto');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const schema='tk2m_plan_node_qa',user='tk2m_plan_node_src',password='synthetic-node-plan-fixture-only';
const port=Number(process.env.QA_DB_PORT),CID=process.env.QA_DB_CONTAINER;
assert.match(CID||'',/^[a-f0-9]{12,64}$/);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.QA_DB_PASSWORD,'synthetic-ci-only-not-a-production-secret');
assert.ok(Number.isInteger(port)&&port>0&&port<65536);
const root=mysql.createPool({host:'127.0.0.1',port,user:'root',password:process.env.QA_DB_PASSWORD,connectionLimit:1});
const pool=mysql.createPool({host:'127.0.0.1',port,user,password,database:schema,connectionLimit:1,charset:'utf8mb4'});
const identity={schema,user,host:'%',allowExistingScopedAll:true};
const python="import copy,json\nimport test_tk2m_migration_plan as f\nimport tk2m_migration_plan as p\ndef check(sql, result): return {\"sql\":sql,\"sha256\":p.digest(result)}\npreserve=[\"SELECT id,role,is_active,deleted_at FROM staff_users ORDER BY id;\",\"SELECT id,label FROM fixture_customer ORDER BY id;\"]\ntable=\"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations';\"\ncolumn=\"SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_revision';\"\nd1=f.document()\nd1[\"migrations\"][0][\"before\"]=[check(table,b\"0\\n\")]\nd1[\"migrations\"][0][\"after\"]=[check(table,b\"1\\n\"),check(\"SELECT COUNT(*) FROM tk2m_staff_delegations;\",b\"0\\n\")]\nd1[\"migrations\"][0][\"preserve\"]=preserve\nactual=f.ROOT / \"migrations\" / \"plan.json\"\nif actual.exists():\n committed=json.loads(actual.read_bytes())\n assert f.raw(committed)==actual.read_bytes()\n d1=copy.deepcopy(committed)\n d1[\"migrations\"]=d1[\"migrations\"][:1]\n preserve=d1[\"migrations\"][0][\"preserve\"]\n assert (f.ROOT / f\"migrations/{f.FIRST_ID}.sql\").read_bytes()==f.FIRST\nelse:\n committed=None\nd2=copy.deepcopy(d1)\nm=f.descriptor(f.SECOND_ID,f.SECOND,[])\nm[\"before\"]=[check(column,b\"0\\n\")]\nm[\"after\"]=[check(column,b\"1\\n\")]\nm[\"preserve\"]=preserve+[\"SELECT staff_id,capability,granted_role,starts_on,ends_on,granted_by,invalidated_at FROM tk2m_staff_delegations ORDER BY staff_id,capability;\"]\nd2[\"migrations\"].append(m)\nif committed and len(committed[\"migrations\"])>=2:\n d2=copy.deepcopy(committed)\n d2[\"migrations\"]=d2[\"migrations\"][:2]\n assert d2[\"migrations\"][-1][\"id\"]==\"042_merge_proposal_storage\"\nprint(json.dumps([p.describe_plan(p.load_plan(f.raw(d),f.read_file),p.digest(f.raw(d))) for d in [d1,d2]]))";
const r=spawnSync('python3',['-c',python],{cwd:__dirname,encoding:'utf8',timeout:10000});
assert.equal(r.status,0,r.stderr);
const [first,second]=JSON.parse(r.stdout);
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
  const exact042=second.migrations.at(-1).file==='migrations/042_merge_proposal_storage.sql';
  const newTables=['tk2m_merge_case_locks','tk2m_merge_proposal_history','tk2m_merge_proposals'];
  const receipt2=rehearse(second,exact042?newTables:[],exact042?[]:['tk2m_staff_delegations']);
  events=[];
  await assert.rejects(applyReviewedPlan(pool,second,identity,opts(second,events,{...receipt2,beforeSchemaSha256:{tk2m_staff_delegations:'0'.repeat(64)}})),/preflight refused/);
  assert.deepEqual(events,[]);
  const pre2=await applyReviewedPlan(pool,second,identity,{...opts(second,events,receipt2),preflightOnly:true});
  assert.equal(pre2.status,'preflight_verified');assert.deepEqual(events,[]);
  if(exact042){
    const [[before]]=await pool.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('tk2m_merge_case_locks','tk2m_merge_proposal_history','tk2m_merge_proposals')");
    assert.equal(Number(before.n),0);
  }
  await applyReviewedPlan(pool,second,identity,opts(second,events,receipt2));
  assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
  const [grant]=await pool.query('SELECT staff_id,capability,'+(exact042?'':'qa_revision,')+'invalidated_at FROM tk2m_staff_delegations');
  assert.equal(grant.length,1);assert.equal(Number(grant[0].staff_id),2);assert.equal(grant[0].capability,'fixture-report');
  if(!exact042)assert.equal(grant[0].qa_revision,0);assert.equal(grant[0].invalidated_at,null);
  if(exact042){
    const [[ledger042]]=await pool.execute("SELECT COUNT(*) n FROM schema_migrations WHERE migration_name=? AND checksum=?",['042_merge_proposal_storage.sql',second.migrations.at(-1).sha256]);
    assert.equal(Number(ledger042.n),1);
    for(const name of newTables){const [[row]]=await pool.query('SELECT COUNT(*) n FROM '+name);assert.equal(Number(row.n),0);}
    console.log('TK2M_EXACT_COMMITTED_042_NODE_SOURCE_APPLY_PASS');
  }
  events=[];
  await assert.rejects(applyReviewedPlan(pool,second,identity,opts(second,events,receipt2)),/preflight refused/);
  assert.deepEqual(events,[]);
  await pool.query("UPDATE staff_users SET role='manager' WHERE id=2");
  await pool.query("UPDATE staff_users SET role='staff' WHERE id=2");
  const [[row]]=await pool.query('SELECT COUNT(*) n FROM tk2m_staff_delegations WHERE invalidated_at IS NOT NULL');
  assert.equal(Number(row.n),1);
  console.log('TK2M_REUSABLE_NODE_SOURCE_ADAPTER_TWO_RELEASES_PASS');
  console.log('TK2M_REAL_CLI_REHEARSAL_TO_NODE_SCHEMA_AND_DATA_BINDING_PASS');
  console.log('TK2M_REAL_READONLY_SOURCE_PREFLIGHT_BEFORE_MIGRATION_INTENT_PASS');
  console.log('TK2M_REAL_HOST_LATIN1_DATABASE_DEFAULT_TRIGGER_CONTEXT_PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await pool.end();await root.end()});
