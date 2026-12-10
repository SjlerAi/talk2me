'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const packageInfo = require('../package.json');

const migrationsDir = path.join(__dirname, '..', 'migrations');

function splitStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map(statement => statement.trim())
    .filter(Boolean);
}

async function ensureTrackingTable(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    migration_name VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL,
    application_version VARCHAR(50) NULL,
    applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uq_schema_migrations_name (migration_name)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

async function runLegacy(db) {
  await ensureTrackingTable(db);
  const files = fs.readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
  const [appliedRows] = await db.query('SELECT migration_name, checksum FROM schema_migrations');
  const applied = new Map(appliedRows.map(row => [row.migration_name, row.checksum]));

  let appliedCount = 0;
  for (const name of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, name), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');
    if (applied.has(name)) {
      if (applied.get(name) !== checksum) throw new Error(`Applied migration was modified: ${name}`);
      console.log(`SKIP ${name}`);
      continue;
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      for (const statement of splitStatements(sql)) await connection.query(statement);
      await connection.execute(
        'INSERT INTO schema_migrations (migration_name, checksum, application_version) VALUES (:name, :checksum, :version)',
        { name, checksum, version: packageInfo.version || null }
      );
      await connection.commit();
      appliedCount += 1;
      console.log(`APPLIED ${name}`);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  console.log(appliedCount ? `Database migrations applied: ${appliedCount}` : 'Database is up to date.');
}


const EXACT_040 = '040_account_intelligence_identity_decisions.sql';
const REQUIRED_039 = '039_account_intelligence.sql';
const PRIOR_TABLES = [
  'account_intelligence_documents','account_intelligence_entries',
  'account_intelligence_reviews','account_intelligence_account_links',
  'account_intelligence_email_drafts'
];
const NEW_TABLES = [
  'account_intelligence_identity_decisions','account_intelligence_identity_history',
  'account_intelligence_identity_import_proposals','account_intelligence_communication_reviews'
];
const LIVE_DB = 'talk_crm_stage';
const QA_DB = 'tk2m_identity_correction_qa';
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const migrationBytes = name => fs.readFileSync(path.join(migrationsDir,name));
const flag = value => String(value||'').trim().toLowerCase()==='true';

// The guarded installed deployment driver owns production authorization,
// backup/recovery and the host release lock. This script is only its exact
// migration operation; no release control or server access is introduced.
function parseMigrationMode(args,env) {
  if(args.some(x=>x.startsWith('--plan-sha256=')))
    return require('./tk2m-run-reviewed-migration').parsePlanMode(args,env);
  const touchesLive = flag(env.CRM_LIVE_MODE) ||
    String(env.DB_NAME||'').trim()===LIVE_DB ||
    String(env.APP_URL||'').trim()==='https://crm.tk2m.co.za';
  if (!args.length) {
    if (touchesLive) throw new Error('TK2M refuses unrestricted historical migrations');
    return {kind:'legacy'};
  }
  const only=args.filter(v=>v==='--only='+EXACT_040);
  const hashes=args.filter(v=>/^--sha256=[a-f0-9]{64}$/.test(v));
  if (args.length!==2 || only.length!==1 || hashes.length!==1)
    throw new Error('Only the exact reviewed 040 migration and SHA-256 are supported');
  if (!flag(env.CRM_LIVE_MODE) || String(env.CRM_STAGE_MODE||'').trim().toLowerCase()!=='false' ||
      env.DB_NAME!==LIVE_DB || env.DB_USER!=='talk_crmstg' ||
      env.APP_URL!=='https://crm.tk2m.co.za')
    throw new Error('Exact 040 operation requires the approved TK2M production identity');
  return {kind:'exact040',expectedSha:hashes[0].slice('--sha256='.length)};
}

function exactStatements(bytes) {
  // The digest must first match the reviewed source. Also independently
  // restrict execution to the four additive CREATE statements.
  const statements=splitStatements(bytes.toString('utf8').split(/\r?\n/)
    .filter(line=>!line.trimStart().startsWith('--')).join('\n'));
  const actual=statements.map(statement=>{
    const match=statement.match(/^CREATE TABLE IF NOT EXISTS ([a-z_]+) \(\s*([\s\S]*?)\s*\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci$/);
    if (!match || !NEW_TABLES.includes(match[1]) || /;|\b(?:DROP|TRUNCATE|DELETE|UPDATE|INSERT|ALTER|REPLACE)\b/i.test(match[2]))
      throw new Error('040 contains an operation outside the approved additive scope');
    const columns=match[2].split(/\r?\n/).map(line=>line.trim()).filter(line=>/^[a-z_][a-z0-9_]*\s/.test(line)).map(line=>line.split(/\s+/)[0]);
    if (!columns.length) throw new Error('040 column contract unavailable');
    return {name:match[1],statement,columns};
  });
  if(actual.length!==NEW_TABLES.length || new Set(actual.map(x=>x.name)).size!==NEW_TABLES.length)
    throw new Error('040 does not define exactly the four approved tables');
  return actual;
}

async function applyExact040(db,{expectedSha,databaseName=LIVE_DB}={}) {
  if (![LIVE_DB,QA_DB].includes(databaseName)) throw new Error('Unexpected exact migration database');
  if (databaseName===QA_DB && process.env.GITHUB_ACTIONS!=='true')
    throw new Error('Disposable exact migration fixture is CI-only');
  const bytes=migrationBytes(EXACT_040), digest=sha256(bytes);
  if (!/^[a-f0-9]{64}$/.test(expectedSha||'') || digest!==expectedSha)
    throw new Error('040 source checksum mismatch');
  const statements=exactStatements(bytes);
  const previousDigest=sha256(migrationBytes(REQUIRED_039));
  const conn=await db.getConnection();
  const lockName=databaseName+':migration:040';
  let locked=false, ddlStarted=false;
  const query=async (sql,params=[]) => (await conn.query(sql,params))[0];
  async function tableInfo(names) {
    const rows=await query('SELECT TABLE_NAME name, ENGINE engine, TABLE_TYPE kind FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('+names.map(()=>'?').join(',')+')',names);
    if(rows.some(row=>row.kind!=='BASE TABLE'||row.engine!=='InnoDB')) throw new Error('Unexpected table type or engine');
    return rows;
  }
  async function validateNewTables() {
    if ((await tableInfo(NEW_TABLES)).length!==NEW_TABLES.length) throw new Error('Incomplete 040 table set');
    for (const item of statements) {
      const rows=await query('SELECT COLUMN_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION',[item.name]);
      if (JSON.stringify(rows.map(row=>row.name))!==JSON.stringify(item.columns))
        throw new Error('040 column contract mismatch: '+item.name);
      const primary=await query("SELECT COLUMN_NAME name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX",[item.name]);
      const tablePrimary=item.statement.match(/\bPRIMARY KEY\s*\(([^)]+)\)/);
      const inlinePrimary=item.statement.match(/^\s*([a-z_][a-z0-9_]*)\s+.*\bPRIMARY KEY\s*,?\s*$/m);
      const expectedPrimary=tablePrimary?tablePrimary[1].split(',').map(x=>x.trim()):inlinePrimary?[inlinePrimary[1]]:[];
      if (!expectedPrimary.length||JSON.stringify(primary.map(row=>row.name))!==JSON.stringify(expectedPrimary))
        throw new Error('040 primary key contract mismatch: '+item.name);
    }
  }
  try {
    const [identity]=await query('SELECT DATABASE() db,VERSION() version,@@autocommit autocommit');
    if (identity.db!==databaseName || !/MariaDB/i.test(identity.version) || Number(identity.autocommit)!==1)
      throw new Error('Exact 040 database/engine/autocommit guard refused');
    const [lock]=await query('SELECT GET_LOCK(?,0) acquired',[lockName]);
    if(Number(lock.acquired)!==1)throw new Error('040 migration lock busy');
    locked=true;
    const ledger=await query('SELECT migration_name,checksum FROM schema_migrations WHERE migration_name IN (?,?)',[REQUIRED_039,EXACT_040]);
    const prev=ledger.find(row=>row.migration_name===REQUIRED_039), done=ledger.find(row=>row.migration_name===EXACT_040);
    if (!prev || prev.checksum!==previousDigest || (await tableInfo(PRIOR_TABLES)).length!==PRIOR_TABLES.length)
      throw new Error('039 prerequisite ledger/checksum/schema not verified');
    if (done) {
      if(done.checksum!==digest)throw new Error('Recorded 040 checksum differs');
      await validateNewTables();
      return {status:'already_applied',migration:EXACT_040,checksum:digest};
    }
    if ((await tableInfo(NEW_TABLES)).length!==0)
      throw new Error('Unrecorded partial or pre-existing 040 schema; reconciliation required');
    // MariaDB DDL implicitly commits. Never claim transaction rollback of
    // CREATE TABLE, and never drop an uncertain table to repair a failure.
    ddlStarted=true;
    for(const item of statements) await query(item.statement);
    await validateNewTables();
    const [write]=await conn.execute('INSERT INTO schema_migrations (migration_name,checksum,application_version) VALUES (?,?,?)',[EXACT_040,digest,packageInfo.version||null]);
    if(write.affectedRows!==1)throw new Error('040 ledger insert not verified');
    const [receipt]=await query('SELECT checksum FROM schema_migrations WHERE migration_name=?',[EXACT_040]);
    if(receipt?.checksum!==digest)throw new Error('040 ledger readback mismatch');
    return {status:'applied',migration:EXACT_040,checksum:digest};
  } catch(error) {
    if(ddlStarted)throw new Error('040 activation incomplete or uncertain; DDL may have committed. HOLD and verified recovery required. '+error.message);
    throw error;
  } finally {
    try{if(locked)await query('SELECT RELEASE_LOCK(?)',[lockName]);}finally{conn.release();}
  }
}

async function main() {
  require('dotenv').config();
  const mode=parseMigrationMode(process.argv.slice(2),process.env);
  // Refuse before constructing the application DB pool for invalid scope.
  const db=require('../src/config/db');
  try{
    if(mode.kind==='legacy')return await runLegacy(db);
    if(mode.kind==='reviewedPlan'){
      const result=await require('./tk2m-run-reviewed-migration').runReviewedMigration(db,mode);
      console.log('TK2M_EXACT_MIGRATION '+JSON.stringify(result));return;
    }
    const result=await applyExact040(db,mode);
    console.log('TK2M_EXACT_MIGRATION_040 '+JSON.stringify(result));
  }finally{await db.end();}
}
module.exports={parseMigrationMode,applyExact040,EXACT_040,REQUIRED_039,sha256};
if(require.main===module)main().catch(error=>{
  console.error('Migration failed:',error.message);
  process.exitCode=1;
});
