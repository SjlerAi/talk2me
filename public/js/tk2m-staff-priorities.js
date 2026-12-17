(() => {
 'use strict';
 if(location.hostname!=='crm.tk2m.co.za'||window.top!==window||window.Talk2MePriorities)return;
 const config=document.getElementById('talk2me-os-config');
 if(!config)return;
 const cfg=JSON.parse(config.textContent||'{}'),base=String(cfg.basePath||''),staffId=Number(cfg.user?.id);
 if(!staffId)return;
 const el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=String(text);return node;};
 const button=(text,cls,click)=>{const b=el('button',cls,text);b.type='button';b.addEventListener('click',click);return b;};
 const statusLabel={open:'Outstanding',awaiting_acceptance:'Completion submitted — awaiting acceptance',needs_review:'Management review required',completed:'Completed',cancelled:'Cancelled'};
 const kindLabel={manual:'Own priority',task:'CRM instruction',upgrade:'Upgrade worklist',reminder:'Calendar reminder',followup:'Customer follow-up',callback:'Callback',inquiry:'Inquiry follow-up'};
 let csrf=null,loading=null,latest=null;
 const mounted=new Set();
 async function request(path,body){
  const response=await fetch(base+'/api/tk2m/priorities'+path,{method:body===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',headers:{Accept:'application/json',...(body===undefined?{}:{'Content-Type':'application/json','X-TK2M-Priority-CSRF':csrf||''})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const value=await response.json().catch(()=>({}));
  if(!response.ok||value.ok===false)throw Error(value.error||'Priority service unavailable ('+response.status+')');
  if(value.csrf)csrf=value.csrf;
  return value;
 }
 async function data(refresh=false){
  if(!refresh&&latest&&csrf)return latest;
  if(loading)return loading;
  loading=request('').then(v=>{latest=v;return v;}).finally(()=>{loading=null;});
  return loading;
 }
 function notify(){for(const fn of mounted)fn();document.dispatchEvent(new CustomEvent('tk2m-priorities-updated'));}
 function banner(node,message,error=false){node.textContent=message||'';node.classList.toggle('tk2m-prio-error',Boolean(error));node.hidden=!message;}
 function fmt(s){return s?.replace('T',' ').slice(0,19)||'Not recorded';}
 // Browser observations, not proof of reading or attention. Send only after
 // the element has rendered visibly; count foreground time, not time hidden.
 function observer(context,root,manual=null,onSuperseded=null){
  const path=manual?'/owner-reminders/observe':'/observe';
  const identity=manual?{requestId:manual.id,clientId:manual.clientId}:{};
  let viewId=null,queue=Promise.resolve(),closed=false,activeAt=null,visibleMs=0,started=false,disposed=false;
  const recorded=new Set();
  const active=()=>!disposed&&!closed&&root.isConnected&&!root.hidden&&root.getClientRects().length>0&&document.visibilityState==='visible'&&document.hasFocus();
  function update(){const now=performance.now();if(active()){if(activeAt===null)activeAt=now;}else if(activeAt!==null){visibleMs+=Math.max(0,now-activeAt);activeAt=null;}}
  function duration(){update();return Math.floor(visibleMs+(activeAt===null?0:Math.max(0,performance.now()-activeAt)));}
  function dispose(){if(disposed)return;update();disposed=true;document.removeEventListener('visibilitychange',changed);window.removeEventListener('focus',changed);window.removeEventListener('blur',changed);}
  function changed(){update();if(!started&&!closed&&active())start();}
  function start(){
   if(started||disposed||closed||!active())return;
   started=true;update();
   queue=queue.catch(()=>{}).then(async()=>{await data();const r=await request(path,{event:'displayed',context,...identity});if(r.closed){closed=true;dispose();onSuperseded?.();return;}viewId=r.viewId;}).catch(error=>{started=false;viewId=null;throw error;});
   queue.catch(()=>{});
  }
  function record(event,priorityId,destination){
   if(closed||disposed)return Promise.resolve(false);
   if(!started&&active())start();
   const key=event+':'+(priorityId||0);if(recorded.has(key))return queue;recorded.add(key);
   const elapsedMs=duration();
   queue=queue.catch(()=>{}).then(async()=>{
    if(closed)return event==='dismissed';
    if(!viewId){recorded.delete(key);return false;}
    const result=await request(path,{event,context,viewId,priorityId,destination,elapsedMs,...identity});return event!=='dismissed'||context==='my_day'||Boolean(result.acknowledged);
   }).catch(error=>{recorded.delete(key);throw error;});
   queue.catch(()=>{});
   return queue;
  }
  async function close(destination){
   if(closed||disposed)return true;
   const ok=await record('dismissed',undefined,destination);
   if(ok){closed=true;dispose();}return ok;
  }
  document.addEventListener('visibilitychange',changed);window.addEventListener('focus',changed);window.addEventListener('blur',changed);
  requestAnimationFrame(()=>requestAnimationFrame(changed));
  return {record,close,dispose,update};
 }
 function openOriginal(item){
  if(!item.path||!/^\/(?:tasks\/[1-9]\d*|my-upgrades|calendar\/items\/[1-9]\d*|os\/productivity\/(?:follow-up|callback)\/[1-9]\d*|queries\/[1-9]\d*)(?:\?.*)?$/.test(item.path))return;
  if(item.kind==='upgrade'&&window.Talk2MeMyDayUpgrades?.open){window.Talk2MeMyDayUpgrades.open({worklist:item.sourceId});return;}
  const options={id:'priority-source:'+item.kind+':'+item.sourceId,title:kindLabel[item.kind]||'Original work',url:base+item.path,width:1000,height:720};
  if(window.Talk2MeOS?.windows?.open)window.Talk2MeOS.windows.open(options);
  else window.open(options.url,'_blank','noopener,noreferrer');
 }
 function itemCard(item,{own=false,observe=null,allowActions=false,onUpdate=null,allowOwnerRetire=false}={}){
  const details=el('details','tk2m-prio-item'),head=el('summary','tk2m-prio-item-head');
  const title=el('strong','',item.rank+'. '+item.title),state=el('span','tk2m-prio-state '+item.status,statusLabel[item.status]||'Review required');
  head.append(title,state);details.append(head);
  const body=el('div','tk2m-prio-item-body');body.append(el('p','tk2m-prio-meta',(kindLabel[item.kind]||'Priority')+' · Planned for '+item.plannedFor));
  if(item.resolvedAt)body.append(el('p','tk2m-prio-meta','Recorded outcome: '+fmt(item.resolvedAt)));
  if(item.outcome)body.append(el('p','tk2m-prio-outcome',item.outcome));
  head.addEventListener('click',()=>{if(!details.open&&own&&observe)void observe.record('item_opened',item.id);});
  if(own&&allowActions&&item.path)body.append(button('Open original work','tk2m-prio-button',()=>openOriginal(item)));
  if(own&&allowActions&&item.kind==='manual'&&item.status==='open'){
   const form=el('form','tk2m-prio-resolve');form.hidden=true;const label=el('label','','Outcome / reason (required)'),note=el('textarea');note.required=true;note.maxLength=1000;note.rows=3;label.append(note);const feedback=el('p','tk2m-prio-feedback');feedback.setAttribute('role','status');feedback.hidden=true;
   const save=el('button','tk2m-prio-button primary','Save outcome');save.type='submit';
   const close=button('Back','tk2m-prio-button',()=>{form.hidden=true;form.reset();banner(feedback,'');});
   const actions=el('div','tk2m-prio-actions');actions.append(close,save);form.append(label,feedback,actions);let outcome=null,busy=false;
   const begin=what=>{outcome=what;form.hidden=false;note.focus();save.textContent=what==='completed'?'Record completion':'Record cancellation';};
   body.append(button('Complete','tk2m-prio-button',()=>begin('completed')),button('Cancel with reason','tk2m-prio-button',()=>begin('cancelled')),form);
   form.addEventListener('submit',async ev=>{ev.preventDefault();if(busy)return;busy=true;save.disabled=true;close.disabled=true;
    try{await data();await request('/resolve',{id:item.id,outcome,note:note.value});form.hidden=true;await data(true);notify();onUpdate?.();}
    catch(error){banner(feedback,error.message,true);}finally{busy=false;save.disabled=false;close.disabled=false;}
   });
  }
  if(item.kind!=='manual'&&item.status==='needs_review')body.append(el('p','tk2m-prio-meta','The original work is no longer available to this staff member. It remains outstanding until management resolves the reference.'));
  if(allowOwnerRetire&&item.kind!=='manual'&&item.status==='needs_review'){
   const form=el('form','tk2m-prio-resolve');form.hidden=true;const label=el('label','','Reason to retire the unavailable planning reference'),note=el('textarea');note.required=true;note.maxLength=900;note.rows=3;label.append(note);const feedback=el('p','tk2m-prio-feedback');feedback.hidden=true;const save=el('button','tk2m-prio-button primary','Confirm retirement');save.type='submit';
   form.append(label,feedback,save,button('Back','tk2m-prio-button',()=>{form.hidden=true;form.reset();}));const open=button('Retire unavailable reference','tk2m-prio-button',()=>{form.hidden=false;note.focus();});body.append(open,form);
   form.addEventListener('submit',async e=>{e.preventDefault();if(save.disabled)return;save.disabled=true;try{await data();await request('/retire-reference',{id:item.id,note:note.value});state.textContent='Cancelled by Owner';state.className='tk2m-prio-state cancelled';form.hidden=true;open.hidden=true;body.append(el('p','tk2m-prio-success','Planning reference retired and audited. Original CRM work was not changed.'));}catch(error){banner(feedback,error.message,true);}finally{save.disabled=false;}});
  }
  details.append(body);return details;
 }
 function groups(summary,{own=false,observe=null,allowActions=false,onUpdate=null,compact=false,allowOwnerRetire=false}={}){
  const wrapper=el('div','tk2m-prio-groups'),scroll=el('div','tk2m-prio-scroll');
  wrapper.append(el('p','tk2m-prio-summary',summary.outstanding+' outstanding · '+summary.due+' due / carried forward · '+summary.completedToday+' completed today'));
  const sections=[['Today — '+summary.day,summary.today],['Older outstanding — carried forward',summary.older],['Tomorrow — '+summary.tomorrow,summary.next],['Future planned',summary.future]];
  for(const [label,list] of sections){const section=el('section','tk2m-prio-group');section.append(el('h4','',label));if(!list.length)section.append(el('p','tk2m-prio-meta',label.startsWith('Tomorrow')?(summary.planDue?'No three-priority submission recorded':'Not submitted yet'):'No priorities recorded.'));else for(const item of list)section.append(itemCard(item,{own,observe,allowActions,onUpdate,allowOwnerRetire}));scroll.append(section);}
  if(compact)scroll.classList.add('compact');
  if(observe)scroll.addEventListener('scroll',()=>{if(scroll.scrollTop>0)void observe.record('list_scrolled');},{passive:true});
  wrapper.append(scroll);
  return wrapper;
 }
 function planForm(host,current,{onSaved,autoOpen=false,forToday=false}={}){
  host.replaceChildren();
  const summary=current.summary,target=forToday?summary.day:summary.tomorrow;
  const saved=forToday?(summary.today||[]):(summary.next||[]);
  const heading=el('h3','',forToday?'Set My Priorities for Today':'Set My Priorities for Tomorrow');host.append(heading);

  if(saved.length){
   host.append(el('p',saved.length===3?'tk2m-prio-success':'tk2m-prio-meta',saved.length===3?'Saved: 3 priorities for '+target+'. Your earlier outstanding priorities remain on the list.':'An existing plan requires review. Saved priorities will not be replaced.'));return;
  }
  if(forToday&&summary.planDue){host.append(el('p','tk2m-prio-meta','Today’s planning period has ended. Set tomorrow’s priorities instead.'));return;}
  const toggle=button('Set my three priorities','tk2m-prio-button primary',()=>{form.hidden=false;toggle.hidden=true;form.querySelector('select')?.focus();});
  const form=el('form','tk2m-prio-plan-form');form.hidden=!autoOpen;toggle.hidden=autoOpen;
  form.append(el('p','tk2m-prio-meta','Choose three different new priorities for '+target+'. Select existing work or enter your own. Do not enter customer contact details, passwords or other private information.'));
  const rows=[];
  for(let i=0;i<3;i++){
   const row=el('div','tk2m-prio-plan-row'),label=el('label','','Priority '+(i+1)),select=el('select');
   select.required=true;select.setAttribute('aria-label','Priority '+(i+1)+' source');
   const empty=el('option','','Choose a priority…');empty.value='';select.append(empty);
   const manual=el('option','','Enter my own priority');manual.value='manual';select.append(manual);
   for(const item of current.candidates){const option=el('option','',item.title+(item.kind==='upgrade'?' · '+item.count+' open lines':'')+' · '+item.date);option.value=item.kind+':'+item.id;select.append(option);}
   label.append(select);row.append(label);
   const own=el('label','','My own priority'),input=el('input');input.type='text';input.maxLength=255;input.placeholder='e.g. Order stock discussed in the meeting';input.setAttribute('aria-label','Own priority '+(i+1));own.append(input);own.hidden=true;row.append(own);
   select.addEventListener('change',()=>{own.hidden=select.value!=='manual';input.required=select.value==='manual';if(!own.hidden)input.focus();});
   form.append(row);rows.push({select,input});
  }
  const feedback=el('p','tk2m-prio-feedback');feedback.setAttribute('role','status');feedback.hidden=true;
  const save=el('button','tk2m-prio-button primary','Save my three priorities');save.type='submit';
  form.append(feedback,save);if(!autoOpen)form.append(button('Cancel editing','tk2m-prio-button',()=>{form.hidden=true;toggle.hidden=false;form.reset();for(const row of rows){row.select.dispatchEvent(new Event('change'));}banner(feedback,'');}));host.append(toggle,form);let busy=false;
  form.addEventListener('submit',async event=>{
   event.preventDefault();if(busy)return;
   const choices=rows.map(({select,input})=>{if(select.value==='manual')return {kind:'manual',title:input.value};const [kind,id]=select.value.split(':');return {kind,id:Number(id)};});
   if(choices.some(c=>!c.kind||(c.kind==='manual'&&!c.title.trim()))){banner(feedback,'Choose all three priorities.',true);return;}
   busy=true;save.disabled=true;
   try{await request('/submit',{plannedFor:target,choices});const refreshed=await data(true);planForm(host,refreshed,{onSaved,autoOpen:false,forToday});notify();onSaved?.(refreshed);}
   catch(error){banner(feedback,error.message,true);}
   finally{busy=false;save.disabled=false;}
  });
 }
 function ownerSummary(summary){
  if(!summary)return null;
  const wrapper=el('section','tk2m-prio-team');
  wrapper.append(el('h4','','My Priorities / accountability'));
  wrapper.append(el('p','tk2m-prio-meta',summary.submitted?'Tomorrow: three priorities submitted':summary.planDue?'Tomorrow: no complete three-priority submission recorded':'Tomorrow: not submitted yet'));
  wrapper.append(groups(summary,{compact:true,allowOwnerRetire:cfg.user.role==='owner'}));
  if(summary.audit){
   const a=summary.audit;
   const last=a.lastDismissal,ms=Number(last?.elapsed_ms||0);
   wrapper.append(el('p','tk2m-prio-meta','Today’s observed interactions: '+a.displayed+' display(s), '+a.opened+' priority detail(s) opened, '+a.scrolled+' list scroll(s), '+a.dismissed+' dismissal(s). '+(last?'Last dismissal: '+fmt(last.recorded_at)+'; reported foreground review '+(ms/1000).toFixed(1)+'s.':'No dismissal observed.')));
   const history=el('details','tk2m-prio-history');history.append(el('summary','','Previous seven calendar days — planning history'));
   for(const day of summary.history||[])history.append(el('p','tk2m-prio-meta',day.day+': '+day.submitted+'/3 planned · '+day.open+' unresolved · '+day.completed+' completed · '+day.cancelled+' cancelled'));
   history.append(el('p','tk2m-prio-meta','A displayed or dismissed reminder does not prove it was read. View the Owner-only Daily Screen Usage audit for individual recorded events.'));
   wrapper.append(history);
  }
  return wrapper;
 }
 function stateText(row){
  if(row.completed_at)return 'Completed'+(row.completed_when?' '+row.completed_when:'');
  if(row.started_at)return 'Action taken – waiting'+(row.started_when?' since '+row.started_when:'');
  if(row.acknowledged_at)return 'Acknowledged'+(row.acknowledged_when?' '+row.acknowledged_when:'');
  return 'Not acknowledged';
 }
 // Important priorities carry a star badge and are always listed first.
 function heading(text,row){
  const h=el('strong','',text);
  if(row.important){const star=el('span','tk2m-prio-star','⭐ Important');h.prepend(star,' ');}
  return h;
 }
 function noteLine(row){
  return row.waiting_note?el('p','tk2m-prio-note','Note: '+row.waiting_note):null;
 }
 function importantFirst(rows){
  return rows.map((r,i)=>[r,i]).sort((a,b)=>(b[0].important?1:0)-(a[0].important?1:0)||a[1]-b[1]).map(x=>x[0]);
 }
 function trackingCard(row,today){
  const box=el('article','tk2m-prio-card'+(row.important?' important':''));
  box.style.cssText='padding:10px;margin:6px 0;border-left:4px solid #ac303a;background:#f3f7fc;color:#163451';
  box.append(heading(row.recipient+' · from '+row.sender,row),el('p','',row.instruction),
   el('p','','Due '+row.due+' · '+stateText(row)+(!row.completed_at&&row.due<today?' · Overdue':'')));
  const note=noteLine(row);if(note)box.append(note);
  if(row.assigned_when)box.append(el('p','tk2m-prio-meta','Sent '+row.assigned_when));
  if(!row.completed_at){
   const feedback=el('p','tk2m-prio-feedback');feedback.hidden=true;
   const toggle=button(row.important?'Remove important':'⭐ Mark important','tk2m-prio-button tk2m-prio-star-toggle',async e=>{
    const b=e.currentTarget;b.disabled=true;
    try{await request('/assigned/important',{id:row.id,important:!row.important});document.dispatchEvent(new Event('tk2m-assignment-change'));}
    catch(err){banner(feedback,err.message,true);b.disabled=false;}
   });
   box.append(toggle,feedback);
  }
  return box;
 }
 // Owner (or delegate): what needs attention first, then one button per staff member.
 function attention(host){
  const section=el('section','tk2m-prio-attention');host.append(section);
  const feedback=el('p','tk2m-prio-feedback');feedback.hidden=true;
  async function render(){
   try{
    const [open,summary]=await Promise.all([request('/assigned?tracking=1'),request('/assigned?tracking=1&summary=1')]);
    const today=open.today,items=open.items;
    const notAck=items.filter(r=>!r.acknowledged_at);
    const overdue=items.filter(r=>r.acknowledged_at&&r.due<today);
    const dueToday=items.filter(r=>r.acknowledged_at&&!r.started_at&&r.due===today);
    const waiting=items.filter(r=>r.started_at).length;
    const important=items.filter(r=>r.important);
    section.replaceChildren(el('h4','','Owner Priorities — needs your attention'),
     el('p','tk2m-prio-meta',important.length+' important · '+notAck.length+' not acknowledged · '+overdue.length+' overdue · '+dueToday.length+' due today · '+waiting+' action taken – waiting · '+items.length+' open'));
    const list=importantFirst([...new Set([...important,...notAck,...overdue,...dueToday])]);
    for(const row of list.slice(0,10))section.append(trackingCard(row,today));
    if(list.length>10)section.append(el('p','tk2m-prio-meta','+'+(list.length-10)+' more — open a staff member below.'));
    if(!list.length)section.append(el('p','tk2m-prio-meta','Nothing needs your attention.'));
    const people=el('div','tk2m-prio-people');
    people.append(el('h4','','Staff members'));
    for(const person of summary.people){
     const label=(person.important?'⭐ ':'')+person.name+' — '+person.open+' open'+(person.notAcknowledged?' · '+person.notAcknowledged+' not acknowledged':'')+(person.overdue?' · '+person.overdue+' overdue':'')+(person.completedToday?' · '+person.completedToday+' done today':'');
     const b=button(label,'tk2m-prio-button tk2m-prio-person'+(person.notAcknowledged||person.overdue?' attention':''),()=>void staffDialog(person));
     people.append(b);
    }
    section.append(people,feedback);
   }catch(err){banner(feedback,err.message,true);section.append(feedback);}
  }
  void render();
  // Staff acknowledge on their own machines, so the Owner view must look again by itself.
  const onChange=()=>{if(section.isConnected)void render();else stop();};
  const timer=setInterval(()=>{if(!section.isConnected)stop();else if(!document.hidden&&!document.querySelector('dialog[open]')&&!section.contains(document.activeElement))void render();},30000);
  function stop(){clearInterval(timer);document.removeEventListener('tk2m-assignment-change',onChange);}
  document.addEventListener('tk2m-assignment-change',onChange);
  return section;
 }
 // Big pop-up with one staff member's Owner Priorities: open first, then completed.
 async function staffDialog(person){
  const dialog=el('dialog','tk2m-prio-staff-dialog');
  const titleId='tk2m-prio-staff-title-'+person.id;dialog.setAttribute('aria-labelledby',titleId);
  const head=el('div','tk2m-prio-assign-head'),h=el('h3','',person.name+' — Owner Priorities');h.id=titleId;head.append(h);
  const body=el('div','tk2m-prio-assign-body'),actions=el('div','tk2m-prio-assign-actions');
  actions.append(button('Close','tk2m-prio-button',()=>dialog.close()));
  dialog.append(head,body,actions);document.body.append(dialog);
  const reload=()=>{if(dialog.isConnected)void load();};
  document.addEventListener('tk2m-assignment-change',reload);
  dialog.addEventListener('close',()=>{document.removeEventListener('tk2m-assignment-change',reload);dialog.remove();});
  body.append(el('p','tk2m-prio-meta','Loading…'));
  dialog.showModal();
  await load();
  async function load(){
  try{
   const [open,done]=await Promise.all([request('/assigned?tracking=1&staffId='+person.id),request('/assigned?tracking=1&history=1&staffId='+person.id)]);
   body.replaceChildren(el('h4','','Open ('+open.items.length+')'));
   for(const row of importantFirst(open.items))body.append(trackingCard(row,open.today));
   if(!open.items.length)body.append(el('p','tk2m-prio-meta','No open Owner Priorities.'));
   body.append(el('h4','','Completed (latest '+done.items.length+')'));
   for(const row of done.items)body.append(trackingCard(row,done.today));
   if(!done.items.length)body.append(el('p','tk2m-prio-meta','None completed yet.'));
  }catch(err){body.replaceChildren(el('p','tk2m-prio-feedback tk2m-prio-error',err.message));}
  }
 }
 // Staff: a new Owner Priority pops up within ~15 seconds and must be acknowledged.
 function startAcknowledgeWatch(){
  if(cfg.priorityPopup===false||String(cfg.user?.role||'').toLowerCase()==='owner')return;
  let dialog=null,list=null,busy=false;
  const shown=new Map();
  function ensure(){
   if(dialog)return;
   dialog=el('dialog','tk2m-prio-ack-dialog');dialog.setAttribute('aria-labelledby','tk2m-prio-ack-title');
   const head=el('div','tk2m-prio-ack-head'),h=el('h3','','New priority from the Owner');h.id='tk2m-prio-ack-title';head.append(h);
   list=el('div','tk2m-prio-assign-body');
   dialog.append(head,list);document.body.append(dialog);
   dialog.addEventListener('cancel',e=>e.preventDefault());
  }
  function add(row){
   if(shown.has(row.id))return;
   const box=el('article','tk2m-prio-card');shown.set(row.id,box);
   box.style.cssText='padding:10px;margin:6px 0;border-left:4px solid #ac303a;background:#f3f7fc;color:#163451';
   const feedback=el('p','tk2m-prio-feedback');feedback.hidden=true;
   const ack=button('Acknowledge','tk2m-prio-button primary',async e=>{
    const b=e.currentTarget;b.disabled=true;
    try{
     await request('/assigned/status',{id:row.id,step:'acknowledge'});
     box.remove();shown.delete(row.id);
     if(!list.querySelector('.tk2m-prio-card'))dialog.close();
     document.dispatchEvent(new Event('tk2m-assignment-change'));
    }catch(err){banner(feedback,err.message,true);b.disabled=false;}
   });
   box.append(heading('Owner Priority — '+row.sender,row),el('p','',row.instruction),el('p','','Due '+row.due),ack,feedback);
   list.append(box);
  }
  async function check(){
   if(busy||document.hidden||document.body.classList.contains('tk2m-brief-active'))return;
   busy=true;
   try{
    const v=await request('/assigned');
    const fresh=v.items.filter(r=>!r.acknowledged_at&&!r.completed_at),ids=new Set(fresh.map(r=>r.id));
    for(const [id,box] of shown)if(!ids.has(id)){box.remove();shown.delete(id);}
    if(dialog?.open&&!list.querySelector('.tk2m-prio-card'))dialog.close();
    if(!fresh.length)return;
    ensure();
    for(const row of fresh)add(row);
    if(!dialog.open&&list.querySelector('.tk2m-prio-card'))dialog.showModal();
   }catch(_){/* Next check retries; the panel and briefs still show the priority. */}
   finally{busy=false;}
  }
  setTimeout(()=>void check(),2000);
  setInterval(()=>void check(),15000);
 }
 function assignments(host,manage=false){
  const section=el('section','tk2m-prio-assigned');
  section.style.cssText='overflow-wrap:anywhere;min-width:0';
  host.append(section);
  const inbox=el('div'),notice=el('p','tk2m-prio-feedback'),controls=el('div');
  notice.setAttribute('role','status');
  section.append(inbox,controls,notice);
  const action=(label,fn)=>button(label,'tk2m-prio-button',async e=>{
   const b=e.currentTarget;b.disabled=true;
   try{await fn();}catch(err){banner(notice,err.message,true);}finally{b.disabled=false;}
  });
  function card(row,today,tracking){
   if(tracking)return trackingCard(row,today);
   const box=el('article','tk2m-prio-card'+(row.important?' important':''));
   box.style.cssText='padding:10px;margin:6px 0;border-left:4px solid #ac303a;background:#f3f7fc;color:#163451';
   box.append(heading('Owner Priority — '+row.sender,row),
    el('p','',row.instruction),el('p','','Due '+row.due+' · '+stateText(row)+(!row.completed_at&&row.due<today?' · Overdue':'')));
   const note=noteLine(row);if(note)box.append(note);
   if(!row.completed_at){
    const step=async(name,extra={})=>{await request('/assigned/status',{id:row.id,step:name,...extra});document.dispatchEvent(new Event('tk2m-assignment-change'));};
    if(!row.acknowledged_at)box.append(action('Acknowledge',()=>step('acknowledge')));
    else{
     if(!row.started_at){
      // Optional short note, e.g. "Phoned client, waiting for reply".
      const form=el('div','tk2m-prio-note-form');form.hidden=true;
      const input=el('textarea');input.maxLength=500;input.rows=2;input.placeholder='Optional note, e.g. phoned client, waiting for reply';
      input.setAttribute('aria-label','Waiting note (optional)');input.style.cssText='width:100%;box-sizing:border-box';
      const open=button('Action taken – waiting','tk2m-prio-button',()=>{form.hidden=false;open.hidden=true;input.focus();});
      form.append(input,action('Save – waiting',()=>step('waiting',input.value.trim()?{note:input.value.trim()}:{})),
       button('Cancel','tk2m-prio-button',()=>{form.hidden=true;open.hidden=false;input.value='';}));
      box.append(open,form);
     }
     box.append(action('Completed',()=>step('done')));
    }
   }
   return box;
  }
  function manager(value){
   // Owner assignment opens as a centred pop-up, so it stays fully visible in a
   // small window or on a phone, and closes as soon as the priority is sent.
   const dialog=el('dialog','tk2m-prio-assign-dialog');
   const titleId='tk2m-prio-assign-title-'+Math.random().toString(36).slice(2,10);
   dialog.setAttribute('aria-labelledby',titleId);
   const form=el('form','tk2m-prio-assign-form');form.hidden=true;
   const head=el('div','tk2m-prio-assign-head'),heading=el('h3','','Assign Priority');heading.id=titleId;head.append(heading);
   const body=el('div','tk2m-prio-assign-body');
   const names=el('fieldset');names.append(el('legend','','Choose staff'));
   const choices=value.staff.map(s=>{
    const label=el('label'),input=el('input');input.type='checkbox';input.value=s.id;
    label.style.display='block';label.append(input,' '+s.full_name);names.append(label);return input;
   });
   const title=el('textarea'),due=el('input');
   title.maxLength=500;title.required=true;title.style.cssText='width:100%;box-sizing:border-box';
   due.type='date';due.min=value.today;due.value=value.today;due.required=true;
   const instruction=el('label','','Instruction'),date=el('label','','Complete by ');
   instruction.append(title);date.append(due);
   const flag=el('label','tk2m-prio-important-choice'),star=el('input');star.type='checkbox';
   flag.append(star,' ⭐ Important — show first');
   const feedback=el('p','tk2m-prio-feedback');feedback.setAttribute('role','alert');feedback.hidden=true;
   body.append(names,instruction,date,flag,feedback);
   let requestId=crypto.randomUUID();
   form.oninput=()=>{requestId=crypto.randomUUID();};
   form.onsubmit=e=>e.preventDefault();
   const send=button('Send priority','tk2m-prio-button primary',async e=>{
    const b=e.currentTarget;if(b.disabled)return;
    banner(feedback,'');
    if(!form.reportValidity())return;
    const recipients=choices.filter(c=>c.checked).map(c=>Number(c.value));
    if(!recipients.length){banner(feedback,'Choose at least one staff member.',true);return;}
    b.disabled=true;
    try{
     await request('/assigned',{requestId,recipients,instruction:title.value,due:due.value,important:star.checked});
     dialog.close();
     banner(notice,'Priority assigned to '+recipients.length+' staff.');
     await track(false);
     document.dispatchEvent(new Event('tk2m-assignment-change'));
    }catch(err){banner(feedback,err.message,true);}
    finally{b.disabled=false;}
   });
   const actions=el('div','tk2m-prio-assign-actions');
   actions.append(send,button('Cancel','tk2m-prio-button',()=>dialog.close()));
   form.append(head,body,actions);dialog.append(form);
   const toggle=action('Assign Priority',()=>{
    if(dialog.open)return;
    form.hidden=false;banner(feedback,'');
    dialog.showModal();
    (choices[0]||title).focus();
   });
   dialog.addEventListener('close',()=>{
    form.reset();due.value=value.today;banner(feedback,'');form.hidden=true;requestId=crypto.randomUUID();
    if(toggle.isConnected)toggle.focus();
   });
   const report=el('div');let shown=null;
   document.addEventListener('tk2m-assignment-change',()=>{if(report.isConnected&&shown!==null)void track(shown);});
   // Staff act on their own machines: keep the shown Outstanding/Completed list current too.
   const reportTimer=setInterval(()=>{
    if(!report.isConnected){clearInterval(reportTimer);return;}
    if(shown!==null&&!document.hidden&&!document.querySelector('dialog[open]')&&!report.contains(document.activeElement))void track(shown);
   },30000);
   async function track(history,before){
    if(!before)shown=Boolean(history);
    const result=await request('/assigned?tracking=1'+(history?'&history=1':'')+(before?'&before='+before:''));
    if(!before)report.replaceChildren(el('h4','',history?'Completed assignments':'Outstanding assignments'));
    report.querySelector('[data-more]')?.remove();
    if(!result.items.length)report.append(el('p','','No assignments.'));
    for(const row of result.items)report.append(card(row,result.today,true));
    if(result.more){const more=action('Show older',()=>track(true,result.items.at(-1).id));more.dataset.more='1';report.append(more);}
   }
   controls.append(toggle,dialog,action('Track priorities',()=>track(false)),action('Completed history',()=>track(true)),report);
  }
  let seq=0;
  async function refresh(){
   const version=++seq;
   try{
    const v=await request('/assigned');
    if(version!==seq)return;
    inbox.replaceChildren(...importantFirst(v.items).map(row=>card(row,v.today,false)));
    if(!v.canAssign)controls.replaceChildren();
    else if(!controls.childElementCount){if(manage)manager(v);attention(controls);}
   }catch(err){banner(notice,err.message,true);}
  }
  const change=()=>{if(section.isConnected)void refresh();else cleanup();};
  const cleanup=()=>{clearInterval(timer);document.removeEventListener('tk2m-assignment-change',change);};
  document.addEventListener('tk2m-assignment-change',change);
  const timer=setInterval(()=>{if(!section.isConnected)cleanup();else if(!document.hidden&&!section.contains(document.activeElement))void refresh();},60000);
  void refresh();
 }
 function mount(root){
  if(!root||root.dataset.priorityMounted==='1')return;root.dataset.priorityMounted='1';root.classList.add('tk2m-prio-panel');
  const header=el('div','tk2m-prio-header');header.append(el('h3','','My Priorities'));
  const refresh=button('Refresh','tk2m-prio-button',()=>{void load(true);document.dispatchEvent(new Event('tk2m-assignment-change'));});header.append(button('View My List','tk2m-prio-button current-list',()=>{
   if(window.Talk2MeCommunications?.openMyList)void window.Talk2MeCommunications.openMyList();
   else banner(feedback,'My List unavailable. Refresh the CRM and try again.',true);
  }),refresh);root.append(header);
  const feedback=el('p','tk2m-prio-feedback','Loading priorities…');feedback.setAttribute('role','status');root.append(feedback);
  const list=el('div'),planner=el('div','tk2m-prio-planner');assignments(root,true);root.append(list,planner);
  if(cfg.user?.role==='owner'){
   const controls=el('div','tk2m-prio-planner');
   controls.append(button('Daily Reminders — send or resend','tk2m-prio-button',()=>{
    const url=base+'/backoffice/daily-reminders?panel=1';
    if(window.Talk2MeOS?.openRoute)window.Talk2MeOS.openRoute(url,'Daily Reminders','!');
    else window.open(url,'_blank','noopener,noreferrer');
   }));root.append(controls);
  }
  let currentObserver=null,busy=false,first=true;
  function editing(){return Boolean(root.querySelector('form:not([hidden])'));}
  async function load(force=false){
   if(!root.isConnected){mounted.delete(refreshListener);clearInterval(timer);currentObserver?.dispose();return;}
   if(busy||(!force&&editing()))return;
   if(force&&editing()&&!first){banner(feedback,'Finish or close the open priority form before refreshing.');return;}
   busy=true;
   try{const value=await data(true);if(!currentObserver)currentObserver=observer('my_day',root);list.replaceChildren(groups(value.summary,{own:true,observe:currentObserver,allowActions:true,compact:true,onUpdate:()=>{list.replaceChildren();void load();}}));planForm(planner,value,{onSaved:()=>{list.replaceChildren(groups(latest.summary,{own:true,observe:currentObserver,allowActions:true,compact:true}));}});banner(feedback,'');first=false;}
   catch(error){banner(feedback,error.message,true);}
   finally{busy=false;}
  }
  const refreshListener=()=>{if(!root.isConnected){mounted.delete(refreshListener);clearInterval(timer);currentObserver?.dispose();return;}if(!editing())void load();};
  mounted.add(refreshListener);const timer=setInterval(refreshListener,60000);void load();
 }
 function showBrief(host,summary,kind,root,onSaved,manual=null,plannerHost=null,onSuperseded=null){
  if(!host||!summary)return null;
  host.replaceChildren();host.classList.add('tk2m-prio-brief');
  // A voluntary reopen is ordinary My Day activity, not a second scheduled reminder receipt.
  const o=observer(kind==='current_list'?'my_day':kind,root,manual,onSuperseded);
  const heading=el('h3','','My Priorities');host.append(heading);
  assignments(host);
  const list=el('div');host.append(list);
  const renderSummary=s=>{const current=kind==='current_list'?{...s,...Object.fromEntries(['today','older','next','future'].map(k=>[k,(s[k]||[]).filter(p=>!['completed','cancelled'].includes(p.status))]))}:s;list.replaceChildren(groups(current,{own:true,observe:o,compact:true}));};
  renderSummary(summary);
  const forToday=kind==='morning'||kind==='manual_morning';
  const forTomorrow=kind==='afternoon'||kind==='early_afternoon'||kind==='manual_afternoon';
  if(plannerHost)plannerHost.replaceChildren();
  if(forTomorrow||(forToday&&!summary.planDue&&!(summary.today||[]).length)){
   const planner=el('section','tk2m-prio-planner');(plannerHost||host).append(planner);
   planner.append(el('p','tk2m-prio-meta','Loading available priorities…'));
   void data(true).then(value=>{
    if(!planner.isConnected||root.hidden)return;
    renderSummary(value.summary);
    if(forToday&&(value.summary.planDue||(value.summary.today||[]).length)){planner.remove();return;}
    planForm(planner,value,{forToday,autoOpen:forTomorrow&&!value.summary.submitted,onSaved:refreshed=>{renderSummary(refreshed.summary);onSaved?.(refreshed.summary);}});
   }).catch(error=>{if(planner.isConnected)planner.replaceChildren(el('p','tk2m-prio-error',error.message));});
  }
  return o;
 }
 window.Talk2MePriorities={mount,showBrief,ownerSummary,refresh:()=>{latest=null;notify();}};
 startAcknowledgeWatch();
})();
