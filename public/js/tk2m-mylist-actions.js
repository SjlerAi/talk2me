(() => {
 'use strict';
 // My List actions: the single place to act on communications from the
 // priority screen (My List, morning and 16:30 reviews). Replaces the retired
 // red "Communications" pop-up with the same server actions and safeguards:
 // Received, Done (incl. confirmed Done on behalf), inline Reply, Open CRM
 // worklist, Hide from my view (team) and Clear (legacy chat).
 if(location.hostname!=='crm.tk2m.co.za'||window.top!==window||window.Talk2MeMyListActions)return;
 const cfgEl=document.getElementById('talk2me-os-config');
 if(!cfgEl)return;
 const cfg=JSON.parse(cfgEl.textContent||'{}'),base=String(cfg.basePath||'');
 // The Work launcher is labelled Communications and now opens My List.
 function labelLauncher(){
   document.querySelectorAll('[data-os-app="work"]').forEach(button=>{
     if(button.getAttribute('aria-label')!=='Communications')button.setAttribute('aria-label','Communications');
     if(button.getAttribute('title')!=='Communications')button.setAttribute('title','Communications');
     button.querySelectorAll('strong').forEach(child=>{if(child.textContent!=='Communications')child.textContent='Communications';});
   });
 }
 labelLauncher();
 const launcherBar=document.querySelector('.t2m-os-launcher');
 if(launcherBar&&typeof MutationObserver!=='undefined')new MutationObserver(labelLauncher).observe(launcherBar,{childList:true,subtree:true});

 const node=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=String(text);return n;};
 async function api(path,opts={}){
   const res=await fetch(base+path,{credentials:'same-origin',cache:'no-store',
     headers:{Accept:'application/json',...(opts.body&&!(opts.body instanceof FormData)?{'Content-Type':'application/json'}:{})},...opts});
   const payload=await res.json().catch(()=>({}));
   if(!res.ok||payload.ok===false)throw Error(payload.error||'Could not update communication ('+res.status+')');
   return payload;
 }
 function trackOpen(){
   fetch(base+'/api/usage/events',{method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},
     body:JSON.stringify({event_type:'ui_action',screen_key:'communications-inbox',module_name:'communications',route_path:'/workspace',action:'open_inbox'})}).catch(()=>{});
 }
 const label=r=>r.direction==='team'?r.sender+' → '+r.recipient:r.direction==='sent'?'To '+r.recipient:'From '+r.sender;

 function mount(host,options={}){
   let busy=false,loading=false,disposed=false,refreshTimer=null;
   let activeView=options.view==='outstanding'?'outstanding':'today';
   const activeScope=options.scope==='mine'?'mine':options.scope==='team'?'team':(cfg.isManagement?'team':'mine');
   let pendingFocus=Number(options.focusTaskId||0);
   const onClose=typeof options.onWorklist==='function'?options.onWorklist:()=>{};
   host.replaceChildren();
   host.classList.add('tk2m-mylist');
   const tabs=node('nav','tk2m-mylist-views');tabs.setAttribute('aria-label','Communication timeframe');
   const tab=(view,text)=>{const b=node('button','',text);b.type='button';b.dataset.tk2mMylistView=view;b.addEventListener('click',()=>{
     if(busy)return;if(hasOpenReply()){notice('Send or cancel the open reply before changing views.');return;}
     setView(view);void load();});return b;};
   tabs.append(tab('today','Today'),tab('outstanding','Outstanding Work'));
   const status=node('div','tk2m-mylist-status');status.setAttribute('aria-live','polite');
   const list=node('div','tk2m-mylist-list');list.setAttribute('data-tk2m-mylist-list','');
   const foot=node('p','tk2m-mylist-foot','Today: communications sent or received today. Outstanding: unfinished instructions from previous days, since 17 Nov 2026. Older records remain in the CRM audit.');
   host.append(tabs,status,list,foot);
   // Confirmations and errors stay readable for a few seconds; refreshes
   // (including the one each action triggers) do not overwrite them.
   let noticeUntil=0;
   const notice=text=>{status.textContent=text;noticeUntil=Date.now()+5000;};
   const hasOpenReply=()=>Boolean(list.querySelector('.tk2m-mylist-reply-form:not([hidden])'));
   function setView(view){
     activeView=view==='outstanding'?'outstanding':'today';
     tabs.querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tk2mMylistView===activeView)));
   }
   setView(activeView);

   function entry(item){
     const wrap=node('article','tk2m-mylist-entry');
     wrap.dataset.communicationId=String(item.id);wrap.dataset.communicationKind=item.kind;
     const header=node('div','tk2m-mylist-entry-head');
     const date=new Date(item.createdAt);
     header.append(node('strong','',label(item)),node('small','',!Number.isNaN(date.getTime())?date.toLocaleString('en-ZA',{dateStyle:'short',timeStyle:'short'}):''));
     wrap.append(header,node('p','tk2m-mylist-message',item.text||item.subject||'Communication'));
     const strip=node('div','tk2m-mylist-strip');
     const state=item.status==='completed'?'Completed'
       :item.kind==='legacy_chat'?(item.direction==='sent'?'Sent':'Received')
       :(item.direction==='team'||item.direction==='sent')?(item.acknowledged?'Received by '+item.recipient:'Waiting for '+item.recipient)
       :(item.acknowledged?'Received — outstanding':'Not yet acknowledged');
     strip.append(node('small','',state));
     const actions=node('div','tk2m-mylist-entry-actions');
     if(item.kind==='task'){
       if(item.worklistTask)actions.append(actionButton('Open CRM worklist','open-worklist',item));
       if(item.direction==='received'){
         if(item.status!=='completed'&&!item.acknowledged)actions.append(actionButton('Received','receipt',item));
         if(item.canComplete)actions.append(actionButton('Done','complete',item));
         actions.append(actionButton('Reply','reply',item));
       }else if(item.direction==='sent'){
         actions.append(actionButton('Reply','reply',item));
       }else if(item.direction==='team'){
         actions.append(actionButton('Reply','reply',item));
         if(item.canComplete)actions.append(actionButton('Done','complete',item));
         if(item.status!=='completed')actions.append(actionButton('Hide from my view','hide-team',item));
       }
     }else{
       actions.append(actionButton('Reply','legacy',item));
       actions.append(actionButton('Clear','clear',item));
     }
     strip.append(actions);wrap.append(strip);
     const form=node('form','tk2m-mylist-reply-form');form.hidden=true;form.dataset.replyId=String(item.id);
     const message=node('textarea');message.rows=2;message.maxLength=4000;message.placeholder='Type your reply…';message.setAttribute('aria-label','Reply');
     const controls=node('div','tk2m-mylist-reply-actions');
     const send=node('button','tk2m-mylist-submit','Send reply');send.type='submit';
     const cancel=node('button','tk2m-mylist-cancel','Cancel');cancel.type='button';
     cancel.addEventListener('click',()=>{if(busy)return;form.hidden=true;message.value='';void load();});
     controls.append(cancel,send);form.append(message,controls);
     form.addEventListener('submit',event=>{event.preventDefault();void replyTask(item,message.value,form);});
     wrap.append(form);
     return wrap;
   }
   function actionButton(text,type,item){
     const button=node('button','tk2m-mylist-action tk2m-mylist-'+type,text);
     button.type='button';button.addEventListener('click',()=>{void act(type,item,button);});
     return button;
   }
   function openWorklist(item){
     if(item.direction==='received'&&window.Talk2MeMyDayUpgrades?.open){if(window.Talk2MeMyDayUpgrades.open({worklist:item.worklistId}))onClose();}
     else window.location.assign(base+'/upgrade-worklists/task/'+Number(item.id));
   }
   async function replyTask(item,message,form){
     if(busy)return;
     const body=String(message||'').trim();
     if(!body){notice('Type a reply first.');return;}
     busy=true;
     try{
       if(item.kind==='legacy_chat')await api('/api/uat/chat/messages',{method:'POST',body:JSON.stringify({conversation:item.conversation,body})});
       else{const payload=new FormData();payload.set('comment',body);await api('/api/uat/tasks/'+item.id+'/comments',{method:'POST',body:payload});}
       form.hidden=true;form.reset();notice('Reply sent');
       busy=false;await load();
       window.dispatchEvent(new Event('workspace:refresh'));
     }catch(error){notice(error.message);}
     finally{busy=false;}
   }
   async function act(type,item,button){
     if(busy)return;
     if(type==='open-worklist'){
       // A scheduled review stays on top until it is acknowledged.
       if(options.reviewMode){notice('Finish this review first (Received — continue), then open the worklist from My List.');return;}
       openWorklist(item);return;
     }
     if(type==='legacy'||type==='reply'){
       const form=button.closest('.tk2m-mylist-entry')?.querySelector('.tk2m-mylist-reply-form');
       if(form){form.hidden=false;form.querySelector('textarea')?.focus();}
       return;
     }
     if(type==='complete'&&item.completeOnBehalf&&!window.confirm(
       'Mark "'+String(item.subject||'this instruction')+'" Done on behalf of '+String(item.recipient||'the employee')+
       '? This records you as completing it and notifies the sender.'))return;
     busy=true;button.disabled=true;
     try{
       if(type==='hide-team'){
         await api('/api/tk2m/communications/hide-team',{method:'POST',body:JSON.stringify({kind:'task',id:item.id})});
         notice('Hidden from your Team view; still outstanding for the staff involved');
       }else if(type==='clear'){
         await api('/api/tk2m/communications/clear',{method:'POST',body:JSON.stringify({kind:'legacy_chat',id:item.id})});
         notice('Cleared from your list; history retained');
       }else if(type==='receipt'){
         await api('/api/staff-attention/ack',{method:'POST',body:JSON.stringify({kind:'task',id:item.id,method:'dismiss'})});
         notice('Received and recorded');
       }else if(type==='complete'){
         await api('/api/uat/tasks/'+item.id+'/status',{method:'POST',body:JSON.stringify({status:'completed',
           completion_note:item.completeOnBehalf?'Management confirmed completion on behalf in My List':'Completed via My List'})});
         notice('Completed and recorded');
       }
       busy=false;await load();
       window.dispatchEvent(new Event('workspace:refresh'));
     }catch(error){notice(error.message);}
     finally{busy=false;button.disabled=false;}
   }
   async function load(){
     if(disposed||loading||hasOpenReply())return;
     loading=true;
     try{
       const data=await api('/api/tk2m/communications/myday'+(activeScope==='team'?'?scope=team':''));
       // A draft may have opened while the request was in flight. Never replace it.
       if(disposed||hasOpenReply())return;
       const focus=pendingFocus;pendingFocus=0;
       if(focus){
         const inToday=(data.today||[]).find(i=>i.kind==='task'&&Number(i.id)===focus);
         const found=inToday||(data.outstanding||[]).find(i=>i.kind==='task'&&Number(i.id)===focus);
         if(found?.worklistTask&&found.direction==='received'){openWorklist(found);return;}
         if(found)setView(inToday?'today':'outstanding');
       }
       const items=Array.isArray(data[activeView])?data[activeView]:[];
       list.replaceChildren();
       for(const item of items)list.appendChild(entry(item));
       if(!items.length)list.append(node('div','tk2m-mylist-empty','Nothing outstanding. You are up to date.'));
       const count=activeView==='today'?(data.counts?.today??items.length):(data.counts?.outstanding??items.length);
       if(!busy&&Date.now()>noticeUntil)status.textContent=String(count)+(activeView==='today'?' communications today':' outstanding from previous days');
       if(focus){const el=list.querySelector('[data-communication-kind="task"][data-communication-id="'+focus+'"]');if(el){el.classList.add('is-focused');el.scrollIntoView({block:'nearest'});}}
     }catch(error){notice('Could not load communications: '+error.message);}
     finally{loading=false;}
   }
   function focus(taskId,view){
     if(hasOpenReply()){notice('Finish your open reply or cancel it.');return;}
     pendingFocus=Number(taskId||0);if(view)setView(view);void load();
   }
   const onVisible=()=>{if(!document.hidden)void load();};
   const onRefresh=()=>{void load();};
   document.addEventListener('visibilitychange',onVisible);
   window.addEventListener('workspace:refresh',onRefresh);
   refreshTimer=window.setInterval(()=>{if(!document.hidden&&!busy)void load();},20000);
   trackOpen();
   status.textContent='Loading communications…';
   void load();
   return {
     refresh:()=>load(),focus,hasOpenReply,
     blockClose(){if(hasOpenReply()){notice('Send or cancel the open reply before closing.');list.querySelector('.tk2m-mylist-reply-form:not([hidden]) textarea')?.focus();return true;}return busy;},
     dispose(){disposed=true;window.clearInterval(refreshTimer);document.removeEventListener('visibilitychange',onVisible);window.removeEventListener('workspace:refresh',onRefresh);}
   };
 }
 window.Talk2MeMyListActions={mount};
})();
