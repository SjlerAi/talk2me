'use strict';
// Actual templates and live panel stylesheet cascade, synthetic values only.
// No production connection and no customer identifiers in screenshots.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ejs=require('ejs');
const ROOT=path.join(__dirname,'..'),read=p=>fs.readFileSync(path.join(ROOT,p),'utf8');
const out=path.join(ROOT,'qa-upgrade-browser-evidence');
const cssFiles=['app.css','notifications.css','command.css','command-4.0.1.css','command-4.0.2.css','attendance.css','attendance-tabs.css','layout-polish.css','task-workflow.css','legacy-client-claim-decisions.css','client-assignment-centre.css','approval-centre.css','legacy-client-claim-reconciliation.css','uat-mobile-first.css','tk2m-blue-red-refresh.css'];
const css=cssFiles.map(p=>read('public/css/'+p)).join('\n');
const rgb=v=>v.match(/\d+(?:\.\d+)?/g).slice(0,3).map(Number);
const lum=c=>rgb(c).map(v=>v/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[0.2126,0.7152,0.0722][i],0);
const ratio=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
const wrap=html=>'<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+css+'</style><style>body.command-body::before{content:none!important;display:none!important}body.command-body{padding-top:0!important}</style></head><body class="command-body panel-mode"><main class="panel-page">'+html+'</main></body></html>';
function render(file,locals){return ejs.render(read('views/'+file+'.ejs'),{basePath:'',...locals},{filename:path.join(ROOT,'views',file+'.ejs')});}
// Width and contrast alone miss vertical layout regressions. Measure the
// actual live stylesheet cascade, including the one-action source record
// observed in the owner's narrow Edge window.
async function assertCompactSourceHeader(page,width,expectedLinks){
 const m=await page.locator('.tk2m-source-detail .page-head').evaluate(head=>{
  const rect=n=>{const r=n.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:r.height,left:r.left,right:r.right};};
  const [heading,actions]=head.children;
  return {direction:getComputedStyle(head).flexDirection,headingBasis:getComputedStyle(heading).flexBasis,actionsBasis:getComputedStyle(actions).flexBasis,
   head:rect(head),heading:rect(heading),actions:rect(actions),
   headingContentBottom:Math.max(...[...heading.children].map(n=>rect(n).bottom)),
   links:[...actions.querySelectorAll('a.btn')].map(rect),scroll:document.documentElement.scrollWidth};
 });
 const context=width+'px / '+expectedLinks+' action(s) '+JSON.stringify(m);
 assert.equal(m.links.length,expectedLinks,context);
 assert.ok(m.scroll<=width+2,context);
 assert.ok(m.links.every(r=>r.height>=24&&r.height<=100&&r.left>=-1&&r.right<=width+2),'Compact readable action buttons '+context);
 if(width<=600){
  assert.equal(m.direction,'column',context);
  assert.equal(m.headingBasis,'auto','Column heading must not inherit a fixed vertical basis '+context);
  assert.equal(m.actionsBasis,'auto','Column action group must size to its contents '+context);
  assert.ok(m.actions.top>=m.heading.bottom-1&&m.actions.top-m.headingContentBottom<=30,'No artificial blank space before actions '+context);
  assert.ok(m.actions.height<=m.links.reduce((sum,r)=>sum+r.height,0)+20,'No stretched action container '+context);
  assert.ok(m.head.height<=300,'Source evidence must remain immediately accessible '+context);
 }
}
async function main(){
 if(process.env.GITHUB_ACTIONS!=='true'||!process.env.QA_PLAYWRIGHT||!process.env.QA_CHROME)throw Error('Disposable synthetic browser only');
 const {chromium}=require(process.env.QA_PLAYWRIGHT);const browser=await chromium.launch({headless:true,executablePath:process.env.QA_CHROME,args:['--no-sandbox']});
 fs.mkdirSync(out,{recursive:true});
 const line={id:123,client_id:456,account_name:'Synthetic source account',msisdn_original:'0800000000',account_code:'QA-ONLY',email_address:'synthetic'+('long'.repeat(40))+'@example.invalid',connection_date:new Date(2026,8,1),last_active_date:'2026-09-30',last_upgrade_date:'2026-09-04 00:00:00',eligible_upgrade_date:'2028-09-04',subscription_revenue_excl_vat:0,active_30_day:0,recommendation_1:'Synthetic recommendation',icc_id:'X'.repeat(100)};
 try{
  for(const scheme of ['light','dark']){
   const ctx=await browser.newContext({colorScheme:scheme,viewport:{width:1150,height:850}});await ctx.route('**/*',route=>route.abort());const page=await ctx.newPage();
   for(const width of [320,390,557,600,601,768,1150]){
    await page.setViewportSize({width,height:850});
    const source=render('mobile-base-view',{line,management:true,master:{service_key:'qa:123',link_state:'linked'},sectionWarnings:[],events:[{event_type:'upgrade',event_date:new Date(2026,8,4),package_name:'Synthetic plan'}],snapshots:[{batch_id:1,source_row_number:1,captured_at:new Date('2026-12-10T22:30:00Z')}]});
    await page.setContent(wrap(source));
    assert.equal(await page.locator('.source-field').count(),52,'All 52 existing supplier fields must remain');
    assert.equal(await page.locator('.source-detail-grid').count(),4);
    assert.equal(await page.locator('form,input,select,textarea').count(),0,'Supplier source evidence remains read-only');
    const value=label=>page.locator('.source-field').filter({has:page.getByText(label,{exact:true})}).locator('dd').innerText();
    assert.equal(await value('Connection date'),'2026-09-01');assert.equal(await value('Last upgrade'),'2026-09-04');assert.equal(await value('30 day active'),'0');assert.equal(await value('Subscription revenue excl VAT'),'0');
    assert.ok((await page.locator('.tk2m-source-detail').innerText()).includes('SAST'));assert.doesNotMatch(await page.locator('.tk2m-source-detail').innerText(),/GMT[+-]/);
    assert.equal(await page.getByRole('link',{name:'Open Master Service'}).getAttribute('href'),'/master-register/service/qa%3A123#resolve-account');
    await assertCompactSourceHeader(page,width,2);
    const measured=await page.evaluate(()=>({width:innerWidth,scroll:document.documentElement.scrollWidth,fields:[...document.querySelectorAll('.source-field')].map(x=>{const r=x.getBoundingClientRect(),label=x.querySelector('dt'),value=x.querySelector('dd');return {left:r.left,right:r.right,background:getComputedStyle(x).backgroundColor,label:getComputedStyle(label).color,value:getComputedStyle(value).color};})}));
    assert.ok(measured.scroll<=width+2,JSON.stringify(measured).slice(0,300));
    assert.ok(measured.fields.every(v=>v.left>=-1&&v.right<=width+2&&ratio(v.label,v.background)>=4.5&&ratio(v.value,v.background)>=4.5),'Field width and contrast');
    await page.screenshot({path:path.join(out,'source-detail-'+scheme+'-'+width+'.png'),fullPage:true});
    // Exact failing live shape: master-linked source without a CRM client link.
    if(width<=601){
     const single=render('mobile-base-view',{line:{...line,client_id:null},management:true,master:{service_key:'qa:123',link_state:'linked'},sectionWarnings:[],events:[],snapshots:[]});
     await page.setContent(wrap(single));
     await assertCompactSourceHeader(page,width,1);
     assert.equal(await page.locator('.source-field').count(),52);
     assert.equal(await page.getByRole('link',{name:'Open Linked CRM Record'}).count(),0);
    }
    const office=render('office-intelligence',{report:{range:{label:'Today'},metrics:[{name:'Synthetic tasks',value:1,available:true}],staffActivity:[],recentAudit:[],screenUsage:[],featureUsage:[],logoutCompliance:[],generatedAt:'Synthetic'},commandText:'',officeIntelligenceManifest:'/qa-manifest.json'});
    await page.setContent(wrap(office));
    const colors=await page.locator('.oi-hero').evaluate(n=>({fg:getComputedStyle(n.querySelector('h1')).color,gradient:getComputedStyle(n).backgroundImage,scroll:document.documentElement.scrollWidth}));
    assert.equal(colors.fg,'rgb(255, 255, 255)');assert.match(colors.gradient,/rgb\(15, 23, 42\)/);assert.match(colors.gradient,/rgb\(30, 41, 59\)/);
    assert.ok(ratio(colors.fg,'rgb(15, 23, 42)')>=4.5&&ratio(colors.fg,'rgb(30, 41, 59)')>=4.5);assert.ok(colors.scroll<=width+2,'Office page must not overflow');
    await page.screenshot({path:path.join(out,'office-intelligence-'+scheme+'-'+width+'.png'),fullPage:true});
   }
   const staff=render('mobile-base-view',{line,management:false,master:{service_key:'qa:123',link_state:'linked'},sectionWarnings:[],events:[],snapshots:[]});
   await page.setContent(wrap(staff));assert.equal(await page.getByRole('link',{name:'Open Master Service'}).count(),0);assert.equal(await page.getByRole('link',{name:'Open Linked CRM Record'}).count(),1);
   await ctx.close();
  }
 }finally{await browser.close();}
 console.log('TK2M_SINGLE_OS_SOURCE_52_FIELDS_DATE_READONLY_CONTRAST_RESPONSIVE_PASS');
 console.log('TK2M_NARROW_HEADER_INTRINSIC_HEIGHT_ONE_AND_TWO_ACTIONS_PASS');
 console.log('TK2M_OFFICE_INTELLIGENCE_HERO_CONTRAST_RESPONSIVE_PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1});
