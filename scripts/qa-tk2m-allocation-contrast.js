'use strict';
// Render the exact standalone live template with the shared theme in its actual
// cascade order. Test all readable text and controls, not just DOM visibility.
// Synthetic fixture only; no live requests, customer data, or credentials.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),ejs=require('ejs');
const svc=require('../src/services/tk2m-customer-package-allocation');
const root=path.join(__dirname,'..'),read=f=>fs.readFileSync(path.join(root,f),'utf8');
const template=read('views/tk2m-customer-package-allocation.ejs'),css=read('public/css/tk2m-blue-red-refresh.css');
const link=/<link rel="stylesheet" href="\/public\/css\/tk2m-blue-red-refresh\.css" data-tk2m-blue-refresh>/;
assert.match(template,link);
const user={id:1,role:'owner'},staff=[{id:1,full_name:'Gerda',role:'owner',is_active:1,deleted_at:null},{id:4,full_name:'Synthetic staff',role:'staff',is_active:1,deleted_at:null}];
const row=(id,account_id,package_name)=>({id,account_id,account_number:'QA-'+account_id,master_account_number:'QA-'+account_id,master_customer_key:'qa-'+account_id,master_link_state:'linked',client_name:'Synthetic customer '+account_id,customer_type:'individual',lifecycle_status:'client',line_status:'active',package_name,cell_number:'QA-phone-'+id});
const rows=[row(11,21,'Synthetic basic'),row(12,21,'Synthetic premium'),row(13,22,'Synthetic data')],accounts=[21,22].map(id=>({id,account_number:'QA-'+id,account_number_normalised:'QA-'+id,account_status:'active',assigned_staff_id:1}));
const data={staff,rows,accounts,assignments:rows.map(r=>({id:100+r.id,client_id:r.id,account_number:r.account_number,assigned_staff_id:1,updated_at:'2026-12-01'})),fixed:[],claims:[],open:[],cohort:{ids:[11,12,13],groupCount:2},externalLinks:[]};
const render=locals=>ejs.render(template,{path:'/temporary/customer-package-allocation',csrf:'a'.repeat(64),...locals}).replace(link,()=>'<style data-tk2m-blue-refresh>'+css+'</style>');
async function measure(page,width,scheme,view){
 const result=await page.evaluate(()=>{
  const rgb=v=>{const m=v.match(/[\d.]+/g);return m?m.map(Number):[]};
  const lum=a=>a.slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,i)=>s+v*[.2126,.7152,.0722][i],0);
  const ratio=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
  function bg(n){for(let x=n;x;x=x.parentElement){const c=rgb(getComputedStyle(x).backgroundColor);if(c.length===3||c[3]===1)return c;}return [255,255,255];}
  const seen=[],bad=[];
  for(const n of document.querySelectorAll('body *')){
   if(!n.getClientRects().length||getComputedStyle(n).visibility==='hidden'||n.matches('input[type=hidden],input[type=checkbox],option'))continue;
   const hasText=[...n.childNodes].some(x=>x.nodeType===3&&x.textContent.trim())||n.matches('select,input[type=text],button,a.button');
   if(!hasText)continue;
   const style=getComputedStyle(n),fg=rgb(style.color),back=bg(n),contrast=ratio(fg,back);seen.push(contrast);
   if(contrast<4.5||Number(style.opacity)<.99)bad.push({tag:n.tagName,className:n.className,contrast,fg,back,opacity:style.opacity,text:(n.textContent||'').trim().slice(0,50)});
  }
  const surfaces=[...document.querySelectorAll('.panel,.stat')].map(n=>getComputedStyle(n).backgroundColor);
  return {seen:seen.length,min:Math.min(...seen),bad,surfaces,scheme:getComputedStyle(document.documentElement).colorScheme,scroll:document.documentElement.scrollWidth,viewport:innerWidth};
 });
 const context=scheme+' '+width+'px '+view;
 assert.ok(result.seen>=5,context+' meaningful text checked');
 assert.deepEqual(result.bad,[],context+' contrast failures');
 assert.equal(result.scheme,'light',context+' native controls must use the approved light scheme');
 assert.ok(result.surfaces.every(c=>c==='rgb(255, 255, 255)'),context+' panels must be white, not dark-mode cards');
 assert.ok(result.scroll<=width+2,context+' horizontal overflow '+result.scroll);
 console.log(context+' min text contrast '+result.min.toFixed(2)+':1 ('+result.seen+' elements)');
}
async function main(){
 if(!process.env.QA_PLAYWRIGHT||!process.env.QA_CHROME)throw Error('Disposable synthetic Chromium only');
 const browser=await require(process.env.QA_PLAYWRIGHT).chromium.launch({headless:true,executablePath:process.env.QA_CHROME,args:['--no-sandbox']});
 try{
  for(const scheme of ['light','dark']){
   const ctx=await browser.newContext({colorScheme:scheme});await ctx.route('**/*',route=>route.abort());const page=await ctx.newPage();
   for(const width of [320,390,600,768,1280]){
    await page.setViewportSize({width,height:900});
    const model=svc.list(data,{source:1});
    await page.setContent(render({...model,view:'list',receipt:{customers:1,lines:1,recipient:'Synthetic staff'}}));
    await page.locator('details').evaluateAll(nodes=>nodes.forEach(n=>n.open=true));
    await measure(page,width,scheme,'list/expanded');
    // Disabled controls, warning state, and empty results are also readable.
    const all=svc.list(data,{source:'all'});
    await page.setContent(render({...all,view:'list',receipt:null}));
    await measure(page,width,scheme,'view only');
    for(const mode of ['whole','lines']){
     const plan=svc.selection(data,user,{mode,source:1,target:4,ids:[11]});
     await page.setContent(render({view:'review',key:'b'.repeat(64),plan}));
     await measure(page,width,scheme,'review/'+mode);
    }
   }
   await page.setViewportSize({width:390,height:850});
   await page.setContent(render({...svc.list(data,{source:1,packages:'synthetic premium'}),view:'list',receipt:null}));
   await page.addScriptTag({content:read('public/js/tk2m-allocation-review-selection.js')});
   const packageHeader=page.locator('details.package-filter > summary');
   assert.equal(await packageHeader.evaluate(n=>getComputedStyle(n).backgroundColor),'rgb(166, 27, 43)');
   assert.equal(await packageHeader.locator('strong').evaluate(n=>getComputedStyle(n).color),'rgb(255, 255, 255)');
   assert.equal(await page.locator('details.package-filter').evaluate(n=>n.open),true);
   await page.locator('#target').selectOption('4');
   const notice=page.locator('#allocation-selection-notice');
   const lineButton=page.locator('#allocation-transfer button[value="lines"]').first();
   const groupButton=page.locator('#allocation-transfer button[value="complete"]').first();
   await lineButton.click();assert.ok(await notice.isVisible());assert.match(await notice.innerText(),/tick at least one line/);
   await measure(page,390,scheme,'inline selection notice');
   await page.locator('input[name="group"]:enabled').first().check();
   await lineButton.click();assert.ok(await notice.isVisible());assert.match(await notice.innerText(),/whole customer/);
   await page.locator('input[name="group"]:enabled').first().uncheck();
   await page.locator('.customer details summary').first().click();
   await page.locator('input[name="line"]:enabled').first().check();
   assert.match(await page.locator('#allocation-selection-count').innerText(),/1 individual line/);
   await groupButton.click();assert.match(await notice.innerText(),/Tick at least one entire customer/);
   // A valid submission is not intercepted; prevent test navigation only here.
   await page.evaluate(()=>{document.addEventListener('submit',e=>{window.qaReviewAccepted=!e.defaultPrevented;e.preventDefault();});});
   await lineButton.click();assert.equal(await page.evaluate(()=>window.qaReviewAccepted),true);
   // Per-card selections are staged only and distinct recipients are
   // submitted together, independently of the legacy same-recipient form.
   await page.setContent(render({...svc.list(data,{source:1}),view:'list',receipt:null}));
   await page.addScriptTag({content:read('public/js/tk2m-allocation-review-selection.js')});
   const first=page.locator('#quick-target-11'),second=page.locator('#quick-target-13');
   const batchButton=page.locator('#allocation-batch button[value="mixed"]');
   await batchButton.click();assert.match(await page.locator('#allocation-batch-count').innerText(),/Choose at least one/);
   await page.evaluate(()=>{window.qaCard=null;document.addEventListener('submit',e=>{window.qaCard={id:e.target.id,data:[...new FormData(e.target,e.submitter).entries()],prevented:e.defaultPrevented};e.preventDefault();});});
   await first.selectOption('11:4');await second.selectOption('13:1');
   assert.equal(await page.evaluate(()=>window.qaCard),null);
   assert.match(await page.locator('#allocation-batch-count').innerText(),/2 customer/);
   await batchButton.click();
   const batch=await page.evaluate(()=>window.qaCard);
   assert.equal(batch.id,'allocation-batch');assert.equal(batch.prevented,false);
   assert.deepEqual(batch.data.filter(x=>['mode','destination'].includes(x[0])).sort(),[['destination','11:4'],['destination','13:1'],['mode','mixed']].sort());
   await second.selectOption('');await page.locator('button[form="allocation-batch"][value="mixed"]').click();
   assert.deepEqual((await page.evaluate(()=>window.qaCard)).data.filter(x=>x[0]==='destination'),[['destination','11:4'],['destination','']]);
   await measure(page,390,scheme,'mixed consultant batch');
   await page.setContent(render({...svc.list(data,{source:'all'}),view:'list',receipt:null}));
   assert.equal(await page.locator('.quick-transfer').count(),2);assert.equal(await page.locator('#allocation-transfer button[value="complete"]').first().isEnabled(),true);assert.equal(await page.locator('#allocation-transfer button[value="lines"]').first().isEnabled(),false);
   const report={active:712,original:712,eligibleGroups:2,eligibleLines:5,batchLines:5,batchGroups:2,buckets:{eligible:{label:'Verified match ready to transfer',groups:2,lines:5},protected:{label:'Protected ownership, worklist, fixed service or claim',groups:1,lines:2}},summary:[{name:'Synthetic recipient',groups:2,lines:5}],allRecipients:[{name:'Synthetic recipient',groups:2,lines:5}]};
   for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:850});
    await page.setContent(render({view:'reconcile',key:'b'.repeat(64),report,receipt:{groups:1,lines:2,recipients:[{name:'Synthetic recipient',groups:1,lines:2}]}}));
    await measure(page,width,scheme,'reconciliation preview');
    assert.equal(await page.getByRole('button',{name:'Confirm automatic transfer of 5 lines'}).count(),1);
   }
   const opReport={active:712,original:712,batchLines:3,summary:[{name:'Synthetic consultant',groups:1,lines:3}],buckets:{auto:{label:'Safe worklist',lines:3,groups:1},approval:{label:'Awaiting approval',lines:2,groups:1},conflict:{label:'Conflicting owners',lines:1,groups:1},discrepancy:{label:'Account discrepancy',lines:2,groups:1}},rows:[{id:11,name:'Synthetic customer',lines:2,kind:'approval',reason:'Verified linked-service owner',targetName:'Synthetic consultant',reasons:['Linked service'],evidence:[{source:'Main account',staff:'Gerda',reference:'Synthetic account'},{source:'Linked service',staff:'Synthetic consultant',reference:'Synthetic service'}]}],page:1,pages:1,kind:'all'};
   for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:850});
    await page.setContent(render({view:'operational',key:'b'.repeat(64),report:opReport,receipt:null}));
    await page.locator('details').evaluateAll(nodes=>nodes.forEach(n=>n.open=true));
    await measure(page,width,scheme,'operational reconciliation evidence');
    assert.equal(await page.getByRole('button',{name:'Approve 2 line(s) to Synthetic consultant'}).count(),1);
   }
   const resultReport={active:712,original:712,totals:{allocated:2,ready:3,conflict:2,unverified:0,handover:0,unmatched:705},historicalCoverage:{upgrade:{label:'Last recorded upgrade action',lines:3},contact:{label:'Last recorded customer contact / inquiry',lines:1},task:{label:'Last completed customer task',lines:1},update:{label:'Last substantive customer update',lines:1},ownership:{label:'Previous explicit customer assignment',lines:1}},batchLines:3,recipients:[{name:'Synthetic staff',groups:1,lines:3}],allocated:[{staffId:4,staff:'Synthetic staff',customers:1,lines:[{customer:'Synthetic customer',phone:'QA-1',package:'Synthetic basic',account:'QA-1'},{customer:'Synthetic customer',phone:'QA-2',package:'Synthetic premium',account:'QA-1'}]}],rows:[{kind:'conflict',name:'Synthetic other',lines:2,reason:'Competing consultants',evidence:[{kind:'Upgrade worklist',staff:'Synthetic staff',reference:'Worklist #1',administrative:false},{kind:'Pending ownership request',staff:'Second staff',reference:'Request #2',administrative:false}]}]};
   for(const width of [320,390,1280]){
    await page.setViewportSize({width,height:850});
    await page.setContent(render({view:'consultant-results',key:'b'.repeat(64),report:resultReport,receipt:null,open:true,registerOnly:false}));
    await page.locator('details').evaluateAll(nodes=>nodes.forEach(n=>n.open=true));
    await measure(page,width,scheme,'consultant allocation results');
    assert.equal(await page.getByRole('button',{name:'Confirm verified transfers of 3 lines'}).count(),1);
   }
   // Permanent portfolio: actual template and service, multi-package GET
   // navigation, consultant-specific zero rows, reset and responsive layout.
   const portfolio=require('../src/services/tk2m-staff-client-portfolio');
   const pdata={staff,mobile:rows,accounts,assignments:data.assignments.map((a,i)=>({...a,assigned_staff_id:i===2?4:1})),fixedAccounts:[],fixed:[],events:[{action_type:'mobile_line_approved',entity_type:'clients',entity_id:13}]};
   const pp='/backoffice/staff-client-portfolio',origin='https://portfolio-qa.invalid';
   const portfolioHtml=raw=>{
    const report=portfolio.build(pdata,portfolio.filters(raw,'2026-12-15'));
    const url=(changes={})=>{const q=new URLSearchParams();for(const [k,v] of Object.entries({...report.filters,...changes})){for(const item of Array.isArray(v)?v:[v])if(item!==''&&item!=null)q.append(k,String(item));}q.set('panel','1');return pp+'?'+q.toString();};
    return '<!doctype html><html style="color-scheme:light"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>'+css+'</style></head><body>'+ejs.render(read('views/tk2m-staff-client-portfolio.ejs'),{basePath:'',panelMode:true,report,today:'2026-12-15',portfolioPath:pp,url})+'</body></html>';
   };
   await page.route(origin+'/**',route=>{const q=new URL(route.request().url()).searchParams;return route.fulfill({contentType:'text/html; charset=utf-8',body:portfolioHtml({...Object.fromEntries(q),packages:q.getAll('packages')})});});
   for(const width of [390,1280]){
    await page.setViewportSize({width,height:850});await page.goto(origin+pp+'?panel=1');
    assert.equal(await page.getByRole('heading',{name:'Staff Client Portfolio'}).count(),1);
    assert.equal(await page.getByText(/status unverified/i).count(),0);
    await page.getByRole('link',{name:'Synthetic staff',exact:true}).click();
    assert.match(page.url(),/staff=4/);await page.getByRole('heading',{name:'Synthetic staff — package distribution'}).waitFor({state:'visible',timeout:10000});
    const header=page.locator('.scp details.package-filter > summary');
    assert.equal(await header.evaluate(n=>getComputedStyle(n).backgroundColor),'rgb(166, 27, 43)');
    await header.click();
    await page.getByRole('checkbox',{name:/Synthetic basic/}).check();
    await page.getByRole('checkbox',{name:/Synthetic data/}).check();
    await page.getByRole('button',{name:'Apply filters'}).click();
    await page.waitForURL(u=>u.searchParams.getAll('packages').length===2);
    assert.deepEqual(new URL(page.url()).searchParams.getAll('packages'),['synthetic basic','synthetic data']);
    await page.getByText('Selected packages: Synthetic basic · Synthetic data',{exact:true}).waitFor();
    const basic=page.getByRole('row',{name:/Synthetic basic/});assert.equal(await basic.locator('td').nth(4).innerText(),'0');
    const dataRow=page.getByRole('row',{name:/Synthetic data/});assert.equal(await dataRow.locator('td').nth(4).innerText(),'1');
    assert.equal(await page.locator('.scp .service').count(),1);
    await page.locator('.scp details summary').last().click();
    assert.ok(await page.locator('.scp .service').first().isVisible());
    await page.getByRole('link',{name:'Gerda',exact:true}).click();
    await page.getByRole('heading',{name:'Gerda — package distribution'}).waitFor();
    assert.deepEqual(new URL(page.url()).searchParams.getAll('packages'),['synthetic basic','synthetic data']);
    assert.equal(await page.getByRole('row',{name:/Synthetic data/}).locator('td').nth(4).innerText(),'0');
    assert.equal(await page.getByRole('row',{name:/Synthetic basic/}).locator('td').nth(4).innerText(),'1');
    assert.equal(await page.locator('.scp .service').count(),1);
    await page.getByRole('link',{name:'90 days',exact:true}).click();
    await page.waitForURL(u=>u.searchParams.get('period')==='d90');
    assert.deepEqual(new URL(page.url()).searchParams.getAll('packages'),['synthetic basic','synthetic data']);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),'Portfolio horizontal overflow '+width);
    await page.goto(origin+pp+'?panel=1');
    assert.equal(await page.locator('.scp input[name=packages]:checked').count(),0);
    assert.equal(await page.locator('#scp-staff').inputValue(),'');
    await page.getByText('Selected packages: All packages',{exact:true}).waitFor();
   }
   await page.unroute(origin+'/**');
   await ctx.close();
  }
 }finally{await browser.close();}
 console.log('TK2M_ALLOCATION_CONTRAST_ALL_SURFACES_LIGHT_DARK_RESPONSIVE_PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
