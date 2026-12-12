#!/bin/bash
# Reviewed candidate for the existing private TK2M driver endpoint.
# Installation is separate owner-approved maintenance, never an app release.
set -Eeuo pipefail
umask 077
export PATH="/opt/alt/alt-nodejs20/root/usr/bin:/usr/local/bin:/usr/bin:/bin"
APP=/home/talk/repositories/talk2me-crm-stage
OPS=/home/talk/crm-live/ops
[[ "$(id -un)" == talk && -f /home/talk/crm-live/PRODUCTION_ACTIVE &&
   ! -L /home/talk/crm-live/PRODUCTION_ACTIVE &&
   "$(realpath "$APP")" == "$APP" && "$(realpath "$OPS")" == "$OPS" &&
   -d "$APP/.git" && ! -L "$APP/.git" ]] || { echo 'TK2M_DRIVER_REFUSED production identity' >&2; exit 1; }
for lock in deploy.lock review-migration.lock; do
  [[ -f "$OPS/$lock" && ! -L "$OPS/$lock" ]] || { echo 'TK2M_DRIVER_REFUSED lock identity' >&2; exit 1; }
done
if [[ "${4:-}" == adopt ]]; then
  [[ -f "$OPS/production-poller.lock" && ! -L "$OPS/production-poller.lock" ]] || exit 1
  exec 8>>"$OPS/production-poller.lock"
  flock -n 8 || { echo 'TK2M_DRIVER_REFUSED poller busy' >&2; exit 1; }
elif [[ "${4:-}" == run || "${4:-}" == finalize || "${4:-}" == rollback || "${4:-}" == reconcile-preparing ]]; then
  # Routine mutations require the inherited native poller lock, not a direct
  # invocation of a candidate release through a different terminal route.
  [[ -f "$OPS/production-poller.lock" && ! -L "$OPS/production-poller.lock" &&
     "$(readlink "/proc/$$/fd/8" 2>/dev/null)" == "$OPS/production-poller.lock" ]] ||
    { echo 'TK2M_DRIVER_REFUSED inherited poller lock absent' >&2; exit 1; }
  flock -n 8 || { echo 'TK2M_DRIVER_REFUSED inherited poller lock busy' >&2; exit 1; }
fi
exec 9>>"$OPS/deploy.lock" 10>>"$OPS/review-migration.lock"
flock -n 9 || { echo 'TK2M_DRIVER_REFUSED deployment busy' >&2; exit 1; }
flock -n 10 || { echo 'TK2M_DRIVER_REFUSED migration busy' >&2; exit 1; }
# The native poller owns production-poller.lock across the entire transaction.
# Never call the installed endpoint directly for routine activation.
exec node - "$@" <<'TK2M_DRIVER_NODE'
'use strict';
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const APP='/home/talk/repositories/talk2me-crm-stage';
const OPS='/home/talk/crm-live/ops';
const CONTROL='/home/talk/tk2m-crm-deploy-control';
const RUNTIME='/home/talk/crm-migration/production-runtime.env';
const BACKUPS='/home/talk/crm-live/backups';
const ORIGIN='https://github.com/SjlerAi/talk2me.git';
const RELEASE='https://crm.tk2m.co.za/api/release';
const HEALTH='https://crm.tk2m.co.za/api/health';
const RECEIPT=path.join(OPS,'last-verified-release');
const META=path.join(APP,'.talk2me-release.json');
const DEPS=path.join(APP,'node_modules');
const RESTART=path.join(APP,'tmp/restart.txt');
const JOURNALS=path.join(OPS,'release-journals-v2');
const [branch,sha,request,mode]=process.argv.slice(2);
const shaOk=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const digestOk=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const releaseBranchOk=x=>typeof x==='string'&&/^release\/tk2m-[A-Za-z0-9._-]+$/.test(x)&&!x.includes('..')&&!x.endsWith('.lock');
const branchOk=x=>releaseBranchOk(x)||x==='prep/crm-tk2m-subdomain-20261027';
const requestOk=x=>typeof x==='string'&&/^tk2m-[A-Za-z0-9_-]{8,80}$/.test(x);
const assert=(v,m)=>{if(!v)throw new Error(m)};
const read=p=>fs.readFileSync(p,'utf8');
const json=p=>JSON.parse(read(p));
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const uid=process.getuid();
function regular(p,privateMode=false){
 const s=fs.lstatSync(p);
 assert(s.isFile()&&!s.isSymbolicLink()&&s.uid===uid,'unsafe file identity');
 if(privateMode)assert((s.mode&511)===384,'private file mode');
 return s;
}
function dir(p,privateMode=false){
 const s=fs.lstatSync(p);
 assert(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===uid&&fs.realpathSync(p)===p,'unsafe directory identity');
 if(privateMode)assert((s.mode&511)===448,'private directory mode');
 return s;
}
function exists(p){try{fs.lstatSync(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}}
function cmd(bin,args,opts={}){
 const r=spawnSync(bin,args,{encoding:'utf8',maxBuffer:16*1024*1024,timeout:180000,...opts});
 // Do not print child stderr, runtime configuration or DB errors to cPanel logs.
 assert(!r.error&&r.status===0,'command failed: '+path.basename(bin));
 return (r.stdout||'').trim();
}
const git=(...args)=>cmd('git',['-C',APP,...args]);
const digest=p=>cmd('sha256sum',[p]).split(/\s+/)[0];
function writeAtomic(p,value){
 const parent=path.dirname(p),tmp=path.join(parent,'.tk2m-write-'+crypto.randomBytes(12).toString('hex'));
 const prior=exists(p)?regular(p,true):null;
 const fd=fs.openSync(tmp,'wx',384);
 try{
  if(prior&&fs.fstatSync(fd).gid!==prior.gid)fs.fchownSync(fd,uid,prior.gid);
  fs.writeFileSync(fd,value);fs.fsyncSync(fd)
 }finally{fs.closeSync(fd)}
 fs.renameSync(tmp,p);
 const dfd=fs.openSync(parent,'r');
 try{fs.fsyncSync(dfd)}finally{fs.closeSync(dfd)}
}
function save(j){writeAtomic(path.join(JOURNALS,request,'journal.json'),JSON.stringify(j,null,2)+'\n')}
function journal(){
 if(!exists(JOURNALS))return null;
 dir(JOURNALS,true);
 const d=path.join(JOURNALS,request);
 if(!exists(d))return null;
 dir(d,true);
 const p=path.join(d,'journal.json');
 regular(p,true);
 const j=json(p);
 assert(j.request===request&&j.sha===sha&&j.branch===branch,'journal identity mismatch');
 return j;
}
function createJournal(j){
 if(!exists(JOURNALS))fs.mkdirSync(JOURNALS,{mode:448});
 dir(JOURNALS,true);
 const d=path.join(JOURNALS,request);
 fs.mkdirSync(d,{mode:448});
 save(j);
 return d;
}
function noUnresolved(){
 if(!exists(JOURNALS))return;
 dir(JOURNALS,true);
 for(const n of fs.readdirSync(JOURNALS)){
  assert(requestOk(n),'unexpected journal entry');
  const d=path.join(JOURNALS,n);dir(d,true);
  const p=path.join(d,'journal.json');regular(p,true);
  const j=json(p);
  assert(['COMMITTED','ROLLED_BACK','ADOPTED'].includes(j.state),'unresolved prior release journal');
 }
}
function freshControl(){
 assert(cmd('git',['-C',CONTROL,'remote','get-url','--all','origin'])===ORIGIN,'unexpected control origin');
 const local=cmd('git',['-C',CONTROL,'rev-parse','HEAD']);
 const remote=cmd('git',['-C',CONTROL,'ls-remote',ORIGIN,'refs/heads/deploy/tk2m-crm-control']).split(/\s+/)[0];
 assert(shaOk(remote)&&local===remote,'release control changed; do not proceed from stale approval');
 assert(cmd('git',['-C',CONTROL,'status','--porcelain','--untracked-files=all'])==='','dirty release control checkout');
 return local;
}
function manifest(identity={request,sha,branch}){
 const local=freshControl(), rel='deploy/tk2m-crm-live-control.json';
 const manifestPath=path.join(CONTROL,rel);
 dir(CONTROL);const s=regular(manifestPath);
 assert(s.nlink===1&&s.size>0&&s.size<=16384&&fs.realpathSync(manifestPath)===manifestPath,'control manifest file identity');
 const bytes=fs.readFileSync(manifestPath);
 const blob=crypto.createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
 assert(cmd('git',['-C',CONTROL,'rev-parse',local+':'+rel])===blob,'control manifest differs from approved blob');
 const parser="import sys,json\n"
   +"def pairs(values):\n d={}\n for k,v in values:\n  if k in d: raise ValueError('duplicate')\n  d[k]=v\n return d\n"
   +"def bad(x): raise ValueError('nonfinite')\n"
   +"print(json.dumps(json.load(sys.stdin,object_pairs_hook=pairs,parse_constant=bad)))";
 const m=JSON.parse(cmd('python3',['-c',parser],{input:bytes}));
 const fields=['schema','environment','production_cutover','action','owner_approved','request_id','release_sha','release_branch','expected_previous_sha'];
 assert(m&&Object.getPrototypeOf(m)===Object.prototype&&fields.every(k=>Object.hasOwn(m,k))&&
  Object.keys(m).every(k=>fields.includes(k)||['migration','adoption','route'].includes(k))&&
  m.schema===2&&m.environment==='tk2m-production'&&m.production_cutover===true&&
  m.request_id===identity.request&&m.release_sha===identity.sha&&m.release_branch===identity.branch&&shaOk(m.expected_previous_sha),'control identity mismatch');
 assert((m.action==='hold'&&m.route==='none'&&m.owner_approved===false)||(m.action==='deploy'&&['automatic','manual'].includes(m.route)&&m.owner_approved===true&&releaseBranchOk(m.release_branch)),'control route or owner approval');
 if(m.migration!==undefined){
  const x=m.migration;
  assert(x&&Object.keys(x).sort().join(',')==='file,owner_approved,plan_sha256,sha256'&&
   x.owner_approved===true&&typeof x.file==='string'&&/^\d{3,8}_[a-z][a-z0-9_]{0,63}\.sql$/.test(x.file)&&
   digestOk(x.sha256)&&digestOk(x.plan_sha256),'invalid exact reviewed migration plan approval');
 }
 if(m.adoption!==undefined){
  const x=m.adoption;
  assert(x&&Object.keys(x).sort().join(',')==='kind,owner_approved,previous_receipt_sha'&&
   x.kind==='verified-manual-release'&&x.owner_approved===true&&shaOk(x.previous_receipt_sha),'invalid adoption approval');
 }
 assert(freshControl()===local,'release control changed during approval read');
 m.controlCommit=local;
 return m;
}
function approval(expected){
 const m=manifest();
 assert(m.action==='deploy'&&m.owner_approved===true&&m.expected_previous_sha!==sha&&!m.adoption&&m.route===process.env.TK2M_INVOKE_ROUTE,'release route or owner approval not authorised');
 if(expected)assert(m.controlCommit===expected,'exact release approval changed; do not proceed');
 return m;
}
function previous(){
 regular(RECEIPT,true);
 const raw=read(RECEIPT),parts=raw.trim().split(' ');
 assert(parts.length===3&&requestOk(parts[0])&&shaOk(parts[1])&&branchOk(parts[2]),'verified baseline receipt invalid');
 return {raw,request:parts[0],sha:parts[1],branch:parts[2]};
}
function proof(expected,sourceBranch,after){
 const r=JSON.parse(cmd('curl',['-fsS','--max-time','10',RELEASE]));
 const h=JSON.parse(cmd('curl',['-fsS','--max-time','10',HEALTH]));
 assert(r.commit===expected&&r.workerBootCommit===expected&&r.sourceBranch===sourceBranch&&
  Number.isFinite(Date.parse(r.workerBootTime))&&(!after||Date.parse(r.workerBootTime)>Date.parse(after))&&
  r.productionCutover===true&&r.stagingOnly===false&&r.environment==='production'&&
  h.environment==='production'&&h.status==='ok'&&h.database==='connected','exact hosted worker proof failed');
 return r.workerBootTime;
}
function clean(){
 assert(git('diff','--name-only')===''&&git('diff','--cached','--name-only')==='','tracked live changes');
 const extra=git('status','--porcelain','--untracked-files=normal');
 assert(extra===''||extra==='?? .talk2me-release.json','unexpected untracked live source');
}
function metadata(){
 regular(META,true);const x=json(META);
 assert(x.productionCutover===true&&x.stagingOnly===false,'release metadata identity');
 return x;
}
// The cPanel account exposes Python 3 POSIX xattrs even though getfacl/setfacl
// are absent. Refuse unsupported attributes/types instead of replacing an
// existing file and discovering lost ACLs only after the fact.
function permissionSnapshot(root,names){
 const script=`import os, sys, stat, json
root=sys.argv[1]
names=json.load(sys.stdin)
if os.path.realpath(root)!=root: raise RuntimeError("root identity")
entries={"."}
if names is None:
 def walk_error(e): raise e
 for base,dirs,files in os.walk(root,followlinks=False,onerror=walk_error):
  for n in dirs+files: entries.add(os.path.relpath(os.path.join(base,n),root))
  if len(entries)>50000: raise RuntimeError("metadata limit")
else:
 for n in names:
  if not n or os.path.isabs(n) or os.path.normpath(n)!=n or n==".." or n.startswith("../"): raise RuntimeError("invalid path")
  while n!=".":
   entries.add(n)
   n=os.path.dirname(n) or "."
 if len(entries)>50000: raise RuntimeError("metadata limit")
out={}
for n in sorted(entries):
 p=root if n=="." else os.path.join(root,n)
 s=os.lstat(p)
 if os.listxattr(p,follow_symlinks=False): raise RuntimeError("unsupported extended attributes")
 if stat.S_ISLNK(s.st_mode):
  if names is not None or os.path.commonpath([root,os.path.realpath(p)])!=root: raise RuntimeError("unsafe symbolic link")
  kind="link"
 elif stat.S_ISDIR(s.st_mode): kind="dir"
 elif stat.S_ISREG(s.st_mode): kind="file"
 else: raise RuntimeError("unsupported file type")
 if names is not None and os.path.realpath(p)!=p: raise RuntimeError("indirect tracked path")
 out[n]=[kind,s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode)]
print(json.dumps(out,separators=(",",":")))
`;
 try{return JSON.parse(cmd('python3',['-c',script,root],{input:JSON.stringify(names)}))}
 catch(e){throw Error('permission metadata unavailable or unsupported extended attributes; do not mutate')}
}
function trackedPermissionSnapshot(){
 return permissionSnapshot(APP,[...git('ls-files','-z').split('\0').filter(Boolean),'.talk2me-release.json','tmp/restart.txt']);
}
function commonPermissions(before,after){
 for(const n of Object.keys(before))if(Object.hasOwn(after,n))
  assert(same(before[n],after[n]),'existing path permission metadata differs; review required');
}
function verifyBaselinePermissions(p){
 assert(same(trackedPermissionSnapshot(),p.trackedPermissions)&&same(permissionSnapshot(DEPS,null),p.depPermissions),
  'permission baseline moved before activation');
}
function verifyActivatedPermissions(p){
 commonPermissions(p.trackedPermissions,trackedPermissionSnapshot());
 assert(same(permissionSnapshot(DEPS,null),p.depChange?p.candidateDepPermissions:p.depPermissions),'dependency permission manifest differs');
}
function verifyRollbackPermissions(p){
 assert(same(trackedPermissionSnapshot(),p.trackedPermissions)&&same(permissionSnapshot(DEPS,null),p.depPermissions),
  'rollback permission manifest differs');
}
function checkRoots(){
 dir(APP);dir(OPS);dir(DEPS);regular(META,true);regular(RESTART);
 regular(RUNTIME,true);
 assert(!exists(path.join(APP,'.env')),'unexpected live dotenv file');
 assert((fs.statSync(APP).mode&511)===448,'live application root mode changed');
}
function plan(m,prior){
 assert(git('rev-parse','HEAD')===prior.sha&&prior.sha===m.expected_previous_sha,'baseline release drift');
 clean();checkRoots();
 const oldMeta=metadata();assert(oldMeta.commit===prior.sha&&oldMeta.sourceBranch===prior.branch,'baseline metadata drift');
 const boot=proof(prior.sha,prior.branch);
 git('fetch','--quiet','--no-tags',ORIGIN,'refs/heads/'+branch);
 assert(git('rev-parse','FETCH_HEAD')===sha,'fetched release SHA differs');
 git('merge-base','--is-ancestor',prior.sha,sha);
 const raw=git('diff','--no-renames','--name-status',prior.sha,sha);
 const changes=raw?raw.split('\n').map(line=>line.split('\t')):[];
 assert(changes.length>0,'empty release diff');
 const modes=[];
 for(const [kind,n,...rest] of changes){
  assert(['A','M','D'].includes(kind)&&!rest.length&&/^[A-Za-z0-9_.@/-]+$/.test(n)&&
   !n.split('/').some(x=>!x||x==='..'||x==='.')&&!n.startsWith('/')&&
   !['.env','.talk2me-release.json','node_modules','tmp'].includes(n.split('/')[0]),'unsupported release path change');
  const parts=n.split('/');
  for(let k=1;k<parts.length;k++){
   const parent=path.join(APP,...parts.slice(0,k));
   if(exists(parent))dir(parent);
  }
  if(kind!=='A'){
   const s=regular(path.join(APP,n));
   const old=git('ls-tree',prior.sha,'--',n).split(' ')[0];
   assert(['100644','100755'].includes(old)&&(s.mode&511)===(old==='100644'?384:448),'existing tracked permission baseline requires review');
   modes.push({n,kind,mode:s.mode&511,uid:s.uid,gid:s.gid});
  }
  if(kind!=='D'){
   const next=git('ls-tree',sha,'--',n).split(' ')[0];
   assert(['100644','100755'].includes(next),'unsupported candidate file type');
   if(kind==='M')assert(next===git('ls-tree',prior.sha,'--',n).split(' ')[0],'permission-changing release requires review');
  }
  if(kind==='A')assert(!exists(path.join(APP,n)),'candidate would overwrite existing file');
 }
 const migrations=changes.filter(x=>x[1].startsWith('migrations/'));
 const planRel='migrations/plan.json',priorPlanPath=path.join(APP,planRel);
 const priorPlanTree=git('ls-tree',prior.sha,'--',planRel);
 let priorPlanSha256=null;
 if(priorPlanTree){
  assert(priorPlanTree.startsWith('100644 blob ')&&regular(priorPlanPath).nlink===1&&
   fs.realpathSync(priorPlanPath)===priorPlanPath,'historical plan identity');
  assert(git('rev-parse',prior.sha+':'+planRel)===cmd('git',['hash-object','--no-filters',priorPlanPath]),'historical plan differs from tracked source');
  priorPlanSha256=digest(priorPlanPath);
 }else assert(!exists(priorPlanPath),'untracked migration plan');
 let migration=null;
 if(migrations.length){
  const sql=migrations.filter(x=>x[0]==='A'&&/^migrations\/[0-9]{3,8}_[a-z][a-z0-9_]{0,63}\.sql$/.test(x[1]));
  assert(migrations.length===2&&sql.length===1&&
   migrations.some(x=>x[0]===(priorPlanSha256?'M':'A')&&x[1]===planRel),
   'only one reviewed new migration and appended plan; no historical replay');
  const file=path.basename(sql[0][1]),a=m.migration;
  assert(a&&a.owner_approved===true&&a.file===file&&digestOk(a.sha256)&&digestOk(a.plan_sha256),
   'exact migration plan approval missing');
  migration={file,sha256:a.sha256,plan_sha256:a.plan_sha256};
 }else assert(!m.migration,'unexpected migration approval without source change');
 const depChange=changes.some(x=>['package.json','package-lock.json'].includes(x[1]));
 const dep=dir(DEPS);
 return {prior,boot,oldMeta,modes,changes,migration,priorPlanSha256,controlCommit:m.controlCommit,depChange,depMode:dep.mode&511,depGid:dep.gid,
  trackedPermissions:trackedPermissionSnapshot(),depPermissions:permissionSnapshot(DEPS,null)};
}
function stage(d,p){
 const candidate=path.join(d,'candidate');
 fs.mkdirSync(candidate,{mode:448});
 const tar=path.join(d,'candidate.tar');
 git('archive','--format=tar','--output='+tar,sha);
 cmd('tar',['-xf',tar,'-C',candidate]);
 if(p.migration){
  assert(digest(path.join(candidate,'migrations',p.migration.file))===p.migration.sha256,'migration checksum differs');
  const raw=cmd('python3',[planCapability(),'--root',candidate,'--prior-root',APP,
   '--plan-sha256',p.migration.plan_sha256,'--migration-file',p.migration.file,'--migration-sha256',p.migration.sha256,
   '--changes',JSON.stringify(p.changes.filter(x=>x[1].startsWith('migrations/')))]);
  const prefix='TK2M_MIGRATION_PLAN ';
  assert(raw.startsWith(prefix)&&!raw.includes('\n'),'reviewed migration plan admission missing');
  const v=JSON.parse(raw.slice(prefix.length)),latest=v.migrations.at(-1);
  assert(v.planSha256===p.migration.plan_sha256&&latest.file==='migrations/'+p.migration.file&&
   latest.sha256===p.migration.sha256&&digestOk(latest.descriptorSha256),'reviewed migration descriptor differs');
  p.migration.descriptorSha256=latest.descriptorSha256;
 }else if(p.priorPlanSha256){
  const raw=cmd('python3',[planCapability(),'--root',candidate,'--plan-sha256',p.priorPlanSha256]);
  assert(raw.startsWith('TK2M_MIGRATION_PLAN '),'historical migration plan validation missing');
 }
 cmd(process.execPath,['--check',path.join(candidate,'server.js')]);
 if(p.depChange){
  const lock=path.join(candidate,'package-lock.json'),before=digest(lock);
  // Match the established dependency-directory creation policy only in the
  // isolated staging tree. Shared paths must preserve their exact prior
  // mode/owner/group, and no extended attributes are silently discarded.
  assert([0o700,0o750,0o755,0o770,0o775].includes(p.depMode),'dependency creation policy requires review');
  const oldUmask=process.umask(0o777 & ~p.depMode);
  try{cmd('npm',['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund'],{cwd:candidate})}
  finally{process.umask(oldUmask)}

  assert(digest(lock)===before,'dependency lock mutated');
  cmd('npm',['ls','--omit=dev','--all','--json'],{cwd:candidate});
  const newDeps=path.join(candidate,'node_modules');dir(newDeps);
  fs.chmodSync(newDeps,p.depMode);
  if(fs.statSync(newDeps).gid!==p.depGid)fs.chownSync(newDeps,uid,p.depGid);
  assert(fs.statSync(newDeps).dev===fs.statSync(DEPS).dev,'dependency swap crosses filesystem');
  p.candidateDepPermissions=permissionSnapshot(newDeps,null);
  commonPermissions(p.depPermissions,p.candidateDepPermissions);
 }else cmd('npm',['ls','--omit=dev','--all','--json'],{cwd:APP});
 return candidate;
}
function backup(){
 const lock=path.join(OPS,'backup.lock');regular(lock);
 const helper=path.join(OPS,'daily-crm-backup.js');regular(helper);
 const started=Date.now();
 const result=cmd('flock',['-n',lock,process.execPath,helper],{cwd:'/home/talk'});
 const matches=result.split('\n').filter(x=>/^BACKUP_READY [A-Za-z0-9_.-]+\.sql\.gz BYTES=\d+$/.test(x));
 assert(matches.length===1,'backup helper receipt missing');
 const [,name,size]=matches[0].match(/^BACKUP_READY ([A-Za-z0-9_.-]+\.sql\.gz) BYTES=(\d+)$/);
 const file=path.join(BACKUPS,name),s=regular(file,true);
 assert(s.size===Number(size)&&s.size>0&&s.mtimeMs>=started-5000&&Date.now()-s.mtimeMs<20*60*1000,'backup age/size not verified');
 cmd('gzip',['-t',file]);
 return {name,size:s.size,sha256:digest(file),time:new Date(s.mtimeMs).toISOString()};
}
// Fixed reviewed recovery-only dependency, not an alternate deployment route.
// The helper cannot create users/databases or use the application credentials.
// Pin its exact reviewed Git blob; a changed helper requires paired review.
const RECOVERY_HELPER_BLOB='6c479c1810a95145ca217ebd85fca471096a248d';
const PLAN_HELPER_BLOB='3dff98a816e7290bfeb179fb116e9847a74f6a1a';
function planCapability(){
 const helper=path.join(OPS,'tk2m_migration_plan.py'),s=regular(helper);
 assert(s.nlink===1&&(s.mode&511)===448&&fs.realpathSync(helper)===helper,'plan helper identity');
 assert(cmd('git',['hash-object','--no-filters',helper])===PLAN_HELPER_BLOB,'reviewed migration plan helper differs');
 return helper;
}
function recoveryCapability(){
 planCapability();
 const helper=path.join(OPS,'tk2m-recovery-rehearsal-v2.py');
 assert(exists(helper)&&exists(path.join(OPS,'recovery-db.cnf')),'commissioned recovery capability missing');
 const s=regular(helper);
 assert((s.mode&511)===448&&fs.realpathSync(helper)===helper,'recovery helper identity');
 regular(path.join(OPS,'recovery-db.cnf'),true);
 assert(cmd('git',['hash-object','--no-filters',helper])===RECOVERY_HELPER_BLOB,'recovery helper not pinned to reviewed content');
 return helper;
}
function checkRecoveryReceipt(b,m,v,priorPlanSha256=null){
 assert(v&&v.request===request&&v.release===sha&&v.backup===b.name&&v.sha256===b.sha256&&v.size===b.size&&
  v.source==='talk_crm_stage'&&v.recovery==='talk_crm_recovery_261209'&&Number.isSafeInteger(v.tableCount)&&
  v.tableCount>0&&v.tableCount<=1000&&v.rowCountsVerified===true&&v.cleaned===true&&
  Number.isSafeInteger(v.viewCount)&&v.viewCount>=0&&v.viewCount<=8&&v.viewsVerified===true&&
  v.triggersVerified===true&&Number.isSafeInteger(v.triggerCount)&&v.triggerCount>=0&&v.triggerCount<=1024&&
  v.priorPlanSha256===priorPlanSha256,'exact isolated recovery receipt mismatch');
 if(m){
  const r=v.migration;
  assert(r&&r.file===m.file&&r.sha256===m.sha256&&r.status==='applied'&&
   r.planSha256===m.plan_sha256&&r.descriptorSha256===m.descriptorSha256&&
   Array.isArray(r.preservationSha256)&&r.preservationSha256.length>0&&r.preservationSha256.length<=16&&r.preservationSha256.every(digestOk)&&
   r.beforeSchemaSha256&&r.afterSchemaSha256&&Array.isArray(r.newTables)&&r.beforeTriggerContext&&r.afterTriggerContext,
   'exact isolated migration rehearsal missing');
 }
 else assert(v.migration===null,'unexpected migration rehearsal');
}
function rehearseBackup(b,m,candidate,priorPlanSha256=null){
 const helper=recoveryCapability();
 const args=[helper,'--request',request,'--release',sha,'--backup',b.name,'--backup-sha256',b.sha256,'--size',String(b.size)];
 if(priorPlanSha256)args.push('--prior-plan-sha',priorPlanSha256);
 if(m)args.push('--migration-file',path.join(candidate,'migrations',m.file),'--migration-sha',m.sha256,'--plan-sha',m.plan_sha256);
 const raw=cmd('python3',args,{timeout:900000});
 const prefix='TK2M_RECOVERY_REHEARSAL_PASS ';
 assert(raw.startsWith(prefix)&&!raw.includes('\n'),'isolated recovery receipt missing');
 const v=JSON.parse(raw.slice(prefix.length));
 checkRecoveryReceipt(b,m,v,priorPlanSha256);
 const file=path.join(BACKUPS,b.name);
 assert(regular(file,true).size===b.size&&digest(file)===b.sha256,'backup changed after isolated rehearsal');
 return v;
}
function verifyModes(p,rollback=false){
 for(const v of p.modes){
  const f=path.join(APP,v.n);
  if(v.kind==='D'&&!rollback){assert(!exists(f),'deleted tracked file remains');continue}
  const s=regular(f);
  assert((s.mode&511)===v.mode&&s.uid===v.uid&&s.gid===v.gid,'tracked file permission changed');
 }
 for(const [kind,n] of p.changes)if(kind==='A'){
  const f=path.join(APP,n);
  if(rollback)assert(!exists(f),'new file remains after rollback');
  else{
   const s=regular(f),gm=git('ls-tree',sha,'--',n).split(' ')[0];
   assert((s.mode&511)===(gm==='100755'?448:384),'new tracked mode mismatch');
  }
 }
 const d=dir(DEPS);assert((d.mode&511)===p.depMode&&d.gid===p.depGid,'dependency root permission changed');
}
function nextMeta(p){
 const now=new Date().toISOString();
 const x={...p.oldMeta,commit:sha,sourceBranch:branch,sourceSnapshot:git('show','-s','--format=%cI',sha),releaseTime:now,activatedAt:now,
  deploymentMethod:process.env.TK2M_INVOKE_ROUTE==='manual'?'owner-authorized-cpanel-guarded-v41':'github-automatic-guarded-v41',ownerAcceptance:false,productionCutover:true,stagingOnly:false};
 if('branch'in x)x.branch=branch;
 // A previous release's CI run is not evidence for the new SHA. The
 // controller's independent exact-SHA CI evidence is recorded separately.
 delete x.workerBootCommit;delete x.workerBootTime;delete x.workflowRunId;delete x.validationWorkflowRunId;
 return x;
}
function migrate(candidate,p,preflightOnly=false){
 const modules=p.depChange?path.join(candidate,'node_modules'):DEPS;
 const result=cmd(process.execPath,['-r',path.join(modules,'dotenv/config'),path.join(candidate,'scripts/migrate.js'),
  '--only='+p.migration.file,'--sha256='+p.migration.sha256,'--plan-sha256='+p.migration.plan_sha256,
  '--request='+request,'--control-commit='+p.controlCommit,'--release-sha='+sha,
  ...(preflightOnly?['--preflight-only=true']:[])],{
  cwd:candidate,env:{...process.env,NODE_PATH:modules,DOTENV_CONFIG_PATH:RUNTIME}
 });
 const prefix='TK2M_EXACT_MIGRATION ';
 assert(result.startsWith(prefix)&&!result.includes('\n'),'exact reviewed migration receipt unavailable');
 const v=JSON.parse(result.slice(prefix.length));
 assert(v.status===(preflightOnly?'preflight_verified':'applied')&&v.migration===p.migration.file&&v.checksum===p.migration.sha256&&
  v.planSha256===p.migration.plan_sha256&&v.descriptorSha256===p.migration.descriptorSha256,'scoped migration receipt mismatch');
 return v;
}
function restartMarker(){regular(RESTART);const t=new Date();fs.utimesSync(RESTART,t,t)}
function adopt(){
 freshControl();
 const m=manifest(),a=m.adoption;
 assert(m.action==='hold'&&m.owner_approved===false&&m.expected_previous_sha===sha&&
  a&&a.owner_approved===true&&a.kind==='verified-manual-release'&&shaOk(a.previous_receipt_sha)&&
  a.previous_receipt_sha!==sha&&!m.migration,'explicit HOLD adoption approval required');
 assert(!journal(),'adoption already attempted');noUnresolved();
 const old=previous();
 assert(old.sha===a.previous_receipt_sha,'adoption previous receipt differs');
 checkRoots();clean();assert(git('rev-parse','HEAD')===sha,'adoption source differs');
 assert(!exists(path.join(APP,'migrations/plan.json')),'post-baseline manual adoption requires separate reviewed reconciliation');
 const permissionBaseline={trackedPermissions:trackedPermissionSnapshot(),depPermissions:permissionSnapshot(DEPS,null)};
 recoveryCapability();
 // Preserve the actual manual release provenance when integration advances.
 // The pinned ref must match the exact live SHA; never relax worker or schema proof.
 const integration=branch==='prep/crm-tk2m-subdomain-20261027';
 const baselineRef=integration?'release/tk2m-adopt-'+sha:branch;
 git('fetch','--quiet','--no-tags',ORIGIN,'refs/heads/'+baselineRef);
 assert(git('rev-parse','FETCH_HEAD')===sha,'adoption release ref differs');
 if(integration){
  git('fetch','--quiet','--no-tags',ORIGIN,'refs/heads/'+branch);
  git('merge-base','--is-ancestor',sha,git('rev-parse','FETCH_HEAD'));
 }
 const live=metadata();
 assert(live.commit===sha&&live.sourceBranch===branch&&/manual|one-time.*cpanel/i.test(live.deploymentMethod||''),'manual provenance missing');
 const boot=proof(sha,branch);
 cmd('npm',['ls','--omit=dev','--all','--json'],{cwd:APP});
 // No migrations are applied during adoption. The read-only verification
 // script must prove 039/040 exact ledger and the nine InnoDB table identities.
 const schemaVerifier="'use strict';\n// Non-mutating exact adoption preflight; uses only the already-configured TK2M DB.\nconst fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');\nasync function main(){\n const e=process.env;\n if(e.CRM_LIVE_MODE!=='true'||e.CRM_STAGE_MODE!=='false'||e.DB_NAME!=='talk_crm_stage'||e.DB_USER!=='talk_crmstg'||e.APP_URL!=='https://crm.tk2m.co.za')\n  throw Error('production identity guard refused');\n const root=process.argv[1];\n const db=require(path.join(root,'src/config/db'));\n const names=['039_account_intelligence.sql','040_account_intelligence_identity_decisions.sql'];\n const pinned=['bdc61b1de332999927e60f34d9f3da8b538be0e947f0a088567c7e6b1e35e779','5e09f62e8026f03301bb6efcfe4a5cf54152ea9a8798457699a6177520d860f6'];\n if(names.some((n,i)=>crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'migrations',n))).digest('hex')!==pinned[i]))throw Error('known migration bytes differ');\n const tables=['account_intelligence_documents','account_intelligence_entries','account_intelligence_reviews','account_intelligence_account_links','account_intelligence_email_drafts','account_intelligence_identity_decisions','account_intelligence_identity_history','account_intelligence_identity_import_proposals','account_intelligence_communication_reviews'];\n try{\n  const [[i]]=await db.query('SELECT DATABASE() db,VERSION() version');\n  if(i.db!=='talk_crm_stage'||!/MariaDB/i.test(i.version))throw Error('database identity differs');\n  const [rows]=await db.query('SELECT migration_name,checksum FROM schema_migrations WHERE migration_name IN (?,?)',names);\n  if(rows.length!==2||names.some((n,i)=>!rows.some(r=>r.migration_name===n&&r.checksum===pinned[i])))\n   throw Error('exact 039/040 ledger proof missing');\n  const [actual]=await db.query('SELECT TABLE_NAME name,ENGINE engine,TABLE_TYPE kind FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('+tables.map(()=>'?').join(',')+')',tables);\n  if(actual.length!==tables.length||actual.some(r=>r.engine!=='InnoDB'||r.kind!=='BASE TABLE'))throw Error('nine-table identity proof missing');\n  console.log('TK2M_ADOPTION_SCHEMA_READONLY_PASS');\n }finally{await db.end()}\n}\nmain().catch(()=>{console.error('TK2M_ADOPTION_SCHEMA_REFUSED');process.exitCode=1});\n";
 const verify=cmd(process.execPath,['-r',path.join(DEPS,'dotenv/config'),'-e',schemaVerifier,APP],{
  cwd:APP,env:{...process.env,DOTENV_CONFIG_PATH:RUNTIME}
 });
 assert(verify==='TK2M_ADOPTION_SCHEMA_READONLY_PASS','adoption schema proof missing');
 const j={request,sha,branch,state:'PREPARING',kind:'adoption',controlCommit:m.controlCommit,oldReceipt:old.raw,boot,metadata:live,permissionBaseline,startedAt:new Date().toISOString()};
 createJournal(j);j.backup=backup();save(j);
 assert(manifest().controlCommit===j.controlCommit,'exact adoption approval changed');
 j.recoveryStarted=true;save(j);j.recovery=rehearseBackup(j.backup,null,null);save(j);
 assert(read(RECEIPT)===old.raw&&git('rev-parse','HEAD')===sha&&proof(sha,branch)===boot,'adoption baseline moved');
 verifyBaselinePermissions(permissionBaseline);checkRecoveryReceipt(j.backup,null,j.recovery);
 assert(manifest().controlCommit===j.controlCommit,'exact adoption approval changed');
 j.state='FINALIZING';save(j);
 assert(manifest().controlCommit===j.controlCommit,'exact adoption approval changed before receipt');
 writeAtomic(RECEIPT,request+' '+sha+' '+branch+'\n');
 j.state='ADOPTED';j.adoptedAt=new Date().toISOString();save(j);
 console.log('TK2M_DRIVER_V2_ADOPTED_NO_ACTIVATION');
}
function main(){
 assert(process.argv.length===6&&shaOk(sha)&&branchOk(branch)&&requestOk(request)&&
  ['contract-v2','status','dry-run','run','finalize','rollback','adopt','reconcile-preparing'].includes(mode),'invalid driver request');
 if(mode==='contract-v2'){console.log('TK2M_DRIVER_V2_ACTIVATION_JOURNAL_AND_RECEIPT');return}
 if(mode==='status'){console.log('TK2M_DRIVER_V2_'+(journal()?.state||'NEW'));return}
 if(mode==='adopt')return adopt();
 const d=path.join(JOURNALS,request);
 if(mode==='dry-run'){
  assert(!journal(),'request already attempted');noUnresolved();
  const p=plan(approval(),previous());
  recoveryCapability();
  const temp=fs.mkdtempSync(path.join(OPS,'driver-preflight.'));
  try{dir(temp,true);stage(temp,p)}finally{fs.rmSync(temp,{recursive:true,force:true})}
  console.log('TK2M_DRIVER_V2_DRY_RUN_PASS');return
 }
 if(mode==='run'){
  assert(!journal(),'request already attempted');noUnresolved();
  const p=plan(approval(),previous());
  recoveryCapability();
  const j={request,sha,branch,state:'PREPARING',kind:'release',plan:p,startedAt:new Date().toISOString()};
  createJournal(j);
  fs.copyFileSync(META,path.join(d,'previous-release.json'),fs.constants.COPYFILE_EXCL);
  const sourceArchive=path.join(d,'previous-tracked.tar.gz');
  git('archive','--format=tar.gz','--output='+sourceArchive,p.prior.sha);
  cmd('gzip',['-t',sourceArchive]);j.sourceBackupSha256=digest(sourceArchive);save(j);
  const candidate=stage(d,p);
  j.backup=backup();save(j);
  approval(p.controlCommit);
  j.recoveryStarted=true;save(j);
  j.recovery=rehearseBackup(j.backup,p.migration,candidate,p.priorPlanSha256);save(j);
  assert(read(RECEIPT)===p.prior.raw&&git('rev-parse','HEAD')===p.prior.sha&&proof(p.prior.sha,p.prior.branch)===p.boot,'baseline moved after preparation');
  clean();verifyBaselinePermissions(p);approval(p.controlCommit);
  if(p.migration){
   // A read-only source preflight refusal is an ordinary pre-activation failure.
   // Preserve uncertainty only once the actual write-capable runner is admitted.
   j.migrationPreflight=migrate(candidate,p,true);save(j);
   approval(p.controlCommit);
   j.migrationStarted=true;save(j);
   approval(p.controlCommit);
   assert(digest(path.join(candidate,'migrations',p.migration.file))===p.migration.sha256,'migration bytes changed before execution');
   j.migrationReceipt=migrate(candidate,p);j.migrationVerified=true;save(j);
  }
  approval(p.controlCommit); // A remote HOLD arriving during preparation/migration prevents activation.
  verifyBaselinePermissions(p);
  j.sourceStarted=true;save(j);
  approval(p.controlCommit);
  git('checkout','--detach',sha);
  if(p.depChange){
   fs.renameSync(DEPS,path.join(d,'previous-node_modules'));
   fs.renameSync(path.join(candidate,'node_modules'),DEPS);
  }
  verifyModes(p);verifyActivatedPermissions(p);
  clean();assert(git('rev-parse','HEAD')===sha,'candidate checkout differs');
  writeAtomic(META,JSON.stringify(nextMeta(p),null,2)+'\n');
  restartMarker();
  j.state='ACTIVATED';save(j);
  console.log('TK2M_DRIVER_V2_ACTIVATED');return
 }
 const j=journal();
 assert(j&&j.kind==='release','release journal missing');
 const p=j.plan;
 if(mode==='reconcile-preparing'){
  // Explicit owner-authorized operator reconciliation only. No automatic
  // replay, no source activation, no schema operation, no fabricated receipt.
  assert(j.state==='PREPARING'&&j.recoveryStarted===true&&!j.recovery&&
    !j.sourceStarted&&!j.migrationStarted&&!p.migration&&!p.depChange&&
    !j.reconciliation,'not an unactivated code-only recovery incident');
  const hold=()=>{
   const m=manifest(p.prior);
   assert(m.action==='hold'&&m.route==='none'&&m.owner_approved===false&&
    m.expected_previous_sha===p.prior.sha&&!m.migration&&!m.adoption,
    'reconciliation requires current verified baseline HOLD');
   return m.controlCommit;
  };
  const baseline=()=>{
   assert(read(RECEIPT)===p.prior.raw&&git('rev-parse','HEAD')===p.prior.sha&&
     metadata().commit===p.prior.sha&&metadata().sourceBranch===p.prior.branch,
     'reconciliation baseline differs');
   checkRoots();clean();verifyBaselinePermissions(p);
   proof(p.prior.sha,p.prior.branch);
   assert(digest(path.join(d,'previous-tracked.tar.gz'))===j.sourceBackupSha256,
     'retained source archive differs');
  };
  const controlCommit=hold();baseline();
  // The pinned helper independently refuses an active quarantine marker,
  // any completed exact-request receipt, nonempty target or unsafe backup.
  // It uses the original exact backup; only the isolated recovery schema
  // can be written. Keep the original recoveryStarted intent intact.
  j.reconciliation={startedAt:new Date().toISOString(),controlCommit,kind:'pre-activation-code-only'};
  save(j);
  const verified=rehearseBackup(j.backup,null,null,p.priorPlanSha256);
  j.recovery=verified;
  j.reconciliation.recoveryVerifiedAt=new Date().toISOString();save(j);
  assert(hold()===controlCommit,'HOLD changed during reconciliation');
  baseline();
  j.state='ROLLED_BACK';j.rolledBackAt=new Date().toISOString();
  j.reconciliation.completedAt=j.rolledBackAt;
  save(j);console.log('TK2M_DRIVER_V2_RECONCILED_PREPARING_NO_ACTIVATION');return;
 }
 if(mode==='finalize'){
  approval(p.controlCommit);
  assert(j.state==='ACTIVATED'&&git('rev-parse','HEAD')===sha&&read(RECEIPT)===p.prior.raw,'finalization baseline differs');
  checkRecoveryReceipt(j.backup,p.migration,j.recovery,p.priorPlanSha256);
  clean();verifyModes(p);verifyActivatedPermissions(p);assert(metadata().commit===sha,'final metadata differs');
  j.verifiedBoot=proof(sha,branch,p.boot);
  approval(p.controlCommit);
  j.state='FINALIZING';save(j);
  approval(p.controlCommit);
  writeAtomic(RECEIPT,request+' '+sha+' '+branch+'\n');
  j.state='COMMITTED';j.finalizedAt=new Date().toISOString();save(j);
  console.log('TK2M_DRIVER_V2_COMMITTED');return
 }
 if(mode==='rollback'){
  assert(['PREPARING','ACTIVATED','SOURCE_RESTORED','ROLLED_BACK'].includes(j.state),'unresolved finalization; no automatic rollback');
  if(j.state==='ROLLED_BACK'){console.log('TK2M_DRIVER_V2_ROLLED_BACK');return}
  assert(read(RECEIPT)===p.prior.raw,'receipt changed; reconcile');
  assert(!j.recoveryStarted||j.recovery&&j.recovery.cleaned===true,'recovery attempt unresolved; preserve quarantine and reconcile');
  assert(!j.migrationStarted||j.migrationVerified,'migration may be partially committed; manual recovery required');
  const current=git('rev-parse','HEAD');
  assert(current===p.prior.sha||current===sha,'rollback checkout moved');
  clean();
  function verifyRestored(){
   assert(git('rev-parse','HEAD')===p.prior.sha&&metadata().commit===p.prior.sha&&read(RECEIPT)===p.prior.raw,'restored source/receipt differs');
   verifyRollbackPermissions(p);
   try{proof(p.prior.sha,p.prior.branch)}catch(e){console.log('TK2M_DRIVER_V2_SOURCE_RESTORED');return}
   j.state='ROLLED_BACK';j.rolledBackAt=new Date().toISOString();save(j);
   console.log('TK2M_DRIVER_V2_ROLLED_BACK');
  }
  if(j.state==='SOURCE_RESTORED')return verifyRestored();
  if(!j.sourceStarted){
   assert(current===p.prior.sha&&metadata().commit===p.prior.sha,'pre-activation baseline moved');
   verifyBaselinePermissions(p);
   j.state='SOURCE_RESTORED';save(j);return verifyRestored();
  }
  // Refuse to overwrite permission drift while recovering a partially
  // completed activation. The retained dependency tree must be exact.
  commonPermissions(p.trackedPermissions,trackedPermissionSnapshot());
  const oldDeps=path.join(d,'previous-node_modules');
  if(exists(oldDeps)){
   assert(same(permissionSnapshot(oldDeps,null),p.depPermissions),'retained dependency permissions differ');
   if(exists(DEPS))assert(same(permissionSnapshot(DEPS,null),p.candidateDepPermissions),'activated dependency permissions differ');
  }else assert(same(permissionSnapshot(DEPS,null),p.depPermissions),'original dependency permissions differ');
  if(current===sha)git('checkout','--detach',p.prior.sha);
  if(exists(oldDeps)){
   dir(oldDeps);
   if(exists(DEPS)){dir(DEPS);fs.renameSync(DEPS,path.join(d,'failed-node_modules'))}
   fs.renameSync(oldDeps,DEPS);
  }
  verifyModes(p,true);verifyRollbackPermissions(p);
  writeAtomic(META,read(path.join(d,'previous-release.json')));
  if(j.sourceStarted)restartMarker();
  clean();assert(git('rev-parse','HEAD')===p.prior.sha,'rollback SHA differs');
  j.state='SOURCE_RESTORED';save(j);return verifyRestored();
 }
}
try{main()}catch(e){
 // Do not disclose child output, private receipt content or filesystem details.
 console.error('TK2M_DRIVER_REFUSED '+(e instanceof Error?e.message:'unknown failure'));
 process.exitCode=1;
}
TK2M_DRIVER_NODE
