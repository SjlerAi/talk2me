'use strict';
const {OPS,loadReport}=require('../services/tk2m-release-receipt');
// No delegation, file selector, shell, write operation or customer data.
function createHandler({db,worker,businessDate,read=loadReport,ops=OPS}) {
  return async (req,res)=>{
    res.set('Cache-Control','private, no-store');
    res.set('X-Content-Type-Options','nosniff');
    const user=req.session?.user;
    if(!user || req.session.loginDate!==businessDate())return res.status(401).json({error:'Owner sign-in required'});
    if(user.role!=='owner')return res.status(403).json({error:'Owner access required'});
    if(!req.secure)return res.status(403).json({error:'HTTPS required'});
    if(req.method!=='GET' && req.method!=='HEAD')return res.status(405).json({error:'Read only'});
    if(Object.keys(req.query||{}).length)return res.status(400).json({error:'No query parameters accepted'});
    if(!Number.isSafeInteger(Number(user.id))||Number(user.id)<=0)return res.status(403).json({error:'Owner access required'});
    try {
      const [rows]=await db.execute("SELECT id FROM staff_users WHERE id=:id AND role='owner' AND is_active=1 LIMIT 1",{id:Number(user.id)});
      if(rows.length!==1)return res.status(403).json({error:'Owner access required'});
      const report=read(ops,worker);
      return res.json(report);
    } catch (_) {
      return res.status(503).json({error:'Verified release receipt unavailable'});
    }
  };
}
module.exports={createHandler};
