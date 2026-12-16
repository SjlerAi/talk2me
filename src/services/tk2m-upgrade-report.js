'use strict';

// Read-only reporting and supplier reconciliation. Never updates clients or allocations.
const { normaliseSouthAfricanMobile } = require('./sa-phone-normalisation');
const crypto = require('crypto');

const text = (v,n=500) => String(v == null ? '' : v).trim().slice(0,n);
const nonempty = v => /^(?:null|undefined|n\/a|-)$/i.test(text(v)) ? '' : text(v);
const core = v => text(v).toUpperCase().replace(/[-/]\d\s*$/,'').replace(/[^A-Z0-9]/g,'');
const id = v => Number.isSafeInteger(Number(v)) && Number(v)>0 ? Number(v) : null;
const nameKey = v => text(v).toLowerCase().replace(/[^a-z0-9]+/g,'');
const phone = v => normaliseSouthAfricanMobile(v);
function sourcePhone(v) {
  const digits=text(v).replace(/\D/g,'');
  return phone(/^[6-8]\d{8}$/.test(digits)?'27'+digits:v);
}
function date(v) {
  if(v instanceof Date && !Number.isNaN(v.valueOf())) v=v.toISOString().slice(0,10);
  const m=text(v).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if(!m)return '';
  const d=m[1]+'-'+m[2].padStart(2,'0')+'-'+m[3].padStart(2,'0');
  const parsed=new Date(d+'T00:00:00Z');
  return Number(m[1])>1901 && !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0,10)===d?d:'';
}
const dayPlus=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const position=(d,today)=>!d?'No actionable date':d<today?'Overdue':d===today?'Due today':'Future';
const PERIOD_OPTIONS=Object.freeze([
  {key:'all',label:'All upgrades (no cutoff)',code:'a'},
  {key:'overdue',label:'Overdue',code:'o'},
  {key:'today',label:'Due today',code:'t'},
  {key:'week',label:'Next 7 days',code:'w'},
  {key:'month',label:'This month',code:'m'},
  {key:'future',label:'Future — next 90 days',code:'f'}
].map(Object.freeze));
const periodError=()=>Object.assign(new Error('Select one or more valid upgrade periods. All upgrades must be selected on its own.'),{status:400,expose:true});
function encodePeriods(values){
  if(!Array.isArray(values)||!values.length||values.length>PERIOD_OPTIONS.length||values.some(v=>typeof v!=='string'||!PERIOD_OPTIONS.some(p=>p.key===v))||new Set(values).size!==values.length||values.includes('all')&&values.length!==1)throw periodError();
  const chosen=PERIOD_OPTIONS.filter(p=>values.includes(p.key));
  // Preserve single-window query identifiers. Compact multi identifiers fit
  // the existing VARCHAR(30) worklist history field without schema changes.
  return chosen.length===1?chosen[0].key:'multi:'+chosen.map(p=>p.code).join('');
}
function decodePeriods(value){
  if(typeof value!=='string')throw periodError();
  if(PERIOD_OPTIONS.some(p=>p.key===value))return [value];
  if(!/^multi:[otwmf]{2,5}$/.test(value))throw periodError();
  const keys=PERIOD_OPTIONS.filter(p=>value.slice(6).includes(p.code)).map(p=>p.key);
  if(encodePeriods(keys)!==value)throw periodError();
  return keys;
}
function periodWindow(input={}){
  const explicit=Object.hasOwn(input,'periods')||Object.hasOwn(input,'periods_present');
  if(explicit){
    if(Object.hasOwn(input,'window')||Object.hasOwn(input,'periods_present')&&input.periods_present!=='1')throw periodError();
    return encodePeriods(Array.isArray(input.periods)?input.periods:input.periods===undefined?[]:[input.periods]);
  }
  const raw=input.window===undefined||input.window===''?'all':input.window;
  return encodePeriods(decodePeriods(raw));
}
function reportFilters(input={}){
  return {window:periodWindow(input),staff_id:text(input.staff_id,30)||'all',q:text(input.q,180)};
}
function periodLabel(value){return decodePeriods(value).map(key=>PERIOD_OPTIONS.find(p=>p.key===key).label).join(' + ');}
function recordedPeriodLabel(value){
  // Earlier single-Future allocations were unbounded; do not rewrite history.
  if(value==='future')return 'Future (historical; no cutoff)';
  if(value==='future90')return periodLabel('future');
  try{return periodLabel(value);}catch(_){return 'Historical period: '+text(value,30);}
}
function matchesPeriod(next,today,keys){
  return keys.some(key=>key==='all'||key==='overdue'&&next<today||key==='today'&&next===today||
    key==='future'&&next>today&&next<=dayPlus(today,90)||key==='week'&&next>=today&&next<=dayPlus(today,7)||
    key==='month'&&next.slice(0,7)===today.slice(0,7));
}
// South African business day, independent of database host/session timezone.
const REPORT_DAY_SQL="DATE_FORMAT(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 HOUR),'%Y-%m-%d')";

const groupKey=r=>text(r.master_customer_key)?'master:'+text(r.master_customer_key):id(r.linked_account_id||r.account_id)?'account:'+id(r.linked_account_id||r.account_id):'line:'+id(r.id);
const ownerName=r=>nonempty(r.master_name)||nonempty(r.linked_name)||nonempty(r.client_name)||'Unconfirmed account holder';
const accountRef=r=>nonempty(r.master_account)||nonempty(r.linked_account)||nonempty(r.master_account_number)||nonempty(r.account_number);

function parseSupplier(buffer,filename) {
  const XLSX=require('xlsx');
  if(!Buffer.isBuffer(buffer)||!buffer.length||buffer.length>4*1024*1024)throw Error('Select a supplier workbook smaller than 4 MB.');
  const csv=/\.csv$/i.test(filename);
  if(!csv) {
    if(!/\.xlsx$/i.test(filename))throw Error('Choose the original .xlsx supplier workbook or prepared comparison CSV.');
    require('./quarterly-account-sheet').inspectZip(buffer);
  }
  const csvText=csv?buffer.toString('utf8'):null;
  if(csv&&(/[\u0000\uFFFD]/.test(csvText)||!csvText.includes(',')))throw Error('Choose a valid UTF-8 CSV file.');
  const wb=XLSX.read(csv?csvText:buffer,{type:csv?'string':'buffer',raw:true,cellDates:false,cellFormula:false,cellHTML:false,bookVBA:false});
  const sheetName=wb.SheetNames.find(n=>n.trim().toLowerCase()==='all lines')||(wb.SheetNames.length===1?wb.SheetNames[0]:'');
  if(!sheetName)throw Error('Select the workbook with the All Lines worksheet. Summary and representative tabs must not be counted twice.');
  const sheet=wb.Sheets[sheetName];
  if(!sheet||!sheet['!ref'])throw Error('No supplier rows found.');
  const range=XLSX.utils.decode_range(sheet['!ref']);
  if(range.e.r>20000||range.e.c>100)throw Error('Supplier sheet exceeds the supported 20,000 rows / 100 columns.');
  const matrix=XLSX.utils.sheet_to_json(sheet,{header:1,defval:'',blankrows:true,raw:true});
  const key=v=>text(v).toLowerCase().replace(/[^a-z0-9]/g,'');
  const cols=matrix[0].map(key);
  const find=(...aliases)=>cols.findIndex(x=>aliases.includes(x));
  const p=find('msisdn','mobile'),a=find('accountcode'),s=find('contractstatus'),d=find('lastupgradedate');
  const n=find('accountname'),r=find('allocatedto','sourcerep'),active=find('30dayactive','active30day'),arrears=find('accountinarrears','arrears'),sourceRow=find('sourcerow');
  if([p,a,s,d].some(i=>i<0))throw Error('Required supplier columns: MSISDN, Account Code, Contract Status and Last Upgrade Date.');
  const lines=[];
  for(let i=1;i<matrix.length;i++){
    const row=matrix[i];if(!row.some(v=>text(v)))continue;
    let previous=row[d];
    if(typeof previous==='number'){
      // Keep the supplier's Excel calendar date; do not convert local midnight to UTC.
      const parts=XLSX.SSF.parse_date_code(previous,{date1904:Boolean(wb.Workbook?.WBProps?.date1904)});
      previous=parts?[parts.y,parts.m,parts.d].join('-'):'';
    }
    lines.push({source_row:sourceRow>=0?text(row[sourceRow],20):i+range.s.r+1,
      phone:sourcePhone(row[p]),original_phone:text(row[p],80),account:text(row[a],120),
      name:n<0?'':text(row[n],255),status:text(row[s],80),previous:date(previous),
      rep:r<0?'':text(row[r],120),active:active<0?'':text(row[active],30),arrears:arrears<0?'':text(row[arrears],30)});
  }
  if(!lines.length)throw Error('No supplier lines found.');
  return lines;
}

function selectContact(rows){
  const confirmed=rows.filter(r=>r.account_authority_status==='confirmed'&&nonempty(r.main_contact_name)&&nonempty(r.main_contact_number));
  const byIdentity=new Map();
  for(const row of confirmed){
    const num=nonempty(row.main_contact_number),digits=num.replace(/\D/g,'');
    if(digits.length<9||digits.length>13)continue;
    const k=nameKey(row.main_contact_name)+'|'+(phone(num)||digits);
    if(!byIdentity.has(k))byIdentity.set(k,[]);
    byIdentity.get(k).push(row);
  }
  if(byIdentity.size!==1)return {name:'',phone:'',email:'',note:byIdentity.size?'Conflicting authorised contacts - review':'No confirmed account contact'};
  const rowsForContact=[...byIdentity.values()][0],r=rowsForContact[0];
  const names=new Set([nameKey(r.main_contact_name)]);
  // A line user's email is not automatically the account decision-maker's email.
  const emails=[...new Set(rowsForContact.filter(c=>names.has(nameKey(c.client_name))||names.has(nameKey(text(c.first_name)+' '+text(c.surname))))
    .map(c=>nonempty(c.email).toLowerCase()).filter(e=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
  return {name:nonempty(r.main_contact_name),phone:nonempty(r.main_contact_number),email:emails.length===1?emails[0]:'',
    note:emails.length===1?'Confirmed contact':emails.length>1?'Conflicting contact emails - review':'Contact email not verified'};
}

// Show recorded evidence without silently promoting a line user to authorised owner.
function resolveReportContact(rows,holders,account){
  const confirmed=selectContact(rows);
  if(confirmed.name||confirmed.note.startsWith('Conflicting'))return confirmed;
  const blank=note=>({name:'',phone:'',email:'',note});
  const validEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nonempty(v))?nonempty(v):'';
  const pick=(candidates,note)=>{
    const byIdentity=new Map();
    for(const c of candidates){
      const digits=nonempty(c.phone).replace(/\D/g,'');
      if(!c.name||digits.length<9||digits.length>13)continue;
      const k=nameKey(c.name)+'|'+(phone(c.phone)||digits);
      if(!byIdentity.has(k))byIdentity.set(k,[]);
      byIdentity.get(k).push(c);
    }
    if(byIdentity.size>1)return blank('Conflicting '+note+' - review');
    if(!byIdentity.size)return null;
    const a=[...byIdentity.values()][0],emails=[...new Set(a.map(c=>validEmail(c.email).toLowerCase()).filter(Boolean))];
    return {name:a[0].name,phone:a[0].phone,email:emails.length===1?emails[0]:'',note:note+'; authority not confirmed'+(emails.length>1?'; conflicting emails - review':'')};
  };
  const recorded=pick(rows.filter(r=>r.account_authority_status!=='confirmed').map(r=>({
    name:nonempty(r.main_contact_name),phone:nonempty(r.main_contact_number),
    email:nameKey(r.main_contact_name)&&[nameKey(r.client_name),nameKey(text(r.first_name)+' '+text(r.surname))].includes(nameKey(r.main_contact_name))?r.email:''
  })),'CRM-recorded contact');
  if(recorded)return recorded;
  const a=core(account);
  const provider=pick(holders.filter(h=>a&&core(h.account_code_core||h.account_code)===a).map(h=>({
    name:nonempty(text(h.first_name)+' '+text(h.surname))||nonempty(h.account_name),
    phone:phone(h.msisdn_normalised)||phone(h.msisdn_original),email:h.email_address
  })),'Supplier-recorded master holder (may be historical)');
  if(provider)return provider;
  if(rows.length===1){
    const r=rows[0],p=phone(r.cell_number_normalised)||phone(r.cell_number);
    if(p&&!(phone(r.cell_number_normalised)&&phone(r.cell_number)&&phone(r.cell_number_normalised)!==phone(r.cell_number)))
      return {name:nonempty(r.client_name)||nonempty(text(r.first_name)+' '+text(r.surname)),phone:p,email:validEmail(r.email),note:'Single CRM line contact; authority not confirmed'};
  }
  return confirmed;
}

function buildReport(snapshot,query={}){
  const today=date(snapshot.today);
  if(!today)throw Error('The live reporting date is unavailable.');
  const normalized=reportFilters(query),requested=normalized.window,periods=decodePeriods(requested);
  const staffFilter=normalized.staff_id;
  const staff=(snapshot.staff||[]).map(s=>({id:id(s.id),full_name:text(s.full_name,200)})).filter(s=>s.id);
  if(staffFilter!=='all'&&staffFilter!=='unassigned'&&!staff.some(s=>String(s.id)===staffFilter))throw Error('Choose an active staff member.');
  const q=normalized.q,search=q.toLowerCase();
  const contacts=new Map(),holderGroups=new Map();
  for(const h of snapshot.sourceHolders||[]){const k='master:'+text(h.master_customer_key);if(!holderGroups.has(k))holderGroups.set(k,[]);holderGroups.get(k).push(h);}
  for(const r of snapshot.clients||[]){
    if(!Number(r.is_active)||r.master_link_state==='needs_conflict_review')continue;
    const k=groupKey(r);if(!contacts.has(k))contacts.set(k,[]);
    contacts.get(k).push(r);
  }
  const counts={all:0,overdue:0,today:0,future:0},seen=new Set(),groups=new Map();
  for(const r of snapshot.actions||[]){
    const lineId=id(r.id),next=date(r.next_date);
    if(!lineId||!next||seen.has(lineId))throw Error('The actionable register contains duplicate or invalid report rows. Review the register before export.');
    seen.add(lineId);
    const status=next>dayPlus(today,90)?'Beyond 90 days':position(next,today);
    counts.all++;
    if(next<today)counts.overdue++;
    else if(next===today)counts.today++;
    else if(next<=dayPlus(today,90))counts.future++;
    // Single pass over unique CRM record IDs implements the union of
    // selected windows without conflating distinct lines in the same account.
    if(!matchesPeriod(next,today,periods))continue;
    const assigned=staff.some(s=>s.id===id(r.assigned_staff_id))?id(r.assigned_staff_id):null;
    if(staffFilter==='unassigned'&&assigned||staffFilter!=='all'&&staffFilter!=='unassigned'&&String(assigned)!==staffFilter)continue;
    const k=groupKey(r),owner=ownerName(r),account=accountRef(r),contact=resolveReportContact(contacts.get(k)||[],holderGroups.get(k)||[],account);
    if(search&&![owner,account,r.cell_number,r.client_name,r.package_name,r.handset,contact.name,contact.email].some(v=>text(v).toLowerCase().includes(search)))continue;
    if(!groups.has(k))groups.set(k,{key:k,name:owner,account,identity:r.master_verification==='account_reference'?'Verified account reference':id(r.linked_account_id||r.account_id)?'Linked CRM account - check contact':'Account identity requires review',contact,lines:[]});
    groups.get(k).lines.push({id:lineId,client_name:text(r.client_name,255),cell_number:text(r.cell_number,80),package_name:text(r.package_name,255),handset:text(r.handset,255),previous_date:date(r.previous_date),next_date:next,term:r.contract_term_months||'',status,assigned_staff_id:assigned,staff:staff.find(s=>s.id===assigned)?.full_name||'Unassigned',last_consultant:text(r.last_upgrade_consultant,180),line_status:text(r.line_status,50)});
  }
  const result=[...groups.values()].sort((a,b)=>a.name.localeCompare(b.name)||a.account.localeCompare(b.account)||a.key.localeCompare(b.key));
  result.forEach(g=>g.lines.sort((a,b)=>a.next_date.localeCompare(b.next_date)||a.cell_number.localeCompare(b.cell_number)||a.id-b.id));
  return {today,filters:{window:requested,staff_id:staffFilter,q},periods,periodOptions:PERIOD_OPTIONS,periodLabel:periodLabel(requested),futureThrough:dayPlus(today,90),staff,counts,groups:result,selected:result.reduce((n,g)=>n+g.lines.length,0)};
}

// Calendar-month selection is a shared CRM reporting operation, not a
// separate Zippy eligibility calculation. Existing dispatch filters and their
// fingerprints are unchanged. This helper is for read-only report consumers.
function buildCalendarMonthReport(snapshot,month,query={}){
  if(typeof month!=='string'||!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)){
    throw Object.assign(Error('Choose a valid calendar month (YYYY-MM).'),{status:400,expose:true});
  }
  if(Object.hasOwn(query,'window')||Object.hasOwn(query,'periods')||Object.hasOwn(query,'periods_present'))throw periodError();
  const same=month===date(snapshot.today).slice(0,7);
  const report=buildReport(snapshot,{...query,window:same?'month':'all'});
  const groups=same?report.groups:report.groups.map(g=>({...g,lines:g.lines.filter(l=>l.next_date.slice(0,7)===month)})).filter(g=>g.lines.length);
  return {...report,calendarMonth:month,periodLabel:'Calendar month '+month,groups,selected:groups.reduce((n,g)=>n+g.lines.length,0)};
}

async function snapshot(db,{connection=null}={}){
  const conn=connection||await db.getConnection();
  try{
    if(!connection)await conn.query('START TRANSACTION READ ONLY');
    const [[clock]]=await conn.query("SELECT "+REPORT_DAY_SQL+" AS today,(SELECT COUNT(*) FROM crm_master_active ar JOIN crm_master_runs mr ON mr.id=ar.run_id AND mr.state='ready' WHERE ar.singleton=1) AS ready");
    if(Number(clock.ready)!==1)throw Error('The verified master register is not ready.');
    const [staff]=await conn.query('SELECT id,full_name FROM staff_users WHERE is_active=1 ORDER BY full_name,id');
    const [clients]=await conn.query("SELECT raw.id,raw.account_id,raw.client_name,raw.first_name,raw.surname,raw.cell_number,raw.cell_number_normalised,raw.account_number,raw.is_active,raw.lifecycle_status,raw.main_contact_name,raw.main_contact_number,raw.account_authority_status,raw.email,DATE_FORMAT(raw.previous_upgrade_date,'%Y-%m-%d') previous_date,DATE_FORMAT(raw.next_upgrade_date,'%Y-%m-%d') next_date,v.master_customer_key,v.master_link_state,v.master_account_number,mc.display_name master_name,mc.account_number master_account,mc.verification_state master_verification,ca.id linked_account_id,ca.account_number linked_account,ca.display_name linked_name FROM clients raw LEFT JOIN crm_v_master_clients v ON v.id=raw.id LEFT JOIN crm_master_active ar ON ar.singleton=1 LEFT JOIN crm_master_customers mc ON mc.run_id=ar.run_id AND mc.customer_key=v.master_customer_key LEFT JOIN customer_accounts ca ON ca.id=raw.account_id ORDER BY raw.id");
    if(new Set(clients.map(r=>id(r.id))).size!==clients.length)throw Error('The customer register returned duplicate record identities.');
    const [actions]=await conn.query("SELECT c.id,c.master_customer_key,c.master_account_number,c.client_name,c.account_number,c.cell_number,c.package_name,c.handset,c.contract_term_months,DATE_FORMAT(c.previous_upgrade_date,'%Y-%m-%d') previous_date,DATE_FORMAT(c.next_upgrade_date,'%Y-%m-%d') next_date,c.last_upgrade_consultant,c.line_status,raw.account_id,ca.id linked_account_id,ca.display_name linked_name,ca.account_number linked_account,mc.display_name master_name,mc.account_number master_account,mc.verification_state master_verification,s.id assigned_staff_id FROM crm_v_master_actionable_upgrades c JOIN clients raw ON raw.id=c.id LEFT JOIN crm_master_active ar ON ar.singleton=1 LEFT JOIN crm_master_customers mc ON mc.run_id=ar.run_id AND mc.customer_key=c.master_customer_key LEFT JOIN customer_accounts ca ON ca.id=COALESCE(mc.crm_account_id,raw.account_id) LEFT JOIN client_assignments a ON a.id=(SELECT a2.id FROM client_assignments a2 WHERE a2.is_active=1 AND (a2.client_id=c.id OR (a2.account_number<>'' AND a2.account_number=c.account_number)) ORDER BY (a2.client_id=c.id) DESC,a2.updated_at DESC,a2.id DESC LIMIT 1) LEFT JOIN staff_users s ON s.id=a.assigned_staff_id AND s.is_active=1 WHERE c.line_status<>'cancelled' AND c.next_upgrade_date IS NOT NULL ORDER BY c.id");
    const [sourceHolders]=await conn.query("SELECT v.master_customer_key,b.account_code,b.account_code_core,b.account_name,b.first_name,b.surname,b.msisdn_original,b.msisdn_normalised,b.email_address FROM crm_v_master_service_register v JOIN mobile_base_current b ON b.id=v.mobile_base_id WHERE v.master_customer_key IS NOT NULL AND v.link_state<>'needs_conflict_review' AND b.master_account_holder='Y'");
    if(!connection)await conn.rollback();
    return {today:clock.today,staff,clients,actions,sourceHolders};
  }finally{if(!connection){try{await conn.rollback();}finally{conn.release();}}}
}

function reconcile(source,snap){
  const index=new Map(),actionById=new Map(),sourceCounts=new Map();
  for(const r of snap.actions){if(actionById.has(id(r.id)))throw Error('Duplicate actionable record identity.');actionById.set(id(r.id),r);}
  const numbers=r=>[...new Set([phone(r.cell_number),phone(r.cell_number_normalised)].filter(Boolean))];
  for(const r of snap.clients)for(const p of numbers(r)){if(!index.has(p))index.set(p,[]);index.get(p).push(r);}
  for(const r of source)if(r.phone)sourceCounts.set(r.phone,(sourceCounts.get(r.phone)||0)+1);
  const summary={supplier_lines:source.length,supplier_unique:sourceCounts.size,crm_rows:snap.clients.length,crm_active:0,crm_inactive:0,actionable:snap.actions.length,active_unique:0,active_ambiguous:0,inactive_only:0,absent:0,invalid_source:0,duplicate_source_rows:0,phone_conflict:0,account_same:0,account_different:0,account_missing:0,previous_same:0,previous_different:0,previous_source_missing:0,previous_crm_missing:0,provider_ready_crm_future:0,provider_ready_not_actionable:0,provider_early_crm_ready:0,crm_only_active_rows:0,crm_only_actionable_rows:0,crm_only_overdue:0,crm_only_today:0,crm_only_future:0};
  const comparisons=[];
  for(const r of source){
    const candidates=r.phone?index.get(r.phone)||[]:[],active=candidates.filter(x=>Number(x.is_active)),inactive=candidates.length-active.length;
    let result='',chosen=null,accountCheck='',previousCheck='',eligibilityCheck='';
    if(!r.phone){summary.invalid_source++;result='Invalid supplier mobile';}
    else if(sourceCounts.get(r.phone)>1){summary.duplicate_source_rows++;result='Duplicate supplier mobile - review';}
    else if(active.length>1){summary.active_ambiguous++;result='Multiple active CRM records - review';}
    else if(active.length===1&&numbers(active[0]).length>1){summary.phone_conflict++;result='CRM raw and normalised mobile disagree';}
    else if(active.length===1){
      summary.active_unique++;result='Unique active CRM match';chosen=active[0];
      const a=core(r.account),b=core(chosen.linked_account||chosen.account_number);
      accountCheck=!a||!b?'Missing account reference':a===b?'Same account core':'Different account core';
      summary[!a||!b?'account_missing':a===b?'account_same':'account_different']++;
      const action=actionById.get(id(chosen.id)),prev=date(action?.previous_date||chosen.previous_date);
      previousCheck=!r.previous?'Supplier previous date unavailable':!prev?'CRM previous date unavailable':r.previous===prev?'Same previous date':'Different previous date';
      summary[!r.previous?'previous_source_missing':!prev?'previous_crm_missing':r.previous===prev?'previous_same':'previous_different']++;
      const status=position(date(action?.next_date),snap.today),ready=/^(eligible|out of contract)$/i.test(r.status),early=/^early$/i.test(r.status);
      if(ready&&status==='Future'){summary.provider_ready_crm_future++;eligibilityCheck='Supplier ready; CRM future';}
      else if(ready&&!action){summary.provider_ready_not_actionable++;eligibilityCheck='Supplier ready; absent from actionable report';}
      else if(early&&(status==='Overdue'||status==='Due today')){summary.provider_early_crm_ready++;eligibilityCheck='Supplier early; CRM ready';}
    }else if(inactive){summary.inactive_only++;result='Inactive/historical CRM records only';}
    else{summary.absent++;result='No matching CRM client mobile';}
    const action=chosen?actionById.get(id(chosen.id)):null;
    comparisons.push({...r,result,candidate_ids:candidates.map(x=>id(x.id)).join(', '),active_candidates:active.length,inactive_candidates:inactive,crm_name:chosen?ownerName(action||chosen):'',crm_account:chosen?accountRef(action||chosen):'',crm_raw_previous:date(chosen?.previous_date),crm_previous:date(action?.previous_date||chosen?.previous_date),crm_next:date(action?.next_date||chosen?.next_date),crm_actionable:action?position(date(action.next_date),snap.today):'Not in actionable report',account_check:accountCheck,previous_check:previousCheck,eligibility_check:eligibilityCheck});
  }
  const actionPhones=new Set(snap.actions.map(a=>phone(a.cell_number)).filter(Boolean));
  summary.actionable_unique_mobiles=actionPhones.size;
  summary.supplier_matches_actionable=[...sourceCounts.keys()].filter(p=>actionPhones.has(p)).length;
  summary.supplier_outside_actionable=sourceCounts.size-summary.supplier_matches_actionable;
  summary.crm_actionable_outside_supplier=snap.actions.filter(a=>!sourceCounts.has(phone(a.cell_number))).length;
  const activePhones=new Set(),outsidePhones=new Set();
  summary.crm_active_no_valid_mobile=0;
  summary.crm_active_phone_conflict_rows=0;
  summary.crm_active_matching_rows=0;
  const crmOnly=[];
  for(const r of snap.clients){
    if(Number(r.is_active))summary.crm_active++;else{summary.crm_inactive++;continue;}
    const mobileCandidates=numbers(r);
    mobileCandidates.forEach(p=>activePhones.add(p));
    if(!mobileCandidates.length)summary.crm_active_no_valid_mobile++;
    if(mobileCandidates.length>1)summary.crm_active_phone_conflict_rows++;
    if(mobileCandidates.some(p=>sourceCounts.has(p))){summary.crm_active_matching_rows++;continue;}
    mobileCandidates.forEach(p=>outsidePhones.add(p));
    summary.crm_only_active_rows++;
    const a=actionById.get(id(r.id)),status=position(date(a?.next_date),snap.today);
    if(a){summary.crm_only_actionable_rows++;summary[status==='Overdue'?'crm_only_overdue':status==='Due today'?'crm_only_today':'crm_only_future']++;}
    crmOnly.push({id:id(r.id),name:ownerName(a||r),account:accountRef(a||r),phone:text(r.cell_number,80),previous:date(a?.previous_date||r.previous_date),next:date(a?.next_date||r.next_date),status:a?status:'Not in actionable report',note:numbers(r).length!==1?'Mobile requires review':'Preserve CRM-only line'});
  }
  summary.crm_active_unique_mobile_candidates=activePhones.size;
  summary.crm_only_active_unique_mobile_candidates=outsidePhones.size;
  return {today:snap.today,summary,comparisons,crmOnly};
}
const reportFingerprint=report=>crypto.createHash('sha256').update(JSON.stringify([report.today,report.filters,report.groups])).digest('hex');
module.exports={parseSupplier,date,position,groupKey,selectContact,resolveReportContact,buildReport,buildCalendarMonthReport,snapshot,reconcile,reportFingerprint,reportFilters,decodePeriods,periodLabel,recordedPeriodLabel,matchesPeriod,REPORT_DAY_SQL};
