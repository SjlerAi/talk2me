(() => {
 'use strict';
 if(window.Talk2MeMyUpgrades)return;
 const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const num=value=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):0;
 const count=value=>Math.max(0,Number(value)||0);
 const labels={pending:'New',contacted:'Contacted — retry',no_answer:'No answer — retry',follow_up:'Follow-up',declined:'Not interested',upgraded:'Successful upgrade'};
 const queues=[['ready','Ready now','ready'],['new','New','new_count'],['retry','Retries','retry'],['follow_up','Follow-ups','follow_up'],['requests','With owner','requests'],['all','All outstanding','outstanding']];
 function mount(root,{basePath='',onSummary=()=>{},onClose=null,onSaved=()=>{},openCustomer=null}={}){
  if(!root)return null;
  if(root.myUpgradesController)return root.myUpgradesController;
  let summary=null,item=null,csrf='',queue='ready',busy=false,loading=false,dirty=false,epoch=0,summaryEpoch=0;
  let lastSelection={},message='';
  root.classList.add('my-upgrades-panel');
  root.innerHTML='<header class="my-upgrades-head"><div><h2 tabindex="-1" data-upgrade-heading>My Upgrades</h2><p>Record a call or choose a line action. Notes alone do not change customer records.</p></div>'+(onClose?'<button type="button" data-upgrade-close class="my-upgrade-secondary">Back to My Day</button>':'')+'</header><div class="my-upgrades-counts" data-upgrade-totals></div><nav class="my-upgrades-queues" aria-label="Upgrade queues" data-upgrade-queues></nav><p role="status" aria-live="polite" data-upgrade-status class="my-upgrades-status"></p><div data-upgrade-item></div>';
  const totals=root.querySelector('[data-upgrade-totals]'),nav=root.querySelector('[data-upgrade-queues]'),area=root.querySelector('[data-upgrade-item]'),status=root.querySelector('[data-upgrade-status]');
  async function api(path,options={}){
   const response=await fetch(basePath+path,{credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json',...(options.body?{'Content-Type':'application/json'}:{})},...options});
   const data=await response.json().catch(()=>null);
   if(!response.ok||!data||data.ok!==true)throw Error(data?.error||(response.status===401||response.redirected?'Your session expired. Sign in again.':'My Upgrades request failed ('+response.status+').'));
   return data;
  }
  function say(text,error=false){message=text;status.textContent=text;status.classList.toggle('is-error',error);}
  function renderCounts(){
   const s=summary||{};
   totals.innerHTML=[['Ready now','ready'],['Outstanding total','outstanding'],['Successful upgrades','upgraded'],['Not interested / resolved','declined']].map(([label,key])=>'<div><small>'+label+'</small><strong>'+ (summary?count(s[key]):'—')+'</strong></div>').join('');
   nav.innerHTML=queues.map(([key,label,field])=>'<button type="button" data-upgrade-queue="'+key+'" aria-pressed="'+(queue===key)+'" '+(busy||loading?'disabled':'')+'>'+label+' · '+(summary?count(s[field]):'—')+'</button>').join('');
  }
  function acceptSummary(value){if(!value||typeof value.today!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value.today))throw Error('Upgrade counts unavailable.');summary=value;onSummary(value);renderCounts();}
  async function refreshSummary(){
   const serial=++summaryEpoch;
   try{const data=await api('/api/tk2m/my-upgrades/summary');if(serial===summaryEpoch&&!busy)acceptSummary(data.summary);}
   catch(error){if(serial===summaryEpoch&&!summary)onSummary(null);}
  }
  function confirmDiscard(){return !dirty||window.confirm('Discard this unsaved customer response?');}
  function disableActions(value){root.querySelectorAll('[data-upgrade-item] button,[data-upgrade-item] select,[data-upgrade-item] input,[data-upgrade-item] textarea,[data-upgrade-close],[data-upgrade-queue]').forEach(n=>n.disabled=value);renderCounts();}
  function renderItem(){
   if(!item){area.innerHTML='<div class="my-upgrades-empty"><strong>No other customers in this view.</strong><p>Open another queue to revisit retries or scheduled follow-ups. Outstanding work stays in the CRM until resolved.</p><button type="button" data-upgrade-reload class="my-upgrade-secondary">Refresh queue</button></div>';return;}
   if(item.review){area.innerHTML='<div class="my-upgrades-empty"><strong>Management review required</strong><p>This allocation has changed or the current contract evidence is no longer valid. Customer details and editing are withheld. It remains outstanding.</p><button type="button" data-upgrade-skip class="my-upgrade-secondary">Next customer</button></div>';return;}
   const phone=String(item.cell_number||''),dial=phone.replace(/[^+0-9]/g,''),canDial=/^\+?\d{7,15}$/.test(dial);
   const contact=String(item.contact_phone||''),contactDial=contact.replace(/[^+0-9]/g,''),canContact=/^\+?\d{7,15}$/.test(contactDial);
   const lineUrl=basePath+(item.canEditLine?'/backoffice/clients/'+num(item.client_id)+'/edit':'/customers/'+num(item.client_id)+'/propose-change');
   const update='<a class="my-upgrade-secondary" href="'+esc(lineUrl)+'" target="_blank" rel="noopener">'+(item.canEditLine?'Edit customer line':'Request an update')+' ↗</a>';
   const history=item.reviewTaskId?'<p class="my-upgrade-last"><a href="'+esc(basePath)+'/tasks/'+num(item.reviewTaskId)+'" target="_blank" rel="noopener">Owner request #'+num(item.reviewTaskId)+' ↗</a> · '+esc(item.awaitingOwner?'Waiting for review. Calls paused.':'Task '+item.reviewStatus+'. Check the decision before calling.')+'</p>':'';
   area.innerHTML='<article class="my-upgrade-customer"><div class="my-upgrade-customer-top"><div><small>Worklist #'+num(item.worklist_id)+' · '+esc(labels[item.status]||item.status)+'</small><h3 tabindex="-1" data-upgrade-customer-name>'+esc(item.client_name||'Customer record')+'</h3></div><button type="button" class="my-upgrade-secondary" data-upgrade-customer>Open customer record</button></div><div class="my-upgrade-facts"><div><small>Cellphone</small><strong>'+esc(phone||'Not recorded')+'</strong>'+(canDial?'<a href="tel:'+esc(dial)+'">Call cellphone</a>':'')+'</div><div><small>Account / package</small><strong>'+esc(item.account_number||'Not recorded')+'</strong><span>'+esc(item.package_name||'')+' '+esc(item.handset||'')+'</span></div><div><small>Upgrade due</small><strong>'+esc(item.due||'Not recorded')+'</strong></div>'+(item.contact_name||contact?'<div><small>Recorded account contact</small><strong>'+esc(item.contact_name||'Not confirmed')+'</strong><span>'+esc(contact)+'</span>'+(canContact?'<a href="tel:'+esc(contactDial)+'">Call contact</a>':'')+'</div>':'')+'</div>'+(item.last_note?'<p class="my-upgrade-last">Previous response: '+esc(item.last_note)+'</p>':'')+history+(item.follow_day&&!item.awaitingOwner?'<p class="my-upgrade-last">Scheduled follow-up / retry: '+esc(item.follow_day)+'</p>':'')+(item.awaitingOwner?'<button type="button" data-upgrade-skip class="my-upgrade-secondary">Next customer</button></article>':
    '<div class="my-upgrade-actions">'+update+'</div><form data-upgrade-form><label>Customer response or line action<select name="outcome" required><option value="">Choose an outcome or action</option><optgroup label="Customer response"><option value="contacted">Contacted — retry later</option><option value="no_answer">No answer — retry later</option><option value="follow_up">Follow-up required</option><option value="declined">Not interested — resolve this opportunity</option><option value="upgraded">Successfully upgraded</option></optgroup>'+
    '<optgroup label="Line actions"><option value="request_cancel">Report a cancelled line</option><option value="request_transfer">Request transfer to another customer</option><option value="request_delete">Request deletion from owner</option></optgroup></select></label>'+
    '<p data-review-help hidden></p><label data-destination hidden>Proposed customer name or CRM reference<input name="destination" maxlength="160"></label>'+
    '<label><span data-note-label>Notes</span><textarea name="note" required maxlength="2000" rows="3" placeholder="What happened?"></textarea></label><div data-upgrade-follow hidden><label>Next follow-up / retry date<input type="date" name="follow_up_date" min="'+esc(summary.today)+'"></label><small data-upgrade-follow-help>Leave blank to retry tomorrow.</small></div><div class="my-upgrade-facts" data-upgrade-contract hidden><label>Actual completed upgrade date<input type="date" name="actual_upgrade_date" max="'+esc(summary.today)+'"></label><label>Confirmed contract term<select name="term_months"><option value="">Choose term</option><option value="24">24 months</option><option value="36">36 months</option></select></label></div><div class="my-upgrade-actions"><button type="submit" data-upgrade-save class="my-upgrade-primary">Save &amp; Next Customer</button><button type="button" data-upgrade-skip class="my-upgrade-secondary">Skip for now</button></div></form></article>');
   if(item.awaitingOwner)return;
   const form=area.querySelector('form'),select=form.elements.outcome;
   function fields(){
    const selected=select.value,needsDate=['contacted','no_answer','follow_up'].includes(selected),success=selected==='upgraded';
    const review=selected.startsWith('request_'),transfer=selected==='request_transfer';
    form.querySelector('[data-destination]').hidden=!transfer;
    form.elements.destination.disabled=!transfer;
    form.elements.destination.required=transfer;
    const help=form.querySelector('[data-review-help]');
    help.hidden=!review;
    help.textContent=selected==='request_delete'?'Only the owner can consider deletion. This request keeps the line and its history intact.':'The owner will verify this request. No customer details or assignments change now.';
    if(review)help.textContent+=' Calls pause while the request is open.';
    form.querySelector('[data-note-label]').textContent=review?'Reason for request':'Notes';
    form.elements.note.placeholder=review?'Explain what needs to change and why.':'What happened?';
    form.querySelector('[data-upgrade-save]').textContent=review?'Send to owner & next customer':'Save & Next Customer';
    form.querySelector('[data-upgrade-follow]').hidden=!needsDate;form.elements.follow_up_date.disabled=!needsDate;form.elements.follow_up_date.required=selected==='follow_up';
    form.querySelector('[data-upgrade-follow-help]').textContent=selected==='follow_up'?'Choose the date the customer should be contacted.':'Leave blank to retry tomorrow.';
    form.querySelector('[data-upgrade-contract]').hidden=!success;
    for(const key of ['actual_upgrade_date','term_months']){form.elements[key].disabled=!success;form.elements[key].required=success;}
   }
   select.addEventListener('change',fields);form.addEventListener('input',()=>dirty=true);form.addEventListener('change',()=>dirty=true);fields();
   form.addEventListener('submit',async event=>{
    event.preventDefault();if(busy||loading||!form.reportValidity())return;
    busy=true;const savedId=item.id,savedList=item.worklist_id,revision=item.revision;
    const values=Object.fromEntries(new FormData(form));values.worklist_csrf=csrf;values.revision=revision;
    disableActions(true);say(values.outcome.startsWith('request_')?'Sending request to the owner…':'Saving response to the CRM…');
    try{
     const saved=await api('/api/tk2m/my-upgrades/'+num(savedList)+'/'+num(savedId)+'/outcome',{method:'POST',body:JSON.stringify(values)});
     const receipt=saved.result?.requestTaskId?'Request #'+num(saved.result.requestTaskId)+' sent to the owner. Track it under With owner.':'Response saved in the CRM.';
     dirty=false;item=null;area.innerHTML='';busy=false;say(receipt);
     try{onSaved();window.parent!==window&&window.parent.postMessage({type:'talk2me:upgrade-outcome-saved'},location.origin);}catch(_){}
     await load({after:savedId},{saved:receipt});
    }catch(error){busy=false;disableActions(false);fields();say(error.message+' Your response has not been confirmed. Refresh before retrying if the connection was interrupted.',true);}
   });
  }
  async function load(selection={},options={}){
   if(busy)return;
   const serial=++epoch;summaryEpoch++;loading=true;lastSelection=selection;renderCounts();
   if(!options.saved)say('Loading your upgrade queue…');
   try{
    const query=new URLSearchParams({queue});
    for(const key of ['item','after','worklist'])if(num(selection[key]))query.set(key,String(num(selection[key])));
    const data=await api('/api/tk2m/my-upgrades?'+query);
    if(serial!==epoch)return;
    acceptSummary(data.summary);csrf=data.csrf;item=data.item;dirty=false;renderItem();
    say(options.saved||'');
    area.querySelector('[data-upgrade-customer-name]')?.focus({preventScroll:true});
   }catch(error){if(serial!==epoch)return;item=null;dirty=false;area.innerHTML='<button type="button" data-upgrade-reload class="my-upgrade-secondary">Retry loading</button>';say((options.saved?options.saved+' Could not load the next customer: ':'')+error.message,true);}
   finally{if(serial===epoch){loading=false;const close=root.querySelector('[data-upgrade-close]');if(close)close.disabled=busy;renderCounts();}}
  }
  root.addEventListener('click',event=>{
   const button=event.target.closest('button');if(!button||busy||loading)return;
   if(button.hasAttribute('data-upgrade-queue')){if(!confirmDiscard())return;queue=button.dataset.upgradeQueue;load();return;}
   if(button.hasAttribute('data-upgrade-skip')){if(!confirmDiscard())return;load({after:item?.id});return;}
   if(button.hasAttribute('data-upgrade-reload')){if(!confirmDiscard())return;load(lastSelection);return;}
   if(button.hasAttribute('data-upgrade-close')){if(!confirmDiscard())return;dirty=false;onClose?.();return;}
   if(button.hasAttribute('data-upgrade-customer')&&item&&!item.review){const path=basePath+'/customers/'+num(item.client_id)+'/360';if(openCustomer)openCustomer(path,item);else if(confirmDiscard())location.assign(path);}
  });
  const controller={refreshSummary,open(selection={}){if(busy||loading||!confirmDiscard())return false;root.hidden=false;queue=selection.item?'all':'ready';load(selection);return true;},getSummary:()=>summary};
  root.myUpgradesController=controller;renderCounts();return controller;
 }
 window.Talk2MeMyUpgrades={mount};
 function boot(){for(const root of document.querySelectorAll('[data-my-upgrades-auto]')){const c=mount(root,{basePath:root.dataset.basePath||''});c.open({item:root.dataset.item,worklist:root.dataset.worklist});}}
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot();
})();
