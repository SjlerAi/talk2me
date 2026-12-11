const express = require('express');
const crypto = require('node:crypto');
const { resolveOwnershipConflicts, LEGACY_TITLE, extractLegacyClaimRequestId } = require('../services/legacy-client-claim-decision');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const delegation=require('../middleware/tk2m-staff-delegation');
const routine=require('../services/tk2m-approval-responsibilities');
async function conflictGrant(req,res){
  if(!delegation.enabled(res)||!['staff','admin'].includes(req.session.user?.role))return false;
  try{return await require('../services/tk2m-staff-delegations').allowed(db,req.session.user,'ownership.resolve');}
  catch(e){if(e.code==='ER_NO_SUCH_TABLE')return false;throw e;}
}
const { taskWorklistId } = require('../services/tk2m-upgrade-worklists');
const {decodeProposal,ownershipConflict,requiresOwner,isClientClaim}=require('../services/approval-proposal');
const {
  canAccessGeneralApprovals,
  canAccessProvisionalApproval,
  isProvisionalAccountRequest,
  provisionalRequestType
} = require('../services/provisional-account-approval');

const router = express.Router();
const PENDING_STATUSES = "('pending_manager','pending_owner')";

function isManagement(user) {
  return canAccessProvisionalApproval(user);
}

function clean(value, max = 5000) {
  return String(value ?? '').trim().slice(0, max);
}

function parseJson(value) {
  return decodeProposal(value) || { details: 'Invalid stored request details — review required' };
}

function titleCase(value) {
  return String(value || 'request')
    .replaceAll('_', ' ')
    .replace(/\b\w/g, letter => letter.toUpperCase());
}

function flattenDetails(value, prefix = '', depth = 0) {
  if (depth > 3) return [];
  if (value == null || value === '') return [];
  if (Array.isArray(value)) {
    if (!value.length) return [];
    if (value.every(item => item == null || typeof item !== 'object')) {
      return [{ label: titleCase(prefix || 'details'), value: value.map(item => String(item ?? '')).join(', ') }];
    }
    return value.flatMap((item, index) => flattenDetails(item, `${prefix} ${index + 1}`.trim(), depth + 1));
  }
  if (typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => flattenDetails(item, prefix ? `${prefix} - ${key}` : key, depth + 1));
  }
  return [{ label: titleCase(prefix || 'details'), value: String(value) }];
}

function categoryFor(requestType, entityType, proposed = {}) {
  const type = String(requestType || '').toLowerCase();
  const entity = String(entityType || '').toLowerCase();
  if (isClientClaim(type, proposed)) return 'client_claims';
  if (type.includes('account') || entity === 'customer_accounts') return 'account_changes';
  if (/(staff|attendance|leave|permission|role|access)/.test(type) || entity.includes('staff')) return 'staff_requests';
  if (/(client|customer|mobile|fixed|line|prospect|contact|upgrade|birthday)/.test(type)
      || entity === 'clients' || entity.startsWith('fixed_')) return 'customer_changes';
  return 'other_requests';
}

function displayTypeLabel(row, category, proposed = {}) {
  if (ownershipConflict(proposed)) return 'Ownership Conflict';
  if (category === 'client_claims') return 'Client Claim';
  return titleCase(row.request_type);
}

async function loadPendingCount(user) {
  const [changeRows] = await db.query(`SELECT request_type,entity_type,proposed_data_json
    FROM data_change_requests WHERE status IN ${PENDING_STATUSES}`);
  const changes = canAccessGeneralApprovals(user)
    ? changeRows.length
    : changeRows.filter(row => isProvisionalAccountRequest(row)).length;
  let tasks = 0;
  try {
    if (!canAccessGeneralApprovals(user)) return changes;
    const [[taskRow]] = await db.query(`SELECT COUNT(*) total
      FROM staff_tasks t
      JOIN staff_task_workflow w ON w.task_id=t.id
      WHERE t.status='completed' AND w.workflow_state='awaiting_sender_ack'`);
    tasks = Number(taskRow?.total || 0);
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  return Number(changes || 0) + tasks;
}

async function loadPendingChanges(basePath, user, conflictsOnly=false, scope=null) {
  if(scope?.name==='tasks')return [];
  const customerSnapshot=scope?.name==='customer'?',c.package_name,c.handset,c.line_status,c.is_active client_active,c.updated_at client_updated_at,c.account_number current_account_number':'';
  const scopeWhere=scope?" AND r.request_type=? AND r.entity_type='clients' AND r.status='pending_manager' AND r.required_approval_role='manager' AND r.requested_by<>? AND requester.role<>'owner' AND requester.is_active=1 AND requester.deleted_at IS NULL":'';
  const [rows] = await db.query(`SELECT r.id,r.request_type,r.entity_type,r.record_id,r.client_id,r.account_number,
      r.summary,r.reason,r.proposed_data_json,r.required_approval_role,r.status,r.created_at,r.requested_by,
      requester.full_name requested_by_name,requester.role requester_role,requester.is_active requester_active,requester.deleted_at requester_deleted,c.client_name,c.cell_number,c.email,c.city_town,c.account_id client_account_id,
      COALESCE(r.account_number,c.account_number) display_account_number${customerSnapshot}
    FROM data_change_requests r
    LEFT JOIN staff_users requester ON requester.id=r.requested_by
    LEFT JOIN clients c ON c.id=r.client_id
    WHERE r.status IN ${PENDING_STATUSES}${scopeWhere}
    ORDER BY CASE WHEN r.required_approval_role='owner' THEN 0 ELSE 1 END,r.created_at,r.id
    LIMIT 1000`,scope?[scope.name==='account'?'assign_account_number':'update_client',user.id]:[]);

  return rows.filter(row=>!scope||routine.eligible(scope,row,user)&&row.requester_role!=='owner'&&Number(row.requester_active)===1&&row.requester_deleted==null).map(row => {
    const proposed = parseJson(row.proposed_data_json);
    const provisionalAccountApproval = isProvisionalAccountRequest(row, proposed);
    const linkedIds = Array.isArray(proposed.linked_client_ids) ? proposed.linked_client_ids : [];
    const affectedCount = Number(proposed.linked_line_count || linkedIds.length || 1);
    const conflict=ownershipConflict(proposed);
    const ownerOnly=requiresOwner(row,proposed);
    const category = categoryFor(row.request_type, row.entity_type, proposed);
    return {
      kind: 'change',
      category,
      id: Number(row.id),
      requestId: Number(row.id),
      requestType: row.request_type,
      typeLabel: provisionalAccountApproval
        ? `Provisional ${provisionalRequestType(proposed)}`
        : displayTypeLabel(row, category, proposed),
      title: row.summary || row.client_name || displayTypeLabel(row, category, proposed),
      customerName: row.client_name || null,
      cellphone: row.cell_number || null,
      accountNumber: row.display_account_number || proposed.account_number || null,
      town: row.city_town || null,
      requestedBy: row.requested_by_name || 'Unknown staff member',
      createdAt: row.created_at,
      reason: row.reason || null,
      requiredRole: ownerOnly ? 'owner' : (row.required_approval_role || 'manager'),
      canReview: Boolean(scope)||(!conflictsOnly && decodeProposal(row.proposed_data_json)!==null && (!ownerOnly || String(user?.role||'').toLowerCase()==='owner')),
      approvalScope:scope?.name||null,approvalRevision:scope?routine.revision(row):null,
      customerRevision:scope?.name==='customer'?routine.customerRevision({...row,id:row.client_id,account_id:row.client_account_id,account_number:row.current_account_number,is_active:row.client_active,updated_at:row.client_updated_at}):null,
      invalidProposal: decodeProposal(row.proposed_data_json)===null,
      details: flattenDetails(proposed).slice(0, 16),
      affectedCount,
      clientId: row.client_id ? Number(row.client_id) : null,
      openUrl: row.client_id ? `${basePath}/customers/${row.client_id}/360` : null,
      actionUrl: scope?`${basePath}/approvals/${row.id}/delegated-decision`:row.request_type === 'claim_client'
        ? `${basePath}/client-claims/${row.id}/${conflict ? 'owner-decision' : 'decision'}`
        : `${basePath}/approvals/${row.id}/decision`,
      ownershipConflict: conflict,
      ownershipGroup: String(row.display_account_number || proposed.account_number || '').replace(/\s+/g,'').toUpperCase() || ('id:'+(row.client_account_id || (row.request_type==='claim_account'?row.record_id:'client-'+row.client_id))),
      currentAssigneeName: conflict ? (proposed.current_assignee_name || proposed.previous_assignee_name || 'See current account') : null,
      canResolveOwnership: conflict && ['claim_client','claim_account'].includes(row.request_type) && decodeProposal(row.proposed_data_json)!==null && (conflictsOnly||['owner','manager'].includes(String(user?.role||'').toLowerCase())),
      needsAccountNumber: row.request_type === 'assign_account_number',
      provisionalAccountApproval
    };
  }).filter(item => scope ? true : conflictsOnly ? item.canResolveOwnership : canAccessGeneralApprovals(user) || item.provisionalAccountApproval);
}

async function loadTaskApprovals(basePath, user, scope=null) {
  const delegated=scope?.name==='tasks';
  if (!delegated&&!canAccessGeneralApprovals(user)) return [];
  try {
    const [rows] = await db.query(`SELECT t.id,t.type,t.title,t.message,t.completion_note,t.priority,t.created_at,t.completed_at,
        t.related_client_id,ass.full_name assigned_name,creator.full_name created_by_name,
        c.client_name,c.account_number,w.completed_at workflow_completed_at
      FROM staff_tasks t
      JOIN staff_task_workflow w ON w.task_id=t.id
      JOIN staff_users ass ON ass.id=t.assigned_to
      JOIN staff_users creator ON creator.id=t.created_by
      LEFT JOIN clients c ON c.id=t.related_client_id
      WHERE t.status='completed' AND w.workflow_state='awaiting_sender_ack'${delegated?" AND t.type='task' AND t.assigned_to<>? AND t.created_by<>? AND ass.role<>'owner' AND creator.role<>'owner' AND ass.is_active=1 AND creator.is_active=1 AND ass.deleted_at IS NULL AND creator.deleted_at IS NULL AND t.title<>?":''}
      ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
        COALESCE(w.completed_at,t.completed_at,t.created_at),t.id
      LIMIT 1000`,delegated?[user.id,user.id,LEGACY_TITLE]:[]);

    return await Promise.all(rows.filter(row=>!delegated||!extractLegacyClaimRequestId(row)).map(async row => ({
      kind: 'task',
      category: 'tasks',
      id: Number(row.id),
      requestType: row.type === 'notification' ? 'message_acknowledgement' : 'task_completion',
      typeLabel: row.type === 'notification' ? 'Message Acknowledgement' : 'Task Completion',
      title: row.title || `Task #${row.id}`,
      customerName: row.client_name || null,
      accountNumber: row.account_number || null,
      requestedBy: row.assigned_name || 'Assigned staff member',
      sentBy: row.created_by_name || 'Unknown sender',
      createdAt: row.workflow_completed_at || row.completed_at || row.created_at,
      reason: row.completion_note || row.message || null,
      requiredRole: 'sender / management',
      details: [
        { label: 'Completed By', value: row.assigned_name || 'Unknown' },
        { label: 'Sent By', value: row.created_by_name || 'Unknown' },
        ...(row.completion_note ? [{ label: 'Completion Note', value: row.completion_note }] : [])
      ],
      affectedCount: 1,
      clientId: row.related_client_id ? Number(row.related_client_id) : null,
      openUrl: `${basePath}/tasks/${row.id}`,
      acceptUrl: `${basePath}/tasks/${row.id}/accept`,
      returnUrl: await taskWorklistId(db,row) ? null : `${basePath}/tasks/${row.id}/return`
    })));
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return [];
    throw error;
  }
}

async function loadHistory(basePath, user) {
  const [changeRows] = await db.query(`SELECT r.id,r.request_type,r.entity_type,r.client_id,r.account_number,r.summary,r.reason,
      r.proposed_data_json,r.status,r.created_at,r.reviewed_at,r.applied_at,r.review_comment,
      requester.full_name requested_by_name,reviewer.full_name reviewed_by_name,
      c.client_name,c.cell_number,COALESCE(r.account_number,c.account_number) display_account_number
    FROM data_change_requests r
    LEFT JOIN staff_users requester ON requester.id=r.requested_by
    LEFT JOIN staff_users reviewer ON reviewer.id=r.reviewed_by
    LEFT JOIN clients c ON c.id=r.client_id
    WHERE r.status NOT IN ${PENDING_STATUSES}
    ORDER BY COALESCE(r.applied_at,r.reviewed_at,r.created_at) DESC,r.id DESC
    LIMIT 300`);

  const changes = changeRows.map(row => {
    const proposed = parseJson(row.proposed_data_json);
    const provisionalAccountApproval = isProvisionalAccountRequest(row, proposed);
    const category = categoryFor(row.request_type, row.entity_type, proposed);
    return {
      kind: 'history',
      category,
      id: `change-${row.id}`,
      requestId: Number(row.id),
      typeLabel: provisionalAccountApproval
        ? `Provisional ${provisionalRequestType(proposed)}`
        : displayTypeLabel(row, category, proposed),
      title: row.summary || row.client_name || displayTypeLabel(row, category, proposed),
      customerName: row.client_name || null,
      accountNumber: row.display_account_number || proposed.account_number || null,
      requestedBy: row.requested_by_name || 'Unknown staff member',
      decidedBy: row.reviewed_by_name || 'System',
      decisionAt: row.applied_at || row.reviewed_at || row.created_at,
      decision: ['applied', 'approved'].includes(String(row.status || '').toLowerCase()) ? 'Approved' : titleCase(row.status),
      comment: row.review_comment || null,
      reason: row.reason || null,
      details: flattenDetails(proposed).slice(0, 10),
      openUrl: row.client_id ? `${basePath}/customers/${row.client_id}/360` : null,
      provisionalAccountApproval
    };
  }).filter(item => canAccessGeneralApprovals(user) || item.provisionalAccountApproval);

  let tasks = [];
  try {
    if (!canAccessGeneralApprovals(user)) return changes.slice(0, 500);
    const [taskRows] = await db.query(`SELECT t.id,t.type,t.title,t.completion_note,t.related_client_id,
        ass.full_name assigned_name,creator.full_name created_by_name,reviewer.full_name reviewed_by_name,
        c.client_name,c.account_number,w.acknowledged_at,w.updated_at
      FROM staff_tasks t
      JOIN staff_task_workflow w ON w.task_id=t.id
      JOIN staff_users ass ON ass.id=t.assigned_to
      JOIN staff_users creator ON creator.id=t.created_by
      LEFT JOIN staff_users reviewer ON reviewer.id=w.acknowledged_by
      LEFT JOIN clients c ON c.id=t.related_client_id
      WHERE t.status='completed' AND w.workflow_state='accepted'
      ORDER BY COALESCE(w.acknowledged_at,w.updated_at) DESC,t.id DESC
      LIMIT 300`);
    tasks = taskRows.map(row => ({
      kind: 'history',
      category: 'tasks',
      id: `task-${row.id}`,
      typeLabel: row.type === 'notification' ? 'Message Acknowledgement' : 'Task Completion',
      title: row.title || `Task #${row.id}`,
      customerName: row.client_name || null,
      accountNumber: row.account_number || null,
      requestedBy: row.assigned_name || 'Assigned staff member',
      decidedBy: row.reviewed_by_name || row.created_by_name || 'Sender',
      decisionAt: row.acknowledged_at || row.updated_at,
      decision: 'Accepted & Archived',
      comment: row.completion_note || null,
      reason: null,
      details: [
        { label: 'Completed By', value: row.assigned_name || 'Unknown' },
        { label: 'Sent By', value: row.created_by_name || 'Unknown' }
      ],
      openUrl: `${basePath}/tasks/${row.id}`
    }));
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }

  return [...changes, ...tasks]
    .sort((a, b) => new Date(b.decisionAt || 0) - new Date(a.decisionAt || 0))
    .slice(0, 500);
}

function searchable(item) {
  return [item.requestId,item.typeLabel,item.title,item.customerName,item.cellphone,item.accountNumber,item.town,
    item.requestedBy,item.sentBy,item.decidedBy,item.reason,item.comment,
    ...(item.details || []).flatMap(detail => [detail.label,detail.value])]
    .filter(Boolean).join(' ').toLowerCase();
}

router.use(async (req, res, next) => {
  if (res.locals.approvalCentreLoaded) return next();
  res.locals.approvalCentreLoaded = true;
  res.locals.approvalCentreCount = 0;
  if (!isManagement(req.session?.user)) return next();
  try {
    res.locals.approvalCentreCount = await loadPendingCount(req.session.user);
  } catch (error) {
    console.error('Could not load approval count', error);
  }
  next();
});

router.get('/api/approvals/status', requireAuth, async (req, res, next) => {
  if (!isManagement(req.session.user)) return res.json({ ok: true, count: 0 });
  try {
    res.json({ ok: true, count: await loadPendingCount(req.session.user) });
  } catch (error) {
    next(error);
  }
});

router.get('/approvals', requireAuth, async (req, res, next) => {
  try {
    const scope=routine.scopeOf(req.query.responsibility);
    if(req.query.responsibility&&(!scope||String(req.query.tab||'')!==scope.tab))return res.sendStatus(400);
    if(scope&&(!delegation.enabled(res)||!await delegation.has(req,res,scope.key)))return res.sendStatus(403);
    const conflictsOnly=!scope&&String(req.query.tab||'')==='client_claims' && await conflictGrant(req,res);
    if(!isManagement(req.session.user)&&!conflictsOnly&&!scope)return res.status(403).render('error',{title:'Access denied',message:'Only authorised responsibilities can review approvals.'});
    if(conflictsOnly||scope)res.set('Cache-Control','private, no-store');
    const generalApprover = !scope&&!conflictsOnly&&canAccessGeneralApprovals(req.session.user);
    const allowedTabs = new Set(scope?[scope.tab]:conflictsOnly?['client_claims']:generalApprover
      ? ['all','client_claims','account_changes','customer_changes','staff_requests','tasks','other_requests','history']
      : ['all','account_changes','history']);
    const tab = allowedTabs.has(String(req.query.tab || '')) ? String(req.query.tab) : 'all';
    const q = clean(req.query.q, 200).toLowerCase();
    const basePath = res.locals.basePath || '';
    const [changes, tasks] = await Promise.all([
      loadPendingChanges(basePath, req.session.user, conflictsOnly,scope),
      (conflictsOnly||scope&&scope.name!=='tasks')?Promise.resolve([]):loadTaskApprovals(basePath, req.session.user,scope)
    ]);
    const pending = [...changes, ...tasks].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    const counts = {
      all: pending.length,
      client_claims: pending.filter(item => item.category === 'client_claims').length,
      account_changes: pending.filter(item => item.category === 'account_changes').length,
      customer_changes: pending.filter(item => item.category === 'customer_changes').length,
      staff_requests: pending.filter(item => item.category === 'staff_requests').length,
      tasks: pending.filter(item => item.category === 'tasks').length,
      other_requests: pending.filter(item => item.category === 'other_requests').length
    };

    let items;
    if (tab === 'history') {
      items = await loadHistory(basePath, req.session.user);
    } else {
      items = tab === 'all' ? pending : pending.filter(item => item.category === tab);
    }
    if (q) items = items.filter(item => searchable(item).includes(q));

    const ownershipReview = tab==='client_claims' && (conflictsOnly||['owner','manager'].includes(String(req.session.user.role||'').toLowerCase()));
    // One selectable account per canonical account number; retain individual requests in history.
    if(ownershipReview){
      const shown=new Map(), grouped=[];
      for(const item of items){
        if(!item.canResolveOwnership){grouped.push(item);continue;}
        const key=item.ownershipGroup||('request:'+item.id);
        if(shown.has(key))continue;
        const related=pending.filter(other=>other.canResolveOwnership&&other.ownershipGroup===key);
        const card={...item,competingCount:related.length,competingClaimants:[...new Set(related.map(other=>other.requestedBy))]};
        shown.set(key,card);grouped.push(card);
      }
      items=grouped;
    }
    let batchConflictStaff=[];
    if(ownershipReview && items.some(item=>item.canResolveOwnership)){
      [batchConflictStaff]=await db.query("SELECT id,full_name FROM staff_users WHERE is_active=1 ORDER BY full_name,id");
      if(!req.session.claimResolutionToken) req.session.claimResolutionToken=crypto.randomBytes(32).toString('hex');
    }
    res.render('approval-centre', {
      ownershipReview, batchConflictStaff, claimResolutionToken:req.session.claimResolutionToken||'',
      title: scope?scope.label:conflictsOnly?'Manage Conflicts':'Approval Centre', conflictsOnly,approvalScope:scope,delegatedApprovalCsrf:scope?routine.token(req):'',delegatedTaskReviewCsrf:scope?.name==='tasks'?(req.session.delegatedTaskReviewCsrf||(req.session.delegatedTaskReviewCsrf=crypto.randomBytes(32).toString('hex'))):'',
      tab,
      q: clean(req.query.q, 200),
      items,
      counts,
      totalPending: counts.all,
      updated: clean(req.query.updated, 40),
      tabs: scope?[[scope.tab,scope.label]]:conflictsOnly?[['client_claims','Manage Conflicts']]:generalApprover ? [
        ['all','All Pending'],
        ['client_claims','Client Claims'],
        ['account_changes','Account Changes'],
        ['customer_changes','Customer Changes'],
        ['staff_requests','Staff Requests'],
        ['tasks','Task Approvals'],
        ['other_requests','Other Requests'],
        ['history','History']
      ] : [
        ['all','Provisional Approvals'],
        ['account_changes','Account Changes'],
        ['history','History']
      ]
    });
  } catch (error) {
    next(error);
  }
});

// Scoped management authority: this route handles only actual client ownership conflicts.
router.post('/approvals/client-claims/resolve', requireAuth, async (req,res,next)=>{
  const baseline=['owner','manager'].includes(String(req.session.user?.role||'').toLowerCase());
  const allowDelegated=!baseline&&delegation.enabled(res);
  if(!baseline&&!allowDelegated)return res.status(403).render('error',{title:'Access denied',message:'An authorised conflict-management responsibility is required.'});
  const expected=String(req.session.claimResolutionToken||''), supplied=String(req.body.claim_resolution_token||'');
  if(!/^[a-f0-9]{64}$/.test(expected)||! /^[a-f0-9]{64}$/.test(supplied)||
      !crypto.timingSafeEqual(Buffer.from(expected),Buffer.from(supplied)))
    return res.status(403).render('error',{title:'Form expired',message:'Reload Client Claims before resolving.'});
  if(req.body.confirm_resolution!=='yes')
    return res.status(400).render('error',{title:'Confirmation required',message:'Confirm the account reassignment and closure of competing claims.'});
  try{
    const result=await resolveOwnershipConflicts(req.body.request_ids,req.body.staff_id,{
      user:req.session.user,allowDelegated,reason:req.body.reason,ipAddress:req.ip,userAgent:req.headers['user-agent']
    });
    if(req.xhr)return res.json({ok:true,result});
    return res.redirect((res.locals.basePath||'')+'/approvals?tab=client_claims&updated=1'+(req.body.panel==='1'?'&panel=1':''));
  }catch(e){
    if(e.statusCode || e.code==='ER_LOCK_DEADLOCK' || e.code==='ER_LOCK_WAIT_TIMEOUT'){
      const message=e.statusCode?e.message:'The account changed while being reviewed. Reload and try again.';
      if(req.xhr)return res.status(e.statusCode||409).json({ok:false,message});
      return res.status(e.statusCode||409).render('error',{title:'Conflict not resolved',message});
    }
    return next(e);
  }
});
module.exports = router;
