'use strict';
// The durable owner audit event records an intentional, original-cohort line
// allocation. Direct assignment rows remain the source of actual staff ownership.
// The historical scope marker never grants account-wide access and is retained
// after later reunification. Existing unmarked account rules stay unchanged.
const ACTION='tk2m_cohort_line_allocated', COHORT='johnny-gerda-2026-12-12';
const safeExpr=x=>{if(!/^(?:[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*|:[A-Za-z_][A-Za-z0-9_]*)$/.test(x))throw Error('Invalid internal SQL identifier');return x;};
function markerPredicate(alias){
 return alias+".entity_type='customer_accounts' AND "+alias+".action_type='"+ACTION+"' AND "+alias+".staff_id IN (1,9) AND JSON_UNQUOTE(JSON_EXTRACT("+alias+".after_json,'$.cohort'))='"+COHORT+"'";
}
function accountScopedSql(accountExpr){
 return "EXISTS (SELECT 1 FROM audit_log tls_scope WHERE tls_scope.entity_id="+safeExpr(accountExpr)+" AND "+markerPredicate('tls_scope')+")";
}
function clientScopedSql(clientExpr){
 return "EXISTS (SELECT 1 FROM clients tls_client JOIN audit_log tls_scope ON tls_scope.entity_id=tls_client.account_id AND "+markerPredicate('tls_scope')+" WHERE tls_client.id="+safeExpr(clientExpr)+")";
}
function directOwnerSql(clientExpr,staffExpr){
 return 'EXISTS (SELECT 1 FROM client_assignments tls_direct WHERE tls_direct.client_id='+safeExpr(clientExpr)+' AND tls_direct.is_active=1 AND tls_direct.assigned_staff_id='+safeExpr(staffExpr)+') AND NOT EXISTS (SELECT 1 FROM client_assignments tls_other WHERE tls_other.client_id='+safeExpr(clientExpr)+' AND tls_other.is_active=1 AND tls_other.assigned_staff_id<>'+safeExpr(staffExpr)+')';
}
function fallbackGuard(assignmentAlias,clientAlias='c'){
 return "NOT "+clientScopedSql(clientAlias+'.id')+" AND NOT "+clientScopedSql(assignmentAlias+'.client_id');
}
function exactMatch(assignmentAlias,clientAlias='c',accountPredicate){
 return '('+assignmentAlias+'.client_id='+clientAlias+'.id OR ('+accountPredicate+' AND '+fallbackGuard(assignmentAlias,clientAlias)+'))';
}
function scopedMarker(rows,accountId){
 return rows.filter(r=>Number(r.entity_id)===Number(accountId)&&r.action_type===ACTION).sort((a,b)=>Number(b.id)-Number(a.id))[0]||null;
}
function mapping(assignments){
 return assignments.map(a=>[Number(a.client_id),Number(a.assigned_staff_id)]).sort((a,b)=>a[0]-b[0]);
}
function validMarker(marker,account,assignments){
 if(!marker||![1,9].includes(Number(marker.staff_id)))return false;
 let state;try{state=typeof marker.after_json==='string'?JSON.parse(marker.after_json):marker.after_json;}catch(_){return false;}
 return state?.version===1&&state.cohort===COHORT&&Number(state.account_id)===Number(account?.id)&&Number(state.canonical_owner_id)===Number(account?.assigned_staff_id)&&Array.isArray(state.line_assignments)&&JSON.stringify(state.line_assignments)===JSON.stringify(mapping(assignments));
}
async function assertScopedLineAccess(conn,clientId,user){
 if(['owner','manager','admin'].includes(String(user?.role||'').toLowerCase()))return true;
 const staffId=Number(user?.id);
 if(!Number.isSafeInteger(staffId)||staffId<=0)return false;
 const [[row]]=await conn.execute(`SELECT (${clientScopedSql('c.id')}) scoped,(${directOwnerSql('c.id',':staffId')}) assigned FROM clients c WHERE c.id=:clientId`,{clientId,staffId});
 return !row||!Number(row.scoped)||Boolean(Number(row.assigned));
}
function routeGuard(db){
 return async(req,res,next)=>{
  const user=req.session?.user;
  if(!user||['owner','manager','admin'].includes(String(user.role||'').toLowerCase()))return next();
  const match=String(req.path||'').match(/^\/(?:customers|clients|backoffice\/clients)\/([1-9]\d*)(?:\/|$)/);
  if(!match)return next();
  try{
   const clientId=Number(match[1]);
   if(!Number.isSafeInteger(clientId)||!await assertScopedLineAccess(db,clientId,user)){
    res.set('Cache-Control','private, no-store');return res.status(403).render('error',{title:'Access denied',message:'This individual line is assigned to another staff member.'});
   }
   next();
  }catch(e){next(e);}
 };
}
async function rejectMixedAccountWrite(conn,accounts,assignments){
 // Normal, unmarked account reconciliation is unchanged. An owner-confirmed
 // mixed line portfolio must be changed in its scoped workspace, not flattened
 // by a generic claim/ownership resolution.
 if(new Set(assignments.map(a=>Number(a.assigned_staff_id)).filter(Boolean)).size<2)return;
 const ids=[...new Set(accounts.map(a=>Number(a.id)).filter(n=>Number.isSafeInteger(n)&&n>0))];
 if(!ids.length)return;
 const [rows]=await conn.query("SELECT id FROM audit_log WHERE entity_type='customer_accounts' AND action_type=? AND entity_id IN (?) AND JSON_UNQUOTE(JSON_EXTRACT(after_json,'$.cohort'))=? LIMIT 1 FOR UPDATE",[ACTION,ids,COHORT]);
 if(rows.length)throw Object.assign(new Error('This account has intentional line allocations from the original Johnny to Gerda batch. Use the protected allocation workspace to change them.'),{status:409,statusCode:409,expose:true});
}
module.exports={ACTION,COHORT,accountScopedSql,clientScopedSql,directOwnerSql,fallbackGuard,exactMatch,scopedMarker,mapping,validMarker,assertScopedLineAccess,routeGuard,rejectMixedAccountWrite};
