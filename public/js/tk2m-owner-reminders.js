(() => {
 'use strict';
 const root=document.getElementById('tk2m-owner-reminders');if(!root)return;
 const q=id=>root.querySelector('#'+id),el=(tag,value)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=String(value);return n;};
 const people=q('reminder-people'),all=q('reminder-all'),send=q('reminder-send'),kind=q('reminder-kind'),feedback=q('reminder-feedback'),history=q('reminder-history');
 let csrf=root.dataset.csrf,loading=false,sending=false,uncertain=null;
 const selections=()=>[...people.querySelectorAll('input[type=checkbox]')];
 function sync(){const boxes=selections(),checked=boxes.filter(b=>b.checked);all.checked=boxes.length>0&&checked.length===boxes.length;all.indeterminate=checked.length>0&&checked.length<boxes.length;send.disabled=sending||!checked.length;all.disabled=sending||!boxes.length;kind.disabled=sending;for(const b of boxes)b.disabled=sending;}
 function status(msg,error=false){feedback.textContent=msg;feedback.classList.toggle('error',error);}
 async function request(body){
  const response=await fetch(root.dataset.endpoint,{method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json',...(body?{'Content-Type':'application/json','X-TK2M-Priority-CSRF':csrf}: {})},...(body?{body:JSON.stringify(body)}:{})});
  const data=await response.json().catch(()=>({}));if(!response.ok||data.ok===false)throw Error(data.error||'Reminder service unavailable ('+response.status+')');if(data.csrf)csrf=data.csrf;return data;
 }
 async function load(){
  if(loading||sending)return;loading=true;
  try{
   const data=await request(),checked=new Set(selections().filter(b=>b.checked).map(b=>b.value));
   people.replaceChildren();for(const p of data.recipients){
    const label=el('label'),box=el('input');box.type='checkbox';box.value=String(p.id);box.checked=checked.has(box.value);box.addEventListener('change',sync);label.append(box,el('span',p.name+' ('+p.role+')'));people.append(label);
   }
   if(!data.recipients.length)people.append(el('p','No active staff available.'));
   history.replaceChildren();
   for(const h of data.history){
    const tr=el('tr');for(const v of [h.requestedAt,h.name,h.kind==='morning'?'Morning start-up':'16:30 follow-up',h.sender])tr.append(el('td',v));
    const evidence=el('td');evidence.append(el('strong',h.dismissed?'Acknowledged':h.covered?'Covered by combined review':h.superseded?'Superseded by a later acknowledged review':h.expired?'Expired — no acknowledgement recorded':h.displayed?'Displayed — not acknowledged':'Requested — no display observed'),el('div',h.displayed+' browser display(s), '+h.dismissed+' browser acknowledgement(s)'));
    if(h.lastDisplayed)evidence.append(el('div','Last displayed: '+h.lastDisplayed));if(h.lastDismissed)evidence.append(el('div','Last acknowledged: '+h.lastDismissed));tr.append(evidence);history.append(tr);
   }
   if(!data.history.length){const tr=el('tr'),td=el('td','No manual reminders sent.');td.colSpan=5;tr.append(td);history.append(tr);}
  }catch(e){status(e.message,true);}finally{loading=false;sync();}
 }
 all.addEventListener('change',()=>{for(const b of selections())b.checked=all.checked;sync();});
 q('reminder-refresh').addEventListener('click',()=>void load());
 send.addEventListener('click',async()=>{
  const ids=selections().filter(b=>b.checked).map(b=>Number(b.value)).sort((a,b)=>a-b);
  if(sending||!ids.length)return;
  const signature=kind.value+':'+ids.join(',');
  const operationId=uncertain?.signature===signature?uncertain.operationId:crypto.randomUUID();
  uncertain={signature,operationId};sending=true;sync();status('Sending…');
  try{
   const result=await request({kind:kind.value,staffIds:ids,operationId});uncertain=null;
   status(result.requested+' live reminder(s) '+(result.replayed?'already requested by this send attempt.':'requested.')+' See delivery evidence below.');
   if(window.parent!==window)window.parent.Talk2MeCommunications?.refreshBrief?.();else window.Talk2MeCommunications?.refreshBrief?.();
  }catch(e){status(e.message+' Retry the same selection to check or complete this send without duplicating it.',true);}
  finally{sending=false;sync();void load();}
 });
 void load();setInterval(()=>{if(document.visibilityState==='visible')void load();},15000);
})();
