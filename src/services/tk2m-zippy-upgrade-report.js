'use strict';
// One authoritative report service for the CRM and its Zippy interface.
// No independent SQL, status/date fallback, or owner selection here.
const report=require('./tk2m-upgrade-report');
const DETAIL_LIMIT=120,TEXT_LIMIT=30;
const bad=message=>Object.assign(Error(message),{status:400,expose:true});
const normalize=value=>String(value??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
function resolveStaff(staff,value){
  const key=normalize(value);
  if(!key||key==='all')return 'all';
  if(key==='unassigned')return 'unassigned';
  const exact=staff.filter(s=>String(s.id)===key||normalize(s.full_name)===key);
  const candidates=exact.length?exact:staff.filter(s=>normalize(s.full_name).split(' ')[0]===key);
  if(candidates.length!==1)throw bad(candidates.length?'More than one CRM staff member matches. Use the full name or staff ID.':'Choose a staff member listed in the current CRM Upgrade Centre.');
  return String(candidates[0].id);
}
function projectUpgradeReport(snapshot,{month,window,staff,language}={}){
  const af=language==='af-ZA';
  const hasMonth=month!==undefined&&month!==null&&month!=='';
  const hasWindow=window!==undefined&&window!==null&&window!=='';
  if(hasMonth&&hasWindow)throw bad('Select a calendar month or a CRM upgrade period, not both.');
  if(hasMonth&&(typeof month!=='string'||!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)))throw bad('Choose a valid calendar month (YYYY-MM).');
  if(hasWindow&&typeof window!=='string')throw bad('Choose a valid CRM upgrade period.');
  if(staff!=null&&typeof staff!=='string'&&typeof staff!=='number')throw bad('Choose a valid staff member.');
  const requestedMonth=hasMonth?month:hasWindow?null:report.date(snapshot.today).slice(0,7);
  const run=staff_id=>requestedMonth?report.buildCalendarMonthReport(snapshot,requestedMonth,{staff_id}):report.buildReport(snapshot,{window,staff_id});
  const all=run('all'),staffId=resolveStaff(all.staff,staff),selected=staffId==='all'?all:run(staffId);
  const staffName=staffId==='all'?'all':staffId==='unassigned'?'Unassigned':selected.staff.find(s=>String(s.id)===staffId)?.full_name;
  const counts=new Map();
  for(const g of all.groups)for(const l of g.lines){
    const id=l.assigned_staff_id??null,key=id===null?'unassigned':String(id);
    if(!counts.has(key))counts.set(key,{assigned_staff_id:id,assigned_staff_name:l.staff,clients:0});
    counts.get(key).clients++;
  }
  const breakdown=[...counts.values()].sort((a,b)=>b.clients-a.clients||a.assigned_staff_name.localeCompare(b.assigned_staff_name)||Number(a.assigned_staff_id)-Number(b.assigned_staff_id));
  const upgrades=selected.groups.flatMap(g=>g.lines.map(l=>({id:l.id,client_name:l.client_name,account_number:g.account,cell_number:l.cell_number,next_upgrade_date:l.next_date,assigned_staff_id:l.assigned_staff_id,assigned_staff_name:l.staff}))).sort((a,b)=>a.next_upgrade_date.localeCompare(b.next_upgrade_date)||a.client_name.localeCompare(b.client_name)||a.id-b.id).slice(0,DETAIL_LIMIT);
  const total=selected.selected;
  const detail=upgrades.slice(0,TEXT_LIMIT).map(l=>l.client_name+' · '+l.next_upgrade_date+(l.account_number?' · '+l.account_number:'')+' · '+l.assigned_staff_name).join('\n');
  const label=requestedMonth||selected.periodLabel;
  const intro=(af?'Talk2Me Upgrade Centre — '+label+': '+total+' lyne in '+selected.groups.length+' rekeninggroepe.':'Talk2Me Upgrade Centre — '+label+': '+total+' lines in '+selected.groups.length+' account groups.')+(staffId==='all'?'':' · '+staffName);
  const suffix=total>TEXT_LIMIT?(af?'\nEerste '+TEXT_LIMIT+' lyne hieronder; die totaal is nie beperk nie.':'\nFirst '+TEXT_LIMIT+' lines shown in this summary; the total is not capped.'):'';
  return {intent:'upgrades',source:'Talk2Me CRM — Upgrade Centre',asOf:selected.today,month:requestedMonth,window:requestedMonth?null:selected.filters.window,period_label:label,future_through:selected.futureThrough,staff:staffName,staff_id:staffId,count:total,total_available:total,account_groups:selected.groups.length,returned:upgrades.length,truncated:total>upgrades.length,more:total>TEXT_LIMIT,staff_breakdown:breakdown,upgrades,text:intro+(detail?'\n'+detail:'')+suffix};
}
async function readUpgradeReport(db,args={}){
  // Snapshot must come from the very same CRM provider used by the screen.
  // Failure is propagated: never fall back to raw dates or stale results.
  return projectUpgradeReport(await report.snapshot(db),args);
}
module.exports={readUpgradeReport,projectUpgradeReport,resolveStaff};
