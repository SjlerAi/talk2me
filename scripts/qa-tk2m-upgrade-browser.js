'use strict';
// Visible browser acceptance of actual CRM routes/views and real MariaDB
// transactions. This harness is CI-only, loopback-only, synthetic-only.
// It does not start the production server or use production credentials.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const mysql=require('mysql2/promise');
const express=require('express');
const session=require('express-session');
const ejs=require('ejs');
const ROOT=path.join(__dirname,'..');
const DB='tk2m_upgrade_browser_qa';
const users={owner:{id:1,role:'owner',full_name:'QA Owner'},manager:{id:2,role:'manager',full_name:'QA Manager'},staff:{id:10,role:'staff',full_name:'QA Staff A'},other:{id:20,role:'staff',full_name:'QA Staff B'}};
const read=p=>fs.readFileSync(path.join(ROOT,p),'utf8');
function inject(p,exports){const name=require.resolve(p);require.cache[name]={id:name,filename:name,loaded:true,exports};}
async function run(){
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.QA_DB_PASSWORD!=='synthetic-ci-only-not-a-production-secret'||!/^\d+$/.test(process.env.QA_DB_PORT||'')||!process.env.QA_PLAYWRIGHT||!process.env.QA_CHROME)throw Error('Disposable CI browser and DB only');
 const {chromium}=require(process.env.QA_PLAYWRIGHT);
 const cfg={host:'127.0.0.1',port:Number(process.env.QA_DB_PORT),user:'root',password:process.env.QA_DB_PASSWORD,multipleStatements:true,namedPlaceholders:true};
 const admin=await mysql.createConnection(cfg);
 try{await admin.query('CREATE DATABASE '+DB+' DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');}finally{await admin.end();}
 const db=mysql.createPool({...cfg,database:DB,connectionLimit:6});
 let server,browser,privateFixture;
 try{
  const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version');assert.equal(identity.db,DB);assert.match(identity.version,/MariaDB/i);
  await db.query(`
   CREATE TABLE staff_users(id BIGINT UNSIGNED PRIMARY KEY,full_name VARCHAR(100),role VARCHAR(20),is_active TINYINT,email VARCHAR(120)) ENGINE=InnoDB;
   CREATE TABLE inquiries(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,client_name VARCHAR(100),cell_number VARCHAR(30),query_text TEXT,action_taken TEXT,follow_up_at DATETIME,status VARCHAR(30),assigned_staff_id BIGINT UNSIGNED,staff_id BIGINT UNSIGNED,category_id BIGINT UNSIGNED,created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   CREATE TABLE inquiry_categories(id BIGINT UNSIGNED PRIMARY KEY,category_name VARCHAR(100));
   CREATE TABLE calendar_personal_items(id BIGINT UNSIGNED PRIMARY KEY,item_type VARCHAR(30),title VARCHAR(200),details TEXT,starts_at DATETIME,assigned_to BIGINT UNSIGNED,client_id BIGINT UNSIGNED,status VARCHAR(30));
   CREATE TABLE customer_followups(id BIGINT UNSIGNED PRIMARY KEY,client_id BIGINT UNSIGNED,customer_name VARCHAR(100),contact_number VARCHAR(40),reason TEXT,notes TEXT,scheduled_at DATETIME,assigned_to BIGINT UNSIGNED,status VARCHAR(30));
   CREATE TABLE customer_callbacks LIKE customer_followups;
   CREATE TABLE staff_attention_acknowledgments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT UNSIGNED,source_kind VARCHAR(40),source_id BIGINT UNSIGNED,source_key VARCHAR(100),acknowledged_at DATETIME DEFAULT CURRENT_TIMESTAMP,ack_method VARCHAR(20));
   CREATE TABLE staff_chat_messages(id BIGINT UNSIGNED PRIMARY KEY,body TEXT,message_type VARCHAR(30),conversation_key VARCHAR(100),sender_staff_id BIGINT UNSIGNED,created_at DATETIME);
   CREATE TABLE staff_chat_reads(staff_id BIGINT UNSIGNED,conversation_key VARCHAR(100),last_read_message_id BIGINT UNSIGNED,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
   CREATE TABLE clients(id BIGINT UNSIGNED PRIMARY KEY,account_id BIGINT UNSIGNED,client_name VARCHAR(100),birthday DATE,id_number VARCHAR(30),first_name VARCHAR(80),surname VARCHAR(80),cell_number VARCHAR(30),cell_number_normalised VARCHAR(30),account_number VARCHAR(30),package_name VARCHAR(100),handset VARCHAR(100),is_active TINYINT,lifecycle_status VARCHAR(30),line_status VARCHAR(30),last_upgrade_consultant VARCHAR(100),main_contact_name VARCHAR(100),main_contact_number VARCHAR(30),account_authority_status VARCHAR(30),email VARCHAR(120),city_town VARCHAR(100),previous_upgrade_date DATE,next_upgrade_date DATE,upgrade_date DATE,contract_term_months INT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   CREATE TABLE client_assignments(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,client_id BIGINT UNSIGNED,account_number VARCHAR(30),assigned_staff_id BIGINT UNSIGNED,is_active TINYINT,assigned_by BIGINT UNSIGNED NULL,assigned_at DATETIME DEFAULT CURRENT_TIMESTAMP,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,KEY(client_id),KEY(account_number)) ENGINE=InnoDB;
   CREATE TABLE customer_accounts(id BIGINT UNSIGNED PRIMARY KEY,display_name VARCHAR(100),account_number VARCHAR(30)) ENGINE=InnoDB;
   CREATE TABLE fixed_accounts(id BIGINT UNSIGNED PRIMARY KEY,customer_name VARCHAR(100),account_number VARCHAR(30),account_id BIGINT UNSIGNED,account_number_normalised VARCHAR(30),linked_mobile_account_number VARCHAR(30)) ENGINE=InnoDB;
   CREATE TABLE fixed_services(id BIGINT UNSIGNED PRIMARY KEY,fixed_account_id BIGINT UNSIGNED) ENGINE=InnoDB;
   CREATE TABLE crm_master_runs(id INT PRIMARY KEY,state VARCHAR(30));
   CREATE TABLE crm_master_active(singleton INT PRIMARY KEY,run_id INT);
   CREATE TABLE crm_master_customers(run_id INT,customer_key VARCHAR(100),display_name VARCHAR(100),account_number VARCHAR(30),verification_state VARCHAR(30),crm_account_id BIGINT UNSIGNED);
   CREATE VIEW crm_v_master_clients AS SELECT c.*,CONCAT('qa:',c.account_id) master_customer_key,CONCAT('qa:line:',c.id) master_service_key,'linked' master_link_state,c.account_number master_account_number FROM clients c;
   CREATE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM crm_v_master_clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL;
   CREATE TABLE mobile_base_current(id INT PRIMARY KEY,account_code VARCHAR(30),account_code_core VARCHAR(30),account_name VARCHAR(100),first_name VARCHAR(100),surname VARCHAR(100),msisdn_original VARCHAR(30),msisdn_normalised VARCHAR(30),email_address VARCHAR(120),master_account_holder VARCHAR(1));
   CREATE TABLE crm_v_master_service_register(mobile_base_id INT,master_customer_key VARCHAR(100),link_state VARCHAR(30),service_key VARCHAR(100),phone VARCHAR(40),service_type VARCHAR(20),crm_client_id BIGINT UNSIGNED,fixed_service_id BIGINT UNSIGNED,display_name VARCHAR(100));
   CREATE TABLE data_change_requests(id BIGINT UNSIGNED PRIMARY KEY,request_type VARCHAR(40),entity_type VARCHAR(40),record_id BIGINT UNSIGNED,client_id BIGINT UNSIGNED,account_number VARCHAR(80),summary VARCHAR(255),reason TEXT,proposed_data_json LONGTEXT,required_approval_role VARCHAR(20),status VARCHAR(30),requested_by BIGINT UNSIGNED,reviewed_by BIGINT UNSIGNED,reviewed_at DATETIME,review_comment TEXT,applied_at DATETIME,created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;
   INSERT INTO staff_users VALUES(1,'QA Owner','owner',1,NULL),(2,'QA Manager','manager',1,NULL),(10,'QA Staff A','staff',1,NULL),(20,'QA Staff B','staff',1,NULL);
   INSERT INTO customer_accounts VALUES(1,'Synthetic Account','QA-ACCOUNT');
   INSERT INTO crm_master_runs VALUES(1,'ready'); INSERT INTO crm_master_active VALUES(1,1);
   INSERT INTO crm_master_customers VALUES(1,'qa:1','Synthetic Account','QA-ACCOUNT','account_reference',1);
   ALTER TABLE crm_master_customers ADD service_count INT DEFAULT 0;
  `);
  // Existing contact-audience query columns, synthetic database only.
  await db.query('ALTER TABLE fixed_accounts ADD email VARCHAR(120), ADD contact_number VARCHAR(40), ADD account_status VARCHAR(20), ADD assigned_staff_id BIGINT UNSIGNED NULL, ADD linked_client_id BIGINT UNSIGNED NULL');
  await db.query("ALTER TABLE customer_accounts ADD assigned_staff_id BIGINT UNSIGNED NULL, ADD account_number_normalised VARCHAR(30), ADD account_status VARCHAR(20), ADD assignment_confirmed_at DATETIME NULL, ADD assigned_by BIGINT UNSIGNED NULL; UPDATE customer_accounts SET account_number_normalised=account_number,account_status='active'");
  await db.query('ALTER TABLE fixed_services ADD package_name VARCHAR(100), ADD service_title VARCHAR(100), ADD activation_date DATE');
  // Actual assignment/details routes use these additional existing CRM fields.
  await db.query("ALTER TABLE clients ADD created_at DATETIME DEFAULT CURRENT_TIMESTAMP, ADD company_name VARCHAR(255), ADD alt_number VARCHAR(50), ADD customer_type VARCHAR(20), ADD monthly_invoice_amount DECIMAL(12,2), ADD cancellation_date DATE, ADD notes TEXT, ADD lead_source VARCHAR(255), ADD lead_status VARCHAR(40), ADD main_contact_number_normalised VARCHAR(30), ADD authority_notes TEXT, ADD authority_verified_at DATETIME, ADD authority_verified_by BIGINT UNSIGNED");
  await db.query(read('migrations/014_staff_tasks_notifications.sql'));
  await db.query(read('migrations/020_v3_0_6_login_attendance.sql'));
  await db.query(read('migrations/037_staff_chat_read_reply_audit_20261113.sql'));
  // Only the disposable loopback database and a private synthetic upload folder.
  privateFixture=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'tk2m-qa-staff-'));
  process.env.PRIVATE_UPLOAD_DIR=privateFixture;
  await db.query("ALTER TABLE staff_users ADD username VARCHAR(100), ADD job_title VARCHAR(100), ADD contact_number VARCHAR(40), ADD profile_photo_path VARCHAR(500), ADD last_login_at DATETIME, ADD first_name VARCHAR(100), ADD surname VARCHAR(100), ADD alternate_contact_number VARCHAR(40), ADD id_number VARCHAR(40), ADD date_of_birth DATE, ADD branch_name VARCHAR(100), ADD employment_start_date DATE, ADD internal_notes TEXT, ADD password_hash VARCHAR(255), ADD deleted_at DATETIME NULL");
  await db.query("CREATE TABLE staff_documents(id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,staff_id BIGINT UNSIGNED,document_type VARCHAR(40),original_filename VARCHAR(255),stored_filename VARCHAR(255),storage_path VARCHAR(500),mime_type VARCHAR(100),size_bytes BIGINT,uploaded_by BIGINT UNSIGNED,uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP)");
  await db.query("CREATE TABLE os_external_launchers(slot_key VARCHAR(100),display_name VARCHAR(100))");
  const photo=path.join(privateFixture,'synthetic-avatar.png');
  fs.writeFileSync(photo,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJ9sAAAAASUVORK5CYII=','base64'));
  await db.execute("UPDATE staff_users SET first_name='QA',email=CONCAT('qa',id,'@example.invalid'),profile_photo_path=CASE id WHEN 10 THEN ? WHEN 20 THEN ? ELSE NULL END",[path.join(privateFixture,'missing-photo.png'),photo]);
  await db.query('ALTER TABLE staff_tasks ADD related_fixed_account_id BIGINT UNSIGNED NULL, ADD related_fixed_service_id BIGINT UNSIGNED NULL');
  const audit=read('migrations/019_v3_approvals_permissions_audit.sql');
  await db.query(audit.slice(audit.indexOf('CREATE TABLE IF NOT EXISTS audit_log')));
  await db.query(read('migrations/041_staff_delegations.sql'));
  await db.query(read('sql/ONE_OFF_057_monthly_data_import.sql').split('\n').filter(l=>!l.trimStart().startsWith('--')).join('\n'));
  const [[d]]=await db.query("SELECT DATE_FORMAT(CURRENT_DATE(),'%Y-%m-%d') today,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 25 MONTH),'%Y-%m-%d') old,DATE_FORMAT(DATE_SUB(CURRENT_DATE(),INTERVAL 1 MONTH),'%Y-%m-%d') due,DATE_FORMAT(DATE_ADD(CURRENT_DATE(),INTERVAL 24 MONTH),'%Y-%m-%d') next24,DATE_FORMAT(DATE_ADD(CURRENT_DATE(),INTERVAL 36 MONTH),'%Y-%m-%d') next36");
  const addLine=async n=>{await db.execute("INSERT INTO clients(id,account_id,client_name,cell_number,account_number,package_name,handset,is_active,lifecycle_status,line_status,previous_upgrade_date,next_upgrade_date,upgrade_date,contract_term_months) VALUES(?,1,?,?,'QA-ACCOUNT','Synthetic plan','Synthetic device',1,'client','active',?,?,?,24)",[n,'Synthetic Line '+n,'0700000'+n,d.old,d.due,d.due]);await db.execute("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(?,'QA-ACCOUNT',10,1)",[n]);};
  for(const n of [101,102])await addLine(n);
  await db.query("UPDATE crm_master_customers SET service_count=2 WHERE customer_key='qa:1'");
  await db.query("INSERT INTO crm_v_master_service_register(master_customer_key,link_state,service_key,phone,service_type,crm_client_id,display_name) SELECT 'qa:1','linked',CONCAT('qa:line:',id),cell_number,'mobile',id,client_name FROM clients WHERE id IN (101,102)");
  // Use actual auth/authorization, routes, report snapshot, database and templates.
  // Attachment storage/external dispatch is outside the operational CRM-list test.
  inject('../src/config/db',db);
  await require('../src/services/usage-telemetry').ensureUsageSchema();
  await db.query("INSERT INTO crm_usage_events(staff_id,event_type,screen_key,route_path) VALUES(10,'screen_view','workspace','/workspace')");
  // Use the actual private attachment and internal dispatch store in the disposable fixture.
  const actualDispatch=require('../src/services/work-dispatch');await actualDispatch.ensureWorkDispatchSchema();
  const {businessDate}=require('../src/middleware/auth');
  const app=express();app.set('views',path.join(ROOT,'views'));app.set('view engine','ejs');
  app.use(express.urlencoded({extended:true}));app.use(express.json());app.use(session({secret:'isolated-synthetic-ci-session',resave:false,saveUninitialized:false}));
  app.use('/public',express.static(path.join(ROOT,'public')));
  app.use((req,res,next)=>{Object.assign(res.locals,{basePath:'',appVersion:'synthetic-qa',assetVersion:'synthetic-qa',currentUser:req.session.user||null,panelMode:String(req.query.panel||req.body?.panel||'')==='1',isStaging:false,isUat:false,isLive:true,cudoDisabled:true,unreadTaskCount:0,approvalCentreCount:0});
   const orig=res.render.bind(res);res.render=(view,data={})=>{orig(view,data,(err,body)=>{if(err)return next(err);if(view==='uat-library'||view==='uat-deals')return res.send(body);ejs.renderFile(path.join(ROOT,'views/layout.ejs'),{...res.locals,...data,body},(error,html)=>error?next(error):res.send(html));});};next();});
  // Preserve the existing isolated direct-route tests of server responses.
  // Enable the actual live entry middleware for the additional OS journeys.
  let exerciseOsEntry=false;
  const {tk2mOsEntry}=require('../src/middleware/tk2m-os-entry');
  app.use((req,res,next)=>exerciseOsEntry?tk2mOsEntry(req,res,next):next());
  app.get('/__qa/session/:role',(req,res)=>{const user=users[req.params.role];if(!user)return res.sendStatus(404);req.session.user=user;req.session.loginDate=businessDate();res.send('Synthetic session ready');});
  // Isolated visual fixture: actual approval template and production layout/CSS,
  // synthetic names and records only. No decision endpoint is exercised here.
  app.get('/__qa/ownership-layout',require('../src/middleware/auth').requireAuth,(req,res)=>{
   if(!['owner','manager'].includes(req.session.user.role))return res.sendStatus(403);
   const items=[1,2,3].map(id=>({id,kind:'change',category:'client_claims',typeLabel:'Ownership conflict',title:'Synthetic account '+id,customerName:'Synthetic customer '+id,accountNumber:'QA-'+id,canResolveOwnership:true,ownershipConflict:true,currentAssigneeName:'QA Previous Consultant',competingCount:2,competingClaimants:['QA Staff A','QA Staff B'],requiredRole:'owner',requestedBy:'QA Staff A',affectedCount:2,createdAt:'2026-12-01T12:00:00Z',reason:'Synthetic conflict evidence',details:[]}));
   res.render('approval-centre',{title:'Approval Centre',tab:'client_claims',tabs:[['all','All Pending'],['client_claims','Client Claims'],['history','History']],q:'',counts:{all:3,client_claims:3},totalPending:3,items,updated:false,ownershipReview:true,batchConflictStaff:[{id:10,full_name:'QA Staff A — Long Consultant Name'},{id:20,full_name:'QA Staff B'}],claimResolutionToken:'a'.repeat(64)});
  });
  app.get('/login',(req,res)=>res.status(401).send('Authentication required'));
  app.get('/api/session/status',(req,res)=>res.json({ok:true,active:true}));
  app.get('/api/tasks/unread-latest',(req,res)=>res.json({task:null}));
  app.post('/api/usage/events',(req,res)=>res.json({ok:true}));
  // The actual My Day component mounts in this minimal shell, without the
  // unrelated OS window manager. Calendar and communication services are
  // real queries against the synthetic database; no live endpoints are used.
  app.get('/workspace',require('../src/middleware/auth').requireAuth,async(req,res)=>{
   if(req.query.open)return renderOsNavigation(req,res);
   const u=req.session.user,config={basePath:'',isStaging:true,isLive:true,isManagement:u.role!=='staff',user:{id:u.id,name:u.full_name,role:u.role},status:{}};
   res.send('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'+
    ['calendar-home-uat.css','tk2m-my-upgrades.css','tk2m-workspace-preview.css','tk2m-blue-red-refresh.css'].map(file=>'<link rel="stylesheet" href="/public/css/'+file+'">').join('')+
    '</head><body><div id="talk2me-os" class="t2m-approved-home-shell" data-tk2m-environment="TK2M LIVE"><aside class="t2m-os-sidebar"></aside><main id="os-workspace"></main></div><script id="talk2me-os-config" type="application/json">'+JSON.stringify(config)+'</script><script defer src="/public/js/tk2m-my-upgrades.js"></script><script defer src="/public/js/calendar-home-uat.js"></script></body></html>');
  });
  // Actual OS window manager, sidebar builder and iframe message handler on a
  // loopback-only minimal shell; approval content is the real CRM route.
  async function renderOsNavigation(req,res){
   const u=req.session.user, management=u.role!=='staff';
   const config={basePath:'',isStaging:true,isLive:true,isManagement:management,user:{id:u.id,name:u.full_name,role:u.role},status:{},launchers:[],delegatedTools:await require('../src/middleware/tk2m-staff-delegation').toolsFor(req,res,db)};
   const styles=['os-v6.css','os-sidebar-collapse.css','os-window-geometry.css','calendar-home-uat.css','tk2m-workspace-preview.css','tk2m-blue-red-refresh.css'];
   const scripts=['os-sidebar-state.js','os-window-geometry.js','os-v6.js','os-launchers.js','calendar-home-uat.js'];
   res.send('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">'+styles.map(file=>'<link rel="stylesheet" href="/public/css/'+file+'">').join('')+
    '</head><body><div id="talk2me-os" class="t2m-os-shell t2m-approved-home-shell" data-tk2m-environment="TK2M LIVE"><header class="t2m-os-topbar"><input id="os-global-search"><div id="os-search-results"></div><div class="t2m-os-top-actions">'+
    (management?'<button type="button" data-os-route="/approvals" data-route-title="Approval Centre" aria-label="Open approval centre"><b data-approval-count>3</b></button>':'')+
    '</div></header><aside class="t2m-os-sidebar"><button id="os-sidebar-toggle"><span>«</span><strong>Collapse sidebar</strong></button></aside><main id="os-workspace"></main><div id="os-window-layer" class="t2m-os-window-layer"></div><footer id="os-taskbar" class="t2m-os-taskbar"><div id="os-taskbar-items"></div></footer><div id="os-toast-region"></div></div><script id="talk2me-os-config" type="application/json">'+JSON.stringify(config)+'</script>'+scripts.map(file=>'<script defer src="/public/js/'+file+'"></script>').join('')+'</body></html>');
  }
  app.get('/__qa/os-navigation',require('../src/middleware/auth').requireAuth,renderOsNavigation);
  // Actual Administration and standalone review templates with synthetic
  // render-only fixtures. The tested links must reveal the parent My Day.
  app.get('/backoffice',require('../src/middleware/auth').requireAuth,(req,res)=>{
   if(req.session.user.role==='staff')return res.sendStatus(403);
   res.render('backoffice-home',{title:'Administration Centre'});
  });
  app.get('/data-review',require('../src/middleware/auth').requireAuth,(req,res,next)=>{
   ejs.renderFile(path.join(ROOT,'views/tk2m-review-portal.ejs'),{...res.locals,title:'Data Review Centre',canManage:req.session.user.role!=='staff',notice:null,selected:null,history:[],kinds:{}},(err,html)=>err?next(err):res.send(html));
  });
  // Navigation-only fixtures render the actual shared partial and layout.
  // Existing production route guards are unchanged and separately tested.
  for(const [url,customerSection] of [['/backoffice/clients','records'],['/master-register','register']]){
   app.get(url,require('../src/middleware/auth').requireAuth,(req,res)=>{
    if(customerSection==='register' && req.session.user.role!=='owner')return res.sendStatus(403);
    // Actual Customers form, exclusively for the synthetic unavailable-assignment baseline case.
    if(customerSection==='records'&&req.query.qa_assignment_baseline==='1'){
     const role=req.session.user.role;
     if(!['owner','manager'].includes(role))return res.sendStatus(403);
     const now=new Date('2026-12-12T12:00:00Z'),filters=require('../src/services/uat-customer-filters').normaliseFilters({},now);
     const attention=require('../src/services/uat-customer-attention').parseAttention({},now);
     const queryStringFor=extra=>{const q={view:'prospects',scope:'mine',...extra};return new URLSearchParams(Object.entries(q).filter(([,v])=>v!=null).map(([k,v])=>[k,String(v)])).toString();};
     return res.render('clients-admin',{title:'Customers',q:'',view:'prospects',saved:false,clients:[{id:901,client_name:'Synthetic unavailable assignment',account_number:null,account_id:null,lifecycle_status:'prospect',lead_status:'new',is_active:1,assigned_staff_id:99,assigned_staff_name:'QA Former Staff',archiveProtection:''}],staff:[{id:10,full_name:'QA Staff A'},{id:20,full_name:'QA Staff B'}],counts:{active_count:1,prospect_count:1,incomplete_count:0,unassigned_count:0,archived_count:0},staffVisibilityScope:'mine',staffVisibilitySelectedId:null,staffVisibilityManagement:true,filters,attention,total:1,page:1,pageCount:1,pageSize:50,firstRecord:1,lastRecord:1,queryStringFor});
    }
    res.render('partials/tk2m-customer-navigation',{title:'Customer navigation QA',customerSection});
   });
  }
  app.get('/api/tk2m/communications/myday',require('../src/middleware/auth').requireAuth,async(req,res,next)=>{
   try{const u=req.session.user;res.json(await require('../src/services/tk2m-myday-communications').myDayCommunications(db,u.id,{scope:req.query.scope==='team'&&u.role!=='staff'?'team':'mine',now:new Date(d.today+'T12:00:00Z')}));}catch(error){next(error);}
  });
  // The detail route is the actual production route, using only this
  // disposable MariaDB. A synthetic search-result endpoint provides the same
  // result contract as the separately tested master search backend.
  app.get('/search/all',require('../src/middleware/auth').requireAuth,async(req,res,next)=>{
   try{
    const q=String(req.query.q||'').replace(/\D/g,'');
    if(q.length<3)return res.json([]);
    const [rows]=await db.execute("SELECT c.id,c.client_name,c.cell_number,c.account_number FROM clients c WHERE c.cell_number LIKE ? AND (?<>'staff' OR EXISTS (SELECT 1 FROM client_assignments a WHERE a.client_id=c.id AND a.assigned_staff_id=? AND a.is_active=1)) ORDER BY c.id LIMIT 10",[q+'%',req.session.user.role,req.session.user.id]);
    res.json(rows.map(row=>({...row,record_type:'crm',service_type:'mobile',url:'/customers/'+row.id+'/360'})));
   }catch(e){next(e);}
  });
  // Actual report routes and actual staff routes; don't mount unrelated
  // production routes from index.js. No real data or network services.
  app.use(require('../src/routes/contact-list-builder'));
  app.use(require('../src/routes/staff-usage-daily'));
  app.use(require('../src/routes/staff-usage-weekly').router);
  // Preserve production's earlier attendance administration mount. Restrict
  // this fixture to the attendance paths; no unrelated middleware is exercised.
  const attendanceRoutes=require('../src/routes/attendance');
  app.use((req,res,next)=>req.path.startsWith('/backoffice/attendance')?attendanceRoutes(req,res,next):next());
  const staffRoutes=require('../src/routes/index');
  app.use((req,res,next)=>req.path==='/backoffice/attendance/login-report'||req.path==='/backoffice/attendance.csv'||/^\/my-responsibilities(?:\/[1-9]\d*\/delegations)?$/.test(req.path)||/^\/backoffice\/staff(?:\/new|\/[1-9]\d*(?:\/(?:photo|delegations))?)?$/.test(req.path)?staffRoutes(req,res,next):next());
  app.use((req,res,next)=>['/work-centre','/reports','/command-centre'].includes(req.path)||/^\/(?:dashboard|backoffice)\/inquiries\/\d+$/.test(req.path)||/^\/inquiries\/\d+\/close$/.test(req.path)?staffRoutes(req,res,next):next());
  const fixedRoutes=require('../src/routes/fixed');
  app.use((req,res,next)=>req.path==='/fixed-centre'||req.path==='/fixed-centre.csv'||req.path==='/fixed/services/new'||/^\/fixed\/(?:services|accounts)\/\d+\/edit$/.test(req.path)||req.method==='POST'&&/^\/fixed\/(?:services|accounts)(?:\/\d+)?$/.test(req.path)?fixedRoutes(req,res,next):next());
  app.use(require('../src/routes/client-assignment-centre'));
  app.use(require('../src/routes/customer-details'));
  app.use((req,res,next)=>/^\/backoffice\/clients\/[1-9]\d*(?:\/edit)?$/.test(req.path)?staffRoutes(req,res,next):next());
  app.use(require('../src/routes/monthly-data-import'));
  app.use(require('../src/routes/monthly-import-management'));
  app.use(require('../src/routes/monthly-source-evidence-refresh'));
  app.use(require('../src/routes/base-details-centre'));
  app.use(require('../src/routes/account-intelligence'));
  app.use(require('../src/routes/grouped-upgrade-accounts'));
  app.use(require('../src/routes/black-friday-campaign'));
  // Existing Library route is mounted by server.js under UAT_MODE.
  const oldUat=process.env.UAT_MODE;
  process.env.UAT_MODE='true';
  const libraryRoutes=require('../src/routes/uat-library');
  if(oldUat===undefined)delete process.env.UAT_MODE;else process.env.UAT_MODE=oldUat;
  app.use(libraryRoutes);
  app.use(require('../src/routes/grouped-upgrade-line-review'));
  const officeRoot=path.join(privateFixture,'office');fs.mkdirSync(officeRoot,{mode:0o700});
  const actualOfficeStore=require('../src/services/office-artifacts').createOfficeStore({database:db,root:officeRoot,checkEnvironment:()=>{assert.equal(cfg.host,'127.0.0.1');assert.equal(identity.db,DB);}});
  app.use(require('../src/routes/office-tools').createRouter({isLive:()=>true,files:actualOfficeStore}));
  app.use(require('../src/routes/customer-360-safe'));
  app.use(require('../src/routes/calendar-productivity'));
  app.use(require('../src/middleware/task-return-navigation'));
  app.use(require('../src/routes/upgrade-worklists'));app.use(require('../src/routes/upgrade-management'));app.use(require('../src/routes/task-workflow'));app.use(require('../src/routes/approval-centre'));app.use(require('../src/routes/approval-decisions-safe'));
  app.use((err,req,res,next)=>{console.error('Browser fixture route error:',req.path,err.message);res.status(500).send(err.message);});
  server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  await fetch(base+'/__qa/session/owner'); // initialize listener
  // Actual task router installs its existing workflow tables, before ledger migration.
  const init=await fetch(base+'/__qa/session/owner',{redirect:'manual'});
  const cookie=init.headers.get('set-cookie').split(';')[0];
  const initTasks=await fetch(base+'/api/tasks/notification-summary',{headers:{cookie}});
  assert.equal(initTasks.status,200,await initTasks.text());
  await db.query(read('sql/ONE_OFF_111_tk2m_upgrade_worklists.sql'));
  browser=await chromium.launch({executablePath:process.env.QA_CHROME,headless:true,args:['--disable-dev-shm-usage']});
  const evidence=path.join(ROOT,'qa-upgrade-browser-evidence');fs.mkdirSync(evidence,{recursive:true});
  const failures=[];
  async function person(role){const c=await browser.newContext({viewport:{width:1280,height:900}});await c.route('**/*',r=>r.request().url().startsWith(base+'/')||r.request().url().startsWith('data:')?r.continue():r.abort());const p=await c.newPage();p.on('pageerror',e=>failures.push(role+': '+e.message));await p.goto(base+'/__qa/session/'+role);return {c,p};}
  const owner=await person('owner'),staff=await person('staff'),other=await person('other'),manager=await person('manager');
  const shot=(p,name)=>p.screenshot({path:path.join(evidence,name+'.png'),fullPage:true});
  const goto=async(p,url)=>{const r=await p.goto(base+url);assert.equal(r.status(),200,await p.locator('body').innerText());};
  const wait=async(p,part)=>p.waitForURL(url=>url.pathname===part);
  async function has(p,s){await p.getByText(s,{exact:false}).first().waitFor({state:'visible'});}
  const count=async(sql,params=[])=>Number((await db.execute(sql,params))[0][0].n);
  // Real staff profile, real POST router, actual report HTML/CSV guards,
  // synthetic users and database. No business record is changed.
  const cap='staff.usage.daily', weeklyCap='staff.usage.weekly';
  const profile='/backoffice/staff/10';
  const grantEndpoint=base+profile+'/delegations';
  const today=require('../src/middleware/auth').businessDate();
  const dayAfter=day=>new Date(new Date(day+'T12:00:00Z').getTime()+86400000).toISOString().slice(0,10);
  const dayBefore=day=>new Date(new Date(day+'T12:00:00Z').getTime()-86400000).toISOString().slice(0,10);
  const report=base+'/backoffice/staff-usage/daily';
  const reportCsv=report+'.csv', week=base+'/backoffice/staff-usage';
  const openGrant=async()=>{
    await goto(owner.p,profile);
    const details=owner.p.locator('#staff-profile-details');
    await details.waitFor({state:'visible'});
    await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
    const form=owner.p.locator('#staff-responsibilities form');
    await form.waitFor();
    return {form,csrf:await form.locator('[name=csrf]').inputValue(),revision:await form.locator('[name=revision]').inputValue(),role:await form.locator('[name=role]').inputValue()};
  };
  const openDates=async(form,key)=>{const details=form.locator('fieldset:has(input[value="'+key+'"]) details');if(!await details.evaluate(d=>d.open))await details.locator('summary').click();};
  const code=async(context,url)=>{const r=await context.request.get(url,{maxRedirects:0});return r.status();};
  const postGrant=async(context,fields)=>context.request.post(grantEndpoint,{form:fields,maxRedirects:0});
  // The new profile section is visible at the top and does not discard
  // identity-form drafts while switching within the same canonical screen.
  await goto(owner.p,profile);
  const draftField=owner.p.locator('#staff-profile-details input[name=job_title]');
  const originalTitle=await draftField.inputValue();
  await draftField.fill('Synthetic unsaved section switch');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  await owner.p.locator('#staff-responsibilities form').waitFor({state:'visible'});
  assert.equal(await owner.p.locator('#staff-profile-details').isVisible(),false);
  await owner.p.getByRole('button',{name:'Staff Details & Documents',exact:true}).click();
  assert.equal(await draftField.inputValue(),'Synthetic unsaved section switch');
  await draftField.fill(originalTitle);
  await goto(manager.p,profile);
  assert.equal(await manager.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).count(),0);
  const authority='staff.delegate_operational',managerAllocate='/my-responsibilities?allocate=1',managerTarget=managerAllocate+'&staff_id=10';
  assert.equal(await code(manager.c,base+managerAllocate),403);
  await goto(owner.p,'/backoffice/staff/2');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  let managerForm=owner.p.locator('#staff-responsibilities form');
  await managerForm.locator('input[value="'+authority+'"]').check();
  await managerForm.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await goto(manager.p,managerAllocate);
  await manager.p.locator('select[name=staff_id]').selectOption('10');
  await manager.p.getByRole('button',{name:'Open responsibilities'}).click();
  managerForm=manager.p.locator('#staff-responsibilities form');await managerForm.waitFor();
  assert.equal(await managerForm.locator('input[value="contacts.prepare"]').count(),0);
  assert.equal(await managerForm.locator('input[value="'+authority+'"]').count(),0);
  await managerForm.locator('input[value="'+cap+'"]').check();
  await managerForm.locator('input[value="ownership.resolve"]').check();
  await managerForm.locator('input[value="tasks.coordinate"]').check();
  const [managerSaveReply]=await Promise.all([
    manager.p.waitForResponse(response=>response.request().method()==='POST'&&new URL(response.url()).pathname==='/my-responsibilities/10/delegations'),
    managerForm.getByRole('button',{name:'Save responsibilities'}).click()
  ]);
  assert.equal(managerSaveReply.status(),303,await managerSaveReply.text().catch(()=>'(redirect)'));
  await manager.p.waitForLoadState('domcontentloaded');
  assert.ok(await manager.p.getByText('Additional responsibilities saved.',{exact:true}).isVisible(),'Manager grant save readback '+manager.p.url()+' '+(await manager.p.locator('body').innerText()).slice(0,1800));
  assert.equal(await code(staff.c,report),200);
  assert.equal(await code(staff.c,base+'/approvals?tab=client_claims'),200);
  await goto(staff.p,'/my-responsibilities');
  await staff.p.locator('[data-delegated-capability="ownership.resolve"]').waitFor();
  await staff.p.locator('[data-delegated-capability="tasks.coordinate"]').waitFor();
  assert.equal(await code(staff.c,base+managerAllocate),403);
  await shot(manager.p,'designated-manager-staff-responsibilities');
  managerForm=manager.p.locator('#staff-responsibilities form');
  for(const key of [cap,'ownership.resolve','tasks.coordinate'])await managerForm.locator('input[value="'+key+'"]').uncheck();
  await managerForm.getByRole('button',{name:'Save responsibilities'}).click();
  await manager.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,report),403);
  assert.equal(await code(staff.c,base+'/approvals?tab=client_claims'),403);
  await goto(owner.p,'/backoffice/staff/2');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  await owner.p.locator('#staff-responsibilities input[value="'+authority+'"]').uncheck();
  await owner.p.locator('#staff-responsibilities form').getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(manager.c,base+managerAllocate),403);
  console.log('TK2M_DESIGNATED_MANAGER_DELEGATION_BROWSER_PASS');
  // Owner may select every eligible responsibility independently even when
  // Johnny's Manager role already includes that operation. No role impersonation.
  const individualKeys=['ownership.resolve','customers.assign','approvals.account','approvals.customer','tasks.coordinate'];
  await goto(owner.p,'/backoffice/staff/2');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  let individualForm=owner.p.locator('#staff-responsibilities form');await individualForm.waitFor();
  assert.equal(await individualForm.locator('input[name=selected]').count(),require('../src/services/tk2m-staff-delegations').CATALOG.length);
  for(const key of individualKeys)await individualForm.locator('input[value="'+key+'"]').check();
  await individualForm.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await goto(manager.p,'/my-responsibilities');
  assert.deepEqual((await manager.p.locator('[data-delegated-capability]').evaluateAll(xs=>xs.map(x=>x.dataset.delegatedCapability))).sort(),[...individualKeys].sort());
  await shot(manager.p,'manager-individually-allocated-duties');
  assert.equal(await code(manager.c,base+'/approvals?tab=client_claims'),200);
  await goto(owner.p,'/backoffice/staff/2');await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  individualForm=owner.p.locator('#staff-responsibilities form');await individualForm.locator('input[value="ownership.resolve"]').uncheck();
  await individualForm.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await goto(manager.p,'/my-responsibilities');
  assert.deepEqual((await manager.p.locator('[data-delegated-capability]').evaluateAll(xs=>xs.map(x=>x.dataset.delegatedCapability))).sort(),individualKeys.filter(k=>k!=='ownership.resolve').sort());
  assert.equal(await code(manager.c,base+'/approvals?tab=client_claims'),200,'ordinary Manager access remains after withdrawing an allocated duty');
  await goto(owner.p,'/backoffice/staff/2');await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  individualForm=owner.p.locator('#staff-responsibilities form');
  for(const key of individualKeys.filter(k=>k!=='ownership.resolve'))await individualForm.locator('input[value="'+key+'"]').uncheck();
  await individualForm.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await goto(manager.p,'/my-responsibilities');assert.equal(await manager.p.locator('[data-delegated-capability]').count(),0);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_users WHERE id=2 AND role='manager' AND is_active=1"),1);
  console.log('TK2M_ALL_MANAGER_DUTIES_INDIVIDUALLY_ALLOCATABLE_BROWSER_PASS');
  const stale=await openGrant();
  assert.equal(await stale.form.locator('input[name=selected]').count(),require('../src/services/tk2m-staff-delegations').CATALOG.filter(c=>require('../src/services/tk2m-staff-delegations').assignable('staff',c.key)).length);
  assert.equal(await code(staff.c,report),403);assert.equal(await code(other.c,report),403);
  assert.equal(await code(manager.c,report),200);
  let forged=await postGrant(staff.c,{csrf:stale.csrf,revision:stale.revision,role:'staff',selected:cap,['starts['+cap+']']:today});
  assert.equal(forged.status(),403);
  forged=await postGrant(owner.c,{csrf:'bad',revision:stale.revision,role:'staff',selected:cap,['starts['+cap+']']:today});
  assert.equal(forged.status(),403);
  forged=await postGrant(owner.c,{csrf:stale.csrf,revision:stale.revision,role:'staff',selected:'staff.role.owner',['starts[staff.role.owner]']:today});
  assert.equal(forged.status(),400);
  await stale.form.locator('input[value="'+cap+'"]').check();
  await openDates(stale.form,cap);
  await stale.form.locator('[name="starts['+cap+']"]').fill(today);
  await stale.form.locator('[name="ends['+cap+']"]').fill(today);
  await stale.form.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await shot(owner.p,'staff-delegations-owner');
  assert.equal(await code(staff.c,report),200);assert.equal(await code(staff.c,reportCsv),200);
  assert.equal(await code(staff.c,week),403);assert.equal(await code(other.c,report),403);
  await goto(staff.p,'/__qa/os-navigation');
  await staff.p.locator('.t2m-simple-nav [data-delegated-capability="staff.usage.daily"]').waitFor({state:'visible'});
  assert.equal(await staff.p.locator('.t2m-simple-nav [data-delegated-capability="staff.usage.weekly"]').count(),0);
  await staff.p.locator('.t2m-simple-nav [data-delegated-capability="staff.usage.daily"]').click();
  await staff.p.frameLocator('[data-window-id="route:/backoffice/staff-usage/daily"] iframe').locator('body').getByText('Daily Screen Usage',{exact:false}).first().waitFor({state:'visible'});
  await goto(other.p,'/__qa/os-navigation');
  assert.equal(await other.p.locator('.t2m-simple-nav [data-delegated-capability]').count(),0);
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_staff_delegations WHERE staff_id=10 AND capability=?",[cap]),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='staff_permission_granted' AND entity_id=10 AND staff_id=1"),1);
  assert.ok(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_permission_authorised' AND staff_id=10")>=2);
  let replay=await postGrant(owner.c,{csrf:stale.csrf,revision:stale.revision,role:'staff',selected:cap,['starts['+cap+']']:today});
  assert.equal(replay.status(),409);
  // An actual account lifecycle change invalidates an existing grant, even if
  // the same old session and role later return. No resurrection.
  await db.execute('UPDATE staff_users SET is_active=0 WHERE id=10');
  assert.equal(await code(staff.c,report),403);
  await db.execute('UPDATE staff_users SET is_active=1 WHERE id=10');
  assert.equal(await code(staff.c,report),403);
  let f=await openGrant();assert.equal(await f.form.locator('input[value="'+cap+'"]').isChecked(),false);
  await f.form.locator('input[value="'+cap+'"]').check();
  await openDates(f.form,cap);
  await f.form.locator('[name="starts['+cap+']"]').fill(dayAfter(today));
  await f.form.locator('[name="ends['+cap+']"]').fill('');
  await f.form.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,report),403,'future grant is not effective');
  f=await openGrant();
  await openDates(f.form,cap);
  await f.form.locator('[name="starts['+cap+']"]').fill(dayBefore(today));
  await f.form.locator('[name="ends['+cap+']"]').fill(dayBefore(today));
  await f.form.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,report),403,'expired grant is not effective');
  f=await openGrant();
  await f.form.locator('input[value="'+cap+'"]').uncheck();
  await f.form.locator('input[value="'+weeklyCap+'"]').check();
  // Default new grants require no date entry.
  await f.form.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,report),403);assert.equal(await code(staff.c,week),200);
  f=await openGrant();await f.form.locator('input[value="'+weeklyCap+'"]').uncheck();
  await f.form.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,week),403);
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_staff_delegations WHERE staff_id=10"),0);
  assert.ok(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='staff_permission_revoked' AND entity_id=10")>=2);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_users WHERE id=10 AND role='staff' AND is_active=1"),1);
  // Additional Owner-only function for a Manager: actual contact list and CSV
  // using synthetic customer records. Never invoke the mail service.
  const contactPath='/backoffice/contact-lists';
  const contact=base+contactPath+'?category=mobile&preset=all';
  const contactCsv=base+contactPath+'/export.csv?category=mobile&preset=all';
  assert.equal(await code(manager.c,contact),403);
  assert.equal(await code(owner.c,contact),200);
  await goto(owner.p,'/backoffice/staff/2');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  const mf=owner.p.locator('#staff-responsibilities form');
  assert.equal(await mf.locator('input[name=selected]').count(),require('../src/services/tk2m-staff-delegations').CATALOG.filter(c=>require('../src/services/tk2m-staff-delegations').assignable('manager',c.key)).length);
  await mf.locator('input[value="contacts.prepare"]').check();
  // Default indefinite responsibility.
  await mf.getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  await goto(manager.p,contactPath+'?category=mobile&preset=all');
  await manager.p.getByText('Delegated preparation only',{exact:true}).waitFor();
  assert.equal(await manager.p.locator('#campaign-form').count(),0);
  assert.equal(await manager.p.locator('form[action$="/import-email"]').count(),0);
  assert.equal(await code(manager.c,contactCsv),200);
  assert.equal(await code(other.c,contact),403);
  for(const action of ['import-email','clear-import','test-email','send-email']){
    const denied=await manager.c.request.post(base+contactPath+'/'+action,{form:{subject:'synthetic-only'},maxRedirects:0});assert.equal(denied.status(),403);
  }
  await goto(manager.p,'/__qa/os-navigation');
  await manager.p.locator('.t2m-simple-nav [data-delegated-capability="contacts.prepare"]').waitFor({state:'visible'});
  await shot(manager.p,'delegated-manager-navigation');
  await goto(owner.p,'/backoffice/staff/2');
  await owner.p.getByRole('button',{name:'Permissions & Responsibilities',exact:true}).click();
  await owner.p.locator('#staff-responsibilities input[value="contacts.prepare"]').uncheck();
  await owner.p.locator('#staff-responsibilities').getByRole('button',{name:'Save responsibilities'}).click();
  await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(manager.c,contact),403);assert.equal(await code(manager.c,contactCsv),403);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_users WHERE id=2 AND role='manager'"),1);
  await goto(manager.p,'/__qa/os-navigation');
  await manager.p.locator('.t2m-simple-nav').waitFor();
  assert.equal(await manager.p.locator('.t2m-simple-nav [data-delegated-capability="contacts.prepare"]').count(),0);
  console.log('TK2M_MANAGER_CONTACT_DELEGATION_PASS: Owner-only preparation grant and revoke, unchanged Manager role, actual HTML and CSV, no mail endpoints or controls, navigation visible only when granted.');
  console.log('TK2M_INDIVIDUAL_STAFF_DELEGATION_BROWSER_PASS: actual owner profile grant, role preserved, named report+CSV, other staff denied, protected/forged/stale requests rejected, lifecycle/future/expiry/revocation enforced.');

  const contract=async(n)=>(await db.execute("SELECT DATE_FORMAT(previous_upgrade_date,'%Y-%m-%d') old,DATE_FORMAT(next_upgrade_date,'%Y-%m-%d') next,contract_term_months term FROM clients WHERE id=?",[n]))[0][0];
  // Navigate through the actual OS rather than opening standalone CRM pages.
  for(const actor of [owner,manager]){
   await goto(actor.p,'/__qa/os-navigation');
   const nav=actor.p.locator('.t2m-simple-nav');
   await nav.getByRole('button',{name:'Approvals',exact:true}).waitFor({state:'visible'});
   assert.equal(await nav.getByRole('button',{name:'Upgrades',exact:true}).count(),1);
   await nav.getByRole('button',{name:'Approvals',exact:true}).click();
   const win=actor.p.locator('[data-window-id="route:/approvals"]');
   const frame=win.frameLocator('iframe');
   await frame.getByRole('heading',{name:'Approval Centre',exact:true}).waitFor();
   assert.equal(await actor.p.locator('.t2m-os-window').count(),1);
   for(const [name,tab] of [['Client Claims','client_claims'],['History','history'],['All Pending','all']]){
    await frame.getByRole('link',{name:new RegExp(name)}).click();
    await frame.locator('.approval-centre-tabs a.active').filter({hasText:name}).waitFor();
    assert.equal(await actor.p.locator('.t2m-os-window').count(),1,'Approval tab created a duplicate window: '+tab);
    assert.equal(await win.getAttribute('aria-label'),'Approval Centre');
    assert.equal(new URL(actor.p.url()).pathname,'/__qa/os-navigation');
   }
   await shot(actor.p,'os-approval-single-window-'+(actor===owner?'owner':'manager'));
   await win.getByRole('button',{name:'Close',exact:true}).click();
   await actor.p.getByRole('button',{name:'Open approval centre',exact:true}).click();
   await frame.getByRole('heading',{name:'Approval Centre',exact:true}).waitFor();
   assert.equal(await actor.p.locator('.t2m-os-window').count(),1);
   await win.getByRole('button',{name:'Minimize',exact:true}).click();
   await nav.getByRole('button',{name:'Administration',exact:true}).click();
   const admin=actor.p.locator('[data-window-id="route:/backoffice"]');
   const adminFrame=admin.frameLocator('iframe');
   await adminFrame.locator('.t2m-admin-compact').waitFor();
   const layout=await adminFrame.locator('.t2m-admin-compact').evaluate(root=>{
     const links=[...root.querySelectorAll('a.t2m-admin-compact-link')];
     const bottom=Math.max(...links.map(a=>a.getBoundingClientRect().bottom));
     return {links:links.map(a=>({href:a.getAttribute('href'),height:a.getBoundingClientRect().height,name:a.getAttribute('aria-label')})),bottom,viewport:window.innerHeight,scrollWidth:document.documentElement.scrollWidth,width:window.innerWidth};
   });
   assert.equal(layout.links.length,actor===owner?26:20,'Every existing authorised launcher plus the permanent staff portfolio (and the Owner-only Backups screen) must be retained');
    assert.equal(layout.links.filter(a=>a.href.split('?')[0].endsWith('/backoffice/staff-client-portfolio')).length,1,'Permanent staff portfolio entry must be unique for management');
   assert.equal(layout.links.filter(a=>a.href.endsWith('/backoffice/daily-reminders')).length,actor===owner?1:0,'Daily Reminders entry must be unique and Owner-only');
   assert.equal(layout.links.filter(a=>a.href.endsWith('/backoffice/offsite-backup')).length,actor===owner?1:0,'Backups entry must be unique and Owner-only');
   assert.equal(new Set(layout.links.map(a=>a.href)).size,layout.links.length);
   assert.ok(layout.links.every(a=>a.height>=40&&a.height<=64&&a.name),'Compact readable targets');
   assert.ok(layout.bottom<=layout.viewport+2,'Administration must fit the actual OS frame: '+JSON.stringify(layout));
   assert.ok(layout.scrollWidth<=layout.width+2);
   await shot(actor.p,'compact-administration-'+(actor===owner?'owner':'manager'));
   await adminFrame.getByRole('link',{name:/Back to My Day/}).click();
   await actor.p.locator('[data-window-id="route:/backoffice"].is-minimized').waitFor({state:'attached'});
   assert.equal(await actor.p.locator('.t2m-os-window').count(),2);
   assert.equal(await actor.p.locator('.t2m-os-window:not(.is-minimized)').count(),0);
   assert.equal(await actor.p.locator('[data-window-id="route:/workspace"]').count(),0);
   await actor.p.locator('[data-taskbar-window="route:/approvals"]').click();
   await frame.getByRole('heading',{name:'Approval Centre',exact:true}).waitFor();
   await win.getByRole('button',{name:'Minimize',exact:true}).click();
   await nav.getByRole('button',{name:'Data Review',exact:true}).click();
   const review=actor.p.locator('[data-window-id="route:/data-review"]');
   await review.frameLocator('iframe').getByRole('link',{name:'My Day',exact:true}).click();
   await actor.p.locator('[data-window-id="route:/data-review"].is-minimized').waitFor({state:'attached'});
   assert.equal(await actor.p.locator('.t2m-os-window').count(),3);
   assert.equal(await actor.p.locator('.t2m-os-window:not(.is-minimized)').count(),0);
   assert.equal(new URL(actor.p.url()).pathname,'/__qa/os-navigation');
   assert.equal(await actor.p.locator('[data-window-id="route:/workspace"]').count(),0);
   await shot(actor.p,'os-return-my-day-'+(actor===owner?'owner':'manager'));
  }
  // Actual panel template at mobile/tablet and the reference desktop sizes.
  for(const width of [320,390,768,1150]){
   await owner.p.setViewportSize({width,height:820});
   await goto(owner.p,'/backoffice?panel=1');
   const result=await owner.p.locator('.t2m-admin-compact').evaluate(root=>{
     const links=[...root.querySelectorAll('a.t2m-admin-compact-link')];
     return {count:links.length,width:window.innerWidth,scroll:document.documentElement.scrollWidth,bottom:Math.max(...links.map(a=>a.getBoundingClientRect().bottom)),height:window.innerHeight,inside:links.every(a=>{const b=a.getBoundingClientRect();return b.left>=0&&b.right<=window.innerWidth+1&&b.height>=40;})};
   });
   assert.equal(result.count,25);assert.ok(result.inside,JSON.stringify(result));
   assert.ok(result.scroll<=result.width+2,JSON.stringify(result));
   if(width===1150)assert.ok(result.bottom<=result.height+2,JSON.stringify(result));
   await shot(owner.p,'compact-administration-'+width);
  }
  await owner.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_COMPACT_ADMIN_BROWSER_PASS: exact Owner/Manager launcher counts, actual OS frame fit, mobile 320/390/tablet 768/reference 1150 widths, no horizontal overflow.');
  console.log('TK2M_OS_RETURN_HOME_BROWSER_PASS: actual Administration and review template links preserve parent My Day and open windows.');
  await goto(staff.p,'/__qa/os-navigation');
  await staff.p.locator('.t2m-simple-nav').waitFor();
  assert.equal(await staff.p.getByRole('button',{name:'Approvals',exact:true}).count(),0);
  assert.equal(await staff.p.getByRole('button',{name:'Upgrades',exact:true}).count(),0);
  assert.equal(await staff.p.getByRole('button',{name:'Open approval centre',exact:true}).count(),0);
  console.log('TK2M_OS_APPROVAL_NAVIGATION_BROWSER_PASS: actual shell modules, owner/manager tabs, one window and staff menu restriction.');
  for(const actor of [owner,manager,staff]){
   await goto(actor.p,'/__qa/os-navigation');
   await actor.p.locator('.t2m-simple-nav').getByRole('button',{name:'Customers',exact:true}).click();
   const list=actor.p.locator('[data-window-id="route:/backoffice/clients"]');
   const listNav=list.frameLocator('iframe').locator('[data-tk2m-customer-navigation]');
   await listNav.locator('[aria-current="page"]').waitFor();
   assert.equal(await listNav.locator('[data-tk2m-customer-target="register"]').count(),actor===owner?1:0);
   // Actual OS and layout link navigation; synthetic list controls only.
   const listFrame=list.frameLocator('iframe');
   const listWindowCount=()=>actor.p.locator('[data-window-id^="route:/backoffice/clients"]').count();
   const addListLink=async target=>listFrame.locator('body').evaluate((body,href)=>{
    body.querySelector('#qa-customer-view-link')?.remove();
    const a=body.ownerDocument.createElement('a');a.id='qa-customer-view-link';a.href=href;a.textContent='Synthetic customer view';body.append(a);
   },target);
   const listView=()=>actor.p.evaluate(()=>new URL(document.querySelector('[data-window-id="route:/backoffice/clients"] iframe').contentWindow.location.href).searchParams.get('view'));
   const waitList=target=>actor.p.waitForFunction(expected=>{
    const frame=document.querySelector('[data-window-id="route:/backoffice/clients"] iframe');
    if(!frame)return false;const u=new URL(frame.contentWindow.location.href);
    return Object.entries(expected).every(([k,v])=>u.searchParams.get(k)===v);
   },target);
   await addListLink('/backoffice/clients?view=prospects&scope=mine&q=QA%20Only&page=2');
   await listFrame.locator('#qa-customer-view-link').click();
   await waitList({view:'prospects',scope:'mine',q:'QA Only',page:'2'});
   await listNav.locator('[aria-current="page"]').waitFor();
   assert.equal(await listWindowCount(),1,'Customers filters must reuse the canonical list window');
   if(actor!==staff){
    await addListLink('/backoffice/clients?view=prospects&scope=mine&qa_assignment_baseline=1');
    await listFrame.locator('#qa-customer-view-link').click();
    await waitList({view:'prospects',scope:'mine',qa_assignment_baseline:'1'});
    const currentAssignment=listFrame.locator('[data-assignment-form] select[name="assigned_staff_id"]');
    const saveAssignment=listFrame.locator('[data-assignment-form] .assignment-save-button');
    await currentAssignment.waitFor();
    assert.equal(await currentAssignment.inputValue(),'99');
    assert.equal(await currentAssignment.getAttribute('data-original-value'),'99');
    assert.match(await currentAssignment.locator('option:checked').textContent(),/unavailable \(current assignment\)/);
    assert.equal(await saveAssignment.isEnabled(),false,'Unavailable current assignment is not a new draft');
    const archiveTab=listFrame.locator('.client-tabs').getByRole('link',{name:/^Archived/});
    await currentAssignment.selectOption('10');
    assert.equal(await saveAssignment.isEnabled(),true);
    let unavailableDraftPrompt='';
    actor.p.once('dialog',async d=>{unavailableDraftPrompt=d.message();await d.dismiss();});
    await archiveTab.click();
    assert.match(unavailableDraftPrompt,/discard unsubmitted assignment or archive changes/);
    assert.equal(await currentAssignment.inputValue(),'10');
    await currentAssignment.selectOption('99');
    assert.equal(await saveAssignment.isEnabled(),false);
    await archiveTab.click();
    await waitList({view:'archived',scope:'mine'});
    assert.equal(await listWindowCount(),1,'Clean unavailable assignment must navigate without a discard warning');
    await addListLink('/backoffice/clients?view=prospects&scope=mine&q=QA%20Only&page=2');
    await listFrame.locator('#qa-customer-view-link').click();
    await waitList({view:'prospects',scope:'mine',q:'QA Only',page:'2'});
    await listNav.locator('[aria-current="page"]').waitFor();
    await listFrame.locator('body').evaluate(body=>{
     const form=body.ownerDocument.createElement('div');
     form.innerHTML='<form data-assignment-form><select id="qa-assignment" data-original-value="1"><option value="1">Original</option><option value="2">Unsaved</option></select></form><details open class="prospect-archive-form"><summary>Archive QA</summary><textarea id="qa-archive-reason" name="reason"></textarea></details>';body.append(form);
    });
    await addListLink('/backoffice/clients?view=archived&scope=mine');
    await listFrame.locator('#qa-assignment').selectOption('2');
    let prompt='';actor.p.once('dialog',async d=>{prompt=d.message();await d.dismiss();});
    await listFrame.locator('#qa-customer-view-link').click();
    assert.match(prompt,/discard unsubmitted assignment or archive changes/);
    assert.equal(await listView(),'prospects');assert.equal(await listFrame.locator('#qa-assignment').inputValue(),'2');assert.equal(await listWindowCount(),1);
    await listFrame.locator('#qa-assignment').selectOption('1');
    await listFrame.locator('#qa-archive-reason').fill('Synthetic unsaved archive reason');
    prompt='';actor.p.once('dialog',async d=>{prompt=d.message();await d.dismiss();});
    await listFrame.locator('#qa-customer-view-link').click();
    assert.match(prompt,/discard unsubmitted assignment or archive changes/);
    assert.equal(await listView(),'prospects');assert.equal(await listFrame.locator('#qa-archive-reason').inputValue(),'Synthetic unsaved archive reason');
    prompt='';actor.p.once('dialog',async d=>{prompt=d.message();await d.accept();});
    await listFrame.locator('#qa-customer-view-link').click();
    assert.match(prompt,/discard unsubmitted assignment or archive changes/);
   }else{
    await addListLink('/backoffice/clients?view=archived&scope=mine');
    await listFrame.locator('#qa-customer-view-link').click();
   }
   await waitList({view:'archived',scope:'mine'});await listNav.locator('[aria-current="page"]').waitFor();
   assert.equal(await listWindowCount(),1,'Archived and Prospects share one Customers window');
   assert.equal(await listFrame.locator('#qa-archive-reason').count(),0,'Accepted navigation discards synthetic draft only');
   await listNav.locator('[data-tk2m-customer-target="assignments"]').click();
   const assignments=actor.p.locator('[data-window-id="route:/clients/assignment-centre"]');
   const assignmentNav=assignments.frameLocator('iframe').locator('[data-tk2m-customer-navigation]');
   await assignmentNav.locator('[aria-current="page"]').filter({hasText:'Account Assignments'}).waitFor();
   assert.equal(await actor.p.locator('.t2m-os-window').count(),2);
   assert.equal(await assignmentNav.locator('[data-tk2m-customer-target="register"]').count(),actor===owner?1:0);
   const assignmentFrame=assignments.frameLocator('iframe');
   for(const label of ['My Accounts','My Claim History',...(actor===staff?[]:['All Assigned Accounts']),'Unassigned Accounts']){
    await assignmentFrame.locator('.assignment-centre-tabs').getByRole('link',{name:new RegExp(label)}).click();
    await assignmentFrame.locator('.assignment-centre-tabs a.active').filter({hasText:label}).waitFor();
    assert.equal(await actor.p.locator('[data-window-id^="route:/clients/assignment-centre"]').count(),1,'Assignment tabs must reuse one window');
   }
   await assignmentFrame.locator('.assignment-centre-filter input[name=q][type=search]').fill('No synthetic account matches this');
   await assignmentFrame.getByRole('button',{name:'Search',exact:true}).click();
   await assignmentFrame.getByRole('heading',{name:'No matching accounts',exact:true}).waitFor();
   assert.equal(await assignmentFrame.locator('.assignment-centre-filter input[name=q][type=search]').inputValue(),'No synthetic account matches this');
   assert.equal(await actor.p.locator('[data-window-id^="route:/clients/assignment-centre"]').count(),1);
   if(actor===owner){
    await assignmentNav.locator('[data-tk2m-customer-target="register"]').click();
    const register=actor.p.locator('[data-window-id="route:/master-register"]');
    const registerNav=register.frameLocator('iframe').locator('[data-tk2m-customer-navigation]');
    await registerNav.locator('[aria-current="page"]').filter({hasText:'Master Register'}).waitFor();
    await registerNav.locator('[data-tk2m-customer-target="records"]').click();
    assert.equal(await actor.p.locator('.t2m-os-window').count(),3,'Returning to Customers must reuse its existing window');
   } else {
    await assignmentNav.locator('[data-tk2m-customer-target="records"]').click();
    assert.equal(await actor.p.locator('.t2m-os-window').count(),2);
   }
   assert.equal(new URL(actor.p.url()).pathname,'/__qa/os-navigation');
   await shot(actor.p,'os-customer-navigation-'+(actor===owner?'owner':actor===manager?'manager':'staff'));
  }
  console.log('TK2M_OS_CUSTOMER_NAVIGATION_PHASE2A_BROWSER_PASS: actual shared partial and OS window manager, three role fixtures.');
  for(const width of [320,390,768,1280]){
   await owner.p.setViewportSize({width,height:900});
   await goto(owner.p,'/__qa/ownership-layout?panel=1');
   const form=owner.p.locator('#resolve-ownership');
   await form.waitFor({state:'visible'});
   const geometry=await form.evaluate(f=>{
    const box=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};};
    return {form:box(f),select:box(f.querySelector('select')),reason:box(f.querySelector('textarea')),intro:box(f.querySelector('.ownership-resolution-intro')),confirm:box(f.querySelector('.ownership-resolution-confirm')),button:box(f.querySelector('button')),check:box(f.querySelector('input[type=checkbox]')),columns:getComputedStyle(f).gridTemplateColumns,viewport:innerWidth};
   });
   const g=geometry;
   for(const k of ['select','reason','intro','confirm','button']){
    assert.ok(g[k].x>=g.form.x-1 && g[k].right<=g.form.right+1 && g[k].right<=width+1,'Ownership form '+k+' exceeds container at '+width+': '+JSON.stringify(g));
   }
   assert.ok(g.select.w>=Math.min(220,g.form.w-2),'Staff dropdown too narrow at '+width);
   assert.ok(g.reason.w>=Math.min(220,g.form.w-2)&&g.reason.h>=88,'Reason field too narrow or short at '+width);
   assert.ok(g.select.y>=g.intro.bottom&&g.reason.y>=g.intro.bottom,'Intro overlaps fields at '+width);
   assert.ok(g.confirm.y>=Math.max(g.select.bottom,g.reason.bottom)&&g.button.y>=g.confirm.bottom,'Confirmation or action overlaps fields at '+width);
   assert.ok(g.check.w>=18&&g.check.w<=24,'Checkbox expanded into text at '+width);
   if(width<=700)assert.ok(g.reason.y>=g.select.bottom,'Mobile fields did not stack at '+width);
   else assert.ok(g.reason.x>=g.select.right,'Desktop fields did not separate at '+width);
   await form.locator('select').selectOption('10');
   await form.locator('textarea').fill('Synthetic reason for layout test');
   await owner.p.locator('input[form="resolve-ownership"]').nth(0).check();
   await owner.p.locator('input[form="resolve-ownership"]').nth(1).check();
   await form.locator('input[name="confirm_resolution"]').check();
   assert.deepEqual(await form.evaluate(f=>new FormData(f).getAll('request_ids[]')),['1','2']);
   assert.equal(await form.evaluate(f=>f.checkValidity()),true);
   await shot(owner.p,'ownership-resolution-'+width);
   // Never submit; this is a visual/control test, not an assignment.
  }
  await owner.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_OWNERSHIP_RESOLUTION_LAYOUT_PASS: 320/390/768/1280 CSS px, actual template, controls, nonoverlapping fields and batch form association.');
  await goto(owner.p,'/upgrade-centre?panel=1');
  await owner.p.locator('#upgrade-periods input[value="overdue"]').check();await owner.p.locator('#upgrade-staff').selectOption('10');
  await owner.p.getByRole('button',{name:'Run report'}).click();await owner.p.waitForURL(u=>u.searchParams.get('staff_id')==='10');
  await has(owner.p,'2 upgrade lines in 1 account groups');
  await shot(owner.p,'01-owner-filtered-report');
  await owner.p.getByRole('button',{name:'Review and send CRM worklist',exact:true}).click();await wait(owner.p,'/upgrade-worklists/preview');
  assert.equal(new URL(owner.p.url()).searchParams.get('panel'),'1');
  await has(owner.p,'Confirm staff upgrade worklist');await has(owner.p,'QA Staff A');await shot(owner.p,'02-owner-review');
  await owner.p.reload();await has(owner.p,'Confirm staff upgrade worklist');
  assert.equal(await count('SELECT COUNT(*) n FROM staff_tasks'),0);
  await owner.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await owner.p.waitForURL(u=>/^\/upgrade-worklists\/\d+$/.test(u.pathname));
  const listId=Number(new URL(owner.p.url()).pathname.split('/').pop());
  const [[list]]=await db.execute('SELECT task_id FROM tk2m_upgrade_worklists WHERE id=?',[listId]);const taskId=Number(list.task_id);
  await has(owner.p,'2 new lines sent');assert.equal(await owner.p.getByRole('button',{name:'Save outcome to CRM'}).count(),0);
  await shot(owner.p,'03-owner-dispatched');
  const denied=await other.p.goto(base+'/upgrade-worklists/'+listId+'?panel=1');assert.equal(denied.status(),403);
  const deniedTask=await other.p.goto(base+'/tasks/'+taskId+'?panel=1');assert.equal(deniedTask.status(),403);
  const denyManage=await staff.p.goto(base+'/upgrade-centre?panel=1');assert.equal(denyManage.status(),403);
  // Dispatch a second allocation after the first, retaining the existing
  // worklist and deduplicating the original two opportunities.
  await addLine(103);
  await goto(owner.p,'/upgrade-centre?staff_id=10&window=overdue&panel=1');await has(owner.p,'3 upgrade lines in 1 account groups');
  await owner.p.getByRole('button',{name:'Review and send CRM worklist',exact:true}).click();await wait(owner.p,'/upgrade-worklists/preview');
  await owner.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await owner.p.waitForURL(u=>/^\/upgrade-worklists\/\d+$/.test(u.pathname)&&u.pathname!=='/upgrade-worklists/'+listId);
  const list2=Number(new URL(owner.p.url()).pathname.split('/').pop());
  const [[second]]=await db.execute('SELECT task_id FROM tk2m_upgrade_worklists WHERE id=?',[list2]);const task2=Number(second.task_id);
  await has(owner.p,'1 new lines sent');assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items'),3);
  const alerts=await require('../src/services/tk2m-staff-attention').pendingAlerts(db,10);
  assert.ok(alerts.some(x=>x.worklistId===listId&&x.title==='New upgrade worklist'));
  assert.ok(alerts.some(x=>x.worklistId===list2));
  // The actual legacy inbox shortcut goes straight to the same component,
  // not a task detail or a spreadsheet.
  await goto(staff.p,'/tasks?view=notifications&panel=1');
  await has(staff.p,'New CRM upgrade worklist: 2 lines');await shot(staff.p,'04-staff-received-notification');
  await staff.p.locator('.task-notification-card').filter({hasText:'New CRM upgrade worklist: 2 lines'}).click();
  await wait(staff.p,'/my-upgrades');assert.equal(new URL(staff.p.url()).searchParams.get('panel'),'1');
  await has(staff.p,'Synthetic Line 101');
  assert.equal(await count("SELECT COUNT(*) n FROM staff_tasks WHERE id=? AND seen_at IS NOT NULL",[taskId]),1);
  // Both My Day buttons open one inline section; no new page or popup.
  await goto(staff.p,'/workspace');
  const root=staff.p.locator('[data-home-upgrade-panel]');
  const top=staff.p.locator('[data-home-upgrades]');
  // My Upgrades lives in the top toolbar only; the old right-hand rail copy is gone (Stephan, 17 Dec 2026).
  assert.equal(await staff.p.locator('[data-home-upgrades-carry]').count(),0,'No leftover My Upgrades button in the right-hand rail');
  // The right-hand rail scrolls at every window size, and inner priority lists pass the wheel on.
  const rail=staff.p.locator('.t2m-home-carry-panel');
  for(const width of [1280,960,390]){
   await staff.p.setViewportSize({width,height:800});
   const css=await rail.evaluate(node=>({oy:getComputedStyle(node).overflowY,inner:[...node.querySelectorAll('.tk2m-prio-scroll')].map(e=>getComputedStyle(e).overscrollBehaviorY)}));
   assert.equal(css.oy,'auto',width+'px: right-hand rail must be scrollable');
   assert.ok(css.inner.every(v=>v==='auto'),width+'px: inner priority lists must not trap the mouse wheel');
  }
  await staff.p.setViewportSize({width:1280,height:900});
  const waitCount=async n=>staff.p.waitForFunction(expected=>[...document.querySelectorAll('[data-my-upgrade-count]')].length===1&&[...document.querySelectorAll('[data-my-upgrade-count]')].every(e=>e.textContent===String(expected)),n);
  await waitCount(3);assert.equal(await staff.p.locator('[data-home-quick-send]').count(),1);
  assert.equal(await staff.p.locator('[data-os-app="messages"]').first().isVisible(),true);
  await staff.p.locator('[data-home-priority-open]').filter({hasText:'1 upgrade lines are ready'}).first().click();
  await root.waitFor({state:'visible'});await has(staff.p,'Synthetic Line 103');
  assert.equal(new URL(staff.p.url()).pathname,'/workspace');
  await root.getByRole('button',{name:'Back to My Day'}).click();
  await root.waitFor({state:'hidden'});
  await top.click();await has(staff.p,'Synthetic Line 101');await shot(staff.p,'05-staff-myday-inline-upgrades');
  assert.equal(staff.c.pages().length,1);
  // Production's approved blue/white theme is independent of the OS colour
  // preference. Exercise the populated panel with the final theme stylesheet.
  for(const colorScheme of ['light','dark']){
   await staff.p.emulateMedia({colorScheme});
   for(const width of [320,390,768,1280]){
    await staff.p.setViewportSize({width,height:900});
    const result=await root.evaluate(panel=>{
     const rgb=value=>(value.match(/[\d.]+/g)||[]).map(Number);
     const luminance=parts=>parts.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);
     const surface=el=>{for(let p=el;p;p=p.parentElement){const parts=rgb(getComputedStyle(p).backgroundColor);if(parts.length>=3&&(parts.length===3||parts[3]===1))return parts;}return [255,255,255];};
     const bad=[];
     for(const el of panel.querySelectorAll('h2,h3,p,small,strong,span,label,button,a,input,select,textarea')){
      if(!el.getClientRects().length||el.disabled)continue;
      const fg=luminance(rgb(getComputedStyle(el).color)),bg=luminance(surface(el));
      const ratio=(Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05);
      if(!Number.isFinite(ratio)||ratio<4.5)bad.push({tag:el.tagName,ratio,text:el.textContent.trim().slice(0,60)});
     }
     return {bad,background:getComputedStyle(panel).backgroundColor,overflow:panel.scrollWidth>panel.clientWidth+2};
    });
    assert.equal(result.background,'rgb(255, 255, 255)',colorScheme+' '+width);
    assert.deepEqual(result.bad,[],colorScheme+' '+width+' insufficient contrast');
    assert.equal(result.overflow,false,colorScheme+' '+width+' horizontal overflow');
   }
  }
  await staff.p.emulateMedia({colorScheme:'light'});
  await staff.p.setViewportSize({width:1280,height:900});

  await goto(manager.p,'/upgrade-worklists?panel=1');await has(manager.p,'Upgrade Work Management');
  assert.equal(await count("SELECT COUNT(*) n FROM staff_tasks WHERE id IN (?,?) AND seen_at IS NOT NULL",[taskId,task2]),2);
  const items=(await db.execute('SELECT id,client_id,worklist_id FROM tk2m_upgrade_worklist_items ORDER BY client_id'))[0];
  const a=Number(items[0].id),b=Number(items[1].id),c=Number(items[2].id);
  await goto(manager.p,'/upgrade-worklists/'+listId+'?panel=1');assert.equal(await manager.p.getByRole('button',{name:'Save outcome to CRM'}).count(),0);
  const deniedQueue=await other.p.request.get(base+'/api/tk2m/my-upgrades?item='+a);assert.equal(deniedQueue.status(),404);
  const otherSummary=await (await other.p.request.get(base+'/api/tk2m/my-upgrades/summary')).json();assert.equal(otherSummary.summary.outstanding,0);
  const managerSummary=await (await manager.p.request.get(base+'/api/tk2m/my-upgrades/summary')).json();assert.equal(managerSummary.summary.outstanding,0);
  // Actual inline staff forms. Follow-up dates are projected into the existing
  // calendar, not copied into a separate task table.
  const tomorrow=new Date(Date.parse(d.today+'T00:00:00Z')+86400000).toISOString().slice(0,10);
  const save=async(outcome,expectedName,extra={})=>{
   const form=root.locator('[data-upgrade-form]');
   await form.locator('[name=outcome]').selectOption(outcome);
   await form.locator('[name=note]').fill('Synthetic outcome: '+outcome);
   for(const [key,value] of Object.entries(extra)){const input=form.locator('[name='+key+']');if(key==='term_months')await input.selectOption(value);else await input.fill(value);}
   await form.getByRole('button',{name:'Save & Next Customer'}).click();
   await has(staff.p,'Response saved in the CRM.');
   if(expectedName)await has(staff.p,expectedName);
   else await root.locator('.my-upgrades-empty').waitFor({state:'visible'});
   assert.equal(new URL(staff.p.url()).pathname,'/workspace');
  };
  const schedule=async(day,p=staff.p)=>{
   const res=await p.request.get(base+'/api/calendar/events?start='+day+'&end='+day+'&scope=mine');
   assert.equal(res.status(),200,await res.text());return (await res.json()).events.filter(e=>e.source==='upgrade-followup');
  };
  await save('contacted','Synthetic Line 102');
  assert.deepEqual(await contract(101),{old:d.old,next:d.due,term:24});await waitCount(3);
  assert.equal((await schedule(tomorrow)).filter(e=>e.sourceId===a).length,1);
  await save('no_answer','Synthetic Line 103');
  assert.deepEqual(await contract(102),{old:d.old,next:d.due,term:24});
  assert.equal((await schedule(tomorrow)).length,2);
  // Mobile while there is a real customer response form to use.
  await staff.p.setViewportSize({width:390,height:844});await shot(staff.p,'06-staff-mobile-active-queue');
  assert.equal(await root.evaluate(el=>el.scrollWidth<=el.clientWidth+2),true);
  {
   const edit=root.getByRole('link',{name:/Request an update/});
   assert.equal(await edit.getAttribute('href'),'/customers/103/propose-change');
   const form=root.locator('[data-upgrade-form]');
   await form.locator('[name=outcome]').selectOption('request_transfer');
   assert.equal(await form.locator('[name=destination]').isVisible(),true);
   await form.locator('[name=outcome]').selectOption('request_delete');
   assert.equal(await form.locator('[name=destination]').isVisible(),false);
   assert.equal(await form.locator('[name=follow_up_date]').isVisible(),false);
   await form.locator('[name=note]').fill('Synthetic cancellation evidence');
   await shot(staff.p,'06b-mobile-owner-request');
   assert.equal(await root.evaluate(el=>el.scrollWidth<=el.clientWidth+2),true);
   await form.locator('[data-upgrade-save]').click();
   await has(staff.p,'sent to the owner.');
   await root.locator('[data-upgrade-queue="requests"]').click();
   await has(staff.p,'Waiting for review. Calls paused.');
   assert.equal(await root.locator('[data-upgrade-form]').count(),0);
   const [[review]]=await db.query("SELECT id FROM staff_tasks WHERE assigned_to=1 AND related_client_id=103 AND status='unread'");
   const url='/tasks/'+Number(review.id);
   const decision={status:'completed',completion_note:'Synthetic decision to keep this record',panel:'1'};
   assert.equal((await manager.p.request.post(base+url+'/status',{form:decision})).status(),403);
   await goto(owner.p,url+'?panel=1');
   await has(owner.p,'Synthetic cancellation evidence');
   assert.equal(await owner.p.locator('a[href="/customers/103/360"]').count()>=1,true);
   await shot(owner.p,'06c-owner-linked-review');
   const completed=await owner.p.request.post(base+url+'/status?panel=1',{form:decision,maxRedirects:0});
   assert.ok([302,303].includes(completed.status()));
   await root.locator('[data-upgrade-queue="ready"]').click();
   await has(staff.p,'Check the decision before calling.');
   assert.deepEqual(await contract(103),{old:d.old,next:d.due,term:24});
   // The requester acknowledges the owner's reply. Keep the subsequent
   // worklist-only approval regression isolated from this ordinary task.
   await goto(owner.p,url+'?panel=1');
   await has(owner.p,'Synthetic decision to keep this record');
   const ack=await staff.p.request.post(base+url+'/accept?panel=1',{form:{panel:'1'},maxRedirects:0});
   assert.ok([302,303].includes(ack.status()));
   assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id=? AND workflow_state='accepted'",[review.id]),1);
   console.log('TK2M_UPGRADE_OWNER_REQUEST_BROWSER_PASS');
  }
  await staff.p.setViewportSize({width:1280,height:900});
  await save('declined',null);await waitCount(2);
  assert.deepEqual(await contract(103),{old:d.old,next:d.due,term:24});
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id=? AND workflow_state='awaiting_sender_ack'",[task2]),1);
  await root.locator('[data-upgrade-queue="retry"]').click();await has(staff.p,'Synthetic Line 101');
  await save('follow_up','Synthetic Line 102',{follow_up_date:d.today});
  assert.equal((await schedule(d.today)).filter(e=>e.sourceId===a).length,1);
  assert.equal((await schedule(tomorrow)).filter(e=>e.sourceId===a).length,0);
  assert.equal((await schedule(d.today,other.p)).length,0);
  await shot(staff.p,'07-staff-followup-saved');
  await root.locator('[data-upgrade-queue="follow_up"]').click();await has(staff.p,'Synthetic Line 101');
  await save('upgraded',null,{actual_upgrade_date:d.today,term_months:'24'});await waitCount(1);
  assert.deepEqual(await contract(101),{old:d.today,next:d.next24,term:24});
  assert.equal((await schedule(d.today)).length,0);
  assert.deepEqual(await contract(102),{old:d.old,next:d.due,term:24});
  await root.locator('[data-upgrade-queue="retry"]').click();await has(staff.p,'Synthetic Line 102');
  await save('upgraded',null,{actual_upgrade_date:d.today,term_months:'36'});await waitCount(0);
  assert.deepEqual(await contract(102),{old:d.today,next:d.next36,term:36});
  assert.equal((await schedule(tomorrow)).length,0);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id IN (?,?) AND workflow_state='awaiting_sender_ack'",[taskId,task2]),2);
  await shot(staff.p,'08-staff-all-allocations-resolved');
  await root.getByRole('button',{name:'Back to My Day'}).click();await root.waitFor({state:'hidden'});await waitCount(0);
  // A closed decline cannot be edited or dispatched again for the same cycle.
  const closedLine=await staff.p.request.get(base+'/api/tk2m/my-upgrades?item='+c);assert.equal(closedLine.status(),404);
  await goto(owner.p,'/approvals?tab=tasks&panel=1');
  await has(owner.p,'All individual upgrade lines have verified contract updates.');
  await has(owner.p,'All individual upgrade lines resolved: 0 successful, 1 declined.');
  assert.equal(await owner.p.getByRole('button',{name:'Return for More Work'}).count(),0);
  await shot(owner.p,'09-owner-review-completion');
  for(let k=0;k<2;k++){
   await owner.p.getByRole('button',{name:'Accept & Archive'}).first().click();
   await owner.p.waitForURL(u=>u.pathname==='/approvals'&&u.searchParams.get('updated')==='1');
   if(k===0)await goto(owner.p,'/approvals?tab=tasks&panel=1');
  }
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_workflow WHERE task_id IN (?,?) AND workflow_state='accepted'",[taskId,task2]),2);
  await goto(owner.p,'/approvals?tab=history&panel=1');await has(owner.p,'Accepted & Archived');await shot(owner.p,'10-owner-history');
  await goto(staff.p,'/tasks?view=archive&panel=1');await has(staff.p,'Accepted And Archived');await shot(staff.p,'11-staff-archive');
  await goto(owner.p,'/upgrade-worklists?panel=1');
  const summary=(await require('../src/services/tk2m-upgrade-worklists').dashboard(db,users.owner)).staff.find(x=>x.id===10);
  assert.equal(summary.total,3);assert.equal(summary.completed,2);assert.equal(summary.declined,1);assert.equal(summary.outstanding,0);
  // The all-dates dashboard includes the next verified 24/36-month cycles.
  // They are new future opportunities; only the declined current cycle is excluded.
  assert.equal(summary.not_sent,2);assert.equal(summary.overdue_not_sent,0);
  await shot(owner.p,'12-owner-final-dashboard');
  console.log('TK2M_MY_DAY_UPGRADES_BROWSER_PASS: both inline buttons, notification shortcut, two allocations, live counters, retry/follow-up calendar projection, decline resolution and 24/36-month successful outcomes.');
  // Daily reporting is based on recorded event time, not the contract date or
  // only the latest outcome. The same line can have several legitimate actions.
  const rowValues=async p=>p.locator('#daily-upgrade-summary tr[data-staff-id="10"] td').allTextContents();
  await has(owner.p,'Daily staff upgrade activity');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['6','3','1','1','1','1','2']);
  assert.deepEqual((await owner.p.locator('#daily-upgrade-summary tr[data-staff-id="20"] td').allTextContents()).slice(0,7),['0','0','0','0','0','0','0']);
  assert.equal(await owner.p.locator('#daily-upgrade-events tbody tr').count(),6);
  await has(owner.p,'Synthetic outcome: contacted');await has(owner.p,'Synthetic outcome: follow_up');
  await shot(owner.p,'14-owner-daily-all-responses');
  await goto(manager.p,'/upgrade-worklists?panel=1');assert.deepEqual((await rowValues(manager.p)).slice(0,7),['6','3','1','1','1','1','2']);
  await goto(staff.p,'/upgrade-worklists?panel=1&activity_day='+d.today);
  assert.equal(await staff.p.locator('#daily-upgrade-activity').count(),0);
  // Only on disposable CI data: move one historical event across midnight to
  // prove date selection and separation from today's later outcome.
  const yesterday=new Date(Date.parse(d.today+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  await db.execute("UPDATE tk2m_upgrade_worklist_events SET recorded_at=CONCAT(?,' 23:59:59') WHERE item_id=? AND outcome='contacted'",[yesterday,a]);
  await goto(owner.p,'/upgrade-worklists?panel=1');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['5','3','0','1','1','1','2']);
  await owner.p.locator('#activity-day').fill(yesterday);
  await owner.p.getByRole('button',{name:'View activity'}).click();
  await owner.p.waitForURL(u=>u.searchParams.get('activity_day')===yesterday);
  assert.equal(new URL(owner.p.url()).searchParams.get('panel'),'1');
  assert.deepEqual((await rowValues(owner.p)).slice(0,7),['1','1','1','0','0','0','0']);
  assert.equal(await owner.p.locator('#daily-upgrade-events tbody tr').count(),1);
  await has(owner.p,'23:59:59');
  await shot(owner.p,'15-owner-previous-day-activity');
  const invalid=await owner.p.goto(base+'/upgrade-worklists?activity_day=2099-01-01');assert.equal(invalid.status(),400);
  await goto(owner.p,'/upgrade-worklists?activity_day=2000-01-01');await has(owner.p,'No upgrade responses recorded on this date.');
  console.log('TK2M_DAILY_UPGRADE_ACTIVITY_PASS: management date filter, all outcomes, repeat attempts vs unique lines, actual actor, zero activity, historical midnight boundary and staff privacy.');

  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_events'),6);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='upgrade_worklist_contract_completed'"),2);
  // The declined contract is still contractually due, but its current
  // allocated opportunity is closed and must not be sent again.
  await goto(owner.p,'/upgrade-centre?staff_id=10&window=overdue&panel=1');await has(owner.p,'1 upgrade lines in 1 account groups');
  await owner.p.getByRole('button',{name:'Review and send CRM worklist',exact:true}).click();await wait(owner.p,'/upgrade-worklists/preview');
  await owner.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();await owner.p.waitForURL(u=>u.pathname==='/upgrade-worklists'&&u.searchParams.get('existing')==='1');
  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items'),3);assert.equal(await count('SELECT COUNT(*) n FROM staff_tasks'),3);
  assert.equal(await count('SELECT COUNT(*) n FROM staff_tasks t JOIN tk2m_upgrade_worklists w ON w.task_id=t.id'),2);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_tasks WHERE related_client_id=103 AND assigned_to=1 AND created_by=10 AND status='completed'"),1);
  await staff.p.setViewportSize({width:390,height:844});await goto(staff.p,'/upgrade-worklists/'+listId+'?panel=1');await shot(staff.p,'13-staff-mobile-completed');
  assert.equal(await staff.p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  // Regression for the exact production 500: a CRM record supplied under
  // EJS's reserved "client" render option disables the include helper.
  // Exercise full actual Customer 360 pages, not just a navigation partial.
  await db.query("UPDATE customer_accounts SET assigned_staff_id=10 WHERE id=1");
  await db.query("INSERT INTO clients(id,client_name,cell_number,is_active,lifecycle_status,line_status) VALUES(990,'Synthetic Prospect','0700000990',1,'prospect','active')");
  await db.query("INSERT INTO client_assignments(client_id,assigned_staff_id,is_active) VALUES(990,10,1)");
  for(const actor of [owner,manager,staff]){
   await actor.p.setViewportSize({width:1280,height:900});
   await goto(actor.p,'/__qa/os-navigation');
   const search=actor.p.locator('#os-global-search');
   const opened=actor.p.waitForResponse(r=>new URL(r.url()).pathname==='/customers/990/360' && r.request().resourceType()==='document');
   await search.fill('0700000990');
   assert.equal((await opened).status(),200,'Exact telephone search must open the actual Customer 360 route');
   const prospect=actor.p.locator('[data-window-id="customer:990"]').frameLocator('iframe');
   await prospect.getByRole('heading',{name:'Synthetic Prospect',exact:true}).waitFor();
   await prospect.locator('[data-tk2m-customer-navigation] [aria-current="page"]').filter({hasText:'Customer 360'}).waitFor();
   assert.equal(await prospect.locator('[data-tk2m-customer-target="register"]').count(),actor===owner?1:0);
   assert.equal(await prospect.getByRole('heading',{name:'This prospect is already a customer record in Talk2Me'}).count(),1);
   assert.equal(await prospect.getByRole('heading',{name:'Account Lines',exact:true}).count(),1);
   assert.equal(await prospect.getByRole('heading',{name:'Server error',exact:true}).count(),0);
   await shot(actor.p,'customer360-prospect-'+(actor===owner?'owner':actor===manager?'manager':'staff'));
   // Also exercise the click path from multiple telephone-prefix results.
   await goto(actor.p,'/__qa/os-navigation');
   await actor.p.locator('#os-global-search').fill('070000010');
   const result=actor.p.locator('#os-search-results button').filter({hasText:'Synthetic Line 101'});
   await result.waitFor({state:'visible'});
   const linked=actor.p.waitForResponse(r=>new URL(r.url()).pathname==='/customers/101/360' && r.request().resourceType()==='document');
   await result.click();
   assert.equal((await linked).status(),200);
   const customer=actor.p.locator('[data-window-id="customer:101"]').frameLocator('iframe');
   await customer.getByRole('heading',{name:'Synthetic Line 101',exact:true}).waitFor();
   await customer.locator('[data-tk2m-customer-navigation] [aria-current="page"]').filter({hasText:'Customer 360'}).waitFor();
   assert.ok(await customer.getByText('Synthetic Line 102',{exact:true}).count()>0,'Linked account lines must remain visible');
   assert.equal(await customer.getByRole('link',{name:'Edit Line',exact:true}).count(),0);
   assert.equal(await customer.getByRole('link',{name:'Edit Customer Details',exact:true}).count(),1);
   assert.equal(await customer.getByRole('link',{name:'Request Line Change',exact:true}).count(),actor===staff?1:0);
   assert.equal(new URL(actor.p.url()).pathname,'/__qa/os-navigation');
   await shot(actor.p,'customer360-linked-'+(actor===owner?'owner':actor===manager?'manager':'staff'));
  }
  console.log('TK2M_CUSTOMER360_SEARCH_BROWSER_PASS: full production detail route and template, exact-number auto-open and result click, three roles, prospect and linked account records.');
  // Actual linked-account navigation and actual Details write route. Synthetic
  // form inputs, invalid email, duplicate protection, persistence and return.
  exerciseOsEntry=true;
  await db.query("UPDATE clients SET cell_number_normalised='27700000990' WHERE id=990");
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,email,is_active,lifecycle_status,line_status) VALUES(989,'Synthetic Other Prospect','0700000989','27700000989','duplicate@example.invalid',1,'prospect','active')");
  for(const actor of [owner,manager,staff]){
   // An ordinary bookmarked page, even with panel=1, opens the OS rather than
   // the classic sidebar, and its child route still enforces existing auth.
   await goto(actor.p,'/customers/990/360?panel=1');
   const recordWin=actor.p.locator('[data-window-id="customer:990"]');
   const prospect=recordWin.frameLocator('iframe');
   await prospect.getByRole('heading',{name:'Synthetic Prospect',exact:true}).waitFor();
   assert.equal(new URL(actor.p.url()).pathname,'/workspace');
   assert.equal(await actor.p.locator('.command-sidebar').count(),0);
   assert.equal(await actor.p.locator('.t2m-os-window').count(),1);
   // Open real edit form, leave unsaved text and return without a second record.
   await prospect.getByRole('link',{name:'Edit Customer Details',exact:true}).click();
   const editWin=actor.p.locator('[data-window-id="route:/customers/990/details"]');
   const edit=editWin.frameLocator('iframe');
   await edit.getByRole('heading',{name:'Edit Customer Details',exact:true}).waitFor();
   assert.equal(await edit.locator('input[name=account_number]').count(),actor===staff?0:1);
   const name=edit.locator('input[name=client_name]');
   await name.fill('Synthetic unfinished draft');
   await edit.locator('input[name=email]').fill('invalid-email');
   assert.equal(await edit.locator('input[name=email]').evaluate(el=>el.checkValidity()),false);
   await edit.getByRole('link',{name:/Back to Customer 360/}).click();
   await prospect.getByRole('heading',{name:'Synthetic Prospect',exact:true}).waitFor();
   assert.equal(await actor.p.locator('[data-window-id="customer:990"]').count(),1);
   assert.equal(await actor.p.locator('[data-window-id="route:/customers/990/360"]').count(),0);
   await recordWin.getByRole('button',{name:'Minimize',exact:true}).click();
   await actor.p.locator('[data-taskbar-window="route:/customers/990/details"]').click();
   assert.equal(await name.inputValue(),'Synthetic unfinished draft','Unsaved edit must survive returning to the record');
   await edit.locator('input[name=email]').fill('duplicate@example.invalid');
   const duplicate=actor.p.waitForResponse(r=>new URL(r.url()).pathname==='/customers/990/details' && r.request().method()==='POST');
   await edit.getByRole('button',{name:'Save Customer Details',exact:true}).click();
   assert.equal((await duplicate).status(),409);
   await edit.getByRole('heading',{name:'Possible existing customer found',exact:true}).waitFor();
   const [[before]]=await db.query('SELECT client_name,email,account_id FROM clients WHERE id=990');
   assert.equal(before.client_name,'Synthetic Prospect');assert.equal(before.account_id,null);
   // Successful save returns to the existing Customer 360 and closes ONLY
   // the completed form; no customer row or linked record is recreated.
   await edit.locator('input[name=client_name]').fill('Synthetic Prospect');
   await edit.locator('input[name=email]').fill('verified-'+(actor===owner?'owner':actor===manager?'manager':'staff')+'@example.invalid');
   await edit.locator('input[name=city_town]').fill('Synthetic Town');
   const saved=actor.p.waitForResponse(r=>new URL(r.url()).pathname==='/customers/990/details' && r.request().method()==='POST');
   await edit.getByRole('button',{name:'Save Customer Details',exact:true}).click();
   assert.equal((await saved).status(),302);
   await editWin.waitFor({state:'detached'});
   await recordWin.frameLocator('iframe').getByRole('heading',{name:'Synthetic Prospect',exact:true}).waitFor();
   const [[after]]=await db.query('SELECT client_name,email,city_town,account_id FROM clients WHERE id=990');
   assert.equal(after.client_name,'Synthetic Prospect');
   assert.equal(after.email,'verified-'+(actor===owner?'owner':actor===manager?'manager':'staff')+'@example.invalid');
   assert.equal(after.city_town,'Synthetic Town');assert.equal(after.account_id,null);
   assert.equal(await actor.p.locator('.t2m-os-window').count(),1);
   await shot(actor.p,'customer-details-save-'+(actor===owner?'owner':actor===manager?'manager':'staff'));
  }
  // Both legacy management entry and ordinary edit share one form and write contract.
  for(const actor of [owner,manager]){
   const legacy=await actor.c.request.get(base+'/backoffice/clients/990/edit?panel=1',{maxRedirects:0});
   assert.equal(legacy.status(),302);assert.equal(legacy.headers().location,'/customers/990/details?panel=1');
   const oldDraft=await actor.c.request.post(base+'/backoffice/clients/990',{form:{client_name:'Must not save legacy draft'},maxRedirects:0});assert.equal(oldDraft.status(),403);
  }
  assert.equal(await code(staff.c,base+'/backoffice/clients/990/edit'),403);
  // Canonical and legacy editor entry points must keep the same unsaved
  // window. Cancel rejects or discards only that exact draft after confirmation.
  await goto(owner.p,'/customers/990/360');
  const cancelRecord=owner.p.locator('[data-window-id="customer:990"]');
  await cancelRecord.frameLocator('iframe').getByRole('link',{name:'Edit Customer Details',exact:true}).click();
  const cancelWindow=owner.p.locator('[data-window-id="route:/customers/990/details"]'),cancelFrame=cancelWindow.frameLocator('iframe');
  await cancelFrame.getByLabel('Display / customer name',{exact:true}).fill('Synthetic cancel draft');
  await owner.p.evaluate(()=>window.Talk2MeOS.openRoute('/backoffice/clients/990/edit','Edit Line'));
  assert.equal(await cancelWindow.count(),1);
  assert.equal(await cancelFrame.getByLabel('Display / customer name',{exact:true}).inputValue(),'Synthetic cancel draft');
  // Require the actual confirmation dialog, not merely a click that might
  // race script readiness and navigate without asking.
  const cancelButton=cancelFrame.getByRole('button',{name:'Cancel',exact:true});
  await cancelButton.waitFor({state:'visible'});
  assert.equal(await cancelButton.getAttribute('type'),'button');
  for(let attempt=0;attempt<3;attempt++){
   const dialog=owner.p.waitForEvent('dialog');
   const click=cancelButton.click();
   const observed=await dialog;
   assert.match(observed.message(),/Discard unsaved changes to this customer/);
   await observed.dismiss();await click;
   assert.equal(await cancelFrame.getByLabel('Display / customer name',{exact:true}).inputValue(),'Synthetic cancel draft');
  }
  const acceptedDialog=owner.p.waitForEvent('dialog');
  const acceptedClick=cancelButton.click();
  const observed=await acceptedDialog;
  assert.match(observed.message(),/Discard unsaved changes to this customer/);
  await observed.accept();await acceptedClick;
  await cancelWindow.waitFor({state:'detached'});
  await cancelRecord.frameLocator('iframe').getByRole('heading',{name:'Synthetic Prospect',exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=990 AND client_name='Synthetic Prospect'"),1);
  // Canonical editor: actual HTTP routes, MariaDB transactions and real forms.
  // These independent records exist ONLY in the disposable CI database.
  await db.query("INSERT INTO customer_accounts(id,display_name,account_number,account_number_normalised,account_status,assigned_staff_id) VALUES(900001,'Synthetic editor account','QA-EDITOR','QA-EDITOR','active',10)");
  await db.query("INSERT INTO clients(id,account_id,account_number,client_name,cell_number,cell_number_normalised,email,is_active,lifecycle_status,line_status,previous_upgrade_date,next_upgrade_date,upgrade_date,contract_term_months,account_authority_status,monthly_invoice_amount) VALUES(900001,900001,'QA-EDITOR','Synthetic editor line A','0700900001','27700900001','editor-a@example.invalid',1,'client','active','2024-02-29','2026-02-28','2026-02-28',24,'unknown',0),(900002,900001,'QA-EDITOR','Synthetic editor line B','0700900002','27700900002','editor-b@example.invalid',1,'client','active','2024-12-31','2027-12-31','2027-12-31',36,'unknown',125),(900003,NULL,NULL,'Synthetic unlinked editor prospect','0700900003','27700900003','editor-c@example.invalid',1,'prospect','unknown',NULL,NULL,NULL,24,NULL,NULL),(900004,NULL,NULL,'Synthetic independent editor prospect','0700900004','27700900004','editor-d@example.invalid',1,'prospect','unknown',NULL,NULL,NULL,24,NULL,NULL)");
  await db.query("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active,assigned_by) VALUES(900001,'QA-EDITOR',10,1,1),(900002,'QA-EDITOR',10,1,1),(900003,NULL,10,1,1)");
  const editorPath=id=>'/customers/'+id+'/details';
  const editorForm=async(actor,id,suffix='?panel=1')=>{
   await goto(actor.p,editorPath(id)+suffix);
   return actor.p.locator('form[action$="'+editorPath(id)+'"]').evaluate(el=>Object.fromEntries(new FormData(el)));
  };
  const editorToken=f=>({customer_edit_csrf:f.customer_edit_csrf,customer_edit_revision:f.customer_edit_revision,panel:'1'});
  const editorPost=(actor,id,form,pathOverride)=>actor.c.request.post(base+(pathOverride||editorPath(id)),{form,maxRedirects:0});
  const editorRows=async()=> (await db.query('SELECT * FROM clients WHERE id IN (900001,900002,900003,900004) ORDER BY id'))[0];
  const initialEditorRows=await editorRows();
  const ownEdit=await editorForm(owner,900001);
  assert.equal(await owner.p.getByRole('button',{name:'Archive Client Line',exact:true}).count(),1);
  assert.equal(ownEdit.monthly_invoice_amount,'0.00');
  const mgrEdit=await editorForm(manager,900001);
  assert.equal(await manager.p.getByRole('button',{name:'Archive Client Line',exact:true}).count(),0);
  const staffEdit=await editorForm(staff,900001);
  assert.equal(Object.hasOwn(staffEdit,'lead_status'),false);
  assert.equal(Object.hasOwn(staffEdit,'account_number'),false);
  for(const actor of [owner,manager,staff]){
   for(const width of [320,390,768]){
    await actor.p.setViewportSize({width,height:850});
    assert.ok(await actor.p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),'Canonical editor must not overflow '+width);
    const name=actor.p.getByLabel('Display / customer name',{exact:true});await name.focus();
    assert.equal(await name.evaluate(e=>document.activeElement===e),true);
    await actor.p.keyboard.press('Tab');
    assert.equal(await actor.p.getByLabel('Customer type',{exact:true}).evaluate(e=>document.activeElement===e),true);
   }
   await actor.p.setViewportSize({width:1280,height:900});
  }
  assert.equal((await editorPost(staff,900001,{...editorToken(staffEdit),lead_status:'converted'})).status(),403);
  assert.equal((await editorPost(manager,900001,{...editorToken(mgrEdit),lifecycle_status:'inactive'})).status(),409);
  assert.equal((await editorPost(owner,900001,{...editorToken(ownEdit),account_number:'QA-OTHER'})).status(),409);
  assert.equal((await editorPost(owner,900001,{...editorToken(ownEdit),main_contact_name:'Synthetic authorised person',main_contact_number:'0700900999',account_authority_status:'confirmed'})).status(),409,'Explicit account scope required');
  assert.deepEqual(await editorRows(),initialEditorRows);
  // An old or simultaneous form may not overwrite a new committed edit.
  assert.equal((await editorPost(owner,900001,{...editorToken(ownEdit),city_town:'Synthetic edited town'},'/backoffice/clients/900001')).status(),302);
  assert.equal((await editorPost(manager,900001,{...editorToken(mgrEdit),notes:'Stale edit'})).status(),409);
  let current=await editorRows();
  assert.equal(current[0].city_town,'Synthetic edited town');assert.equal(current[0].notes,initialEditorRows[0].notes);
  assert.deepEqual(current[1],initialEditorRows[1]);
  assert.equal(String(current[0].monthly_invoice_amount),'0.00');
  assert.deepEqual([current[0].previous_upgrade_date,current[0].next_upgrade_date,current[0].upgrade_date],[initialEditorRows[0].previous_upgrade_date,initialEditorRows[0].next_upgrade_date,initialEditorRows[0].upgrade_date]);
  const freshAuthority=await editorForm(owner,900001);
  const authorityInput={...editorToken(freshAuthority),main_contact_name:'Synthetic authorised person',main_contact_number:'0700900999',account_authority_status:'confirmed',authority_scope:'account'};
  // Force a real audit write failure after the sibling update. Everything
  // must roll back as one MariaDB transaction, including the other line.
  await db.query("CREATE TRIGGER qa_editor_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW BEGIN IF NEW.entity_id=900001 AND NEW.action_type='customer_details_updated' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Synthetic editor audit failure'; END IF; END");
  try{
   const beforeFailure=await editorRows();
   assert.equal((await editorPost(owner,900001,authorityInput)).status(),500);
   assert.deepEqual(await editorRows(),beforeFailure);
  }finally{await db.query('DROP TRIGGER qa_editor_audit_failure');}
  assert.equal((await editorPost(owner,900001,authorityInput)).status(),302);
  current=await editorRows();
  assert.equal(current[0].account_authority_status,'confirmed');assert.equal(current[1].account_authority_status,'confirmed');
  assert.equal(current[1].main_contact_name,'Synthetic authorised person');
  assert.equal(Number(current[1].authority_verified_by),1);
  assert.deepEqual([current[1].client_name,current[1].cell_number,current[1].previous_upgrade_date,current[1].next_upgrade_date,current[1].contract_term_months],[initialEditorRows[1].client_name,initialEditorRows[1].cell_number,initialEditorRows[1].previous_upgrade_date,initialEditorRows[1].next_upgrade_date,36]);
  assert.equal(await count("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (900001,900002) AND assigned_staff_id=10 AND is_active=1"),2);
  // An ordinary staff member cannot forge a duplicate confirmation.
  const duplicateDraft=await editorForm(staff,900004);
  const duplicateInput={...editorToken(duplicateDraft),email:'editor-a@example.invalid'};
  const collision=await editorPost(staff,900004,{...duplicateInput,confirm_duplicate:'1'});
  assert.equal(collision.status(),409);
  const seal=(await collision.text()).match(/name="confirm_duplicate" value="([a-f0-9]{64})"/)?.[1];assert.ok(seal);
  assert.equal((await editorPost(staff,900004,{...duplicateInput,notes:'Changed intent',confirm_duplicate:seal})).status(),409);
  assert.equal((await editorPost(staff,900004,{...duplicateInput,confirm_duplicate:seal})).status(),302);
  // Existing continuation resolves the official link without replacing the
  // prospect or its assignment; do not actually create another service here.
  const continuation=await editorForm(manager,900003,'?account_required=mobile&panel=1');
  assert.equal(await manager.p.getByRole('button',{name:'Save & Continue to Add Mobile Line',exact:true}).count(),1);
  const continued=await editorPost(manager,900003,{...editorToken(continuation),account_number:'QA-EDITOR',next_service:'mobile'});
  assert.equal(continued.status(),302);assert.equal(continued.headers().location,'/customers/900003/add-mobile?panel=1');
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=900003 AND account_id=900001 AND account_number='QA-EDITOR'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM client_assignments WHERE client_id=900003 AND assigned_staff_id=10 AND account_number='QA-EDITOR' AND is_active=1"),1);
  const conversion=await editorForm(staff,900003);
  assert.equal((await editorPost(staff,900003,{},'/customers/900003/convert-to-client')).status(),403);
  assert.equal((await editorPost(staff,900003,editorToken(conversion),'/customers/900003/convert-to-client')).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=900003 AND lifecycle_status='client' AND lead_status='converted'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id IN (900001,900002,900003,900004)"),4);
  // Independent records concurrently propose the same new contact value.
  // Exactly one commit is permitted before a genuine duplicate review.
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,is_active,lifecycle_status,line_status) VALUES(900005,'Synthetic concurrent A','0700900005','27700900005',1,'prospect','unknown'),(900006,'Synthetic concurrent B','0700900006','27700900006',1,'prospect','unknown')");
  const competingA=await editorForm(owner,900005),competingB=await editorForm(manager,900006);
  const competing=await Promise.all([editorPost(owner,900005,{...editorToken(competingA),email:'editor-race@example.invalid'}),editorPost(manager,900006,{...editorToken(competingB),email:'editor-race@example.invalid'})]);
  assert.deepEqual(competing.map(r=>r.status()).sort(),[302,409]);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id IN (900005,900006) AND email='editor-race@example.invalid'"),1);
  assert.match(await competing.find(r=>r.status()===409).text(),/Possible existing customer found/);
  const [[identityLockCheck]]=await db.query("SELECT IS_FREE_LOCK(CONCAT('tk2m:edit:',LEFT(SHA2(CONCAT('[',JSON_QUOTE(DATABASE()),',',JSON_QUOTE('email'),',',JSON_QUOTE('editor-race@example.invalid'),']'),256),48))) free");
  assert.equal(Number(identityLockCheck.free),1,'Identity lock released after success and duplicate review');
  const fixedAlias=await manager.c.request.get(base+'/backoffice/clients/900006/edit?account_required=fixed&panel=1',{maxRedirects:0});
  assert.equal(fixedAlias.headers().location,'/customers/900006/details?account_required=fixed&panel=1');
  console.log('TK2M_CANONICAL_CUSTOMER_EDITOR_TRANSACTION_PASS: role and alias guards, stale writes, date/zero preservation, exact duplicate seal, authority rollback and readback, sibling/assignment protection, continuation, conversion');
  // Actual current ownership evidence, not the latest mobile assignment.
  await db.query("UPDATE customer_accounts SET assigned_staff_id=20 WHERE id=1");
  await goto(owner.p,'/clients/assignment-centre?view=review&q=QA-ACCOUNT');
  const evidenceFrame=owner.p.locator('[data-window-id="route:/clients/assignment-centre"]').frameLocator('iframe');
  const evidenceCard=evidenceFrame.locator('.assignment-client-card').filter({hasText:'Synthetic Line 101'});
  await evidenceCard.getByText('Conflicting ownership evidence',{exact:true}).waitFor();
  await evidenceCard.getByText('QA Staff A — Mobile lines',{exact:true}).waitFor();
  await evidenceCard.getByText('QA Staff B — Main account',{exact:true}).waitFor();
  await shot(owner.p,'canonical-ownership-evidence-conflict');
  await goto(owner.p,'/clients/assignment-centre?view=manage&q=QA-ACCOUNT');
  await evidenceFrame.getByText('Resolve conflicting evidence before transferring.',{exact:true}).waitFor();
  assert.equal(await evidenceFrame.locator('form[action$="/ownership"]').count(),0);
  await goto(owner.p,'/clients/assignment-centre?view=review&q=QA-ACCOUNT');
  const evidenceResolution=evidenceFrame.locator('.assignment-client-card').filter({hasText:'Synthetic Line 101'});
  await evidenceResolution.getByText('Resolve account ownership evidence',{exact:true}).click();
  const evidenceForm=evidenceResolution.locator('form[action="/accounts/1/ownership"]');
  assert.equal(await evidenceForm.locator('input[name=operation]').inputValue(),'reconcile');
  await evidenceForm.locator('select[name=staff_id]').selectOption('10');
  await evidenceForm.locator('input[name=reason]').fill('Synthetic browser decision');
  await evidenceForm.locator('input[name=confirm]').check();
  await shot(owner.p,'canonical-ownership-resolution-form');
  // This early fixture does not mount all transaction tables; the real
  // canonical write is exercised against the complete MariaDB fixture.
  await db.query("UPDATE customer_accounts SET assigned_staff_id=10 WHERE id=1");
  await goto(owner.p,'/clients/assignment-centre?view=review&q=QA-ACCOUNT');
  await evidenceFrame.getByRole('heading',{name:'No matching accounts'}).waitFor();
  console.log('TK2M_CANONICAL_OWNERSHIP_EVIDENCE_BROWSER_PASS');
  // Link-to-record and search-to-record identities must be identical while
  // distinct mobile lines remain distinct records.
  await goto(owner.p,'/clients/assignment-centre?view=all');
  const assignment=owner.p.locator('[data-window-id="route:/clients/assignment-centre"]');
  const af=assignment.frameLocator('iframe');
  const main=af.locator('.assignment-client-card').filter({hasText:'Synthetic Line 101'}).getByRole('link',{name:'Open Main Account',exact:true});
  await main.click();
  const line1=owner.p.locator('[data-window-id="customer:101"]');
  await line1.frameLocator('iframe').getByRole('heading',{name:'Synthetic Line 101',exact:true}).waitFor();
  await line1.locator('.t2m-os-window-title strong').filter({hasText:'Synthetic Line 101 · 0700000101 · #101'}).waitFor();
  assert.equal(await line1.getAttribute('aria-label'),'Synthetic Line 101 · 0700000101 · #101');
  assert.equal(await owner.p.locator('[data-taskbar-window="customer:101"] .t2m-taskbar-detail').textContent(),'0101 · #101');
  await line1.getByRole('button',{name:'Minimize',exact:true}).click();
  await assignment.getByRole('button',{name:'Minimize',exact:true}).click();
  await owner.p.locator('#os-global-search').fill('0700000101');
  await line1.waitFor({state:'visible'});
  assert.equal(await owner.p.locator('[data-window-id="customer:101"]').count(),1);
  assert.equal(await owner.p.locator('[data-window-id="route:/customers/101/360"]').count(),0);
  await line1.frameLocator('iframe').locator('a[href*="/customers/102/360"]').first().click();
  const line2=owner.p.locator('[data-window-id="customer:102"]');
  await line2.frameLocator('iframe').getByRole('heading',{name:'Synthetic Line 102',exact:true}).waitFor();
  assert.equal(await owner.p.locator('[data-window-id^="customer:"]').count(),2);
  await line2.locator('.t2m-os-window-title strong').filter({hasText:'Synthetic Line 102 · 0700000102 · #102'}).waitFor();
  assert.equal(await owner.p.locator('[data-taskbar-window="customer:102"] .t2m-taskbar-detail').textContent(),'0102 · #102');
  // Same business name; distinct line title and taskbar suffix.
  await db.query("UPDATE clients SET client_name='Synthetic Shared Business With A Very Long Name' WHERE id IN (101,102)");
  await goto(owner.p,'/customers/101/360');
  const same1=owner.p.locator('[data-window-id="customer:101"]');
  await same1.locator('.t2m-os-window-title strong').filter({hasText:'Synthetic Shared Business With A Very Long Name · 0700000101 · #101'}).waitFor();
  await same1.frameLocator('iframe').locator('a[href*="/customers/102/360"]').first().click();
  const same2=owner.p.locator('[data-window-id="customer:102"]');
  await same2.locator('.t2m-os-window-title strong').filter({hasText:'Synthetic Shared Business With A Very Long Name · 0700000102 · #102'}).waitFor();
  assert.notEqual(await same1.getAttribute('aria-label'),await same2.getAttribute('aria-label'));
  assert.notEqual(await owner.p.locator('[data-taskbar-window="customer:101"] .t2m-taskbar-detail').textContent(),await owner.p.locator('[data-taskbar-window="customer:102"] .t2m-taskbar-detail').textContent());
  for(const width of [1280,390]){
   await owner.p.setViewportSize({width,height:900});
   const item=owner.p.locator('[data-taskbar-window="customer:102"]');
   await item.scrollIntoViewIfNeeded();
   const visible=await item.evaluate(el=>{const suffix=el.querySelector('.t2m-taskbar-detail'),a=el.getBoundingClientRect(),b=suffix.getBoundingClientRect();return b.width>0&&b.left>=a.left-1&&b.right<=a.right+1;});
   assert.ok(visible,'Line suffix must remain inside taskbar button at '+width);
   await shot(owner.p,'same-business-distinct-line-titles-'+width);
  }
  await owner.p.setViewportSize({width:1280,height:900});
  await db.query("UPDATE clients SET client_name=CONCAT('Synthetic Line ',id) WHERE id IN (101,102)");
  // In the actual assignment form, a selected account must not disappear
  // silently if the user changes tabs. Cancel once, then confirm the change.
  await goto(owner.p,'/clients/assignment-centre?view=unassigned');
  const unassigned=owner.p.locator('[data-window-id="route:/clients/assignment-centre"]').frameLocator('iframe');
  const selected=unassigned.locator('#bulk-claim-989');
  await selected.check();
  await unassigned.getByText('1 selected',{exact:true}).waitFor();
  await unassigned.locator('.assignment-centre-filter input[name=q][type=search]').fill('Synthetic');
  owner.p.once('dialog',dialog=>dialog.dismiss());
  await unassigned.getByRole('button',{name:'Search',exact:true}).click();
  assert.equal(await selected.isChecked(),true,'Cancel search preserves selected accounts');
  owner.p.once('dialog',dialog=>dialog.dismiss());
  await unassigned.locator('.assignment-centre-tabs').getByRole('link',{name:/My Accounts/}).click();
  assert.equal(await selected.isChecked(),true);
  owner.p.once('dialog',dialog=>dialog.accept());
  await unassigned.locator('.assignment-centre-tabs').getByRole('link',{name:/My Accounts/}).click();
  await unassigned.locator('.assignment-centre-tabs a.active').filter({hasText:'My Accounts'}).waitFor();
  assert.equal(await owner.p.locator('[data-window-id^="route:/clients/assignment-centre"]').count(),1);
  console.log('TK2M_CUSTOMER_WINDOWS_REAL_FORMS_PASS: actual assignment route, one window, filter inputs, selection cancel/confirm, actual details duplicate rejection and saved-row verification, role fields, old bookmark OS entry, separate linked lines.');
  // Actual owner/manager report queries and CSV responses, not static screen mocks.
  for(const actor of [owner,manager]){
   await goto(actor.p,'/backoffice/staff-usage/daily');
   const dailyWin=actor.p.locator('[data-window-id="route:/backoffice/staff-usage/daily"]');
   const daily=dailyWin.frameLocator('iframe');
   await daily.getByRole('heading',{name:'Daily Screen Usage',exact:true}).waitFor();
   await daily.getByRole('link',{name:'30-day overview',exact:true}).click();
   await daily.locator('select[name=days] option[value="30"]:checked').waitFor({state:'attached'});
   assert.equal(await actor.p.locator('[data-window-id^="route:/backoffice/staff-usage/daily"]').count(),1);
   await daily.locator('select[name=days]').selectOption('7');
   await daily.locator('select[name=staff]').selectOption('10');
   const dailyFilter=actor.p.waitForResponse(r=>new URL(r.url()).pathname==='/backoffice/staff-usage/daily'&&new URL(r.url()).searchParams.get('days')==='7'&&r.status()===200);
   await daily.getByRole('button',{name:'Show usage',exact:true}).click();
   await dailyFilter;
   await daily.locator('select[name=staff] option[value="10"]:checked').waitFor({state:'attached'});
   assert.equal(await daily.locator('select[name=days]').inputValue(),'7');
   const csvLink=daily.getByRole('link',{name:'Export screen usage (CSV)',exact:true});
   const dailyCsv=await actor.c.request.get(base+await csvLink.getAttribute('href'));
   assert.equal(dailyCsv.status(),200);
   assert.match(dailyCsv.headers()['content-type'],/text\/csv/);
   assert.match(await dailyCsv.text(),/Employee by screen/);
   const dailyCount=await actor.p.locator('.t2m-os-window').count();
   const downloaded=actor.p.waitForEvent('download');
   await csvLink.click();
   assert.match((await downloaded).suggestedFilename(),/^tk2m-screen-usage-.*\.csv$/);
   assert.equal(await actor.p.locator('.t2m-os-window').count(),dailyCount,'CSV must not create a dead OS window');
   await daily.getByRole('link',{name:'Weekly detailed audit',exact:true}).click();
   const weeklyWin=actor.p.locator('[data-window-id="route:/backoffice/staff-usage"]');
   const weekly=weeklyWin.frameLocator('iframe');
   await weekly.getByRole('heading',{name:'What every staff member uses',exact:true}).waitFor();
   const firstWeek=await weekly.locator('input[name=week]').inputValue();
   const previousHref=await weekly.getByRole('link',{name:'Previous week',exact:true}).getAttribute('href');
   const previousWeek=new URL(previousHref,base).searchParams.get('week');
   await weekly.getByRole('link',{name:'Previous week',exact:true}).click();
   await weekly.locator('input[name=week][value="'+previousWeek+'"]').waitFor({state:'attached'});
   await weekly.getByRole('link',{name:'Next week',exact:true}).click();
   await weekly.locator('input[name=week][value="'+firstWeek+'"]').waitFor({state:'attached'});
   await weekly.locator('select[name=staff]').selectOption('10');
   await weekly.getByRole('button',{name:'Show activity',exact:true}).click();
   await weekly.getByRole('heading',{name:'QA Staff A — CRM activity',exact:true}).waitFor();
   assert.equal(await actor.p.locator('[data-window-id^="route:/backoffice/staff-usage"]').count(),2,'Only one daily and one weekly window');
   const weeklyCsvLink=weekly.getByRole('link',{name:'Export weekly audit (CSV)',exact:true});
   const weeklyCsv=await actor.c.request.get(base+await weeklyCsvLink.getAttribute('href'));
   assert.equal(weeklyCsv.status(),200);
   assert.match(weeklyCsv.headers()['content-type'],/text\/csv/);
   const weeklyCount=await actor.p.locator('.t2m-os-window').count();
   const weeklyDownload=actor.p.waitForEvent('download');
   await weeklyCsvLink.click();
   assert.match((await weeklyDownload).suggestedFilename(),/\.csv$/);
   assert.equal(await actor.p.locator('.t2m-os-window').count(),weeklyCount);
   await shot(actor.p,'staff-usage-weekly-'+(actor===owner?'owner':'manager'));
  }
  for(const route of ['/backoffice/staff-usage/daily','/backoffice/staff-usage','/backoffice/staff-usage/daily.csv','/backoffice/staff-usage.csv','/backoffice/staff','/backoffice/staff/10','/backoffice/staff/10/photo']){
   assert.equal((await staff.c.request.get(base+route)).status(),403,'Staff must not reach '+route);
  }
  // Staff profile names and missing private-photo fallback use the actual
  // existing roster/profile/photo routes. No permission model change.
  for(const actor of [owner,manager]){
   await goto(actor.p,'/backoffice/staff');
   const list=actor.p.locator('[data-window-id="route:/backoffice/staff"]');
   const roster=list.frameLocator('iframe');
   await roster.getByRole('heading',{name:'Staff Management',exact:true}).waitFor();
   const row=roster.locator('[data-staff-row="10"]');
   await row.locator('[data-tk2m-photo-fallback]').waitFor({state:'visible'});
   assert.equal(await row.locator('[data-tk2m-staff-photo]').isVisible(),false);
   await row.getByRole('link',{name:'Open',exact:true}).click();
   const profile=actor.p.locator('[data-window-id="staff-profile:10"]');
   const profileFrame=profile.frameLocator('iframe');
   await profileFrame.getByRole('heading',{name:'Staff Profile',exact:true}).waitFor();
   await profile.locator('.t2m-os-window-title strong').filter({hasText:'QA Staff A · Staff profile'}).waitFor();
   await profileFrame.locator('[data-tk2m-photo-fallback]').waitFor({state:'visible'});
   await profileFrame.locator('input[name=job_title]').fill('Synthetic unfinished staff draft');
   await profileFrame.getByRole('link',{name:'Back to Staff',exact:true}).click();
   await roster.getByRole('heading',{name:'Staff Management',exact:true}).waitFor();
   await row.getByRole('link',{name:'Open',exact:true}).click();
   assert.equal(await profileFrame.locator('input[name=job_title]').inputValue(),'Synthetic unfinished staff draft');
   await profileFrame.locator('input[name=job_title]').fill('');
   await profileFrame.getByRole('link',{name:'Back to Staff',exact:true}).click();
   await roster.locator('[data-staff-row="20"]').getByRole('link',{name:'Open',exact:true}).click();
   const second=actor.p.locator('[data-window-id="staff-profile:20"]');
   const secondFrame=second.frameLocator('iframe');
   await second.locator('.t2m-os-window-title strong').filter({hasText:'QA Staff B · Staff profile'}).waitFor();
   await secondFrame.locator('[data-tk2m-staff-photo]').waitFor({state:'visible'});
   assert.ok(await secondFrame.locator('[data-tk2m-staff-photo]').evaluate(img=>img.complete&&img.naturalWidth>0));
   assert.equal(await secondFrame.locator('[data-tk2m-photo-fallback]').isVisible(),false);
   assert.equal(await actor.p.locator('[data-window-id^="staff-profile:"]').count(),2);
   await secondFrame.getByRole('link',{name:'Back to Staff',exact:true}).click();
   await roster.getByRole('link',{name:'Add Staff Member',exact:true}).click();
   const add=actor.p.locator('[data-window-id="route:/backoffice/staff/new"]').frameLocator('iframe');
   await add.getByRole('heading',{name:'Add Staff Member',exact:true}).waitFor();
   await add.locator('input[name=first_name]').fill('Synthetic new staff');
   await add.locator('input[name=first_name]').fill('');
   await shot(actor.p,'named-staff-windows-'+(actor===owner?'owner':'manager'));
  }
  assert.equal(await count("SELECT COUNT(*) n FROM staff_users WHERE job_title='Synthetic unfinished staff draft'"),0,'Live-like navigation tests must not save staff drafts');
  console.log('TK2M_REPORT_STAFF_WINDOWS_BROWSER_PASS: actual daily/weekly reports, date/staff filters and CSV downloads, management roles, staff denial, named independent profile windows and unavailable-photo fallback.');
  // Separate internal allocation delegation. Existing fixtures above are
  // complete; add distinct synthetic lines only in the disposable database.
  exerciseOsEntry=false;
  const allocationCap='upgrades.allocate';
  const setAllocation=async on=>{
    const f=await openGrant();
    await f.form.locator('input[value="'+allocationCap+'"]').setChecked(on);
    // New grant defaults to today with no expiry.
    await f.form.getByRole('button',{name:'Save responsibilities'}).click();
    await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  };
  const addDelegatedLine=async n=>{
    await addLine(n);
    await db.execute('UPDATE client_assignments SET assigned_staff_id=20 WHERE client_id=?',[n]);
    await db.execute("INSERT INTO crm_v_master_service_register(master_customer_key,link_state,service_key,phone,service_type,crm_client_id,display_name) SELECT 'qa:1','linked',CONCAT('qa:line:',id),cell_number,'mobile',id,client_name FROM clients WHERE id=?",[n]);
  };
  await addDelegatedLine(909);await addDelegatedLine(910);
  const allocationReport=base+'/upgrade-centre?window=all&staff_id=20&q=0700000909';
  assert.equal(await code(staff.c,allocationReport),403);
  await setAllocation(true);
  await goto(staff.p,'/__qa/os-navigation');
  await staff.p.locator('.t2m-simple-nav [data-delegated-capability="upgrades.allocate"]').waitFor({state:'visible'});
  await goto(staff.p,'/upgrade-centre?window=all&staff_id=20&q=0700000909');
  assert.equal(await staff.p.locator('button[formaction*="/upgrade-centre/dispatch/"]').count(),0);
  assert.equal(await staff.p.locator('form[action*="/upgrade-centre/reconcile"]').count(),0);
  assert.equal(await code(other.c,allocationReport),403);
  assert.equal(await code(staff.c,base+'/upgrade-centre.csv?window=all&staff_id=20&q=0700000909'),200);
  await staff.p.getByRole('button',{name:'Review and send CRM worklist'}).click();
  await staff.p.getByRole('heading',{name:'Confirm staff upgrade worklist'}).waitFor();
  await shot(staff.p,'delegated-allocation-confirmation');
  const beforeAlloc=await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklists");
  await staff.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await staff.p.getByText('1 upgrade lines allocated successfully through the CRM.',{exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklists"),beforeAlloc+1);
  const [[receipt]]=await db.query("SELECT w.id,w.created_by,w.recipient_staff_id,i.client_id FROM tk2m_upgrade_worklists w JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id WHERE i.client_id=909");
  assert.equal(Number(receipt.created_by),10);assert.equal(Number(receipt.recipient_staff_id),20);
  assert.equal(await code(staff.c,base+'/upgrade-worklists/'+receipt.id),403,'No extra oversight access');
  assert.equal(await code(other.c,base+'/upgrade-worklists/'+receipt.id),200,'Actual recipient can open the allocation');
  for(const action of ['reconcile','dispatch/preview','dispatch/confirm']){
    const response=await staff.c.request.post(base+'/upgrade-centre/'+action,{form:{},maxRedirects:0});assert.equal(response.status(),403);
  }
  await goto(staff.p,'/upgrade-centre?window=all&staff_id=20&q=0700000910');
  await staff.p.getByRole('button',{name:'Review and send CRM worklist'}).click();
  await staff.p.getByRole('heading',{name:'Confirm staff upgrade worklist'}).waitFor();
  const pendingForm=staff.p.locator('form[action*="/upgrade-worklists/confirm"]');
  const pendingFields={upgrade_csrf:await pendingForm.locator('[name=upgrade_csrf]').inputValue(),request_key:await pendingForm.locator('[name=request_key]').inputValue()};
  await setAllocation(false);
  const revoked=await staff.c.request.post(base+'/upgrade-worklists/confirm',{form:pendingFields,maxRedirects:0});
  assert.equal(revoked.status(),403);
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklists"),beforeAlloc+1);
  // The service itself refuses a revoked grant even if invoked after a
  // previously authorised route request, and must not write a task.
  const reportService=require('../src/services/tk2m-upgrade-report');
  const pendingReport=reportService.buildReport(await reportService.snapshot(db),{window:'all',staff_id:'20',q:'0700000910'});
  await assert.rejects(require('../src/services/tk2m-upgrade-worklists').createAllocation(db,{actor:users.staff,recipientId:20,report:pendingReport,requestKey:'a'.repeat(64),allowDelegated:true}),e=>e.status===403);
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklists"),beforeAlloc+1);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_users WHERE id=10 AND role='staff' AND is_active=1"),1);
  console.log('TK2M_DELEGATED_INTERNAL_ALLOCATION_PASS: granted Staff allocates actual synthetic CRM worklist to another Staff member; assignment, receipt, private recipient, role, revocation before confirmation and transaction guard verified; Excel dispatch and reconciliation denied.');
  // Supplier reconciliation is a separate, read-only operational function.
  const recon='upgrades.reconcile',reconPath='/upgrade-centre?view=reconciliation';
  const setRecon=async on=>{const f=await openGrant();await f.form.locator('input[value="'+recon+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+reconPath),403);
  await setRecon(true);
  await goto(staff.p,'/my-responsibilities');
  assert.equal(await staff.p.locator('a[data-delegated-capability="'+recon+'"]').getAttribute('href'),reconPath);
  await goto(staff.p,reconPath);
  await staff.p.getByRole('heading',{name:'Supplier Upgrade Reconciliation',exact:true}).waitFor();
  const reconForm=staff.p.locator('form[action$="/upgrade-centre/reconcile"]');
  assert.equal(await reconForm.count(),1);
  assert.equal(await staff.p.locator('#upgrade-selection').count(),0);
  assert.equal(await staff.p.locator('a[href*="/upgrade-centre.xlsx"],a[href*="/upgrade-centre.csv"]').count(),0);
  assert.equal(await code(staff.c,base+'/upgrade-centre.xlsx'),403);
  assert.equal(await code(staff.c,base+'/upgrade-centre.csv'),403);
  assert.equal(await code(other.c,base+reconPath),403);
  const reconToken=await reconForm.locator('[name=upgrade_csrf]').inputValue();
  const reconCSV='source_row,mobile,account_code,last_upgrade_date,contract_status,source_rep\n2,0700000909,QA-ACCOUNT,2024-01-01,Eligible,Synthetic\n';
  const reconcileRequest=(context,csrf)=>context.request.post(base+'/upgrade-centre/reconcile',{multipart:{upgrade_csrf:csrf,supplier_file:{name:'synthetic.csv',mimeType:'text/csv',buffer:Buffer.from(reconCSV)}},maxRedirects:0});
  assert.equal((await reconcileRequest(staff.c,'invalid')).status(),403);
  assert.equal((await reconcileRequest(other.c,reconToken)).status(),403);
  const compared=await reconcileRequest(staff.c,reconToken);
  assert.equal(compared.status(),200,await compared.text());
  const XLSX=require('xlsx');
  const comparison=XLSX.read(await compared.body(),{type:'buffer'});
  assert.equal(XLSX.utils.sheet_to_json(comparison.Sheets['Supplier comparison']).length,1);
  for(const p of ['/upgrade-worklists/preview','/upgrade-worklists/confirm','/upgrade-centre/dispatch/preview','/upgrade-centre/dispatch/confirm']){
    assert.equal((await staff.c.request.post(base+p,{form:{upgrade_csrf:reconToken},maxRedirects:0})).status(),403);
  }
  assert.equal(await count("SELECT COUNT(*) n FROM tk2m_upgrade_worklists"),beforeAlloc+1);
  await shot(staff.p,'delegated-supplier-reconciliation');
  await setRecon(false);
  assert.equal(await code(staff.c,base+reconPath),403);
  assert.equal((await reconcileRequest(staff.c,reconToken)).status(),403);
  console.log('TK2M_DELEGATED_SUPPLIER_RECONCILIATION_BROWSER_PASS: exact separate permission, real workbook from synthetic CRM, CSRF, no allocation/exports/dispatch, withdrawal');
  const oversight='upgrades.oversight';
  const setOversight=async on=>{const f=await openGrant();await f.form.locator('input[value="'+oversight+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  await goto(staff.p,'/my-responsibilities');await staff.p.getByText('No additional responsibilities',{exact:true}).waitFor();
  await setOversight(true);
  const [[grant]]=await db.execute("SELECT granted_role,ends_on FROM tk2m_staff_delegations WHERE staff_id=10 AND capability=?",[oversight]);assert.equal(grant.granted_role,'staff');assert.equal(grant.ends_on,null);
  await goto(staff.p,'/__qa/os-navigation');await staff.p.getByRole('button',{name:'My Responsibilities',exact:true}).click();
  const delegatedFrame=staff.p.frameLocator('[data-window-id="route:/my-responsibilities"] iframe');
  await delegatedFrame.getByRole('heading',{name:'My Responsibilities',exact:true}).waitFor();
  await delegatedFrame.locator('a[data-delegated-capability="'+oversight+'"]').waitFor();
  assert.equal(await delegatedFrame.locator('a[data-delegated-capability="upgrades.allocate"]').count(),0);
  await shot(staff.p,'my-responsibilities');
  await goto(staff.p,'/upgrade-worklists');
  await staff.p.getByRole('heading',{name:'Upgrade Work Management',exact:true}).waitFor();
  assert.equal(await staff.p.getByRole('link',{name:'Select and send upgrades'}).count(),0);
  assert.equal(await code(staff.c,allocationReport),403);
  await goto(staff.p,'/upgrade-worklists/'+receipt.id);
  assert.equal(await staff.p.getByRole('button',{name:'Save outcome to CRM'}).count(),0);
  assert.equal(await staff.p.getByRole('link',{name:'Original task'}).count(),0);
  assert.equal(await code(other.c,base+'/my-responsibilities'),200);
  // Prove the delegated report resolves past the earlier attendance-admin
  // router, rather than being denied or accidentally exposing administration.
  const loginReport='/backoffice/attendance/login-report';
  const loginCsv='/backoffice/attendance.csv';
  const oldAttendance='/backoffice/attendance';
  await db.execute("INSERT INTO staff_login_sessions(staff_id,session_token,login_at,last_activity_at,expires_at,session_status,logout_at,logout_reason,ip_address,user_agent) VALUES(20,?,TIMESTAMP(?, '08:00:00'),TIMESTAMP(?, '09:00:00'),TIMESTAMP(?, '17:00:00'),'logged_out',TIMESTAMP(?, '09:00:00'),'manual','192.0.2.1','Synthetic Browser')",['b'.repeat(64),today,today,today,today]);
  assert.equal(await code(staff.c,base+loginReport),403);
  assert.equal(await code(staff.c,base+loginCsv),403);
  await goto(owner.p,oldAttendance);
  await owner.p.getByRole('heading',{name:'Attendance Register',exact:true}).waitFor();
  assert.equal(await owner.p.getByRole('link',{name:'Login & Attendance Report',exact:true}).getAttribute('href'),loginReport);
  await goto(manager.p,loginReport+'?from='+today+'&to='+today);
  await manager.p.getByRole('heading',{name:'Login & Attendance',exact:true}).waitFor();
  // Tablet dimensions (Chromium, not a physical iPad/Safari claim).
  const tabletCaps=['ownership.resolve','customers.assign','tasks.review','attendance.report','reviews.decide','register.read','reports.inquiries',oversight];
  for(const viewport of [{width:820,height:1180},{width:1180,height:820}]){
    await owner.p.setViewportSize(viewport);await staff.p.setViewportSize(viewport);
    const form=await openGrant();
    for(const key of tabletCaps)await form.form.locator('input[value="'+key+'"]').check();
    const bounds=await form.form.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,check:[...el.querySelectorAll('input[type=checkbox]')].every(x=>x.getBoundingClientRect().width>=20),save:el.querySelector('button[type=submit]').getBoundingClientRect().height}));
    assert.ok(bounds.scroll<=bounds.width+2,'Permissions form overflows at '+viewport.width);assert.ok(bounds.check&&bounds.save>=44);
    await shot(owner.p,'ipad-'+viewport.width+'-owner-responsibilities');
    await form.form.getByRole('button',{name:'Save responsibilities'}).click();
    await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
    await goto(staff.p,'/my-responsibilities');
    for(const key of tabletCaps)await staff.p.locator('a[data-delegated-capability="'+key+'"]').waitFor({state:'visible'});
    assert.equal(await staff.p.locator('a[data-delegated-capability]').count(),tabletCaps.length);
    assert.ok(await staff.p.locator('section[aria-label="Additional responsibilities"]').evaluate(el=>el.scrollWidth<=el.clientWidth+2),'Staff tablet workspace overflow');
    await shot(staff.p,'ipad-'+viewport.width+'-staff-responsibilities');
    const delegatedLink=staff.p.locator('a[data-delegated-capability="attendance.report"]');
    assert.equal(await delegatedLink.getAttribute('href'),loginReport);
    await goto(staff.p,loginReport+'?from='+today+'&to='+today);
    await staff.p.getByRole('heading',{name:'Login & Attendance',exact:true}).waitFor();
    await staff.p.getByText('Synthetic Browser',{exact:true}).waitFor();
    assert.equal(await staff.p.locator('.attendance-admin-shell').count(),0);
    assert.equal(await staff.p.locator('main form[method="post"]').count(),0);
    assert.equal(await code(other.c,base+loginReport),403);
    assert.equal(await code(staff.c,base+oldAttendance),403);
    for(const suffix of ['/settings','/manual-entry','/adjust','/leave','/leave/1/cancel']){
      const denied=await staff.c.request.post(base+oldAttendance+suffix,{form:{},maxRedirects:0});
      assert.equal(denied.status(),403);
    }
    const csv=await staff.c.request.get(base+loginCsv+'?from='+today+'&to='+today);
    assert.equal(csv.status(),200);assert.match(await csv.text(),/Synthetic Browser/);
    await shot(staff.p,'ipad-'+viewport.width+'-delegated-attendance-report');
  }
  await owner.p.setViewportSize({width:1280,height:900});await staff.p.setViewportSize({width:1280,height:900});
  const revoke=await openGrant();for(const key of tabletCaps)await revoke.form.locator('input[value="'+key+'"]').uncheck();
  await revoke.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();
  assert.equal(await code(staff.c,base+loginReport),403);
  assert.equal(await code(staff.c,base+loginCsv),403);
  console.log('TK2M_DELEGATED_ATTENDANCE_MOUNTED_BROWSER_PASS: distinct report path, actual synthetic data and CSV, earlier attendance admin route and five POSTs denied, revocation and baseline preserved');
  await setOversight(false);
  // Independently delegated attendance writes use actual mounted routes and
  // disposable database readback. No self/Owner or system-rule authority.
  const setAttendance=async(keys)=>{const f=await openGrant();for(const key of ['attendance.leave','attendance.time'])await f.form.locator('input[value="'+key+'"]').setChecked(keys.includes(key));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const attendancePost=(suffix,form,ctx=staff.c)=>ctx.request.post(base+oldAttendance+suffix,{form,maxRedirects:0});
  await setAttendance(['attendance.leave']);
  await goto(staff.p,oldAttendance+'?tab=leave');
  await staff.p.getByRole('heading',{name:'Add Staff Leave',exact:true}).waitFor();
  assert.equal(await staff.p.locator('form[action$="/attendance/settings"],form[action$="/attendance/adjust"],form[action$="/attendance/manual-entry"]').count(),0);
  const leaveForm=staff.p.locator('form[action$="/attendance/leave"]');
  const leaveCsrf=await leaveForm.locator('[name=attendance_csrf]').inputValue();
  const [[leaveType]]=await db.query('SELECT id FROM leave_types WHERE is_active=1 ORDER BY id LIMIT 1');
  const leaveValues={attendance_csrf:leaveCsrf,staff_id:'20',leave_type_id:String(leaveType.id),start_date:dayAfter(today),end_date:dayAfter(today),leave_days:'1',reason:'Synthetic delegated leave'};
  for(const id of ['1','10'])assert.equal((await attendancePost('/leave',{...leaveValues,staff_id:id})).status(),403);
  assert.equal((await attendancePost('/leave',{...leaveValues,attendance_csrf:'invalid'})).status(),403);
  assert.equal((await attendancePost('/manual-entry',{})).status(),403);
  assert.equal((await attendancePost('/settings',{})).status(),403);
  assert.equal((await attendancePost('/leave',leaveValues)).status(),302);
  const [[addedLeave]]=await db.query("SELECT id,staff_id,approved_by,created_by,status FROM staff_leave_records WHERE reason='Synthetic delegated leave'");
  assert.equal(Number(addedLeave.staff_id),20);assert.equal(Number(addedLeave.approved_by),10);assert.equal(Number(addedLeave.created_by),10);assert.equal(addedLeave.status,'approved');
  assert.equal((await attendancePost('/leave',leaveValues)).status(),409);
  assert.equal((await attendancePost('/leave/'+addedLeave.id+'/cancel',{attendance_csrf:leaveCsrf})).status(),302);
  assert.equal((await db.query('SELECT status FROM staff_leave_records WHERE id='+Number(addedLeave.id)))[0][0].status,'cancelled');
  await setAttendance(['attendance.time']);
  assert.equal((await attendancePost('/leave',leaveValues)).status(),403);
  await goto(staff.p,oldAttendance+'?tab=time');
  await staff.p.getByRole('heading',{name:'Add Manual Attendance',exact:true}).waitFor();
  assert.equal(await staff.p.locator('form[action$="/attendance/settings"],form[action$="/attendance/leave"]').count(),0);
  const timeCsrf=await staff.p.locator('form[action$="/attendance/manual-entry"] [name=attendance_csrf]').inputValue();
  const attendanceYesterday=dayBefore(today);
  const timeValues={attendance_csrf:timeCsrf,staff_id:'20',clock_in_at:attendanceYesterday+'T08:00',clock_out_at:attendanceYesterday+'T09:00',reason:'Synthetic delegated attendance'};
  assert.equal((await attendancePost('/manual-entry',{...timeValues,staff_id:'1'})).status(),403);
  assert.equal((await attendancePost('/manual-entry',{...timeValues,staff_id:'10'})).status(),403);
  assert.equal((await attendancePost('/manual-entry',{...timeValues,attendance_csrf:'invalid'})).status(),403);
  assert.equal((await attendancePost('/manual-entry',timeValues)).status(),302);
  const [[timeRow]]=await db.query("SELECT id,staff_id FROM attendance_sessions WHERE notes LIKE '%Synthetic delegated attendance'");
  assert.equal(Number(timeRow.staff_id),20);
  assert.equal((await attendancePost('/manual-entry',timeValues)).status(),409);
  const adjustment={attendance_csrf:timeCsrf,session_id:String(timeRow.id),adjusted_clock_in_at:attendanceYesterday+'T08:15',adjusted_clock_out_at:attendanceYesterday+'T09:15',reason:'Synthetic correction'};
  assert.equal((await attendancePost('/adjust',adjustment)).status(),302);
  const [[adjusted]]=await db.query("SELECT staff_id,adjusted_by,DATE_FORMAT(adjusted_clock_in_at,'%H:%i') start FROM attendance_adjustments WHERE attendance_session_id="+Number(timeRow.id));
  assert.equal(Number(adjusted.staff_id),20);assert.equal(Number(adjusted.adjusted_by),10);assert.equal(adjusted.start,'08:15');
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type IN ('delegated_attendance_manual_entry','delegated_attendance_adjusted','delegated_attendance_leave_added','delegated_attendance_leave_cancelled')"),4);
  await setAttendance([]);
  assert.equal((await attendancePost('/adjust',adjustment)).status(),403);
  assert.equal((await attendancePost('/leave',leaveValues)).status(),403);
  assert.equal(await code(staff.c,base+oldAttendance),403);
  // Actual upload-only responsibility, real XLSX parsing and database writes.
  const uploadPath='/backoffice/data-import/upload';
  const setImportUpload=async on=>{const f=await openGrant();await f.form.locator('input[value="imports.upload"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+uploadPath),403);
  await setImportUpload(true);
  await goto(staff.p,'/my-responsibilities');
  assert.equal(await staff.p.locator('a[data-delegated-capability="imports.upload"]').count(),1);
  await goto(staff.p,uploadPath+'?panel=1');
  await staff.p.getByRole('heading',{name:'Monthly Import — Upload Files',exact:true}).waitFor();
  assert.equal(await staff.p.locator('.import-centre form').count(),1);
  assert.equal(await staff.p.locator('#history,#process,#exceptions,#finalise').count(),0);
  const uploadToken=await staff.p.locator('[name=import_upload_csrf]').inputValue();
  const xlsx=require('xlsx'),wb=xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb,xlsx.utils.aoa_to_sheet([['Cell Nr','Activation Date','Customer','Deal Sheet'],['0700000976','2026-12-01','Synthetic import customer','QA-REPORT-01']]),'Report');
  const fixture={name:'QA-activation.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:xlsx.write(wb,{bookType:'xlsx',type:'buffer'})};
  const beforeClients=await count('SELECT COUNT(*) n FROM clients');
  const uploadPost=(token,context=staff.c)=>context.request.post(base+uploadPath+'?view=upload&panel=1',{multipart:{import_upload_csrf:token,dealer_reports:fixture},maxRedirects:0});
  assert.equal((await uploadPost('invalid')).status(),403);
  assert.equal(await count('SELECT COUNT(*) n FROM monthly_import_batches'),0);
  await staff.p.locator('input[type=file]').setInputFiles(fixture);
  await staff.p.getByRole('button',{name:'Upload Files',exact:true}).click();
  await staff.p.getByRole('status').filter({hasText:'1 report(s) uploaded into staging'}).waitFor();
  await shot(staff.p,'delegated-monthly-import-upload');
  const [[uploadBatch]]=await db.query('SELECT id,imported_by,confirmed_by,total_rows,valid_rows FROM monthly_import_batches');
  assert.equal(Number(uploadBatch.imported_by),10);assert.equal(Number(uploadBatch.confirmed_by),10);assert.equal(Number(uploadBatch.total_rows),1);assert.equal(Number(uploadBatch.valid_rows),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_monthly_import_uploaded' AND staff_id=10"),1);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),beforeClients);
  const duplicateUpload=await uploadPost(uploadToken);assert.equal(duplicateUpload.status(),200);assert.match(await duplicateUpload.text(),/no duplicate batches were created/);
  assert.equal(await count('SELECT COUNT(*) n FROM monthly_import_batches'),1);
  for(const url of ['/backoffice/data-import','/backoffice/data-import/batches/'+uploadBatch.id,'/backoffice/data-import/batches/'+uploadBatch.id+'/review'])assert.equal(await code(staff.c,base+url),403);
  for(const url of ['/backoffice/data-import/process','/backoffice/data-import/finalise','/backoffice/data-import/batches/'+uploadBatch.id+'/match','/backoffice/data-import/batches/'+uploadBatch.id+'/confirm','/backoffice/data-import/batches/'+uploadBatch.id+'/matches/1/decision'])assert.equal((await staff.c.request.post(base+url,{form:{},maxRedirects:0})).status(),403);
  await setImportUpload(false);
  assert.equal(await code(staff.c,base+uploadPath),403);assert.equal((await uploadPost(uploadToken)).status(),403);
  assert.equal(await code(manager.c,base+uploadPath),200);
  console.log('TK2M_DELEGATED_MONTHLY_IMPORT_UPLOAD_BROWSER_PASS: real XLSX, staging only, duplicate protection, actual actor audit, forbidden processing/decision/finalisation, CSRF and immediate revoke');
  // Existing edit screen: only the extra verified account/status fields are granted.
  // Assignment audit fields are available from initial synthetic fixture creation.
  await db.query("INSERT INTO customer_accounts(id,display_name,account_number,account_number_normalised,account_status,assigned_staff_id) VALUES(987,'Synthetic Account Details','QA-DETAILS','QA-DETAILS','active',20)");
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,account_id,account_number,is_active,lifecycle_status,line_status,contract_term_months) VALUES(987,'Synthetic Delegated Details','0700000987','27700000987',987,'QA-DETAILS',1,'client','active',24),(986,'Synthetic Preserved Sibling','0700000986','27700000986',987,'QA-DETAILS',1,'client','active',24),(985,'Synthetic Archived Detail','0700000985','27700000985',987,'QA-DETAILS',0,'archived','inactive',24)");
  const accountPath='/customers/account-details',detailPath='/customers/987/details';
  const setAccountDetails=async on=>{const f=await openGrant();await f.form.locator('input[value="customers.account_details"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+accountPath),403);
  await goto(staff.p,detailPath);assert.equal(await staff.p.locator('[name=account_number]').count(),0);
  const recordPost=fields=>staff.c.request.post(base+detailPath,{form:fields,maxRedirects:0});
  assert.equal((await recordPost({account_number:'QA-OTHER'})).status(),403);
  await setAccountDetails(true);
  await goto(staff.p,'/my-responsibilities');
  assert.equal(await staff.p.locator('a[data-delegated-capability="customers.account_details"]').getAttribute('href'),accountPath);
  await goto(staff.p,accountPath+'?q=Synthetic%20Delegated%20Details&panel=1');
  await staff.p.getByRole('link',{name:'Edit details',exact:true}).click();
  await staff.p.locator('[name=account_details_csrf]').waitFor({state:'attached'});
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-delegated-customer-account-details');
  const fields=await staff.p.locator('form[action$="/customers/987/details"]').evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal(fields.account_number,'QA-DETAILS');
  assert.equal((await recordPost({...fields,account_details_csrf:'invalid',line_status:'suspended'})).status(),403);
  assert.equal((await recordPost({...fields,account_number:'QA-OTHER'})).status(),409);
  assert.equal((await recordPost({...fields,account_number:''})).status(),409);
  assert.equal((await recordPost({...fields,lifecycle_status:'archived'})).status(),400);
  await db.query("UPDATE clients SET notes='newer synthetic record' WHERE id=987");
  assert.equal((await recordPost({...fields,line_status:'suspended'})).status(),409);
  await goto(staff.p,detailPath+'?panel=1');
  const freshFields=await staff.p.locator('form[action$="/customers/987/details"]').evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await recordPost({...freshFields,line_status:'suspended'})).status(),302);
  const [[changedDetail]]=await db.query('SELECT account_id,account_number,line_status FROM clients WHERE id=987');
  assert.deepEqual([Number(changedDetail.account_id),changedDetail.account_number,changedDetail.line_status],[987,'QA-DETAILS','suspended']);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=986 AND account_id=987 AND account_number='QA-DETAILS' AND line_status='active'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type='delegated_customer_account_details_updated' AND entity_id=987"),1);
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,is_active,lifecycle_status,line_status,contract_term_months) VALUES(984,'Synthetic Unlinked Details','0700000984','27700000984',1,'prospect','active',24)");
  await db.query("INSERT INTO client_assignments(client_id,assigned_staff_id,is_active,assigned_by) VALUES(984,20,1,1)");
  await goto(staff.p,'/customers/984/details?panel=1');
  const linkFields=await staff.p.locator('form[action$="/customers/984/details"]').evaluate(f=>Object.fromEntries(new FormData(f)));
  const linkPost=await staff.c.request.post(base+'/customers/984/details',{form:{...linkFields,account_number:'QA-DETAILS'},maxRedirects:0});
  assert.equal(linkPost.status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=984 AND account_id=987 AND account_number='QA-DETAILS'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM client_assignments WHERE client_id=984 AND assigned_staff_id=20 AND account_number='QA-DETAILS' AND is_active=1"),1);
  await goto(staff.p,'/customers/985/details');assert.equal(await staff.p.locator('[name=account_number]').count(),0);
  await goto(staff.p,detailPath);
  const revokedFields=await staff.p.locator('form[action$="/customers/987/details"]').evaluate(f=>Object.fromEntries(new FormData(f)));
  await setAccountDetails(false);
  assert.equal((await recordPost({...revokedFields,line_status:'active'})).status(),403);
  assert.equal(await code(staff.c,base+accountPath),403);
  await goto(staff.p,detailPath);assert.equal(await staff.p.locator('[name=account_number]').count(),0);
  await goto(manager.p,detailPath);assert.equal(await manager.p.locator('[name=account_number]').count(),1);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_CUSTOMER_ACCOUNT_DETAILS_BROWSER_PASS: actual lookup and edit form, CSRF, stale row, canonical account linkage, protected archive, sibling preservation, transactional actor audit and immediate revoke');
  // Process the actual uploaded spreadsheet through the real matching engine.
  await db.query(read('sql/ONE_OFF_060_monthly_import_matching_review.sql').split('\n').filter(l=>!l.trimStart().startsWith('--')).join('\n'));
  await db.query(read('migrations/040_account_intelligence_identity_decisions.sql').split('\n').filter(l=>!l.trimStart().startsWith('--')).join('\n'));
  // Canonical editor authority fields are installed in the initial synthetic fixture.
  await db.query("ALTER TABLE fixed_services ADD branch_name VARCHAR(100), ADD order_number VARCHAR(80), ADD solution_id VARCHAR(80), ADD mac_address VARCHAR(80), ADD mac_address_normalised VARCHAR(80), ADD sim_number VARCHAR(80)");
  await db.query("ALTER TABLE mobile_base_current ADD account_id BIGINT UNSIGNED, ADD client_id BIGINT UNSIGNED, ADD contract_status VARCHAR(30), ADD eligible_upgrade_date DATE, ADD eligible_upgrade_flag TINYINT");
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,is_active,lifecycle_status,line_status) VALUES(976,'Synthetic import customer','0700000976','27700000976',1,'client','active')");
  const processPath='/backoffice/data-import/process';
  const setProcessing=async on=>{const f=await openGrant();await f.form.locator('input[value="imports.process"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+processPath),403);
  await setProcessing(true);await goto(staff.p,processPath+'?panel=1');
  const processForm=staff.p.locator('.import-centre form');
  const processFields=await processForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const processingPost=form=>staff.c.request.post(base+processPath+'?view=process&panel=1',{form,maxRedirects:0});
  assert.equal((await processingPost({...processFields,confirm_process:'1',import_process_csrf:'invalid'})).status(),403);
  assert.equal((await processingPost(processFields)).status(),403);
  assert.equal(await count('SELECT COUNT(*) n FROM monthly_import_matches'),0);
  const [beforeProcessed]=await db.query('SELECT * FROM clients ORDER BY id');
  await processForm.locator('[name=confirm_process]').check();
  await processForm.getByRole('button',{name:'Process Monthly Import',exact:true}).click();
  await staff.p.getByRole('status').filter({hasText:'1 deterministic exact match(es) were approved'}).waitFor();
  await shot(staff.p,'delegated-monthly-import-processing');
  const [[processed]]=await db.query('SELECT m.classification,m.review_status,m.reviewed_by,m.proposed_client_id,a.approval_status,a.approved_by,a.applied_status FROM monthly_import_matches m JOIN monthly_import_actions a ON a.match_id=m.id');
  assert.deepEqual([processed.classification,processed.review_status,Number(processed.reviewed_by),Number(processed.proposed_client_id),processed.approval_status,Number(processed.approved_by),processed.applied_status],['exact_match','approved',10,976,'approved',10,'not_applied']);
  assert.deepEqual((await db.query('SELECT * FROM clients ORDER BY id'))[0],beforeProcessed);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_monthly_import_processed' AND staff_id=10"),1);
  for(const url of ['/backoffice/data-import','/backoffice/data-import/upload','/backoffice/monthly-import-management'])assert.equal(await code(staff.c,base+url),403);
  for(const url of ['/backoffice/data-import/finalise','/backoffice/data-import/batches/'+uploadBatch.id+'/matches/1/decision'])assert.equal((await staff.c.request.post(base+url,{form:{},maxRedirects:0})).status(),403);
  await setProcessing(false);assert.equal((await processingPost({...processFields,confirm_process:'1'})).status(),403);
  assert.equal(await code(staff.c,base+processPath),403);
  console.log('TK2M_DELEGATED_MONTHLY_IMPORT_PROCESS_BROWSER_PASS: actual matching, deterministic approval, no CRM changes, CSRF and confirmation, exact grant and revocation, manual decisions and finalisation refused');
  // Real exception queue: correct staging independently of review decisions.
  await db.query("ALTER TABLE fixed_services ADD source_row_hash CHAR(64)");
  await db.query("INSERT INTO monthly_import_batches(id,import_type,source_system,original_filename,file_hash,status,imported_by,confirmed_by) VALUES(20,'activation','B12','Synthetic QA exceptions.xlsx',REPEAT('a',64),'confirmed',2,2)");
  await db.query("INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,phone_original,phone_normalised,customer_name,raw_data_json) VALUES(2001,20,2,REPEAT('b',64),'exception','0700000974','27700000974',NULL,'{}'),(2002,20,3,REPEAT('c',64),'confirmed','0700000973','27700000973','Synthetic Conflict','{}'),(2003,20,4,REPEAT('d',64),'confirmed','0700000972','27700000972','Synthetic Independent Decision','{}')");
  await db.query("INSERT INTO clients(id,client_name,cell_number,cell_number_normalised,is_active,lifecycle_status,line_status) VALUES(971,'Synthetic Candidate 1','0700000973','27700000973',1,'client','active'),(970,'Synthetic Candidate 2','0700000973','27700000973',1,'client','active'),(969,'Synthetic Candidate 3','0700000972','27700000972',1,'client','active'),(968,'Synthetic Candidate 4','0700000972','27700000972',1,'client','active')");
  await require('../src/services/monthly-import-matcher').runMatching({batchId:20});
  const exceptionsPath='/backoffice/monthly-import-management/exceptions';
  const setExceptions=async keys=>{const f=await openGrant();for(const key of ['imports.correct','imports.review'])await f.form.locator('input[value="'+key+'"]').setChecked(keys.includes(key));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const exceptionPost=(id,action,form)=>staff.c.request.post(base+exceptionsPath+'/'+id+'/'+action,{form,maxRedirects:0});
  assert.equal(await code(staff.c,base+exceptionsPath),403);
  await setExceptions(['imports.correct']);
  await goto(staff.p,exceptionsPath+'?batch=20&panel=1');
  const correctionForm=staff.p.locator('form[action*="/2001/correct"]');
  await correctionForm.waitFor({state:'visible'});
  assert.equal(await staff.p.locator('form[action*="/link"],form[action*="/decision"],form[action*="/retry"]').count(),0);
  const correctionFields=await correctionForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await exceptionPost(2001,'correct',{...correctionFields,exception_csrf:'invalid',customer_name:'Synthetic corrected'})).status(),403);
  assert.equal((await exceptionPost(2002,'decision',{decision:'reject',reason:'Unauthorised'})).status(),403);
  assert.equal((await exceptionPost(2001,'correct',{...correctionFields,customer_name:'Synthetic corrected'})).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_rows WHERE id=2001 AND customer_name='Synthetic corrected' AND import_status='confirmed'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND entity_id=2001 AND action_type='monthly_import_exception_corrected'"),1);
  assert.equal((await exceptionPost(2001,'correct',{...correctionFields,customer_name:'Stale'})).status(),409);
  await shot(staff.p,'delegated-monthly-exception-correction');
  await setExceptions(['imports.review']);
  await goto(staff.p,exceptionsPath+'?batch=20&focus_row=2002&live_search=Synthetic%20Candidate&panel=1');
  assert.equal(await staff.p.locator('form[action*="/correct"],button[value=approve_fixed]').count(),0);
  const linkForm=staff.p.locator('form[action*="/2002/link"]').filter({hasText:'Synthetic Candidate 1'});
  await linkForm.waitFor({state:'visible'});
  const linkData=await linkForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await exceptionPost(2002,'link',{...linkData,target_id:'101'})).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id=2002 AND approval_status='pending'"),1);
  assert.equal((await exceptionPost(2002,'link',linkData)).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id=2002 AND approval_status='approved' AND approved_by=10 AND target_entity_id=971 AND applied_status='not_applied'"),1);
  assert.equal((await exceptionPost(2002,'link',linkData)).status(),403);
  await goto(staff.p,exceptionsPath+'?batch=20&panel=1');
  const decisionForm=staff.p.locator('form[action*="/2003/decision"]');
  const decisionFields=await decisionForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await exceptionPost(2003,'decision',{...decisionFields,decision:'approve_fixed'})).status(),403);
  assert.equal((await exceptionPost(2003,'decision',{...decisionFields,decision:'defer',reason:'Synthetic independent review'})).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id=2003 AND approval_status='deferred' AND approved_by=10 AND applied_status='not_applied'"),1);
  await shot(staff.p,'delegated-monthly-exception-review');
  assert.equal((await staff.c.request.post(base+'/backoffice/monthly-import-management/bulk/finalise',{form:{confirm_bulk:'yes'},maxRedirects:0})).status(),403);
  await setExceptions([]);assert.equal(await code(staff.c,base+exceptionsPath),403);
  assert.equal((await exceptionPost(2003,'decision',{...decisionFields,decision:'reject',reason:'revoked'})).status(),403);
  console.log('TK2M_DELEGATED_MONTHLY_EXCEPTION_BROWSER_PASS: separate correction and review, staging readback, current candidates, protected decisions and publication denied, stale form and revocation');
  // Actual grouped-upgrade account report: read-only grant, distinct lines and export.
  await db.query(`CREATE TABLE ga26_batches(id BIGINT PRIMARY KEY);
    CREATE TABLE ga26_accounts(id BIGINT PRIMARY KEY,batch_id BIGINT,account_number VARCHAR(40),account_name VARCHAR(120),review_status VARCHAR(40),line_count INT,crm_account_id BIGINT,source_names_json TEXT);
    CREATE TABLE ga26_lines(id BIGINT PRIMARY KEY,batch_id BIGINT,ga_account_id BIGINT,phone VARCHAR(30),review_required TINYINT,review_state VARCHAR(40),line_status VARCHAR(40),base_status VARCHAR(40),notes VARCHAR(100),crm_client_id BIGINT,base_line_id BIGINT,bf_contact_id BIGINT);
    CREATE TABLE bf26_contacts(id BIGINT PRIMARY KEY,source_upgrade_label VARCHAR(80),source_name VARCHAR(100));
    CREATE TABLE bf26_actions(contact_id BIGINT,task_id BIGINT);
    INSERT INTO ga26_batches VALUES(1);
    INSERT INTO ga26_accounts VALUES(21,1,'QA-GROUPED','Synthetic grouped account','existing_crm_account',2,987,'[]');
    INSERT INTO ga26_lines VALUES(31,1,21,'0700000987',1,'pending','conflict','unverified','Synthetic review needed',987,NULL,NULL),(32,1,21,'0700000986',0,'mobile_approved','already_linked','verified','',986,1,NULL);`);
  const groupedPath='/grouped-upgrade-accounts',groupedCap='upgrades.grouped_report';
  const setGrouped=async on=>{const f=await openGrant();await f.form.locator('input[value="'+groupedCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+groupedPath),403);
  await setGrouped(true);
  await goto(staff.p,groupedPath+'?mode=review&q=QA-GROUPED&panel=1');
  await has(staff.p,'Synthetic grouped account');
  await has(staff.p,'Read-only report of grouped accounts');
  assert.equal(await staff.p.locator('.gua a[href*="/line/"],.gua a[href*="/account/"],.gua a[href*="/master-register"],.gua a[href*="/master-review"]').count(),0);
  await staff.p.locator('.gua article summary').click();await has(staff.p,'0700000986');
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-delegated-grouped-upgrade-report');
  const groupedCsv=await staff.c.request.get(base+groupedPath+'/review.csv');assert.equal(groupedCsv.status(),200);
  assert.ok((await groupedCsv.text()).includes('0700000987'));
  assert.equal(await code(staff.c,base+groupedPath+'/line/31/review'),403);
  assert.equal(await code(staff.c,base+groupedPath+'/account/21/customer'),403);
  assert.equal(await code(other.c,base+groupedPath),403);
  await setGrouped(false);assert.equal(await code(staff.c,base+groupedPath),403);assert.equal(await code(staff.c,base+groupedPath+'/review.csv'),403);
  await goto(manager.p,groupedPath+'?panel=1');assert.ok(await manager.p.locator('.gua a[href*="/line/31/review"]').count()>0);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_GROUPED_UPGRADE_REPORT_PASS: actual grouped accounts, both lines, CSV, management action links hidden, direct correction routes denied, revocation, Manager baseline preserved');
  // The same canonical grouped account and line screens, exact safe verification grant.
  await db.query(`ALTER TABLE ga26_lines ADD service_type VARCHAR(30),ADD reviewed_by BIGINT,ADD reviewed_at DATETIME;
    ALTER TABLE ga26_accounts ADD source_row_numbers TEXT;
    ALTER TABLE bf26_contacts ADD tariff_description VARCHAR(100),ADD eligible_at DATE;
    CREATE TABLE ga26_line_review_history(id BIGINT AUTO_INCREMENT PRIMARY KEY,line_id BIGINT,batch_id BIGINT,account_id BIGINT,phone VARCHAR(30),decision VARCHAR(50),previous_state VARCHAR(40),new_state VARCHAR(40),previous_review_required TINYINT,new_review_required TINYINT,reviewer_id BIGINT,note TEXT,created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE customer_account_line_links(phone VARCHAR(30) PRIMARY KEY,account_id BIGINT,client_id BIGINT,base_line_id BIGINT,service_type VARCHAR(30),linked_by BIGINT,linked_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    UPDATE ga26_accounts SET account_number='QA-DETAILS' WHERE id=21;
    UPDATE ga26_lines SET line_status='already_linked',base_status='not_in_mobile_base' WHERE id=31;
    UPDATE clients SET line_status='active' WHERE id=987;
    INSERT INTO ga26_accounts(id,batch_id,account_name,review_status,line_count,source_names_json) VALUES(22,1,'Synthetic nonmobile business','missing_account_number',2,'[]');
    INSERT INTO ga26_lines(id,batch_id,ga_account_id,phone,review_required,review_state,line_status,base_status) VALUES(33,1,22,'0870000199',1,'pending','non_mobile_number','not_in_mobile_base'),(34,1,22,'0110000198',1,'pending','non_mobile_number','not_in_mobile_base');
    INSERT INTO ga26_lines(id,batch_id,ga_account_id,phone,review_required,review_state,line_status,base_status,crm_client_id) VALUES(35,1,21,'0700000973',1,'pending','duplicate_crm_line_review','not_in_mobile_base',971);
  `);
  const verifyCap='upgrades.grouped_verify';
  const setVerify=async on=>{const f=await openGrant();await f.form.locator('input[value="'+verifyCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  await setVerify(true);await goto(staff.p,groupedPath+'?mode=review&panel=1');
  assert.equal(await staff.p.locator('.gua a[href*="/line/31/review"]').count()>0,true);
  assert.equal(await staff.p.locator('.gua a[href*="/account/"],.gua a[href*="review.csv"]').count(),0);
  assert.equal(await code(staff.c,base+groupedPath+'/review.csv'),403);
  const verifyPath=id=>groupedPath+'/line/'+id+'/review?panel=1';
  await goto(staff.p,verifyPath(31));
  const verificationForm=staff.p.locator('form[action$="/line/31/resolve"]');
  const verificationFields=await verificationForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const verifyPost=(id,form)=>staff.c.request.post(base+groupedPath+'/line/'+id+'/resolve',{form,maxRedirects:0});
  const confirmedVerification={...verificationFields,confirm_evidence:'yes',verification_reason:'Verified synthetic source evidence'};
  assert.equal((await verifyPost(31,{...confirmedVerification,csrf_token:'invalid'})).status(),403);
  for(const action of ['select_account','select_name','create_account','choose_primary','reopen'])assert.equal((await verifyPost(31,{...confirmedVerification,action})).status(),403);
  assert.equal(await code(staff.c,base+groupedPath+'/account/21/customer'),403);
  assert.equal((await staff.c.request.post(base+groupedPath+'/line/31/customer',{form:confirmedVerification,maxRedirects:0})).status(),403);
  await db.query("UPDATE ga26_lines SET notes='New evidence after form opened' WHERE id=31");
  assert.equal((await verifyPost(31,confirmedVerification)).status(),409);
  await goto(staff.p,verifyPath(31));
  await verificationForm.locator('textarea[name=verification_reason]').fill('Verified synthetic source evidence');await verificationForm.locator('input[name=confirm_evidence]').check();
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-grouped-line-verification');
  await verificationForm.getByRole('button',{name:'Save verified line'}).click();
  await staff.p.getByText('Verified mobile 0700000987 is linked to QA-DETAILS.',{exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM ga26_lines WHERE id=31 AND review_state='mobile_approved' AND reviewed_by=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM customer_account_line_links WHERE phone='0700000987' AND account_id=987 AND client_id=987 AND linked_by=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id IN (987,986) AND account_id=987 AND is_active=1"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM ga26_line_review_history WHERE line_id=31 AND reviewer_id=10 AND note LIKE '%Verified synthetic source evidence%'"),1);
  await goto(staff.p,verifyPath(35));assert.equal(await staff.p.locator('form[action$="/line/35/resolve"]').count(),0);
  await goto(staff.p,verifyPath(33));
  const nonMobileForm=staff.p.locator('form[action$="/line/33/resolve"]'),nonMobileFields=await nonMobileForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const nonMobileDecision={...nonMobileFields,service_type:'voip',verification_reason:'Verified synthetic nonmobile evidence',confirm_evidence:'yes'};
  assert.equal((await verifyPost(33,{...nonMobileDecision,apply_group:'yes'})).status(),403);
  assert.equal((await verifyPost(33,nonMobileDecision)).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM ga26_lines WHERE id=33 AND service_type='voip' AND review_state='needs_info' AND review_required=1 AND reviewed_by=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM ga26_lines WHERE id=34 AND service_type IS NULL AND review_state='pending'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM customer_account_line_links WHERE phone='0870000199'"),0);
  await setVerify(false);assert.equal(await code(staff.c,base+verifyPath(33)),403);assert.equal((await verifyPost(33,nonMobileDecision)).status(),403);
  assert.equal(await code(other.c,base+verifyPath(31)),403);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_GROUPED_LINE_VERIFICATION_BROWSER_PASS: real single-line verification and pending nonmobile classification, current locked evidence, actual actor/history, distinct siblings, no duplicate/merge/account-move/create/export, stale and revoked forms denied');
  // Original-file evidence restoration, with actual parser and unchanged decisions.
  const evidenceCap='imports.source_evidence',evidencePath='/backoffice/data-import/source-evidence';
  const setEvidence=async on=>{const f=await openGrant();await f.form.locator('input[value="'+evidenceCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+evidencePath),403);await setEvidence(true);await goto(staff.p,evidencePath);
  const evidenceCsrf=await staff.p.locator('[name=source_evidence_csrf]').inputValue();
  const [[originalEvidence]]=await db.execute('SELECT id,row_fingerprint,raw_data_json FROM monthly_import_rows WHERE batch_id=?',[uploadBatch.id]);
  const [beforeMatches]=await db.execute('SELECT * FROM monthly_import_matches WHERE import_row_id=?',[originalEvidence.id]);
  const [beforeActions]=await db.execute('SELECT * FROM monthly_import_actions WHERE import_row_id=?',[originalEvidence.id]);
  const evidenceClients=await count('SELECT COUNT(*) n FROM clients');
  await db.execute("UPDATE monthly_import_rows SET raw_data_json=? WHERE id=?",['{"synthetic_old_evidence":true}',originalEvidence.id]);
  const evidencePost=(csrf,file=fixture)=>staff.c.request.post(base+'/backoffice/data-import/refresh-source-evidence',{multipart:{source_evidence_csrf:csrf,source_evidence_report:file},maxRedirects:0});
  assert.equal((await evidencePost('invalid')).status(),403);
  const wrongWorkbook=xlsx.utils.book_new();xlsx.utils.book_append_sheet(wrongWorkbook,xlsx.utils.aoa_to_sheet([['Cell Nr','Activation Date','Customer','Deal Sheet'],['0700000975','2026-12-01','Other synthetic','QA-WRONG']]),'Report');
  const wrongFile={...fixture,buffer:xlsx.write(wrongWorkbook,{bookType:'xlsx',type:'buffer'})};
  assert.equal((await evidencePost(evidenceCsrf,wrongFile)).status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_rows WHERE id=? AND raw_data_json LIKE '%synthetic_old_evidence%'",[originalEvidence.id]),1);
  await staff.p.locator('input[type=file]').setInputFiles(fixture);await staff.p.getByRole('button',{name:'Refresh source evidence',exact:true}).click();await staff.p.getByText(/Source evidence refreshed for batch #/).waitFor();
  const [[restored]]=await db.execute('SELECT raw_data_json,row_fingerprint FROM monthly_import_rows WHERE id=?',[originalEvidence.id]);
  assert.deepEqual(JSON.parse(restored.raw_data_json),require('../src/services/monthly-import-parser').parse(fixture.buffer,fixture.name).rows[0]);
  assert.equal(restored.row_fingerprint,originalEvidence.row_fingerprint);
  assert.deepEqual((await db.execute('SELECT * FROM monthly_import_matches WHERE import_row_id=?',[originalEvidence.id]))[0],beforeMatches);
  assert.deepEqual((await db.execute('SELECT * FROM monthly_import_actions WHERE import_row_id=?',[originalEvidence.id]))[0],beforeActions);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),evidenceClients);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='monthly_import_source_evidence_refreshed' AND staff_id=10 AND entity_id=?",[uploadBatch.id]),1);
  await shot(staff.p,'delegated-source-evidence-refresh');await setEvidence(false);assert.equal(await code(staff.c,base+evidencePath),403);assert.equal((await evidencePost(evidenceCsrf)).status(),403);
  console.log('TK2M_DELEGATED_SOURCE_EVIDENCE_BROWSER_PASS: real identical workbook, hash and row fingerprint, raw evidence restored, no matching/approval/customer changes, CSRF and revoke');
  // Actual Base Details Centre, not a synthetic navigation placeholder.
  await db.query(`ALTER TABLE monthly_import_batches MODIFY import_type ENUM('activation','upgrade','fixed_base','base_details') NOT NULL, MODIFY source_system ENUM('B12','SIEBEL','FIXED_BASE','VODACOM_BASE') NOT NULL;
    ALTER TABLE mobile_base_current MODIFY eligible_upgrade_flag VARCHAR(40), ADD churn_risk_ind VARCHAR(40);
    CREATE TABLE mobile_base_snapshots(id BIGINT PRIMARY KEY,batch_id BIGINT);
    CREATE TABLE mobile_events(id BIGINT PRIMARY KEY,event_type VARCHAR(30),staff_id BIGINT,agent_code VARCHAR(80));
    CREATE VIEW crm_v_mobile_events_current AS SELECT * FROM mobile_events;
    CREATE TABLE staff_external_codes(id BIGINT PRIMARY KEY);
    INSERT INTO mobile_events VALUES(1,'activation',20,'QA-CODE'),(2,'upgrade',NULL,'SADMIN');
    INSERT INTO monthly_import_batches(id,import_type,source_system,original_filename,file_hash,status,total_rows,valid_rows,imported_by,confirmed_by) VALUES(21,'base_details','VODACOM_BASE','QA base details report.xlsx',REPEAT('e',64),'confirmed',2,2,2,2);
    INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,phone_original,phone_normalised,account_number,customer_name,raw_data_json) VALUES(2101,21,2,REPEAT('f',64),'confirmed','0700000986','27700000986','QA-DETAILS','Synthetic Preserved Sibling','{}'),(2102,21,3,REPEAT('1',64),'confirmed','0700000181','27700000181','B0000181','Synthetic base prospect','{}');
  `);
  const baseDetailsPath='/backoffice/base-details',baseReport='base_details.report',baseReconcile='base_details.reconcile',baseRematch='base_details.rematch';
  const setBaseDetails=async keys=>{const f=await openGrant();for(const cap of [baseReport,baseReconcile,baseRematch])await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const basePost=(path,form)=>staff.c.request.post(base+baseDetailsPath+path,{form,maxRedirects:0});
  assert.equal(await code(staff.c,base+baseDetailsPath),403);await setBaseDetails([baseReport]);
  await goto(staff.p,baseDetailsPath);await has(staff.p,'QA base details report.xlsx');await has(staff.p,'Mobile event ledger');
  assert.equal(await staff.p.locator('form[method=post][action*="/backoffice/base-details/"]').count(),0);
  for(const path of ['/21/reconcile','/21/stage','/unify-accounts','/rematch-pending-mobile','/sync-events'])assert.equal((await basePost(path,{})).status(),403);
  await setBaseDetails([baseReconcile]);await goto(staff.p,baseDetailsPath);
  const baseForm=staff.p.locator('form[action$="/base-details/21/reconcile"]'),baseFields=await baseForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const confirmedBase={...baseFields,confirm_reconcile:'yes'};
  assert.equal((await basePost('/21/reconcile',{...confirmedBase,base_details_csrf:'invalid'})).status(),403);
  assert.equal((await basePost('/'+uploadBatch.id+'/reconcile',confirmedBase)).status(),409);
  const baseClientCount=await count('SELECT COUNT(*) n FROM clients'),baseAccountCount=await count('SELECT COUNT(*) n FROM customer_accounts'),baseCurrentCount=await count('SELECT COUNT(*) n FROM mobile_base_current');
  await baseForm.locator('[name=confirm_reconcile]').check();await baseForm.getByRole('button',{name:'Reconcile',exact:true}).click();
  await staff.p.getByText(/Reconciliation complete: 2 rows/).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id IN (2101,2102) AND action_type LIKE 'stage_base_%' AND approval_status='pending' AND applied_status='not_applied'"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_base_details_reconciled' AND staff_id=10 AND entity_id=21"),1);
  await db.execute("UPDATE monthly_import_matches SET review_status='rejected',review_notes='Independent QA decision' WHERE import_row_id=2102");
  await db.execute("UPDATE monthly_import_actions SET approval_status='rejected' WHERE import_row_id=2102");
  const [[priorBaseDecision]]=await db.execute('SELECT * FROM monthly_import_actions WHERE import_row_id=2102');
  assert.equal((await basePost('/21/reconcile',confirmedBase)).status(),302);
  assert.deepEqual((await db.execute('SELECT * FROM monthly_import_actions WHERE import_row_id=2102'))[0][0],priorBaseDecision);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),baseClientCount);assert.equal(await count('SELECT COUNT(*) n FROM customer_accounts'),baseAccountCount);assert.equal(await count('SELECT COUNT(*) n FROM mobile_base_current'),baseCurrentCount);
  for(const path of ['/21/stage','/unify-accounts','/rematch-pending-mobile','/sync-events'])assert.equal((await basePost(path,confirmedBase)).status(),403);
  await setBaseDetails([baseRematch]);await goto(staff.p,baseDetailsPath);
  assert.equal(await staff.p.locator('form[action$="/21/reconcile"]').count(),0);
  // Current source evidence now exists for an otherwise unmatched pending monthly row.
  await db.query("INSERT INTO mobile_base_current(id,account_code,account_code_core,msisdn_original,msisdn_normalised,account_id,eligible_upgrade_flag) VALUES(9876,'QA-DETAILS','QA-DETAILS','0700000182','27700000182',987,'Y')");
  await db.query("INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,phone_original,phone_normalised,customer_name,raw_data_json) VALUES(2182,20,8,REPEAT('2',64),'confirmed','0700000182','27700000182','Synthetic re-match','{}')");
  await db.query("INSERT INTO monthly_import_matches(import_row_id,classification,match_domain,confidence_score,match_reason,candidate_json) VALUES(2182,'new_record','mobile',0,'Synthetic pending new customer','{}')");
  await db.query("INSERT INTO monthly_import_actions(import_row_id,match_id,action_type,target_entity_type,proposed_json) SELECT import_row_id,id,'create_mobile_record','clients','{}' FROM monthly_import_matches WHERE import_row_id=2182");
  const rematchForm=staff.p.locator('form[action$="/rematch-pending-mobile"]'),rematchFields=await rematchForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await basePost('/rematch-pending-mobile',{...rematchFields,confirm_rematch:'yes',base_details_csrf:'invalid'})).status(),403);
  await rematchForm.locator('[name=confirm_rematch]').check();await rematchForm.getByRole('button',{name:'Re-match pending mobile imports'}).click();await staff.p.getByText(/Pending mobile re-match complete/).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id=2182 AND action_type='link_existing_mobile_base' AND approval_status='pending' AND applied_status='not_applied'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type='delegated_pending_mobile_imports_rematched'"),1);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),baseClientCount);
  assert.equal(await count('SELECT COUNT(*) n FROM customer_accounts'),baseAccountCount);
  assert.equal(await count('SELECT COUNT(*) n FROM mobile_base_current'),baseCurrentCount+1);
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-base-details-responsibility');
  await setBaseDetails([]);assert.equal(await code(staff.c,base+baseDetailsPath),403);assert.equal((await basePost('/rematch-pending-mobile',{...rematchFields,confirm_rematch:'yes'})).status(),403);
  assert.equal((await basePost('/21/reconcile',confirmedBase)).status(),403);await goto(manager.p,baseDetailsPath);assert.ok(await manager.p.locator('form[action$="/unify-accounts"]').count()>0);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_BASE_DETAILS_BROWSER_PASS: actual report, pending-only per-batch matching, non-base and protected operations denied, preserved independent decisions, actual rematch against source line, transactional actor audit, revoke and management baseline');
  // Existing publication: independent exact approval, single locked commit,
  // no general bulk authority, no identity or creation work.
  await db.query(`ALTER TABLE fixed_services ADD router_model VARCHAR(100), ADD package_name_normalised VARCHAR(100), ADD raw_import_json LONGTEXT, ADD updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, ADD service_status VARCHAR(30);
    INSERT INTO clients(id,account_id,client_name,cell_number,cell_number_normalised,account_number,is_active,lifecycle_status,line_status,contract_term_months) VALUES (1963,987,'Synthetic publication mobile','0700001963','27700001963','QA-DETAILS',1,'client','active',24),(1964,987,'Synthetic own approval','0700001964','27700001964','QA-DETAILS',1,'client','active',24),(1965,987,'Synthetic unapproved mobile','0700001965','27700001965','QA-DETAILS',1,'client','active',24),(1966,987,'Synthetic archived mobile','0700001966','27700001966','QA-DETAILS',0,'client','inactive',24);
    INSERT INTO fixed_accounts(id,customer_name,account_number,account_id,account_number_normalised,account_status) VALUES(1967,'Synthetic existing fixed','QA-DETAILS',987,'QA-DETAILS','active');
    INSERT INTO fixed_services(id,fixed_account_id,service_title,order_number,solution_id,service_status) VALUES(1968,1967,'Synthetic existing fixed','QA-PUB-ORDER','QA-PUB-SOLUTION','active');
    INSERT INTO monthly_import_batches(id,import_type,source_system,original_filename,file_hash,status,total_rows,valid_rows,imported_by,confirmed_by) VALUES(22,'upgrade','B12','QA approved existing mobiles.xlsx',REPEAT('3',64),'confirmed',5,5,2,2),(23,'fixed_base','FIXED_BASE','QA approved fixed.xlsx',REPEAT('4',64),'confirmed',1,1,2,2);
    INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,phone_original,phone_normalised,account_number,customer_name,transaction_date,package_name,raw_data_json) VALUES
    (2201,22,2,REPEAT('5',64),'confirmed','0700001963','27700001963','QA-DETAILS','Synthetic approved mobile','2026-12-01','QA published plan','{}'),
    (2202,22,3,REPEAT('6',64),'confirmed','0700001964','27700001964','QA-DETAILS','Synthetic own approval','2026-12-01','QA must stay blank','{}'),
    (2203,22,4,REPEAT('7',64),'confirmed','0700001965','27700001965','QA-DETAILS','Synthetic pending approval','2026-12-01','QA must stay blank','{}'),
    (2204,22,5,REPEAT('8',64),'confirmed','0700001966','27700001966','QA-DETAILS','Synthetic archived mobile','2026-12-01','QA must stay blank','{}'),
    (2205,22,6,REPEAT('9',64),'confirmed','0700001969','27700001969','QA-DETAILS','Synthetic prohibited creation','2026-12-01','QA must not create','{}');
    INSERT INTO monthly_import_rows(id,batch_id,source_row_number,row_fingerprint,import_status,account_number,customer_name,transaction_date,package_name,order_number,solution_id,raw_data_json) VALUES(2301,23,2,REPEAT('0',64),'confirmed','QA-DETAILS','Synthetic approved fixed','2026-12-01','QA published fixed plan','QA-PUB-ORDER','QA-PUB-SOLUTION','{}');
    INSERT INTO monthly_import_matches(import_row_id,classification,match_domain,confidence_score,proposed_client_id,proposed_account_id,review_status,reviewed_by,reviewed_at,match_reason,candidate_json) VALUES
    (2201,'exact_match','mobile',100,1963,987,'approved',2,NOW(),'Synthetic verified','{}'),(2202,'exact_match','mobile',100,1964,987,'approved',10,NOW(),'Synthetic self approval','{}'),(2203,'exact_match','mobile',100,1965,987,'pending',NULL,NULL,'Synthetic unapproved','{}'),(2204,'exact_match','mobile',100,1966,987,'approved',2,NOW(),'Synthetic archived','{}'),(2205,'new_record','mobile',100,NULL,987,'approved',2,NOW(),'Synthetic new customer','{}');
    INSERT INTO monthly_import_matches(import_row_id,classification,match_domain,confidence_score,proposed_account_id,proposed_fixed_account_id,proposed_fixed_service_id,review_status,reviewed_by,reviewed_at,match_reason,candidate_json) VALUES(2301,'exact_match','fixed',100,987,1967,1968,'approved',2,NOW(),'Synthetic existing fixed','{}');
    INSERT INTO monthly_import_actions(import_row_id,match_id,action_type,target_entity_type,target_entity_id,approval_status,approved_by,approved_at,proposed_json) SELECT import_row_id,id,IF(import_row_id=2205,'create_mobile_record',IF(import_row_id=2301,'link_fixed_service','link_mobile_client')),IF(import_row_id=2301,'fixed_services','clients'),COALESCE(proposed_client_id,proposed_fixed_service_id),review_status,reviewed_by,reviewed_at,'{}' FROM monthly_import_matches WHERE import_row_id BETWEEN 2201 AND 2301;
  `);
  const publicationCap='imports.publish_existing',publicationPath='/backoffice/monthly-import-management/bulk/preview?view=publish',publicationPost='/backoffice/monthly-import-management/bulk/publish-existing';
  const setPublication=async on=>{const f=await openGrant();await f.form.locator('input[value="'+publicationCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const submitPublication=form=>staff.c.request.post(base+publicationPost,{form,maxRedirects:0});
  assert.equal(await code(staff.c,base+publicationPath),403);
  await setPublication(true);await goto(staff.p,publicationPath);
  await has(staff.p,'2 independently approved record(s) ready');
  assert.equal(await staff.p.locator('[data-publication-action]').count(),2);
  assert.equal(await staff.p.locator('form[action$="/bulk/finalise"]').count(),0);
  assert.equal(await code(staff.c,base+'/backoffice/monthly-import-management.csv'),403);
  assert.equal(await code(staff.c,base+'/backoffice/monthly-import-management/bulk/preview'),403);
  assert.equal((await staff.c.request.post(base+'/backoffice/monthly-import-management/bulk/finalise',{form:{confirm_bulk:'yes'},maxRedirects:0})).status(),403);
  const pubFields=async()=>({publication_token:await staff.p.locator('[name=publication_token]').inputValue(),confirm_publication:'yes'});
  const stalePublication=await pubFields();
  assert.equal((await submitPublication({...stalePublication,publication_token:'invalid'})).status(),403);
  await db.execute("UPDATE clients SET notes='Synthetic newer record evidence' WHERE id=1963");
  assert.equal((await submitPublication(stalePublication)).status(),409);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id IN (2201,2301) AND applied_status='not_applied'"),2);
  await goto(staff.p,publicationPath);const revokedPublication=await pubFields();await setPublication(false);assert.equal((await submitPublication(revokedPublication)).status(),403);
  await setPublication(true);await goto(staff.p,publicationPath);
  const finalPublication=await pubFields();
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'delegated-existing-publication');
  const publicationClients=await count('SELECT COUNT(*) n FROM clients'),publicationAccounts=await count('SELECT COUNT(*) n FROM customer_accounts'),publicationFixed=await count('SELECT COUNT(*) n FROM fixed_services');
  await staff.p.locator('[name=confirm_publication]').check();await staff.p.getByRole('button',{name:'Publish approved records',exact:true}).click();
  await staff.p.getByRole('heading',{name:'Approved existing records published',exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id IN (2201,2301) AND approval_status='approved' AND approved_by=2 AND applied_status='applied' AND applied_by=10"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_matches WHERE import_row_id IN (2201,2301) AND reviewed_by=2 AND review_status='approved'"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE id=1963 AND package_name='QA published plan' AND previous_upgrade_date='2026-12-01' AND next_upgrade_date='2028-12-01' AND account_id=987"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_services WHERE id=1968 AND fixed_account_id=1967 AND package_name='QA published fixed plan' AND activation_date='2026-12-01'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM monthly_import_actions WHERE import_row_id BETWEEN 2202 AND 2205 AND applied_status='not_applied'"),4);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_existing_import_applied' AND staff_id=10"),2);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),publicationClients);assert.equal(await count('SELECT COUNT(*) n FROM customer_accounts'),publicationAccounts);assert.equal(await count('SELECT COUNT(*) n FROM fixed_services'),publicationFixed);
  assert.equal((await submitPublication(finalPublication)).status(),403);
  assert.equal(await code(other.c,base+publicationPath),403);await setPublication(false);assert.equal(await code(staff.c,base+publicationPath),403);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_EXISTING_PUBLICATION_BROWSER_PASS: real independently approved existing mobile and fixed updates, actor and independent decisions preserved, stale/replay/revoked denied, no new customer/account/service or general approval authority');
  // Real read-only administration/report routes and separate permissions.
  await db.query("ALTER TABLE inquiries ADD priority VARCHAR(30) DEFAULT 'normal';");
  await db.query("INSERT INTO inquiries(id,client_id,client_name,cell_number,query_text,action_taken,status,priority,assigned_staff_id,staff_id,follow_up_at) VALUES(1951,1963,'Synthetic operational inquiry','0700001963','Synthetic open issue','Synthetic pending work','open','high',20,20,DATE_SUB(NOW(),INTERVAL 1 DAY))");
  await db.query("UPDATE clients SET birthday=DATE_SUB(CURRENT_DATE(),INTERVAL 35 YEAR),id_number='QA-BIRTHDAY-ONE' WHERE id IN (987,986)");
  const reportCaps=['work.command_report','work.inquiries_report','reports.birthdays','fixed.report'];
  const reportPaths=['/command-centre','/work-centre?view=all','/reports?type=birthdays&window=today','/fixed-centre'];
  const setReportCaps=async keys=>{const f=await openGrant();for(const cap of reportCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  for(const path of reportPaths)assert.equal(await code(staff.c,base+path),403);
  for(let i=0;i<reportCaps.length;i++){
    await setReportCaps([reportCaps[i]]);await goto(staff.p,reportPaths[i]);
    for(let j=0;j<reportPaths.length;j++)if(i!==j)assert.equal(await code(staff.c,base+reportPaths[j]),403);
    if(i===0){await staff.p.getByRole('heading',{name:'Shop Command Centre'}).waitFor();assert.equal(await staff.p.locator('a[href$="/management"],a[href*="/approvals"],a[href*="/tasks/"]').count(),0);await has(staff.p,'Unassigned inquiries');}
    if(i===1){await has(staff.p,'Synthetic operational inquiry');assert.equal(await staff.p.locator('a[href$="/dashboard/inquiries/1951"]').count(),0);await goto(staff.p,'/work-centre?view=overdue');await has(staff.p,'Synthetic operational inquiry');}
    if(i===2){await staff.p.getByRole('heading',{name:'Birthday Report'}).waitFor();assert.equal(await staff.p.locator('select[name=type] option').count(),1);assert.equal(await code(staff.c,base+'/reports?type=upgrades'),403);await has(staff.p,'Synthetic');}
    if(i===3){await has(staff.p,'Synthetic existing fixed');const csv=await staff.c.request.get(base+'/fixed-centre.csv');assert.equal(csv.status(),200);assert.match(await csv.text(),/QA published fixed plan/);assert.equal(await code(staff.c,base+'/fixed/services/new'),403);assert.equal((await staff.c.request.post(base+'/fixed/services/1968',{form:{package_name:'Denied synthetic update'},maxRedirects:0})).status(),403);}
    await shot(staff.p,'delegated-admin-report-'+i);
  }
  await setReportCaps([]);for(const path of reportPaths)assert.equal(await code(staff.c,base+path),403);
  assert.equal(await code(staff.c,base+'/fixed-centre.csv'),403);for(const path of reportPaths)assert.equal(await code(other.c,base+path),403);
  assert.equal(await code(manager.c,base+'/work-centre?view=all'),200);assert.equal(await code(manager.c,base+'/fixed-centre.csv'),200);
  console.log('TK2M_DELEGATED_ADMIN_REPORTS_BROWSER_PASS: command aggregate, actual work-centre inquiries, grouped birthdays and fixed-services report/CSV; exact independent grants and revoke, no protected command links or fixed writes, baseline retained');
  // Account Intelligence uses actual original PDF bytes, private file storage, canonical views and MariaDB.
  await db.query(read('migrations/039_account_intelligence.sql'));
  function makeBillingPdf(lines){
  const escape=s=>s.replace(/\\/g,'\\\\').replace(/\(/g,'\\(').replace(/\)/g,'\\)');
  const content=['BT','/F1 9 Tf','12 TL','40 750 Td'];
  for(const [i,line] of lines.entries()){
    if(i)content.push('T*');
    content.push('('+escape(line)+') Tj');
  }
  content.push('ET');
  const stream=Buffer.from(content.join('\n'),'latin1');
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 620 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length '+stream.length+' >>\nstream\n'+stream.toString('latin1')+'\nendstream'
  ];
  let pdf='%PDF-1.4\n',offsets=[0];
  for(let i=0;i<objects.length;i++){
    offsets.push(Buffer.byteLength(pdf,'latin1'));
    pdf+=(i+1)+' 0 obj\n'+objects[i]+'\nendobj\n';
  }
  const start=Buffer.byteLength(pdf,'latin1');
  pdf+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for(let i=1;i<offsets.length;i++)pdf+=String(offsets[i]).padStart(10,'0')+' 00000 n \n';
  pdf+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n';
  return Buffer.from(pdf,'latin1');
}
  const billingPath='/backoffice/account-intelligence',billingCaps=['billing.report','billing.upload','billing.investigate'];
  const setBilling=async keys=>{const f=await openGrant();for(const cap of billingCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const makeStatement=(account,name,reference)=>({name:account+'.pdf',mimeType:'application/pdf',buffer:makeBillingPdf(['Account Holder: '+name,'Account Number: '+account,'2026/10/03 INV B600001003 '+reference+' R17.29 R600.00','2026/11/03 INV B600001005 '+reference+' R30.00 R630.00'])});
  const billFile=makeStatement('B0001963','Synthetic independent billing','999196301'),ownBillFile=makeStatement('B0001964','Synthetic own billing','999196401');
  const billPost=(ctx,csrf,file)=>ctx.request.post(base+billingPath+'/upload',{multipart:{csrf,kind:'statement',documents:file},maxRedirects:0});
  const initialBillingClients=await count('SELECT COUNT(*) n FROM clients'),initialBillingAccounts=await count('SELECT COUNT(*) n FROM customer_accounts');
  await goto(manager.p,billingPath);const managerBillingCsrf=await manager.p.locator('form[action$="/upload"] [name=csrf]').inputValue();
  assert.equal((await billPost(manager.c,managerBillingCsrf,billFile)).status(),303);
  const [[billDoc]]=await db.execute("SELECT * FROM account_intelligence_documents WHERE account_number='B0001963'");assert.equal(Number(billDoc.uploaded_by),2);
  assert.equal(await code(staff.c,base+billingPath),403);
  await setBilling(['billing.upload']);await goto(staff.p,billingPath+'?view=upload');
  assert.equal(await staff.p.locator('#ai-account').count(),0);assert.equal(await staff.p.getByText('Document register (latest 80)',{exact:true}).count(),0);
  assert.equal(await code(staff.c,base+billingPath+'/source/'+billDoc.id),403);
  const uploadBillingCsrf=await staff.p.locator('form[action$="/upload"] [name=csrf]').inputValue();
  assert.equal((await billPost(staff.c,'bad',ownBillFile)).status(),403);
  await staff.p.locator('#ai-files').setInputFiles(ownBillFile);await staff.p.getByRole('button',{name:'Upload & extract'}).click();await has(staff.p,'1 documents saved');
  const [[ownBillDoc]]=await db.execute("SELECT * FROM account_intelligence_documents WHERE account_number='B0001964'");assert.equal(Number(ownBillDoc.uploaded_by),10);
  assert.equal(await count("SELECT COUNT(*) n FROM account_intelligence_entries WHERE document_id=?",[ownBillDoc.id]),2);
  assert.equal((await billPost(staff.c,uploadBillingCsrf,ownBillFile)).status(),303);
  assert.equal(await count("SELECT COUNT(*) n FROM account_intelligence_documents WHERE account_number='B0001964'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_billing_source_upload' AND staff_id=10"),2);
  await setBilling(['billing.report']);
  const independentBill=billingPath+'?account=B0001963&month=2026-11';
  await goto(staff.p,independentBill);
  await has(staff.p,'R12.71');assert.equal(await staff.p.locator('.ai-shell form[method=post]').count(),0);
  assert.equal(await staff.p.locator('a[href*="/email-draft"],a[href*="/identity-reviews"],a[href*="/customer-report"]').count(),0);
  const downloadedBill=await staff.c.request.get(base+billingPath+'/source/'+billDoc.id);assert.equal(downloadedBill.status(),200);assert.deepEqual(await downloadedBill.body(),billFile.buffer);
  for(const path of ['/identity-reviews','/customer-report?account=B0001963&month=2026-11','/email-draft?account=B0001963&month=2026-11'])assert.equal(await code(staff.c,base+billingPath+path),403);
  assert.equal((await billPost(staff.c,uploadBillingCsrf,ownBillFile)).status(),403);
  await setBilling(['billing.investigate']);await goto(staff.p,independentBill);
  const billReview=staff.p.locator('form[action$="/review"]').first(),reviewFields=await billReview.evaluate(f=>Object.fromEntries(new FormData(f)));
  const postReview=form=>staff.c.request.post(base+billingPath+'/review',{form,maxRedirects:0});
  const decision={...reviewFields,reason:'Independent synthetic evidence requires supplier investigation'};
  assert.equal((await postReview({...decision,csrf:'bad'})).status(),403);
  assert.equal((await postReview({...decision,status:'verified'})).status(),403);
  await db.execute("UPDATE account_intelligence_entries SET amount_cents=3100 WHERE document_id=? AND billing_month='2026-11'",[billDoc.id]);
  assert.equal((await postReview(decision)).status(),409);
  await goto(staff.p,independentBill);await billReview.locator('textarea[name=reason]').fill(decision.reason);await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'delegated-billing-investigation');
  await billReview.getByRole('button',{name:'Save investigation'}).click();await has(staff.p,'Internal investigation recorded');
  assert.equal(await count("SELECT COUNT(*) n FROM account_intelligence_reviews WHERE account_number='B0001963' AND status='investigate' AND reviewer_id=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='delegated_billing_investigation' AND staff_id=10"),1);
  await goto(staff.p,billingPath+'?account=B0001964&month=2026-11');assert.equal(await staff.p.locator('form[action$="/review"]').count(),0);
  await goto(manager.p,independentBill);
  const managerReview=manager.p.locator('form[action$="/review"]').first();await managerReview.locator('select[name=status]').selectOption('verified');await managerReview.locator('textarea[name=reason]').fill('Independent management evidence reviewed');await managerReview.getByRole('button',{name:'Save review'}).click();
  await has(manager.p,'Difference review recorded');
  await goto(staff.p,independentBill);assert.equal(await staff.p.locator('form[action$="/review"]').count(),0);
  assert.equal(await count("SELECT COUNT(*) n FROM account_intelligence_reviews WHERE account_number='B0001963' AND status='verified' AND reviewer_id=2"),1);
  for(const path of ['/confirm-account','/correct-account','/identity-reviews/decision','/approve-communication','/email-draft'])assert.equal((await staff.c.request.post(base+billingPath+path,{form:decision,maxRedirects:0})).status(),403);
  await setBilling([]);assert.equal(await code(staff.c,base+billingPath),403);assert.equal((await postReview(decision)).status(),403);assert.equal(await code(staff.c,base+billingPath+'/source/'+billDoc.id),403);assert.equal(await code(other.c,base+billingPath),403);
  assert.equal(await count('SELECT COUNT(*) n FROM clients'),initialBillingClients);assert.equal(await count('SELECT COUNT(*) n FROM customer_accounts'),initialBillingAccounts);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_ACCOUNT_INTELLIGENCE_BROWSER_PASS: real PDF upload/readback, separate original evidence and report access, independent internal investigations, locked revision, protected verified decision and external communication, actual actor audit, withdrawal and manager baseline');
  // Fixed maintenance through canonical edit templates; existing data and links are preserved.
  await db.query("ALTER TABLE fixed_accounts ADD contact_name VARCHAR(160),ADD contact_number_normalised VARCHAR(20),ADD authorised_contact_name VARCHAR(160),ADD authorised_contact_number VARCHAR(30),ADD authority_status VARCHAR(30),ADD notes TEXT,ADD updated_at DATETIME DEFAULT CURRENT_TIMESTAMP; ALTER TABLE fixed_services ADD cancellation_date DATE,ADD installation_address VARCHAR(255),ADD technical_notes TEXT;");
  await db.query("UPDATE fixed_accounts SET assigned_staff_id=20,authority_status='confirmed',authorised_contact_name='Synthetic authorised person',authorised_contact_number='0700000111',linked_mobile_account_number='QA-DETAILS',contact_name='Synthetic previous contact' WHERE id=1967");
  await db.query("INSERT INTO fixed_services(id,fixed_account_id,service_title,branch_name,order_number,solution_id,service_status,cancellation_date) VALUES(1969,1967,'Synthetic cancelled service','Retained cancelled site','QA-CANCEL-ORDER','QA-CANCEL-SOLUTION','cancelled','2026-10-01')");
  const fixedCaps=['fixed.contact_details','fixed.service_details'];
  const setFixed=async keys=>{const f=await openGrant();for(const cap of fixedCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const maintPath='/fixed-centre?view=maintenance&q=QA-DETAILS',fixedContactPath='/fixed/accounts/1967/edit',fixedServicePath='/fixed/services/1968/edit?responsibility=1';
  const postFixed=(path,form)=>staff.c.request.post(base+path,{form,maxRedirects:0});
  assert.equal(await code(staff.c,base+maintPath),403);assert.equal(await code(staff.c,base+fixedContactPath),403);assert.equal(await code(staff.c,base+fixedServicePath),403);
  await setFixed(['fixed.contact_details']);await goto(staff.p,maintPath);
  await staff.p.getByRole('link',{name:'Maintain contact'}).waitFor();assert.equal(await staff.p.getByRole('link',{name:'Maintain technical details'}).count(),0);
  assert.equal(await code(staff.c,base+'/fixed-centre.csv'),403);assert.equal(await code(staff.c,base+fixedServicePath),403);
  await staff.p.getByRole('link',{name:'Maintain contact'}).click();
  const fixedContactForm=staff.p.locator('form[action$="/fixed/accounts/1967"]'),fixedContactFields=await fixedContactForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const contactUpdate={...fixedContactFields,contact_name:'Synthetic updated contact',contact_number:'0700000112',email:'verified@example.invalid',notes:'Synthetic contact maintenance',fixed_reason:'Verified synthetic customer contact details'};
  assert.equal((await postFixed('/fixed/accounts/1967',{...contactUpdate,fixed_csrf:'bad'})).status(),403);
  for(const key of ['customer_name','assigned_staff_id','authority_status','linked_mobile_account_number','account_status','authorised_contact_name'])assert.equal((await postFixed('/fixed/accounts/1967',{...contactUpdate,[key]:'forged'})).status(),403);
  assert.equal((await postFixed('/fixed/accounts/1967',{...contactUpdate,contact_number:'123'})).status(),400);
  await db.query("UPDATE fixed_accounts SET notes='Synthetic changed evidence' WHERE id=1967");
  assert.equal((await postFixed('/fixed/accounts/1967',contactUpdate)).status(),409);
  await goto(staff.p,fixedContactPath);
  for(const key of ['contact_name','contact_number','email','notes','fixed_reason'])await fixedContactForm.locator('[name='+key+']').fill(contactUpdate[key]);
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'delegated-fixed-contact-maintenance');await fixedContactForm.getByRole('button',{name:'Save verified contact'}).click();await has(staff.p,'Verified fixed details saved.');
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_accounts WHERE id=1967 AND contact_name='Synthetic updated contact' AND contact_number_normalised='27700000112' AND email='verified@example.invalid' AND assigned_staff_id=20 AND authority_status='confirmed' AND authorised_contact_name='Synthetic authorised person' AND linked_mobile_account_number='QA-DETAILS' AND account_status='active' AND account_id=987"),1);
  await setFixed(['fixed.service_details']);assert.equal(await code(staff.c,base+fixedContactPath),403);await goto(staff.p,maintPath);
  assert.equal(await staff.p.getByRole('link',{name:'Maintain contact'}).count(),0);assert.equal(await staff.p.getByRole('link',{name:'Maintain technical details'}).count(),1);
  assert.equal(await code(staff.c,base+'/fixed/services/1969/edit?responsibility=1'),409);
  await staff.p.getByRole('link',{name:'Maintain technical details'}).click();
  const fixedServiceForm=staff.p.locator('form[action$="/fixed/services/1968"]'),fixedServiceFields=await fixedServiceForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const serviceUpdate={...fixedServiceFields,branch_name:'Synthetic verified site',router_model:'Synthetic router',package_name:'Synthetic verified package',installation_address:'Synthetic address',technical_notes:'Synthetic checked service',fixed_reason:'Verified existing synthetic site evidence'};
  for(const key of ['fixed_account_id','order_number','solution_id','mac_address','sim_number','service_status','activation_date','cancellation_date'])assert.equal((await postFixed('/fixed/services/1968',{...serviceUpdate,[key]:'forged'})).status(),403);
  await setFixed([]);assert.equal((await postFixed('/fixed/services/1968',serviceUpdate)).status(),403);assert.equal(await code(staff.c,base+maintPath),403);
  await setFixed(['fixed.service_details']);await goto(staff.p,fixedServicePath);
  for(const key of ['branch_name','router_model','package_name','installation_address','technical_notes','fixed_reason'])await fixedServiceForm.locator('[name='+key+']').fill(serviceUpdate[key]);
  await shot(staff.p,'delegated-fixed-service-maintenance');await fixedServiceForm.getByRole('button',{name:'Save verified technical details'}).click();await has(staff.p,'Verified fixed details saved.');
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_services WHERE id=1968 AND branch_name='Synthetic verified site' AND package_name_normalised='SYNTHETIC VERIFIED PACKAGE' AND fixed_account_id=1967 AND order_number='QA-PUB-ORDER' AND solution_id='QA-PUB-SOLUTION' AND service_status='active' AND activation_date='2026-12-01'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_services WHERE id=1969 AND service_status='cancelled' AND cancellation_date='2026-10-01'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type IN ('delegated_fixed_account_details','delegated_fixed_service_details')"),2);
  await setFixed([]);assert.equal(await code(staff.c,base+fixedServicePath),403);assert.equal(await code(other.c,base+maintPath),403);
  await goto(manager.p,fixedContactPath);
  await manager.p.getByRole('link',{name:'Manage account ownership'}).waitFor();
  assert.equal(await manager.p.locator('[name=assigned_staff_id]').count(),0);
  const managerFixedForm=manager.p.locator('form[action$="/fixed/accounts/1967"]');
  const managerFixedFields=await managerFixedForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const managerFixedSave=await manager.c.request.post(base+'/fixed/accounts/1967',{form:{...managerFixedFields,assigned_staff_id:'10'},maxRedirects:0});
  assert.equal(managerFixedSave.status(),302);
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_accounts WHERE id=1967 AND assigned_staff_id=20 AND account_id=987 AND linked_mobile_account_number='QA-DETAILS'"),1,'legacy contact save cannot change account ownership');
  await goto(manager.p,'/fixed/services/1968/edit');await manager.p.locator('select[name=service_status]').waitFor();
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_FIXED_MAINTENANCE_BROWSER_PASS: canonical contact and service forms, exact grants, stale and forged protected fields denied, active record only, independently scoped report, actor audit and preserved identities, links, assignment and cancelled service');
  // Independent open team inquiry coordination and resolution, no owner note or customer reassignment.
  await db.query("ALTER TABLE inquiries ADD result_found TEXT,ADD owner_note TEXT,ADD owner_note_updated_by BIGINT,ADD owner_note_updated_at DATETIME,ADD completed_at DATETIME,ADD completed_by BIGINT,ADD updated_at DATETIME DEFAULT CURRENT_TIMESTAMP; ALTER TABLE inquiry_categories ADD is_active TINYINT DEFAULT 1,ADD sort_order INT DEFAULT 0; CREATE TABLE inquiry_notes(id BIGINT AUTO_INCREMENT PRIMARY KEY,inquiry_id BIGINT,staff_id BIGINT,note TEXT,created_at DATETIME DEFAULT CURRENT_TIMESTAMP);");
  await db.query("INSERT INTO inquiry_categories(id,category_name,is_active,sort_order) VALUES(1951,'Synthetic operations category',1,1),(1952,'Synthetic inactive category',0,2)");
  await db.query("UPDATE inquiries SET owner_note='QA PRIVATE OWNER NOTE NEVER DELEGATE',category_id=1951,result_found='Synthetic initial result',priority='normal' WHERE id=1951");
  await db.query("INSERT INTO inquiries(id,client_id,client_name,cell_number,query_text,status,priority,assigned_staff_id,staff_id,owner_note) VALUES(1952,1964,'Synthetic owner inquiry','0700001964','Protected owner inquiry','open','urgent',1,1,'QA OWNER ONLY'),(1953,1965,'Synthetic own inquiry','0700001965','Ordinary own closure','open','normal',10,10,NULL)");
  const inqCaps=['work.inquiries_coordinate','work.inquiries_resolve'];
  const setInquiries=async keys=>{const f=await openGrant();for(const cap of inqCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const inqPath='/dashboard/inquiries/1951',workPath='/work-centre?view=all',postInquiry=form=>staff.c.request.post(base+inqPath,{form,maxRedirects:0});
  assert.equal(await code(staff.c,base+inqPath),403);
  assert.equal((await staff.c.request.post(base+'/inquiries/1951/close',{maxRedirects:0})).status(),404);
  assert.equal(await count("SELECT COUNT(*) n FROM inquiries WHERE id=1951 AND status='open'"),1);
  assert.equal((await staff.c.request.post(base+'/inquiries/1953/close',{maxRedirects:0})).status(),200);
  assert.equal(await count("SELECT COUNT(*) n FROM inquiries WHERE id=1953 AND status='resolved' AND completed_by=10"),1);
  await setInquiries(['work.inquiries_coordinate']);await goto(staff.p,workPath);await has(staff.p,'Synthetic operational inquiry');assert.equal(await staff.p.getByText('Synthetic owner inquiry',{exact:true}).count(),0);
  assert.equal(await code(staff.c,base+'/dashboard/inquiries/1952'),403);assert.equal(await code(staff.c,base+'/dashboard/inquiries/1953'),409);
  await goto(staff.p,inqPath);assert.equal(await staff.p.getByText('QA PRIVATE OWNER NOTE NEVER DELEGATE',{exact:true}).count(),0);
  const coordinateForm=staff.p.locator('form').filter({has:staff.p.locator('input[name=inquiry_action][value=coordinate]')});
  assert.equal(await staff.p.locator('input[name=inquiry_action][value=resolve]').count(),0);
  const inqFields=await coordinateForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const coord={...inqFields,category_id:'1951',priority:'urgent',status:'waiting_network',assigned_staff_id:'20',follow_up_at:'2026-12-11T09:00',reason:'Verified pending synthetic supplier response'};
  assert.equal((await postInquiry({...coord,inquiry_csrf:'bad'})).status(),403);
  assert.equal((await postInquiry({...coord,owner_note:'overwrite'})).status(),403);
  assert.equal((await postInquiry({...coord,status:'resolved'})).status(),403);
  assert.equal((await postInquiry({...coord,assigned_staff_id:'1'})).status(),409);
  assert.equal((await postInquiry({...coord,assigned_staff_id:'10'})).status(),403);
  assert.equal((await postInquiry({...coord,category_id:'1952'})).status(),409);
  await db.query("UPDATE inquiries SET action_taken='Synthetic current change' WHERE id=1951");
  assert.equal((await postInquiry(coord)).status(),409);
  await goto(staff.p,inqPath);
  await coordinateForm.locator('[name=category_id]').selectOption('1951');await coordinateForm.locator('[name=priority]').selectOption('urgent');await coordinateForm.locator('[name=status]').selectOption('waiting_network');await coordinateForm.locator('[name=assigned_staff_id]').selectOption('20');await coordinateForm.locator('[name=follow_up_at]').fill(coord.follow_up_at);await coordinateForm.locator('[name=reason]').fill(coord.reason);
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'delegated-inquiry-coordination');await coordinateForm.getByRole('button',{name:'Save inquiry coordination'}).click();await has(staff.p,'Case updated successfully.');
  assert.equal(await count("SELECT COUNT(*) n FROM inquiries WHERE id=1951 AND status='waiting_network' AND assigned_staff_id=20 AND priority='urgent' AND owner_note='QA PRIVATE OWNER NOTE NEVER DELEGATE' AND completed_at IS NULL AND staff_id=20"),1);
  const [[assignmentBeforeInquiry]]=await db.execute('SELECT * FROM customer_accounts WHERE id=987');
  await setInquiries(['work.inquiries_resolve']);await goto(staff.p,inqPath);assert.equal(await staff.p.locator('input[name=inquiry_action][value=coordinate]').count(),0);
  const resolveForm=staff.p.locator('form').filter({has:staff.p.locator('input[name=inquiry_action][value=resolve]')});
  const resolution={...await resolveForm.evaluate(f=>Object.fromEntries(new FormData(f))),result_found:'Verified synthetic supplier response received',action_taken:'Recorded synthetic completed follow-up',reason:'Independent verified inquiry resolution evidence'};
  assert.equal((await postInquiry({...resolution,assigned_staff_id:'10'})).status(),403);
  await setInquiries([]);assert.equal((await postInquiry(resolution)).status(),403);
  await setInquiries(['work.inquiries_resolve']);await goto(staff.p,inqPath);
  for(const field of ['result_found','action_taken','reason'])await resolveForm.locator('[name='+field+']').fill(resolution[field]);
  await shot(staff.p,'delegated-inquiry-resolution');await resolveForm.getByRole('button',{name:'Resolve inquiry',exact:true}).click();await has(staff.p,'Inquiry resolved with verification evidence.');
  assert.equal(await count("SELECT COUNT(*) n FROM inquiries WHERE id=1951 AND status='resolved' AND completed_by=10 AND completed_at IS NOT NULL AND assigned_staff_id=20 AND owner_note='QA PRIVATE OWNER NOTE NEVER DELEGATE'"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM inquiry_notes WHERE inquiry_id=1951 AND staff_id=10"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type IN ('delegated_inquiry_coordinate','delegated_inquiry_resolve')"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type IN ('delegated_inquiry_coordinate','delegated_inquiry_resolve') AND (before_json LIKE '%QA PRIVATE OWNER NOTE%' OR after_json LIKE '%QA PRIVATE OWNER NOTE%')"),0);
  assert.deepEqual((await db.execute('SELECT * FROM customer_accounts WHERE id=987'))[0][0],assignmentBeforeInquiry);
  assert.equal(await code(staff.c,base+inqPath),409);assert.equal((await postInquiry(resolution)).status(),409);
  await setInquiries([]);assert.equal(await code(staff.c,base+inqPath),403);assert.equal(await code(other.c,base+'/dashboard/inquiries/1952'),403);
  await goto(manager.p,inqPath);await manager.p.locator('textarea[name=owner_note]').waitFor();
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_INQUIRY_RESPONSIBILITIES_BROWSER_PASS: existing canonical case, separate coordination and resolution, locked exact grants, independent owner-note boundary, actual actor and preserved assignment, unauthorised ordinary closure denied, own closure retained, stale/revoked/replay denied');
  // Existing Black Friday campaign: real current batch/lines and internal task dispatch.
  // Expand only synthetic tables previously used for grouped account joins.
  await db.query(`ALTER TABLE bf26_contacts ADD batch_id BIGINT,ADD msisdn VARCHAR(16),ADD source_email VARCHAR(250),ADD source_row_count INT DEFAULT 1,ADD review_flags VARCHAR(500),ADD match_status VARCHAR(32),ADD matched_client_id BIGINT,ADD created_at DATETIME DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE bf26_actions ADD id BIGINT AUTO_INCREMENT PRIMARY KEY,ADD assigned_staff_id BIGINT,ADD call_status VARCHAR(40),ADD call_note TEXT,ADD due_at DATETIME,ADD updated_by BIGINT,ADD updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,ADD UNIQUE KEY uq_bf26_qa_contact(contact_id);
    CREATE TABLE bf26_batches(id BIGINT PRIMARY KEY,source_filename VARCHAR(200),imported_by BIGINT,source_rows INT,unique_phones INT,created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE bf26_current(id TINYINT PRIMARY KEY,batch_id BIGINT,updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE bf26_lines(id BIGINT AUTO_INCREMENT PRIMARY KEY,contact_id BIGINT,source_excel_row INT,source_payload TEXT);
    INSERT INTO customer_accounts(id,display_name,account_number,account_number_normalised,account_status,assigned_staff_id) VALUES(1970,'Synthetic campaign account','QA-CAMPAIGN','QA-CAMPAIGN','active',20);
    INSERT INTO clients(id,account_id,client_name,cell_number,cell_number_normalised,account_number,package_name,is_active,lifecycle_status,line_status,next_upgrade_date,account_authority_status) VALUES(1970,1970,'Synthetic verified campaign line','0700001970','27700001970','QA-CAMPAIGN','QA campaign package',1,'client','active',DATE_SUB(CURRENT_DATE(),INTERVAL 1 DAY),'confirmed'),(1971,1970,'Synthetic second campaign line','0700001971','27700001971','QA-CAMPAIGN','QA campaign package',1,'client','active',DATE_SUB(CURRENT_DATE(),INTERVAL 1 DAY),'confirmed');
    INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(1970,'QA-CAMPAIGN',20,1),(1971,'QA-CAMPAIGN',20,1);
    INSERT INTO bf26_batches VALUES(1970,'QA original campaign.xlsx',2,2,2,NOW());
    INSERT INTO bf26_current(id,batch_id) VALUES(1,1970);
    INSERT INTO bf26_contacts(id,batch_id,msisdn,source_name,eligible_at,source_upgrade_label,source_row_count,match_status,matched_client_id) VALUES(1970,1970,'0700001970','Synthetic verified campaign line',DATE_SUB(CURRENT_DATE(),INTERVAL 1 MONTH),'Due',1,'matched',1970),(1971,1970,'0700001971','Synthetic second campaign line',DATE_SUB(CURRENT_DATE(),INTERVAL 1 MONTH),'Due',1,'matched',1971);
  `);
  for(const n of [1970,1971])await db.execute('INSERT INTO bf26_lines(contact_id,source_excel_row,source_payload) VALUES(?,?,?)',[n,n-1968,JSON.stringify({msisdn:'070000'+n,tariff_description:'QA campaign package',eligible_at:d.due,upgrade_label:'Due'})]);
  const campaignCaps=['campaign.report','campaign.allocate'];
  const setCampaign=async keys=>{const f=await openGrant();for(const cap of campaignCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const campaignReportPath='/black-friday?view=team&staff=20',campaignAllocatePath='/black-friday?view=allocation&staff=20&pool=own';
  const campaignPost=form=>staff.c.request.post(base+'/black-friday/dispatch-bulk',{data:new URLSearchParams(Object.entries(form).flatMap(([k,v])=>Array.isArray(v)?v.map(x=>[k,String(x)]):[[k,String(v)]])).toString(),headers:{'Content-Type':'application/x-www-form-urlencoded'},maxRedirects:0});
  assert.equal(await code(staff.c,base+campaignReportPath),403);
  await setCampaign(['campaign.report']);await goto(staff.p,campaignReportPath);await has(staff.p,'Synthetic verified campaign line');
  assert.equal(await staff.p.locator('#bfc-bulk,.bfc-pick').count(),0);assert.equal(await code(staff.c,base+campaignAllocatePath),403);
  assert.equal((await campaignPost({mode:'owner',bulk_staff_id:'20',contacts:'1970'})).status(),403);
  await setCampaign(['campaign.allocate']);await goto(staff.p,campaignAllocatePath);
  assert.equal(await code(staff.c,base+campaignReportPath),403);assert.equal(await code(staff.c,base+'/black-friday?view=allocation&staff=20&pool=unassigned'),403);
  assert.equal(await staff.p.locator('.bfc-pick').count(),2);
  const campaignForm=staff.p.locator('#bfc-bulk'),campaignFields=await campaignForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const allocation={...campaignFields,contacts:['1970','1971'],due_at:today+'T15:00',note:'Verify synthetic campaign eligibility',confirm_verified:'yes'};
  assert.equal((await campaignPost({...allocation,delegated_campaign_token:'bad'})).status(),403);
  assert.equal((await campaignPost({...allocation,bulk_staff_id:'10'})).status(),403);
  assert.equal((await campaignPost({...allocation,contacts:'99999'})).status(),400);
  await db.query("UPDATE clients SET package_name='Synthetic newer evidence',client_name='Synthetic changed campaign line' WHERE id=1971");
  assert.equal((await campaignPost(allocation)).status(),409);
  assert.equal(await count("SELECT COUNT(*) n FROM bf26_actions WHERE contact_id IN (1970,1971)"),0);
  await goto(staff.p,campaignAllocatePath);
  const heldCampaign={...await campaignForm.evaluate(f=>Object.fromEntries(new FormData(f))),contacts:'1971',due_at:today+'T15:00',note:allocation.note,confirm_verified:'yes'};
  await db.query('CREATE OR REPLACE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM crm_v_master_clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL AND id<>1971');
  assert.equal((await campaignPost(heldCampaign)).status(),409);
  assert.equal(await count('SELECT COUNT(*) n FROM bf26_actions WHERE contact_id=1971'),0);
  await goto(staff.p,campaignAllocatePath);assert.equal(await staff.p.locator('.bfc-pick').count(),1);
  await db.query('CREATE OR REPLACE VIEW crm_v_master_actionable_upgrades AS SELECT * FROM crm_v_master_clients WHERE is_active=1 AND next_upgrade_date IS NOT NULL');
  await goto(staff.p,campaignAllocatePath);
  const staleCampaign={...await campaignForm.evaluate(f=>Object.fromEntries(new FormData(f))),contacts:'1970',due_at:today+'T15:00',note:allocation.note,confirm_verified:'yes'};
  await setCampaign([]);assert.equal((await campaignPost(staleCampaign)).status(),403);
  await setCampaign(['campaign.allocate']);await goto(staff.p,campaignAllocatePath);
  const finalCampaign={...await campaignForm.evaluate(f=>Object.fromEntries(new FormData(f))),contacts:'1970',due_at:today+'T15:00',note:allocation.note,confirm_verified:'yes'};
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'delegated-black-friday-allocation');
  assert.equal((await campaignPost(finalCampaign)).status(),303);
  assert.equal(await count("SELECT COUNT(*) n FROM bf26_actions a JOIN staff_tasks t ON t.id=a.task_id WHERE a.contact_id=1970 AND a.assigned_staff_id=20 AND a.updated_by=10 AND t.created_by=10 AND t.assigned_to=20 AND t.related_client_id=1970"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM bf26_actions WHERE contact_id=1971"),0);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type='delegated_campaign_followup_allocated' AND entity_id=1970"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM customer_accounts WHERE id=1970 AND assigned_staff_id=20"),1);
  assert.equal((await campaignPost(finalCampaign)).status(),403);
  assert.equal((await staff.c.request.post(base+'/black-friday/dispatch',{form:{contact_id:'1971',staff_id:'20'},maxRedirects:0})).status(),403);
  assert.equal((await staff.c.request.post(base+'/black-friday/outcome',{form:{contact_id:'1970',call_status:'completed',note:'Forged team outcome'},maxRedirects:0})).status(),403);
  await setCampaign([]);assert.equal(await code(staff.c,base+campaignAllocatePath),403);await goto(manager.p,'/black-friday?staff=20&pool=own');await has(manager.p,'Synthetic verified campaign line');
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_CAMPAIGN_BROWSER_PASS: real current campaign report and verified existing owner allocation, locked current ownership/source, atomic no partial creation, actual internal staff task/audit, protected new import/unassigned/outcome, replay/revoke and manager baseline');
  // Independent new Library/Deals publishing through the existing route and UI.
  const libraryCaps=['library.publish','deals.publish'];
  const setLibrary=async keys=>{const f=await openGrant();for(const cap of libraryCaps)await f.form.locator('input[value="'+cap+'"]').setChecked(keys.includes(cap));await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const bootLibrary=async c=>(await c.request.get(base+'/api/uat/library/bootstrap')).json();
  const uploadLibrary=(c,category,token,fields={})=>c.request.post(base+'/api/uat/library/documents/batch',{multipart:{category,library_publish_token:token||'',access_level:'all',company_favourite:'0',description:'Synthetic publication',files:{name:'qa-publication.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic file only')},...fields},maxRedirects:0});
  let lib=await bootLibrary(staff.c);
  assert.equal(lib.canManage,false);assert.equal(lib.canPublishLibrary,false);assert.equal(lib.canPublishDeals,false);
  assert.equal((await uploadLibrary(staff.c,'Deals','')).status(),403);
  await setLibrary(['deals.publish']);lib=await bootLibrary(staff.c);
  assert.equal(lib.canPublishDeals,true);assert.equal(lib.canPublishLibrary,false);assert.deepEqual(lib.publicationCategories,['Deals']);
  assert.equal((await uploadLibrary(staff.c,'Pricing',lib.publishToken)).status(),403);
  assert.equal((await uploadLibrary(staff.c,'Manuals',lib.publishToken)).status(),403);
  assert.equal((await uploadLibrary(staff.c,'Deals','bad')).status(),403);
  assert.equal((await uploadLibrary(staff.c,'Deals',lib.publishToken,{access_level:'management'})).status(),403);
  assert.equal((await uploadLibrary(staff.c,'Deals',lib.publishToken,{company_favourite:'1'})).status(),403);
  await goto(staff.p,'/library?category=Deals&panel=1');
  const adminLibrary=staff.p.locator('[data-library-admin]');
  await adminLibrary.waitFor({state:'visible'});await adminLibrary.click();
  assert.equal(await staff.p.locator('[data-library-upload-form] [name=category]').inputValue(),'Deals');
  assert.equal(await staff.p.locator('[data-admin-tab=documents]').isVisible(),false);
  assert.equal(await staff.p.locator('[data-admin-tab=snapshots]').isVisible(),false);
  await staff.p.locator('[data-library-upload-form] [name=files]').setInputFiles({name:'qa-deal.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic deal only')});
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-delegated-deals-publish');
  await staff.p.locator('[data-library-upload-form] button[type=submit]').click();
  await staff.p.waitForFunction(()=>document.querySelector('[data-upload-status]')?.textContent.includes('Published 1 file'));
  const [[publishedDeal]]=await db.query("SELECT d.id,d.created_by,d.access_level,d.company_favourite,v.uploaded_by,v.stored_filename,v.id version_id FROM library_documents d JOIN library_versions v ON v.id=d.current_version_id WHERE d.category='Deals'");
  assert.deepEqual([Number(publishedDeal.created_by),publishedDeal.access_level,Number(publishedDeal.company_favourite),Number(publishedDeal.uploaded_by)],[10,'all',0,10]);
  assert.equal(fs.readFileSync(path.join(privateFixture,'library','files',publishedDeal.stored_filename),'utf8'),'Synthetic deal only');
  const deals=(await (await staff.c.request.get(base+'/api/uat/deals')).json()).documents;assert(deals.some(d=>Number(d.id)===Number(publishedDeal.id)));
  assert.equal((await uploadLibrary(staff.c,'Deals',lib.publishToken)).status(),403);
  const docId=publishedDeal.id;
  assert.equal((await staff.c.request.post(base+'/api/uat/library/documents/'+docId+'/meta',{form:{title:'Forged edit',category:'Deals'}})).status(),403);
  assert.equal((await staff.c.request.post(base+'/api/uat/library/documents/'+docId+'/archive',{form:{}})).status(),403);
  assert.equal((await staff.c.request.delete(base+'/api/uat/library/documents/'+docId)).status(),403);
  assert.equal((await staff.c.request.get(base+'/api/uat/library/export/current')).status(),403);
  assert.equal((await staff.c.request.get(base+'/api/uat/manuals/publishers')).status(),403);
  lib=await bootLibrary(staff.c);await setLibrary([]);assert.equal((await uploadLibrary(staff.c,'Deals',lib.publishToken)).status(),403);
  await setLibrary(['library.publish']);lib=await bootLibrary(staff.c);
  assert.equal(lib.canPublishLibrary,true);assert.equal(lib.canPublishDeals,false);
  assert.equal((await uploadLibrary(staff.c,'Deals',lib.publishToken)).status(),403);
  assert.equal((await uploadLibrary(staff.c,'Manuals',lib.publishToken)).status(),403);
  const concurrentPublication=await Promise.all([uploadLibrary(staff.c,'Pricing',lib.publishToken),uploadLibrary(staff.c,'Pricing',lib.publishToken)]);
  assert.equal(concurrentPublication.filter(r=>r.status()===200).length,1);
  assert.equal(concurrentPublication.filter(r=>[403,409].includes(r.status())).length,1);
  assert.equal(await count("SELECT COUNT(*) n FROM library_documents WHERE category='Pricing' AND access_level='all' AND created_by=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type='delegated_library_published'"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM library_documents"),2);
  await setLibrary([]);
  assert.equal((await bootLibrary(staff.c)).canPublishLibrary,false);
  assert.equal((await bootLibrary(manager.c)).canManage,true);
  for(let i=0;i<30&&fs.readdirSync(path.join(privateFixture,'library','files')).length!==2;i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(fs.readdirSync(path.join(privateFixture,'library','files')).length,2);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_LIBRARY_DEALS_BROWSER_PASS: independent grants, actual document and Deals publication, scoped all-staff categories, private file readback, actual actor audit, wrong-category/CSRF/replay/revoke/protected operations denied and rejected uploads cleaned');
  // Independent task coordination, actual status and recipient history retained.
  const coordinatePath='/tasks?view=coordinate',coordCap='tasks.coordinate';
  const setCoord=async on=>{const f=await openGrant();await f.form.locator('input[value="'+coordCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  const newCoordTask=async(type,title,creator=2,recipient=20,status='unread')=>Number((await db.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,email_status) VALUES(?,?,?,'normal',?,?,?,'not_configured')",[type,title,'Synthetic coordination fixture',status,recipient,creator]))[0].insertId);
  const coordId=await newCoordTask('task','Synthetic team coordination'),privateId=await newCoordTask('notification','Synthetic private coordination'),ownerTaskId=await newCoordTask('task','Synthetic owner coordination',1),selfTaskId=await newCoordTask('task','Synthetic own coordination',2,10),claimTaskId=await newCoordTask('task','Client claim awaiting approval');
  assert.equal(await code(staff.c,base+coordinatePath),403);
  await setCoord(true);await goto(staff.p,coordinatePath+'&panel=1');
  assert.equal(await staff.p.locator('[data-task-id="'+coordId+'"]').count(),1);
  for(const n of [privateId,ownerTaskId,selfTaskId,claimTaskId])assert.equal(await staff.p.locator('[data-task-id="'+n+'"]').count(),0);
  await goto(staff.p,'/tasks/'+coordId+'?panel=1');
  const coordForm=staff.p.locator('form[action*="/coordinate"]');
  const coordFields=await coordForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal(await staff.p.locator('form[action$="/status"],form[action*="/accept"],form[action*="/return"],form[action*="/comments"]').count(),0);
  const coordPost=(id,form)=>staff.c.request.post(base+'/tasks/'+id+'/coordinate',{form,maxRedirects:0});
  const changeCoord={...coordFields,coord_action:'reschedule',priority:'high',due_at:today+'T16:00',reason:'Synthetic deadline change'};
  assert.equal((await coordPost(coordId,{...changeCoord,task_coord_csrf:'invalid'})).status(),403);
  for(const n of [privateId,ownerTaskId,selfTaskId,claimTaskId])assert.equal((await coordPost(n,changeCoord)).status(),403);
  await coordForm.locator('select[name=priority]').selectOption('high');await coordForm.locator('input[name=due_at]').fill(today+'T16:00');await coordForm.locator('textarea[name=reason]').fill('Synthetic deadline change');
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-team-task-coordination');
  await coordForm.getByRole('button',{name:'Save priority and deadline'}).click();
  await staff.p.locator('[data-task-id="'+coordId+'"]').waitFor();
  const [[coordSaved]]=await db.execute("SELECT status,priority,assigned_to,created_by,seen_at,started_at,DATE_FORMAT(due_at,'%Y-%m-%d %H:%i') due FROM staff_tasks WHERE id=?",[coordId]);
  assert.deepEqual([coordSaved.status,coordSaved.priority,Number(coordSaved.assigned_to),Number(coordSaved.created_by),coordSaved.seen_at,coordSaved.started_at,coordSaved.due],['unread','high',20,2,null,null,today+' 16:00']);
  assert.equal((await coordPost(coordId,changeCoord)).status(),409);
  await goto(staff.p,'/tasks/'+coordId+'?panel=1');
  const newCoordFields=await coordForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  assert.equal((await coordPost(coordId,{...newCoordFields,coord_action:'cancel',reason:'Synthetic cancellation'})).status(),303);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_tasks WHERE id=? AND status='cancelled' AND assigned_to=20 AND created_by=2",[coordId]),1);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_comments WHERE task_id=? AND staff_id=10",[coordId]),2);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND entity_id=? AND action_type IN ('delegated_task_reschedule','delegated_task_cancel')",[coordId]),2);
  assert.equal(await count("SELECT COUNT(*) n FROM staff_task_notifications WHERE task_id=? AND actor_staff_id=10",[coordId]),4);
  await setCoord(false);assert.equal(await code(staff.c,base+coordinatePath),403);assert.equal((await coordPost(coordId,newCoordFields)).status(),403);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_TEAM_COORDINATION_BROWSER_PASS: ordinary active tasks, priority/deadline and cancellation, immutable recipient/creator/read history, actual actor audit, protected/private cases excluded, CSRF, stale form, revocation');
  // Actual private Word/Excel document generation, storage and download.
  const officePath='/backoffice/office-tools',officeCap='office.documents';
  const setOffice=async on=>{const f=await openGrant();await f.form.locator('input[value="'+officeCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+officePath),403);await setOffice(true);
  await goto(staff.p,officePath+'?panel=1');
  await staff.p.getByRole('heading',{name:'Office Documents',exact:true}).waitFor();
  assert.equal(await staff.p.locator('form[action*="/email/"],form[action*="/inbox/"]').count(),0);
  const officeForm=staff.p.locator('form[action$="/office-tools/document"]');
  const officeFields=await officeForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const officePost=form=>staff.c.request.post(base+officePath+'/document',{form,maxRedirects:0});
  assert.equal((await officePost({...officeFields,office_csrf:'invalid',format:'docx',title:'Synthetic QA',body:'Synthetic office text'})).status(),403);
  await officeForm.locator('#office-title').fill('Synthetic staff Word');await officeForm.locator('#office-body').fill('Synthetic office text & safe XML');
  await officeForm.getByRole('button',{name:'Generate document'}).click();await staff.p.getByRole('status').filter({hasText:'Created Synthetic-staff-Word.docx'}).waitFor();
  const [[officeWord]]=await db.query("SELECT id,staff_id,storage_name,sha256 FROM crm_office_files WHERE title='Synthetic staff Word'");
  assert.equal(Number(officeWord.staff_id),10);
  const wordResponse=await staff.c.request.get(base+'/api/office-files/'+officeWord.id);assert.equal(wordResponse.status(),200);
  const wordBytes=await wordResponse.body();assert.equal(require('node:crypto').createHash('sha256').update(wordBytes).digest('hex'),officeWord.sha256);
  const actualWordPath=path.join(officeRoot,officeWord.storage_name);
  const zipCheck=require('node:child_process').spawnSync('/bin/unzip',['-p',actualWordPath,'word/document.xml'],{encoding:'utf8'});assert.equal(zipCheck.status,0);assert.match(zipCheck.stdout,/Synthetic office text &amp; safe XML/);
  await officeForm.locator('#office-format').selectOption('xlsx');await officeForm.locator('#office-title').fill('Synthetic staff Excel');await officeForm.locator('#office-body').fill('Name\tValue\nSynthetic\t=1+1');
  await officeForm.getByRole('button',{name:'Generate document'}).click();await staff.p.getByRole('status').filter({hasText:'Created Synthetic-staff-Excel.xlsx'}).waitFor();
  const [[officeExcel]]=await db.query("SELECT id FROM crm_office_files WHERE title='Synthetic staff Excel'");
  const officeExcelResponse=await staff.c.request.get(base+'/api/office-files/'+officeExcel.id);assert.equal(officeExcelResponse.status(),200);
  const officeBook=require('xlsx').read(await officeExcelResponse.body(),{type:'buffer'});assert.equal(officeBook.Sheets.Report.B2.v,"'=1+1");
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE staff_id=10 AND action_type='delegated_office_document_created'"),2);
  const otherDoc=await actualOfficeStore.create({staffId:20,source:'backoffice',title:'Other private synthetic',format:'xlsx',rows:[['private']]});
  assert.equal(await code(staff.c,base+'/api/office-files/'+otherDoc.id),404);
  for(const action of ['email/prepare','email/confirm','email/cancel','inbox/connect','inbox/disconnect'])assert.equal((await staff.c.request.post(base+officePath+'/'+action,{form:officeFields,maxRedirects:0})).status(),403);
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-delegated-office-documents');
  await setOffice(false);assert.equal(await code(staff.c,base+officePath),403);assert.equal(await code(staff.c,base+'/api/office-files/'+officeWord.id),403);assert.equal((await officePost(officeFields)).status(),403);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_PRIVATE_OFFICE_DOCUMENTS_BROWSER_PASS: actual Word and Excel bytes/readback, escaped XML/formulas, own-file isolation, email/inbox denied, transactional grant and actor audit, revocation');
  // Actual private Excel attachment dispatch, not an operational CRM worklist.
  const excelCap='upgrades.dispatch_excel',excelPath='/upgrade-centre?view=excel';
  const setExcel=async on=>{const f=await openGrant();await f.form.locator('input[value="'+excelCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+excelPath),403);await setExcel(true);
  await goto(staff.p,excelPath+'&staff_id=20&window=all&q=Synthetic&panel=1');
  assert.equal(await staff.p.locator('button[formaction*="/upgrade-worklists/preview"]').count(),0);
  assert.equal(await staff.p.locator('form[action*="/reconcile"]').count(),0);
  const excelPreview=staff.p.getByRole('button',{name:'Review staff Excel delivery (optional reminder)',exact:true});
  await excelPreview.click();await staff.p.getByRole('heading',{name:'Confirm CRM delivery'}).waitFor();
  const excelForm=staff.p.locator('form[action*="/dispatch/confirm"]'),excelFields=await excelForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  const beforeExcel=await count('SELECT COUNT(*) n FROM work_dispatches');
  const beforeWorklists=await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklists');
  const excelPost=form=>staff.c.request.post(base+'/upgrade-centre/dispatch/confirm',{form,maxRedirects:0});
  assert.equal((await excelPost({...excelFields,upgrade_csrf:'invalid'})).status(),403);
  await setExcel(false);assert.equal((await excelPost(excelFields)).status(),403);
  await setExcel(true);await goto(staff.p,excelPath+'&staff_id=20&window=all&q=Synthetic&panel=1');
  await excelPreview.click();await staff.p.getByRole('heading',{name:'Confirm CRM delivery'}).waitFor();
  const validExcelFields=await excelForm.evaluate(f=>Object.fromEntries(new FormData(f)));
  await staff.p.setViewportSize({width:820,height:1180});await shot(staff.p,'ipad-delegated-excel-delivery');
  const deliveredExcel=await excelPost(validExcelFields);assert.equal(deliveredExcel.status(),302,await deliveredExcel.text());
  assert.equal((await excelPost(validExcelFields)).status(),409);
  assert.equal(await count('SELECT COUNT(*) n FROM work_dispatches'),beforeExcel+1);
  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklists'),beforeWorklists);
  const [[sentExcel]]=await db.query("SELECT d.id,d.task_id,d.created_by,d.recipient_staff_id,d.delivery_channel,d.external_status,a.id attachment_id FROM work_dispatches d JOIN staff_task_attachments a ON a.task_id=d.task_id WHERE d.created_by=10 ORDER BY d.id DESC LIMIT 1");
  assert.deepEqual([Number(sentExcel.created_by),Number(sentExcel.recipient_staff_id),sentExcel.delivery_channel,sentExcel.external_status],[10,20,'internal','internal_delivered']);
  const filePath='/tasks/'+sentExcel.task_id+'/attachments/'+sentExcel.attachment_id+'/download';
  const actualExcelResponse=await other.c.request.get(base+filePath);assert.equal(actualExcelResponse.status(),200);
  const sentWorkbook=require('xlsx').read(await actualExcelResponse.body(),{type:'buffer'});assert.ok(sentWorkbook.SheetNames.length>0);
  assert.equal(await count("SELECT COUNT(*) n FROM audit_log WHERE action_type='upgrade_report_dispatched' AND staff_id=10 AND entity_id=?",[sentExcel.id]),1);
  await setExcel(false);assert.equal(await code(staff.c,base+excelPath),403);
  assert.equal(await code(staff.c,base+'/upgrade-centre.xlsx'),403);
  // The issued attachment remains in the sender/recipient's normal history.
  assert.equal(await code(staff.c,base+filePath),200);
  await staff.p.setViewportSize({width:1280,height:900});
  console.log('TK2M_DELEGATED_EXCEL_DELIVERY_BROWSER_PASS: confirmed exact recipient and current report, real internal workbook, actual file/notification/dispatch/audit transaction, no worklist mutation or external communication, CSRF, replay, grant revocation');
  console.log('TK2M_DELEGATED_ATTENDANCE_OPERATIONS_BROWSER_PASS: independently granted leave and time operations, actual actor audit, CSRF, scope, overlap and revocation; configuration protected');
  console.log('TK2M_RESPONSIBILITIES_TABLET_CHROMIUM_PASS: portrait 820x1180, landscape 1180x820, actual Owner/Staff pages and screenshots, grants/revoke, no horizontal form overflow');
  assert.equal(await code(staff.c,base+'/upgrade-worklists/'+receipt.id),403);
  await goto(staff.p,'/my-responsibilities');await staff.p.getByText('No additional responsibilities',{exact:true}).waitFor();
  console.log('TK2M_MY_RESPONSIBILITIES_OVERSIGHT_BROWSER_PASS: real indefinite Owner grant, second staff workspace, team read-only access, no allocation or other outcome controls, immediate revoke and unchanged role');
  // Combined permission + multi-period allocation proof. Six separate lines
  // on one synthetic account; overlapping week/future and today/week must
  // not duplicate lines. Future includes day 90, excludes day 91.
  await setAllocation(true);
  const offset=(n)=>new Date(Date.parse(today+'T12:00:00Z')+86400000*n).toISOString().slice(0,10);
  for(const [n,days] of [[911,-1],[912,0],[913,3],[914,90],[915,91],[916,120]]){
    await addDelegatedLine(n);
    await db.execute('UPDATE clients SET client_name=?,next_upgrade_date=?,upgrade_date=? WHERE id=?',['Synthetic Combined Period '+n,offset(days),offset(days),n]);
  }
  await staff.p.setViewportSize({width:1280,height:900});
  await goto(staff.p,'/upgrade-centre?staff_id=20&q=Synthetic%20Combined%20Period&panel=1');
  await staff.p.locator('#upgrade-periods input[value=overdue]').check();
  await staff.p.locator('#upgrade-periods input[value=week]').check();
  await staff.p.locator('#upgrade-periods input[value=future]').check();
  assert.equal(await staff.p.locator('#upgrade-periods input[value=all]').isChecked(),false);
  await staff.p.getByRole('button',{name:'Run report',exact:true}).click();
  await has(staff.p,'4 upgrade lines in 1 account groups');
  await shot(staff.p,'combined-upgrade-periods');
  const combined=await staff.c.request.get(base+'/upgrade-centre.csv?window=multi:owf&staff_id=20&q=Synthetic%20Combined%20Period');
  assert.equal(combined.status(),200);
  const csv=await combined.text();
  for(const n of [911,912,913,914])assert.ok(csv.includes('0700000'+n));
  for(const n of [915,916])assert.ok(!csv.includes('0700000'+n));
  const future=await staff.c.request.get(base+'/upgrade-centre.csv?window=future&staff_id=20&q=Synthetic%20Combined%20Period');
  assert.equal(future.status(),200);const futureCsv=await future.text();
  assert.ok(futureCsv.includes('0700000913')&&futureCsv.includes('0700000914'));
  for(const n of [911,912,915,916])assert.ok(!futureCsv.includes('0700000'+n));
  const combinedBefore=await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklists');
  await staff.p.getByRole('button',{name:'Review and send CRM worklist',exact:true}).click();
  await has(staff.p,'Confirm staff upgrade worklist');
  await has(staff.p,'Overdue + Next 7 days + Future');
  await has(staff.p,'4 lines');
  await staff.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await has(staff.p,'4 upgrade lines allocated successfully through the CRM.');
  const [[combinedList]]=await db.query("SELECT id,window_filter,recipient_staff_id,created_by FROM tk2m_upgrade_worklists WHERE window_filter='multi:owf'");
  assert.equal(Number(combinedList.recipient_staff_id),20);assert.equal(Number(combinedList.created_by),10);
  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklists'),combinedBefore+1);
  const [combinedRows]=await db.execute('SELECT client_id FROM tk2m_upgrade_worklist_items WHERE worklist_id=? ORDER BY client_id',[combinedList.id]);
  assert.deepEqual(combinedRows.map(x=>Number(x.client_id)),[911,912,913,914]);
  await goto(staff.p,'/upgrade-centre?window=multi:owf&staff_id=20&q=Synthetic%20Combined%20Period');
  await staff.p.getByRole('button',{name:'Review and send CRM worklist',exact:true}).click();
  await has(staff.p,'Confirm staff upgrade worklist');
  await staff.p.getByRole('button',{name:'Confirm and send CRM worklist'}).click();
  await has(staff.p,'No new allocation was required. Existing worklists were preserved.');
  assert.equal(await count('SELECT COUNT(*) n FROM tk2m_upgrade_worklists'),combinedBefore+1);
  await setAllocation(false);
  assert.equal(await code(staff.c,base+'/upgrade-centre?window=multi:owf'),403);
  console.log('TK2M_COMBINED_PERIOD_DELEGATION_PASS: actual staff grant, three checked periods, four unique contract lines, day 90 included/day 91 excluded, CSV exact, one worklist, replay deduplication, revocation enforced.');
  // Actual scoped Approval Centre form, route, MariaDB and grant withdrawal.
  const routineCap='approvals.customer';
  const scopedUrl='/approvals?tab=customer_changes&responsibility=customer';
  const requestId=99001;
  await db.execute("INSERT INTO data_change_requests(id,request_type,entity_type,record_id,client_id,account_number,summary,reason,proposed_data_json,required_approval_role,status,requested_by) SELECT ?,'update_client','clients',id,id,account_number,'Synthetic delegated routine customer decision','Verified synthetic details',?,'manager','pending_manager',20 FROM clients WHERE id=101",[requestId,JSON.stringify({email:'delegated-approval@example.invalid'})]);
  const setRoutine=async on=>{const f=await openGrant();await f.form.locator('input[value="'+routineCap+'"]').setChecked(on);await f.form.getByRole('button',{name:'Save responsibilities'}).click();await owner.p.getByText('Additional responsibilities saved.',{exact:true}).waitFor();};
  assert.equal(await code(staff.c,base+scopedUrl),403);
  // Other account owner, independent reviewer: use Staff B on a record owned by Staff A.
  await db.execute("UPDATE data_change_requests SET requested_by=10 WHERE id=?",[requestId]);
  await db.execute("UPDATE client_assignments SET assigned_staff_id=20 WHERE client_id=101 AND is_active=1");
  await db.execute("UPDATE customer_accounts SET assigned_staff_id=20 WHERE id=(SELECT account_id FROM clients WHERE id=101)");
  await db.execute("UPDATE data_change_requests SET requested_by=20 WHERE id=?",[requestId]);
  await setRoutine(true);
  await goto(staff.p,scopedUrl);
  await has(staff.p,'Synthetic delegated routine customer decision');
  const approvalForm=staff.p.locator('form[action$="/'+requestId+'/delegated-decision"]');
  await approvalForm.locator('[name=confirm_approval]').check();
  await approvalForm.locator('[name=comment]').fill('Verified independent synthetic source');
  await approvalForm.getByRole('button',{name:'Approve',exact:true}).click();
  await staff.p.waitForURL(url=>url.searchParams.get('responsibility')==='customer'&&url.searchParams.get('updated')==='1');
  assert.equal((await db.execute('SELECT status FROM data_change_requests WHERE id=?',[requestId]))[0][0].status,'applied');
  assert.equal((await db.execute('SELECT email FROM clients WHERE id=101'))[0][0].email,'delegated-approval@example.invalid');
  await setRoutine(false);assert.equal(await code(staff.c,base+scopedUrl),403);
  console.log('TK2M_DELEGATED_APPROVAL_CENTRE_BROWSER_PASS');
  // Actual complete canonical transaction through the Owner browser, not
  // manual fixture mutation of the ownership fields after a button click.
  await db.query("INSERT INTO customer_accounts(id,display_name,account_number,account_number_normalised,account_status,assigned_staff_id) VALUES(98001,'Synthetic live ownership workflow','QA-OWNERSHIP-98001','QA-OWNERSHIP-98001','active',20); INSERT INTO clients(id,account_id,client_name,account_number,cell_number,is_active,lifecycle_status,line_status,contract_term_months) VALUES(98001,98001,'Synthetic ownership A','QA-OWNERSHIP-98001','0700098001',1,'client','active',24),(98002,98001,'Synthetic ownership B','QA-OWNERSHIP-98001','0700098002',1,'client','active',36); INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active,assigned_by) VALUES(98001,'QA-OWNERSHIP-98001',20,1,1),(98002,'QA-OWNERSHIP-98001',10,1,1); INSERT INTO fixed_accounts(id,customer_name,account_number,account_id,account_number_normalised,linked_mobile_account_number,linked_client_id,account_status,assigned_staff_id) VALUES(98001,'Synthetic ownership fixed','QA-OWNERSHIP-98001',98001,'QA-OWNERSHIP-98001','QA-OWNERSHIP-98001',98001,'active',20)");
  const owUrl='/clients/assignment-centre?view=review&q=QA-OWNERSHIP-98001&panel=1';
  assert.equal(await code(staff.c,base+owUrl),403);
  await goto(owner.p,owUrl);
  let ownForm=owner.p.locator('form[action="/accounts/98001/ownership"]');
  await owner.p.getByText('Resolve account ownership evidence',{exact:true}).click();
  await ownForm.locator('select[name=staff_id]').selectOption('20');
  await ownForm.locator('input[name=reason]').fill('Synthetic reviewed ownership evidence');
  await ownForm.locator('input[name=confirm]').check();
  await shot(owner.p,'ownership-confirm-complete-mixed-account');
  await ownForm.getByRole('button',{name:'Save ownership resolution'}).click();
  await owner.p.getByText('Account ownership saved and verified across the linked records.',{exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (98001,98002) AND assigned_staff_id=20 AND is_active=1"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_accounts WHERE id=98001 AND assigned_staff_id=20"),1);
  await goto(owner.p,'/clients/assignment-centre?view=manage&q=QA-OWNERSHIP-98001&panel=1');
  await owner.p.getByText('Reassign all linked records',{exact:true}).click();
  ownForm=owner.p.locator('form[action="/accounts/98001/ownership"]');
  await ownForm.locator('select[name=staff_id]').selectOption('10');
  await ownForm.locator('input[name=reason]').fill('Synthetic complete account transfer');
  await ownForm.locator('input[name=confirm]').check();
  await ownForm.getByRole('button',{name:'Save account assignment'}).click();
  await owner.p.getByText('Account ownership saved and verified across the linked records.',{exact:true}).waitFor();
  assert.equal(await count("SELECT COUNT(*) n FROM client_assignments WHERE client_id IN (98001,98002) AND assigned_staff_id=10 AND is_active=1"),2);
  assert.equal(await count("SELECT COUNT(*) n FROM fixed_accounts WHERE id=98001 AND assigned_staff_id=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM customer_accounts WHERE id=98001 AND assigned_staff_id=10"),1);
  assert.equal(await count("SELECT COUNT(*) n FROM clients WHERE (id=98001 AND contract_term_months=24) OR (id=98002 AND contract_term_months=36)"),2);
  await goto(owner.p,owUrl);await owner.p.getByRole('heading',{name:'No matching accounts'}).waitFor();
  console.log('TK2M_CANONICAL_OWNERSHIP_FULL_BROWSER_TRANSACTION_PASS');

  // PR451 live visual QA found same-URL Refresh could retain the old
  // observation in the canonical iframe. Exercise the actual read-only
  // endpoint/template and canonical OS window, not a mock refresh handler.
  {
   await db.query("CREATE TABLE IF NOT EXISTS crm_master_services(run_id BIGINT,crm_client_id BIGINT,crm_account_id BIGINT,master_customer_key VARCHAR(100),link_state VARCHAR(40)) ENGINE=InnoDB");
   const stableTables=['clients','customer_accounts','client_assignments','fixed_accounts','data_change_requests','audit_log','staff_tasks','customer_followups','tk2m_upgrade_worklists','tk2m_upgrade_worklist_items','crm_master_active','crm_master_customers','crm_master_services'];
   const snapshot=async()=>{const out={};for(const table of stableTables){const [rows]=await db.query('SELECT * FROM '+table);out[table]=rows.map(row=>JSON.stringify(row)).sort();}return out;};
   const before=await snapshot(), needle='No synthetic ownership account matches & this query';
   const query=new URLSearchParams({view:'review',q:needle});
   exerciseOsEntry=true;
   await owner.p.setViewportSize({width:1280,height:900});
   await goto(owner.p,'/clients/assignment-centre?'+query);
   const win=owner.p.locator('[data-window-id="route:/clients/assignment-centre"]');
   const frame=win.frameLocator('iframe');
   const preview=frame.locator('section[aria-labelledby="ownership-proposal-heading"]');
   const generate=preview.getByRole('link',{name:'Generate reconciliation preview',exact:true});
   await generate.waitFor();
   assert.equal(new URL(await generate.getAttribute('href'),base).searchParams.get('q'),needle);
   await generate.click();
   await preview.getByText('Preview complete — no customer data changed.',{exact:true}).waitFor();
   await frame.getByRole('heading',{name:'No matching accounts',exact:true}).waitFor();
   assert.equal(await frame.locator('.assignment-centre-filter input[name=q]').inputValue(),needle);
   const fingerprint=async()=>await preview.locator('code').innerText();
   const initialFingerprint=await fingerprint();
   assert.match(initialFingerprint,/^[a-f0-9]{64}$/);
   for(let i=0;i<2;i++){
    const old=await preview.getAttribute('data-preview-observed-at');
    assert.ok(Number(old)>0);
    const refresh=preview.getByRole('link',{name:'Refresh proposal',exact:true});
    const target=new URL(await refresh.getAttribute('href'),base);
    assert.equal(target.searchParams.get('q'),needle);
    assert.equal(target.searchParams.get('preview_refresh'),old);
    await Promise.all([owner.p.waitForResponse(response=>{const u=new URL(response.url());return u.pathname==='/clients/assignment-centre'&&u.searchParams.get('preview_refresh')===old&&response.status()===200;}),refresh.click()]);
    await frame.locator('section[data-preview-observed-at]:not([data-preview-observed-at="'+old+'"])').waitFor();
    assert.ok(Number(await preview.getAttribute('data-preview-observed-at'))>Number(old));
    assert.equal(await fingerprint(),initialFingerprint);
    assert.equal(await frame.locator('.assignment-centre-filter input[name=q]').inputValue(),needle);
    assert.equal(await owner.p.locator('[data-window-id^="route:/clients/assignment-centre"]').count(),1);
   }
   await preview.getByText('Evidence and follow-up reasons',{exact:true}).click();
   await preview.getByText('Reasons can overlap; their totals must not be added together.',{exact:true}).waitFor();
   await shot(owner.p,'ownership-preview-refresh-owner-desktop');
   await preview.getByRole('link',{name:'Close preview',exact:true}).click();
   await generate.waitFor();
   assert.equal(await frame.locator('.assignment-centre-filter input[name=q]').inputValue(),needle);
   assert.equal(await preview.locator('[data-preview-observed-at]').count(),0);
   for(const actor of [manager,staff])assert.equal(await code(actor.c,base+'/clients/assignment-centre?view=review&panel=1&proposal=1'),403);
   exerciseOsEntry=false;
   for(const width of [390,768]){
    await owner.p.setViewportSize({width,height:900});
    await goto(owner.p,'/clients/assignment-centre?'+query+'&panel=1&proposal=1');
    const mobile=owner.p.locator('section[data-preview-observed-at]');
    await mobile.getByText('Preview complete — no customer data changed.',{exact:true}).waitFor();
    const dimensions=await mobile.evaluate(el=>({right:el.getBoundingClientRect().right,viewport:innerWidth,scroll:el.scrollWidth,width:el.clientWidth}));
    assert.ok(dimensions.right<=width+1&&dimensions.scroll<=dimensions.width+1,'Ownership preview overflows: '+JSON.stringify(dimensions));
    await shot(owner.p,'ownership-preview-'+width);
   }
   await owner.p.setViewportSize({width:1280,height:900});
   assert.deepEqual(await snapshot(),before,'Refresh, filtered search and responsive inspection must not change business tables');
   console.log('TK2M_OWNERSHIP_PREVIEW_REFRESH_BROWSER_PASS: real canonical iframe, repeat fresh GET and observation, stable fingerprint, preserved search, role denials, 390/768/desktop and unchanged business tables');
  }

  // Operational ownership is a display/suggestion, never a new access grant.
  // Actual production detail/note routes on the disposable database.
  {
   const svc=require('../src/services/tk2m-operational-ownership');
   const newIds=[990001,990002,990003,990004,990005,990006,990007,990008];
   await db.query("INSERT INTO customer_accounts(id,account_number,account_number_normalised,account_status,display_name,assigned_staff_id) VALUES(990001,'QA-OWN-990001','QA-OWN-990001','active','Synthetic ownership evidence',10),(990002,'QA-OWN-990002','QA-OWN-990002','active','Synthetic ownership missing',NULL),(990003,'QA-OWN-990003','QA-OWN-990003','active','Synthetic scoped ownership',10)");
   for(const [clientId,accountId] of [[990001,990001],[990002,990001],[990003,990001],[990004,990002],[990005,990003],[990006,990003],[990007,990003]]){
    await db.execute("INSERT INTO clients(id,account_id,account_number,client_name,cell_number,is_active,lifecycle_status,line_status) VALUES(?,?,?,?,?,1,'client','active')",[clientId,accountId,'QA-OWN-'+accountId,'Synthetic ownership line '+clientId,'0700'+clientId]);
   }
   await db.query("INSERT INTO clients(id,client_name,is_active,lifecycle_status,line_status) VALUES(990008,'Synthetic unlinked line',1,'client','active')");
   await db.query("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(990001,'QA-OWN-990001',10,1),(990005,'QA-OWN-990003',10,1),(990006,'QA-OWN-990003',20,1),(990008,NULL,10,1)");
   await db.execute("INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,after_json) VALUES(1,'tk2m_cohort_line_allocated','customer_accounts',990003,'Synthetic intentional line allocation',?)",[JSON.stringify({version:1,cohort:'johnny-gerda-2026-12-12',account_id:990003,canonical_owner_id:10,line_assignments:[[990005,10],[990006,20]]})]);
   const read=async i=>svc.readOperationalOwnership(db,i);
   const expect=async(i,kind,ownerId)=>{const got=await read(i);assert.equal(got.kind,kind,JSON.stringify(got));assert.equal(got.ownerId,ownerId);return got;};
   const openNote=async(actor,i)=>{await goto(actor.p,'/customers/'+i+'/notes/new?panel=1');return actor.p.locator('select[name=assigned_staff_id]');};
   await expect(990001,'direct',10);
   await expect(990002,'account_only',10);
   await expect(990004,'unassigned',null);
   await expect(990005,'scoped_direct',10);
   await expect(990006,'scoped_direct',20);
   await expect(990007,'review',null);
   await expect(990008,'direct',10);
   assert.equal(await (await openNote(owner,990002)).inputValue(),'10');
   assert.match(await owner.p.locator('[data-ownership-description]').innerText(),/Recorded account owner/);
   await goto(owner.p,'/customers/990002/360?panel=1');
   assert.match(await owner.p.locator('[data-line-ownership]').innerText(),/QA Staff A.*Recorded account owner/);
   assert.equal(await (await openNote(manager,990004)).inputValue(),'');
   assert.equal(await (await openNote(owner,990006)).inputValue(),'20');
   await goto(owner.p,'/customers/990006/360?panel=1');
   assert.match(await owner.p.locator('[data-line-ownership]').innerText(),/QA Staff B.*Individual line assignment/);
   await db.query("INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,is_active) VALUES(990003,'QA-OWN-990001',20,1)");
   await expect(990002,'review',null);
   await expect(990001,'review',null);
   await goto(owner.p,'/customers/990002/360?panel=1');
   assert.match(await owner.p.locator('[data-line-ownership]').innerText(),/Ownership evidence needs review/);
   assert.equal(await (await openNote(owner,990002)).inputValue(),'');
   assert.match(await owner.p.locator('[data-ownership-description]').innerText(),/Choose the responsible staff member explicitly/);
   const bad=await owner.c.request.post(base+'/customers/990002/notes',{form:{subject:'Synthetic note',note_text:'Do not save without a recipient',assigned_staff_id:''},maxRedirects:0});
   assert.equal(bad.status(),400);assert.match(await bad.text(),/Select the staff member responsible/);
   await db.query("DELETE FROM client_assignments WHERE client_id=990003");
   await expect(990002,'account_only',10);
   await db.query("UPDATE staff_users SET deleted_at=NOW() WHERE id=10");
   try{
    await expect(990001,'review',null);await expect(990002,'review',null);
    const sel=await openNote(owner,990002);assert.equal(await sel.inputValue(),'');assert.equal(await sel.locator('option[value="10"]').count(),0);
    const forged=await owner.c.request.post(base+'/customers/990002/notes',{form:{subject:'Synthetic note',note_text:'Do not save to unavailable staff',assigned_staff_id:'10'},maxRedirects:0});
    assert.equal(forged.status(),400);assert.match(await forged.text(),/Select a valid staff member/);
   }finally{await db.query("UPDATE staff_users SET deleted_at=NULL WHERE id=10");}
   await expect(990002,'account_only',10);
   const [before]=await db.query('SELECT * FROM client_assignments WHERE client_id IN (?) ORDER BY id',[newIds]);
   for(const width of [390,768,1280]){
    await owner.p.setViewportSize({width,height:900});
    assert.equal(await (await openNote(owner,990002)).inputValue(),'10');
    await shot(owner.p,'operational-ownership-note-'+width);
   }
   const [after]=await db.query('SELECT * FROM client_assignments WHERE client_id IN (?) ORDER BY id',[newIds]);
   assert.deepEqual(after,before);
   assert.equal(await count("SELECT COUNT(*) n FROM inquiries WHERE client_id IN (?)",[newIds]),0);
   // The old browser fixture had only the read-side inquiry columns. Extend
   // this disposable schema to prove the actual successful note POST too.
   await db.query("ALTER TABLE inquiries MODIFY id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, ADD service_type VARCHAR(30), ADD walkin_or_call VARCHAR(30), ADD email VARCHAR(120), ADD category_other VARCHAR(255)");
   const saved=await owner.c.request.post(base+'/customers/990002/notes',{form:{subject:'Synthetic ownership note',note_text:'Explicitly verified recipient',assigned_staff_id:'10',note_type:'information',contact_method:'walk_in',follow_up_required:'0'},maxRedirects:0});
   assert.equal(saved.status(),302,await saved.text());
   assert.match(saved.headers().location,/\/customers\/990002\/360\?note_saved=1/);
   const [[stored]]=await db.query("SELECT client_id,assigned_staff_id,action_taken,status FROM inquiries WHERE client_id=990002");
   assert.equal(Number(stored.assigned_staff_id),10);assert.equal(stored.action_taken,'Explicitly verified recipient');assert.equal(stored.status,'resolved');
   const [finalAssignments]=await db.query('SELECT * FROM client_assignments WHERE client_id IN (?) ORDER BY id',[newIds]);assert.deepEqual(finalAssignments,before);
   console.log('TK2M_OPERATIONAL_OWNERSHIP_CONTEXT_BROWSER_PASS: exact, canonical-only, conflicting, missing, unavailable and intentional-scope evidence; actual detail/note views, explicit recipient, forged deleted-recipient rejection, responsive and unchanged assignments');
  }

  assert.deepEqual(failures,[],'No unhandled browser script errors');
  console.log('TK2M_UPGRADE_FULL_BROWSER_MARIADB_PASS: actual owner preview/send, staff notification/open, role denial, all five outcome types, two verified contract cycles (24/36), approval/archive/history, dashboard and mobile.');
 }finally{if(browser)await browser.close();if(server)await new Promise(r=>server.close(r));await db.end();if(privateFixture)fs.rmSync(privateFixture,{recursive:true,force:true});}
}
run().then(()=>{require('node:child_process').execFileSync(process.execPath,[path.join(__dirname,'qa-tk2m-action-briefs.js')],{stdio:'inherit'});}).catch(e=>{console.error(e);process.exitCode=1;});
