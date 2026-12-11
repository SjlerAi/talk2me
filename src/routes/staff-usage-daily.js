'use strict';
const express=require('express');
const {requireOwner}=require('../middleware/auth');
const {guard}=require('../middleware/tk2m-staff-delegation');
const dailyAccess=guard('staff.usage.daily',['owner','manager'],requireOwner);
const daily=require('../services/tk2m-daily-screen-usage');
const priority=require('../services/tk2m-staff-priorities');
const db=require('../config/db');
const {captureStatus}=require('../services/usage-telemetry');
const router=express.Router();

function csvCell(v){
 let value=String(v==null?'':v).replace(/[\r\n]+/g,' ').slice(0,500);
 if(/^\s*[=+\-@]/.test(value))value="'"+value;
 return '"'+value.replace(/"/g,'""')+'"';
}
function filterError(error){return /^(Choose |Invalid staff filter|Unknown staff member)/.test(String(error.message||''));}
async function build(req,res,next,format){
 try{
  const data=await daily.report(req.query);
  data.captureStatus=captureStatus();
  if(format==='html'&&process.env.CRM_LIVE_MODE==='true'&&req.session.user.role==='owner'){
   try{data.priorityAudit=await priority.ownerAuditReport(db,req.session.user,data.filter,data.visibleStaff);}
   catch(error){console.error('Priority audit unavailable:',error.code||error.message);data.priorityAuditUnavailable=true;}
  }
  res.set('Cache-Control','private, no-store');
  if(format==='csv'){
   const rows=[['Section','Category','Screen','Tracking route / launcher','Status','Page views','Launcher clicks','Window opens','Button attempts','Staff with observations','Users observed','Logins','Logouts','First login (SAST)','Last login (SAST)','Last logout (SAST)','Alerts acknowledged','Briefings reviewed','Messages sent','Read receipts','Linked replies','Tasks seen','Tasks completed','Staff name','Role','Account status','First recorded activity (SAST)','Last recorded activity (SAST)','Unclassified events','Successful requests','Audited changes','Document responses']];
   const columnCount=rows[0].length;
   const append=row=>{while(row.length<columnCount)row.push('');rows.push(row);};
   const at=v=>v?new Date(v).toLocaleString('en-ZA',{timeZone:'Africa/Johannesburg',hour12:false}):'';
   for(const s of data.screens){
    append(['Screens',s.category,s.label,s.path||('Launcher: '+s.feature),s.status,
      s.views,s.launches,s.windows,s.buttons,s.users,
      s.staffNames.map(x=>x.name+' ('+x.count+')').join('; '),...Array(20).fill(''),s.documents]);
    for(const p of s.staffUsage){
      const row=Array(columnCount).fill('');
      row.splice(0,9,'Employee by screen',s.category,s.label,s.path||('Launcher: '+s.feature),p.tracked?'Observed':'No recorded use',p.views,p.launches,p.windows,p.buttons);
      row[23]=p.name;row[24]=p.role;row[25]=p.active?'Active':'Inactive';row[31]=p.documents;
      append(row);
    }
   }
   append(['Summary','Period',data.filter.first+' to '+data.filter.last,'SAST']);
   append(['Coverage','Current worker write failures since '+data.captureStatus.captureStartedAt,'','',String(data.captureStatus.failedWrites)]);
   for(const [name,counts] of Object.entries({Unclassified:data.unclassified,Unattributed:data.unattributed}))append(['Coverage',name,'','',counts.total?'Review required':'None recorded',counts.views,counts.launches,counts.windows,counts.buttons,...Array(22).fill(''),counts.documents]);
   for(const p of data.visibleStaff){
    append(['Staff',p.role,p.full_name,'','',p.views,p.launches,p.windows,p.buttons,'',p.active?'Active':'Inactive',
     p.logins||0,p.logouts||0,at(p.firstLoginAt),at(p.lastLoginAt),at(p.lastLogoutAt),
     p.alertsAcknowledged||0,p.briefsReviewed||0,p.messagesSent,p.reads,p.replies,p.tasksSeen,p.tasksCompleted,
     p.full_name,p.role,p.active?'Active':'Inactive',at(p.firstRecordedActivityAt),at(p.lastRecordedActivityAt),p.unclassified,p.httpRequests,p.changes,p.documents]);
   }
   const body=rows.map(row=>row.map(csvCell).join(',')).join('\r\n')+'\r\n';
   res.set('Content-Type','text/csv; charset=utf-8');
   res.set('Content-Disposition','attachment; filename="tk2m-screen-usage-'+data.filter.day+'-'+data.filter.days+'d.csv"');
   return res.send('\ufeff'+body);
  }
  return res.render('staff-usage-daily',{title:'TK2M Daily Screen Usage',data});
 }catch(error){
  if(filterError(error))return res.status(400).render('error',{title:'Invalid daily audit filter',message:error.message});
  return next(error);
 }
}
router.get('/backoffice/staff-usage/daily',dailyAccess,(req,res,next)=>build(req,res,next,'html'));
router.get('/backoffice/staff-usage/daily.csv',dailyAccess,(req,res,next)=>build(req,res,next,'csv'));
module.exports=router;
