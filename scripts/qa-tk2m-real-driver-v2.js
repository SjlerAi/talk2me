'use strict';
// Executes the actual candidate driver with real Git, flock, gzip, journals,
// source/dependency swaps and rollback in disposable temp roots. Network,
// npm, DB and backup content are fixture adapters only.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const assert=require('node:assert/strict'),{spawnSync}=require('node:child_process');
const source=fs.readFileSync(path.join(__dirname,'tk2m-crm-live-driver-v2.sh'),'utf8');
const pollerSource=fs.readFileSync(path.join(__dirname,'tk2m-crm-live-agent.sh'),'utf8');
const oldBranch='release/tk2m-previous-qa',newBranch='release/tk2m-candidate-qa',controlBranch='deploy/tk2m-crm-control';
const oldRequest='tk2m-previous-qa-0001',request='tk2m-candidate-qa-0002';
const oldBoot='2026-11-27T06:00:00.000Z',newBoot='2026-11-27T06:01:00.000Z';
const sha256=b=>crypto.createHash('sha256').update(b).digest('hex');
const previousUmask=process.umask(0o077);
const exec=(bin,args,opts={})=>{
 const r=spawnSync(bin,args,{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,...opts});
 assert.ifError(r.error);assert.equal(r.status,0,(r.stdout||'')+(r.stderr||''));
 return (r.stdout||'').trim();
};
function exercise(options,body){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'tk2m-real-driver-'));
 try{
 const src=root+'/origin',app=root+'/app',ops=root+'/crm-live/ops',backups=root+'/crm-live/backups',
  control=root+'/control',bin=root+'/bin',runtime=root+'/production-runtime.env',stateFile=root+'/state.json';
 for(const d of [src,ops,backups,bin])fs.mkdirSync(d,{recursive:true,mode:0o700});
 const write=(p,s,mode=0o600)=>{fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,s,{mode})};
 const read=p=>fs.readFileSync(p,'utf8');
 const git=(...a)=>exec('git',['-C',src,...a]);
 const head=()=>exec('git',['-C',app,'rev-parse','HEAD']);
 const setState=x=>write(stateFile,JSON.stringify(x));
 const getState=()=>JSON.parse(read(stateFile));
 const receipt=()=>read(ops+'/last-verified-release').trim();
 const meta=()=>JSON.parse(read(app+'/.talk2me-release.json'));
 const modes=()=>[fs.statSync(app+'/server.js').mode&511,fs.statSync(app+'/node_modules').mode&511];
 const firstFile='041_fixture_additive.sql',firstSql='CREATE TABLE fixture_new (id INT PRIMARY KEY);\n';
 const secondFile='042_fixture_next.sql',secondSql='ALTER TABLE fixture_new ADD COLUMN revision INT NOT NULL DEFAULT 0;\n';
 const descriptor=(file,sql)=>({id:file.slice(0,-4),file:'migrations/'+file,sha256:sha256(sql),
  before:[{sql:'SELECT 1;',sha256:sha256('1\n')}],after:[{sql:'SELECT 1;',sha256:sha256('1\n')}],
  preserve:['SELECT id FROM fixture_new ORDER BY id;'],triggers:[]});
 const initialPlan={version:1,engine:'MariaDB',baseline:[
  {file:'039_account_intelligence.sql',sha256:'bdc61b1de332999927e60f34d9f3da8b538be0e947f0a088567c7e6b1e35e779'},
  {file:'040_account_intelligence_identity_decisions.sql',sha256:'5e09f62e8026f03301bb6efcfe4a5cf54152ea9a8798457699a6177520d860f6'}],
  migrations:[descriptor(firstFile,firstSql)]};
 const file=options.priorPlan?secondFile:firstFile,contents=options.priorPlan?secondSql:firstSql;
 const candidatePlan=JSON.parse(JSON.stringify(initialPlan));
 if(options.priorPlan)candidatePlan.migrations.push(descriptor(file,contents));
 if(options.changedHistory)candidatePlan.migrations[0].preserve=['SELECT 2;'];
 const planBytes=JSON.stringify(candidatePlan);
 git('init','-b',oldBranch);git('config','user.name','TK2M QA');git('config','user.email','qa@invalid.example');
 write(src+'/.gitignore','node_modules/\ntmp/\n');
 write(src+'/server.js','// baseline\n');
 write(src+'/package.json',JSON.stringify({name:'tk2m-fixture',version:'1.0.0'}));
 write(src+'/package-lock.json',JSON.stringify({name:'tk2m-fixture',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'tk2m-fixture',version:'1.0.0'}}}));
 for(const name of ['039_account_intelligence.sql','040_account_intelligence_identity_decisions.sql'])write(src+'/migrations/'+name,fs.readFileSync(path.join(__dirname,'..','migrations',name)));
 if(options.priorPlan){write(src+'/migrations/'+firstFile,firstSql);write(src+'/migrations/plan.json',JSON.stringify(initialPlan));}
 write(src+'/scripts/migrate.js',[
  "const fs=require('node:fs'),p=process.env.QA_STATE;",
  "const s=JSON.parse(fs.readFileSync(p,'utf8'));",
  "const a=process.argv.slice(2),pre=a[6]==='--preflight-only=true';if(a.length!==(pre?7:6)||!/^--only=04[12]_/.test(a[0])||!/^--sha256=[a-f0-9]{64}$/.test(a[1])||!/^--plan-sha256=[a-f0-9]{64}$/.test(a[2]))process.exit(2);",
  "const j=JSON.parse(fs.readFileSync(process.cwd()+'/../journal.json','utf8')),m=j.plan.migration;if(a[3]!=='--request='+j.request||a[4]!=='--control-commit='+j.plan.controlCommit||a[5]!=='--release-sha='+j.sha||a[2]!=='--plan-sha256='+m.plan_sha256||j.recovery.migration.descriptorSha256!==m.descriptorSha256)process.exit(2);",
  "if(pre){if(j.migrationStarted===true)process.exit(2);s.preflightCalls=(s.preflightCalls||0)+1;fs.writeFileSync(p,JSON.stringify(s));if(s.failPreflight)process.exit(1)}else{if(j.migrationStarted!==true||j.migrationPreflight?.status!=='preflight_verified')process.exit(2);s.migrationCalls=(s.migrationCalls||0)+1;fs.writeFileSync(p,JSON.stringify(s));if(s.failMigration)process.exit(1)}",
  "console.log('TK2M_EXACT_MIGRATION '+JSON.stringify({status:pre?'preflight_verified':'applied',migration:a[0].slice(7),checksum:a[1].slice(9),planSha256:a[2].slice(14),descriptorSha256:m.descriptorSha256}));"
 ].join('\n'));
 // This module is a fake read-only DB adapter for testing the exact adoption
 // query flow. Existing CI separately tests actual MariaDB migration/recovery.
 write(src+'/src/config/db.js',[
  "const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');",
  "const state=()=>JSON.parse(fs.readFileSync(process.env.QA_STATE,'utf8'));",
  "module.exports={query:async(sql,params)=>{",
  "if(sql.startsWith('SELECT DATABASE()'))return [[{db:'talk_crm_stage',version:'10.11-MariaDB'}]];",
  "if(sql.startsWith('SELECT migration_name'))return [params.map(n=>({migration_name:n,checksum:crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../../migrations',n))).digest('hex')}))];",
  "if(sql.startsWith('SELECT TABLE_NAME'))return [(state().badSchema?params.slice(1):params).map(name=>({name,engine:'InnoDB',kind:'BASE TABLE'}))];",
  "throw Error('unexpected DB query');},end:async()=>{}};"
 ].join('\n'));
 git('add','.');git('commit','-m','baseline');const old=git('rev-parse','HEAD');
 git('checkout','-b',newBranch);
 write(src+'/server.js','// candidate\n');
 write(src+'/new-feature.js','// new feature\n');
 if(options.dependencies)write(src+'/package-lock.json',JSON.stringify({name:'tk2m-fixture',version:'1.0.1',lockfileVersion:3,packages:{'':{name:'tk2m-fixture',version:'1.0.1'}}}));
 if(options.migration){write(src+'/migrations/'+file,contents);write(src+'/migrations/plan.json',planBytes);}
 if(options.historical)write(src+'/migrations/039_account_intelligence.sql','-- historical alteration must be refused\n');
 git('add','.');git('commit','-m','candidate');const next=git('rev-parse','HEAD');
 const reportedOldBranch=options.integrationAdopt?'prep/crm-tk2m-subdomain-20261027':oldBranch;
 if(options.integrationAdopt){git('branch',reportedOldBranch,next);git('branch','release/tk2m-adopt-'+old,options.wrongPin?next:old);}
 exec('git',['clone','--no-local','--branch',oldBranch,src,app]);
 fs.chmodSync(app,0o700);
 write(app+'/.talk2me-release.json',JSON.stringify({commit:old,sourceBranch:reportedOldBranch,productionCutover:true,stagingOnly:false,ownerAcceptance:false,deploymentMethod:'one-time-owner-authorized-cpanel',workflowRunId:'111111',validationWorkflowRunId:'222222'}));
 write(app+'/tmp/restart.txt','fixture restart marker\n',0o664);
 const dotenv=[
 "Object.assign(process.env,{CRM_LIVE_MODE:'true',CRM_STAGE_MODE:'false',DB_NAME:'talk_crm_stage',DB_USER:'talk_crmstg',APP_URL:'https://crm.tk2m.co.za'});"
 ].join('\n');
 write(root+'/dotenv-fixture.js',dotenv);
 fs.chmodSync(root+'/dotenv-fixture.js',0o664);
 write(app+'/node_modules/dotenv/config.js',dotenv);
 fs.chmodSync(app+'/node_modules/dotenv/config.js',0o664);
 fs.chmodSync(app+'/node_modules/dotenv',0o775);
 write(app+'/node_modules/dependency-marker','old');
 fs.chmodSync(app+'/node_modules/dependency-marker',0o664);
 fs.chmodSync(app+'/node_modules',0o775);
 write(runtime,'# synthetic runtime, no credentials\n');
 write(root+'/crm-live/PRODUCTION_ACTIVE','synthetic fixture\n');
 for(const n of ['deploy.lock','review-migration.lock','production-poller.lock','backup.lock'])write(ops+'/'+n,'');
 const priorReceipt=oldRequest+' '+(options.adopt?'a'.repeat(40):old)+' '+oldBranch;
 write(ops+'/last-verified-release',priorReceipt+'\n');
 write(ops+'/daily-crm-backup.js',[
  "const fs=require('node:fs'),z=require('node:zlib'),path=require('node:path');",
  "const s=JSON.parse(fs.readFileSync(process.env.QA_STATE,'utf8'));",
  "if(s.failBackup)process.exit(1);",
  "const name='fixture-'+Date.now()+'.sql.gz',b=s.corruptBackup?Buffer.from('invalid gzip'):z.gzipSync(Buffer.from('synthetic recovery data'));",
  "fs.writeFileSync(path.join(process.env.QA_ROOT,'crm-live/backups',name),b,{mode:0o600});",
  "if(s.cancelDuringBackup){const root=process.env.QA_ROOT,o=path.join(root,'origin'),f=path.join(o,'deploy/tk2m-crm-live-control.json'),m=JSON.parse(fs.readFileSync(f,'utf8'));m.action='hold';m.owner_approved=false;m.route='none';delete m.migration;delete m.adoption;fs.writeFileSync(f,JSON.stringify(m));const git=(...a)=>require('child_process').execFileSync('git',['-C',o,...a],{stdio:'ignore'});git('add','deploy/tk2m-crm-live-control.json');git('commit','-m','fixture owner withdrew approval');}",
  "console.log('BACKUP_READY '+name+' BYTES='+b.length);"
 ].join('\n'));
 setState({worker:old,boot:oldBoot,healthy:true,failBackup:!!options.failBackup,corruptBackup:!!options.corruptBackup,failMigration:!!options.failMigration,failPreflight:!!options.failPreflight,preflightCalls:0,badSchema:!!options.badSchema,cancelDuringBackup:!!options.cancelDuringBackup,migrationCalls:0});
 const man={schema:2,route:options.adopt?'none':options.manual?'manual':'automatic',environment:'tk2m-production',production_cutover:true,action:options.adopt?'hold':'deploy',owner_approved:options.adopt?false:!options.unapproved,
  request_id:request,release_sha:options.adopt?old:next,release_branch:options.adopt?reportedOldBranch:newBranch,expected_previous_sha:old};
 if(options.adopt)man.adoption={kind:'verified-manual-release',owner_approved:true,previous_receipt_sha:'a'.repeat(40)};
 if(options.migration&&!options.noMigrationApproval)man.migration={file,sha256:options.wrongMigrationSha?'b'.repeat(64):sha256(contents),owner_approved:true,...(options.missingPlanSha?{}:{plan_sha256:options.wrongPlanSha?'c'.repeat(64):sha256(planBytes)})};
 git('checkout','-b',controlBranch,old);
 write(src+'/deploy/tk2m-crm-live-control.json',JSON.stringify(man));git('add','.');git('commit','-m','control');
 exec('git',['clone','--no-local','--branch',controlBranch,src,control]);
 write(bin+'/id','#!/bin/sh\n[ "$1" = -un ] && echo talk\n',0o700);
 write(bin+'/curl',[
  '#!/usr/bin/env node',
  "const fs=require('node:fs'),root=process.env.QA_ROOT;",
  "const s=JSON.parse(fs.readFileSync(process.env.QA_STATE,'utf8')),m=JSON.parse(fs.readFileSync(root+'/app/.talk2me-release.json','utf8'));",
  "const url=process.argv.at(-1);",
  "if(url==='https://tk2m-driver-fixture.invalid/api/release')console.log(JSON.stringify({...m,workerBootCommit:s.worker,workerBootTime:s.boot,environment:'production'}));",
  "else if(url==='https://tk2m-driver-fixture.invalid/api/health')console.log(JSON.stringify({status:s.healthy?'ok':'error',database:s.healthy?'connected':'disconnected',environment:'production'}));",
  "else process.exit(2);"
 ].join('\n'),0o700);
 write(bin+'/npm',[
  '#!/usr/bin/env node',
  "const fs=require('node:fs'),p=process.cwd()+'/node_modules';",
  "if(process.argv[2]==='ci'){fs.mkdirSync(p+'/dotenv',{recursive:true});fs.copyFileSync(process.env.QA_ROOT+'/dotenv-fixture.js',p+'/dotenv/config.js');fs.writeFileSync(p+'/dependency-marker','new');}",
  "else if(process.argv[2]==='ls'){if(!fs.existsSync(p+'/dependency-marker'))process.exit(1);console.log('{}');}else process.exit(2);"
 ].join('\n'),0o700);
 // The driver integration test substitutes a synthetic recovery adapter. The
 // actual pinned helper is independently exercised against the CI MariaDB.
 const recoveryHelper=ops+'/tk2m-recovery-rehearsal-v2.py';
 const planHelper=ops+'/tk2m_migration_plan.py';
 write(planHelper,fs.readFileSync(path.join(__dirname,'tk2m_migration_plan.py')),0o700);
 if(options.changedPlanHelper)fs.appendFileSync(planHelper,'\n# unreviewed change\n');
 write(ops+'/recovery-db.cnf','# synthetic only\n');
 write(recoveryHelper,[
  'import argparse,json,os,sys,hashlib',
  'p=argparse.ArgumentParser()',
  'for n in ("request","release","backup","backup-sha256","size","migration-file","migration-sha","prior-plan-sha","plan-sha"): p.add_argument("--"+n)',
  'a=p.parse_args(); s=json.load(open(os.environ["QA_STATE"]))',
  'if s.get("recoveryFails"): sys.exit(1)',
  'm=None',
  'if a.migration_file:',
  ' j=json.load(open(os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(a.migration_file))),"journal.json")))',
  ' p=j["plan"]["migration"]',
  ' m={"file":os.path.basename(a.migration_file),"sha256":a.migration_sha,"status":"applied","planSha256":a.plan_sha,"descriptorSha256":p["descriptorSha256"],"preservationSha256":["a"*64],"beforeSchemaSha256":{},"afterSchemaSha256":{"fixture_new":"b"*64},"newTables":["fixture_new"],"beforeTriggerContext":{},"afterTriggerContext":{}}',
  'v={"request":a.request,"release":a.release,"backup":a.backup,"sha256":a.backup_sha256,"size":int(a.size),"source":"talk_crm_stage","recovery":"talk_crm_recovery_261209","tableCount":5,"viewCount":8,"viewsVerified":True,"rowCountsVerified":True,"cleaned":True,"triggersVerified":True,"triggerCount":0,"priorPlanSha256":a.prior_plan_sha,"migration":m}',
  'fault=s.get("recoveryFault")',
  'if fault=="digest": v["sha256"]="f"*64',
  'if fault=="unclean": v["cleaned"]=False',
  'if fault=="migration": v["migration"]=None',
  'if fault=="plan": v["migration"]["planSha256"]="f"*64',
  'if fault=="trigger": v["triggersVerified"]=False',
  'if fault=="prior-plan": v["priorPlanSha256"]="f"*64',
  'if fault=="target": v["recovery"]="talk_crm_stage"',
  'if fault=="changed-backup": open(os.path.join(os.environ["QA_ROOT"],"crm-live","backups",a.backup),"ab").write(b"synthetic")',
  'print("TK2M_RECOVERY_REHEARSAL_PASS "+json.dumps(v))'
 ].join('\n'),0o700);
 const helperHash=exec('git',['hash-object','--no-filters',recoveryHelper]);
 if(options.noRecoveryHelper)fs.unlinkSync(recoveryHelper);
 if(options.changedRecoveryHelper)fs.appendFileSync(recoveryHelper,'\n# unreviewed change\n');
 let driver=source.replace('export PATH="/opt/alt/alt-nodejs20/root/usr/bin:/usr/local/bin:/usr/bin:/bin"','export PATH="'+bin+':'+path.dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin"')
  .replaceAll('/home/talk/repositories/talk2me-crm-stage',app)
  .replaceAll('/home/talk/crm-live/ops',ops)
  .replaceAll('/home/talk/crm-live/backups',backups)
  .replaceAll('/home/talk/crm-live/PRODUCTION_ACTIVE',root+'/crm-live/PRODUCTION_ACTIVE')
  .replaceAll('/home/talk/tk2m-crm-deploy-control',control)
  .replaceAll('/home/talk/crm-migration/production-runtime.env',runtime)
  .replaceAll("cwd:'/home/talk'","cwd:'"+root+"'")
  .replaceAll('https://github.com/SjlerAi/talk2me.git',src)
  .replaceAll('https://crm.tk2m.co.za/api/','https://tk2m-driver-fixture.invalid/api/')
  .replace(/const RECOVERY_HELPER_BLOB='[a-f0-9]{40}';/,"const RECOVERY_HELPER_BLOB='"+helperHash+"';");
 assert.doesNotMatch(driver,/\/home\/talk|https:\/\/github\.com|https:\/\/crm\.tk2m\.co\.za\/api\//);
 const driverPath=ops+'/deploy-tk2m-live';write(driverPath,driver,0o700);
 // Exercise actual poller + actual driver together. Simulated Passenger
 // restart updates only the fixture worker proof, never a real process.
 write(bin+'/ps','#!/bin/sh\nexit 0\n',0o700);
 write(bin+'/sleep','#!/bin/sh\nexit 0\n',0o700);
 write(bin+'/cloudlinux-selector',[
  '#!/usr/bin/env node',
  "const fs=require('node:fs'),p=process.env.QA_STATE,s=JSON.parse(fs.readFileSync(p,'utf8'));",
  "if(s.restartRefused)process.exit(1);",
  "const m=JSON.parse(fs.readFileSync(process.env.QA_ROOT+'/app/.talk2me-release.json','utf8'));",
  "s.worker=m.commit;s.boot='2026-11-27T06:01:00.000Z';",
  "if(s.cancelAfterActivation&&!s.withdrawn){const root=process.env.QA_ROOT,o=root+'/origin',f=o+'/deploy/tk2m-crm-live-control.json',m=JSON.parse(fs.readFileSync(f,'utf8'));m.action='hold';m.owner_approved=false;m.route='none';delete m.migration;delete m.adoption;fs.writeFileSync(f,JSON.stringify(m));const git=(...a)=>require('child_process').execFileSync('git',['-C',o,...a],{stdio:'ignore'});git('add','deploy/tk2m-crm-live-control.json');git('commit','-m','fixture approval withdrawn after activation');s.withdrawn=true;}",
  "fs.writeFileSync(p,JSON.stringify(s));"
 ].join('\n'),0o700);
 let poller=pollerSource.replace('export PATH="/opt/alt/alt-nodejs20/root/usr/bin:/usr/local/bin:/usr/bin:/bin:$PATH"','export PATH="'+bin+':'+path.dirname(process.execPath)+':/usr/local/bin:/usr/bin:/bin"')
  .replaceAll('/home/talk/crm-live',root+'/crm-live')
  .replaceAll('/home/talk/repositories/talk2me-crm-stage',app)
  .replaceAll('/home/talk/tk2m-crm-deploy-control',control)
  .replaceAll('https://github.com/SjlerAi/talk2me.git',src)
  .replaceAll('/usr/sbin/cloudlinux-selector',bin+'/cloudlinux-selector')
  .replaceAll('https://crm.tk2m.co.za/api/','https://tk2m-driver-fixture.invalid/api/')
  .replace('kill -TERM "$current_pid"','exit 97 # real process signals forbidden in fixture');
 assert.doesNotMatch(poller,/\/home\/talk|\/usr\/sbin\/cloudlinux-selector|https:\/\/crm\.tk2m\.co\.za\/api\/|kill -TERM/);
 const pollerPath=root+'/poller.sh';write(pollerPath,poller,0o700);
 const runPoller=(manual=false)=>{
  const r=spawnSync('bash',[pollerPath,...(manual?['--manual',request]:[])],{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,env:{PATH:process.env.PATH,HOME:root,QA_ROOT:root,QA_STATE:stateFile}});
  assert.ifError(r.error);return {status:r.status,output:(r.stdout+r.stderr).trim()};
 };
 const call=(mode,{busy=false,direct=false}={})=>{
  const args=[man.release_branch,man.release_sha,request,mode];
  let runArgs=[driverPath,...args];
  if(busy)runArgs=['-c','exec 7>>"$1"; flock -n 7; shift; exec bash "$@"','qa',ops+'/deploy.lock',driverPath,...args];
  else if(!direct&&['run','finalize','rollback','reconcile-preparing'].includes(mode))
   runArgs=['-c','exec 8>>"$1"; flock -n 8; shift; exec bash "$@"','qa',ops+'/production-poller.lock',driverPath,...args];
  const r=spawnSync('bash',runArgs,{encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024,env:{PATH:process.env.PATH,HOME:root,QA_ROOT:root,QA_STATE:stateFile,TK2M_INVOKE_ROUTE:options.manual?'manual':'automatic'}});
  assert.ifError(r.error);return {status:r.status,output:(r.stdout+r.stderr).trim()};
 };
 const ok=(mode,o)=>{const r=call(mode,o);assert.equal(r.status,0,r.output);return r.output};
 const no=(mode,o)=>{const r=call(mode,o);assert.notEqual(r.status,0,r.output);return r.output};
 const activateWorker=()=>setState({...getState(),worker:next,boot:newBoot});
 const status=()=>ok('status');
 const journal=()=>JSON.parse(read(ops+'/release-journals-v2/'+request+'/journal.json'));
 body({old,next,app,ops,backups,control,request,priorReceipt,receipt,head,meta,modes,call,ok,no,status,journal,getState,setState,activateWorker,runPoller});
 }finally{fs.rmSync(root,{recursive:true,force:true})}
}
let count=0;
const scenario=(label,opts,fn)=>{exercise(opts,fn);count++;console.log('PASS '+label)};
try{
 scenario('actual code-only driver journal, worker proof and no replay',{},f=>{
  assert.match(f.ok('contract-v2'),/TK2M_DRIVER_V2_ACTIVATION_JOURNAL_AND_RECEIPT/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');
  assert.match(f.no('run',{direct:true}),/inherited poller lock absent/);
  assert.match(f.no('dry-run',{busy:true}),/deployment busy/);
  assert.match(f.ok('dry-run'),/DRY_RUN_PASS/);assert.equal(f.head(),f.old);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');assert.equal(fs.readdirSync(f.backups).length,0);
  f.ok('run');assert.equal(f.head(),f.next);assert.equal(f.meta().commit,f.next);assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.status(),'TK2M_DRIVER_V2_ACTIVATED');
  assert.equal(Object.hasOwn(f.meta(),'workflowRunId'),false);assert.equal(Object.hasOwn(f.meta(),'validationWorkflowRunId'),false);
  assert.equal(f.journal().backup.sha256.length,64);assert.equal(f.journal().sourceBackupSha256.length,64);
  assert.equal(f.journal().recovery.sha256,f.journal().backup.sha256);assert.equal(f.journal().recovery.cleaned,true);
  assert.deepEqual(f.modes(),[0o600,0o775]);assert.match(f.no('finalize'),/worker proof/);
  f.activateWorker();f.ok('finalize');assert.equal(f.status(),'TK2M_DRIVER_V2_COMMITTED');assert.equal(f.receipt(),f.request+' '+f.next+' '+newBranch);f.no('run');f.no('rollback');
 });
 scenario('dependency staging and exact rollback', {dependencies:true},f=>{
  f.ok('dry-run');f.ok('run');assert.equal(fs.readFileSync(f.app+'/node_modules/dependency-marker','utf8'),'new');
  assert.deepEqual(f.modes(),[0o600,0o775]);f.ok('rollback');assert.equal(f.head(),f.old);assert.equal(f.meta().commit,f.old);assert.equal(f.receipt(),f.priorReceipt);
  assert.equal(f.meta().workflowRunId,'111111');assert.equal(f.meta().validationWorkflowRunId,'222222');
  assert.equal(fs.readFileSync(f.app+'/node_modules/dependency-marker','utf8'),'old');assert.deepEqual(f.modes(),[0o600,0o775]);assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');f.no('run');
 });
 scenario('single exact additive migration and retained schema receipt on code rollback',{migration:true},f=>{
  f.ok('dry-run');assert.equal(f.getState().migrationCalls,0);f.ok('run');assert.equal(f.getState().migrationCalls,1);
  assert.equal(f.journal().migrationVerified,true);f.ok('rollback');assert.equal(f.getState().migrationCalls,1);assert.equal(f.head(),f.old);
 });
 for(const [label,opts] of [
  ['historical migration change refused',{historical:true}],
  ['missing migration approval refused',{migration:true,noMigrationApproval:true}],
  ['wrong migration digest refused',{migration:true,wrongMigrationSha:true}],
  ['missing reviewed plan digest refused',{migration:true,missingPlanSha:true}],
  ['wrong reviewed plan digest refused',{migration:true,wrongPlanSha:true}],
  ['changed historical descriptor refused',{migration:true,priorPlan:true,changedHistory:true}],
  ['unapproved release refused',{unapproved:true}]
 ])scenario(label,opts,f=>{f.no('dry-run');assert.equal(f.head(),f.old);assert.equal(f.getState().migrationCalls,0);assert.equal(f.receipt(),f.priorReceipt)});
 for(const opts of [{failBackup:true},{corruptBackup:true}])scenario('backup failure prevents source activation',opts,f=>{
  f.ok('dry-run');f.no('run');assert.equal(f.head(),f.old);f.ok('rollback');assert.equal(f.receipt(),f.priorReceipt);
 });
 scenario('fresh remote HOLD withdrawal after backup prevents migration and source activation',{migration:true,cancelDuringBackup:true},f=>{
  f.ok('dry-run');assert.match(f.no('run'),/release control changed/);assert.equal(f.head(),f.old);assert.equal(f.getState().migrationCalls,0);
  f.ok('rollback');assert.equal(f.receipt(),f.priorReceipt);f.no('run');
 });
 scenario('source preflight refusal rolls back cleanly without migration intent or replay',{migration:true,failPreflight:true},f=>{
  f.ok('dry-run');f.no('run');assert.equal(f.head(),f.old);assert.equal(f.getState().preflightCalls,1);
  assert.equal(f.getState().migrationCalls,0);assert.notEqual(f.journal().migrationStarted,true);
  assert.equal(f.journal().recovery.cleaned,true);f.ok('rollback');assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');
  assert.equal(f.receipt(),f.priorReceipt);f.no('run');assert.equal(f.getState().migrationCalls,0);
 });
 scenario('uncertain migration refuses automatic rollback or replay',{migration:true,failMigration:true},f=>{
  f.ok('dry-run');f.no('run');assert.equal(f.head(),f.old);assert.equal(f.getState().migrationCalls,1);f.no('rollback');f.no('run');assert.equal(f.getState().migrationCalls,1);
 });
 scenario('explicit HOLD adoption, source and worker untouched',{adopt:true},f=>{
  const marker=fs.statSync(f.app+'/tmp/restart.txt').mtimeMs;
  f.ok('adopt');assert.equal(f.status(),'TK2M_DRIVER_V2_ADOPTED');assert.equal(f.head(),f.old);assert.equal(f.meta().commit,f.old);
  assert.equal(f.receipt(),f.request+' '+f.old+' '+oldBranch);assert.equal(f.journal().oldReceipt.trim(),f.priorReceipt);assert.equal(f.getState().worker,f.old);
  assert.equal(fs.statSync(f.app+'/tmp/restart.txt').mtimeMs,marker);assert.equal(f.getState().migrationCalls,0);f.no('adopt');
 });
 scenario('adopt an older live integration commit using the exact pinned SHA and preserve provenance',{adopt:true,integrationAdopt:true},f=>{
  const marker=fs.statSync(f.app+'/tmp/restart.txt').mtimeMs;
  f.ok('adopt');assert.equal(f.status(),'TK2M_DRIVER_V2_ADOPTED');assert.equal(f.head(),f.old);
  assert.equal(f.receipt(),f.request+' '+f.old+' prep/crm-tk2m-subdomain-20261027');
  assert.equal(f.meta().sourceBranch,'prep/crm-tk2m-subdomain-20261027');
  assert.equal(f.getState().worker,f.old);assert.equal(fs.statSync(f.app+'/tmp/restart.txt').mtimeMs,marker);
  assert.equal(f.getState().migrationCalls,0);
 });
 scenario('wrong immutable integration adoption pin refuses before mutation',{adopt:true,integrationAdopt:true,wrongPin:true},f=>{
  assert.match(f.no('adopt'),/adoption release ref differs/);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');
  assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.head(),f.old);
 });
 scenario('adoption schema proof missing, no receipt write',{adopt:true,badSchema:true},f=>{f.no('adopt');assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW')});
 scenario('existing reviewed plan and later migration through actual paired automatic route',{migration:true,priorPlan:true},f=>{
  const r=f.runPoller();assert.equal(r.status,0,r.output);assert.equal(f.status(),'TK2M_DRIVER_V2_COMMITTED');
  assert.equal(f.getState().migrationCalls,1);assert.equal(f.journal().migrationReceipt.migration,'042_fixture_next.sql');
  assert.equal(f.journal().recovery.priorPlanSha256.length,64);
 });
 scenario('code-only release preserves and verifies previously applied plan',{priorPlan:true},f=>{
  const r=f.runPoller();assert.equal(r.status,0,r.output);assert.equal(f.status(),'TK2M_DRIVER_V2_COMMITTED');
  assert.equal(f.getState().migrationCalls,0);assert.equal(f.journal().recovery.priorPlanSha256.length,64);
 });
 scenario('actual poller and paired driver full release, restart, finalize and replay',{dependencies:true,migration:true},f=>{
  const r=f.runPoller();assert.equal(r.status,0,r.output);assert.match(r.output,/TK2M_PRODUCTION_DEPLOY_PROVEN/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_COMMITTED');assert.equal(f.head(),f.next);assert.equal(f.getState().worker,f.next);
  assert.equal(f.getState().migrationCalls,1);assert.equal(f.receipt(),f.request+' '+f.next+' '+newBranch);
  assert.equal(Object.hasOwn(f.meta(),'validationWorkflowRunId'),false);assert.equal(Object.hasOwn(f.meta(),'workflowRunId'),false);
  const again=f.runPoller();assert.equal(again.status,0,again.output);assert.equal(f.getState().migrationCalls,1);
 });
 scenario('manual approval waits for explicit terminal invocation under same lock',{manual:true},f=>{
  const pending=f.runPoller();assert.equal(pending.status,0,pending.output);assert.match(pending.output,/MANUAL_PENDING/);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');assert.equal(f.head(),f.old);
  const r=f.runPoller(true);assert.equal(r.status,0,r.output);assert.match(r.output,/DEPLOY_PROVEN/);assert.equal(f.status(),'TK2M_DRIVER_V2_COMMITTED');assert.equal(f.getState().worker,f.next);
 });
 scenario('actual poller and paired driver activation failure restores prior source and dependencies',{dependencies:true},f=>{
  f.setState({...f.getState(),restartRefused:true});
  const r=f.runPoller();assert.notEqual(r.status,0,r.output);assert.match(r.output,/previous release restored and hosted proof PASS/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');assert.equal(f.head(),f.old);assert.equal(f.getState().worker,f.old);
  assert.equal(f.receipt(),f.priorReceipt);assert.equal(fs.readFileSync(f.app+'/node_modules/dependency-marker','utf8'),'old');
 });
 scenario('extended attributes refuse before production source mutation',{},f=>{
  exec('python3',['-c','import os,sys; os.setxattr(sys.argv[1],"user.tk2m_fixture",b"synthetic")',f.app+'/server.js']);
  assert.match(f.no('dry-run'),/unsupported extended attributes/);
  assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');
 });
 scenario('nested dependency permission mismatch refuses before activation',{dependencies:true},f=>{
  fs.chmodSync(f.app+'/node_modules/dependency-marker',0o600);
  assert.match(f.no('dry-run'),/existing path permission metadata differs/);
  assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');
 });
 scenario('withdrawal after actual worker activation rolls back before receipt write',{dependencies:true},f=>{
  f.setState({...f.getState(),cancelAfterActivation:true});
  const r=f.runPoller();assert.notEqual(r.status,0,r.output);assert.match(r.output,/finalization refused before receipt write/);assert.match(r.output,/previous release restored and hosted proof PASS/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');assert.equal(f.head(),f.old);assert.equal(f.getState().worker,f.old);
  assert.equal(f.receipt(),f.priorReceipt);assert.equal(fs.readFileSync(f.app+'/node_modules/dependency-marker','utf8'),'old');
  const again=f.runPoller();assert.equal(again.status,0,again.output);assert.match(again.output,/HOLD_ACK/);
 });
 for(const opts of [{noRecoveryHelper:true},{changedRecoveryHelper:true},{changedPlanHelper:true}])scenario('missing or changed recovery capability refuses before attempt',opts,f=>{
  f.no('dry-run');assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.getState().migrationCalls,0);
 });
 for(const recoveryFault of ['digest','unclean','target','migration','plan','trigger','prior-plan','changed-backup'])scenario('invalid isolated recovery receipt prevents mutation: '+recoveryFault,{migration:true},f=>{
  f.setState({...f.getState(),recoveryFault});f.ok('dry-run');f.no('run');
  assert.equal(f.head(),f.old);assert.equal(f.getState().migrationCalls,0);assert.equal(f.receipt(),f.priorReceipt);
  assert.equal(f.journal().sourceStarted,undefined);assert.match(f.no('rollback'),/recovery attempt unresolved/);f.no('run');
 });
 function putBaselineHold(f){
  const origin=path.join(path.dirname(f.app),'origin');
  const [request_id,release_sha,release_branch]=f.priorReceipt.split(' ');
  const m={schema:2,route:'none',environment:'tk2m-production',production_cutover:true,action:'hold',owner_approved:false,request_id,release_sha,release_branch,expected_previous_sha:release_sha};
  fs.writeFileSync(origin+'/deploy/tk2m-crm-live-control.json',JSON.stringify(m));
  exec('git',['-C',origin,'add','deploy/tk2m-crm-live-control.json']);
  exec('git',['-C',origin,'commit','-m','fixture baseline HOLD']);
  const r=f.runPoller();assert.equal(r.status,0,r.output);assert.match(r.output,/HOLD_ACK/);
 }
 scenario('operator reconciles only unactivated code-only incident under verified HOLD',{},f=>{
  f.setState({...f.getState(),recoveryFails:true});f.no('run');
  assert.equal(f.status(),'TK2M_DRIVER_V2_PREPARING');
  assert.match(f.no('rollback'),/recovery attempt unresolved/);
  assert.match(f.no('reconcile-preparing',{direct:true}),/inherited poller lock absent/);
  assert.match(f.no('reconcile-preparing'),/control identity mismatch|requires current verified baseline HOLD/);
  assert.equal(f.journal().reconciliation,undefined);
  putBaselineHold(f);
  f.setState({...f.getState(),recoveryFails:false});
  assert.match(f.ok('reconcile-preparing'),/RECONCILED_PREPARING_NO_ACTIVATION/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');
  assert.equal(f.journal().recovery.request,f.request);
  assert.equal(f.journal().recovery.cleaned,true);
  assert.ok(f.journal().reconciliation.completedAt);
  assert.equal(f.head(),f.old);assert.equal(f.getState().worker,f.old);assert.equal(f.receipt(),f.priorReceipt);
  f.no('reconcile-preparing');f.no('run');
 });
 scenario('failed reconciliation stays quarantined; cannot repeat or activate',{},f=>{
  f.setState({...f.getState(),recoveryFails:true});f.no('run');putBaselineHold(f);
  f.no('reconcile-preparing');assert.equal(f.status(),'TK2M_DRIVER_V2_PREPARING');
  assert.ok(f.journal().reconciliation.startedAt);assert.equal(f.journal().recovery,undefined);
  f.setState({...f.getState(),recoveryFails:false});f.no('reconcile-preparing');f.no('rollback');f.no('run');
  assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);
 });
 scenario('migration recovery incident cannot use code-only reconciliation',{migration:true},f=>{
  f.setState({...f.getState(),recoveryFails:true});f.no('run');putBaselineHold(f);
  assert.match(f.no('reconcile-preparing'),/not an unactivated code-only recovery incident/);
  assert.equal(f.head(),f.old);assert.equal(f.getState().migrationCalls,0);
 });
 scenario('failed recovery rehearsal prevents adoption receipt replacement',{adopt:true},f=>{
  f.setState({...f.getState(),recoveryFails:true});const marker=fs.statSync(f.app+'/tmp/restart.txt').mtimeMs;
  f.no('adopt');assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.head(),f.old);assert.equal(fs.statSync(f.app+'/tmp/restart.txt').mtimeMs,marker);
 });
 scenario('dirty committed control mismatch refuses before activation',{},f=>{
  const file=f.control+'/deploy/tk2m-crm-live-control.json';
  fs.appendFileSync(file,' ');
  assert.match(f.no('dry-run'),/dirty release control/);
  const r=f.runPoller();assert.notEqual(r.status,0,r.output);
  assert.match(r.output,/dirty release control/);assert.equal(f.head(),f.old);
 });
 scenario('foreign control origin refuses poller and driver before activation',{},f=>{
  exec('git',['-C',f.control,'remote','set-url','origin',f.control+'/foreign-origin']);
  assert.match(f.no('dry-run'),/unexpected control origin/);
  const r=f.runPoller();assert.notEqual(r.status,0,r.output);assert.match(r.output,/unexpected control origin/);
  assert.doesNotMatch(r.output,/HOLD_ACK|DEPLOY_PROVEN/);assert.equal(f.status(),'TK2M_DRIVER_V2_NEW');
  assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);assert.equal(f.getState().migrationCalls,0);
 });
 scenario('source rollback remains unresolved until old worker verified',{},f=>{
  f.ok('run');f.activateWorker();
  assert.match(f.ok('rollback'),/SOURCE_RESTORED/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_SOURCE_RESTORED');
  assert.equal(f.head(),f.old);assert.equal(f.receipt(),f.priorReceipt);
  f.no('run');f.setState({...f.getState(),worker:f.old,boot:oldBoot});
  assert.match(f.ok('rollback'),/ROLLED_BACK/);
  assert.equal(f.status(),'TK2M_DRIVER_V2_ROLLED_BACK');
 });
 console.log('TK2M_ACTUAL_DRIVER_ISOLATED_TRANSACTION_PASS '+count+' scenarios (real Git/locks/files, fixture DB/npm/network/recovery adapter)');
}finally{process.umask(previousUmask)}
