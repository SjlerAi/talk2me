'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createQuickProspect,convertLegacyProspect,prospectFields}=require('../src/services/tk2m-prospect-to-client');
const route=fs.readFileSync(path.join(__dirname,'../src/routes/os-productivity.js'),'utf8');
const view=fs.readFileSync(path.join(__dirname,'../views/os-quick-add.ejs'),'utf8');

const lead={prospect_name:'Test Example',cell_number:'0821234567',email:'example@invalid.test',
  city_town:'QA Town',lead_source:'Walk-in',interest:'Fixed wireless enquiry',next_action_at:'2026-11-22T10:00'};
function fakeDb({duplicate=[],existingLink=[],source={...lead,id:9,status:'qualified',assigned_to:5},authorized=true}={}){
  const log=[];
  const conn={
    async beginTransaction(){log.push('BEGIN');},
    async commit(){log.push('COMMIT');},
    async rollback(){log.push('ROLLBACK');},
    release(){log.push('RELEASE');},
    async execute(sql,params){
      log.push({sql,params});
      if(sql.includes('FROM sales_prospects'))return [authorized?[source]:[]];
      if(sql.includes("source_system='sales_prospects'"))return [existingLink];
      if(sql.includes('FROM clients')&&sql.includes('cell_number_normalised'))return [duplicate];
      if(sql.includes('INSERT INTO clients'))return [{insertId:42}];
      if(sql.includes('INSERT INTO client_assignments'))return [{affectedRows:1}];
      if(sql.includes('UPDATE sales_prospects'))return [{affectedRows:1}];
      throw Error('Unexpected SQL '+sql.slice(0,80));
    }
  };
  return {db:{async getConnection(){return conn;}},log};
}

const {changeProspect,protection,returnFilters}=require('../src/services/tk2m-prospect-row-actions');
async function rowActionTests(){
  const base={id:11,is_active:1,lifecycle_status:'prospect',lead_status:'new',line_status:'unknown',cell_number:'0820000000',cell_number_normalised:'27820000000'};
  const manager={id:5,role:'manager'};
  function fake({client=base,protectedSql='',assigned=[{assigned_staff_id:8}],last='prospect_archived',auditFail=false}={}){
    const log=[];const conn={async beginTransaction(){log.push('BEGIN')},async commit(){log.push('COMMIT')},async rollback(){log.push('ROLLBACK')},release(){log.push('RELEASE')},async query(sql){if(sql.includes('information_schema.COLUMNS'))return [[{COLUMN_NAME:'contact_number_normalised'},{COLUMN_NAME:'linked_client_id'}]];return [[{id:1}]]},async execute(sql,params){log.push({sql,params});if(sql.startsWith('SELECT * FROM clients'))return [[client]];if(sql.startsWith('SELECT DISTINCT'))return [assigned];if(sql.startsWith('SELECT action_type'))return [[{action_type:last}]];if(sql.startsWith('SELECT'))return [protectedSql&&sql.includes(protectedSql)?[{id:2}]:[]];if(sql.startsWith('UPDATE clients'))return [{affectedRows:1}];if(sql.startsWith('INSERT INTO audit_log')){if(auditFail)throw Error('audit failed');return [{affectedRows:1}]}throw Error(sql);}};return {db:{async getConnection(){return conn}},log};
  }
  const run=(f,action='archive',user=manager,reason='Duplicate enquiry')=>changeProspect({db:f.db,user,clientId:11,action,reason});
  const f=fake();assert.equal(await run(f),'prospect_archived');assert.ok(f.log.includes('COMMIT'));assert.equal(f.log.find(x=>x.sql?.startsWith('UPDATE clients')).params.is_active,0);assert.equal(f.log.find(x=>x.sql?.startsWith('INSERT INTO audit_log')).params.staffId,5);assert.ok(!f.log.some(x=>/DELETE FROM|UPDATE client_assignments/.test(x.sql||'')));
  for(const protectedSql of ['mobile_base_current','mobile_events','fixed_accounts','monthly_import_rows','crm_master_services','inquiries','staff_tasks','customer_followups','customer_callbacks']){const p=fake({protectedSql});await assert.rejects(run(p),e=>e.code==='CONFLICT');assert.ok(p.log.includes('ROLLBACK'));assert.ok(!p.log.some(x=>x.sql?.startsWith('UPDATE clients')));}
  for(const field of [{account_number:'QA1'},{account_id:2},{next_upgrade_date:'2028-01-01'},{line_status:'active'},{lead_status:'converted'}]){const p=fake({client:{...base,...field}});assert.ok(protection({...base,...field}));await assert.rejects(run(p),e=>e.code==='CONFLICT');assert.ok(!p.log.some(x=>x.sql?.startsWith('UPDATE clients')));}
  const staff=fake();await assert.rejects(run(staff,'archive',{id:7,role:'staff'}),e=>e.code==='DENIED');assert.equal(staff.log.length,0);
  const oversized=fake();await assert.rejects(run(oversized,'archive',manager,'x'.repeat(451)),e=>e.code==='INVALID');assert.equal(oversized.log.length,0);
  const noReason=fake();await assert.rejects(run(noReason,'archive',manager,''),e=>e.code==='INVALID');assert.equal(noReason.log.length,0);
  const won=fake();assert.equal(await run(won,'won_sale'),'prospect_converted_to_client');assert.equal(won.log.find(x=>x.sql?.startsWith('UPDATE clients')).params.lead_status,'converted');
  await assert.rejects(run(fake({assigned:[]}),'won_sale'),e=>e.code==='CONFLICT');
  assert.equal(await run(fake({client:{...base,is_active:0}}),'restore'),'prospect_restored');
  await assert.rejects(run(fake({client:{...base,is_active:0},last:'other'}),'restore'),e=>e.code==='CONFLICT');
  const failed=fake({auditFail:true});await assert.rejects(run(failed),/audit failed/);assert.ok(failed.log.includes('ROLLBACK'));assert.ok(!failed.log.includes('COMMIT'));
  assert.equal(returnFilters('view=prospects&scope=mine&return_to=https://example.org').toString(),'view=prospects&scope=mine');
  console.log('TK2M_PROSPECT_ROW_ACTIONS_PASS');
}

// Execute the exact production report and legacy archive route handlers with
// synthetic adapters, without loading unrelated application routes.
async function canonicalWalkInTests(){
  const vm=require('node:vm'),ejs=require('ejs');
  const src=fs.readFileSync(path.join(__dirname,'../src/routes/index.js'),'utf8');
  function handler(start,kind,db){
    const i=src.indexOf(start),j=src.indexOf('\n});',i)+4;
    assert.ok(i>=0&&j>i,'Actual route must exist');
    let callback,guard;
    const router={[kind]:(url,...args)=>{callback=args.at(-1);}};
    vm.runInNewContext(src.slice(i,j),{router,requireAuth:()=>{},requireRole:(...roles)=>{guard=roles;return()=>{};},staffDelegation:{guard:()=>()=>{}},requireOwnerRole:()=>{},db,Date,cohortLineScope:require('../src/services/tk2m-cohort-line-scope')});
    assert.equal(typeof callback,'function');
    return {callback,guard};
  }
  const reportStart="router.get('/backoffice/reports/new-contacts'";
  for(const isLive of [true,false]){
    const sql=[],renders=[];
    const db={async execute(query,params){sql.push(query);assert.equal(params.from,'2026-12-01');assert.equal(params.to,'2026-12-12');assert.equal(params.staffId,5);return query.includes('COUNT(*) total')&&!query.includes('GROUP BY')?[[{total:1}]]:[[]];},async query(){return [[]];}};
    const {callback}=handler(reportStart,'get',db);
    await callback({query:{from:'2026-12-01',to:'2026-12-12',staff_id:'5'}},{locals:{isLive},render:(view,data)=>renders.push({view,data})},e=>{throw e;});
    assert.equal(sql.length,3);
    for(const q of sql){assert.equal(/AND c\.is_active=1/.test(q),isLive,'All live report rows and totals must use the same active filter');assert.match(q,/c\.created_by_staff_id=:staffId/);}
    assert.equal(renders[0].view,'report-new-contacts');
  }
  let writes=0;
  const legacy=handler("router.post('/backoffice/clients/:id/delete'",'post',{execute:async()=>{writes++;throw Error('Live legacy archive must not touch the database');}});
  assert.equal(legacy.guard.join(','),'owner');
  const responses=[];
  await legacy.callback({params:{id:'11'},body:{delete_reason:'Synthetic',owner_password:'synthetic-only'}},{locals:{isLive:true},status(code){responses.push(code);return this;},render(view,data){responses.push({view,data});}},e=>{throw e;});
  assert.equal(writes,0);assert.equal(responses[0],409);assert.match(responses[1].data.message,/Customers > Prospects/);
  const tpl=fs.readFileSync(path.join(__dirname,'../views/report-new-contacts.ejs'),'utf8');
  const locals={basePath:'',filters:{from:'2026-12-01',to:'2026-12-12',staff_id:null},staff:[],summary:[],totals:{total:1},rows:[{id:11,created_at:'2026-12-12T07:00:00Z',client_name:'Synthetic prospect',cell_number:'0820000000',lead_status:'new'}]};
  for(const role of ['owner','manager','staff']){
    const html=ejs.render(tpl,{...locals,isLive:true,currentUser:{role}});
    assert.doesNotMatch(html,/\/backoffice\/clients\/11\/delete/);
    assert.equal(html.includes('Manage prospect</a>'),role!=='staff');
    if(role!=='staff')assert.match(html,/\/backoffice\/clients\?view=prospects&amp;q=0820000000/);
    assert.match(html,/Archived history remains available in Customers/);
  }
  const oldHtml=ejs.render(tpl,{...locals,isLive:false,currentUser:{role:'owner'}});
  assert.match(oldHtml,/\/backoffice\/clients\/11\/delete/);
  console.log('TK2M_WALKIN_CANONICAL_ARCHIVE_PASS: actual live route refuses legacy writes, report filters and counts aligned, canonical management link, role guard and legacy non-live unchanged.');
}

(async()=>{
  await rowActionTests();
  await canonicalWalkInTests();
  assert.equal(prospectFields(lead).phone,'27821234567');
  assert.throws(()=>prospectFields({prospect_name:'Test'}),/cellphone number or email/);
  assert.throws(()=>prospectFields({...lead,cell_number:'123'}),/valid South African mobile/);
  const fresh=fakeDb();
  assert.equal(await createQuickProspect({db:fresh.db,data:lead,userId:5}),42);
  assert.ok(fresh.log.some(x=>x.sql?.includes("'prospect'")&&x.sql.includes('INSERT INTO clients')));
  assert.ok(fresh.log.some(x=>x.sql?.includes('INSERT INTO client_assignments')));
  assert.ok(!fresh.log.some(x=>x.sql?.includes('INSERT INTO sales_prospects')));
  assert.ok(fresh.log.includes('COMMIT')&&!fresh.log.includes('ROLLBACK'));
  const repeated=fakeDb({duplicate:[{id:12,client_name:'Already exists'}]});
  await assert.rejects(createQuickProspect({db:repeated.db,data:lead,userId:5}),e=>
    e.code==='TK2M_PROSPECT_DUPLICATE'&&e.existingClientId===12);
  assert.ok(repeated.log.includes('ROLLBACK')&&!repeated.log.some(x=>x.sql?.includes('INSERT INTO clients')));
  const legacy=fakeDb();
  assert.equal(await convertLegacyProspect({db:legacy.db,prospectId:9,user:{id:5,role:'staff'}}),42);
  assert.ok(legacy.log.some(x=>x.sql?.includes('SELECT * FROM sales_prospects')&&x.sql.includes('FOR UPDATE')&&x.sql.includes('assigned_to')));
  assert.ok(legacy.log.some(x=>x.sql?.includes("source_system='sales_prospects'")));
  assert.ok(legacy.log.some(x=>x.sql?.includes('INSERT INTO clients')&&x.params.provenance.includes('"sales_prospect_id":9')));
  assert.ok(legacy.log.some(x=>x.sql?.includes("status='converted'")));
  assert.ok(legacy.log.includes('COMMIT'));
  const retry=fakeDb({source:{...lead,id:9,status:'converted',assigned_to:5},existingLink:[{id:42}]});
  assert.equal(await convertLegacyProspect({db:retry.db,prospectId:9,user:{id:5,role:'staff'}}),42);
  assert.ok(!retry.log.some(x=>x.sql?.includes('INSERT INTO clients')));
  assert.ok(!retry.log.some(x=>x.sql?.includes('UPDATE sales_prospects')));
  const unauthorized=fakeDb({authorized:false});
  await assert.rejects(convertLegacyProspect({db:unauthorized.db,prospectId:9,user:{id:6,role:'staff'}}),
    e=>e.code==='TK2M_NOT_FOUND');
  assert.ok(unauthorized.log.includes('ROLLBACK'));
  const linkedDuplicate=fakeDb({duplicate:[{id:123,client_name:'Shared cellphone'},{id:124,client_name:'Different line'}]});
  await assert.rejects(convertLegacyProspect({db:linkedDuplicate.db,prospectId:9,user:{id:5,role:'manager'}}),
    e=>e.code==='TK2M_PROSPECT_DUPLICATE'&&!e.existingClientId);
  assert.ok(linkedDuplicate.log.includes('ROLLBACK'));
  assert.match(route,/savedClientId=await createQuickProspect/);
  assert.match(route,/await convertLegacyProspect/);
  assert.match(view,/Open the searchable CRM prospect/);
  assert.match(view,/Open matching CRM customer/);
  console.log('TK2M_PROSPECT_CANONICAL_CONVERSION_PASS searchable=true assigned=true duplicate_blocked=true idempotent=true role_guard=true');
})().catch(error=>{console.error(error);process.exitCode=1});
