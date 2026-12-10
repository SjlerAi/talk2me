'use strict';
// TK2M GitHub migration source adapter. The existing guarded driver and
// configured application pool supply admission, authentication and locks.
// No credentials are retrieved, printed or accepted by this module.
const crypto=require('node:crypto');
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
const digestOk=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const identOk=x=>typeof x==='string'&&/^[a-z_][a-z0-9_]{0,63}$/.test(x);
const migrationOk=x=>typeof x==='string'&&/^migrations\/[0-9]{3,8}_[a-z][a-z0-9_]{0,63}\.sql$/.test(x);
const need=(x,m)=>{if(!x)throw new Error(m)};
const tokens=s=>s.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|[A-Za-z_][A-Za-z0-9_$]*|[^\s]/g)||[];
const rows=b=>b.toString('utf8').split('\n').filter(x=>x!=='').map(x=>x.split('\t'));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

function queryAdapter(conn){
  return async sql=>{
    // Match MariaDB CLI --batch --raw --skip-column-names output. Use wire
    // strings rather than JavaScript date/number conversion or object keys.
    const [result]=await conn.query({sql,rowsAsArray:true,typeCast:field=>field.string()});
    if(!Array.isArray(result))return Buffer.alloc(0);
    return Buffer.from(result.map(row=>{
      need(Array.isArray(row),'unexpected database result shape');
      return row.map(v=>v===null?'NULL':String(v)).join('\t');
    }).join('\n')+(result.length?'\n':''),'utf8');
  };
}

async function verifyIdentity(query,identity,needsTrigger){
  const {schema,user,host='localhost',allowExistingScopedAll=false}=identity;
  need(identOk(schema)&&identOk(user),'database identity format');
  need(host==='localhost'||(process.env.GITHUB_ACTIONS==='true'&&schema==='tk2m_plan_node_qa'&&user==='tk2m_plan_node_src'&&host==='%'),'database principal host mismatch');
  const actual=rows(await query('SELECT DATABASE(),CURRENT_USER(),VERSION(),@@autocommit;'));
  need(actual.length===1&&actual[0].length===4&&actual[0][0]===schema&&
    actual[0][1]===user+'@'+host&&/MariaDB/i.test(actual[0][2])&&actual[0][3]==='1','database identity/autocommit mismatch');
  const sqlMode=(await query('SELECT @@SESSION.sql_mode;')).toString().trim().split(',');
  need(!sqlMode.includes('ANSI_QUOTES'),'unsupported SQL mode');
  const databases=rows(await query('SHOW DATABASES;')).flat();
  need(databases.every(n=>n==='information_schema'||n===schema),'neighboring database visibility');
  const tick=String.fromCharCode(96),principal=tick+user+tick+'@'+tick+host+tick,
        scope=tick+schema.replaceAll('_','\\_')+tick+'.*';
  const allowed=new Set(['SELECT','INSERT','UPDATE','DELETE','CREATE','ALTER','INDEX','REFERENCES',
    'CREATE VIEW','SHOW VIEW','LOCK TABLES','TRIGGER','CREATE TEMPORARY TABLES']);
  const required=['SELECT','INSERT','UPDATE','CREATE','ALTER','INDEX','REFERENCES','CREATE VIEW','SHOW VIEW'];
  if(needsTrigger)required.push('TRIGGER');
  let usage=false,all=false;const rights=new Set();
  for(const [row] of rows(await query('SHOW GRANTS;'))){
    const match=row.match(/^GRANT (.+?) ON (.+?) TO (.+)$/);
    need(match&&!/WITH (?:GRANT|ADMIN) OPTION/i.test(row),'unexpected database grant');
    const [,privileges,target,grantee]=match;
    if(privileges==='USAGE'&&target==='*.*'){
      need(!usage&&(grantee===principal||grantee.startsWith(principal+' IDENTIFIED BY ')),'global usage identity');
      usage=true;
    }else{
      need(target===scope&&grantee===principal,'nonexclusive database grant');
      if(privileges==='ALL PRIVILEGES'){
        need(allowExistingScopedAll&&!all,'unreviewed schema-wide privilege');
        all=true;
      }else for(const p of privileges.split(','))rights.add(p.trim().toUpperCase());
    }
  }
  // The current TK2M production principal already has schema-local ALL
  // PRIVILEGES. Recognize that existing reviewed scope only; never grant
  // or widen access and never accept global privileges or neighboring DBs.
  need(usage&&(all?rights.size===0:required.every(p=>rights.has(p))&&[...rights].every(p=>allowed.has(p))),
    'database privileges differ from reviewed scope');
}

async function pending(query,plan){
  const raw=await query('SELECT migration_name,checksum FROM schema_migrations ORDER BY migration_name;');
  need(raw.length<=1024*1024,'migration ledger bound');
  const ledger=new Map();
  for(const row of rows(raw)){
    need(row.length===2&&digestOk(row[1])&&!ledger.has(row[0]),'invalid migration ledger');
    ledger.set(row[0],row[1]);
  }
  need(ledger.size<=4096,'migration ledger size');
  for(const [name,checksum] of plan.baseline)need(ledger.get(name)===checksum,'historical ledger differs');
  const planned=new Map(plan.migrations.map(m=>[m.file.split('/').at(-1),m.sha256]));
  for(const name of ledger.keys()){
    if(migrationOk('migrations/'+name)&&Number(name.split('_')[0])>40)
      need(planned.has(name),'unplanned post-baseline ledger entry; reconcile');
  }
  const result=[];
  for(const m of plan.migrations){
    const name=m.file.split('/').at(-1);
    if(ledger.has(name))need(!result.length&&ledger.get(name)===m.sha256,'changed checksum or noncontiguous ledger');
    else result.push(m);
  }
  return result;
}

async function triggerInventory(query,migrations,identity){
  const expected=new Map();
  for(const m of migrations)for(const t of m.triggers){
    need(!expected.has(t.name)&&identOk(t.name)&&identOk(t.table)&&identOk(t.target)&&t.timing==='AFTER'&&t.event==='UPDATE',
      'invalid historical trigger contract');
    expected.set(t.name,[t.table,'AFTER','UPDATE','ROW',identity.user+'@'+(identity.host||'localhost'),t.tokens]);
  }
  const raw=await query('SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_TIMING,EVENT_MANIPULATION,ACTION_ORIENTATION,DEFINER,HEX(ACTION_STATEMENT) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;');
  need(raw.length<=1024*1024,'trigger metadata bound');
  const actual=new Map();
  for(const row of rows(raw)){
    need(row.length===7&&!actual.has(row[0])&&/^(?:[0-9A-Fa-f]{2})+$/.test(row[6]),'trigger metadata format');
    const body=Buffer.from(row[6],'hex').toString('utf8').trim().replace(/;$/,'').trim();
    actual.set(row[0],[...row.slice(1,6),tokens(body)]);
  }
  need(actual.size===expected.size&&[...expected].every(([n,v])=>equal(actual.get(n),v)),
    'trigger definition, inventory or definer differs');
  need((await query('SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE())+(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());')).toString().trim()==='0',
    'unexpected routine or event');
}

async function assertions(query,checks){
  for(const c of checks)need(sha(await query(c.sql))===c.sha256,'reviewed migration assertion failed');
}

function normalizedTriggerContext(context){
  need(context&&Object.getPrototypeOf(context)===Object.prototype&&Object.keys(context).length<=1024,'invalid recovery trigger context');
  const result={};
  for(const name of Object.keys(context).sort()){
    const x=context[name];
    need(identOk(name)&&Array.isArray(x)&&x.length===4&&x.every(v=>typeof v==='string')&&
      /^[A-Z0-9_,]*$/.test(x[0])&&!x[0].split(',').includes('ANSI_QUOTES')&&/^utf8(?:mb3|mb4)?$/.test(x[1])&&
      /^utf8(?:mb3|mb4)?_[a-z0-9_]+$/.test(x[2])&&
      (x[3]==='latin1_swedish_ci'||/^utf8(?:mb3|mb4)?_[a-z0-9_]+$/.test(x[3])),
      'unsupported reviewed trigger context');
    result[name]=[x[0].split(',').sort().join(','),...x.slice(1)];
  }
  return result;
}
async function triggerContexts(query){
  const raw=await query('SELECT TRIGGER_NAME,SQL_MODE,CHARACTER_SET_CLIENT,COLLATION_CONNECTION,DATABASE_COLLATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME;');
  need(raw.length<=1024*1024,'trigger context result bound');
  const result={};
  for(const row of rows(raw)){
    need(row.length===5&&!Object.hasOwn(result,row[0]),'trigger context inventory differs');
    result[row[0]]=row.slice(1);
  }
  return normalizedTriggerContext(result);
}
async function applyTriggerWithContext(conn,query,sql,expected){
  const m=sql.match(/^CREATE\s+TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\s/i);
  if(!m)return query(sql);
  const x=expected[m[1]];
  need(x&&x[1]==='utf8mb4','new trigger must use reviewed utf8mb4 recovery creation context');
  const [old]=rows(await query('SELECT @@SESSION.sql_mode,@@SESSION.character_set_client,@@SESSION.collation_connection;'));
  need(old&&old.length===3,'source trigger session context unavailable');
  try{
    await conn.query('SET SESSION sql_mode=?',[x[0]]);
    await conn.query('SET SESSION character_set_client=?',[x[1]]);
    await conn.query('SET SESSION collation_connection=?',[x[2]]);
    await query(sql);
  }finally{
    await conn.query('SET SESSION sql_mode=?',[old[0]]);
    await conn.query('SET SESSION character_set_client=?',[old[1]]);
    await conn.query('SET SESSION collation_connection=?',[old[2]]);
  }
}

async function verifySchema(query,schemaDigests){
  need(schemaDigests&&Object.getPrototypeOf(schemaDigests)===Object.prototype&&Object.keys(schemaDigests).length<=128,
    'invalid rehearsal schema evidence');
  for(const name of Object.keys(schemaDigests).sort()){
    need(identOk(name)&&digestOk(schemaDigests[name]),'invalid rehearsal table contract');
    const tick=String.fromCharCode(96);
    const raw=await query('SHOW CREATE TABLE '+tick+name+tick+';');
    need(raw.length<=2*1024*1024&&raw.toString('utf8').startsWith(name+'\t'),'reviewed table definition unavailable');
    const normalized=raw.toString('utf8').replace(/ AUTO_INCREMENT=\d+(?= |[\r\n]|$)/g,'');
    need(sha(Buffer.from(normalized,'utf8'))===schemaDigests[name],'source table definition differs from rehearsal');
  }
}
async function verifyNewTablesAbsent(query,names){
  need(Array.isArray(names)&&names.length<=128&&new Set(names).size===names.length&&names.every(identOk),
    'invalid rehearsal new table inventory');
  for(const name of names){
    const count=await query("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='"+name+"';");
    need(count.toString('utf8').trim()==='0','reviewed new table already exists');
  }
}

async function applyReviewedPlan(db,plan,identity,{expectedFile,expectedSha,expectedPlanSha,expectedRecovery,guard,record,preflightOnly=false}){
  // Plan is the output of the separately pinned read-only Python validator,
  // not untrusted request SQL. The driver supplies the exact approved hashes.
  need(plan&&digestOk(expectedPlanSha)&&plan.planSha256===expectedPlanSha&&
    Array.isArray(plan.baseline)&&Array.isArray(plan.migrations)&&plan.migrations.length>0&&
    typeof guard==='function'&&typeof record==='function','exact reviewed migration-plan evidence required');
  const migration=plan.migrations.at(-1);
  need(migrationOk(migration.file)&&migration.file.split('/').at(-1)===expectedFile&&
    digestOk(expectedSha)&&migration.sha256===expectedSha&&digestOk(migration.descriptorSha256),'requested migration differs');
  const needsTrigger=plan.migrations.some(m=>m.triggers.length>0);
  const conn=await db.getConnection(),query=queryAdapter(conn);
  let locked=false,started=false;
  const lock=identity.schema+':tk2m-plan';
  const fields={migration:expectedFile,checksum:expectedSha,planSha256:expectedPlanSha,
    descriptorSha256:migration.descriptorSha256};
  try{
    await guard();
    await verifyIdentity(query,identity,needsTrigger);
    const [got]=await conn.query('SELECT GET_LOCK(?,0) acquired',[lock]);
    need(got.length===1&&Number(got[0].acquired)===1,'migration lock busy');
    locked=true;
    const todo=await pending(query,plan);
    need(todo.length===1&&todo[0]===migration,'migration not sole pending entry; reconcile without replay');
    await triggerInventory(query,plan.migrations.slice(0,-1),identity);
    await assertions(query,migration.before);
    const preserved=[];
    for(const sql of migration.preserve)preserved.push(sha(await query(sql)));
    // A production runner must bind to actual isolated recovery evidence.
    // CI-only adapters may test the pure operation without a driver receipt.
    let expectedAfterTriggers=null;
    if(expectedRecovery!==undefined){
      const beforeTriggers=normalizedTriggerContext(expectedRecovery.beforeTriggerContext);
      expectedAfterTriggers=normalizedTriggerContext(expectedRecovery.afterTriggerContext);
      need(equal(await triggerContexts(query),beforeTriggers),'source historical trigger context differs from recovery');
      need(equal(Object.keys(beforeTriggers).sort(),plan.migrations.slice(0,-1).flatMap(m=>m.triggers.map(t=>t.name)).sort())&&
        equal(Object.keys(expectedAfterTriggers).sort(),plan.migrations.flatMap(m=>m.triggers.map(t=>t.name)).sort()),
        'recovery trigger context inventory differs');
      const databaseCollation=(await query('SELECT @@collation_database;')).toString('utf8').trim();
      need(Object.values(expectedAfterTriggers).every(x=>x[3]===databaseCollation),'source and recovery database collation differs');
      need(Object.keys(expectedAfterTriggers).filter(n=>!Object.hasOwn(beforeTriggers,n)).every(n=>expectedAfterTriggers[n][1]==='utf8mb4'),
        'reviewed recovery new trigger charset differs');
      need(expectedRecovery.descriptorSha256===migration.descriptorSha256&&
        equal(expectedRecovery.preservationSha256,preserved),'source data differs from isolated rehearsal');
      await verifySchema(query,expectedRecovery.beforeSchemaSha256);
      await verifyNewTablesAbsent(query,expectedRecovery.newTables);
      need(equal(Object.keys(expectedRecovery.afterSchemaSha256).sort(),
        [...new Set([...Object.keys(expectedRecovery.beforeSchemaSha256),...expectedRecovery.newTables])].sort()),
        'incomplete rehearsal schema evidence');
    }else need(process.env.GITHUB_ACTIONS==='true'&&identity.schema==='tk2m_plan_node_qa',
      'exact isolated rehearsal evidence required');
    await guard();
    // Check source and exact rehearsal while no persistent migration intent exists.
    // The actual execution repeats these checks under the same reviewed contract.
    if(preflightOnly){
      need(expectedRecovery!==undefined,'preflight requires exact recovery evidence');
      return {status:'preflight_verified',...fields};
    }
    await record('migration_intent',fields);
    started=true;
    for(const sql of migration.sql){
      await guard();
      if(expectedAfterTriggers)await applyTriggerWithContext(conn,query,sql,expectedAfterTriggers);
      else await query(sql);
    }
    await assertions(query,migration.after);
    const after=[];
    for(const sql of migration.preserve)after.push(sha(await query(sql)));
    need(equal(after,preserved),'protected data changed');
    await triggerInventory(query,plan.migrations,identity);
    if(expectedRecovery!==undefined){
      await verifySchema(query,expectedRecovery.afterSchemaSha256);
      need(equal(await triggerContexts(query),expectedAfterTriggers),'source trigger creation context differs from rehearsal');
    }
    await guard();
    await verifyIdentity(query,identity,needsTrigger);
    const current=await pending(query,plan);
    need(current.length===1&&current[0]===migration,'migration ledger changed during execution');
    const [write]=await conn.execute('INSERT INTO schema_migrations(migration_name,checksum,application_version) VALUES (?,?,?)',
      [expectedFile,expectedSha,'tk2m-plan-v1']);
    need(write.affectedRows===1&&(await pending(query,plan)).length===0,'migration ledger readback incomplete');
    await record('migration_verified',fields);
    return {status:'applied',...fields};
  }catch(error){
    if(started)await record('migration_uncertain',fields);
    // Do not print SQL, database errors, data or runtime configuration.
    throw new Error(started?'Migration uncertain; retain HOLD and recovery evidence':'Exact migration preflight refused');
  }finally{
    try{if(locked)await conn.query('SELECT RELEASE_LOCK(?)',[lock])}finally{conn.release()}
  }
}

module.exports={applyReviewedPlan,queryAdapter,verifyIdentity,triggerInventory,pending};
