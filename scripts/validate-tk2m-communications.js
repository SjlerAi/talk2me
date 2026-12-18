'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const {saClock,dailyBrief,acknowledgeDailyBrief}=require('../src/services/tk2m-communications-brief');
const read=path=>fs.readFileSync(require('node:path').join(root,path),'utf8');
const morning=new Date('2026-11-19T06:00:00Z');
const afternoon=new Date('2026-11-19T14:30:00Z');
function dbMock(options={}){
 const seen=[],writes=[],commits=[];
 const db={async execute(sql,values){
   seen.push(sql);
   if(sql.includes('MAX(CASE WHEN source_kind='))return [[{chatId:0,notificationTaskId:0,workflowId:0}]];
   if(sql.includes('FROM staff_tasks t')&&sql.includes('COUNT(*) total'))return [[{total:options.taskCount??3,carryover:options.carryTasks??2,received_today:1,sent_total:options.sentTasks??0,received_total:options.receivedTasks??3,sent_carry:options.sentCarry??0,received_carry:options.receivedCarry??2}]];
   if(sql.includes('FROM staff_chat_messages m')&&sql.includes('COUNT(*) total'))return [[{total:options.messageCount??2,carryover:options.carryMessages??1,received_today:1}]];
   if(sql.includes('FROM staff_tasks t')&&sql.includes('ORDER BY t.created_at'))return [[{id:31,title:'Call client',created_at:'2026-11-18 16:00:00',due_at:null,status:'unread',sender:'Gerda'}]];
   if(sql.includes('FROM staff_chat_messages m')&&sql.includes('ORDER BY m.created_at'))return [[{id:44,body:'Please call',created_at:'2026-11-18 12:30:00',sender:'Johnny'}]];
   if(sql.includes('SELECT source_kind FROM staff_attention_acknowledgments'))return [(options.acknowledged||[]).map(source_kind=>({source_kind}))];
   if(sql.includes('INSERT IGNORE INTO staff_attention_acknowledgments')){
     writes.push(values);return [{affectedRows:1}];
   }
   throw Error('Unknown SQL '+sql.slice(0,100));
 }};
 return {db,seen,writes,commits};
}
async function verifyRecipientDisplayNames(){
 // Exercise the real authenticated people handler with synthetic staff only.
 const vm=require('node:vm');
 const route=read('src/routes/tk2m-communications-brief.js');
 const handlers=new Map();
 const fakeRouter={get(path,...callbacks){handlers.set(path,callbacks.at(-1));},post(){}};
 const rows=[
   {id:7,first_name:'Formal First',full_name:'Preferred',role:'staff'},
   {id:11,first_name:'Legal',full_name:'Chosen Display Name',role:'manager'},
   {id:12,first_name:'Different',full_name:'  Two Words  ',role:'staff'},
   {id:13,first_name:'Fallback',full_name:' ',role:'staff'}
 ];
 let query;
 const db={async execute(sql,params){query={sql,params};return [rows];}};
 const context={module:{exports:{}},process:{env:{CRM_LIVE_MODE:'true'}},require(name){
   if(name==='express')return {Router:()=>fakeRouter};
   if(name==='../config/db')return db;
   if(name==='../middleware/auth')return {requireAuth(){}};
   return {};
 }};
 vm.runInNewContext(route,context);
 const handler=handlers.get('/api/tk2m/communications/people');
 assert.equal(typeof handler,'function');
 let body;
 await handler({session:{user:{id:9}}},{set(key,value){assert.equal(key,'Cache-Control');assert.equal(value,'private, no-store');},json(value){body=value;}},error=>{throw error;});
 assert.deepEqual(JSON.parse(JSON.stringify(body.staff.map(p=>[p.id,p.name]))),[[7,'Preferred'],[11,'Chosen Display Name'],[12,'Two Words'],[13,'Fallback']]);
 assert.equal(query.params.staffId,9);
 assert.match(query.sql,/is_active=1 AND id<>:staffId AND password_hash IS NOT NULL/);
 assert.match(query.sql,/chatgpt_crm_test/);
 // Exercise the actual compose list construction and its repeated fresh load.
 const client=read('public/js/tk2m-quick-communications.js');
 vm.compileFunction(client,[]);
 const getFunction=(name,next)=>client.slice(client.indexOf(' async function '+name+'('),client.indexOf(' async function '+next+'('));
 const labels=[];
 let reads=0;
 const select={value:'',set innerHTML(value){labels.length=0;},appendChild(opt){labels.push([opt.value,opt.textContent]);},focus(){}};
 const openSource=client.slice(client.indexOf(' async function openQuick('),client.indexOf(" form.addEventListener('submit'"));
 const run=vm.runInNewContext('let recipients=null;'+getFunction('staff','trackComposeOpen')+openSource+';openQuick',{
   api:async path=>{assert.equal(path,'/api/tk2m/communications/people');reads++;return body;},
   el:(tag,cls,value)=>({textContent:value}),select,form:{reset(){}},modal:{hidden:true},
   error:{hidden:true},briefOpen:null,sending:false,trackComposeOpen(){},closeSchedule(){},
   toggleFiles(){},scheduledList:{},viewScheduled:{setAttribute(){}},message:{focus(){}}
 });
 await run({recipientId:11});
 assert.deepEqual(labels,[['7','Preferred'],['11','Chosen Display Name'],['12','Two Words'],['13','Fallback']]);
 assert.equal(select.value,'11');
 body.staff[0].name='Updated Preferred';
 await run();
 assert.equal(reads,2);
 assert.deepEqual(labels[0],['7','Updated Preferred']);
 assert.ok(labels.every(([,name])=>!name.includes(' — ')));

}
function verifyReplyRefreshGuards(){
 const vm=require('node:vm');
 const cal=read('public/js/calendar-home-uat.js');
 const segment=(start,end)=>cal.slice(cal.indexOf(start),cal.indexOf(end));
 let destructiveWrites=0;
 const activePanel={querySelector(){return {};},set innerHTML(value){destructiveWrites++;}};
 const priority=vm.runInNewContext(segment('    function renderPriority()','    function showCarryFeedback')+';renderPriority',{tk2mPreview:true,workspace:{querySelector(){return activePanel;}},state:{carryBusy:false}});
 priority();
 const carry=vm.runInNewContext(segment('    function renderCarry()','    function renderFocus()')+';renderCarry',{tk2mPreview:true,carryList:activePanel,carryCount:{},state:{carryBusy:false},renderCarryDialog(){}});
 carry();assert.equal(destructiveWrites,0,'Open draft forms must never be reconstructed');
 // Outstanding Work pop-up: same draft protection, and the rail stays at most 10 items.
 const carryDialogRender=vm.runInNewContext(segment('    function renderCarryDialog()','    function openCarryDialog()')+';renderCarryDialog',{carryDialog:{open:true,querySelector(sel){return sel==='[data-carry-dialog-list]'?activePanel:{};}},state:{carryBusy:false}});
 carryDialogRender();assert.equal(destructiveWrites,0,'Open draft replies in the Outstanding Work pop-up must never be reconstructed');
 assert(cal.includes('const CARRY_RAIL_LIMIT=10;'),'My Day rail shows at most 10 outstanding items');
 assert(cal.includes('all.slice(0,CARRY_RAIL_LIMIT)'),'Rail must use the 10-item limit');
 assert(cal.includes('data-carry-open-all')&&cal.includes('dialog.showModal()'),'View all must open the Outstanding Work pop-up');
 assert(!cal.includes('carryExpanded'),'Outstanding Work must not expand inline in the rail');
 // My List actions replace the retired red Communications pop-up.
 const unified=read('public/js/tk2m-mylist-actions.js');
 assert(unified.includes('if(disposed||loading||hasOpenReply())return;'));
 assert(unified.indexOf('if(disposed||hasOpenReply())return;',unified.indexOf('async function load('))<unified.indexOf('list.replaceChildren()',unified.indexOf('async function load(')),'An open reply draft is never replaced by a refresh');
 assert(cal.includes('[data-priority-form]:not([hidden])')&&cal.includes('data-priority-cancel'));
 vm.compileFunction(cal,[]);vm.compileFunction(unified,[]);
}
async function main(){
 verifyReplyRefreshGuards();
 await verifyRecipientDisplayNames();
 assert.equal(saClock(morning).day,'2026-11-19');
 assert.equal(saClock(morning).minutes,480);
 assert.equal(saClock(afternoon).minutes,990);
 assert.equal(saClock(afternoon).dayId,20261119);
 const x=dbMock();
 const start=await dailyBrief(x.db,9,morning);
 assert.equal(start.counts.carriedTasks,2);
 assert.equal(start.counts.carriedMessages,1);
 assert.equal(start.counts.sent,0);
 assert.equal(start.counts.received,5);
 assert.match(read('src/services/tk2m-communications-brief.js'),/t\.created_by=:staffId/);
 assert.equal(start.prompts.morning.pending,true);
 assert.equal(start.prompts.afternoon.pending,false);
 assert.equal(start.tasks[0].title,'Call client');
 assert.equal(start.messages[0].sender,'Johnny');
 assert.equal(x.seen.length,process.env.CRM_LIVE_MODE==='true'?6:5);
 const evening=await dailyBrief(x.db,9,afternoon);
 assert.equal(evening.prompts.afternoon.pending,true);
 assert.equal(evening.prompts.morning.pending,false);
 const sender=dbMock({taskCount:1,carryTasks:1,messageCount:0,carryMessages:0,sentTasks:1,sentCarry:1,receivedTasks:0,receivedCarry:0});
 const senderMorning=await dailyBrief(sender.db,9,morning);
 assert.equal(senderMorning.counts.sentCarried,1);
 assert.equal(senderMorning.prompts.morning.pending,true);
 assert.equal((await dailyBrief(sender.db,9,afternoon)).prompts.afternoon.pending,true);
 const result=await acknowledgeDailyBrief(x.db,9,'afternoon',afternoon);
 assert.equal(result.status,200);
 assert.deepEqual(x.writes[0],{staffId:9,kind:'afternoon',sourceId:20261119});
 assert.equal((await acknowledgeDailyBrief(x.db,9,'invalid',afternoon)).status,400);
 assert.equal((await acknowledgeDailyBrief(x.db,0,'morning',morning)).status,400);
 assert.equal((await acknowledgeDailyBrief(x.db,9,'morning',afternoon)).status,409);
 const acked=await dailyBrief(dbMock({acknowledged:['morning']}).db,9,morning);
 assert.equal(acked.prompts.morning.pending,false);
 const clear=await dailyBrief(dbMock({carryTasks:0,carryMessages:0}).db,9,morning);
 assert.equal(clear.prompts.morning.eligible,false);
 const noTasks=await dailyBrief(dbMock({taskCount:0,messageCount:0,carryTasks:0,carryMessages:0}).db,9,afternoon);
 assert.equal(noTasks.prompts.afternoon.pending,false);
 const service=read('src/services/tk2m-communications-brief.js');
 assert.match(service,/Africa\/Johannesburg/);
 assert.match(service,/staff_chat_reads/);
 assert.match(service,/staff_attention_acknowledgments/);
 assert.doesNotMatch(service,/UPDATE staff_tasks/);
 assert.doesNotMatch(service,/UPDATE staff_chat_messages/);
 const route=read('src/routes/tk2m-communications-brief.js');
 assert.match(route,/requireAuth/);
 assert.match(route,/password_hash IS NOT NULL/);
 assert.match(route,/CRM_LIVE_MODE/);
 const client=read('public/js/tk2m-quick-communications.js');
 assert.match(client,/data-tk2m-quick-recipient/);
 assert.match(client,/data-tk2m-quick-text/);
 assert.doesNotMatch(client,/data-tk2m-quick-action/);
 assert.match(client,/SEND COMMUNICATION/);
 assert.match(client,/data-tk2m-brief-send/);
 assert.doesNotMatch(client,/data-tk2m-brief-open="tasks"/);
 assert.match(client,/new FormData/);
 assert.doesNotMatch(client,/api\/uat\/chat\/messages/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/communications\/inbox/);
 assert.match(client,/api\/uat\/tasks/);
 assert.match(client,/api\/tk2m\/communications\/brief\/ack/);
 assert.match(client,/window\.setInterval\(pollBrief,30000\)/);
 // The quick task thread and quick chat reply panels were retired from the
 // shell and their files removed; callers keep a guarded fallback.
 for(const retired of ['public/js/tk2m-quick-task-thread.js','public/js/tk2m-quick-chat-reply.js','public/css/tk2m-quick-task-thread.css'])
  assert.equal(fs.existsSync(path.join(root,retired)),false,retired+' must stay removed');
 assert.match(read('public/js/tk2m-staff-attention.js'),/typeof window\.Talk2MeQuickTaskThread\?\.open === 'function'/);
 assert.match(read('public/js/tk2m-staff-attention.js'),/typeof window\.Talk2MeQuickChat\?\.open === 'function'/);
 assert.match(read('public/js/uat-work-widgets.js'),/return window\.Talk2MeQuickTaskThread\.open\(id\)/);
 assert.doesNotMatch(client,/data\.set\('due_at'/);
 assert.match(read('public/js/calendar-home-uat.js'),/data-home-quick-send/);
 const myDay=read('public/js/calendar-home-uat.js');
 require('node:vm').compileFunction(myDay,[]);
 assert.match(myDay,/data-home-priority-list/);
 assert.match(myDay,/data-home-priority-prev/);
 assert.match(myDay,/data-home-priority-next/);
 assert.match(myDay,/state\.priorityPage/);
 assert.match(read('public/css/tk2m-workspace-preview.css'),/t2m-home-calendar-head\{display:none/);
 assert.match(myDay,/\.slice\(state\.priorityPage\*3,\(state\.priorityPage\+1\)\*3\)/);
 assert.match(myDay,/state\.communications/);
 assert.match(myDay,/data-home-carry-list/);
 assert.match(myDay,/data-carry-reply/);
 assert.match(myDay,/data-carry-done/);
 assert.match(myDay,/data-home-calendar-fold/);
 assert.match(myDay,/Completed via My Day Outstanding Work/);
 assert.match(myDay,/item.completeOnBehalf/);
 assert.match(myDay,/window.confirm/);
 assert.match(myDay,/communications\/myday/);
 assert.match(myDay,/data-home-agenda-more/);
 assert.match(myDay,/items\.slice\(0,4\)/);
 assert.match(myDay,/!tk2mPreview && item\.details/);
 assert.match(read('public/css/tk2m-workspace-preview.css'),/t2m-home-priority-item/);
 assert.match(read('public/js/uat-work-widgets.js'),/Talk2MeCommunications/);
 assert.match(read('public/js/uat-work-widgets.js'),/Talk2MeCommunications\.openMyList\(\{focusTaskId:id\}\)/);
 assert.match(read('public/js/uat-work-operating-model.js'),/return window\.Talk2MeCommunications\.openMyList\(\{view:'today'\}\)/);
 assert.match(read('public/js/calendar-home-uat.js'),/return window\.Talk2MeCommunications\.openMyList\(options\)/);
 // The red pop-up is retired completely: no file, no style, no entry point.
 for(const gone of ['public/js/tk2m-unified-communications.js','public/css/tk2m-unified-communications.css'])assert(!fs.existsSync(path.join(root,gone)),gone+' must stay removed');
 for(const file of ['public/js/calendar-home-uat.js','public/js/uat-work-widgets.js','public/js/uat-work-operating-model.js','public/js/tk2m-quick-communications.js','public/js/tk2m-mylist-actions.js','views/os-shell.ejs'])
   assert.doesNotMatch(read(file),/Talk2MeUnifiedInbox|tk2m-unified-communications|tk2m-unified-overlay/,file+' must not reference the retired red pop-up');
 const brief=read('public/js/tk2m-quick-communications.js');
 assert.match(brief,/Talk2MeMyListActions\.mount\(list,/,'Priority screen hosts the actionable list');
 assert.doesNotMatch(brief,/data-tk2m-brief-open="communications"/,'No Open Communications detour');
 assert.match(brief,/if\(briefActions\?\.blockClose\(\)\)return;/,'A review cannot be acknowledged over an open reply');
 assert.match(read('public/js/calendar-home-uat.js'),/recent communications/);
 assert.match(read('public/js/calendar-home-uat.js'),/Communications<\/button>/);
 const unified=read('public/js/tk2m-mylist-actions.js');
 require('node:vm').compileFunction(unified,[]);
 assert.match(unified,/Communications/);
 assert.match(unified,/data-tk2m-mylist-list/);
 assert.match(unified,/api\/tk2m\/communications\/myday/);
 assert.match(unified,/tab\('today','Today'\)/);
 assert.match(unified,/tab\('outstanding','Outstanding Work'\)/);
 assert.match(unified,/actionButton\('Received','receipt',item\)/);
 assert.match(unified,/actionButton\('Done','complete',item\)/);
 assert.match(unified,/api\/staff-attention\/ack/);
 assert.match(unified,/api\/uat\/tasks\/'\+item\.id\+'\/status/);
 assert.match(unified,/api\/uat\/tasks\/'\+item\.id\+'\/comments/);
 assert.match(unified,/item.completeOnBehalf/);
 assert.match(unified,/api\/tk2m\/communications\/clear/);
 assert.match(unified,/actionButton\('Clear','clear',item\)/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/VALUES \(:staffId,'hide_chat',:id,:key,'clear'\)/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/chatToken\(staffId,msg.conversation_key\)/);
 assert.match(unified,/api\/uat\/chat\/messages/);
 assert.doesNotMatch(unified,/Talk2MeQuickChat\.open/);
 const {listInbox}=require('../src/services/tk2m-unified-inbox');
 const inboxQueries=[];
 const inboxDb={async execute(sql,args){
    inboxQueries.push(sql);
    if(sql.includes('FROM staff_tasks t'))return [[{
      id:356,title:'Call me',message:'Call me please',created_at:'2026-11-19T08:00:00Z',
      status:'unread',assigned_to:9,created_by:15,sender_name:'ChatGPT CRM Test',
      recipient_name:'Stephan',receipt_at:null
    }]];
    if(sql.includes('FROM staff_chat_messages m'))return [[]];
    throw Error('Unexpected unified inbox query');
 }};
 const inbox=await listInbox(inboxDb,9);
 assert.equal(inbox.items.length,1);
 assert.equal(inbox.items[0].kind,'task');
 assert.equal(inbox.items[0].direction,'received');
 const teamInbox=await listInbox(inboxDb,9,{scope:'team'});
 assert.equal(teamInbox.scope,'team');
 assert.match(inboxQueries[2],/WHERE 1=1/);
 assert.equal(inbox.scope,'mine');
 assert.match(read('src/routes/tk2m-communications-brief.js'),/canSeeTeam/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/hide-team/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/Number\(task\.created_by\)===viewerId/);
 assert.match(read('src/services/tk2m-unified-inbox.js'),/source_kind='hide_team_task'/);
 assert.match(unified,/Hide from my view/);
 assert.equal(inbox.items[0].canComplete,true);
 assert.match(inboxQueries[0],/t\.created_by=:staffId/);
 assert.match(inboxQueries[0],/t\.assigned_to=:staffId/);
 assert.match(inboxQueries[1],/m\.conversation_key='office'/);
 assert.match(inboxQueries[1],/source_kind='hide_chat'/);
 assert.match(read('src/services/tk2m-communications-brief.js'),/source_kind='hide_chat'/);
 const {myDayCommunications,CUTOVER_DAY}=require('../src/services/tk2m-myday-communications');
 assert.equal(CUTOVER_DAY,'2026-11-17');
 const myDayQueries=[];
 const myDayDb={async execute(sql,args){
   myDayQueries.push({sql,args});
   if(sql.includes('MAX(CASE WHEN source_kind='))return [[{chatId:0,notificationTaskId:0,workflowId:0}]];
   if(sql.includes('COUNT(*) total FROM staff_tasks t'))return [[{total:1}]];
   if(sql.includes('FROM staff_tasks t')&&sql.includes('t.created_at>=:today'))return [[{
     id:360,title:'Instruction completed today',message:'It is done',
     created_at:'2026-11-19T12:30:00Z',status:'completed',
     assigned_to:9,created_by:15,sender_name:'ChatGPT CRM Test',
     recipient_name:'Stephan',receipt_at:'2026-11-19T12:35:00Z'
   },{
     id:358,title:'Call me when available',message:'Please call',
     created_at:'2026-11-19T09:00:00Z',status:'unread',
     assigned_to:9,created_by:1,sender_name:'Gerda',
     recipient_name:'Stephan',receipt_at:null
   }]];
   if(sql.includes('FROM staff_tasks t')&&sql.includes('t.created_at>=:cutover'))return [[{
     id:352,title:'New Lines HelpU',message:'Previous day instruction',
     created_at:'2026-11-18T18:36:00Z',status:'seen',
     assigned_to:5,created_by:1,sender_name:'Gerda',
     recipient_name:'Brabant',receipt_at:'2026-11-19T05:00:00Z'
   }]];
   if(sql.includes('FROM staff_chat_messages m'))return [[]];
   throw Error('Unexpected My Day SQL: '+sql.slice(0,130));
 }};
 const split=await myDayCommunications(myDayDb,9,{
   scope:'team',now:new Date('2026-11-19T11:00:00Z')
 });
 assert.equal(split.day,'2026-11-19');
 assert.equal(split.scope,'team');
 assert.equal(split.counts.today,2);
 assert.equal(split.counts.outstanding,1);
 assert.equal(split.today[0].status,'unread');
 assert.equal(split.today[0].canComplete,true);
 assert.equal(split.today[1].status,'completed');
 assert.equal(split.today[1].canComplete,false);
 assert.equal(split.outstanding[0].id,352);
 assert.equal(split.outstanding[0].canComplete,true);
 assert.equal(split.outstanding[0].completeOnBehalf,true);
 assert.equal(split.outstanding[0].canReply,true);
 assert.equal(split.outstanding[0].direction,'team');
 assert.ok(myDayQueries.some(q=>q.sql.includes('t.created_at>=:cutover')&&q.sql.includes('t.created_at<:today')));
 assert.ok(myDayQueries.some(q=>q.sql.includes("t.status IN ('unread','seen','in_progress')")));
 assert.match(read('src/routes/tk2m-communications-brief.js'),/communications\/myday/);
 const assigneeView=await myDayCommunications(myDayDb,5,{
   scope:'mine',now:new Date('2026-11-19T11:00:00Z')
 });
 assert.equal(assigneeView.outstanding[0].canComplete,true);
 assert.equal(assigneeView.outstanding[0].completeOnBehalf,false);
 assert.ok(myDayQueries.some(q=>q.sql.includes('(t.created_by=:staffId OR t.assigned_to=:staffId)')));
 assert.match(read('src/services/tk2m-communications-brief.js'),/t.created_at>=:cutover/);
 assert.match(read('public/js/uat-work-widgets.js'),/<strong>\+ Send<\/strong>/);
 assert.match(read('public/js/tk2m-staff-attention.js'),/completeNow/);
 assert.match(read('public/js/tk2m-staff-attention.js'),/Received/);
 assert.match(read('src/routes/tk2m-staff-attention.js'),/work_alert_acknowledged/);
 assert.match(read('src/routes/tk2m-communications-brief.js'),/communications_brief_reviewed/);
 const ejs=require('ejs'),shell=read('views/os-shell.ejs');
 const html=ejs.render(shell,{
   title:'Talk2Me OS',basePath:'',appVersion:'6',assetVersion:'6-test',
   currentUser:{id:9,full_name:'Owner Demo',role:'owner'},
   isLive:true,isStaging:true,isUat:true,isManagement:true,cudoDisabled:true,
   status:{queueCount:0,taskCount:0,unreadMessageCount:0,overdueTaskCount:0,dueTodayTaskCount:0,
     followUpTodayCount:0,birthdaysTodayCount:0,upgradesDueCount:0,callbacksTodayCount:0,newProspectsCount:0},
   osLaunchers:[],approvalCentreCount:0,unassignedClientCount:0,attendanceState:null
 },{filename:path.join(root,'views/os-shell.ejs')});
 assert.match(html,/tk2m-quick-communications-inline-bootstrap/);
 assert.match(html,/tk2m-mylist-actions-inline-bootstrap/);
 assert.doesNotMatch(html,/tk2m-unified-communications/);
 assert.ok(html.indexOf('tk2m-mylist-actions-inline-bootstrap')<html.indexOf('tk2m-quick-communications-inline-bootstrap'));
 assert.match(html,/tk2m-quick-communication-modal/);
 assert.match(html,/api\/tk2m\/communications\/brief/);
 assert.match(html,/tk2m-attention-inline-bootstrap/);
 assert.doesNotMatch(html,/tk2m-quick-task-thread-inline-bootstrap/);
 assert.doesNotMatch(html,/tk2m-quick-chat-inline-bootstrap/);
 assert.doesNotMatch(html,/tk2m-quick-task-thread/);
 assert.match(html,/tk2m-quick-communications\.css/);
 assert.match(read('server.js'),/require\('\.\/src\/routes\/tk2m-communications-brief'\)/);
 console.log('TK2M_FAST_COMMUNICATIONS_AND_BRIEFINGS_PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
