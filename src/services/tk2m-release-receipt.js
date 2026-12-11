'use strict';
// A narrow projection of reviewed deployment evidence. Never expose a raw journal.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const assert = require('node:assert/strict');
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const REQUEST = /^tk2m-[a-zA-Z0-9_-]{8,80}$/;
const BRANCH = /^release\/tk2m-[a-z0-9._-]+$/;
const MIGRATION = /^\d{3,6}_[a-z0-9_]+\.sql$/;
const MAX_AGE_MS = 10 * 60 * 1000;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const MAX_SCAN_BYTES = 128 * 1024 * 1024;
const OPS = path.join(os.homedir(), 'crm-live', 'ops');
const REPORT = 'owner-release-report-v1.json';
const match = (re, v) => typeof v === 'string' && re.test(v);
const date = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const branchOk = v => v === 'prep/crm-tk2m-subdomain-20261027' || (match(BRANCH,v) && !v.includes('..') && !v.endsWith('.lock'));
const positive = v => v === true;
const check = (v) => assert.ok(v, 'release evidence unavailable');
function privateDir(p) {
  const s = fs.lstatSync(p);
  check(s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid() && (s.mode & 0o077) === 0 && fs.realpathSync(p) === p);
}
function readPrivate(p, max) {
  check(fs.realpathSync(path.dirname(p)) === path.dirname(p));
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const s = fs.fstatSync(fd);
    check(s.isFile() && s.uid === process.getuid() && s.nlink === 1 && (s.mode & 0o777) === 0o600 && s.size > 0 && s.size <= max);
    const buf = Buffer.alloc(s.size);
    let off = 0;
    while (off < buf.length) { const n = fs.readSync(fd,buf,off,buf.length-off,off); check(n > 0); off += n; }
    const after = fs.fstatSync(fd);
    check(after.size === s.size && after.mtimeMs === s.mtimeMs);
    return {text:buf.toString('utf8'), bytes:s.size};
  } finally { fs.closeSync(fd); }
}
function readBaseline(ops) {
  privateDir(ops);
  const line = readPrivate(path.join(ops,'last-verified-release'),1024).text.trim();
  const fields = line.split(' ');
  check(fields.length===3 && match(REQUEST,fields[0]) && match(SHA,fields[1]) && branchOk(fields[2]));
  return {request:fields[0],commit:fields[1],branch:fields[2]};
}
function scanJournals(ops, baseline) {
  const root = path.join(ops,'release-journals-v2');
  privateDir(root);
  const entries = fs.readdirSync(root);
  check(entries.length > 0 && entries.length <= 256);
  let total = 0, selected = null;
  const rolledBackMigrations=[];
  for (const name of entries) {
    check(match(REQUEST,name));
    const dir = path.join(root,name); privateDir(dir);
    const raw = readPrivate(path.join(dir,'journal.json'),Math.min(MAX_JOURNAL_BYTES,MAX_SCAN_BYTES-total));
    total += raw.bytes;
    const j = JSON.parse(raw.text);
    check(j.request===name && match(SHA,j.sha) && branchOk(j.branch) && ['COMMITTED','ADOPTED','ROLLED_BACK'].includes(j.state));
    if(j.state==='ROLLED_BACK' && j.migrationStarted) {
      check(j.migrationVerified===true && date(j.rolledBackAt));
      rolledBackMigrations.push(j.rolledBackAt);
    }
    if(name===baseline.request) selected=j;
  }
  check(selected && selected.sha===baseline.commit && selected.branch===baseline.branch);
  check(date(selected.finalizedAt) && rolledBackMigrations.every(v=>Date.parse(v)<=Date.parse(selected.finalizedAt)));
  return selected;
}
function makeReport({baseline,journal:j,hold,approval,sourceCommit,release,health,observedAt}) {
  check(match(REQUEST,baseline?.request) && match(SHA,baseline.commit) && branchOk(baseline.branch));
  // Exactly one observed phase. Never describe a committed DEPLOY as acknowledged HOLD.
  check(Boolean(hold)!==Boolean(approval));
  const observation=hold||approval;
  check(match(SHA,observation?.controlCommit) && match(REQUEST,observation.request) &&
    observation.releaseCommit===baseline.commit && observation.branch===baseline.branch);
  if(approval) check(approval.request===baseline.request &&
    approval.controlCommit===j?.plan?.controlCommit &&
    match(SHA,approval.previousCommit) && approval.previousCommit!==baseline.commit &&
    approval.previousCommit===j?.plan?.prior?.sha &&
    ['automatic','manual'].includes(approval.route));
  check(sourceCommit===baseline.commit && release?.commit===baseline.commit && release.workerBootCommit===baseline.commit &&
    release.sourceBranch===baseline.branch && release.environment==='production' && release.productionCutover===true && release.stagingOnly===false &&
    date(release.workerBootTime) && health?.environment==='production' && health.status==='ok' && health.database==='connected');
  check(j?.request===baseline.request && j.sha===baseline.commit && j.branch===baseline.branch && j.state==='COMMITTED' && j.kind==='release' &&
    date(j.finalizedAt) && date(j.verifiedBoot) && date(observedAt) && Date.parse(j.verifiedBoot)<=Date.parse(j.finalizedAt) &&
    Date.parse(j.finalizedAt)<=Date.parse(observedAt) && Date.parse(release.workerBootTime)>=Date.parse(j.verifiedBoot) && Date.parse(release.workerBootTime)<=Date.parse(observedAt));
  const b=j.backup, r=j.recovery, m=j.plan?.migration;
  check(j.plan && match(SHA,j.plan.controlCommit) && b && match(/^[A-Za-z0-9_.-]+\.sql\.gz$/,b.name) && match(DIGEST,b.sha256) && integer(b.size,1,Number.MAX_SAFE_INTEGER) && date(b.time) &&
    Date.parse(b.time)<=Date.parse(j.finalizedAt));
  check(r?.request===j.request && r.release===j.sha && r.backup===b.name && r.sha256===b.sha256 && r.size===b.size && r.priorPlanSha256===j.plan.priorPlanSha256 &&
    (r.priorPlanSha256===null || match(DIGEST,r.priorPlanSha256)) &&
    integer(r.tableCount,1,1000) && integer(r.viewCount,0,1000) && integer(r.triggerCount,0,1024) &&
    positive(r.rowCountsVerified) && positive(r.viewsVerified) && positive(r.triggersVerified) && positive(r.cleaned));
  let migration={status:'not_required'};
  if(m) {
    const x=j.migrationReceipt, rehearsal=r.migration;
    check(match(MIGRATION,m.file) && match(DIGEST,m.sha256) && match(DIGEST,m.plan_sha256) && match(DIGEST,m.descriptorSha256) &&
      j.migrationStarted===true && j.migrationVerified===true &&
      x?.status==='applied' && x.migration===m.file && x.checksum===m.sha256 && x.planSha256===m.plan_sha256 && x.descriptorSha256===m.descriptorSha256 &&
      rehearsal?.status==='applied' && rehearsal.file===m.file && rehearsal.sha256===m.sha256 && rehearsal.planSha256===m.plan_sha256 && rehearsal.descriptorSha256===m.descriptorSha256 &&
      Array.isArray(rehearsal.preservationSha256) && rehearsal.preservationSha256.length>0 && rehearsal.preservationSha256.length<=16 && rehearsal.preservationSha256.every(v=>match(DIGEST,v)));
    migration={status:'applied_and_rehearsed',number:m.file.split('_')[0],sqlSha256:m.sha256,planSha256:m.plan_sha256,preservationVerified:true};
  } else check(r.migration===null && !j.migrationStarted && !j.migrationVerified && !j.migrationReceipt);
  const phase=hold?{status:'verified_at_observation',hold:{controlCommit:hold.controlCommit,request:hold.request,acknowledged:true}}:
    {status:'committed_awaiting_hold',approval:{controlCommit:approval.controlCommit,request:approval.request,previousCommit:approval.previousCommit,route:approval.route},hold:{acknowledged:false}};
  return {schema:1,environment:'tk2m-production',...phase,observedAt,
    release:{request:baseline.request,commit:baseline.commit,controlCommit:j.plan.controlCommit,finalizedAt:j.finalizedAt,workerBootTime:release.workerBootTime,journalState:'COMMITTED',sourceVerified:true,workerVerified:true,healthVerified:true},
    backup:{sha256:b.sha256,bytes:b.size,createdAt:b.time,integrityVerified:true},
    recovery:{tables:r.tableCount,views:r.viewCount,triggers:r.triggerCount,rowCountsVerified:true,viewsVerified:true,triggersVerified:true,cleanupVerified:true},
    migration,unresolvedTransactionsChecked:true};
}
// The serving application reprojects the snapshot a second time; extra fields
// (including secrets or customer data in a malformed snapshot) never escape.
function validateReport(v,worker,now=Date.now()) {
  check(v?.schema===1 && v.environment==='tk2m-production' && ['verified_at_observation','committed_awaiting_hold'].includes(v.status) &&
    date(v.observedAt) && now>=Date.parse(v.observedAt) && now-Date.parse(v.observedAt)<=MAX_AGE_MS && v.unresolvedTransactionsChecked===true);
  const a=v.release,b=v.backup,r=v.recovery,m=v.migration,h=v.hold;
  check(match(REQUEST,a?.request) && match(SHA,a.commit) && match(SHA,a.controlCommit) &&
    a.commit===worker?.workerBootCommit && a.workerBootTime===worker.workerBootTime &&
    date(a.workerBootTime) && date(a.finalizedAt) && Date.parse(a.finalizedAt)<=Date.parse(v.observedAt) &&
    Date.parse(a.workerBootTime)<=Date.parse(v.observedAt) && a.journalState==='COMMITTED' && a.sourceVerified===true && a.workerVerified===true && a.healthVerified===true);
  check(match(DIGEST,b?.sha256) && integer(b.bytes,1,Number.MAX_SAFE_INTEGER) && date(b.createdAt) &&
    Date.parse(b.createdAt)<=Date.parse(a.finalizedAt) && b.integrityVerified===true);
  check(integer(r?.tables,1,1000) && integer(r.views,0,1000) && integer(r.triggers,0,1024) &&
    r.rowCountsVerified===true && r.viewsVerified===true && r.triggersVerified===true && r.cleanupVerified===true);
  let phase;
  if(v.status==='verified_at_observation') {
    check(!Object.hasOwn(v,'approval') && match(SHA,h?.controlCommit) && match(REQUEST,h.request) && h.acknowledged===true);
    phase={status:v.status,hold:{controlCommit:h.controlCommit,request:h.request,acknowledged:true}};
  } else {
    const p=v.approval;
    check(h?.acknowledged===false && !Object.hasOwn(h,'controlCommit') && !Object.hasOwn(h,'request') &&
      p?.controlCommit===a.controlCommit && p?.request===a.request &&
      match(SHA,p.previousCommit) && p.previousCommit!==a.commit && ['automatic','manual'].includes(p.route));
    phase={status:v.status,approval:{controlCommit:p.controlCommit,request:p.request,previousCommit:p.previousCommit,route:p.route},hold:{acknowledged:false}};
  }
  check(m?.status==='not_required' || (m?.status==='applied_and_rehearsed' && match(/^\d{3,6}$/,m.number) && match(DIGEST,m.sqlSha256) && match(DIGEST,m.planSha256) && m.preservationVerified===true));
  return {schema:1,environment:'tk2m-production',...phase,observedAt:v.observedAt,
    release:{request:a.request,commit:a.commit,controlCommit:a.controlCommit,finalizedAt:a.finalizedAt,workerBootTime:a.workerBootTime,journalState:'COMMITTED',sourceVerified:true,workerVerified:true,healthVerified:true},
    backup:{sha256:b.sha256,bytes:b.bytes,createdAt:b.createdAt,integrityVerified:true},
    recovery:{tables:r.tables,views:r.views,triggers:r.triggers,rowCountsVerified:true,viewsVerified:true,triggersVerified:true,cleanupVerified:true},
    migration:m.status==='not_required'?{status:'not_required'}:{status:'applied_and_rehearsed',number:m.number,sqlSha256:m.sqlSha256,planSha256:m.planSha256,preservationVerified:true},
    unresolvedTransactionsChecked:true};
}
function saveReport(ops,report) {
  privateDir(ops);
  const dest=path.join(ops,REPORT), tmp=path.join(ops,'.receipt-'+crypto.randomBytes(12).toString('hex'));
  const fd=fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,JSON.stringify(report)+'\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp,dest); const dfd=fs.openSync(ops,'r'); try {fs.fsyncSync(dfd);}finally{fs.closeSync(dfd);} }
  finally { if(fs.existsSync(tmp))fs.unlinkSync(tmp); }
}
function loadReport(ops,worker,now) {
  privateDir(ops);
  return validateReport(JSON.parse(readPrivate(path.join(ops,REPORT),16384).text),worker,now);
}
module.exports={OPS,REPORT,MAX_AGE_MS,readBaseline,scanJournals,makeReport,validateReport,saveReport,loadReport};

// Host-side publisher only. The HTTPS route below never calls this entry point.
// The installed poller invokes it under its existing exclusive lock, after
// validating the exact GitHub control manifest, after COMMITTED proof or natural HOLD.
function publishFromPoller(args) {
  const {execFileSync}=require('node:child_process');
  const run=(bin,argv)=>execFileSync(bin,argv,{encoding:'utf8',timeout:8000,maxBuffer:16384,stdio:['ignore','pipe','ignore']}).trim();
  const json=url=>JSON.parse(run('curl',['-fsS','--max-time','6',url]));
  const [mode,controlCommit,request,releaseCommit,branch]=args;
  if(mode==='invalidate' && args.length===1) {
    saveReport(OPS,{schema:1,status:'unavailable'});
    return;
  }
  try {
    check(['hold','committed'].includes(mode) && args.length===5 && match(SHA,controlCommit) && match(REQUEST,request) && match(SHA,releaseCommit) && branchOk(branch));
    const home=os.homedir();
    const control=path.join(home,'tk2m-crm-deploy-control');
    const app=path.join(home,'repositories','talk2me-crm-stage');
    const ref=run('git',['-C',control,'rev-parse','HEAD']);
    check(ref===controlCommit);
    const m=JSON.parse(run('git',['-C',control,'show',controlCommit+':deploy/tk2m-crm-live-control.json']));
    check(m.schema===2 && m.environment==='tk2m-production' && m.production_cutover===true &&
      m.request_id===request && m.release_sha===releaseCommit && m.release_branch===branch);
    if(mode==='hold') check(m.action==='hold' && m.route==='none' && m.owner_approved===false &&
      m.expected_previous_sha===releaseCommit && !m.migration && !m.adoption);
    else check(m.action==='deploy' && ['automatic','manual'].includes(m.route) && m.owner_approved===true &&
      match(SHA,m.expected_previous_sha) && m.expected_previous_sha!==releaseCommit && !m.adoption);
    const baseline=readBaseline(OPS);
    const journal=scanJournals(OPS,baseline);
    if(mode==='committed') {
      check(journal.plan?.controlCommit===controlCommit && journal.plan?.prior?.sha===m.expected_previous_sha && baseline.request===request);
      const mig=journal.plan?.migration;
      if(mig) check(m.migration?.owner_approved===true && m.migration.file===mig.file &&
        m.migration.sha256===mig.sha256 && m.migration.plan_sha256===mig.plan_sha256);
      else check(!m.migration);
    }
    const sourceCommit=run('git',['-C',app,'rev-parse','HEAD']);
    const release=json('https://crm.tk2m.co.za/api/release');
    const health=json('https://crm.tk2m.co.za/api/health');
    const remote=run('git',['-C',control,'ls-remote','https://github.com/SjlerAi/talk2me.git','refs/heads/deploy/tk2m-crm-control']).split(/\s+/)[0];
    check(remote===controlCommit);
    const observation={controlCommit,request,releaseCommit,branch};
    const phase=mode==='hold'?{hold:observation}:{approval:{...observation,previousCommit:m.expected_previous_sha,route:m.route}};
    const report=makeReport({baseline,journal,...phase,sourceCommit,release,health,observedAt:new Date().toISOString()});
    saveReport(OPS,report);
  } catch (_) {
    saveReport(OPS,{schema:1,status:'unavailable'});
    throw new Error('release report unavailable');
  }
}
if(require.main===module) {
  try { publishFromPoller(process.argv.slice(2)); }
  catch (_) { console.error('TK2M_RELEASE_REPORT_UNAVAILABLE'); process.exitCode=1; }
}
