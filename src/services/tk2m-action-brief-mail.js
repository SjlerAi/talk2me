'use strict';
// One personal/management summary format; no customer contact details or chat
// bodies are copied into emails. The authenticated CRM remains authoritative.
const {escapeHtml,firstName,tk2mTasksConfigured,createTk2mTasksTransporter,TK2M_TASKS_FROM,TK2M_TASKS_NAME}=require('./mailer');
const labels={task:'Instructions',upgrade:'Allocated upgrade lines',reminder:'Calendar reminders',followup:'Customer follow-ups',callback:'Callbacks',inquiry:'Inquiry follow-ups'};
const buckets=[['yesterday','Yesterday'],['previousWeek','Previous 2–7 days'],['older','Older outstanding'],['today','Today'],['future','Future planned']];
const status={unread:'Not opened',seen:'Seen; no completion',in_progress:'In progress',pending:'Not completed',contacted:'Contacted; follow-up open',no_answer:'No answer; retry open',follow_up:'Follow-up open',open:'Open',scheduled:'Scheduled',awaiting_sender_ack:'Completion reported; awaiting acceptance'};
function safeTitle(s){return String(s||'').replace(/\d[\d\s()+.-]{6,}\d/g,'[reference hidden]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[email hidden]').slice(0,180);}
function render({staff,summary,team=[],slot,appUrl}){
 if(appUrl!=='https://crm.tk2m.co.za')throw Error('Action brief canonical URL required');
 const morning=slot==='07:00';if(!morning&&slot!=='18:00')throw Error('Invalid action briefing slot');
 const h=morning?'Morning action brief':'Evening accountability brief';
 const subject='Talk2Me '+h+' — '+summary.day+(team.length?' — Staff overview':'');
 const text=[],html=[];
 text.push(h+' — '+summary.day+' (South African time)', 'Hi '+firstName(staff.full_name)+',','No completion recorded is not a claim that no work was done. Receipt or opening an instruction does not complete it. Work submitted for acceptance is shown separately.');
 html.push('<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f5f6f8;color:#17202b"><main style="max-width:740px;margin:auto;background:#fff;padding:20px"><header style="background:#ba1c2b;color:#fff;padding:16px"><h1 style="font-size:22px;margin:0">Talk2Me — '+escapeHtml(h)+'</h1><p>'+escapeHtml(summary.day)+' · '+escapeHtml(slot)+' SAST</p></header><p>Hi '+escapeHtml(firstName(staff.full_name))+',</p><p>No completion recorded is not a claim that no work was done. Acknowledging work does not complete it. Submitted completions awaiting acceptance are separate.</p>');
 function priorities(p,management){
  if(!p)return;
  const statusName={open:'Outstanding',awaiting_acceptance:'Awaiting acceptance',needs_review:'Management review required',completed:'Completed',cancelled:'Cancelled'};
  const summary=p.outstanding+' outstanding priorities | '+p.due+' due or carried forward | '+p.completedToday+' completed today | '+p.cancelledToday+' cancelled today';
  text.push('MY PRIORITIES',summary);
  html.push('<div style="border:1px solid #d8dee8;border-radius:8px;padding:12px;margin:14px 0"><h3 style="font-size:18px;color:#9c202d;margin:0 0 8px">My Priorities</h3><p><strong>'+escapeHtml(summary)+'</strong></p>');
  const nextState=p.submitted?'3/3 submitted':p.planDue?'NO COMPLETE THREE-PRIORITY SUBMISSION RECORDED':'Not yet submitted';
  const sections=morning?[['Today — '+p.day,p.today],['Older outstanding — carried forward',p.older],['Tomorrow — '+p.tomorrow+' ('+nextState+')',p.next],['Future planned',p.future]]:[['Tomorrow — '+p.tomorrow+' ('+nextState+')',p.next],['Today — '+p.day,p.today],['Older outstanding — carried forward',p.older],['Future planned',p.future]];
  for(const [label,list] of sections){
   text.push(label);html.push('<h4 style="margin:12px 0 5px;color:#334155">'+escapeHtml(label)+'</h4>');
   if(!list.length){text.push('No priorities recorded.');html.push('<p style="color:#475569;margin:5px 0">No priorities recorded.</p>');continue;}
   html.push('<ol style="padding-left:24px">');
   for(const item of list){
    const line=safeTitle(item.title)+' — '+(statusName[item.status]||'Review required')+' — planned '+item.plannedFor;
    text.push(item.rank+'. '+line);html.push('<li value="'+Number(item.rank)+'" style="margin-bottom:5px">'+escapeHtml(line)+'</li>');
   }
   html.push('</ol>');
  }
  if(management&&p.audit){
   const a=p.audit,last=a.lastDismissal;
   const observed='Observed today: '+a.displayed+' display(s), '+a.opened+' priority detail(s) opened, '+a.scrolled+' list scroll(s), '+a.dismissed+' dismissal(s). '+(last?'Last dismissal '+last.recorded_at+'; reported foreground review '+(Number(last.elapsed_ms||0)/1000).toFixed(1)+' seconds.':'No dismissal observed.');
   text.push(observed,'These are recorded interactions, not proof that someone read or understood the message.');
   html.push('<p style="font-size:12px;color:#475569">'+escapeHtml(observed)+' Recorded interactions do not prove reading or understanding.</p>');
   const plannedHistory=(p.history||[]).map(d=>d.day+': '+d.submitted+'/3 planned; '+d.open+' unresolved; '+d.completed+' completed; '+d.cancelled+' cancelled');
   text.push('Previous seven calendar days (current outcomes)',...plannedHistory);
   html.push('<p style="font-size:12px;color:#475569"><strong>Previous seven calendar days (current outcomes)</strong></p><ul style="font-size:12px;padding-left:18px">'+plannedHistory.map(x=>'<li>'+escapeHtml(x)+'</li>').join('')+'</ul>');
  }
  html.push('</div>');
 }
 function section(name,s,personal){
  text.push('',name);
  html.push('<section style="border-top:2px solid #ba1c2b;margin-top:22px;padding-top:12px"><h2 style="font-size:19px">'+escapeHtml(name)+'</h2>');
  priorities(s.priorities,team.length>0);
  text.push('Total open: '+s.open+' | Due or overdue: '+s.dueOrEarlier,'Assigned yesterday and still open: '+s.assignedYesterdayOpen,'Completion recorded today: '+s.completedToday+' | Declined upgrades today: '+s.declinedToday+' | Awaiting acceptance: '+s.awaitingAcceptance);
  html.push('<p><strong>'+s.dueOrEarlier+' due / overdue · '+s.open+' total open</strong></p><p>'+s.assignedYesterdayOpen+' assigned yesterday and still open. '+s.completedToday+' completions recorded today; '+s.declinedToday+' declined upgrades; '+s.awaitingAcceptance+' awaiting acceptance.</p><table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr><th align="left">Work type</th>'+buckets.map(([,l])=>'<th>'+escapeHtml(l)+'</th>').join('')+'<th>Total</th></tr></thead><tbody>');
  for(const [kind,label] of Object.entries(labels)){
   const k=s.byKind[kind];
   text.push(label+': '+buckets.map(([b,l])=>l+' '+k[b]).join(', ')+'; total '+k.open);
   html.push('<tr><td style="border-bottom:1px solid #d8dee8;padding:6px">'+escapeHtml(label)+'</td>'+buckets.map(([b])=>'<td align="center" style="border-bottom:1px solid #d8dee8">'+k[b]+'</td>').join('')+'<td align="center">'+k.open+'</td></tr>');
  }
  html.push('</tbody></table>');
  text.push('Instructions not opened: '+s.unread+' | In progress: '+s.inProgress+' | Upgrade lines due / overdue: '+s.byKind.upgrade.ready);
  html.push('<p>Instructions not opened: '+s.unread+' · In progress: '+s.inProgress+' · Upgrade lines due / overdue: '+s.byKind.upgrade.ready+'</p>');
  if(s.items.length){html.push('<ul style="padding-left:18px">');
   for(const item of s.items){
    const title=item.title?safeTitle(item.title):((labels[item.kind]||'Review')+' #'+item.id);
    const line=title+' — '+(item.date||'')+' — '+(status[item.status]||item.status||'Open')+(item.kind==='upgrade'?' — '+item.count+' line(s)':'');
    text.push(line);html.push('<li style="margin-bottom:6px">'+escapeHtml(line)+'</li>');
   }
   html.push('</ul>');
  }else{html.push('<p>No open work recorded.</p>');text.push('No open work recorded.');}
  if(personal){text.push('Open work: '+appUrl+'/workspace','My upgrades: '+appUrl+'/my-upgrades');html.push('<p><a href="'+appUrl+'/workspace">Open My Day</a> · <a href="'+appUrl+'/my-upgrades">Open My Upgrades</a></p>');}
  html.push('</section>');
 }
 section('Your own work',summary,true);
 if(team.length){html.push('<h2 style="font-size:21px;margin-top:26px">Staff accountability</h2>');text.push('','STAFF ACCOUNTABILITY');for(const row of team)if(row.staffId!==summary.staffId)section(row.name,row,false);}
 text.push('','Open authenticated CRM: '+appUrl+'/workspace');html.push('<p style="font-size:12px;color:#475569">Open the authenticated CRM to review full instructions, customer records and outcome evidence. Open allocations may require management review. This email never marks work as completed.</p></main></body></html>');
 return {subject,text:text.join('\n'),html:html.join('')};
}
async function sendActionBrief(args){
 if(process.env.TK2M_ACTION_BRIEFS_ENABLED!=='true'||!tk2mTasksConfigured())return {sent:false,error:'CRM action briefing email disabled or not configured'};
 const transporter=createTk2mTasksTransporter({connectionTimeout:6000,greetingTimeout:6000,socketTimeout:8000});if(!transporter)return {sent:false,error:'Email module unavailable'};
 const content=render(args);
 try{const result=await transporter.sendMail({from:{name:TK2M_TASKS_NAME,address:TK2M_TASKS_FROM},to:args.staff.email,...content});return {sent:true,messageId:result.messageId||null};}
 catch(error){return {sent:false,error:String(error.message||'Email delivery failed').slice(0,500)};}
}
module.exports={render,sendActionBrief};
