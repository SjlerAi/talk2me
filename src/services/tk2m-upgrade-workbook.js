'use strict';

const XLSX=require('xlsx');
const serial=d=>/^\d{4}-\d{2}-\d{2}$/.test(String(d||''))?Date.parse(d+'T00:00:00Z')/86400000+25569:'';
const str=v=>String(v==null?'':v);
const XLSX_MIME='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
function sheet(wb,name,rows,widths,{filter=false,dateCols=[],dateRows=null}={}){
  const ws=XLSX.utils.aoa_to_sheet(rows);
  ws['!cols']=widths.map(wch=>({wch}));
  if(filter&&rows.length>1)ws['!autofilter']={ref:ws['!ref']};
  const indices=dateRows||rows.map((_,i)=>i).filter(i=>i>0);
  for(const r of indices)for(const c of dateCols){
    const v=ws[XLSX.utils.encode_cell({r,c})];
    if(v&&v.t==='n')v.z='yyyy-mm-dd';
  }
  XLSX.utils.book_append_sheet(wb,ws,name);
  return ws;
}
const headers=['Account holder / business','Account reference','Responsible person / recorded contact','Contact telephone','Contact email','Contact verification','Account identity','Cellphone line','Line user','Previous upgrade','Contract months','Next upgrade','Upgrade status','Assigned staff','Package','Handset','Previous consultant','Notes / feedback'];
const widths=[34,20,28,22,34,35,31,18,32,19,17,19,17,24,32,28,24,40];
function lineRow(g,l){
  return [g.name,str(g.account),g.contact.name,str(g.contact.phone),g.contact.email,g.contact.note,g.identity,str(l.cell_number),l.client_name,serial(l.previous_date),l.term||'',serial(l.next_date),l.status,l.staff,l.package_name,l.handset,l.last_consultant,''];
}
function makeUpgradeWorkbook(report){
  const wb=XLSX.utils.book_new(),rows=[headers],grouped=[['Account holder / business','Account reference','Responsible person / recorded contact','Contact telephone','Contact email','Contact verification','Account identity','Cellphone line','Line user','Previous upgrade','Contract months','Next upgrade','Upgrade status','Assigned staff','Package','Handset','Previous consultant','Notes / feedback']],dateRows=[];
  for(const g of report.groups){
    grouped.push([g.name,str(g.account),g.contact.name,str(g.contact.phone),g.contact.email,g.contact.note,g.identity,'','','','','',g.lines.length+' upgrade lines']);
    for(const l of g.lines){
      const r=lineRow(g,l);rows.push(r);
      dateRows.push(grouped.length);grouped.push(r);
    }
    grouped.push(['','','','','','','','','','','','','Account total: '+g.lines.length]);
    grouped.push([]);
  }
  const g=sheet(wb,'Grouped accounts',grouped,widths,{dateCols:[9,11],dateRows});
  g['!rows']=grouped.map((r,i)=>({hpt:i===0?30:r.length===0?12:r[7]?18:25}));
  sheet(wb,'Filterable lines',rows,widths,{filter:true,dateCols:[9,11]});
  const staff=report.staff.find(s=>String(s.id)===report.filters.staff_id)?.full_name||report.filters.staff_id;
  const summaries=[['TK2M Upgrade Centre','Live CRM snapshot'],['Report date',serial(report.today)],['Date filter',report.periodLabel||report.filters.window],['Staff filter',staff],['Search',report.filters.q],['All actionable lines',report.counts.all],['Overdue (all)',report.counts.overdue],['Due today (all)',report.counts.today],['Future — next 90 days',report.counts.future],['Future through',report.futureThrough||''],['Selected accounts',report.groups.length],['Selected lines',report.selected],['Source','https://crm.tk2m.co.za/upgrade-centre'],['Grouping','Verified master customer key or linked CRM account ID; unresolved lines remain separate.'],['Contacts','Confirmed authority is distinguished from recorded CRM or historical supplier contacts. Confirm unverified details before acting.'],['Privacy','Private CRM management/staff allocation. The selected staff export includes only lines assigned to that active employee.']];
  const summary=sheet(wb,'Summary',summaries,[32,105]);summary.B2.z='yyyy-mm-dd';
  return XLSX.write(wb,{type:'buffer',bookType:'xlsx',compression:true});
}
function makeReconciliationWorkbook(report){
  const wb=XLSX.utils.book_new();
  const list=[['Account holder / business','Supplier account','CRM account','Cellphone line','Supplier status','Supplier previous upgrade','CRM previous upgrade','CRM raw previous upgrade','CRM next upgrade','CRM actionable status','Match result','Account check','Previous date check','Eligibility check','Supplier rep','Active candidates','Inactive candidates','CRM record IDs','Source row']];
  const sorted=report.comparisons.slice().sort((a,b)=>str(a.crm_name||a.name).localeCompare(str(b.crm_name||b.name))||str(a.account).localeCompare(str(b.account))||str(a.phone).localeCompare(str(b.phone)));
  for(const r of sorted)list.push([r.crm_name||r.name||'Account holder not supplied',str(r.account),str(r.crm_account),r.phone?'0'+r.phone.slice(2):str(r.original_phone),r.status,serial(r.previous),serial(r.crm_previous),serial(r.crm_raw_previous),serial(r.crm_next),r.crm_actionable,r.result,r.account_check,r.previous_check,r.eligibility_check,r.rep,r.active_candidates,r.inactive_candidates,str(r.candidate_ids),str(r.source_row)]);
  sheet(wb,'Supplier comparison',list,[35,22,22,18,22,24,24,24,21,24,38,30,35,48,22,18,18,24,14],{filter:true,dateCols:[5,6,7,8]});
  const discrepancy=[list[0],...list.slice(1).filter(r=>r[10]!=='Unique active CRM match'||r[11]!=='Same account core'||r[12]!=='Same previous date'||r[13])];
  sheet(wb,'Review differences',discrepancy,[35,22,22,18,22,24,24,24,21,24,38,30,35,48,22,18,18,24,14],{filter:true,dateCols:[5,6,7,8]});
  const outside=[['Account holder / business','Account reference','Cellphone line','Previous upgrade','Next upgrade','CRM upgrade status','Review','CRM record ID'],...report.crmOnly.slice().sort((a,b)=>a.name.localeCompare(b.name)||a.account.localeCompare(b.account)).map(r=>[r.name,str(r.account),str(r.phone),serial(r.previous),serial(r.next),r.status,r.note,r.id])];
  sheet(wb,'CRM only active',outside,[35,22,18,21,21,24,40,18],{filter:true,dateCols:[3,4]});
  sheet(wb,'Summary',[['TK2M reconciliation','Verified count'],['Reference date',report.today],...Object.entries(report.summary).map(([k,v])=>[k.replace(/_/g,' '),v]),['Source','Live CRM plus the uploaded supplier workbook'],['Important','Supplier rows outside the actionable register are not necessarily missing from the CRM.'],['Method','Exact primary canonical mobile; no matching on alternate contacts or customer names.'],['Decision','Read-only. No customer records, dates or allocations were changed. Preserve CRM-only and historical lines.']],[47,115]);
  return XLSX.write(wb,{type:'buffer',bookType:'xlsx',compression:true});
}
module.exports={makeUpgradeWorkbook,makeReconciliationWorkbook,XLSX_MIME};
