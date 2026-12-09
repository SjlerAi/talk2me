'use strict';
// Exercise the actual browser asset, not a duplicate implementation.
// Compilation itself catches the regression that disabled every listener.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const test=require('node:test');
const script=new vm.Script(fs.readFileSync(path.join(__dirname,'../public/js/approval-centre.js'),'utf8'),{filename:'approval-centre.js'});

function harness(fetcher,{panel=true,tab='client_claims',fields=[['comment','Synthetic QA']]}={}){
  const calls=[],redirects=[],messages=[];
  const button={name:'decision',value:'reject',textContent:'Keep current assignment',dataset:{},disabled:false};
  const other={name:'decision',value:'approve',textContent:'Assign to claimant',dataset:{},disabled:false};
  const form={action:'https://qa.invalid/client-claims/1/owner-decision',dataset:{returnTab:tab},fields,
    querySelectorAll:()=>[button,other]};
  const errorBox={hidden:true,textContent:'',scrollIntoView(){}};
  const listeners={};
  const location={origin:'https://qa.invalid',search:'?q=QA%20test'+(panel?'&panel=1':''),assign:url=>redirects.push(url)};
  const document={getElementById:id=>id==='approval-centre'?{dataset:{basePath:''}}:errorBox,
    addEventListener:(event,fn)=>{listeners[event]=fn;},querySelectorAll:()=>[button,other]};
  const window={location,parent:{postMessage:(...args)=>messages.push(args)}};
  const FormData=class{constructor(f){this.fields=f.fields;}forEach(fn){this.fields.forEach(([k,v])=>fn(v,k));}};
  const context={window,document,URL,URLSearchParams,FormData,
    fetch:async(...args)=>{calls.push(args);return fetcher(...args);},
    DOMParser:class{parseFromString(){return {querySelector:()=>({textContent:'Rejected by server'})};}}};
  script.runInNewContext(context);
  assert.equal(typeof listeners.submit,'function','actual asset registers submit handler');
  function submit(submitter=button){
    let prevented=false;
    const done=listeners.submit({target:{closest:()=>form},submitter,preventDefault:()=>{prevented=true;}});
    assert.equal(prevented,true,'native submit must be prevented, even while busy');
    return done;
  }
  return {calls,redirects,messages,errorBox,button,other,form,submit};
}

const response=(status,type,payload,url='https://qa.invalid/tasks/1',redirected=false)=>({
  ok:status>=200&&status<300,status,url,redirected,
  headers:{get:()=>type},json:async()=>payload,text:async()=>String(payload)
});
test('successful decisions send the actual submitter, refresh filtered panel, and notify parent once',async()=>{
  const h=harness(async()=>response(200,'text/html','done'));
  await h.submit();
  assert.equal(h.calls.length,1);
  const [url,options]=h.calls[0];assert.equal(url,'https://qa.invalid/client-claims/1/owner-decision');
  const params=new URLSearchParams(options.body);
  assert.equal(params.get('decision'),'reject');assert.equal(params.get('comment'),'Synthetic QA');assert.equal(params.get('panel'),'1');
  assert.equal(options.credentials,'same-origin');assert.equal(options.headers['X-Requested-With'],'XMLHttpRequest');
  const next=new URL(h.redirects[0]);assert.equal(next.pathname,'/approvals');assert.equal(next.searchParams.get('tab'),'client_claims');assert.equal(next.searchParams.get('q'),'QA test');assert.equal(next.searchParams.get('panel'),'1');assert.equal(next.searchParams.get('updated'),'1');
  assert.equal(h.messages.length,1);assert.equal(h.errorBox.hidden,true);
});
test('ordinary task archive refreshes tasks without adding panel mode',async()=>{
  const h=harness(async()=>response(200,'text/html','done'),{panel:false,tab:'tasks',fields:[]});
  h.form.action='https://qa.invalid/tasks/1/accept';h.button.name='';h.button.value='';
  await h.submit();const next=new URL(h.redirects[0]);assert.equal(next.searchParams.get('tab'),'tasks');assert.equal(next.searchParams.has('panel'),false);assert.equal(next.searchParams.get('q'),'QA test');
});
test('concurrent submit is blocked and only one network action occurs',async()=>{
  let release;const h=harness(()=>new Promise(resolve=>{release=resolve;}));
  const first=h.submit();const second=h.submit();await second;assert.equal(h.calls.length,1);assert.equal(h.button.disabled,true);
  release(response(200,'text/html','done'));await first;assert.equal(h.redirects.length,1);
});
test('HTTP refusal, conflict response and expired session show errors, not false success',async()=>{
  const cases=[
    [response(409,'application/json',{message:'Not an eligible decision'}),'Not an eligible decision'],
    [response(200,'application/json',{ok:false,message:'Approval rejected'}),'Approval rejected'],
    [response(200,'application/json',{result:{status:'conflict',message:'Owner decision required'}}),'Owner decision required'],
    [response(200,'text/html','login','https://qa.invalid/login?return=approvals',true),'Your session expired'],
    [response(200,'text/html','login','https://qa.invalid/prefix/login',true),'Your session expired'],
    [response(403,'text/html','denied'),'Rejected by server']
  ];
  for(const [r,message] of cases){
    const h=harness(async()=>r);await h.submit();assert.equal(h.errorBox.hidden,false);assert.ok(h.errorBox.textContent.includes(message));assert.equal(h.redirects.length,0);assert.equal(h.messages.length,0);assert.equal(h.button.disabled,false);assert.equal(h.other.disabled,false);assert.equal(h.button.textContent,'Keep current assignment');
  }
});
