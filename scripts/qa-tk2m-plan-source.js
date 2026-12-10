'use strict';
// Disposable MariaDB only; exact application-pool adapter, no live endpoint.
const assert=require('node:assert/strict');
const mysql=require('mysql2/promise');
const {spawnSync}=require('node:child_process');
const {applyReviewedPlan}=require('./tk2m-plan-source');
const schema='tk2m_plan_node_qa',user='tk2m_plan_node_src',password='synthetic-node-plan-fixture-only';
const port=Number(process.env.QA_DB_PORT);
assert.equal(process.env.GITHUB_ACTIONS,'true');
assert.equal(process.env.QA_DB_PASSWORD,'synthetic-ci-only-not-a-production-secret');
assert.ok(Number.isInteger(port)&&port>0&&port<65536);
const root=mysql.createPool({host:'127.0.0.1',port,user:'root',password:process.env.QA_DB_PASSWORD,connectionLimit:1});
const pool=mysql.createPool({host:'127.0.0.1',port,user,password,database:schema,connectionLimit:1,charset:'utf8mb4'});
const identity={schema,user,host:'%',allowExistingScopedAll:true};
const python="import copy,json\nimport test_tk2m_migration_plan as f\nimport tk2m_migration_plan as p\ndef check(sql, result): return {\"sql\":sql,\"sha256\":p.digest(result)}\npreserve=[\"SELECT id,role,is_active,deleted_at FROM staff_users ORDER BY id;\",\"SELECT id,label FROM fixture_customer ORDER BY id;\"]\ntable=\"SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations';\"\ncolumn=\"SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='tk2m_staff_delegations' AND COLUMN_NAME='qa_revision';\"\nd1=f.document()\nd1[\"migrations\"][0][\"before\"]=[check(table,b\"0\\n\")]\nd1[\"migrations\"][0][\"after\"]=[check(table,b\"1\\n\"),check(\"SELECT COUNT(*) FROM tk2m_staff_delegations;\",b\"0\\n\")]\nd1[\"migrations\"][0][\"preserve\"]=preserve\nd2=copy.deepcopy(d1)\nm=f.descriptor(f.SECOND_ID,f.SECOND,[])\nm[\"before\"]=[check(column,b\"0\\n\")]\nm[\"after\"]=[check(column,b\"1\\n\")]\nm[\"preserve\"]=preserve+[\"SELECT staff_id,capability,granted_role,starts_on,ends_on,granted_by,invalidated_at FROM tk2m_staff_delegations ORDER BY staff_id,capability;\"]\nd2[\"migrations\"].append(m)\nprint(json.dumps([p.describe_plan(p.load_plan(f.raw(d),f.read_file),p.digest(f.raw(d))) for d in [d1,d2]]))";
const r=spawnSync('python3',['-c',python],{cwd:__dirname,encoding:'utf8',timeout:10000});
assert.equal(r.status,0,r.stderr);
const [first,second]=JSON.parse(r.stdout);
const tick=String.fromCharCode(96);
async function main(){
  await root.query('CREATE DATABASE '+tick+schema+tick+' CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  await root.query("CREATE USER '"+user+"'@'%' IDENTIFIED BY '"+password+"'");
  // Match existing TK2M's schema-local ALL PRIVILEGES; not global access.
  await root.query('GRANT ALL PRIVILEGES ON '+tick+schema.replaceAll('_','\\_')+tick+".* TO '"+user+"'@'%'");
  await pool.query("CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,role ENUM('owner','manager','staff') NOT NULL,is_active TINYINT NOT NULL,deleted_at DATETIME NULL) ENGINE=InnoDB");
  await pool.query('CREATE TABLE fixture_customer(id INT PRIMARY KEY,label VARCHAR(40)) ENGINE=InnoDB');
  await pool.query("INSERT INTO staff_users VALUES(1,'owner',1,NULL),(2,'staff',1,NULL)");
  await pool.query("INSERT INTO fixture_customer VALUES(1,'synthetic-a'),(2,'synthetic-b')");
  await pool.query('CREATE TABLE schema_migrations(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,migration_name VARCHAR(255) NOT NULL UNIQUE,checksum CHAR(64) NOT NULL,application_version VARCHAR(50),applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  for(const [name,checksum] of first.baseline)await pool.execute('INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES(?,?,?)',[name,checksum,'fixture']);
  function opts(plan,events){
    const m=plan.migrations.at(-1);
    return {expectedFile:m.file.split('/').at(-1),expectedSha:m.sha256,expectedPlanSha:plan.planSha256,
      guard:async()=>assert.equal(process.env.GITHUB_ACTIONS,'true'),
      record:async(stage,fields)=>events.push({stage,fields})};
  }
  let events=[];
  await assert.rejects(applyReviewedPlan(pool,first,{...identity,allowExistingScopedAll:false},opts(first,events)),/preflight refused/);
  assert.deepEqual(events,[]);
  const result=await applyReviewedPlan(pool,first,identity,opts(first,events));
  assert.equal(result.status,'applied');
  assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
  await pool.query("INSERT INTO tk2m_staff_delegations(staff_id,capability,granted_role,starts_on,granted_by) VALUES(2,'fixture-report','staff','2026-12-10',1)");
  events=[];
  await applyReviewedPlan(pool,second,identity,opts(second,events));
  assert.deepEqual(events.map(x=>x.stage),['migration_intent','migration_verified']);
  const [grant]=await pool.query('SELECT staff_id,capability,qa_revision,invalidated_at FROM tk2m_staff_delegations');
  assert.equal(grant.length,1);assert.equal(Number(grant[0].staff_id),2);assert.equal(grant[0].capability,'fixture-report');
  assert.equal(grant[0].qa_revision,0);assert.equal(grant[0].invalidated_at,null);
  events=[];
  await assert.rejects(applyReviewedPlan(pool,second,identity,opts(second,events)),/preflight refused/);
  assert.deepEqual(events,[]);
  await pool.query("UPDATE staff_users SET role='manager' WHERE id=2");
  await pool.query("UPDATE staff_users SET role='staff' WHERE id=2");
  const [[row]]=await pool.query('SELECT COUNT(*) n FROM tk2m_staff_delegations WHERE invalidated_at IS NOT NULL');
  assert.equal(Number(row.n),1);
  console.log('TK2M_REUSABLE_NODE_SOURCE_ADAPTER_TWO_RELEASES_PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{await pool.end();await root.end()});
