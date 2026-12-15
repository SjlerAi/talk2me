'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),express=require('express'),ejs=require('ejs');
const svc=require('../src/services/tk2m-customer-package-allocation');
const {PATH,createRouter}=require('../src/routes/tk2m-customer-package-allocation');
const owner={id:1,role:'owner'},staff=[{id:1,full_name:'Gerda',role:'owner',is_active:1,deleted_at:null},{id:4,full_name:'Synthetic staff',role:'staff',is_active:1,deleted_at:null},{id:5,full_name:'Second staff',role:'staff',is_active:1,deleted_at:null},{id:9,full_name:'Stephan Le Roux',role:'owner',is_active:1,deleted_at:null}];
const makeId=prefix=>{for(let i=0;i<10;i++){const s=prefix+i;if(svc.identity(s))return s;}throw Error('bad synthetic prefix');};
const personal=makeId('900101000008'),different=makeId('900102000008');
const row=(id,a,package_name,extra={})=>({id,account_id:a,account_number:'QA-'+a,master_account_number:'QA-'+a,master_customer_key:'qa-'+a,master_link_state:'linked',client_name:'Synthetic A',id_number:personal,customer_type:'individual',lifecycle_status:'client',line_status:'active',package_name,cell_number:'QA-phone-'+id,...extra});
const account=(id,assigned_staff_id=1)=>({id,account_number:'QA-'+id,account_number_normalised:'QA-'+id,account_status:'active',assigned_staff_id});
function fixture(){
 const rows=[row(11,21,'Basic'),row(12,21,'Premium'),row(13,22,'Other'),row(14,23,'Premium'),row(15,24,'Basic',{id_number:different,client_name:'Synthetic A'})];
 const accounts=[account(21),account(22),account(23,5),account(24)];
 const assignments=rows.map((r,i)=>({id:100+i,client_id:r.id,account_number:r.account_number,assigned_staff_id:r.id===14?5:1,updated_at:'2026-12-01'}));
 return {staff,rows,completeRows:rows,accounts,assignments,fixed:[],claims:[],open:[],cohort:{ids:rows.map(r=>r.id),groupCount:accounts.length},externalLinks:[]};
}
test('permanent portfolio counts whole CRM, split clients once, every fixed service, audit-backed gains separately from transfers',()=>{
 const portfolio=require('../src/services/tk2m-staff-client-portfolio'),base=fixture();
 const mobile=base.rows.map(r=>({...r,upgrade_day:'2027-03-01',line_status:r.id===11?'unknown':'active'}));
 const data={staff:base.staff,mobile,accounts:base.accounts,assignments:base.assignments.filter(a=>a.client_id!==13),fixedAccounts:[{id:90,account_id:21,account_number:'QA-FIXED',linked_mobile_account_number:'QA-21',linked_client_id:11,account_status:'active',assigned_staff_id:4,customer_name:'Synthetic linked customer'},{id:91,account_number:'QA-STANDALONE',account_status:'active',assigned_staff_id:5,customer_name:'Fixed-only customer'}],fixed:[{id:100,fixed_account_id:90,package_name:'Fibre'},{id:101,fixed_account_id:90,package_name:'Fibre'},{id:102,fixed_account_id:91,package_name:'Fixed LTE'}],events:[{action_type:'mobile_line_approved',entity_type:'clients',entity_id:11},{action_type:'mobile_line_approved',entity_type:'clients',entity_id:11},{action_type:'fixed_service_approved',entity_type:'fixed_services',entity_id:102},{action_type:'account_reassigned',entity_type:'customer_accounts',before_json:JSON.stringify({line_assignments:[[14,1]]}),after_json:JSON.stringify({line_assignments:[[14,5]]})}]};
 const f=portfolio.filters({},'2026-12-15'),v=portfolio.build(data,f);
 assert.equal(v.total.customers,3);assert.equal(v.total.mobile,5);assert.equal(v.total.fixed,3);assert.equal(v.total.total,8);assert.equal(v.total.unknownStatus,1);
 for(const [period,from] of [['today','2026-12-15'],['d7','2026-12-09'],['d30','2026-11-16'],['d60','2026-10-17'],['d90','2026-09-17']]){
   const range=portfolio.filters({period},'2026-12-15');assert.equal(range.from,from);assert.equal(range.to,'2026-12-15');assert.equal(portfolio.build(data,range).total.total,8);
 }
 const full={...data,mobile:data.mobile.map(r=>({...r,is_active:r.id===11?0:1,lifecycle_status:r.id===15?'prospect':'client'})),fixed:data.fixed.map(r=>({...r,service_status:r.id===101?'cancelled':'active'}))};
 const complete=portfolio.build(full,f);assert.equal(complete.total.total,8);assert.equal(complete.total.current+complete.total.historical+complete.total.prospects,8);
 assert.equal(complete.total.prospects,1);assert.equal(complete.total.historical,2);
 for(const status of ['all','current','historical','prospect']){const view=portfolio.build(full,{...f,status});assert.equal(view.total.total,8);assert.equal(view.matchingServices,status==='all'?8:complete.total[status==='prospect'?'prospects':status]);}

 assert.equal(v.shared,1);assert.equal(v.total.newServices,2);assert.equal(v.total.newGroups,1);assert.equal(v.total.accountOnly,1);
 assert.equal(v.rows.find(x=>x.id===1).transferOut,1);assert.equal(v.rows.find(x=>x.id===5).transferIn,1);
 assert.equal(v.rows.reduce((n,r)=>n+r.total,0),8);assert.ok(v.rows.reduce((n,r)=>n+r.customers,0)>v.total.customers);
 const staffView=portfolio.build(data,{...f,staff:4,pkg:'fibre'});assert.equal(staffView.matchingCustomers,1);assert.equal(staffView.matchingServices,2);assert.equal(staffView.detail[0].services.length,2);
 const multi=portfolio.filters({staff:'4',packages:['Fibre','Fixed LTE','fibre'],period:'d7'},'2026-12-15');
 assert.deepEqual(multi.packages,['fibre','fixed lte']);
 const first=portfolio.build(data,multi),second=portfolio.build(data,{...multi,staff:5});
 assert.equal(first.scopeTotal.total,2);assert.equal(first.breakdown.find(p=>p.key==='fixed lte').total,0);
 assert.equal(second.scopeTotal.total,1);assert.equal(second.breakdown.find(p=>p.key==='fibre').total,0);
 assert.equal(second.total.total,8);assert.equal(first.total.total,8);
 assert.deepEqual(second.filters.packages,multi.packages);assert.equal(second.filters.period,'d7');
 assert.equal(second.detail.flatMap(g=>g.services).length,1);assert.ok(second.detail.flatMap(g=>g.services).every(x=>x.package==='Fixed LTE'));
 assert.equal(portfolio.build(data,{...multi,staff:5,packages:['fibre']}).matchingServices,0);
 assert.equal(complete.total.activeMobile+complete.total.inactiveMobile+complete.total.cancelledMobile+complete.total.prospects,complete.total.mobile);
 assert.equal(complete.total.inactiveMobile,1);
 assert.throws(()=>portfolio.filters({packages:Array(201).fill('x')},'2026-12-15'),/valid package filters/);
 const all=portfolio.build(data,{...f,staff:5});assert.equal(all.selectedStaff.customers,2);assert.equal(all.selectedStaff.fixed,1);assert.equal(all.selectedStaff.mobile,1);
 assert.doesNotMatch(JSON.stringify(v),new RegExp(personal));
 const conflicting={...data,assignments:[...data.assignments,{id:999,client_id:999,account_number:'QA-22',assigned_staff_id:5}]};
 const conflict=portfolio.build(conflicting,f);assert.equal(conflict.total.accountOnly,0);assert.equal(conflict.rows.find(r=>r.id==='review').mobile,1);
 data.assignments.push({...data.assignments[0],assigned_staff_id:5});
 const disputed=portfolio.build(data,f);assert.equal(disputed.rows.find(r=>r.id==='review').mobile,1);
 assert.throws(()=>portfolio.filters({period:'custom',from:'2026-02-31',to:'2026-12-15'},'2026-12-15'),/valid date/);
 assert.throws(()=>portfolio.build(data,{...f,staff:999}),/not found/);
 const html=ejs.render(fs.readFileSync(path.join(__dirname,'../views/tk2m-staff-client-portfolio.ejs'),'utf8'),{basePath:'',panelMode:false,report:v,today:'2026-12-15',url:()=>'/backoffice/staff-client-portfolio',portfolioPath:'/backoffice/staff-client-portfolio'});
 assert.match(html,/Staff Client Portfolio/);assert.match(html,/Recorded new gains/);assert.match(html,/Company total \(unique\)/);assert.match(html,/FILTER — Packages/);assert.doesNotMatch(html,/status unverified/i);assert.match(html,/Active mobile/);
 const menu=fs.readFileSync(path.join(__dirname,'../views/backoffice-home.ejs'),'utf8');
 const admin=ejs.render(menu,{basePath:'',assetVersion:'qa',appVersion:'qa',isLive:true,panelMode:true,currentUser:owner});assert.match(admin,/\/backoffice\/staff-client-portfolio\?panel=1/);
 assert.doesNotMatch(ejs.render(menu,{basePath:'',assetVersion:'qa',appVersion:'qa',isLive:true,panelMode:true,currentUser:{role:'staff'}}),/staff-client-portfolio/);
});
test('portfolio HTTP navigation retains applied packages across consultant and period, fresh entry resets',async t=>{
 const portfolio=require('../src/services/tk2m-staff-client-portfolio');
 const {PATH:portfolioPath,createRouter:portfolioRouter}=require('../src/routes/tk2m-staff-client-portfolio');
 const d=fixture();const data={staff:d.staff,mobile:d.rows,accounts:d.accounts,assignments:d.assignments,fixedAccounts:[],fixed:[],events:[]};
 const saved=portfolio.load;portfolio.load=async(_db,f)=>portfolio.build(data,f);t.after(()=>{portfolio.load=saved;});
 const app=express();app.use((req,res,next)=>{req.session={user:owner};res.locals.panelMode=true;next();});
 app.use(portfolioRouter({db:{},requireAuth:(_req,_res,next)=>next(),businessDate:()=> '2026-12-15'}));
 app.response.render=function(view,locals){return this.json({filters:locals.report.filters,matching:locals.report.matchingServices,packages:locals.report.breakdown.map(p=>[p.key,p.total]),switchStaff:locals.url({staff:5,page:1}),switchPeriod:locals.url({period:'d90',from:'',to:'',page:1}),clear:locals.url({packages:[],q:'',status:'all',page:1}),html:ejs.render(fs.readFileSync(path.join(__dirname,'../views/tk2m-staff-client-portfolio.ejs'),'utf8'),{...locals,basePath:'',panelMode:true})});};
 const server=app.listen(0,'127.0.0.1');try{
  await new Promise(r=>server.once('listening',r));const base='http://127.0.0.1:'+server.address().port;
  const read=async p=>{const r=await fetch(base+p);assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);return r.json();};
  const first=await read(portfolioPath+'?staff=1&period=d7&packages=basic&packages=premium&panel=1');
  assert.deepEqual(first.filters.packages,['basic','premium']);assert.match(first.html,/name="packages" value="basic" checked/);assert.match(first.html,/name="packages" value="premium" checked/);
  const switched=await read(first.switchStaff);assert.equal(switched.filters.staff,5);assert.deepEqual(switched.filters.packages,first.filters.packages);assert.equal(switched.filters.period,'d7');assert.deepEqual(switched.packages,[['basic',0],['premium',1]]);assert.equal(switched.matching,1);
  const later=await read(switched.switchPeriod);assert.equal(later.filters.period,'d90');assert.deepEqual(later.filters.packages,first.filters.packages);
  const cleared=await read(later.clear);assert.deepEqual(cleared.filters.packages,[]);assert.equal(cleared.filters.staff,5);
  const reopened=await read(portfolioPath+'?panel=1');assert.deepEqual(reopened.filters.packages,[]);assert.equal(reopened.filters.staff,'');assert.equal(reopened.filters.period,'d30');
 }finally{await new Promise(r=>server.close(r));}
});
test('permanent portfolio rejects staff and unauthenticated users before any database query',async()=>{
 const {PATH:portfolioPath,createRouter:portfolioRouter}=require('../src/routes/tk2m-staff-client-portfolio');
 const app=express();let queried=0;app.use((req,res,next)=>{req.session={user:req.headers['x-qa-role']?{id:4,role:req.headers['x-qa-role']}:null};next();});
 app.use(portfolioRouter({db:{async getConnection(){queried++;throw Error('Unexpected query');}},requireAuth:(req,res,next)=>req.session.user?next():res.sendStatus(401),businessDate:()=> '2026-12-15'}));
 app.response.render=function(view,locals){return this.send(locals.message);};
 const server=app.listen(0,'127.0.0.1');try{await new Promise(r=>server.once('listening',r));const url='http://127.0.0.1:'+server.address().port+portfolioPath;
 assert.equal((await fetch(url)).status,401);assert.equal((await fetch(url,{headers:{'x-qa-role':'staff'}})).status,403);assert.equal(queried,0);
 }finally{await new Promise(r=>server.close(r));}
});
test('verified identity groups all accounts and packages, never joins matching surname alone',()=>{
 const d=fixture(),v=svc.inventory(d);assert.equal(v.groups.length,2);
 const g=v.groups.find(g=>g.id===11);assert.deepEqual(g.lines.map(l=>l.id),[11,12,13,14]);assert.equal(g.packages.length,3);
 assert.deepEqual(v.packages.map(p=>[p.label,p.count]),[['Basic',2],['Other',1],['Premium',2]]);
 const r=svc.list(d,{source:'1',packages:'Premium'});assert.equal(r.customerCount,1);assert.equal(r.groups[0].lines.length,4);
 assert.doesNotMatch(JSON.stringify(r),new RegExp(personal));
 assert.equal(svc.list(d,{source:'all',q:different}).customerCount,1);
});
test('remaining queue excludes completed customers while package discovery stays independent of staff',()=>{
 const d=fixture();d.assignments.find(a=>a.client_id===15).assigned_staff_id=4;d.accounts.find(a=>a.id===24).assigned_staff_id=4;
 const remaining=svc.list(d,{scope:'remaining',source:'all'});
 assert.equal(remaining.customerCount,1);assert.equal(remaining.remainingCustomers,1);assert.equal(remaining.remainingLines,3);assert.equal(remaining.lineCount,4);
 assert.deepEqual(remaining.groups.map(g=>g.id),[11]);
 assert.equal(remaining.packages.find(p=>p.label==='Basic').count,1);
 const completed=svc.list(d,{scope:'allocated',source:'all'});assert.deepEqual(completed.groups.map(g=>g.id),[15]);
 const independent=svc.list(d,{scope:'remaining',source:5,packages:'Basic'});assert.equal(independent.customerCount,1);
 assert.equal(svc.list(d,{scope:'all',source:'all'}).customerCount,2);
});
test('complete customer selection includes every verified package, current consultant, outside linked line and fixed service',()=>{
 const d=fixture(),outside=row(99,25,'Outside fibre-linked mobile',{client_name:'Synthetic same verified person'});
 d.completeRows=[...d.rows,outside];d.externalLinks=[outside];d.accounts.push(account(25,5));d.assignments.push({id:199,client_id:99,account_number:outside.account_number,assigned_staff_id:5});
 d.fixed.push({id:90,account_id:21,account_number:'QA-fixed',linked_client_id:11,linked_mobile_account_number:'QA-21',account_status:'active',assigned_staff_id:1});
 const raw={mode:'complete',target:4,ids:[11],packages:'Premium'};
 const p=svc.completeSelection(d,owner,raw);assert.equal(p.count,5);assert.equal(p.fixedCount,1);
 assert.deepEqual(p.groups[0].lines.map(l=>l.id),[11,12,13,14,99]);assert.deepEqual(p.groups[0].fixed.map(f=>f.id),[90]);
 assert.ok(p.accounts.every(a=>a.nextCanonical===4&&a.nextAssignments.every(x=>x[1]===4)));
 assert.throws(()=>svc.completeSelection(d,owner,{...raw,ids:[99]}),/Original customer selection/);
 assert.throws(()=>svc.completeSelection(d,{id:4,role:'staff'},raw),/restricted/);
 assert.notEqual(svc.completeSelection(d,owner,{...raw,target:5}).fingerprint,p.fingerprint);
 outside.package_name='Changed';assert.notEqual(svc.completeSelection(d,owner,raw).fingerprint,p.fingerprint);
 d.claims.push({id:123,request_type:'claim_client',client_id:99,status:'pending_owner',requested_by:5});assert.throws(()=>svc.completeSelection(d,owner,raw),/Pending ownership request/);
});
test('mixed customer allocation assigns separate complete portfolios, rejects overlap and fingerprints destinations',()=>{
 const d=fixture(),raw={mode:'mixed',destinations:[[11,4],[15,5]]};
 const p=svc.completeSelection(d,owner,raw);assert.equal(p.count,5);assert.equal(p.groups.length,2);
 assert.deepEqual(p.groups.map(g=>[g.id,g.target,g.lines.map(l=>l.id)]),[[11,4,[11,12,13,14]],[15,5,[15]]]);
 assert.deepEqual(p.recipients.map(r=>[r.name,r.customers,r.lines]),[['Second staff',1,1],['Synthetic staff',1,4]]);
 assert.equal(svc.completeSelection(d,owner,{...raw,destinations:[[15,5],[11,4]]}).fingerprint,p.fingerprint);
 assert.notEqual(svc.completeSelection(d,owner,{...raw,destinations:[[11,5],[15,4]]}).fingerprint,p.fingerprint);
 for(const choices of [[],[[11,4],[11,5]],[[11,999]],[[999,4]]])assert.throws(()=>svc.completeSelection(d,owner,{mode:'mixed',destinations:choices}));
 assert.throws(()=>svc.completeSelection(d,{id:4,role:'staff'},raw),/restricted/);
});
test('whole transfer ignores package filters and retains different staff portfolio',()=>{
 const p=svc.selection(fixture(),owner,{mode:'whole',source:1,target:4,ids:[11],packages:'Premium'});
 assert.equal(p.count,3);assert.deepEqual(p.groups[0].lines.map(x=>x.id),[11,12,13]);assert.equal(p.groups[0].otherLines,1);
 assert.deepEqual(p.accounts.map(a=>a.id),[21,22]);assert.equal(p.fingerprint.length,64);
});
test('individual selection preserves unticked lines on a verified original account',()=>{
 const d=fixture();const raw={mode:'lines',source:1,target:4};
 assert.equal(svc.selection(d,owner,{...raw,ids:[13]}).count,1);
 assert.equal(svc.selection(d,owner,{...raw,ids:[11,12]}).count,2);
 const p=svc.selection(d,owner,{...raw,ids:[11]});assert.equal(p.count,1);assert.equal(p.accounts[0].split,true);assert.deepEqual(p.accounts[0].nextAssignments,[[11,4],[12,1]]);assert.equal(p.accounts[0].nextCanonical,1);
 assert.throws(()=>svc.selection(d,owner,{...raw,ids:[14]}),/source staff member/);
 assert.throws(()=>svc.selection(d,{id:4,role:'staff'},{...raw,ids:[13]}),/restricted/);
 assert.throws(()=>svc.selection(d,owner,{...raw,ids:[13,13]}),/bounded/);
});
test('conflict, fixed service, pending claim, open worklist and stale membership reject',()=>{
 const raw={mode:'whole',source:1,target:4,ids:[11]};
 for(const change of [
 d=>d.rows[0].master_link_state='needs_conflict_review',
 d=>d.rows[0].id_number=different,
 d=>d.fixed.push({id:1,account_id:21,account_status:'active',assigned_staff_id:1}),
 d=>d.claims.push({id:1,client_id:11,request_type:'claim_client',status:'pending_owner'}),
 d=>d.open.push({id:1,client_id:11}),
 d=>d.assignments[0].assigned_staff_id=5
 ]){const d=fixture();change(d);assert.throws(()=>svc.selection(d,owner,raw));}
 const d=fixture(),first=svc.selection(d,owner,raw);d.rows[1].package_name='New plan';assert.notEqual(svc.selection(d,owner,raw).fingerprint,first.fingerprint);
});
test('real EJS compiles and renders escaped customer data, full portfolio, both modes and missing package',()=>{
 const d=fixture();d.rows[0].client_name='<script>bad</script>';d.rows[4].package_name='';
 const template=fs.readFileSync(path.join(__dirname,'../views/tk2m-customer-package-allocation.ejs'),'utf8');
 const model=svc.list(d,{source:1,sort:'lines'});
 const h=ejs.render(template,{...model,view:'list',path:PATH,csrf:'a'.repeat(64),receipt:null});
 assert.match(h,/Review entire customer transfer/);assert.match(h,/Review selected lines/);assert.match(h,/Package not recorded/);assert.match(h,/&lt;script&gt;bad/);assert.doesNotMatch(h,/<script>bad/);
 const r=ejs.render(template,{view:'review',path:PATH,csrf:'a'.repeat(64),key:'b'.repeat(64),plan:svc.selection(d,owner,{mode:'whole',source:1,target:4,ids:[11]})});
 assert.match(r,/Confirm transfer of 3 lines/);assert.match(r,/1 other line\(s\) not included/);
});
test('owner boundary denies unauthorized users and invalid confirmation before database write',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));app.set('views',path.join(__dirname,'../views'));app.set('view engine','ejs');
 const session={user:owner};app.use((req,res,next)=>{req.session=req.get('x-role')==='staff'?{user:{id:4,role:'staff'}}:session;next();});
 let snapshots=0;const db={query:async()=>[staff],getConnection:async()=>{snapshots++;throw Error('unexpected snapshot');}};
 app.use(createRouter({db,requireAuth:(req,res,next)=>req.get('x-role')?next():res.sendStatus(401)}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH;
 assert.equal((await fetch(url)).status,401);
 assert.equal((await fetch(url,{headers:{'x-role':'staff'}})).status,403);
 assert.equal((await fetch(url+'/confirm',{method:'POST',headers:{'x-role':'owner','content-type':'application/x-www-form-urlencoded'},body:'csrf=bad&key=bad'})).status,409);
 assert.equal(snapshots,0);
});

test('original cohort is recovered only from the exact historical source and target audit evidence',()=>{
 const ev=(entity_id,client_ids,account_ids=[21])=>({id:entity_id+1000,staff_id:9,action_type:'temporary_johnny_individual_reassigned',entity_type:'clients',entity_id,before_json:JSON.stringify({source_staff_id:4,client_ids,account_ids}),after_json:JSON.stringify({target_staff_id:1,client_ids,account_ids})});
 const a=ev(11,[11,12]),b=ev(13,[13],[22]),opt={expectedLines:3,expectedGroups:2};
 assert.deepEqual(svc.parseCohort([a,b],opt),{ids:[11,12,13],groupCount:2});
 assert.deepEqual(svc.parseCohort([a,ev(13,[13],[])],opt),{ids:[11,12,13],groupCount:2}); // Original audit may record no canonical account; later ownership checks still refuse transfer.
 assert.throws(()=>svc.parseCohort([a,b]),/could not be verified exactly/);
 for(const change of [
 v=>v.after_json=JSON.stringify({target_staff_id:5,client_ids:[13],account_ids:[22]}),
 v=>v.before_json=JSON.stringify({source_staff_id:5,client_ids:[13],account_ids:[22]}),
 v=>v.after_json=JSON.stringify({target_staff_id:1,client_ids:[15],account_ids:[22]}),
 v=>v.action_type='account_reassigned',
 v=>v.entity_id=11,
 v=>v.before_json='malformed'
 ]){const c={...b};change(c);assert.throws(()=>svc.parseCohort([a,c],opt),/could not be verified exactly/);}
});
test('outside-batch customers cannot appear or be transferred, including a forged line or account link',()=>{
 const d=fixture();
 d.externalLinks.push({id:99,account_id:99,account_number:'QA-99',client_name:'Never shown',package_name:'Never shown package'});
 assert.doesNotMatch(JSON.stringify(svc.list(d,{source:'all'})),/Never shown/);
 assert.throws(()=>svc.selection(d,owner,{mode:'lines',source:1,target:4,ids:[99]}),/Selection changed/);
 d.externalLinks.push({id:98,account_id:21,account_number:'QA-21'});
 assert.throws(()=>svc.selection(d,owner,{mode:'whole',source:1,target:4,ids:[11]}),/unresolved ownership/);
 assert.equal(svc.selection(d,owner,{mode:'lines',source:1,target:4,ids:[13]}).count,1);
 d.rows.push(row(99,99,'Outside'));
 assert.throws(()=>svc.list(d,{source:'all'}),/scope is unavailable or inconsistent/);
});
test('membership remains fixed after allocations; changed or unavailable original records cannot be silently replaced',()=>{
 const d=fixture();
 d.assignments[0].assigned_staff_id=4;d.assignments[1].assigned_staff_id=4;d.accounts[0].assigned_staff_id=4;
 const view=svc.list(d,{source:'4'});assert.equal(view.customerCount,1);assert.equal(view.originalLines,5);
 d.rows=d.rows.filter(r=>r.id!==15);
 const later=svc.list(d,{source:'all'});assert.equal(later.originalLines,5);assert.equal(later.unavailableLines,1);
});

test('intentional split requires exact trusted audit evidence; later group transfer preserves other lines and reunifies when appropriate',()=>{
 const d=fixture(),scope=require('../src/services/tk2m-cohort-line-scope');
 d.assignments[0].assigned_staff_id=4;
 assert.throws(()=>svc.selection(d,owner,{mode:'lines',source:1,target:4,ids:[12]}),/unresolved ownership/);
 d.markers=[{id:1000,staff_id:1,action_type:scope.ACTION,entity_id:21,after_json:JSON.stringify({version:1,cohort:scope.COHORT,account_id:21,canonical_owner_id:1,line_assignments:[[11,4],[12,1]]})}];
 const p=svc.selection(d,owner,{mode:'whole',source:1,target:4,ids:[11]});
 assert.deepEqual(p.groups[0].lines.map(l=>l.id),[12,13]);
 assert.deepEqual(p.accounts[0].nextAssignments,[[11,4],[12,4]]);
 assert.equal(p.accounts[0].nextCanonical,4);assert.equal(p.accounts[0].split,false);
 d.assignments[0].assigned_staff_id=5;
 assert.throws(()=>svc.selection(d,owner,{mode:'lines',source:1,target:4,ids:[12]}),/unresolved ownership/);
});

test('review handles an empty or wrong-kind selection on the allocation page, preserving filter and selected recipient',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));app.set('views',path.join(__dirname,'../views'));app.set('view engine','ejs');
 const session={user:owner};app.use((req,res,next)=>{req.session=session;next();});
 const oldSnapshot=svc.snapshot,oldApply=svc.apply;
 let writes=0;
 svc.snapshot=async(_db,fn)=>fn(fixture());
 svc.apply=async()=>{writes++;throw Error('No actual transfer in this fixture');};
 t.after(()=>{svc.snapshot=oldSnapshot;svc.apply=oldApply;});
 app.use(createRouter({db:{query:async()=>[staff]},requireAuth:(_req,_res,next)=>next()}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH;
 const initial=await (await fetch(url)).text();
 assert.match(initial,/class="panel package-filter"/);
 assert.match(initial,/value="all" selected>All staff/);assert.match(initial,/value="remaining" selected>Remaining to allocate/);
 assert.match(initial,/Current staff member \(optional filter\)/);
 const filtered=await fetch(url+'/filter',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf:session.packageAllocationCsrf,packages:'premium'})});
 assert.equal(filtered.status,200);
 const filteredHtml=await filtered.text();assert.match(filteredHtml,/value="all" selected>All staff/);assert.match(filteredHtml,/4 linked lines/);assert.match(filteredHtml,/value="premium" checked/);assert.equal(writes,0);
 assert.match(initial,/tk2m-allocation-review-selection\.js/);
 const csrf=session.packageAllocationCsrf;
 const post=async params=>fetch(url+'/review',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf,source:'1',target:'4',packages:'premium',sort:'lines',page:'1',...params})});
 const missing=await post({mode:'lines',group:'11'});assert.equal(missing.status,400);
 assert.match(missing.headers.get('content-type'),/text\/html/);
 const html=await missing.text();
 assert.match(html,/Open View and select individual lines below a customer and tick at least one line/);
 assert.match(html,/Nothing was transferred/);
 assert.match(html,/name="group" value="11"\s+checked/);
 assert.match(html,/value="premium" checked/);
 assert.match(html,/value="4" selected>Synthetic staff/);
 assert.equal(session.packageAllocationPending,undefined);
 const wrong=await post({mode:'whole',line:'12'});assert.equal(wrong.status,400);
 const wrongHtml=await wrong.text();
 assert.match(wrongHtml,/Tick at least one entire customer portfolio/);
 assert.match(wrongHtml,/name="line" value="12"[^>]+checked/);
 const invalid=await post({mode:'lines',line:'999999'});assert.equal(invalid.status,409);
 assert.match(await invalid.text(),/Customer Grouping &amp; Allocation Centre/);
 const valid=await post({mode:'lines',line:'12'});assert.equal(valid.status,200);
 assert.match(await valid.text(),/Confirm transfer of 1 lines/);assert.deepEqual(session.packageAllocationPending.ids,[12]);
 const whole=await post({mode:'whole',group:'11'});assert.equal(whole.status,200);
 assert.match(await whole.text(),/Confirm transfer of 4 lines/);assert.equal(session.packageAllocationPending.mode,'complete');
 const cancelled=await fetch(url+'/cancel');assert.equal(cancelled.status,200);const resumed=await cancelled.text();
 assert.match(resumed,/value="remaining" selected>Remaining to allocate/);assert.match(resumed,/value="premium" checked/);assert.equal(session.packageAllocationPending,undefined);
 const mixed=await fetch(url+'/review',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams([['csrf',csrf],['scope','remaining'],['source','all'],['mode','mixed'],['destination','11:4'],['destination','15:5'],['destination','']])});
 assert.equal(mixed.status,200);const mixedHtml=await mixed.text();assert.match(mixedHtml,/Allocation by consultant/);assert.match(mixedHtml,/Confirm transfer of 5 lines/);assert.deepEqual(session.packageAllocationPending.destinations,[[11,4],[15,5]]);
 const mixedCancel=await (await fetch(url+'/cancel')).text();assert.match(mixedCancel,/value="11:4" selected/);assert.match(mixedCancel,/value="15:5" selected/);assert.equal(session.packageAllocationPending,undefined);
 const empty=await post({mode:'mixed',target:'',destination:''});assert.equal(empty.status,400);assert.equal(session.packageAllocationPending,undefined);
 const bookmark=await fetch(url+'/review',{redirect:'manual'});assert.equal(bookmark.status,303);assert.equal(bookmark.headers.get('location'),PATH);
 assert.equal(writes,0);
});

test('single customer transfer preview isolates one customer and includes all packages across staff',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));app.set('views',path.join(__dirname,'../views'));app.set('view engine','ejs');
 const session={user:owner};app.use((req,res,next)=>{req.session=session;next();});
 const oldSnapshot=svc.snapshot,oldApply=svc.apply;let writes=0;
 svc.snapshot=async(_db,fn)=>fn(fixture());
 svc.apply=async()=>{writes++;throw Error('No production transfer in this test');};
 t.after(()=>{svc.snapshot=oldSnapshot;svc.apply=oldApply;});
 app.use(createRouter({db:{query:async()=>[staff]},requireAuth:(_req,_res,next)=>next()}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH;
 const initial=await (await fetch(url)).text();
 assert.match(initial,/class="quick-transfer" id="quick-transfer-11"/);
 assert.match(initial,/Choose consultant — all verified services/);
 assert.match(initial,/Selection only. All verified linked mobile and fixed services move together after batch review and confirmation/);
 const csrf=session.packageAllocationCsrf;
 const post=async params=>fetch(url+'/review',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf,quick:'1',source:'all',target:'4',packages:'premium',sort:'lines',page:'1',mode:'complete',group:'11',...params})});
 const ok=await post({});assert.equal(ok.status,200);const review=await ok.text();
 assert.match(review,/Confirm transfer of 4 lines/);assert.match(review,/0 other line\(s\) not included/);assert.match(review,/>Basic</);assert.match(review,/>Other</);assert.deepEqual(session.packageAllocationPending.ids,[11]);
 const wrong=await post({group:'999999'});assert.equal(wrong.status,409);assert.match(await wrong.text(),/Nothing was transferred|Selection changed/);assert.equal(session.packageAllocationPending,undefined);
 const mixed=await post({line:'12'});assert.equal(mixed.status,400);assert.match(await mixed.text(),/Choose exactly one customer/);
 const wrongMode=await post({mode:'lines'});assert.equal(wrongMode.status,400);
 const multiple=await fetch(url+'/review',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams([['csrf',csrf],['quick','1'],['source','all'],['target','4'],['mode','complete'],['group','11'],['group','15']])});
 assert.equal(multiple.status,400);assert.equal(session.packageAllocationPending,undefined);
 const noTarget=await post({target:''});assert.equal(noTarget.status,400);assert.match(await noTarget.text(),/Choose a receiving consultant/);
 assert.equal(writes,0);
});

const recon=require('../src/services/tk2m-original-cohort-reconciliation');
function reconciliationFixture(){
 const d=fixture();
 // Cohort accounts 21+22 belong to one verified person, no deliberate split.
 d.rows=d.rows.filter(r=>r.id!==14);d.assignments=d.assignments.filter(a=>a.client_id!==14);d.cohort.ids=d.rows.map(r=>r.id);
 d.accounts=d.accounts.filter(a=>a.id!==23);
 d.accounts.forEach(a=>a.assignment_confirmed_at='2026-12-12T10:00:00Z');
 d.assignments.forEach(a=>a.updated_at='2026-12-12T10:00:00Z');
 d.histories=Object.fromEntries(d.rows.map(r=>[r.id,{auditId:1000+r.id,at:'2026-12-12T10:00:01Z',accounts:[r.account_id]}]));
 d.decisions=[];d.outside=[row(99,99,'Not exposed',{client_name:'Outside customer'})];d.externalLinks=d.outside.map(r=>({id:r.id,account_id:r.account_id,account_number:r.account_number,master_account_number:r.master_account_number}));
 d.accounts.push(account(99,5));d.assignments.push({id:999,client_id:99,account_number:'QA-99',assigned_staff_id:5,updated_at:'2026-12-01'});
 return d;
}
test('reconciliation only proposes unchanged original portfolios to a single verified existing consultant',()=>{
 const d=reconciliationFixture(),p=recon.plan(d,owner);
 assert.equal(p.eligibleGroups,1);assert.equal(p.eligibleLines,3);assert.deepEqual(p.plans[0].ids,[11]);assert.equal(p.plans[0].target,5);
 assert.deepEqual(p.plans[0].accounts.flatMap(a=>a.selectedIds),[11,12,13]);
 assert.equal(p.buckets.unmatched.lines,1);
 assert.throws(()=>recon.plan(d,{id:4,role:'staff'}),/authorised owners/);
 const {plans,fingerprint,...report}=p;
 assert.doesNotMatch(JSON.stringify(report),/Outside customer|QA-phone|900101/);
});
test('reconciliation holds surname/master-only, competing staff, shared accounts, prior decisions and open work',()=>{
 for(const change of [
  d=>{d.outside[0].id_number=different;d.outside[0].master_customer_key='qa-21';},
  d=>{d.outside[0].id_number=null;d.outside[0].master_customer_key='qa-21';},
  d=>{const r=row(98,98,'Other');d.outside.push(r);d.externalLinks.push(r);d.accounts.push(account(98,4));d.assignments.push({id:998,client_id:98,account_number:'QA-98',assigned_staff_id:4});},
  d=>{Object.assign(d.outside[0],{account_id:21,account_number:'QA-21',master_account_number:'QA-21'});Object.assign(d.externalLinks[0],{account_id:21,account_number:'QA-21',master_account_number:'QA-21'});},
  d=>d.assignments[0].updated_at='2026-12-14T10:00:00Z',
  d=>d.decisions.push({id:9999,entity_id:21,action_type:'account_reassigned'}),
  d=>d.open.push({id:3,client_id:11}),
  d=>d.accounts.find(a=>a.id===99).assigned_staff_id=4,
  d=>{const r=row(98,98,'Other',{id_number:null,master_customer_key:'qa-99'});d.outside.push(r);d.externalLinks.push(r);d.accounts.push(account(98,4));d.assignments.push({id:998,client_id:98,account_number:'QA-98',assigned_staff_id:4});},
  d=>{d.rows[0].id_number=null;d.rows[1].id_number=null;}
 ]){const d=reconciliationFixture();change(d);const p=recon.plan(d,owner);assert.equal(p.plans.some(x=>x.ids.includes(11)),false);}
 const d=reconciliationFixture(),a=recon.plan(d,owner);d.assignments.find(x=>x.client_id===99).updated_at='2026-12-14';assert.notEqual(recon.plan(d,owner).fingerprint,a.fingerprint);
});

test('historical reconciliation URLs lead owners to the consolidated page without a data change',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));const session={user:owner};
 app.use((req,res,next)=>{req.session=session;next();});
 app.use(createRouter({db:{query:async()=>[staff]},requireAuth:(_req,_res,next)=>next()}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH;
 for(const path of ['/reconcile','/operational']){
  const get=await fetch(url+path,{redirect:'manual'});assert.equal(get.status,303);assert.equal(get.headers.get('location'),PATH+'/results');
  const old=await fetch(url+path+'/confirm',{method:'POST',body:new URLSearchParams()});assert.equal(old.status,409);
 }
});

const operational=require('../src/services/tk2m-cohort-operational-reconciliation');
function operationalFixture(){
 const d=reconciliationFixture();d.outside=[];d.externalLinks=[];d.accounts=d.accounts.filter(a=>a.id!==99);d.assignments=d.assignments.filter(a=>a.client_id!==99);d.workEvidence=[];return d;
}
const workEvidence=(client_id=11,target=4,extra={})=>({id:client_id+1000,client_id,worklist_id:4,status:'pending',revision:1,updated_at:'2026-12-13',recipient_staff_id:target,task_id:400,task_recipient:target,task_status:'unread',...extra});
const addWork=(d,w)=>{d.workEvidence.push(w);d.open.push({id:w.id,client_id:w.client_id});};
const claim=(target=4,extra={})=>({id:400,request_type:'claim_client',record_id:11,client_id:11,account_number:'QA-21',status:'pending_owner',requested_by:target,proposed_data_json:JSON.stringify({claimant_id:target,account_id:21,linked_client_ids:[11,12]}),updated_at:'2026-12-13',...extra});
const fixed=(target=4,extra={})=>({id:500,account_id:21,account_number:'QA-21',account_number_normalised:'QA-21',linked_client_id:11,linked_mobile_account_number:'QA-21',account_status:'active',assigned_staff_id:target,...extra});
test('operational rules safely propose complete worklist portfolio and separate approval-only recommendations',()=>{
 const d=operationalFixture();addWork(d,workEvidence());const p=operational.plan(d,owner);
 assert.equal(p.buckets.auto.lines,3);assert.equal(p.batchLines,3);assert.equal(p.batch[0].plan.target,4);assert.deepEqual(p.batch[0].plan.accounts.flatMap(a=>a.selectedIds),[11,12,13]);
 assert.equal(p.buckets.free.lines,1);assert.equal(p.approvals.length,0);
 assert.throws(()=>operational.plan(d,{id:4,role:'staff'}),/authorised owners/);
 const before=p.fingerprint;d.workEvidence[0].revision=2;assert.notEqual(operational.plan(d,owner).fingerprint,before);
 d.claims.push(claim());const approved=operational.plan(d,owner);assert.equal(approved.batchLines,0);assert.equal(approved.buckets.approval.lines,3);assert.equal(approved.approvals[0].plan.target,4);
 d.fixed.push(fixed());assert.equal(operational.plan(d,owner).buckets.approval.lines,3);
 const fixedOnly=operationalFixture();fixedOnly.fixed.push(fixed());assert.equal(operational.plan(fixedOnly,owner).buckets.approval.lines,3);
 const claimOnly=operationalFixture();claimOnly.claims.push(claim());assert.equal(operational.plan(claimOnly,owner).buckets.approval.lines,3);
 assert.doesNotMatch(JSON.stringify(approved.rows),/900101|QA-phone/);
});
test('operational reconciliation holds competing consultants, stale decisions, invalid linked scope and worklist errors',()=>{
 for(const change of [
  d=>addWork(d,workEvidence(12,5)),
  d=>d.claims.push(claim(5)),
  d=>d.fixed.push(fixed(5)),
  d=>d.workEvidence[0].task_recipient=5,
  d=>d.workEvidence[0].task_status='completed',
  d=>d.accounts[0].assigned_staff_id=5,
  d=>d.assignments[0].updated_at='2026-12-14T10:00:00Z',
  d=>d.decisions.push({id:9999,entity_id:21}),
  d=>d.claims.push(claim(4,{proposed_data_json:'{"claimant_id":5}'})),
  d=>d.claims.push(claim(4,{proposed_data_json:'{"linked_client_ids":[999]}'})),
  d=>d.fixed.push(fixed(4,{linked_client_id:999})),
  d=>d.rows[0].master_link_state='needs_conflict_review',
  d=>{d.outside=[row(99,99,'Outside')];d.externalLinks=d.outside;}
 ]){const d=operationalFixture();addWork(d,workEvidence());change(d);const p=operational.plan(d,owner);assert.equal(p.batchLines,0);assert.equal(p.approvals.length,0);}
 const d=operationalFixture();addWork(d,workEvidence(11,1));assert.equal(operational.plan(d,owner).buckets.same.lines,3);
});
const consultantAllocation=require('../src/services/tk2m-cohort-consultant-allocation');
const emptyActivity=()=>({upgrades:[],contacts:[],tasks:[],updates:[],ownership:[]});
function consultantFixture(){const d=operationalFixture();d.history=[];d.tasks=[];d.activity=emptyActivity();return d;}
test('owner-held work does not establish a consultant and a unique staff relationship is eligible without a separate approval',()=>{
 const d=consultantFixture();addWork(d,workEvidence(11,1));
 const neutral=consultantAllocation.plan(d,owner);assert.equal(neutral.totals.unmatched,1);assert.equal(neutral.batchLines,0);assert.equal(neutral.totals.conflict,3);
 d.claims.push(claim());const needsHandover=consultantAllocation.plan(d,owner);assert.equal(needsHandover.totals.handover,3);assert.equal(needsHandover.rows.find(x=>x.id===11).target,4);
 d.open=[];d.workEvidence=[];const direct=consultantAllocation.plan(d,owner);assert.equal(direct.batchLines,3);assert.equal(direct.batch[0].target,4);assert.equal(direct.batch[0].claims.length,1);
 d.history.push(workEvidence(12,4,{status:'upgraded',task_status:'completed'}));assert.equal(consultantAllocation.plan(d,owner).batchLines,3);
 d.tasks.push({id:77,related_client_id:13,assigned_to:5,status:'unread',type:'task'});assert.equal(consultantAllocation.plan(d,owner).totals.conflict,3);
});
test('consultant allocation uses prior upgrade dispatch, assigned tasks, linked services and exact outside portfolio; never guesses from old owner',()=>{
 const histories=consultantFixture();histories.history.push(workEvidence(11,4,{status:'upgraded',task_status:'completed'}));assert.equal(consultantAllocation.plan(histories,owner).batchLines,3);
 const task=consultantFixture();task.tasks.push({id:77,related_client_id:11,assigned_to:4,status:'seen',type:'task'});assert.equal(consultantAllocation.plan(task,owner).batchLines,3);
 const linked=consultantFixture();linked.fixed.push(fixed());assert.equal(consultantAllocation.plan(linked,owner).batchLines,3);
 const ext=reconciliationFixture();ext.history=[];ext.tasks=[];ext.workEvidence=[];ext.activity=emptyActivity();assert.equal(consultantAllocation.plan(ext,owner).batchLines,3);
 const ownerOnly=consultantFixture();ownerOnly.history.push(workEvidence(11,9,{status:'declined',task_status:'completed'}));assert.equal(consultantAllocation.plan(ownerOnly,owner).batchLines,0);
 assert.throws(()=>consultantAllocation.plan(histories,{id:4,role:'staff'}),/authorised owners/);
 const split=consultantFixture();split.assignments.find(a=>a.client_id===11).assigned_staff_id=4;const report=consultantAllocation.plan(split,owner);assert.equal(report.totals.unverified,1);assert.equal(report.totals.allocated,0);assert.equal(report.batchLines,0);assert.ok(report.rows.some(r=>r.kind==='unverified'));
});

const handover=require('../src/services/tk2m-cohort-worklist-handover');
function ownerWork(client_id=11,extra={}){return {...workEvidence(client_id,1),created_by:1,report_day:'2026-12-12',window_filter:'30',task_type:'task',task_client_id:null,workflow_state:'active',...extra};}
test('owner-held verified upgrade work is not a block and selected items follow the new consultant',()=>{
 const d=consultantFixture(),w=ownerWork();d.workEvidence.push(w);d.open.push(w);
 assert.equal(handover.safe(w),true);assert.equal(consultantAllocation.plan(d,owner).totals.unmatched,4);
 const p=svc.selection(d,owner,{mode:'whole',source:1,target:4,ids:[11]});
 assert.equal(p.count,3);assert.deepEqual(handover.collect([p]).map(g=>[g.old,g.target,g.items.map(i=>i.client_id)]),[[4,4,[11]]]);
 const selected=svc.selection(d,owner,{mode:'lines',source:1,target:4,ids:[12]});assert.deepEqual(handover.collect([selected]),[]);
 d.claims.push(claim());const match=consultantAllocation.plan(d,owner);assert.equal(match.batchLines,3);assert.equal(handover.collect(match.batch.map(e=>e.plan)).length,1);
 d.open[0].workflow_state='cancelled';assert.equal(consultantAllocation.plan(d,owner).batchLines,0);
});
test('results route returns print register and only verified batch is CSRF-bound, owner-only and one-use',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));app.set('views',path.join(__dirname,'../views'));app.set('view engine','ejs');
 const session={user:owner};app.use((req,res,next)=>{req.session=req.get('x-role')==='staff'?{user:{id:4,role:'staff'}}:session;next();});
 const oldSnapshot=consultantAllocation.snapshot,oldApply=consultantAllocation.apply;
 const d=consultantFixture();d.claims.push(claim());let calls=0;
 consultantAllocation.snapshot=async(_db,fn)=>fn(d);consultantAllocation.apply=async(_db,actor,p)=>{assert.equal(p.fingerprint,consultantAllocation.plan(d,owner).fingerprint);calls++;return {groups:1,lines:3,recipients:[]};};
 t.after(()=>{consultantAllocation.snapshot=oldSnapshot;consultantAllocation.apply=oldApply;});
 app.use(createRouter({db:{query:async()=>[staff]},requireAuth:(_req,_res,next)=>next(),now:()=>Date.parse('2026-12-14T13:00:00Z')}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH+'/results';
 assert.equal((await fetch(url,{headers:{'x-role':'staff'}})).status,403);
 const html=await (await fetch(url)).text();assert.match(html,/Confirm verified transfers of 3 lines/);assert.match(html,/Verified current consultant allocation register/);
 assert.doesNotMatch(html,/900101/);
 const reviewKey=session.packageConsultantPending.key;
 const print=await (await fetch(url+'?view=register')).text();assert.doesNotMatch(print,/id="remaining-conflicts"|Confirm verified transfers/);
 assert.equal(session.packageConsultantPending.key,reviewKey);
 const pending=session.packageConsultantPending,csrf=session.packageAllocationCsrf;
 const post=async(csrf,key)=>fetch(url+'/confirm',{method:'POST',redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf,key})});
 assert.equal((await post('bad',pending.key)).status,409);assert.equal(calls,0);
 assert.equal((await post(csrf,pending.key)).status,303);assert.equal(calls,1);assert.equal((await post(csrf,pending.key)).status,409);
 assert.match(await (await fetch(url)).text(),/Verified transfer/);
});

test('verified competing consultant evidence is held for an explicit owner choice with exact work and claim consequences',()=>{
 const d=consultantFixture();d.history.push(workEvidence(11,4,{status:'upgraded',task_status:'completed'}));d.claims.push(claim(5));
 const p=consultantAllocation.plan(d,owner);assert.equal(p.batchLines,0);assert.equal(p.totals.conflict,3);
 const row=p.rows.find(r=>r.id===11);assert.deepEqual(row.choices.map(x=>[x.id,x.reject]),[[4,1],[5,0]]);
 assert.equal(p.decisions.length,2);assert.ok(p.decisions.every(e=>e.plan.conflictDecision));
 const bad=consultantFixture();bad.history.push(workEvidence(11,4,{status:'upgraded',task_status:'completed'}));bad.claims.push(claim(5,{proposed_data_json:'{"claimant_id":4}'}));
 assert.equal(consultantAllocation.plan(bad,owner).decisions.length,0);
});

test('historical reconciliation covers all five exact customer activity sources and never allocates based on a view or bulk owner',()=>{
 const at='2026-12-11T10:00:00Z';
 for(const [key,row] of [
  ['upgrades',{id:101,client_id:11,staff_id:5,outcome:'follow_up',occurred_at:at}],
  ['contacts',{id:101,client_id:11,staff_id:5,assigned_staff_id:5,completed_by:5,status:'resolved',created_at:at,completed_at:at,occurred_at:at,has_action:1}],
  ['tasks',{id:101,client_id:11,staff_id:5,assigned_to:5,occurred_at:at}],
  ['updates',{id:101,client_id:11,staff_id:5,occurred_at:at,changed_fields:'["package_name"]'}],
  ['ownership',{id:101,entity_type:'clients',entity_id:11,staff_id:1,action_type:'client_assignment_changed',occurred_at:at,scope:'client',assigned_staff_id:5}]
 ]){
  const d=consultantFixture();d.activity[key].push(row);
  const p=consultantAllocation.plan(d,owner);assert.equal(p.batchLines,3,key);assert.equal(p.batch[0].target,5,key);
  assert.equal(Object.values(p.historicalCoverage).reduce((n,r)=>n+r.lines,0),1,key);
 }
 const d=consultantFixture();d.activity.updates.push({id:1,client_id:11,staff_id:5,occurred_at:at,changed_fields:'["account_authority_status"]'});d.activity.ownership.push({id:2,entity_type:'clients',entity_id:11,action_type:'client_assignment_changed',occurred_at:at,scope:'client',assigned_staff_id:4});d.activity.upgrades.push({id:3,client_id:11,staff_id:1,outcome:'contacted',occurred_at:at});
 assert.equal(consultantAllocation.plan(d,owner).batchLines,0);
 const wrong=consultantFixture();wrong.activity.upgrades.push({id:11,client_id:999,staff_id:5,outcome:'contacted',occurred_at:at});assert.equal(consultantAllocation.plan(wrong,owner).batchLines,0);
});
test('historical reconciliation uses latest meaningful actor, keeps contradictory sources for owner choice and rejects stale evidence',()=>{
 const d=consultantFixture();d.activity.upgrades.push({id:1,client_id:11,staff_id:4,outcome:'contacted',occurred_at:'2026-12-10'},{id:2,client_id:11,staff_id:5,outcome:'follow_up',occurred_at:'2026-12-11'},{id:3,client_id:11,staff_id:1,outcome:'contacted',occurred_at:'2026-12-13'});
 const a=consultantAllocation.plan(d,owner);assert.equal(a.batchLines,3);assert.equal(a.batch[0].target,5);
 d.activity.upgrades[1].occurred_at='2026-12-11T12:00:00Z';assert.notEqual(consultantAllocation.plan(d,owner).fingerprint,a.fingerprint);
 d.activity.tasks.push({id:10,client_id:13,staff_id:4,assigned_to:4,occurred_at:'2026-12-11'});
 const conflict=consultantAllocation.plan(d,owner);assert.equal(conflict.batchLines,0);assert.equal(conflict.totals.conflict,3);assert.deepEqual(conflict.rows.find(r=>r.id===11).choices.map(r=>r.id),[4,5]);
 const old=consultantFixture();old.activity.ownership.push({id:1,entity_type:'clients',entity_id:11,action_type:'client_assignment_changed',occurred_at:'2026-12-10',scope:'client',assigned_staff_id:5},{id:2,entity_type:'clients',entity_id:11,action_type:'client_assignment_changed',occurred_at:'2026-12-11',scope:'client',assigned_staff_id:1});assert.equal(consultantAllocation.plan(old,owner).batchLines,0);
 const mixed=consultantFixture();mixed.activity.ownership.push({id:10,entity_type:'customer_accounts',entity_id:21,action_type:'account_reassigned',occurred_at:'2026-12-11',target_staff_id:5,client_ids:'[11,999]'});assert.equal(consultantAllocation.plan(mixed,owner).batchLines,0);
});

test('historical ownership includes verified immediate claims and previously approved claim audit, not idempotent or inconsistent claims',()=>{
 const when='2026-12-11T12:00:00Z',d=consultantFixture();
 const direct={id:7,entity_type:'clients',entity_id:11,action_type:'client_claim_applied',staff_id:5,assigned_staff_id:5,client_ids:'[11,12]',account_id:21,occurred_at:when};
 d.activity.ownership.push(direct);
 assert.equal(consultantAllocation.plan(d,owner).batchLines,3);
 d.activity.ownership[0]={...direct,action_type:'client_claim_idempotent'};
 assert.equal(consultantAllocation.plan(d,owner).batchLines,0);
 d.activity.ownership[0]={...direct,client_ids:'[11,999]'};
 assert.equal(consultantAllocation.plan(d,owner).batchLines,0);
 const approved={id:8,entity_type:'data_change_requests',entity_id:9,action_type:'legacy_client_claim_approved',request_type:'claim_client',request_client_id:11,request_record_id:11,requested_by:5,target_staff_id:5,client_ids:'[11,12]',account_id:21,occurred_at:when};
 d.activity.ownership[0]=approved;
 assert.equal(consultantAllocation.plan(d,owner).batchLines,3);
 d.activity.ownership[0]={...approved,target_staff_id:4};
 assert.equal(consultantAllocation.plan(d,owner).batchLines,0);
});

test('confirmation timeout during complete outside-cohort verification rolls back before writes',async()=>{
 const original=[];let cid=1;
 for(let i=0;i<476;i++){
  const client_ids=i<236?[cid++,cid++]:[cid++],account_ids=[i+1000];
  original.push({id:i+1000,entity_id:client_ids[0],entity_type:'clients',action_type:'temporary_johnny_individual_reassigned',staff_id:9,before_json:JSON.stringify({source_staff_id:4,client_ids,account_ids}),after_json:JSON.stringify({target_staff_id:1,client_ids,account_ids})});
 }
 let rolled=0,released=0,writes=0,scanned=0;
 const c={beginTransaction:async()=>{},rollback:async()=>{rolled++;},release:()=>{released++;},commit:async()=>{writes++;},execute:async()=>{writes++;throw Error('Unexpected write');},
 query:async(sql)=>{
  if(sql.includes('SELECT id,full_name,username'))return [staff];
  if(sql.includes('SELECT id,staff_id,action_type,entity_type'))return [original];
  if(sql.includes('c.id NOT IN (?)')){scanned++;assert.match(sql,/max_statement_time=12 FOR/);throw Object.assign(new Error('Query execution was interrupted'),{errno:1969});}
  if(sql.includes('c.id IN (?)'))return [[]];
  if(sql.startsWith('SET TRANSACTION')||sql.startsWith('SELECT id FROM staff_users'))return [[]];
  throw Error('Unexpected SQL: '+sql);
 }};
 await assert.rejects(svc.apply({getConnection:async()=>c},owner,{actor:1,source:1,target:4,expires:Date.now()+60000}),e=>e.status===503&&e.retryablePreflight===true);
 assert.equal(scanned,1);assert.equal(rolled,1);assert.equal(released,1);assert.equal(writes,0);
});
test('only a proven pre-write rollback retains the same selection for a new one-use confirmation',async t=>{
 const app=express();app.use(express.urlencoded({extended:true}));const now=1000,csrf='a'.repeat(64),key='b'.repeat(64),pending={actor:1,source:1,target:4,mode:'lines',ids:[11],fingerprint:'original',expires:10000,key};
 const session={user:owner,packageAllocationCsrf:csrf,packageAllocationPending:pending};
 app.use((req,res,next)=>{req.session=session;next();});
 const old=svc.apply;let calls=0;
 svc.apply=async(_db,_actor,p)=>{calls++;assert.deepEqual(p.ids,[11]);assert.equal(p.fingerprint,'original');assert.equal(p.expires,10000);if(calls===1)throw Object.assign(new Error('timeout'),{status:503,expose:true,retryablePreflight:true});return {customers:1,lines:3,recipient:'Synthetic staff'};};
 t.after(()=>{svc.apply=old;});
 app.use(createRouter({db:{query:async()=>[staff]},requireAuth:(_req,_res,next)=>next(),now:()=>now}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port+PATH+'/confirm';
 const post=k=>fetch(url,{method:'POST',redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf,key:k})});
 const failed=await post(key);assert.equal(failed.status,503);assert.match(await failed.text(),/Retry verified transfer/);
 const newKey=session.packageAllocationPending.key;assert.notEqual(newKey,key);
 assert.equal((await post(key)).status,409);assert.equal(calls,1);
 assert.equal((await post(newKey)).status,303);assert.equal(calls,2);
 assert.equal((await post(newKey)).status,409);assert.equal(calls,2);
});
