'use strict';
// Temporary owner-only resolution workspace. All customer-data mutations remain
// with the existing guarded canonical workflows. No UAT cleanup writers reused.
const express=require('express');
const {findUniqueCase}=require('../services/tk2m-review-cases');
const {scopeFor,inspectPreservation,preservationProblem}=require('../services/tk2m-resolution-preservation');
const {listArchiveEvidence}=require('../services/tk2m-archive-provenance');
const {listGroups,reportGroup,attachMasterSourceLinks}=require('../services/tk2m-individual-blocker-evidence');
const PATH='/temporary-cleanup/database-resolution';
const CLOSE_AT=Date.parse('2027-01-15T00:00:00+02:00');
const OWNER_IDS=new Set([1,9]);
const OPEN=new Set(['pending','stale','hold','needs_update']);
const STATES=new Set([...OPEN,'verified','keep_separate','all','open']);
const id=v=>Number.isSafeInteger(Number(v))&&Number(v)>0?Number(v):null;
const positive=v=>v!=null&&String(v).trim()!==''&&Number.isSafeInteger(Number(v))&&Number(v)>=0?Number(v):null;
const str=v=>String(v??'').trim();
function authorised(user,row,now){
 return Number(now)<CLOSE_AT&&OWNER_IDS.has(id(user?.id))&&user?.role==='owner'&&
   id(row?.id)===id(user.id)&&row.role==='owner'&&Number(row.is_active)===1&&row.deleted_at==null;
}
function queue(cases,query={}){
 const kinds=['duplicate_phone','identity','import_conflict','import_possible','migration'];
 const byId=new Map(),collisions=new Set();
 for(const c of cases){
  if(!/^[a-f0-9]{64}$/.test(c.id||'')||!kinds.includes(c.kind))continue;
  if(c.collision)collisions.add(c.id);
  if(byId.has(c.id))collisions.add(c.id);
  else byId.set(c.id,c);
 }
 const entries=[...byId.values()].map(c=>({...c,collision:collisions.has(c.id)}));
 const isOpen=c=>c.collision||OPEN.has(c.state)||!['verified','keep_separate'].includes(c.state);
 const counters=Object.fromEntries(kinds.map(k=>[k,{total:0,open:0,reviewed:0}]));
 for(const c of entries){const x=counters[c.kind];x.total++;if(isOpen(c))x.open++;else x.reviewed++;}
 const kind=kinds.includes(query.kind)?query.kind:'all';
 const state=STATES.has(query.state)?query.state:'open';
 const q=str(query.q).slice(0,100);
 const filtered=entries.filter(c=>(kind==='all'||kind===c.kind)&&
  (state==='all'||(state==='open'?isOpen(c):c.state===state))&&
  (!q||[c.label,c.description,c.kindLabel,...(c.members||[]).flatMap(m=>[m.client_name,m.account_number,m.cell_number,m.cell_number_normalised])].some(x=>str(x).toLowerCase().includes(q.toLowerCase()))))
  .sort((a,b)=>Number(isOpen(b))-Number(isOpen(a))||Number(b.collision)-Number(a.collision)||str(a.kindLabel).localeCompare(str(b.kindLabel))||str(a.label).localeCompare(str(b.label))||a.id.localeCompare(b.id));
 const pages=Math.max(1,Math.ceil(filtered.length/25)),page=Math.max(1,Math.min(pages,Math.floor(Number(query.page)||1)));
 return {entries,counters,kind,state,q,page,pages,filtered:filtered.length,rows:filtered.slice((page-1)*25,page*25),total:entries.length,open:entries.filter(isOpen).length,reviewed:entries.filter(c=>!isOpen(c)).length,collisions:collisions.size,decisionsAvailable:cases.decisionsAvailable===true};
}
const scalar=(r,k)=>{const n=positive(r?.[k]);if(n===null)throw Error('Incomplete aggregate');return n;};
async function inventory(db,loadGroups,johnny,now){
 // Separate source failures must never be displayed as zero.
 const result={ownership:null,archived:null,unavailable:null,johnny:null};
 async function attempt(key,fn){try{result[key]=await fn();}catch(_){result[key]=null;}}
 await attempt('ownership',async()=>{
  const groups=await loadGroups();
  const reviews=groups.filter(g=>g.ownership_disputed||g.ownership_incomplete||g.pending_claim_id);
  return {total:reviews.length,ready:reviews.filter(g=>g.can_reconcile&&!g.pending_claim_id).length,blocked:reviews.filter(g=>!g.can_reconcile||g.pending_claim_id).length,pending:reviews.filter(g=>g.pending_claim_id).length};
 });
 await attempt('archived',async()=>{
  const [[r]]=await db.query("SELECT COUNT(DISTINCT id) n FROM crm_v_master_clients WHERE is_active=0 OR lifecycle_status='archived'");
  return {total:scalar(r,'n')};
 });
 await attempt('unavailable',async()=>{
  const bad="(s.id IS NULL OR s.deleted_at IS NOT NULL OR s.is_active<>1)";
  const [[r]]=await db.query("SELECT (SELECT COUNT(*) FROM client_assignments a JOIN clients c ON c.id=a.client_id AND c.is_active=1 LEFT JOIN staff_users s ON s.id=a.assigned_staff_id WHERE a.is_active=1 AND a.assigned_staff_id IS NOT NULL AND "+bad+") AS line_count,(SELECT COUNT(*) FROM customer_accounts a LEFT JOIN staff_users s ON s.id=a.assigned_staff_id WHERE a.account_status IN ('active','provisional') AND a.assigned_staff_id IS NOT NULL AND "+bad+") accounts,(SELECT COUNT(*) FROM fixed_accounts f LEFT JOIN staff_users s ON s.id=f.assigned_staff_id WHERE COALESCE(f.account_status,'') NOT IN ('inactive','cancelled') AND f.assigned_staff_id IS NOT NULL AND "+bad+") fixed_count,(SELECT COUNT(*) FROM staff_tasks t LEFT JOIN staff_users s ON s.id=t.assigned_to WHERE t.status IN ('unread','seen','in_progress') AND t.assigned_to IS NOT NULL AND "+bad+") tasks,(SELECT COUNT(*) FROM tk2m_upgrade_worklists w JOIN tk2m_upgrade_worklist_items i ON i.worklist_id=w.id LEFT JOIN staff_users s ON s.id=w.recipient_staff_id WHERE i.status NOT IN ('upgraded','declined') AND "+bad+") upgrades");
  return {lines:scalar(r,'line_count'),accounts:scalar(r,'accounts'),fixed:scalar(r,'fixed_count'),tasks:scalar(r,'tasks'),upgrades:scalar(r,'upgrades')};
 });
 await attempt('johnny',async()=>{
  const all=johnny.groups(await johnny.load(db));
  return {groups:all.length,lines:all.reduce((n,g)=>n+g.lines.length,0),ready:all.filter(g=>g.eligible).reduce((n,g)=>n+g.lines.length,0),available:Number(now)<johnny.CLOSE_AT};
 });
 return result;
}
function createRouter({db,requireAuth,loadCases,loadGroups,johnny,now=Date.now}){
 const router=express.Router();
 const protectedHeaders=(req,res,next)=>{res.set({'Cache-Control':'private, no-store, max-age=0','X-Robots-Tag':'noindex, nofollow, noarchive','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'});next();};
 const guard=async(req,res,next)=>{
  try{
   if(now()>=CLOSE_AT)return res.status(410).type('text/plain').send('This temporary resolution centre has expired. Existing audit history is retained.');
   if(!OWNER_IDS.has(id(req.session?.user?.id))||req.session.user.role!=='owner')return res.sendStatus(403);
   const [[owner]]=await db.query('SELECT id,role,is_active,deleted_at FROM staff_users WHERE id=?',[id(req.session.user.id)]);
   if(!authorised(req.session.user,owner,now()))return res.sendStatus(403);
   next();
  }catch(e){next(e);}
 };
 router.get(PATH,protectedHeaders,requireAuth,guard,async(req,res,next)=>{
  try{
   const cases=await loadCases(req.session.user,db,{reviewAll:true});
   const data=queue(cases,req.query);
   const summary=await inventory(db,loadGroups,johnny,now());
   const base=res.locals.basePath||'';
   res.render('temporary-database-resolution',{layout:false,basePath:base,path:base+PATH,title:'Temporary Database Resolution Centre',data,summary,expires:'15 January 2027 (00:00 SAST)',generatedAt:new Date(now()).toLocaleString('en-ZA',{timeZone:'Africa/Johannesburg'})});
  }catch(e){next(e);}
 });
 // Case-specific read-only snapshot. The same expiring owner guard protects
 // this subroute; identifiers are resolved from canonical cases, never from
 // arbitrary client/account selections submitted by the browser.
 router.get(PATH+'/evidence/:caseId',protectedHeaders,requireAuth,guard,async(req,res,next)=>{
  try{
   const caseId=String(req.params.caseId||'');
   if(!/^[a-f0-9]{64}$/.test(caseId))return res.sendStatus(404);
   const conn=await db.getConnection();
   let item,evidence,problem='';
   try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const all=await loadCases(req.session.user,conn,{reviewAll:true});
    item=findUniqueCase(all,caseId);
    if(!item||!['duplicate_phone','identity'].includes(item.kind))return res.status(404).type('text/plain').send('Current unambiguous customer case not found.');
    try{scopeFor(item);}catch(_){problem='This case needs manual identity and relationship investigation before a bounded preservation inventory can be shown.';}
    if(!problem){
     try{evidence=await inspectPreservation(conn,item);}catch(error){problem=preservationProblem(error);}
    }
   }finally{
    try{await conn.rollback();}finally{conn.release();}
   }
   if(now()>=CLOSE_AT)return res.status(410).type('text/plain').send('This temporary resolution centre has expired.');
   const base=res.locals.basePath||'';
   res.status(problem?409:200).render('temporary-database-resolution',{layout:false,basePath:base,path:base+PATH,title:'Database Resolution Centre — preservation evidence',evidence:{item,report:evidence,problem},expires:'15 January 2027 (00:00 SAST)',generatedAt:new Date(now()).toLocaleString('en-ZA',{timeZone:'Africa/Johannesburg'})});
  }catch(e){next(e);}
 });
 router.all(PATH+'/evidence/:caseId',protectedHeaders,(req,res)=>res.status(405).type('text/plain').send('Preservation evidence is read-only.'));
 // Legacy archive provenance is a review-only report. It does not replace
 // the existing prospect restore policy or reactivate customer/contract rows.
 router.get(PATH+'/archive-evidence',protectedHeaders,requireAuth,guard,async(req,res,next)=>{
  try{
   const conn=await db.getConnection();
   let archive=null;
   try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    archive=await listArchiveEvidence(conn,{page:req.query.page,state:req.query.state});
   }catch(_){
    archive=null;
   }finally{try{await conn.rollback();}finally{conn.release();}}
   if(now()>=CLOSE_AT)return res.status(410).type('text/plain').send('This temporary resolution centre has expired.');
   const base=res.locals.basePath||'';
   res.status(archive?200:503).render('temporary-database-resolution',{layout:false,basePath:base,path:base+PATH,title:'Database Resolution Centre — archive evidence',archiveEvidence:{report:archive},expires:'15 January 2027 (00:00 SAST)',generatedAt:new Date(now()).toLocaleString('en-ZA',{timeZone:'Africa/Johannesburg'})});
  }catch(e){next(e);}
 });
 router.all(PATH+'/archive-evidence',protectedHeaders,(req,res)=>res.status(405).type('text/plain').send('Archive evidence is read-only.'));
 // Explain the transfer guards using the same fresh canonical group inventory.
 // These routes intentionally never call preview/apply or change eligibility.
 async function individualEvidence(req,res,next){
  try{
   const requested=req.params.groupId;
   if(requested!==undefined&&(!/^\d+$/.test(requested)||!id(requested)))return res.sendStatus(404);
   let result=null;
   const conn=await db.getConnection();
   try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const data=await johnny.load(conn);
    const groups=johnny.groups(data);
    result=requested===undefined?{listing:listGroups(groups,req.query.page,req.query.category)}:{detail:await attachMasterSourceLinks(conn,reportGroup(groups,requested,data.staff,johnny.SOURCE))};
   }catch(_){result=null;}
   finally{try{await conn.rollback();}finally{conn.release();}}
   if(now()>=CLOSE_AT)return res.status(410).type('text/plain').send('This temporary resolution centre has expired.');
   const base=res.locals.basePath||'';
   const status=!result?503:requested!==undefined&&!result.detail?404:result.detail?.limited?409:200;
   res.status(status).render('temporary-database-resolution',{layout:false,basePath:base,path:base+PATH,title:'Database Resolution Centre — individual allocation evidence',individualEvidence:{result,transferAvailable:now()<johnny.CLOSE_AT},expires:'15 January 2027 (00:00 SAST)',generatedAt:new Date(now()).toLocaleString('en-ZA',{timeZone:'Africa/Johannesburg'})});
  }catch(e){next(e);}
 }
 router.get(PATH+'/individual-evidence',protectedHeaders,requireAuth,guard,individualEvidence);
 router.get(PATH+'/individual-evidence/:groupId',protectedHeaders,requireAuth,guard,individualEvidence);
 router.all(PATH+'/individual-evidence',protectedHeaders,(req,res)=>res.status(405).type('text/plain').send('Individual allocation evidence is read-only.'));
 router.all(PATH+'/individual-evidence/:groupId',protectedHeaders,(req,res)=>res.status(405).type('text/plain').send('Individual allocation evidence is read-only.'));
 // No state-changing route: existing workflow guards and history stay canonical.
 router.all(PATH,protectedHeaders,(req,res)=>res.status(405).type('text/plain').send('Use the linked protected CRM workflow to record a decision.'));
 return router;
}
module.exports={PATH,CLOSE_AT,authorised,queue,inventory,createRouter};
