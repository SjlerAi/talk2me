'use strict';
const express=require('express'),svc=require('../services/tk2m-staff-client-portfolio');
const PATH='/backoffice/staff-client-portfolio';
function createRouter({db,requireAuth,businessDate}){
 const router=express.Router();
 router.get(PATH,requireAuth,async(req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','Referrer-Policy':'no-referrer'});
  const actor=req.session?.user;
  if(!['owner','manager','admin'].includes(actor?.role))return res.status(403).render('error',{title:'Access denied',message:'Management access required.'});
  try{
   const today=businessDate(),filters=svc.filters(req.query,today),report=await svc.load(db,filters,actor);
   const base=res.locals.basePath||'',panel=res.locals.panelMode?'1':'',url=(changes={})=>{const q=new URLSearchParams();for(const [k,v] of Object.entries({...report.filters,...changes})){for(const item of Array.isArray(v)?v:[v])if(item!==''&&item!=null)q.append(k,String(item));}if(panel)q.set('panel',panel);return base+PATH+'?'+q.toString();};
   res.render('tk2m-staff-client-portfolio',{title:'Staff Client Portfolio',report,today,url,portfolioPath:base+PATH});
  }catch(e){if(e.expose)return res.status(e.status).render('error',{title:'Staff Client Portfolio',message:e.message});next(e);}
 });
 return router;
}
module.exports={PATH,createRouter};
