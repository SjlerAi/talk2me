const express = require('express');
const crypto=require('node:crypto');
const delegation=require('../middleware/tk2m-staff-delegation');
const {reassignAccount,changeCanonicalOwnership}=require('../services/legacy-client-claim-decision');
const cohortLineScope=require('../services/tk2m-cohort-line-scope');
const ownership=require('../services/customer-ownership-evidence');
const reconciliationPreview=require('../services/tk2m-ownership-reconciliation-preview');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { audit } = require('../services/audit');
const { claimClient } = require('../services/client-claim');
const { bulkClaimClients } = require('../services/bulk-client-claim');
const { decodeProposal } = require('../services/approval-proposal');

const router = express.Router();
const MANAGEMENT_ROLES = ['owner', 'admin', 'manager'];

function isManagement(user) {
  return Boolean(user && MANAGEMENT_ROLES.includes(String(user.role || '').toLowerCase()));
}

function positiveId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function clean(value, max = 500) {
  return String(value || '').trim().slice(0, max);
}

function panelSuffix(req, separator = '?') {
  return String(req.body?.panel || req.query?.panel || '') === '1' ? `${separator}panel=1` : '';
}

function normaliseAccount(value) {
  return String(value || '').replace(/\s+/g, '').toUpperCase();
}

function accountKey(record) {
  const account = normaliseAccount(record.account_number || record.client_account_number);
  if (account) return `account:${account}`;
  const accountId = positiveId(record.account_id);
  if (accountId) return `account-id:${accountId}`;
  return `client:${positiveId(record.client_id) || positiveId(record.id) || 'unknown'}`;
}

function mainRecordScore(row) {
  let score = 0;
  if (String(row.account_authority_status || '') === 'confirmed') score += 100;
  if (String(row.lifecycle_status || '') === 'client') score += 20;
  if (String(row.line_status || '') === 'active') score += 10;
  if (clean(row.main_contact_name)) score += 5;
  if (clean(row.client_name)) score += 2;
  return score;
}

function selectMainRecord(rows) {
  return [...rows].sort((a, b) => {
    const scoreDifference = mainRecordScore(b) - mainRecordScore(a);
    if (scoreDifference) return scoreDifference;
    return Number(a.id) - Number(b.id);
  })[0];
}

function requestDetails(row) {
  try {
    const proposed = decodeProposal(row.proposed_data_json);
    if (!proposed) throw new Error('Malformed proposal');
    return {
      ...row,
      linked_line_count: Number(proposed.linked_line_count || 1),
      linked_client_ids: Array.isArray(proposed.linked_client_ids) ? proposed.linked_client_ids : []
    };
  } catch (_) {
    return { ...row, linked_line_count: 1, linked_client_ids: [] };
  }
}

function parseProposal(value) {
  return decodeProposal(value) || {};
}

async function loadAccountGroups({includeRevision=false,database=db}={}) {
  const [clientRows] = await database.query(`SELECT c.id,c.account_id,c.account_number,c.client_name,c.cell_number,c.email,c.city_town,
      c.lifecycle_status,c.line_status,c.next_upgrade_date,c.created_at,c.account_authority_status,c.main_contact_name
    FROM clients c
    WHERE c.is_active=1
    ORDER BY c.id`);

  const [assignmentRows] = await database.query(`SELECT a.id,a.client_id,a.account_number,a.assigned_staff_id,a.updated_at,
      c.account_id,c.account_number client_account_number,s.full_name assigned_staff_name
    FROM client_assignments a
    LEFT JOIN clients c ON c.id=a.client_id
    LEFT JOIN staff_users s ON s.id=a.assigned_staff_id
    WHERE a.is_active=1
    ORDER BY a.client_id,a.id`);

  const [accountRows]=await database.query(`SELECT a.id,a.account_number,a.account_number_normalised,a.account_status,a.assigned_staff_id,a.display_name,a.assignment_confirmed_at,s.full_name assigned_staff_name
    FROM customer_accounts a LEFT JOIN staff_users s ON s.id=a.assigned_staff_id ORDER BY a.id`);
  const [fixedRows]=await database.query(`SELECT f.id,f.account_id,f.account_number,f.account_number_normalised,f.linked_mobile_account_number,f.linked_client_id,f.account_status,f.assigned_staff_id,f.customer_name,s.full_name assigned_staff_name
    FROM fixed_accounts f LEFT JOIN staff_users s ON s.id=f.assigned_staff_id ORDER BY f.id`);

  const [pendingRows] = await database.query(`SELECT r.id,r.request_type,r.record_id,r.client_id,r.account_number,r.requested_by,r.status,r.created_at,
      c.account_id,c.account_number client_account_number,u.full_name pending_requested_by_name
    FROM data_change_requests r
    LEFT JOIN clients c ON c.id=r.client_id
    LEFT JOIN staff_users u ON u.id=r.requested_by
    WHERE r.request_type IN ('claim_client','claim_account') AND r.status IN ('pending_manager','pending_owner')
    ORDER BY r.created_at,r.id`);

  // Index all evidence, not just the newest assignment row. An account can
  // be referenced by its number, canonical ID or an explicit linked line.
  const index=(rows,keys)=>{const map=new Map();for(const row of rows)for(const key of new Set(keys(row).filter(Boolean))){if(!map.has(key))map.set(key,[]);map.get(key).push(row);}return map;};
  const numberKey=value=>ownership.number(value)?'account:'+ownership.number(value):null;
  const idKey=value=>ownership.id(value)?'account-id:'+ownership.id(value):null;
  const clientKey=value=>ownership.id(value)?'client:'+ownership.id(value):null;
  const accounts=index(accountRows,r=>[numberKey(r.account_number),numberKey(r.account_number_normalised),idKey(r.id)]);
  const assignments=index(assignmentRows,r=>[numberKey(r.account_number),numberKey(r.client_account_number),idKey(r.account_id),clientKey(r.client_id)]);
  const fixed=index(fixedRows,r=>[numberKey(r.account_number),numberKey(r.account_number_normalised),numberKey(r.linked_mobile_account_number),idKey(r.account_id),clientKey(r.linked_client_id)]);
  const claims=index(pendingRows,r=>[numberKey(r.account_number),numberKey(r.client_account_number),idKey(r.account_id),clientKey(r.client_id),r.request_type==='claim_account'?idKey(r.record_id):null]);
  const matches=(map,keys)=>[...new Map(keys.flatMap(k=>map.get(k)||[]).map(r=>[Number(r.id),r])).values()];

  // Group inconsistent canonical links together for review, not for merging.
  // A contradictory number must never appear as a second actionable account.
  const parent=clientRows.map((_,i)=>i),byKey=new Map();
  function root(i){while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i];}return i;}
  for(let i=0;i<clientRows.length;i++){
    const row=clientRows[i];
    for(const k of [numberKey(row.account_number),idKey(row.account_id)].filter(Boolean)){
      if(byKey.has(k))parent[root(i)]=root(byKey.get(k));
      else byKey.set(k,i);
    }
  }
  const groupedRows=new Map();
  clientRows.forEach((row,i)=>{const k=root(i);if(!groupedRows.has(k))groupedRows.set(k,[]);groupedRows.get(k).push(row);});

  const mixedAccounts=new Set();
  const directByAccount=new Map();
  for(const row of assignmentRows){const a=ownership.id(row.account_id),s=ownership.id(row.assigned_staff_id);if(!a||!s)continue;if(!directByAccount.has(a))directByAccount.set(a,new Set());directByAccount.get(a).add(s);if(directByAccount.get(a).size>1)mixedAccounts.add(a);}
  const [lineMarkers]=mixedAccounts.size?await database.query("SELECT id,staff_id,action_type,entity_id,after_json FROM audit_log WHERE entity_type='customer_accounts' AND action_type=? AND entity_id IN (?) ORDER BY id",[cohortLineScope.ACTION,[...mixedAccounts]]):[[]];
  const groups = [],coveredFixed=new Set();
  function makeGroup(key,rows,canonical=null){
    const main=rows.length?selectMainRecord(rows):{id:null,client_name:canonical?.display_name||'Fixed account',lifecycle_status:'fixed'};
    const accountNumber=rows.map(row=>clean(row.account_number)).find(Boolean)||canonical?.account_number||null;
    const keys=[key,numberKey(accountNumber),idKey(canonical?.id),...rows.flatMap(r=>[numberKey(r.account_number),idKey(r.account_id),clientKey(r.id)])].filter(Boolean);
    const relatedFixed=matches(fixed,keys),relatedAccounts=matches(accounts,keys);
    const pendingClaims=matches(claims,keys).sort((a,b)=>Number(a.id)-Number(b.id));
    const input={clients:rows,accounts:relatedAccounts,assignments:matches(assignments,keys),fixedAccounts:relatedFixed,accountNumber,pendingClaims};
    const evidence=ownership.inspect(input),pending=pendingClaims[0]||null;
    const marker=cohortLineScope.scopedMarker(lineMarkers,evidence.account?.id);
    const intentionalSplit=Boolean(evidence.disputed&&evidence.verified&&!evidence.issues.length&&!evidence.fixedCount&&input.assignments.length===rows.length&&rows.every(r=>input.assignments.filter(a=>ownership.id(a.client_id)===ownership.id(r.id)).length===1)&&marker&&cohortLineScope.validMarker(marker,evidence.account,input.assignments));
    relatedFixed.forEach(f=>coveredFixed.add(Number(f.id)));
    const assignment=!evidence.disputed&&evidence.owners.length===1?evidence.owners[0]:null;
    groups.push({
      ...main,
      account_number: accountNumber,
      account_group_key: key,
      linked_line_count: rows.length,
      linked_client_ids: rows.map(row => Number(row.id)),
      linked_mobile_numbers: [...new Set(rows.map(row => clean(row.cell_number)).filter(Boolean))],
      assigned_staff_id: assignment?.id || null,
      assigned_staff_name: assignment?(assignment.name||'Staff member #'+assignment.id):null,
      ownership_disputed:evidence.disputed&&!intentionalSplit,
      intentional_line_allocation:intentionalSplit,
      ownership_evidence:evidence.owners,
      ownership_issues:evidence.issues,
      linked_fixed_count:evidence.fixedCount,
      fixed_only:rows.length===0,
      fixed_record_id:relatedFixed.find(ownership.activeFixed)?.id||null,
      canonical_account_id:evidence.account?.id||null,
      ownership_revision:includeRevision&&evidence.verified?ownership.revision(input):null,
      ownership_incomplete:evidence.incomplete,
      ownership_verified:evidence.verified,
      can_reallocate:!evidence.disputed&&evidence.verified,
      can_reconcile:!intentionalSplit&&evidence.verified&&(evidence.disputed||evidence.incomplete),
      pending_claim_count:pendingClaims.length,
      pending_claim_id: pending?.id || null,
      pending_requested_by: pending?.requested_by || null,
      pending_requested_by_name: pending?.pending_requested_by_name || null,
      pending_requested_at: pending?.created_at || null,
      search_text: [...rows.flatMap(row => [row.client_name,row.cell_number,row.email,row.account_number,row.city_town,row.main_contact_name]),accountNumber,evidence.account?.display_name,...relatedFixed.map(f=>f.customer_name)]
        .filter(Boolean).join(' ').toLowerCase()
    });
  }
  for(const rows of groupedRows.values())makeGroup(accountKey(rows[0]),rows);
  // Include canonical fixed-only accounts in management, assigned and review
  // views, without fabricating a mobile client ID for the staff bulk form.
  const mobileCanonical=new Set(groups.map(g=>Number(g.canonical_account_id)).filter(Boolean));
  for(const account of accountRows){
    if(mobileCanonical.has(Number(account.id)))continue;
    const k=numberKey(account.account_number),keys=[k,idKey(account.id)].filter(Boolean);
    const rows=matches(fixed,keys).filter(ownership.activeFixed);
    if(rows.some(f=>!coveredFixed.has(Number(f.id))))makeGroup(k||idKey(account.id),[],account);
  }
  return groups;
}

async function unassignedCount() {
  const groups = await loadAccountGroups();
  return groups.filter(group => !group.fixed_only&&!group.assigned_staff_id&&!group.ownership_disputed&&!group.intentional_line_allocation).length;
}

router.use(async (req, res, next) => {
  res.locals.unassignedClientCount = 0;
  if (!req.session?.user || req.path !== '/workspace') return next();
  try {
    res.locals.unassignedClientCount = await unassignedCount();
    next();
  } catch (error) {
    next(error);
  }
});

router.get('/api/client-assignments/status', requireAuth, async (req, res, next) => {
  try {
    const userId = Number(req.session.user.id);
    const groups = await loadAccountGroups();
    const [[requests]] = await db.execute(`SELECT COUNT(*) total FROM data_change_requests
      WHERE request_type IN ('claim_client','claim_account') AND requested_by=:userId AND status IN ('pending_manager','pending_owner')`, { userId });
    res.json({
      ok: true,
      unassignedCount: groups.filter(group => !group.fixed_only&&!group.assigned_staff_id&&!group.ownership_disputed&&!group.intentional_line_allocation).length,
      myClientCount: groups.filter(group => Number(group.assigned_staff_id) === userId).length,
      myPendingClaimCount: Number(requests?.total || 0)
    });
  } catch (error) {
    next(error);
  }
});

router.get('/clients/assignment-centre', requireAuth, async (req, res, next) => {
  try {
    const userId = Number(req.session.user.id);
    const management = isManagement(req.session.user);
    const canAssign=await delegation.has(req,res,'customers.assign',{log:false});
    const canResolve=await delegation.has(req,res,'ownership.resolve',{log:false});
    const canReviewOwnership=management||canResolve||canAssign;
    const allowed = ['unassigned', 'mine', 'requests', 'pending', 'all','manage','review'];
    let view = allowed.includes(String(req.query.view || '')) ? String(req.query.view) : 'unassigned';
    if (!management && ['pending', 'all'].includes(view)) view = 'unassigned';
    if(view==='review'&&!canReviewOwnership)return res.sendStatus(403);
    const proposalRequested=String(req.query.proposal||'')==='1';
    const canPreviewOwnership=req.session.user.role==='owner'&&canResolve;
    const integrityFocus=String(req.query.focus||'')==='integrity';
    if(integrityFocus&&!proposalRequested)return res.sendStatus(403);
    if(proposalRequested&&(!canPreviewOwnership||!reconciliationPreview.isOwnerPreview(req.session.user,view,true)))return res.sendStatus(403);
    if(view==='manage'&&!canAssign)return res.status(403).render('error',{title:'Access denied',message:'Account reassignment has not been granted.'});
    const q = clean(req.query.q, 200);
    let assignmentStaff=[];
    if(view==='manage'||(view==='review'&&canResolve)){
      res.set('Cache-Control','private, no-store');
      if(!req.session.assignmentManagementCsrf)req.session.assignmentManagementCsrf=crypto.randomBytes(32).toString('hex');
      [assignmentStaff]=await db.query('SELECT id,full_name,role FROM staff_users WHERE is_active=1 AND deleted_at IS NULL ORDER BY full_name,id');
      if(!['owner','manager'].includes(req.session.user.role))assignmentStaff=assignmentStaff.filter(x=>Number(x.id)!==userId&&x.role!=='owner');
    }
    let clients = [];
    let requests = [];
    let ownershipProposal=null,groups;
    if(proposalRequested){
      res.set('Cache-Control','private, no-store');
      const result=await reconciliationPreview.readPreview(db,loadAccountGroups);
      groups=result.groups;ownershipProposal=result.proposal;
    }else groups=await loadAccountGroups({includeRevision:view==='manage'||view==='review'});

    if (view === 'requests') {
      [requests] = await db.execute(`SELECT r.*,c.client_name,c.cell_number,c.email,c.city_town,
          reviewer.full_name reviewed_by_name
        FROM data_change_requests r
        LEFT JOIN clients c ON c.id=r.client_id
        LEFT JOIN staff_users reviewer ON reviewer.id=r.reviewed_by
        WHERE r.request_type IN ('claim_client','claim_account') AND r.requested_by=:userId
        ORDER BY r.created_at DESC LIMIT 500`, { userId });
      requests = requests.map(requestDetails);
    } else if (view === 'pending') {
      [requests] = await db.execute(`SELECT r.*,c.client_name,c.cell_number,c.email,c.city_town,
          requester.full_name requested_by_name
        FROM data_change_requests r
        LEFT JOIN clients c ON c.id=r.client_id
        JOIN staff_users requester ON requester.id=r.requested_by
        WHERE r.request_type IN ('claim_client','claim_account') AND r.status IN ('pending_manager','pending_owner')
        ORDER BY r.created_at LIMIT 500`);
      requests = requests.map(requestDetails);
    } else {
      clients = groups.filter(group => {
        if (view === 'unassigned' && (group.fixed_only||group.assigned_staff_id||group.ownership_disputed||group.intentional_line_allocation)) return false;
        if (view === 'mine' && Number(group.assigned_staff_id) !== userId) return false;
        if (view === 'all' && !group.assigned_staff_id&&!group.ownership_disputed&&!group.intentional_line_allocation) return false;
        if (view === 'review' && (integrityFocus?!ownershipProposal?.integrity.byGroup.has(group):!group.ownership_disputed&&!group.ownership_incomplete&&!group.pending_claim_id)) return false;
        if(view==='manage'&&!q)return false;
        if (q && !group.search_text.includes(q.toLowerCase())) return false;
        return true;
      }).sort((a, b) => {
        if (Boolean(a.pending_claim_id) !== Boolean(b.pending_claim_id)) return a.pending_claim_id ? 1 : -1;
        return String(a.client_name || '').localeCompare(String(b.client_name || '')) || Number(a.id) - Number(b.id);
      }).slice(0, view==='manage'?100:1000);
    }

    const [[requestCounts]] = await db.execute(`SELECT
      SUM(requested_by=:userId AND status IN ('pending_manager','pending_owner')) requests_count,
      SUM(status IN ('pending_manager','pending_owner')) pending_count
      FROM data_change_requests WHERE request_type IN ('claim_client','claim_account')`, { userId });

    const counts = {
      unassigned_count: groups.filter(group => !group.fixed_only&&!group.assigned_staff_id&&!group.ownership_disputed&&!group.intentional_line_allocation).length,
      mine_count: groups.filter(group => Number(group.assigned_staff_id) === userId).length,
      requests_count: Number(requestCounts?.requests_count || 0),
      pending_count: Number(requestCounts?.pending_count || 0),
      assigned_count: groups.filter(group => group.assigned_staff_id).length,
      ownership_review_count:groups.filter(group=>group.ownership_disputed||group.ownership_incomplete||group.pending_claim_id).length
    };

    res.render('client-assignment-centre', {
      title: 'Client Assignment Centre',
      view,
      q,
      clients,
      requests,
      counts,
      isManagement: management,
      canAssign,canResolve,canReviewOwnership,canPreviewOwnership,ownershipProposal,integrityFocus,assignmentStaff,assignmentCsrf:req.session.assignmentManagementCsrf||'',reassigned:req.query.reassigned==='1',assignmentError:clean(req.query.assignment_error,500),
      requested: req.query.requested,
      claimed: req.query.claimed,
      conflict: req.query.conflict,
      conflictOwner: clean(req.query.owner, 255),
      conflictAlreadyResolved: req.query.conflict_resolved==='1',
      reviewed: req.query.reviewed,
      bulkResult: {
        complete: String(req.query.bulk_complete || '') === '1',
        selected: Number(req.query.selected || 0),
        claimed: Number(req.query.claimed_count || 0),
        alreadyMine: Number(req.query.already_mine || 0),
        conflicts: Number(req.query.conflicts || 0),
        resolvedConflicts: Number(req.query.resolved_conflicts || 0),
        failed: Number(req.query.failed || 0),
        error: clean(req.query.bulk_error, 255)
      },
      focusRequest: positiveId(req.query.focus_request)
    });
  } catch (error) {
    next(error);
  }
});

router.post('/accounts/:id/ownership',requireAuth,async(req,res,next)=>{
  const a=req.body?.csrf,b=req.session.assignmentManagementCsrf;
  if(typeof a!=='string'||typeof b!=='string'||!/^[a-f0-9]{64}$/.test(a)||!/^[a-f0-9]{64}$/.test(b)||!crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex')))return res.sendStatus(403);
  if(req.body.confirm!=='1')return res.status(400).render('error',{title:'Confirmation required',message:'Confirm the complete account ownership decision before saving.'});
  const operation=String(req.body.operation||'');
  const query=new URLSearchParams({view:operation==='reconcile'?'review':'manage',q:clean(req.body.q,200)});
  if(String(req.body.panel||'')==='1')query.set('panel','1');
  try{
    await changeCanonicalOwnership(req.params.id,req.body.staff_id,{user:req.session.user,allowDelegated:delegation.enabled(res),reason:req.body.reason,operation,revision:req.body.ownership_revision});
    query.set('reassigned','1');
  }catch(e){
    if(e.statusCode===403)return res.sendStatus(403);
    if(!e.statusCode)return next(e);
    query.set('assignment_error',e.message);
  }
  return res.redirect(res.locals.basePath+'/clients/assignment-centre?'+query.toString());
});

router.post('/clients/:id/reassign', requireAuth, async (req,res,next)=>{
  const a=req.body?.csrf,b=req.session.assignmentManagementCsrf;
  if(typeof a!=='string'||typeof b!=='string'||!/^[a-f0-9]{64}$/.test(a)||!/^[a-f0-9]{64}$/.test(b)||!crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex')))return res.sendStatus(403);
  if(req.body.confirm!=='1')return res.status(400).render('error',{title:'Confirmation required',message:'Confirm all linked customer lines before saving.'});
  const query=new URLSearchParams({view:'manage',q:clean(req.body.q,200)});
  if(String(req.body.panel||'')==='1')query.set('panel','1');
  try{
    await reassignAccount(req.params.id,req.body.staff_id,{user:req.session.user,allowDelegated:delegation.enabled(res),reason:req.body.reason,expectedClientIds:req.body.expected_client_ids,expectedAccount:req.body.expected_account,expectedOwner:req.body.expected_owner});
    query.set('reassigned','1');
  }catch(e){
    if(e.statusCode===403)return res.sendStatus(403);
    if(!e.statusCode)return next(e);
    query.set('assignment_error',e.message);
  }
  return res.redirect(res.locals.basePath+'/clients/assignment-centre?'+query.toString());
});

router.post('/clients/bulk-claim', requireAuth, async (req, res, next) => {
  try {
    const summary = await bulkClaimClients(req.body.client_ids, {
      claimant: { id: req.session.user.id, name: req.session.user.full_name },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      basePath: res.locals.basePath
    });
    const query = new URLSearchParams({
      view: 'unassigned',
      bulk_complete: '1',
      selected: String(summary.selected),
      claimed_count: String(summary.claimed),
      already_mine: String(summary.alreadyMine),
      conflicts: String(summary.conflicts),
      resolved_conflicts: String(summary.resolvedConflicts),
      failed: String(summary.failed)
    });
    const q = clean(req.body.q, 200);
    if (q) query.set('q', q);
    if (String(req.body.panel || '') === '1') query.set('panel', '1');
    return res.redirect(`${res.locals.basePath}/clients/assignment-centre?${query.toString()}`);
  } catch (error) {
    if (error.statusCode === 400) {
      const query = new URLSearchParams({ view: 'unassigned', bulk_error: error.message });
      const q = clean(req.body.q, 200);
      if (q) query.set('q', q);
      if (String(req.body.panel || '') === '1') query.set('panel', '1');
      return res.redirect(`${res.locals.basePath}/clients/assignment-centre?${query.toString()}`);
    }
    return next(error);
  }
});

router.post('/clients/:id/request-claim', requireAuth, async (req, res, next) => {
  const requestedClientId = positiveId(req.params.id);
  if (!requestedClientId) return next();
  try {
    const result = await claimClient(requestedClientId, {
      claimant: { id: req.session.user.id, name: req.session.user.full_name },
      newDisputeReason: req.body.new_dispute_reason,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      basePath: res.locals.basePath
    });
    if (result.status === 'conflict') {
      const query = new URLSearchParams({
        view: 'unassigned',
        conflict: '1',
        owner: result.currentAssigneeName
      });
      if(result.alreadyResolved)query.set('conflict_resolved','1');
      if (String(req.body.panel || '') === '1') query.set('panel', '1');
      return res.redirect(`${res.locals.basePath}/clients/assignment-centre?${query.toString()}`);
    }
    res.redirect(`${res.locals.basePath}/clients/assignment-centre?view=mine&claimed=1${panelSuffix(req, '&')}`);
  } catch (error) {
    if (!error.code) return res.status(409).render('error', { title: 'Client could not be claimed', message: error.message });
    next(error);
  }
});

// Compatibility endpoint: never let a legacy form bypass the verified
// conflict decision, recipient selection, revision and confirmation controls.
router.post('/client-claims/:id/owner-decision',requireAuth,async(req,res,next)=>{
  try{
    if(req.session.user.role!=='owner')return res.sendStatus(403);
    return res.redirect(303,res.locals.basePath+'/approvals?tab=client_claims'+panelSuffix(req,'&'));
  }catch(e){next(e);}
});

module.exports = router;
// Shared read-only evidence inventory for the temporary owner workspace.
module.exports.loadAccountGroups = loadAccountGroups;
