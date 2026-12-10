'use strict';
// Called exclusively by the paired automatic/manual guarded deployment driver.
// Uses the already configured TK2M pool; does not discover or export secrets.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {applyReviewedPlan}=require('./tk2m-plan-source');
const OPS='/home/talk/crm-live/ops',CONTROL='/home/talk/tk2m-crm-deploy-control';
const ORIGIN='https://github.com/SjlerAi/talk2me.git',REF='refs/heads/deploy/tk2m-crm-control';
const REL='deploy/tk2m-crm-live-control.json';
const PLAN_HELPER_BLOB='3dff98a816e7290bfeb179fb116e9847a74f6a1a';
const need=(v,m)=>{if(!v)throw new Error(m)};
const shaOk=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
const digestOk=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
function cmd(bin,args){
  const r=spawnSync(bin,args,{encoding:'utf8',timeout:30000,maxBuffer:16*1024*1024});
  need(!r.error&&r.status===0,'guarded command refused');
  return r.stdout.trim();
}
function privateFile(p,mode){
  const st=fs.lstatSync(p);
  need(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.uid===process.getuid()&&
    fs.realpathSync(p)===p&&(st.mode&511)===mode,'private file identity differs');
  return st;
}
function parsePlanMode(args,env){
  const preflightOnly=args.includes('--preflight-only=true');
  const flags=['only','sha256','plan-sha256','request','control-commit','release-sha',...(preflightOnly?['preflight-only']:[])];
  const values={};
  for(const a of args){
    const m=a.match(/^--([a-z0-9-]+)=(.+)$/);
    need(m&&flags.includes(m[1])&&!Object.hasOwn(values,m[1]),'exact plan arguments required');
    values[m[1]]=m[2];
  }
  need(args.length===flags.length&&flags.every(f=>Object.hasOwn(values,f))&&
    /^[0-9]{3,8}_[a-z][a-z0-9_]{0,63}\.sql$/.test(values.only)&&Number(values.only.split('_')[0])>40&&
    digestOk(values.sha256)&&digestOk(values['plan-sha256'])&&
    /^tk2m-[A-Za-z0-9_-]{8,80}$/.test(values.request)&&shaOk(values['control-commit'])&&shaOk(values['release-sha']),
    'exact approved migration arguments required');
  need(env.CRM_LIVE_MODE==='true'&&env.CRM_STAGE_MODE==='false'&&env.DB_NAME==='talk_crm_stage'&&
    env.DB_USER==='talk_crmstg'&&env.APP_URL==='https://crm.tk2m.co.za'&&
    ['automatic','manual'].includes(env.TK2M_INVOKE_ROUTE),'approved production identity/route required');
  return {kind:'reviewedPlan',file:values.only,expectedSha:values.sha256,planSha:values['plan-sha256'],
    request:values.request,controlCommit:values['control-commit'],releaseSha:values['release-sha'],preflightOnly};
}
async function runReviewedMigration(db,mode){
  const root=path.resolve(__dirname,'..'),dir=path.join(OPS,'release-journals-v2',mode.request);
  need(root===path.join(dir,'candidate')&&fs.realpathSync(root)===root,'exact staged candidate required');
  const route=process.env.TK2M_INVOKE_ROUTE;
  let exactRecovery=null;
  function guard(){
    need(cmd('git',['-C',CONTROL,'remote','get-url','--all','origin'])===ORIGIN&&
      cmd('git',['-C',CONTROL,'rev-parse','HEAD'])===mode.controlCommit&&
      cmd('git',['-C',CONTROL,'ls-remote',ORIGIN,REF]).split(/\s+/)[0]===mode.controlCommit&&
      cmd('git',['-C',CONTROL,'status','--porcelain','--untracked-files=all'])==='','release control changed');
    const manifestPath=path.join(CONTROL,REL),st=fs.lstatSync(manifestPath);
    need(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size>0&&st.size<=16384&&
      fs.realpathSync(manifestPath)===manifestPath,'control file identity');
    const bytes=fs.readFileSync(manifestPath);
    const blob=crypto.createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
    need(cmd('git',['-C',CONTROL,'rev-parse',mode.controlCommit+':'+REL])===blob,'control manifest differs');
    const m=JSON.parse(bytes),a=m.migration;
    need(m.schema===2&&m.environment==='tk2m-production'&&m.production_cutover===true&&
      m.action==='deploy'&&m.route===route&&m.owner_approved===true&&m.request_id===mode.request&&
      m.release_sha===mode.releaseSha&&a&&Object.keys(a).sort().join(',')==='file,owner_approved,plan_sha256,sha256'&&
      a.owner_approved===true&&a.file===mode.file&&a.sha256===mode.expectedSha&&a.plan_sha256===mode.planSha,
      'exact plan approval changed');
    const jpath=path.join(dir,'journal.json');privateFile(jpath,0o600);
    const j=JSON.parse(fs.readFileSync(jpath,'utf8')),p=j.plan?.migration,r=j.recovery;
    need(j.kind==='release'&&j.state==='PREPARING'&&j.request===mode.request&&j.sha===mode.releaseSha&&
      (mode.preflightOnly?j.migrationStarted!==true:j.migrationStarted===true)&&
      j.migrationVerified!==true&&j.plan.controlCommit===mode.controlCommit&&
      p?.file===mode.file&&p.sha256===mode.expectedSha&&p.plan_sha256===mode.planSha&&
      r?.request===mode.request&&r.release===mode.releaseSha&&r.cleaned===true&&
      r.rowCountsVerified===true&&r.viewsVerified===true&&r.triggersVerified===true&&
      r.migration?.file===mode.file&&r.migration.sha256===mode.expectedSha&&
      r.migration.planSha256===mode.planSha&&r.migration.status==='applied'&&
      r.backup===j.backup?.name&&r.sha256===j.backup?.sha256&&r.size===j.backup?.size&&
      r.priorPlanSha256===j.plan.priorPlanSha256,
      'durable exact recovery rehearsal required');
    if(!mode.preflightOnly){
      const pre=j.migrationPreflight;
      need(pre?.status==='preflight_verified'&&pre.migration===mode.file&&pre.checksum===mode.expectedSha&&
        pre.planSha256===mode.planSha&&pre.descriptorSha256===p.descriptorSha256,
        'durable exact source preflight required');
    }
    const current=JSON.stringify(r.migration);
    need(exactRecovery===null||exactRecovery===current,'recovery receipt changed');
    exactRecovery=current;
  }
  guard();
  const helper=path.join(OPS,'tk2m_migration_plan.py');privateFile(helper,0o700);
  need(cmd('git',['hash-object','--no-filters',helper])===PLAN_HELPER_BLOB,'reviewed plan helper differs');
  const raw=cmd('python3',[helper,'--root',root,'--plan-sha256',mode.planSha,
    '--migration-file',mode.file,'--migration-sha256',mode.expectedSha]);
  const prefix='TK2M_MIGRATION_PLAN ';
  need(raw.startsWith(prefix)&&!raw.includes('\n'),'reviewed plan descriptor missing');
  const plan=JSON.parse(raw.slice(prefix.length));
  const filename=path.join(dir,'source-migration.jsonl');
  if(mode.preflightOnly){
    need(!fs.existsSync(filename),'prior source migration intent exists');
    return await applyReviewedPlan(db,plan,{schema:'talk_crm_stage',user:'talk_crmstg',allowExistingScopedAll:true},
      {expectedFile:mode.file,expectedSha:mode.expectedSha,expectedPlanSha:mode.planSha,
        expectedRecovery:JSON.parse(exactRecovery),guard,preflightOnly:true,
        record:()=>{throw new Error('preflight must not record migration intent')}});
  }
  const fd=fs.openSync(filename,'wx',0o600);
  const parent=fs.openSync(dir,'r');try{fs.fsyncSync(parent)}finally{fs.closeSync(parent)}
  const record=(stage,fields)=>{
    fs.writeSync(fd,JSON.stringify({stage,...fields})+'\n');fs.fsyncSync(fd);
  };
  try{
    return await applyReviewedPlan(db,plan,{schema:'talk_crm_stage',user:'talk_crmstg',allowExistingScopedAll:true},
      {expectedFile:mode.file,expectedSha:mode.expectedSha,expectedPlanSha:mode.planSha,
        expectedRecovery:JSON.parse(exactRecovery),guard,record});
  }finally{fs.closeSync(fd)}
}
module.exports={parsePlanMode,runReviewedMigration};
