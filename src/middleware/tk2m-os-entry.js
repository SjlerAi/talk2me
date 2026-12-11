'use strict';
// Redirect only audited HTML read routes. APIs, downloads, POSTs, unauthenticated
// requests and unrelated environments retain their existing behavior.
// Authorization is still enforced by the original destination route.
const EXACT = new Set(['/backoffice/clients','/clients/assignment-centre','/master-register','/approvals','/backoffice','/command-centre','/upgrade-centre','/library','/backoffice/staff-usage/daily','/backoffice/staff-usage','/backoffice/staff','/backoffice/staff/new','/backoffice/contact-lists','/my-responsibilities','/upgrade-worklists','/backoffice/daily-reminders','/backoffice/reports/new-contacts']);
const RECORD = /^\/(?:customers\/[1-9]\d*\/360|fixed\/accounts\/[1-9]\d*|mobile-base\/[1-9]\d*|master-register\/(?:customer|service)\/[^/]+|backoffice\/staff\/[1-9]\d*)$/;
function entryTarget(originalUrl, basePath='') {
  if(typeof originalUrl!=='string' || !originalUrl.startsWith('/') || originalUrl.startsWith('//') || originalUrl.includes('\\')) return null;
  const origin='https://tk2m.invalid';
  let u;
  try { u=new URL(originalUrl,origin); } catch (_) { return null; }
  if(u.origin!==origin || u.username || u.password) return null;
  const path=u.pathname.replace(/\/$/,'');
  if(basePath && !path.startsWith(basePath+'/')) return null;
  const relative=path.slice(basePath.length);
  if(!EXACT.has(relative) && !RECORD.test(relative)) return null;
  if(relative.startsWith('/master-register/customer/') || relative.startsWith('/master-register/service/')) {
    let key;
    try { key=decodeURIComponent(relative.split('/').pop()); } catch (_) { return null; }
    if(!key || key.length>180 || /[\/\\\u0000-\u001f]/.test(key)) return null;
  }
  u.pathname=path;
  u.searchParams.delete('panel');
  return u.pathname+u.search;
}
function tk2mOsEntry(req,res,next) {
  if(!res.locals.isLive || req.method!=='GET' || !req.session?.user) return next();
  const destination=String(req.get('sec-fetch-dest')||'').toLowerCase();
  if(!['document','iframe'].includes(destination) || !String(req.get('accept')||'').includes('text/html')) return next();
  const basePath=res.locals.basePath||'';
  const target=entryTarget(req.originalUrl,basePath);
  if(!target) return next();
  if(destination==='iframe' && String(req.query.panel||'')==='1') return next();
  const location=destination==='iframe' ? target+(target.includes('?')?'&':'?')+'panel=1' : basePath+'/workspace?open='+encodeURIComponent(target);
  res.set('Cache-Control','private, no-store');
  return res.redirect(302,location);
}
// Presentation only: an authenticated same-origin live iframe is already
// inside the OS. Render its HTML directly in panel mode, including POST
// validation/preview responses and redirects. Never change the HTTP method
// or replay a navigation to append a query flag.
function panelModeFor(req,isLive){
  if(String(req.query?.panel||'')==='1')return true;
  if(!isLive||!req.session?.user)return false;
  return String(req.get('sec-fetch-dest')||'').toLowerCase()==='iframe'
    && String(req.get('sec-fetch-site')||'').toLowerCase()==='same-origin'
    && String(req.get('accept')||'').includes('text/html');
}
module.exports={entryTarget,tk2mOsEntry,panelModeFor};
