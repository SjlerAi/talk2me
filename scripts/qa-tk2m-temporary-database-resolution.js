'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const path=require('node:path');
const express=require('express');
const {PATH,CLOSE_AT,authorised,queue,inventory,createRouter}=require('../src/routes/temporary-database-resolution');
const {scopeFor,inspectPreservation}=require('../src/services/tk2m-resolution-preservation');
const {listArchiveEvidence}=require('../src/services/tk2m-archive-provenance');
const transfer=require('../src/services/temporary-johnny-reassignment');
const {reportGroup,listGroups,linkSignals,attachMasterSourceLinks}=require('../src/services/tk2m-individual-blocker-evidence');
const now=Date.parse('2026-12-12T14:00:00+02:00');
const owner={id:1,role:'owner',is_active:1,deleted_at:null};
const c=(n,state='pending',kind='duplicate_phone')=>({id:n.toString(16).padStart(64,'0'),kind,kindLabel:'Synthetic review',state,label:'Synthetic '+n,description:'Synthetic evidence',members:[{id:n,client_name:'Synthetic '+n}]});
function cases(){const a=Array.from({length:27},(_,i)=>c(i+1));a.push(c(28,'hold'),c(29,'needs_update'),c(30,'verified'),c(31,'keep_separate'),c(32,'stale'),c(32,'verified'));a.decisionsAvailable=true;return a;}
function transferData(){
 const row=(id,account_id,account_number,master_customer_key,customer_type='individual',assigned_staff_id=4)=>({id,client_name:'Synthetic '+id,account_id,account_number,master_account_number:account_number,master_customer_key,master_link_state:[11,12].includes(id)?'needs_conflict_review':'linked',customer_type,assigned_staff_id,cell_number:'27800000000',upgrade_date:'2027-03-01'});
 return {staff:[{id:4,full_name:'Johnny',is_active:1},{id:1,full_name:'Synthetic owner',is_active:1}],lines:[row(11,21,'QA-A','QA-group'),row(12,22,'QA-B','QA-group'),row(13,22,'QA-B','QA-group','business',1),row(14,23,'QA-C','QA-single')],accounts:[{id:21,account_number:'QA-A',assigned_staff_id:4},{id:22,account_number:'QA-B',assigned_staff_id:1},{id:23,account_number:'QA-C',assigned_staff_id:4}],assignments:[{id:41,client_id:11,account_number:'QA-A',assigned_staff_id:4},{id:42,client_id:12,account_number:'QA-B',assigned_staff_id:4},{id:43,client_id:13,account_number:'QA-B',assigned_staff_id:1}],claims:[{id:51,client_id:12}],fixed:[{id:61,account_id:22}],open:[{id:71,client_id:11}]};
}
const johnny={CLOSE_AT:transfer.CLOSE_AT,SOURCE:transfer.SOURCE,load:async()=>transferData(),groups:transfer.groups};
function fixtures(){let reads=0,ownerReads=0;const db={query:async(sql,args)=>{
 assert.match(sql,/^SELECT /);reads++;
 if(sql.includes('FROM staff_users WHERE id=')){ownerReads++;return [[{...owner,id:args[0]}]];}
 if(sql.includes('COUNT(DISTINCT id)'))return [[{n:4}]];
 if(sql.includes('AS ')||sql.includes('fixed_count'))return [[{line_count:4,accounts:1,fixed_count:0,tasks:4,upgrades:0}]];
 throw Error('Unexpected fixture query');
 }};
 return {db,counts:()=>({reads,ownerReads}),loadCases:async()=>cases(),loadGroups:async()=>[{ownership_disputed:true,can_reconcile:true},{ownership_incomplete:true,can_reconcile:false},{pending_claim_id:4,can_reconcile:true}],johnny};
}
test('only the two active owner identities within time window are admitted',()=>{
 assert.equal(authorised(owner,owner,now),true);
 assert.equal(authorised({id:9,role:'owner'},{...owner,id:9},now),true);
 for(const u of [{id:2,role:'owner'},{id:1,role:'manager'},{id:1,role:'staff'},null])assert.equal(authorised(u,owner,now),false);
 for(const r of [{...owner,is_active:0},{...owner,deleted_at:'2026-12-12'},{...owner,role:'manager'},null])assert.equal(authorised(owner,r,now),false);
 assert.equal(authorised(owner,owner,CLOSE_AT),false);
});
test('queue pages, filters, pending states, collision and review counts',()=>{
 const a=queue(cases(),{});
 assert.equal(a.total,32);assert.equal(a.open,30);assert.equal(a.reviewed,2);assert.equal(a.collisions,1);assert.equal(a.rows.length,25);
 assert.equal(queue(cases(),{page:99}).rows.length,5);
 assert.equal(queue(cases(),{state:'hold'}).filtered,1);
 assert.equal(queue(cases(),{state:'needs_update'}).filtered,1);
 assert.equal(queue(cases(),{state:'keep_separate'}).filtered,1);
 assert.equal(queue(cases(),{q:'Synthetic 31',state:'all'}).filtered,1);
 assert.equal(queue(cases(),{kind:'not-allowed',state:'not-allowed',page:-9}).kind,'all');
});
test('unavailable sources do not silently become zero',async()=>{
 const f=fixtures();const n=await inventory(f.db,f.loadGroups,johnny,now);
 assert.deepEqual(n.ownership,{total:3,ready:1,blocked:2,pending:1});
 assert.equal(n.archived.total,4);assert.equal(n.unavailable.fixed,0);assert.equal(n.johnny.lines,3);
 const missing=await inventory({query:async()=>[[{}]]},async()=>{throw Error('missing')},{load:async()=>{throw Error('missing')}},now);
 assert.deepEqual(missing,{ownership:null,archived:null,unavailable:null,johnny:null});
});
async function serve(t,{clock=()=>now,source=cases,active=true,metadataFailure=false,transferFailure=false,sourceLinkFailure=false,boundedResult={total_rows:501}}={}){
 const f=fixtures(),app=express();app.set('view engine','ejs');app.set('views',path.join(__dirname,'../views'));
 app.use('/public',express.static(path.join(__dirname,'../public')));
 app.use((req,res,next)=>{const role=req.get('x-test-role'),id=Number(req.get('x-test-id')||1);req.session={user:role?{id,role}:null};res.locals.basePath='';next();});
 const loadCases=async()=>source();
 const statements=[];
 const database={query:async(sql,args)=>{if(sql.includes('FROM staff_users WHERE id=')&&!active)return [[{...owner,is_active:0}]];return f.db.query(sql,args);},getConnection:async()=>({
  query:async(sql,args)=>{statements.push(sql);
   if(sql==='SET TRANSACTION ISOLATION LEVEL REPEATABLE READ'||sql==='START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')return [[]];
   if(sql.startsWith('SET STATEMENT max_statement_time=3 FOR SELECT c.id,c.client_name'))return [[{id:7,client_name:'Synthetic archived record',account_id:4,account_number:'QA',cell_number_normalised:'27800000007',is_active:0,lifecycle_status:'inactive',line_status:'active',active_assignments:0,audit_id:1,audit_action:'client_archived',audit_before:JSON.stringify({id:7,is_active:1,lifecycle_status:'client',account_id:4,account_number:'QA',cell_number_normalised:'27800000007'}),audit_after:JSON.stringify({is_active:0,lifecycle_status:'inactive'})}]];
   if(sql.startsWith('SET STATEMENT max_statement_time=2 FOR SELECT v.id client_id,v.master_service_key')){
    assert.deepEqual(args,[[11,12],201]);
    if(sourceLinkFailure)throw Error('synthetic private mapping failure');
    return [[{client_id:11,service_key:'qa:service/11',link_state:'needs_conflict_review',master_key:'QA-group',service_state:'needs_conflict_review'},{client_id:12,service_key:'qa:ambiguous-a',link_state:'needs_conflict_review',master_key:'QA-group',service_state:'needs_conflict_review'},{client_id:12,service_key:'qa:ambiguous-b',link_state:'needs_conflict_review',master_key:'QA-group',service_state:'needs_conflict_review'}]];
   }
   if(sql.endsWith('SELECT DATABASE() schema_name'))return [[{schema_name:'qa_metadata'}]];
   if(sql.includes('FROM information_schema.TABLES')){assert.equal(args[0],'qa_metadata');return [[{table_name:'clients',engine:'InnoDB'},{table_name:'client_assignments',engine:'InnoDB'}]];}
   if(sql.includes('FROM information_schema.KEY_COLUMN_USAGE')){assert.deepEqual(args.slice(0,2),['qa_metadata','qa_metadata']);return [[]];}
   if(sql.includes('FROM information_schema.COLUMNS')){assert.equal(args[0],'qa_metadata');return [[{table_name:'clients',column_name:'id',data_type:'bigint'},{table_name:'client_assignments',column_name:'client_id',data_type:'bigint'}]];}
   if(sql.includes('FROM information_schema.STATISTICS')){
    assert.equal(args[0],'qa_metadata');
    if(metadataFailure)throw Object.assign(Error('synthetic private SQL diagnostic must not appear'),{code:'ER_STATEMENT_TIMEOUT',errno:1969});
    return [[{table_name:'clients',column_name:'id'}]];
   }
   if(sql.includes(') bounded_reference')){assert.match(sql,/LIMIT 501\) bounded_reference$/);if(boundedResult instanceof Error)throw boundedResult;return [[boundedResult]];}
   if(sql.startsWith('SET STATEMENT max_statement_time=0.75 FOR SELECT'))return [[{reference_id:args[0][0],n:1}]];
   throw Error('Unexpected preservation query');
  },rollback:async()=>{statements.push('ROLLBACK');},release:()=>{statements.push('RELEASE');}
 })};
 const transferSource={...johnny,load:async conn=>{if(conn!==database){assert.equal(typeof conn.rollback,'function');if(transferFailure)throw Error('synthetic private transfer failure');}return transferData();}};
 app.use(createRouter({...f,johnny:transferSource,db:database,loadCases,requireAuth:(req,res,next)=>req.session.user?next():res.redirect('/login'),now:clock}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 const url='http://127.0.0.1:'+server.address().port+PATH;
 return {url,counts:f.counts,statements};
}
test('actual HTTP route protects data, rejects writes, escapes fields and renders correct links',async t=>{
 const {url,counts}=await serve(t,{source:()=>{const a=cases();a[0].label='<script>synthetic</script>';return a;}});
 const get=(role,id=1,qs='')=>fetch(url+qs,{redirect:'manual',headers:role?{'x-test-role':role,'x-test-id':String(id)}:{}});
 let r=await get(null);assert.equal(r.status,302);assert.equal(counts().reads,0);
 for(const [role,id] of [['staff',1],['manager',1],['owner',2]]){r=await get(role,id);assert.equal(r.status,403);}
 assert.equal(counts().reads,0);
 r=await get('owner',1,'?state=all');assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);assert.match(r.headers.get('x-robots-tag'),/noindex/);
 const html=await r.text();assert.match(html,/Database Resolution Centre/);assert.match(html,/Compare evidence and record decision/);assert.match(html,/Plan combination \(no merge\)/);assert.match(html,/no new bulk merge/i);assert.match(html,/&lt;script&gt;synthetic&lt;\/script&gt;/);assert.doesNotMatch(html,/<script>synthetic<\/script>/);assert.match(html,/\/backoffice\/monthly-import-management/);
 r=await get('owner',9,'?state=hold');assert.equal(r.status,200);
 const before=counts().reads;
 r=await fetch(url,{method:'POST',headers:{'x-test-role':'owner','x-test-id':'1'},redirect:'manual'});assert.equal(r.status,405);assert.equal(counts().reads,before);
 r=await fetch(url,{method:'DELETE',redirect:'manual'});assert.equal(r.status,405);assert.equal(counts().reads,before);
});
test('owner preservation evidence admits only canonical non-colliding cases and uses read-only transaction',async t=>{
 const {url,statements}=await serve(t);
 const suffix='/evidence/'+c(1).id;
 const get=(role,part=suffix,id=1)=>fetch(url+part,{redirect:'manual',headers:role?{'x-test-role':role,'x-test-id':String(id)}:{}});
 assert.equal((await get(null)).status,302);
 assert.equal((await get('staff')).status,403);
 assert.equal((await get('manager')).status,403);
 assert.equal((await get('owner',suffix,2)).status,403);
 assert.equal(statements.length,0);
 const r=await get('owner');assert.equal(r.status,200);
 assert.match(r.headers.get('cache-control'),/no-store/);
 const html=await r.text();assert.match(html,/Contract and relationship preservation evidence/);assert.match(html,/Execution remains blocked/);assert.match(html,/unindexed/);assert.match(html,/clients · id/);
 assert.ok(statements.includes('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY'));
 assert.deepEqual(statements.slice(-2),['ROLLBACK','RELEASE']);
 const before=statements.length;
 assert.equal((await fetch(url+suffix,{method:'POST',headers:{'x-test-role':'owner'}})).status,405);
 assert.equal(statements.length,before);
 assert.equal((await get('owner','/evidence/'+c(32).id)).status,404);
 assert.deepEqual(statements.slice(-2),['ROLLBACK','RELEASE']);
 assert.equal((await get('owner','/evidence/not-a-case')).status,404);
 const expired=await serve(t,{clock:()=>CLOSE_AT});
 assert.equal((await fetch(expired.url+suffix,{headers:{'x-test-role':'owner'}})).status,410);
 assert.equal(expired.statements.length,0);
});
test('bounded evidence labels complete counts and fails closed on invalid or interrupted scans',async t=>{
 const source=()=>{const a=cases();a[0].members.push({id:100,client_name:'Synthetic second member'});return a;};
 const valid=await serve(t,{source,boundedResult:{total_rows:2,c0:1,c1:1}});
 let r=await fetch(valid.url+'/evidence/'+c(1).id,{headers:{'x-test-role':'owner'}});
 assert.equal(r.status,200);let html=await r.text();
 assert.match(html,/bounded complete scan/);assert.match(html,/Execution remains blocked/);
 for(const result of [{total_rows:501,c0:1,c1:1},{total_rows:2,c0:null,c1:1},{total_rows:2,c0:2,c1:2},Error('private synthetic database error')]){
  const rejected=await serve(t,{source,boundedResult:result});
  r=await fetch(rejected.url+'/evidence/'+c(1).id,{headers:{'x-test-role':'owner'}});
  assert.equal(r.status,200);html=await r.text();
  assert.doesNotMatch(html,/bounded complete scan|private synthetic database error/);
  assert.match(html,/unindexed — exceeds bounded scan limit|unavailable — manual inspection/);
  assert.match(html,/Execution remains blocked/);
  assert.deepEqual(rejected.statements.slice(-2),['ROLLBACK','RELEASE']);
 }
});
test('metadata discovery failure names safe stage and refuses any count or execution approval',async t=>{
 const {url,statements}=await serve(t,{metadataFailure:true});
 const r=await fetch(url+'/evidence/'+c(1).id,{headers:{'x-test-role':'owner'}});
 assert.equal(r.status,409);
 const html=await r.text();
 assert.match(html,/Relationship inventory unavailable at reference indexes/);
 assert.match(html,/bounded metadata query did not finish/);
 assert.doesNotMatch(html,/synthetic private SQL diagnostic|ER_STATEMENT_TIMEOUT/);
 assert.doesNotMatch(html,/Direct reference columns checked/);
 assert.ok(!statements.some(sql=>sql.startsWith('SET STATEMENT max_statement_time=0.75 FOR SELECT')));
 assert.deepEqual(statements.slice(-2),['ROLLBACK','RELEASE']);
});
test('archive provenance route is read-only, owner-only and renders evidence without audit JSON',async t=>{
 const {url,statements}=await serve(t);
 const endpoint=url+'/archive-evidence';
 const get=role=>fetch(endpoint,{redirect:'manual',headers:role?{'x-test-role':role}:{}});
 assert.equal((await get(null)).status,302);
 assert.equal((await get('staff')).status,403);assert.equal((await get('manager')).status,403);
 assert.equal(statements.length,0);
 const r=await get('owner');assert.equal(r.status,200);const html=await r.text();
 assert.match(html,/Archived record provenance/);assert.match(html,/Synthetic archived record/);assert.match(html,/Documented legacy archive/);
 assert.doesNotMatch(html,/27800000007|audit_before|audit_after/);
 assert.deepEqual(statements.slice(-2),['ROLLBACK','RELEASE']);
 const before=statements.length;
 assert.equal((await fetch(endpoint,{method:'POST',headers:{'x-test-role':'owner'}})).status,405);
 assert.equal(statements.length,before);
 const expired=await serve(t,{clock:()=>CLOSE_AT});
 assert.equal((await fetch(expired.url+'/archive-evidence',{headers:{'x-test-role':'owner'}})).status,410);
 assert.equal(expired.statements.length,0);
});
test('blocked group evidence exactly preserves canonical transfer guards and does not expose source phone numbers',()=>{
 const data=transferData(),groups=transfer.groups(data),list=listGroups(groups,1);
 assert.equal(groups.length,2);assert.equal(list.total,1);assert.equal(list.lines,2);
 const g=reportGroup(groups,11,data.staff,transfer.SOURCE);
 assert.equal(g.eligible,false);assert.equal(g.executionAllowed,false);
 assert.deepEqual(g.reasons,groups.find(x=>x.id===11).reasons);
 assert.ok(g.reasons.includes('Conflicting account links'));
 assert.ok(g.reasons.includes('Mixed or unclassified account'));
 assert.ok(g.reasons.includes('Other staff ownership on linked lines'));
 assert.ok(g.reasons.includes('Linked fixed service'));
 assert.ok(g.reasons.includes('Open upgrade worklist'));
 assert.equal(g.rows.length,3);assert.equal(g.rows.filter(r=>r.sourceIndividual).length,2);
 assert.deepEqual(g.accountIds,[21,22]);assert.deepEqual(g.accountNumbers,['QA-A','QA-B']);
 assert.equal(g.signals.category,'both');assert.equal(g.signals.flagged,2);assert.equal(list.breakdown.both.groups,1);assert.equal(list.breakdown.both.lines,2);
 assert.equal(g.assignments.length,3);assert.equal(g.claims.length,1);assert.equal(g.fixed.length,1);assert.equal(g.work.length,1);
 assert.doesNotMatch(JSON.stringify(g),/27800000000|2027-03-01/);
 assert.equal(reportGroup(groups,999,data.staff,transfer.SOURCE),null);
 assert.equal(reportGroup([...groups,groups[0]],11,data.staff,transfer.SOURCE),null);
 const huge={...groups[0],rows:Array.from({length:201},()=>({id:11}))};
 assert.deepEqual(reportGroup([huge],huge.id,data.staff,transfer.SOURCE),{limited:true});
});
test('blocker categories describe canonical signals without overriding eligibility',()=>{
 const mk=(id,number,key,state)=>({id,account_id:21,account_number:number,master_account_number:number,master_customer_key:key,master_link_state:state,customer_type:'individual',assigned_staff_id:4});
 const row=mk(1,'QA-A','QA-master','needs_conflict_review');
 const sourceOnly={id:1,rows:[row],accounts:[{id:21,account_number:'QA-A'}],lines:[{}],reasons:['Conflicting account links'],eligible:false};
 const distinct={...sourceOnly,id:2,rows:[{...row,master_account_number:'QA-B',master_link_state:'linked'}]};
 const both={...sourceOnly,id:3,rows:[{...row,master_account_number:'QA-B'}]};
 const unclear={...sourceOnly,id:4,rows:[{...row,master_link_state:'linked'}]};
 const other={...sourceOnly,id:5,reasons:['Linked fixed service']};
 const eligible={...sourceOnly,id:6,eligible:true,reasons:[]};
 assert.deepEqual([sourceOnly,distinct,both,unclear,other].map(g=>linkSignals(g).category),['source_only','identity_only','both','unclear','other']);
 const all=[sourceOnly,distinct,both,unclear,other,eligible];
 const list=listGroups(all,1);
 assert.equal(list.total,5);assert.equal(list.lines,5);
 assert.equal(Object.values(list.breakdown).reduce((n,b)=>n+b.groups,0),5);
 assert.deepEqual(listGroups(all,1,'source_only').rows.map(r=>r.id),[1]);
 assert.equal(listGroups(all,1,['source_only']).category,'all');
 assert.equal(listGroups(all,1,'not-a-category').category,'all');
 assert.equal(listGroups([other],9,'source_only').filteredTotal,0);
 assert.equal(listGroups([other],9,'source_only').page,1);
 assert.equal(listGroups(Array.from({length:26},(_,i)=>({...sourceOnly,id:i+1})),2,'source_only').rows.length,1);
 assert.equal(sourceOnly.eligible,false);
});
test('master-service navigation only accepts one exact current source association',async()=>{
 const data=transferData(),groups=transfer.groups(data);
 const make=()=>reportGroup(groups,11,data.staff,transfer.SOURCE);
 const row=(client_id,service_key,changes={})=>({client_id,service_key,link_state:'needs_conflict_review',master_key:'QA-group',service_state:'needs_conflict_review',...changes});
 const query=async(sql,args)=>{assert.match(sql,/^SET STATEMENT max_statement_time=2 FOR SELECT /);assert.match(sql,/JOIN crm_master_active a ON a.singleton=1/);assert.match(sql,/src.source_type='client' AND src.source_id=v.id/);assert.deepEqual(args,[[11,12],201]);return [[row(11,'qa:service/11'),row(12,'qa:wrong',{service_state:'linked'})]];};
 let g=await attachMasterSourceLinks({query},make());
 assert.equal(g.rows[0].masterSourcePath,'/master-register/service/qa%3Aservice%2F11#resolve-account');
 assert.equal(g.rows[0].masterSourceStatus,'verified_current_link');
 assert.equal(g.rows[1].masterSourceStatus,'unavailable');assert.ok(!g.rows[1].masterSourcePath);
 assert.equal(g.executionAllowed,false);assert.equal(g.eligible,false);
 for(const rows of [[row(11,'qa:a'),row(11,'qa:a')],[row(11,'qa:a',{master_key:'other'})],[row(11,'qa:a',{link_state:'linked'})],[row(11,' '+ 'qa:a')],[row(11,'a'.repeat(101))],Array.from({length:201},()=>row(11,'qa:a'))]){
  g=await attachMasterSourceLinks({query:async()=>[rows]},make());
  assert.equal(g.rows[0].masterSourceStatus,'unavailable');assert.ok(!g.rows[0].masterSourcePath);
 }
 g=await attachMasterSourceLinks({query:async()=>{throw Error('private SQL failure');}},make());
 assert.equal(g.rows[0].masterSourceStatus,'unavailable');assert.ok(!g.rows[0].masterSourcePath);
 assert.equal(await attachMasterSourceLinks({query:async()=>{throw Error('must not query');}},null),null);
});
test('individual allocation evidence uses canonical read-only snapshot and refuses unauthorized or unknown groups',async t=>{
 const {url,statements}=await serve(t);
 const get=(role,suffix='/individual-evidence',id=1)=>fetch(url+suffix,{redirect:'manual',headers:role?{'x-test-role':role,'x-test-id':String(id)}:{}});
 assert.equal((await get(null)).status,302);assert.equal((await get('staff')).status,403);assert.equal((await get('manager')).status,403);assert.equal((await get('owner','/individual-evidence',2)).status,403);assert.equal(statements.length,0);
 let r=await get('owner');assert.equal(r.status,200);let html=await r.text();
 assert.match(html,/Blocked account groups/);assert.match(html,/Why the groups are blocked/);assert.match(html,/Different references and master relationship flag/);assert.match(html,/Inspect blocked group/);assert.match(html,/individual-evidence\/11/);assert.doesNotMatch(html,/individual-evidence\/14/);
 assert.deepEqual(statements.slice(-4),['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ','START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY','ROLLBACK','RELEASE']);
 r=await get('owner','/individual-evidence?category=source_only');assert.equal(r.status,200);html=await r.text();assert.match(html,/No blocked groups match this evidence category/);assert.doesNotMatch(html,/Inspect blocked group/);
 r=await get('owner','/individual-evidence/11',9);assert.equal(r.status,200);html=await r.text();
 assert.match(r.headers.get('cache-control'),/no-store/);
 assert.match(html,/Transfer remains blocked/);assert.match(html,/Connected customer records/);assert.match(html,/customers\/11\/360/);assert.match(html,/customers\/12\/details/);assert.match(html,/Other staff ownership on linked lines/);
 assert.doesNotMatch(html,/27800000000|2027-03-01/);
 assert.match(html,/master-register\/service\/qa%3Aservice%2F11#resolve-account/);
 assert.match(html,/grouped-upgrade-accounts\/master-review/);
 assert.doesNotMatch(html,/qa:ambiguous|qa%3Aambiguous/);
 assert.deepEqual(statements.slice(-5,-3),['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ','START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY']);
 assert.match(statements.at(-3),/^SET STATEMENT max_statement_time=2 FOR SELECT /);
 assert.deepEqual(statements.slice(-2),['ROLLBACK','RELEASE']);
 assert.equal((await get('owner','/individual-evidence/999')).status,404);
 assert.equal((await get('owner','/individual-evidence/not-a-group')).status,404);
 const before=statements.length;
 for(const suffix of ['/individual-evidence','/individual-evidence/11'])assert.equal((await fetch(url+suffix,{method:'POST',headers:{'x-test-role':'owner'}})).status,405);
 assert.equal(statements.length,before);
 const linkFailure=await serve(t,{sourceLinkFailure:true});
 r=await fetch(linkFailure.url+'/individual-evidence/11',{headers:{'x-test-role':'owner'}});assert.equal(r.status,200);html=await r.text();assert.match(html,/No unique current source association could be verified/);assert.doesNotMatch(html,/synthetic private mapping failure|Inspect exact Master Service conflict/);
 const failure=await serve(t,{transferFailure:true});r=await fetch(failure.url+'/individual-evidence/11',{headers:{'x-test-role':'owner'}});assert.equal(r.status,503);html=await r.text();assert.match(html,/Allocation evidence unavailable/);assert.doesNotMatch(html,/synthetic private transfer failure/);
 assert.deepEqual(failure.statements.slice(-2),['ROLLBACK','RELEASE']);
 const expired=await serve(t,{clock:()=>CLOSE_AT});assert.equal((await fetch(expired.url+'/individual-evidence',{headers:{'x-test-role':'owner'}})).status,410);assert.equal(expired.statements.length,0);
});
test('expired and inactive sessions never load case data',async t=>{
 const old=await serve(t,{clock:()=>CLOSE_AT});
 let r=await fetch(old.url,{headers:{'x-test-role':'owner'},redirect:'manual'});assert.equal(r.status,410);assert.equal(old.counts().reads,0);
 const inactive=await serve(t,{active:false});r=await fetch(inactive.url,{headers:{'x-test-role':'owner'},redirect:'manual'});assert.equal(r.status,403);assert.equal(inactive.counts().reads,0);
});
// Measure the rendered page with the actual shared stylesheet, not only the
// declared component palette. The former test could pass with dark-on-dark text.
async function assertReadableResolution(page,width,colorScheme,minSurfaces=11){
 const result=await page.evaluate(()=>{
  const css=el=>getComputedStyle(el);
  const rgb=value=>(value.match(/[\d.]+/g)||[]).map(Number);
  const luminance=([r,g,b])=>[r,g,b].map(v=>v/255).map(v=>v<=0.04045?v/12.92:Math.pow((v+0.055)/1.055,2.4)).reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0);
  const surface=el=>{for(let p=el;p;p=p.parentElement){const c=rgb(css(p).backgroundColor);if(c.length===3||c[3]===1)return c.slice(0,3);if(c.length===4&&c[3]!==0)throw Error('Unexpected translucent resolution surface');}return [255,255,255];};
  const nodes=new Set([...document.querySelectorAll('input,select')]);
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()){const n=walker.currentNode,p=n.parentElement;if(n.textContent.trim()&&p&&p.getClientRects().length&&css(p).visibility==='visible'&&!p.closest('script,style,option'))nodes.add(p);}
  const failures=[];
  for(const el of nodes){const fg=rgb(css(el).color),bg=surface(el),l1=luminance(fg),l2=luminance(bg),ratio=(Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05);if(!Number.isFinite(ratio)||ratio<4.5)failures.push({tag:el.tagName,classes:el.className,color:css(el).color,background:bg,ratio});}
  return {shared:!!document.querySelector('link[data-tk2m-blue-refresh]')?.sheet,scheme:css(document.documentElement).colorScheme,workspace:css(document.body).backgroundColor,surfaces:[...document.querySelectorAll('.card,.queue,.row,input,select')].map(el=>css(el).backgroundColor),checked:nodes.size,failures};
 });
 const context=width+'px / '+colorScheme;
 assert.equal(result.shared,true,'actual shared theme not loaded '+context);
 assert.equal(result.scheme,'light','approved light scheme '+context);
 assert.equal(result.workspace,'rgb(243, 248, 253)','approved light workspace '+context);
 assert.ok(result.surfaces.length>=minSurfaces&&result.surfaces.every(c=>c==='rgb(255, 255, 255)'),'all cards, rows and controls must remain white '+context);
 assert.ok(result.checked>20,'insufficient visible text contrast coverage '+context);
 assert.deepEqual(result.failures,[],'text contrast below 4.5:1 '+context);
}
test('responsive actual template in Chromium when browser test is requested',{skip:!process.env.QA_PLAYWRIGHT||!process.env.QA_CHROME},async t=>{
 const {chromium}=require(process.env.QA_PLAYWRIGHT);const {url}=await serve(t);
 const browser=await chromium.launch({executablePath:process.env.QA_CHROME,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 for(const width of [320,390,768,1280])for(const colorScheme of ['light','dark']){
  const page=await browser.newPage({viewport:{width,height:900},colorScheme,extraHTTPHeaders:{'x-test-role':'owner','x-test-id':'1'}});
  try{
   await page.goto(url,{waitUntil:'load'});
   await assertReadableResolution(page,width,colorScheme);
   assert.equal(await page.getByRole('heading',{name:'Database Resolution Centre',exact:true}).count(),1);
   assert.ok(await page.getByRole('link',{name:'Compare evidence and record decision'}).count()>0);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'horizontal overflow '+width+' '+colorScheme);
   await page.getByLabel('Status',{exact:true}).selectOption('hold');
   await page.getByRole('button',{name:'Filter cases'}).click();
   await page.waitForURL(/state=hold/);
   assert.equal(await page.getByRole('link',{name:'Compare evidence and record decision'}).count(),1);
   await page.getByRole('link',{name:'Inspect preservation evidence'}).first().click();
   await page.waitForURL(/\/evidence\//);
   assert.equal(await page.getByRole('heading',{name:'Contract and relationship preservation evidence'}).count(),1);
   assert.ok(await page.getByText('Execution remains blocked.',{exact:false}).count()>0);
   await assertReadableResolution(page,width,colorScheme,8);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'evidence horizontal overflow '+width+' '+colorScheme);
   await page.goto(url,{waitUntil:'load'});
   await page.getByRole('link',{name:'Investigate blocked groups'}).click();
   await page.waitForURL(/\/individual-evidence$/);
   await assertReadableResolution(page,width,colorScheme,4);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'individual group list horizontal overflow '+width);
   await page.getByRole('link',{name:/Different references and master relationship flag/}).click();
   await page.waitForURL(/category=both/);
   assert.equal(await page.locator('a[aria-current="page"]').count(),1);
   assert.match(await page.locator('a[aria-current="page"]').textContent(),/Different references and master relationship flag/);
   await page.getByRole('link',{name:'Inspect blocked group'}).click();
   await page.waitForURL(/\/individual-evidence\/11$/);
   assert.equal(await page.getByRole('heading',{name:'Connected customer records'}).count(),1);
   assert.equal(await page.getByRole('link',{name:'Open Customer 360'}).count(),3);
   assert.equal(await page.getByRole('link',{name:'Inspect exact Master Service conflict'}).getAttribute('href'),'/master-register/service/qa%3Aservice%2F11#resolve-account');
   assert.equal(await page.getByRole('link',{name:'Open existing master conflict queue'}).count(),1);
   assert.ok(await page.getByText('Transfer remains blocked.',{exact:true}).count()>0);
   await assertReadableResolution(page,width,colorScheme,10);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'individual evidence horizontal overflow '+width+' '+colorScheme);
  }finally{await page.close();}
 }
});

test('actual isolated MariaDB inventory handles unavailable staff without a reserved SQL alias',{skip:!process.env.QA_DB_PORT},async()=>{
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||''))throw Error('Disposable CI MariaDB only');
 const mysql=require('mysql2/promise'),database='tk2m_resolution_inventory_qa';
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD};
 const admin=await mysql.createConnection(cfg);
 let db;
 try{
  await admin.query('CREATE DATABASE '+database);
  db=mysql.createPool({...cfg,database,connectionLimit:2});
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,database);assert.match(identity.version,/MariaDB/i);
  for(const sql of [
   'CREATE TABLE staff_users(id BIGINT PRIMARY KEY,is_active INT,deleted_at DATETIME NULL)',
   'CREATE TABLE clients(id BIGINT PRIMARY KEY,is_active INT,lifecycle_status VARCHAR(30))',
   'CREATE VIEW crm_v_master_clients AS SELECT id,is_active,lifecycle_status FROM clients',
   'CREATE TABLE client_assignments(id BIGINT PRIMARY KEY,client_id BIGINT,assigned_staff_id BIGINT NULL,is_active INT)',
   'CREATE TABLE customer_accounts(id BIGINT PRIMARY KEY,assigned_staff_id BIGINT NULL,account_status VARCHAR(30))',
   'CREATE TABLE fixed_accounts LIKE customer_accounts',
   'CREATE TABLE staff_tasks(id BIGINT PRIMARY KEY,assigned_to BIGINT NULL,status VARCHAR(30))',
   'CREATE TABLE tk2m_upgrade_worklists(id BIGINT PRIMARY KEY,recipient_staff_id BIGINT)',
   'CREATE TABLE tk2m_upgrade_worklist_items(id BIGINT PRIMARY KEY,worklist_id BIGINT,status VARCHAR(30))',
   "INSERT INTO staff_users VALUES(1,1,NULL),(2,0,NULL),(3,1,'2026-12-01 00:00:00')",
   "INSERT INTO clients VALUES(1,1,'client'),(2,1,'client'),(3,1,'client'),(4,0,'archived'),(5,1,'client'),(6,1,'client'),(7,1,'client')",
   'INSERT INTO client_assignments VALUES(1,1,2,1),(2,2,3,1),(3,3,999,1),(4,4,2,1),(5,5,1,1),(6,6,2,0),(7,7,NULL,1)',
   "INSERT INTO customer_accounts VALUES(1,2,'active'),(2,3,'provisional'),(3,2,'inactive'),(4,1,'active'),(5,NULL,'active')",
   "INSERT INTO fixed_accounts VALUES(1,2,'active'),(2,2,'cancelled'),(3,1,'active')",
   "INSERT INTO staff_tasks VALUES(1,2,'unread'),(2,3,'seen'),(3,999,'in_progress'),(4,2,'completed'),(5,1,'unread'),(6,NULL,'unread')",
   'INSERT INTO tk2m_upgrade_worklists VALUES(1,2),(2,1),(3,999)',
   "INSERT INTO tk2m_upgrade_worklist_items VALUES(1,1,'pending'),(2,1,'upgraded'),(3,2,'pending'),(4,3,'declined'),(5,3,'pending')"
  ])await db.query(sql);
  const result=await inventory(db,async()=>[],johnny,now);
  assert.deepEqual(result.unavailable,{lines:3,accounts:2,fixed:1,tasks:3,upgrades:2});
  assert.deepEqual(result.archived,{total:1});
  await db.query('ALTER TABLE client_assignments ADD KEY(client_id)');
  await db.query('CREATE TABLE qa_declared_link(id BIGINT PRIMARY KEY,subject BIGINT NOT NULL,FOREIGN KEY(subject) REFERENCES clients(id)) ENGINE=InnoDB');
  await db.query('CREATE TABLE qa_unindexed_link(id BIGINT PRIMARY KEY,related_client_id BIGINT) ENGINE=InnoDB');
  await db.query('CREATE TABLE qa_text_link(id BIGINT PRIMARY KEY,source_client_id VARCHAR(20),KEY(source_client_id)) ENGINE=InnoDB');
  await db.query('INSERT INTO qa_declared_link VALUES(1,1),(2,1),(3,2),(4,3)');
  await db.query('INSERT INTO qa_unindexed_link VALUES(1,1),(2,1),(3,2),(4,3),(5,NULL)');
  await db.query('CREATE TABLE qa_unindexed_text(id BIGINT PRIMARY KEY,source_client_id VARCHAR(20)) ENGINE=InnoDB');
  await db.query("INSERT INTO qa_unindexed_text VALUES(1,'1'),(2,'2'),(3,'01'),(4,NULL)");
  await db.query('CREATE TABLE qa_unindexed_empty(id BIGINT PRIMARY KEY,client_id BIGINT) ENGINE=InnoDB');
  await db.query('CREATE TABLE qa_unindexed_boundary(id BIGINT PRIMARY KEY,client_id BIGINT) ENGINE=InnoDB');
  await db.query('CREATE TABLE qa_unindexed_oversize(id BIGINT PRIMARY KEY,client_id BIGINT) ENGINE=InnoDB');
  const boundaryRows=Array.from({length:500},(_,i)=>[i+1,i===499?2:1]);
  await db.query('INSERT INTO qa_unindexed_boundary VALUES ?',[boundaryRows]);
  await db.query('INSERT INTO qa_unindexed_oversize VALUES ?',[[...boundaryRows,[501,2]]]);
  await db.query("INSERT INTO qa_text_link VALUES(1,'1'),(2,'2'),(3,'3')");
  // Match the hosted schema's table scale in the disposable fixture. These
  // unrelated tables must not become customer relationship candidates.
  for(let i=0;i<132;i++)await db.query('CREATE TABLE qa_schema_noise_'+i+'(id BIGINT PRIMARY KEY,sample_label VARCHAR(50),sample_count INT,sample_date DATE,sample_status INT,KEY(sample_count)) ENGINE=InnoDB');
  const [[tableInventory]]=await db.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  assert.ok(Number(tableInventory.n)>=140,'production-sized isolated metadata fixture');
  const item={kind:'duplicate_phone',fingerprint:'a'.repeat(64),members:[{id:1,account_id:1,next_upgrade_date:'2027-01-01'},{id:2,account_id:1,next_upgrade_date:'2027-02-01'}]};
  assert.deepEqual(scopeFor(item),{clients:[1,2],accounts:[1],contractSignatures:2,unlinked:0,sourceHash:item.fingerprint});
  assert.throws(()=>scopeFor({...item,collision:true}));
  assert.throws(()=>scopeFor({...item,members:[item.members[0],item.members[0]]}));
  const conn=await db.getConnection();
  try{
   await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
   const proof=await inspectPreservation(conn,item);
   const ref=(table,column)=>proof.references.find(x=>x.table===table&&x.column===column);
   assert.equal(proof.executionAllowed,false);assert.equal(proof.truncated,false);
   assert.ok(proof.references.every(r=>!r.table.startsWith('qa_schema_noise_')));
   assert.deepEqual(ref('clients','id').counts,[{id:1,count:1},{id:2,count:1}]);
   assert.deepEqual(ref('client_assignments','client_id').counts,[{id:1,count:1},{id:2,count:1}]);
   assert.deepEqual(ref('qa_declared_link','subject').counts,[{id:1,count:2},{id:2,count:1}]);
   assert.equal(ref('qa_declared_link','subject').basis,'declared reference');
   assert.deepEqual(ref('qa_text_link','source_client_id').counts,[{id:1,count:1},{id:2,count:1}]);
   assert.equal(ref('qa_unindexed_link','related_client_id').status,'counted');
   assert.equal(ref('qa_unindexed_link','related_client_id').method,'bounded complete scan');
   assert.deepEqual(ref('qa_unindexed_link','related_client_id').counts,[{id:1,count:2},{id:2,count:1}]);
   assert.deepEqual(ref('qa_unindexed_text','source_client_id').counts,[{id:1,count:1},{id:2,count:1}]);
   assert.equal(ref('qa_unindexed_empty','client_id').status,'counted');
   assert.deepEqual(ref('qa_unindexed_empty','client_id').counts,[]);
   assert.equal(ref('qa_unindexed_boundary','client_id').status,'counted');
   assert.deepEqual(ref('qa_unindexed_boundary','client_id').counts,[{id:1,count:499},{id:2,count:1}]);
   assert.equal(ref('qa_unindexed_oversize','client_id').status,'unindexed — exceeds bounded scan limit');
   assert.deepEqual(ref('qa_unindexed_oversize','client_id').counts,[]);
   assert.equal(ref('qa_unindexed_oversize','client_id').method,undefined);
   assert.ok(proof.outstanding>0);
   assert.match(proof.limitation,/not an execution approval/);
   await assert.rejects(conn.query('UPDATE clients SET is_active=0 WHERE id=1'));
  }finally{try{await conn.rollback();}finally{conn.release();}}
  const [[unchanged]]=await db.query('SELECT is_active FROM clients WHERE id=1');assert.equal(unchanged.is_active,1);
  console.log('TK2M_READ_ONLY_CASE_PRESERVATION_MARIADB_PASS');
  await db.query('ALTER TABLE clients ADD COLUMN client_name VARCHAR(100),ADD COLUMN account_id BIGINT,ADD COLUMN account_number VARCHAR(40),ADD COLUMN cell_number_normalised VARCHAR(20),ADD COLUMN line_status VARCHAR(20),ADD COLUMN cancellation_date DATE');
  await db.query("UPDATE clients SET client_name='Synthetic archived record',account_id=1,account_number='QA',cell_number_normalised='27800000004',line_status='active',lifecycle_status='inactive' WHERE id=4");
  await db.query('UPDATE client_assignments SET is_active=0 WHERE client_id=4');
  await db.query('CREATE TABLE audit_log(id BIGINT PRIMARY KEY,entity_type VARCHAR(30),entity_id BIGINT,action_type VARCHAR(50),before_json LONGTEXT,after_json LONGTEXT,KEY(entity_type,entity_id,id)) ENGINE=InnoDB');
  await db.query("INSERT INTO audit_log VALUES(1,'clients',4,'client_archived',?,?)",[JSON.stringify({id:4,is_active:1,lifecycle_status:'client',account_id:1,account_number:'QA',cell_number_normalised:'27800000004'}),JSON.stringify({is_active:0,lifecycle_status:'inactive'})]);
  const archive=await listArchiveEvidence(db);
  assert.equal(archive.total,1);assert.equal(archive.counts.legacy,1);assert.equal(archive.rows[0].customerLabel,'Synthetic archived record');assert.equal(archive.rows[0].restoreAllowed,false);
  assert.ok(!Object.hasOwn(archive.rows[0],'audit_before'));
  const [[inactive]]=await db.query('SELECT is_active FROM clients WHERE id=4');assert.equal(inactive.is_active,0);
  console.log('TK2M_READ_ONLY_ARCHIVE_PROVENANCE_MARIADB_PASS');
  await db.query('ALTER TABLE clients ADD COLUMN master_service_key VARCHAR(100),ADD COLUMN master_link_state VARCHAR(40),ADD COLUMN master_customer_key VARCHAR(100)');
  await db.query("UPDATE clients SET master_service_key='qa:source-one',master_link_state='needs_conflict_review',master_customer_key='qa-master' WHERE id=1");
  await db.query("UPDATE clients SET master_service_key='qa:source-two',master_link_state='needs_conflict_review',master_customer_key='qa-master' WHERE id=2");
  await db.query('CREATE OR REPLACE VIEW crm_v_master_clients AS SELECT id,is_active,lifecycle_status,master_service_key,master_link_state,master_customer_key FROM clients');
  await db.query('CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id BIGINT)');
  await db.query('CREATE TABLE crm_master_services(run_id BIGINT,service_key VARCHAR(100),link_state VARCHAR(40),PRIMARY KEY(run_id,service_key))');
  await db.query('CREATE TABLE crm_master_service_sources(run_id BIGINT,service_key VARCHAR(100),source_type VARCHAR(30),source_id BIGINT,PRIMARY KEY(run_id,service_key,source_type,source_id))');
  await db.query('INSERT INTO crm_master_active VALUES(1,2)');
  await db.query("INSERT INTO crm_master_services VALUES(1,'qa:source-two','needs_conflict_review'),(2,'qa:source-one','needs_conflict_review'),(2,'qa:source-two','needs_conflict_review')");
  await db.query("INSERT INTO crm_master_service_sources VALUES(1,'qa:source-two','client',2),(2,'qa:source-one','client',1),(2,'qa:source-two','client',3)");
  const linkConn=await db.getConnection();
  try{
   await linkConn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
   await linkConn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
   const report={executionAllowed:false,rows:[{id:1,linkState:'needs_conflict_review',masterKey:'qa-master'},{id:2,linkState:'needs_conflict_review',masterKey:'qa-master'}]};
   await attachMasterSourceLinks(linkConn,report);
   assert.equal(report.rows[0].masterSourcePath,'/master-register/service/qa%3Asource-one#resolve-account');
   assert.equal(report.rows[1].masterSourceStatus,'unavailable');assert.ok(!report.rows[1].masterSourcePath);
   assert.equal(report.executionAllowed,false);
   await assert.rejects(linkConn.query('UPDATE crm_master_active SET run_id=1 WHERE singleton=1'));
  }finally{try{await linkConn.rollback();}finally{linkConn.release();}}
  console.log('TK2M_READ_ONLY_EXACT_MASTER_SOURCE_LINK_MARIADB_PASS');
 }finally{if(db)await db.end();await admin.end();}
});
