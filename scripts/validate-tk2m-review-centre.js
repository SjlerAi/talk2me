'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ejs=require('ejs');
const root=path.resolve(__dirname,'..');
const read=x=>fs.readFileSync(path.join(root,x),'utf8');
const {loadCases,TYPES,canManage,summarize,hash,findUniqueCase,linkedDuplicatePhoneCaseId}=require('../src/services/tk2m-review-cases');
const {safeLoginReturn,safeReviewReturn,safeCleanupReturn}=require('../src/services/cleanup-login-return');
const server=read('server.js');
const routes=read('src/routes/tk2m-data-review.js');
const schema=read('scripts/install-tk2m-review-schema.js');
const loginRoute=read('src/routes/index.js');
const loginView=read('views/login.ejs');
const view=read('views/tk2m-review-portal.ejs');
const browserCss=read('public/css/tk2m-review.css');
assert.match(read('src/services/tk2m-review-cases.js'),/SELECT case_id,source_hash,status,note,reviewer_staff_id,revision,reviewed_at FROM tk2m_review_decisions/);
const calendar=read('public/js/calendar-home-uat.js');

assert.equal(safeReviewReturn('/data-review','',true),'/data-review');
assert.equal(safeReviewReturn('/data-review','/talk2me',true),null);
assert.equal(safeReviewReturn('//evil.com','',true),null);
assert.equal(safeReviewReturn('/data-review/other','',true),null);
assert.equal(safeReviewReturn('/data-review','',false),null);
assert.equal(safeLoginReturn('/data-review','',true),'/data-review');
assert.equal(safeLoginReturn('https://evil.com','',true),null);
assert.equal(safeCleanupReturn('/temporary-cleanup',''),'/temporary-cleanup');
assert.match(loginRoute,/const reviewAllowed\s*=\s*res\.locals\.isStaging\s*&&\s*returnTo\s*===\s*res\.locals\.basePath\s*\+\s*['"]\/data-review['"]/);
assert.ok(loginView.includes("returnTo.endsWith('/data-review')"));
assert.match(server,/if \(TK2M_SITE\) \{\s+const dataReview = require\('\.\/src\/routes\/tk2m-data-review'\)/);
assert.match(calendar,/data-os-route="\$\{basePath\}\/data-review"/);
assert.match(read('views/backoffice-home.ejs'),/Data Review Centre/);
assert.match(routes,/function reviewSession\(req,res,next\)/);
assert.match(routes,/return requireAuth\(req,res,next\)/);
assert.match(routes,/csrfValid\(req\)/);
assert.match(routes,/crypto\.timingSafeEqual/);
assert.match(routes,/SELECT revision FROM tk2m_review_decisions WHERE case_id=\? FOR UPDATE/);
assert.match(routes,/await conn\.beginTransaction\(\)/);
assert.match(routes,/await conn\.commit\(\)/);
assert.match(routes,/INSERT INTO tk2m_review_history/);
assert.match(routes,/reviewer_staff_id/);
assert.doesNotMatch(routes,/UPDATE clients SET|DELETE FROM clients|UPDATE monthly_import_matches SET/);
assert.ok(schema.includes("process.env.CRM_STAGE_MODE!=='true'"));
assert.ok(schema.includes("process.env.DB_NAME!=='talk_crm_stage'"));
assert.ok(schema.includes("tk2m_review_decisions"));
assert.ok(schema.includes("tk2m_review_history"));
assert.ok(schema.includes("tk2m_review_source_deltas"));
assert.match(browserCss,/@media\(max-width:760px\)/);

const client=(id,staff,phone,account)=>({
  id,client_name:'QA Customer '+id,account_id:account,account_number:'ACC'+account,
  cell_number_normalised:phone,cell_number:phone,email:null,id_number:null,
  next_upgrade_date:'2026-11-01',previous_upgrade_date:'2024-11-01',
  upgrade_date:'2024-11-02',package_name:'Test',line_status:'active',
  is_active:1,updated_at:'2026-10-26 09:00:00',assigned_staff_id:staff,
  assigned_staff_name:'QA Staff '+staff
});
const fixture=[client(1,5,'27821234567',10),client(2,5,'27821234567',10),client(3,6,'27831234567',11)];
const triage=[{id:14,status:'pending',case_type:'manual_identity',case_key:'QA',phone_normalised:'27821234567',
 client_ids_json:'[1,2]',reason_codes_json:'["CHECK_ACCOUNT"]',source_hash:'a'.repeat(64),review_notes:'',
 updated_at:'2026-10-26 09:00:00'}];
const imports=[
 {match_id:50,classification:'conflict',review_status:'pending',match_domain:'mobile',match_reason:'Two CRM matches',
 proposed_client_id:1,proposed_account_id:10,updated_at:'2026-10-27 10:00:00',row_id:40,row_fingerprint:'b'.repeat(64),
 source_row_number:12,batch_id:2,customer_name:'QA Conflict',phone_normalised:'27821234567',phone_original:'0821234567',account_number:'ACC10',warning_text:'Check'},
 {match_id:51,classification:'possible_match',review_status:'pending',match_domain:'mobile',match_reason:'Possible',
 proposed_client_id:1,proposed_account_id:10,updated_at:'2026-10-27 10:00:00',row_id:41,row_fingerprint:'c'.repeat(64),
 source_row_number:13,batch_id:2,customer_name:'QA Possible',phone_normalised:'27821234567',phone_original:'0821234567',account_number:'ACC10',warning_text:'Check'}
];
const deltas=[{entity_type:'client',entity_id:2,field_key:'is_active',source_value:'active',stage_value:'inactive',
 source_hash:'d'.repeat(64),checked_at:'2026-10-27 10:00:00'}];
function conn(rows,{missingSource=false,wrongSourceError=false,missingDecisions=false,importRows=imports,triageRows=triage,decisionRows=[]}={}){
 return {query:async sql=>{
  if(sql.includes('FROM clients c LEFT JOIN client_assignments'))return [rows];
  if(sql.includes('FROM temporary_duplicate_triage'))return [triageRows];
  if(sql.includes('FROM monthly_import_matches m INNER JOIN'))return [importRows];
  if(sql.includes('FROM tk2m_review_source_deltas')){
   if(missingSource||wrongSourceError){
    const table=wrongSourceError?'unrelated_table':'tk2m_review_source_deltas';
    const msg=`Table 'talk_crm_stage.${table}' doesn't exist`;
    throw Object.assign(new Error(msg),{code:'ER_NO_SUCH_TABLE',sqlMessage:msg});
   }
   return [deltas];
  }
  if(sql.includes('FROM tk2m_review_decisions')){
   if(missingDecisions){
    const msg="Table 'talk_crm_stage.tk2m_review_decisions' doesn't exist";
    throw Object.assign(new Error(msg),{code:'ER_NO_SUCH_TABLE',sqlMessage:msg});
   }
   return [decisionRows];
  }
  throw Error('Unexpected test SQL: '+sql.slice(0,100));
 }};
}
(async()=>{
 const owner={id:1,role:'owner',full_name:'QA Owner'};
 const staff={id:5,role:'staff',full_name:'QA Staff'};
 const unassigned={id:6,role:'staff'};
 const manager={id:9,role:'manager'};
 const all=await loadCases(owner,conn(fixture));
 assert.deepEqual(Object.entries(summarize(all).kinds).map(([k,v])=>[k,v.total]),
  [['migration',1],['duplicate_phone',1],['identity',1],['import_conflict',1],['import_possible',1]]);
 assert.equal(all.length,5);
 assert.equal(all.sourceComparisonAvailable,true);
 // The master conflict detail must hand off to the current canonical review
 // rather than its retired temporary cleanup link, even on the root domain.
 const reviewCase=all.find(c=>c.kind==='duplicate_phone');
 const service={service_key:'mobile:qa',phone:'0821234567',service_type:'mobile',display_name:'QA Service',link_state:'needs_conflict_review'};
 const evidence={issues:['multiple_active_crm_rows_same_phone']};
 const sources=[{source_type:'client',source_id:'1'},{source_type:'client',source_id:'2'}];
 const linked=linkedDuplicatePhoneCaseId(service,evidence,sources,all);
 assert.equal(linked,reviewCase.id);
 assert.equal(linkedDuplicatePhoneCaseId({...service,phone:'+27821234567'},evidence,sources,all),linked);
 assert.equal(linkedDuplicatePhoneCaseId({...service,phone:'invalid'},evidence,sources,all),null);
 assert.equal(linkedDuplicatePhoneCaseId({...service,link_state:'crm_customer_linked'},evidence,sources,all),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,{issues:['different_account_relationships']},sources,all),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,[sources[0],sources[0]],all),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,[sources[0],{source_type:'mobile_base',source_id:2}],all),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,[sources[0],{source_type:'client',source_id:3}],all),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,sources,[]),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,sources,[{...reviewCase,collision:true}]),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,sources,[{...reviewCase,members:[reviewCase.members[0],{...reviewCase.members[1],is_active:0}]}]),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,sources,[{...reviewCase,members:[reviewCase.members[0],{...reviewCase.members[1],cell_number_normalised:'27831234567'}]}]),null);
 assert.equal(linkedDuplicatePhoneCaseId(service,evidence,sources,await loadCases(unassigned,conn(fixture))),null);
 const masterView=read('views/master-customer-service-detail.ejs');
 const masterRoute=read('src/routes/grouped-upgrade-accounts.js');
 assert.match(masterRoute,/linkedDuplicatePhoneCaseId\(service,evidence,sources,cases\)/);
 assert.match(masterRoute,/delegation\.has\(req,res,'reviews\.decide',\{log:false\}\)/);
 const masterModel={service,evidence,sources,customer:null,recordedDecision:null,
  resolution:{blocked:'Specific duplicate review required'},error:'',flash:'',canResolve:true};
 for(const basePath of ['','/talk2me']){
  const page=ejs.render(masterView,{...masterModel,basePath,repeatedReviewCaseId:linked});
  assert.ok(page.includes('href="'+basePath+'/data-review/case/'+linked+'"'));
  assert.match(page,/Review repeated CRM records/);
  assert.doesNotMatch(page,/temporary-cleanup\/review\/|name="mode"|Save selected decision/);
  assert.match(page,/does not clear the master-service conflict or release a transfer/);
  const absent=ejs.render(masterView,{...masterModel,basePath,repeatedReviewCaseId:null});
  assert.match(absent,/No exact current repeated-record case could be verified/);
  assert.doesNotMatch(absent,/\/data-review\/case\/|temporary-cleanup\/review\//);
 }

 const noSnapshot=await loadCases(owner,conn(fixture,{missingSource:true}));
 assert.equal(noSnapshot.sourceComparisonAvailable,false);
 assert.equal(noSnapshot.length,4,'missing optional comparison must not hide core review cases');
 assert.equal(summarize(noSnapshot).kinds.migration.total,0);
 assert.equal(summarize(noSnapshot).kinds.duplicate_phone.total,1);
 const noDecisionStore=await loadCases(owner,conn(fixture,{missingSource:true,missingDecisions:true}));
 assert.equal(noDecisionStore.length,4,'core review cases remain inspectable');
 assert.equal(noDecisionStore.decisionsAvailable,false,'missing decision table must be marked unavailable');
 assert.equal(noDecisionStore.sourceComparisonAvailable,false);
 assert.ok(noDecisionStore.every(c=>c.state==='pending'));
 const readOnlyPage=ejs.render(view,{title:'Review Case',currentUser:owner,basePath:'',assetVersion:'qa',
   canManage:true,decisionsAvailable:false,listing:[],totals:summarize(noDecisionStore),
   kinds:TYPES,kind:'all',view:'open',q:'',page:1,pages:1,listTotal:4,
   csrf:'e'.repeat(64),history:[],notice:'Decision storage unavailable',
   selected:{...noDecisionStore[0],lines:[]}});
 assert.ok(readOnlyPage.includes('recording a review is disabled'));
 assert.ok(!readOnlyPage.includes('Save review and return to queue'));
 assert.match(routes,/all\.decisionsAvailable/);
 assert.match(routes,/No changes have been saved/);
 await assert.rejects(loadCases(owner,conn(fixture,{wrongSourceError:true})),/unrelated_table/);
 assert.match(routes,/IS_LIVE&&!all.sourceComparisonAvailable/,'Unavailable optional source history must be suppressed on the live CRM');
 assert.doesNotMatch(routes,/Source-vs-test comparison is unavailable/);
 assert.equal(canManage(owner),true);assert.equal(canManage(manager),true);assert.equal(canManage(staff),false);
 assert.equal((await loadCases(staff,conn(fixture))).length,4);
 assert.equal((await loadCases(unassigned,conn(fixture))).length,0);
 const crossStaff=[...fixture];crossStaff[1]={...crossStaff[1],assigned_staff_id:6};
 assert.equal((await loadCases(staff,conn(crossStaff))).filter(x=>x.kind==='duplicate_phone').length,0);
 assert.equal((await loadCases(staff,conn(crossStaff))).filter(x=>x.kind==='identity').length,0);
 // Assignment JOIN rows are not separate contracts. The owner sees each
 // physical client exactly once; every assigned staff ID still affects scope.
 const repeatedAssignment={...fixture[0],assignment_id:9,assigned_staff_id:6,assigned_staff_name:'QA Staff 6'};
 const overlapping=[{...fixture[0],assignment_id:1},...fixture.slice(1),repeatedAssignment];
 const dedup=await loadCases(owner,conn(overlapping));
 const phoneCase=dedup.find(x=>x.kind==='duplicate_phone');
 assert.deepEqual(phoneCase.members.map(m=>m.id),[1,2]);
 assert.deepEqual(phoneCase.staffIds,[5,6]);
 assert.match(phoneCase.members[0].assigned_staff_name,/QA Staff 5.*QA Staff 6/);
 assert.notEqual(phoneCase.fingerprint,all.find(x=>x.kind==='duplicate_phone').fingerprint);
 assert.equal((await loadCases(owner,conn([...overlapping].reverse()))).find(x=>x.kind==='duplicate_phone').fingerprint,phoneCase.fingerprint);
 for(const role of [staff,unassigned]){
   assert.equal((await loadCases(role,conn(overlapping))).filter(x=>['duplicate_phone','identity','import_conflict','import_possible'].includes(x.kind)).length,0);
 }
 const single=client(4,5,'27841234567',12);
 const joined=[...fixture,single,{...single,assignment_id:17}];
 assert.equal((await loadCases(owner,conn(joined))).filter(x=>x.kind==='duplicate_phone').length,1,'one client with two assignments is not a duplicate customer');
 const repeatedTriage=await loadCases(owner,conn(fixture,{triageRows:[{...triage[0],client_ids_json:'[1,1,2]'}]}));
 assert.deepEqual(repeatedTriage.find(x=>x.kind==='identity').members.map(m=>m.id),[1,2]);
 // Identical import fingerprints can exist in two batches. Neither may
 // receive the other batch's decision, even if a staff member sees only one.
 const original=all.find(x=>x.kind==='import_conflict');
 const collisionRow={...imports[0],match_id:52,row_id:42,batch_id:3,proposed_client_id:3};
 const decision={case_id:original.id,source_hash:original.fingerprint,status:'verified',revision:1};
 const collisionOptions={importRows:[...imports,collisionRow],decisionRows:[decision]};
 const collided=await loadCases(owner,conn(fixture,collisionOptions));
 const sameId=collided.filter(x=>x.id===original.id);
 assert.equal(sameId.length,2);
 assert.ok(sameId.every(x=>x.collision&&x.state==='hold'&&!x.review));
 assert.equal(findUniqueCase(collided,original.id),null);
 assert.equal(summarize(sameId).done,0,'identifier collisions are not recorded decisions');
 const staffVisible=await loadCases(staff,conn(fixture,collisionOptions));
 assert.equal(staffVisible.filter(x=>x.id===original.id).length,1);
 assert.equal(findUniqueCase(staffVisible,original.id),null,'global collisions block even a single visible result');
 const newBatch=await loadCases(owner,conn(fixture,{importRows:[{...imports[0],match_id:53,row_id:43,batch_id:4}],decisionRows:[decision]}));
 const replacement=newBatch.find(x=>x.id===original.id);
 assert.equal(replacement.state,'stale','replacement batch may not inherit old verified decision');
 assert.notEqual(replacement.fingerprint,original.fingerprint);
 assert.equal(findUniqueCase(all,original.id),original);
 assert.match(routes,/findUniqueCase\(all,id\)/);
 assert.match(read('src/routes/tk2m-merge-plans.js'),/findUniqueCase\(all,caseId\)/);
 const sample=all[1];assert.equal(sample.id.length,64);assert.equal(sample.fingerprint.length,64);
 assert.equal(hash('abc'),hash('abc'));
 const shared={title:'Review Case',currentUser:owner,basePath:'',assetVersion:'qa',canManage:true,
  listing:[],totals:summarize(all),kinds:TYPES,kind:'all',view:'open',q:'',page:1,pages:1,listTotal:5,
  csrf:'e'.repeat(64),history:[],notice:''};
 const page=ejs.render(view,{...shared,selected:{...sample,lines:[]}});
 assert.ok(page.includes('Record your decision'));
 assert.ok(page.includes('QA Customer 1'));
 assert.ok(page.includes('QA Staff 5'));
 assert.ok(page.includes('Identity / Email'));
 assert.ok(routes.includes('m.account_number,m.id_number,m.email'))
 assert.ok(page.includes('source_hash'));
 assert.ok(page.includes('No customer records'));
 const queue=ejs.render(view,{...shared,selected:null,history:null,listing:all});
 assert.ok(queue.includes('Review queue')&&queue.includes('Historical source reconciliation'));
 const blockedQueue=ejs.render(view,{...shared,selected:null,history:null,listing:sameId});
 assert.match(blockedQueue,/Case identifier conflict/);
 assert.ok(!blockedQueue.includes('/data-review/case/'+original.id));
 const staffPage=ejs.render(view,{...shared,currentUser:staff,canManage:false,selected:{...sample,lines:[]}});
 assert.ok(!staffPage.includes('value="verified"')&&!staffPage.includes('value="keep_separate"'));
 console.log('TK2M_REVIEW_CENTRE_REGRESSION=PASS',{
  owner_cases:all.length,assigned_staff_cases:4,unassigned_staff_cases:0,
  mixed_staff_cases_hidden:true,login_allowlist:true,csrf:true,optimistic_lock:true});
})().catch(err=>{console.error(err);process.exitCode=1;});
