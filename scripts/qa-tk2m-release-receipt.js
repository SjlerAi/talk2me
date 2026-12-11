'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const express=require('express');
const {makeReport,validateReport,saveReport,loadReport,scanJournals,readBaseline,REPORT,MAX_AGE_MS}=require('../src/services/tk2m-release-receipt');
const {createHandler}=require('../src/routes/tk2m-release-receipt');
const A='a'.repeat(40),B='b'.repeat(40),C='c'.repeat(40),D='d'.repeat(64),E='e'.repeat(64),F='f'.repeat(64),G='1'.repeat(64);
const request='tk2m-synthetic-release-001',branch='release/tk2m-synthetic-test',holdRequest='tk2m-synthetic-hold-001';
const now=Date.parse('2026-12-11T06:05:00.000Z'),date=t=>new Date(now+t).toISOString();
const secret='SYNTHETIC_PRIVATE_CUSTOMER_OR_CREDENTIAL';
function fixture(migration=false){
 const backup={name:'synthetic.sql.gz',size:1024,sha256:D,time:date(-4000)};
 const m=migration?{file:'042_synthetic.sql',sha256:E,plan_sha256:F,descriptorSha256:G}:null;
 const r={request,release:A,backup:backup.name,sha256:D,size:1024,tableCount:3,viewCount:1,triggerCount:1,rowCountsVerified:true,viewsVerified:true,triggersVerified:true,cleaned:true,priorPlanSha256:null,migration:m?{file:m.file,status:'applied',sha256:E,planSha256:F,descriptorSha256:G,preservationSha256:[D]}:null,privateContent:secret};
 const j={request,sha:A,branch,state:'COMMITTED',kind:'release',finalizedAt:date(-1000),verifiedBoot:date(-2000),backup,recovery:r,plan:{controlCommit:B,prior:{sha:C},migration:m,priorPlanSha256:null,privatePath:secret}};
 if(m){j.migrationStarted=true;j.migrationVerified=true;j.migrationReceipt={status:'applied',migration:m.file,checksum:E,planSha256:F,descriptorSha256:G,private:secret};}
 return {baseline:{request,commit:A,branch},journal:j,hold:{controlCommit:C,request:holdRequest,releaseCommit:A,branch},sourceCommit:A,release:{commit:A,workerBootCommit:A,sourceBranch:branch,workerBootTime:date(-2000),environment:'production',productionCutover:true,stagingOnly:false},health:{environment:'production',status:'ok',database:'connected'},observedAt:date(0)};
}
const worker={workerBootCommit:A,workerBootTime:date(-2000)};
function report(m=false){return makeReport(fixture(m))}
test('exact code-only receipt, explicit no migration, no raw journal or file name',()=>{
 const r=report();
 assert.equal(r.migration.status,'not_required');
 assert.equal(r.release.commit,A);assert.equal(r.hold.controlCommit,C);assert.equal(r.recovery.cleanupVerified,true);
 assert(!JSON.stringify(r).includes(secret));assert(!JSON.stringify(r).includes('synthetic.sql.gz'));
 assert.deepEqual(validateReport(r,worker,now),r);
});
test('exact applied migration projection binds both rehearsal and production receipts',()=>{
 const r=report(true);
 assert.deepEqual(r.migration,{status:'applied_and_rehearsed',number:'042',sqlSha256:E,planSha256:F,preservationVerified:true});
 assert.deepEqual(validateReport(r,worker,now),r);
});
test('fail closed on wrong source/worker/control/backup/recovery/transaction/migration or timestamps',()=>{
 const changes=[
  x=>x.sourceCommit=B,x=>x.release.workerBootCommit=B,x=>x.hold.releaseCommit=B,x=>x.hold.branch='other',
  x=>x.health.database='unavailable',x=>x.journal.state='FINALIZING',x=>x.journal.recovery.sha256=E,
  x=>x.journal.recovery.cleaned=false,x=>x.journal.recovery.priorPlanSha256=E,x=>x.journal.recovery.triggersVerified=false,
  x=>x.journal.migrationVerified=false,x=>x.journal.migrationReceipt.planSha256=D,
  x=>x.journal.recovery.migration.preservationSha256=[],x=>x.release.workerBootTime=date(-9000),
  x=>x.journal.finalizedAt=date(1000),x=>x.journal.request='wrong',x=>x.journal.plan.controlCommit='wrong'
 ];
 for(const change of changes){const x=fixture(true);change(x);assert.throws(()=>makeReport(x));}
});
test('reader rejects stale, future, mismatched worker and unavailable; allowlist removes injected keys',()=>{
 const r=report(true);
 r.private=secret;r.release.secret=secret;r.backup.fileName=secret;r.migration.sql=secret;
 assert(!JSON.stringify(validateReport(r,worker,now)).includes(secret));
 assert.throws(()=>validateReport(r,worker,now+MAX_AGE_MS+1));
 assert.throws(()=>validateReport(r,worker,now-1));
 assert.throws(()=>validateReport(r,{...worker,workerBootCommit:B},now));
 assert.throws(()=>validateReport(r,{...worker,workerBootTime:date(-3000)},now));
 assert.throws(()=>validateReport({schema:1,status:'unavailable'},worker,now));
});
test('private files only; actual scan refuses unresolved journals, symlinks, world-readable snapshots',t=>{
 const ops=fs.mkdtempSync(path.join(os.tmpdir(),'tk2m-receipt-'));
 t.after(()=>fs.rmSync(ops,{recursive:true,force:true}));
 const put=(p,v)=>fs.writeFileSync(p,v,{mode:0o600});
 const jroot=path.join(ops,'release-journals-v2');fs.mkdirSync(jroot,{mode:0o700});
 const dir=path.join(jroot,request);fs.mkdirSync(dir,{mode:0o700});
 put(path.join(ops,'last-verified-release'),request+' '+A+' '+branch+'\n');
 put(path.join(dir,'journal.json'),JSON.stringify(fixture().journal));
 const b=readBaseline(ops);assert.equal(scanJournals(ops,b).state,'COMMITTED');
 const pending='tk2m-synthetic-pending-001',pdir=path.join(jroot,pending);fs.mkdirSync(pdir,{mode:0o700});
 put(path.join(pdir,'journal.json'),JSON.stringify({...fixture().journal,request:pending,state:'FINALIZING'}));
 assert.throws(()=>scanJournals(ops,b));fs.rmSync(pdir,{recursive:true});
 saveReport(ops,report());assert.equal(fs.statSync(path.join(ops,REPORT)).mode&0o777,0o600);
 assert.deepEqual(loadReport(ops,worker,now),report());
 fs.chmodSync(path.join(ops,REPORT),0o644);assert.throws(()=>loadReport(ops,worker,now));
 fs.unlinkSync(path.join(ops,REPORT));fs.symlinkSync(path.join(dir,'journal.json'),path.join(ops,REPORT));assert.throws(()=>loadReport(ops,worker,now));
 fs.unlinkSync(path.join(ops,REPORT));saveReport(ops,{schema:1,status:'unavailable'});assert.throws(()=>loadReport(ops,worker,now));
});
test('actual HTTP handler: no unauthenticated, delegated, stale, insecure, mutation or arbitrary path access',async t=>{
 const app=express();app.set('trust proxy',1);
 let dbReads=0,reportReads=0;
 app.use((req,res,next)=>{
   // Synthetic test identities only; production uses the existing CRM session.
   const role=req.get('x-test-role');
   req.session=role?{user:{id:1,role},loginDate:req.get('x-test-date')||'2026-12-11'}:{};next();
 });
 app.all('/api/owner/release-receipt',createHandler({db:{execute:async()=>{dbReads++;return [[{id:1}]]}},worker,businessDate:()=> '2026-12-11',read:()=>{reportReads++;return report()}}));
 const server=app.listen(0,'127.0.0.1');
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 if(!server.listening)await new Promise(resolve=>server.once('listening',resolve));
 const url='http://127.0.0.1:'+server.address().port+'/api/owner/release-receipt';
 const req=(role,options={})=>fetch(url+(options.query||''),{method:options.method||'GET',headers:{'x-forwarded-proto':options.insecure?'http':'https',...(role?{'x-test-role':role}:{}),...(options.stale?{'x-test-date':'2026-12-10'}:{})}});
 for(const [role,opts,status] of [[null,{},401],['manager',{},403],['staff',{},403],['admin',{},403],['owner',{stale:true},401],['owner',{insecure:true},403],['owner',{method:'POST'},405],['owner',{query:'?path=anything'},400]])assert.equal((await req(role,opts)).status,status);
 assert.equal(dbReads,0);assert.equal(reportReads,0);
 const ok=await req('owner');assert.equal(ok.status,200);assert.match(ok.headers.get('cache-control'),/no-store/);assert.deepEqual(await ok.json(),report());assert.equal(dbReads,1);assert.equal(reportReads,1);
});
test('revoked Owner and report failure do not expose private errors',async()=>{
 const response=()=>({code:200,body:null,set(){return this},status(c){this.code=c;return this},json(b){this.body=b;return this}});
 const request={session:{user:{id:1,role:'owner'},loginDate:'2026-12-11'},method:'GET',secure:true,query:{}};
 const base={worker,businessDate:()=> '2026-12-11'};
 let res=response();await createHandler({...base,db:{execute:async()=>[[]]},read:()=>{throw new Error(secret)}})(request,res);assert.equal(res.code,403);
 res=response();await createHandler({...base,db:{execute:async()=>[[{id:1}]]},read:()=>{throw new Error(secret)}})(request,res);assert.equal(res.code,503);assert(!JSON.stringify(res.body).includes(secret));
});

test('actual isolated publisher uses fixed inputs, validates HOLD and invalidates on a moved ref',t=>{
 const {spawnSync}=require('node:child_process');
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'tk2m-report-publisher-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const ops=path.join(home,'crm-live','ops'),bin=path.join(home,'bin');
 const journalDir=path.join(ops,'release-journals-v2',request);
 fs.mkdirSync(journalDir,{recursive:true,mode:0o700});
 fs.mkdirSync(bin,{mode:0o700});
 const d=fixture(true),actual=Date.now(),at=ms=>new Date(actual+ms).toISOString();
 d.journal.backup.time=at(-10000);d.journal.verifiedBoot=at(-8000);d.journal.finalizedAt=at(-6000);d.release.workerBootTime=at(-8000);
 fs.writeFileSync(path.join(ops,'last-verified-release'),request+' '+A+' '+branch+'\n',{mode:0o600});
 fs.writeFileSync(path.join(journalDir,'journal.json'),JSON.stringify(d.journal),{mode:0o600});
 const data=path.join(home,'synthetic.json');
 const manifest={schema:2,environment:'tk2m-production',production_cutover:true,action:'hold',route:'none',owner_approved:false,request_id:holdRequest,release_sha:A,release_branch:branch,expected_previous_sha:A};
 fs.writeFileSync(data,JSON.stringify({manifest,release:d.release,health:d.health}),{mode:0o600});
 const adapter=[
  '#!'+process.execPath,
  "const fs=require('node:fs'),path=require('node:path');",
  "const a=process.argv.slice(2),d=JSON.parse(fs.readFileSync(process.env.SYNTHETIC_DATA,'utf8'));",
  "if(path.basename(process.argv[1])==='git'){",
  " if(a[0]!=='-C')process.exit(7);",
  " if(a[2]==='rev-parse' && a[3]==='HEAD')console.log(a[1].endsWith('tk2m-crm-deploy-control')?process.env.CONTROL_SHA:process.env.RELEASE_SHA);",
  " else if(a[2]==='show')console.log(JSON.stringify(d.manifest));",
  " else if(a[2]==='ls-remote')console.log(process.env.REMOTE_SHA+' refs/heads/deploy/tk2m-crm-control');else process.exit(7);",
  "} else if(path.basename(process.argv[1])==='curl'){",
  " if(a.at(-1)==='https://crm.tk2m.co.za/api/release')console.log(JSON.stringify(d.release));",
  " else if(a.at(-1)==='https://crm.tk2m.co.za/api/health')console.log(JSON.stringify(d.health));else process.exit(7);",
  "}else process.exit(7);"
 ].join('\n')+'\n';
 for(const cmd of ['git','curl'])fs.writeFileSync(path.join(bin,cmd),adapter,{mode:0o700});
 const env={...process.env,HOME:home,PATH:bin+':'+process.env.PATH,SYNTHETIC_DATA:data,CONTROL_SHA:C,RELEASE_SHA:A,REMOTE_SHA:C};
 const run=(args,override={})=>spawnSync(process.execPath,[require.resolve('../src/services/tk2m-release-receipt'),...args],{env:{...env,...override},encoding:'utf8',timeout:15000});
 const args=['hold',C,holdRequest,A,branch];
 const result=run(args);assert.equal(result.status,0,result.stderr);
 const currentWorker={workerBootCommit:A,workerBootTime:d.release.workerBootTime};
 const report=loadReport(ops,currentWorker,Date.now());assert.equal(report.hold.controlCommit,C);assert.equal(report.migration.number,'042');assert(!JSON.stringify(report).includes(secret));
 const moved=run(args,{REMOTE_SHA:B});assert.notEqual(moved.status,0);assert.equal(moved.stderr.trim(),'TK2M_RELEASE_REPORT_UNAVAILABLE');assert.throws(()=>loadReport(ops,currentWorker,Date.now()));
 assert.equal(run(args).status,0);assert.equal(run(['invalidate']).status,0);assert.throws(()=>loadReport(ops,currentWorker,Date.now()));
 const deploy={...manifest,action:'deploy',route:'automatic',owner_approved:true,request_id:request,expected_previous_sha:C,migration:{owner_approved:true,file:'042_synthetic.sql',sha256:E,plan_sha256:F}};
 const setManifest=m=>fs.writeFileSync(data,JSON.stringify({manifest:m,release:d.release,health:d.health}),{mode:0o600});
 const pending=['committed',B,request,A,branch], matchControl={CONTROL_SHA:B,REMOTE_SHA:B};
 setManifest(deploy);
 assert.equal(run(pending,matchControl).status,0);
 const pre=loadReport(ops,currentWorker,Date.now());assert.equal(pre.status,'committed_awaiting_hold');assert.deepEqual(pre.hold,{acknowledged:false});
 assert.deepEqual(pre.approval,{controlCommit:B,request,previousCommit:C,route:'automatic'});assert.equal(pre.migration.number,'042');
 for(const wrong of [{...deploy,expected_previous_sha:D.slice(0,40)},{...deploy,owner_approved:false},{...deploy,request_id:holdRequest},{...deploy,migration:{...deploy.migration,sha256:D}},{...deploy,migration:undefined},manifest]){
   setManifest(wrong);assert.notEqual(run(pending,matchControl).status,0);assert.throws(()=>loadReport(ops,currentWorker,Date.now()));
 }
 setManifest(deploy);assert.notEqual(run(pending,{...matchControl,REMOTE_SHA:C}).status,0);assert.throws(()=>loadReport(ops,currentWorker,Date.now()));
 fs.writeFileSync(path.join(journalDir,'journal.json'),JSON.stringify({...d.journal,state:'FINALIZING'}),{mode:0o600});
 assert.notEqual(run(pending,matchControl).status,0);assert.throws(()=>loadReport(ops,currentWorker,Date.now()));
 fs.writeFileSync(path.join(journalDir,'journal.json'),JSON.stringify(d.journal),{mode:0o600});
 assert.equal(run(pending,matchControl).status,0);
 setManifest(manifest);assert.equal(run(args).status,0);assert.equal(loadReport(ops,currentWorker,Date.now()).hold.acknowledged,true);
});

test('COMMITTED-awaiting-HOLD is distinct, exact and never implies HOLD acknowledgement',()=>{
 const x=fixture(true);const approval={controlCommit:B,request,previousCommit:C,route:'automatic',releaseCommit:A,branch};
 delete x.hold;x.approval=approval;
 const r=makeReport(x);
 assert.equal(r.status,'committed_awaiting_hold');assert.deepEqual(r.hold,{acknowledged:false});assert.equal(r.approval.previousCommit,C);
 assert.deepEqual(validateReport(r,worker,now),r);
 assert(!JSON.stringify(r).includes(secret));
 for(const mutation of [
  y=>y.hold.acknowledged=true,y=>y.hold.controlCommit=C,y=>y.status='verified_at_observation',
  y=>y.approval.controlCommit=C,y=>y.approval.request=holdRequest,y=>y.approval.previousCommit=A,y=>y.approval.route='none',
  y=>y.release.journalState='FINALIZING'
 ]){const v=structuredClone(r);mutation(v);assert.throws(()=>validateReport(v,worker,now));}
 for(const mutation of [
  y=>y.journal.state='ACTIVATED',y=>y.journal.plan.controlCommit=C,y=>y.approval.previousCommit=A,
  y=>y.approval.request=holdRequest,y=>y.approval.previousCommit=B,y=>y.hold=fixture().hold
 ]){const v=structuredClone(x);mutation(v);assert.throws(()=>makeReport(v));}
});
