'use strict';

const db = require('../config/db');
const { normaliseAccount } = require('./client-claim');
const {decodeProposal,requiresOwner}=require('./approval-proposal');
const ownership=require('./customer-ownership-evidence');
const cohortLineScope=require('./tk2m-cohort-line-scope');

const PENDING = new Set(['pending_manager', 'pending_owner']);
const TERMINAL = new Set(['applied', 'rejected', 'cancelled']);
const LEGACY_TITLE = 'Client claim awaiting approval';

function positiveId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function clean(value, max = 500) {
  return String(value ?? '').trim().slice(0, max);
}

function parseProposal(value) {
  return decodeProposal(value);
}

function extractLegacyClaimRequestId(task) {
  if (!task || clean(task.title, 255).toLowerCase() !== LEGACY_TITLE.toLowerCase()) return null;
  const match = clean(task.message, 5000).match(/\brequest\s*#(\d+)\b/i);
  return match ? positiveId(match[1]) : null;
}

function decisionError(message, statusCode = 409, classification = 'exception') {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.classification = classification;
  return error;
}

function canDecide(user, request) {
  const role = clean(user?.role, 40).toLowerCase();
  if (role === 'owner') return true;
  const proposal = parseProposal(request?.proposed_data_json);
  if (!proposal || requiresOwner(request,proposal)) return false;
  return ['manager', 'admin'].includes(role) && request?.request_type === 'claim_client';
}

function placeholders(values) {
  return values.map(() => '?').join(',');
}

function uniqueIds(values) {
  return [...new Set(values.map(positiveId).filter(Boolean))];
}

async function loadLockedScope(conn, request, proposal) {
  const requestedClientId = positiveId(request.client_id)
    || positiveId(proposal.client_id)
    || (request.request_type === 'claim_client' ? positiveId(request.record_id) : null);
  const requestedAccountId = positiveId(proposal.account_id)
    || (request.request_type === 'claim_account' ? positiveId(request.record_id) : null);
  let accountNumber = normaliseAccount(request.account_number || proposal.account_number);
  let requestedClient = null;
  if (requestedClientId) {
    [[requestedClient]] = await conn.execute(`SELECT id,account_id,account_number,client_name,is_active
      FROM clients WHERE id=:id FOR UPDATE`, { id: requestedClientId });
    if (requestedClient) accountNumber ||= normaliseAccount(requestedClient.account_number);
  }
  const accountId = requestedAccountId || positiveId(requestedClient?.account_id);
  const accountParams = [];
  const accountWhere = [];
  if (accountId) { accountWhere.push('id=?'); accountParams.push(accountId); }
  if (accountNumber) { accountWhere.push('account_number_normalised=?'); accountParams.push(accountNumber); }
  const [accounts] = accountWhere.length ? await conn.query(`SELECT id,account_number,account_number_normalised,
      display_name,account_status,assigned_staff_id,assigned_by,assignment_confirmed_at
    FROM customer_accounts WHERE ${accountWhere.join(' OR ')} ORDER BY id FOR UPDATE`, accountParams) : [[]];
  if (!accountNumber && accounts[0]) accountNumber = normaliseAccount(accounts[0].account_number_normalised || accounts[0].account_number);

  const clientParams = [];
  const clientWhere = [];
  if (requestedClientId) { clientWhere.push('id=?'); clientParams.push(requestedClientId); }
  if (accountId) { clientWhere.push('account_id=?'); clientParams.push(accountId); }
  if (accountNumber) {
    clientWhere.push("UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=?");
    clientParams.push(accountNumber);
  }
  const [clients] = clientWhere.length ? await conn.query(`SELECT id,account_id,account_number,client_name,is_active,
      lifecycle_status,line_status FROM clients WHERE ${clientWhere.join(' OR ')} ORDER BY id FOR UPDATE`, clientParams) : [[]];
  const activeClients = clients.filter(row => Number(row.is_active) === 1);
  const clientIds = uniqueIds(activeClients.map(row => row.id));
  const assignmentParams = [...clientIds];
  const assignmentWhere = [];
  if (clientIds.length) assignmentWhere.push(`client_id IN (${placeholders(clientIds)})`);
  if (accountNumber) {
    assignmentWhere.push("UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=?");
    assignmentParams.push(accountNumber);
  }
  const [assignments] = assignmentWhere.length ? await conn.query(`SELECT id,client_id,account_number,assigned_staff_id,
      assigned_at,updated_at FROM client_assignments WHERE is_active=1 AND (${assignmentWhere.join(' OR ')})
      ORDER BY client_id,id FOR UPDATE`, assignmentParams) : [[]];

  const fixedParams = [];
  const fixedWhere = [];
  if (accountId) { fixedWhere.push('account_id=?'); fixedParams.push(accountId); }
  if (clientIds.length) { fixedWhere.push(`linked_client_id IN (${placeholders(clientIds)})`); fixedParams.push(...clientIds); }
  if (accountNumber) {
    fixedWhere.push("account_number_normalised=? OR UPPER(REPLACE(TRIM(COALESCE(linked_mobile_account_number,'')),' ',''))=?");
    fixedParams.push(accountNumber, accountNumber);
  }
  const [fixedAccounts] = fixedWhere.length ? await conn.query(`SELECT id,account_id,account_number,account_number_normalised,
      linked_mobile_account_number,linked_client_id,assigned_staff_id,account_status
    FROM fixed_accounts WHERE ${fixedWhere.join(' OR ')} ORDER BY id FOR UPDATE`, fixedParams) : [[]];

  const claimParams = [...clientIds];
  const claimWhere = [];
  if (clientIds.length) claimWhere.push(`client_id IN (${placeholders(clientIds)})`);
  if (accountId) { claimWhere.push("(request_type='claim_account' AND record_id=?)"); claimParams.push(accountId); }
  if (accountNumber) {
    claimWhere.push("UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=?");
    claimParams.push(accountNumber);
  }
  const [pendingClaims] = claimWhere.length ? await conn.query(`SELECT * FROM data_change_requests
    WHERE request_type IN ('claim_client','claim_account') AND status IN ('pending_manager','pending_owner')
      AND (${claimWhere.join(' OR ')}) ORDER BY created_at,id FOR UPDATE`, claimParams) : [[request]];
  return { requestedClient, accountId, accountNumber, accounts, clients, activeClients, clientIds, assignments, fixedAccounts, pendingClaims };
}

function classify(scope, request, proposal) {
  const problems = [];
  if (!proposal) problems.push('The legacy claim has malformed proposal data.');
  if (!scope.requestedClient && request.request_type === 'claim_client') problems.push('The requested client no longer exists.');
  if (scope.requestedClient && Number(scope.requestedClient.is_active) !== 1) problems.push('The requested client is inactive.');
  if (!scope.activeClients.length) problems.push('No active client or line remains in this scope.');
  if (!scope.accountId && !scope.accountNumber) problems.push('No reliable account grouping identifier exists.');
  if (scope.accounts.length > 1) problems.push('More than one canonical account matches this claim.');
  if (scope.accounts.some(row => ['inactive', 'cancelled'].includes(clean(row.account_status, 40).toLowerCase()))) problems.push('The canonical account is inactive.');
  const proposedClaimant = positiveId(proposal?.claimant_id || proposal?.assigned_staff_id);
  if (proposedClaimant && proposedClaimant !== Number(request.requested_by)) problems.push('The proposal names a different claimant.');
  const identity=ownership.inspect({clients:scope.activeClients,accounts:scope.accounts,assignments:scope.assignments,fixedAccounts:scope.fixedAccounts,accountNumber:scope.accountNumber});
  problems.push(...identity.issues);
  const linkedIds=new Set((scope.clients||scope.activeClients).map(c=>Number(c.id)));
  if(scope.pendingClaims.some(r=>(r.client_id&&!linkedIds.has(Number(r.client_id)))||
    (r.request_type==='claim_account'&&r.record_id&&scope.accounts.length===1&&Number(r.record_id)!==Number(scope.accounts[0].id))))
    problems.push('A pending claim refers to a different account.');
  if (problems.length) return { classification: 'exception', reason: problems.join(' ') };

  const claimantIds = new Set(scope.pendingClaims.map(row => Number(row.requested_by)).filter(Boolean));
  if (claimantIds.size > 1) return { classification: 'ownership_conflict', reason: 'Ownership conflict - review required' };
  const evidence = [
    ...scope.assignments.map(row => Number(row.assigned_staff_id)),
    ...scope.accounts.map(row => Number(row.assigned_staff_id)).filter(Boolean),
    ...scope.fixedAccounts.filter(row => !['inactive', 'cancelled'].includes(clean(row.account_status, 40).toLowerCase()))
      .map(row => Number(row.assigned_staff_id)).filter(Boolean)
  ];
  const assignees = new Set(evidence.filter(Boolean));
  if (assignees.size > 1 || (assignees.size === 1 && !assignees.has(Number(request.requested_by)))) {
    return { classification: 'ownership_conflict', reason: 'Ownership conflict - review required' };
  }
  if (!assignees.size) return { classification: 'safe_to_apply', reason: 'One active claimant and no trusted current assignee.' };
  const accountWide = scope.accounts.some(row => Number(row.assigned_staff_id) === Number(request.requested_by));
  const assignedClients = new Set(scope.assignments
    .filter(row => Number(row.assigned_staff_id) === Number(request.requested_by)).map(row => Number(row.client_id)));
  if (accountWide || scope.activeClients.every(row => assignedClients.has(Number(row.id)))) {
    return { classification: 'already_correct', reason: 'The trusted scope is already assigned to this claimant.' };
  }
  return { classification: 'exception', reason: 'Assignment coverage is incomplete.' };
}

async function findLinkedMessages(conn, requestIds, clientIds) {
  const params = [];
  const where = ["title='Client claim awaiting approval'"];
  const link = [];
  if (clientIds.length) { link.push(`related_client_id IN (${placeholders(clientIds)})`); params.push(...clientIds); }
  for (const id of requestIds) { link.push('message LIKE ?'); params.push(`%request #${id}.%`); }
  if (!link.length) return [];
  where.push(`(${link.join(' OR ')})`);
  const [rows] = await conn.query(`SELECT id,title,message,status,assigned_to,related_client_id,created_at
    FROM staff_tasks WHERE ${where.join(' AND ')} ORDER BY id FOR UPDATE`, params);
  const ids = new Set(requestIds.map(Number));
  return rows.filter(row => ids.has(extractLegacyClaimRequestId(row)));
}

async function resolveMessages(conn, messages, note, actorId) {
  if (!messages.length) return;
  const ids = messages.map(row => Number(row.id));
  await conn.query(`UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),
    started_at=COALESCE(started_at,NOW()),completed_at=NOW(),completion_note=? WHERE id IN (${placeholders(ids)})`, [note, ...ids]);
  try {
    await conn.query(`UPDATE staff_task_notifications SET resolved_at=NOW(),is_read=1,read_at=COALESCE(read_at,NOW())
      WHERE task_id IN (${placeholders(ids)}) AND resolved_at IS NULL`, ids);
  } catch (error) {
    // This table was introduced by the task workflow's runtime compatibility layer.
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  for (const id of ids) {
    await conn.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment)
      VALUES (:taskId,:staffId,:comment)`, { taskId: id, staffId: actorId, comment: note });
  }
}

async function repairStaleMessages(conn, messages) {
  const stale = messages.filter(row => ['unread', 'seen', 'in_progress'].includes(clean(row.status, 40).toLowerCase()));
  if (!stale.length) return [];
  const ids = stale.map(row => Number(row.id));
  await conn.query(`UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),
    started_at=COALESCE(started_at,NOW()),completed_at=COALESCE(completed_at,NOW()),
    completion_note=COALESCE(completion_note,'Claim was already applied.')
    WHERE id IN (${placeholders(ids)}) AND status IN ('unread','seen','in_progress')`, ids);
  try {
    await conn.query(`UPDATE staff_task_notifications SET resolved_at=NOW(),is_read=1,read_at=COALESCE(read_at,NOW())
      WHERE task_id IN (${placeholders(ids)}) AND resolved_at IS NULL`, ids);
  } catch (error) {
    if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
  }
  return ids;
}

async function applyScope(conn, scope, claimantId, decisionUserId) {
  const accountNumber = scope.accounts[0]?.account_number || scope.activeClients.map(row => clean(row.account_number, 120)).find(Boolean) || null;
  for (const client of scope.activeClients) {
    await conn.execute(`INSERT INTO client_assignments (client_id,account_number,assigned_staff_id,assigned_by,is_active)
      VALUES (:clientId,:accountNumber,:staffId,:assignedBy,1)
      ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),
        assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()`, {
      clientId: client.id, accountNumber, staffId: claimantId, assignedBy: decisionUserId
    });
  }
  if (scope.accounts.length === 1) {
    await conn.execute(`UPDATE customer_accounts SET assigned_staff_id=:staffId,assigned_by=:assignedBy,
      assignment_confirmed_at=NOW() WHERE id=:id`, { staffId: claimantId, assignedBy: decisionUserId, id: scope.accounts[0].id });
  }
  const fixedIds=scope.fixedAccounts.filter(ownership.activeFixed).map(f=>Number(f.id));
  if(fixedIds.length)await conn.query('UPDATE fixed_accounts SET assigned_staff_id=?,updated_at=NOW() WHERE id IN ('+placeholders(fixedIds)+')',[claimantId,...fixedIds]);
}

async function auditDecision(conn, context, request, scope, before, after, actionType) {
  await conn.execute(`INSERT INTO audit_log
    (staff_id,action_type,entity_type,entity_id,description,before_json,after_json,ip_address,user_agent)
    VALUES (:staffId,:actionType,'data_change_requests',:requestId,:description,:beforeJson,:afterJson,:ip,:userAgent)`, {
    staffId: context.user.id,
    actionType,
    requestId: request.id,
    description: clean(`Legacy claim #${request.id}: ${after.result_classification}`, 500),
    beforeJson: JSON.stringify(before),
    afterJson: JSON.stringify(after),
    ip: clean(context.ipAddress, 64) || null,
    userAgent: clean(context.userAgent, 255) || null
  });
}

async function decideLegacyClaim(requestIdValue, decisionValue, options = {}, database = db) {
  const requestId = positiveId(requestIdValue);
  const decision = clean(decisionValue, 20).toLowerCase();
  if (!requestId || !['approve', 'reject'].includes(decision)) throw decisionError('Choose approve or reject.', 400);
  const context = { user: options.user || {}, ipAddress: options.ipAddress, userAgent: options.userAgent };
  const decisionUserId = positiveId(context.user.id);
  if (!decisionUserId) throw decisionError('A signed-in decision maker is required.', 403);
  const conn = await database.getConnection();
  try {
    await conn.beginTransaction();
    const [[request]] = await conn.execute(`SELECT * FROM data_change_requests
      WHERE id=:requestId AND request_type IN ('claim_client','claim_account') FOR UPDATE`, { requestId });
    if (!request) throw decisionError('Legacy claim request not found.', 404);
    if (!canDecide(context.user, request)) throw decisionError('You do not have permission to decide this legacy claim.', 403);
    if (TERMINAL.has(request.status)) {
      if (request.status !== 'applied') throw decisionError(`This claim was already ${request.status}.`);
      const messages = await findLinkedMessages(conn, [request.id], uniqueIds([request.client_id]));
      const repairedMessageIds = await repairStaleMessages(conn, messages);
      await conn.commit();
      return { status: 'completed', classification: 'already_correct', idempotent: true, requestId,
        messageIds: messages.map(row => Number(row.id)), repairedMessageIds };
    }
    if (!PENDING.has(request.status)) throw decisionError('This claim is not awaiting a decision.');
    const proposal = parseProposal(request.proposed_data_json);
    if (!proposal) throw decisionError('The stored claim details are invalid. No decision was made.');
    const [[claimant]] = await conn.execute(`SELECT id,full_name,is_active FROM staff_users WHERE id=:id FOR UPDATE`, { id: request.requested_by });
    if (!claimant || Number(claimant.is_active) !== 1) throw decisionError('The claimant is missing or inactive.');
    const scope = await loadLockedScope(conn, request, proposal || {});
    const before = {
      request_id: Number(request.id), message_id: positiveId(options.messageId), request_status: request.status,
      claimant: { id: Number(claimant.id), name: claimant.full_name }, claim_timestamp: request.created_at,
      client_ids: scope.clientIds,
      account_id: scope.accountId, account_number: scope.accountNumber,
      assignments: scope.assignments.map(row => ({ client_id: Number(row.client_id), staff_id: Number(row.assigned_staff_id) }))
    };

    if (decision === 'reject') {
      const reason = clean(options.reason, 2000);
      if (!reason) throw decisionError('A reason is required to reject a legacy claim.', 400);
      await conn.execute(`UPDATE data_change_requests SET status='rejected',reviewed_by=:reviewedBy,
        reviewed_at=NOW(),review_comment=:reason WHERE id=:requestId`, { reviewedBy: decisionUserId, reason, requestId });
      const messages = await findLinkedMessages(conn, [request.id], scope.clientIds);
      const note = `Claim rejected by ${clean(context.user.full_name, 255)}: ${reason}`;
      await resolveMessages(conn, messages, note, decisionUserId);
      const after = { ...before, request_status: 'rejected', decision_user: { id: decisionUserId, name: context.user.full_name },
        reason, decision_timestamp: new Date().toISOString(), result_classification: 'rejected', message_ids: messages.map(row => Number(row.id)) };
      await auditDecision(conn, context, request, scope, before, after, 'legacy_client_claim_rejected');
      await conn.commit();
      return { status: 'completed', classification: 'rejected', requestId, messageIds: after.message_ids };
    }

    const classification = classify(scope, request, proposal);
    if (classification.classification === 'ownership_conflict') {
      const after = { ...before, request_status: request.status, decision_user: { id: decisionUserId, name: context.user.full_name },
        decision_timestamp: new Date().toISOString(), result_classification: 'ownership_conflict', result: classification.reason };
      // The legacy safe-approval route has now positively detected competing ownership.
      // Route it to the same management conflict queue without changing the assignment.
      await conn.execute("UPDATE data_change_requests SET required_approval_role='owner',status='pending_owner',proposed_data_json=:proposal WHERE id=:id",
        {id:request.id,proposal:JSON.stringify({...proposal,ownership_conflict:true,detected_legacy_conflict:true})});
      await auditDecision(conn, context, request, scope, before, {...after,request_status:'pending_owner'}, 'legacy_client_claim_conflict_review_required');
      await conn.commit();
      return { status: 'conflict', classification: 'ownership_conflict', message: 'Ownership conflict - review required', requestId };
    }
    if (classification.classification === 'exception') throw decisionError(classification.reason);

    if (classification.classification === 'safe_to_apply') await applyScope(conn, scope, Number(claimant.id), decisionUserId);
    const duplicateIds = scope.pendingClaims.filter(row => Number(row.requested_by) === Number(claimant.id)).map(row => Number(row.id));
    const satisfiedIds = uniqueIds([request.id, ...duplicateIds]);
    const reviewComment = clean(options.reason, 2000) || `Safely approved through legacy claim #${request.id}.`;
    await conn.query(`UPDATE data_change_requests SET status='applied',reviewed_by=?,reviewed_at=NOW(),
      review_comment=?,applied_at=COALESCE(applied_at,NOW()) WHERE id IN (${placeholders(satisfiedIds)})`,
    [decisionUserId, reviewComment, ...satisfiedIds]);
    const messages = await findLinkedMessages(conn, satisfiedIds, scope.clientIds);
    const note = `${classification.classification === 'already_correct' ? 'Claim already satisfied' : 'Claim approved safely'} by ${clean(context.user.full_name, 255)}.`;
    await resolveMessages(conn, messages, note, decisionUserId);
    const after = { ...before, request_status: 'applied', duplicate_request_ids: satisfiedIds.filter(id => id !== requestId),
      resulting_assignment: { staff_id: Number(claimant.id), staff_name: claimant.full_name, client_ids: scope.clientIds,
        account_id: scope.accountId, account_number: scope.accountNumber }, decision_user: { id: decisionUserId, name: context.user.full_name },
      reason: reviewComment, decision_timestamp: new Date().toISOString(), result_classification: classification.classification,
      message_ids: messages.map(row => Number(row.id)) };
    await auditDecision(conn, context, request, scope, before, after,
      classification.classification === 'already_correct' ? 'legacy_client_claim_satisfied' : 'legacy_client_claim_approved');
    await conn.commit();
    return { status: 'completed', classification: classification.classification, requestId,
      duplicateRequestIds: after.duplicate_request_ids, messageIds: after.message_ids };
  } catch (error) {
    await conn.rollback();
    throw error;
  } finally {
    conn.release();
  }
}

// Explicit management decision for competing claims, not a generic approval override.
// The submitted IDs must still be pending and the canonical account must be unambiguous.
// Process all selected accounts in one transaction; a stale or inconsistent scope rolls back the batch.
async function resolveOwnershipConflicts(requestIdsValue, staffIdValue, options = {}, database = db) {
  const user = options.user || {};
  const actorId = positiveId(user.id);
  const staffId = positiveId(staffIdValue);
  const rawIds = Array.isArray(requestIdsValue) ? requestIdsValue : [requestIdsValue];
  const ids = uniqueIds(rawIds).sort((a,b)=>a-b);
  const reason = clean(options.reason, 1000);
  const baseline=['owner','manager'].includes(String(user.role||'').toLowerCase());
  const delegated=!baseline&&options.allowDelegated===true;
  if (!actorId || (!baseline&&!delegated))
    throw decisionError('An authorised conflict-management responsibility is required.',403);
  if(delegated&&staffId===actorId)throw decisionError('An additional responsibility does not permit assigning a conflict to yourself.',403);
  if (!staffId || !Number.isSafeInteger(staffId) || !ids.length || rawIds.length > 50 || rawIds.some(v=>!positiveId(v)||!Number.isSafeInteger(Number(v))) || !reason)
    throw decisionError('Select 1 to 50 conflict requests, an active staff member and a reason.',400);
  const conn = await database.getConnection();
  const marks = values=>values.map(()=>'?').join(',');
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    await conn.beginTransaction();
    const [[actor]] = await conn.execute('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[actorId]);
    if (!actor || Number(actor.is_active)!==1 || actor.deleted_at!=null || actor.role!==user.role)
      throw decisionError('Your current staff role cannot resolve ownership conflicts.',403);
    if(delegated){
      let allowed=false;
      try{allowed=await require('./tk2m-staff-delegations').allowedInTransaction(conn,user,'ownership.resolve');}
      catch(e){if(e.code!=='ER_NO_SUCH_TABLE')throw e;}
      if(!allowed)throw decisionError('Your conflict-management responsibility has been withdrawn or is unavailable.',403);
    }
    const [[staff]] = await conn.execute('SELECT id,full_name,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[staffId]);
    if (!staff || Number(staff.is_active)!==1 || staff.deleted_at!=null) throw decisionError('The selected staff member is no longer active.');
    const [selected] = await conn.query(
      'SELECT * FROM data_change_requests WHERE id IN ('+marks(ids)+') ORDER BY id FOR UPDATE',ids);
    if (selected.length!==ids.length || selected.some(r=>!PENDING.has(r.status) ||
        !['claim_client','claim_account'].includes(r.request_type) || !parseProposal(r.proposed_data_json)))
      throw decisionError('One or more requests changed. Reload the conflicts before resolving.');
    const closed = new Set();
    const groups = [];
    for (const request of selected) {
      if (closed.has(Number(request.id))) continue;
      // Use stored relational identifiers, never account IDs or owner IDs supplied by the browser.
      const proposal = parseProposal(request.proposed_data_json);
      const scope = await loadLockedScope(conn, request, {});
      const account = scope.accounts.length===1 ? scope.accounts[0] : null;
      if (!account || !scope.activeClients.length || !scope.accountNumber ||
          ['inactive','cancelled'].includes(String(account.account_status||'').toLowerCase()) ||
          normaliseAccount(account.account_number)!==scope.accountNumber ||
          (scope.accountId && Number(scope.accountId)!==Number(account.id)) ||
          (request.request_type==='claim_client' && Number(scope.requestedClient?.is_active)!==1) ||
          scope.activeClients.some(c=>(c.account_id && Number(c.account_id)!==Number(account.id)) ||
            normaliseAccount(c.account_number)!==scope.accountNumber))
        throw decisionError('Account identity is ambiguous or inactive. Correct the account linkage before assigning it.');
      const allClientIds = new Set(scope.clients.map(c=>Number(c.id)));
      if (scope.assignments.some(a=>!allClientIds.has(Number(a.client_id))) ||
          scope.fixedAccounts.some(f=>(f.account_id && Number(f.account_id)!==Number(account.id)) ||
            (f.linked_client_id && !allClientIds.has(Number(f.linked_client_id)))))
        throw decisionError('Linked records refer to different accounts. Review the account identity first.');
      const proposedClaimant=positiveId(proposal.claimant_id||proposal.assigned_staff_id);
      if(proposedClaimant && proposedClaimant!==Number(request.requested_by)) throw decisionError('The stored claimant identity differs from the request.');
      if(proposal.account_id && Number(proposal.account_id)!==Number(account.id)) throw decisionError('The stored account identity differs from the current account.');
      const identity=ownership.inspect({clients:scope.activeClients,accounts:scope.accounts,assignments:scope.assignments,fixedAccounts:scope.fixedAccounts,accountNumber:scope.accountNumber});
      await cohortLineScope.rejectMixedAccountWrite(conn,scope.accounts,scope.assignments);
      if(identity.issues.length)throw decisionError('Account linkage requires review: '+identity.issues.join(' '));
      const classification = classify(scope, request, proposal);
      if (classification.classification!=='ownership_conflict' && !require('./approval-proposal').ownershipConflict(proposal))
        throw decisionError('This is not an ownership conflict. Use ordinary claim approval.');
      // Include old and inactive linked-line claims by exact relational identity as well as
      // canonical account number. This also repairs stale notification records left by
      // earlier decisions, without changing those historical decisions.
      const [allClaims]=await conn.query(
        "SELECT * FROM data_change_requests WHERE request_type IN ('claim_client','claim_account') AND ("+
        "client_id IN ("+marks([...allClientIds])+") OR (request_type='claim_account' AND record_id=?) OR "+
        "UPPER(REPLACE(TRIM(COALESCE(account_number,'')),' ',''))=?) ORDER BY id FOR UPDATE",
        [...allClientIds,account.id,scope.accountNumber]);
      const related=allClaims.filter(r=>PENDING.has(r.status));
      if (!related.some(r=>Number(r.id)===Number(request.id))) throw decisionError('The pending conflict has changed. Reload.');
      // Refuse conflicting relational evidence rather than applying a broad account-number update.
      for (const r of related) {
        if (r.client_id && !allClientIds.has(Number(r.client_id))) throw decisionError('A competing claim links to a different account.');
        if (r.request_type==='claim_account' && r.record_id && Number(r.record_id)!==Number(account.id))
          throw decisionError('A competing account claim links to a different account.');
      }
      if(delegated&&(Number(account.assigned_staff_id)===actorId||
        scope.assignments.some(a=>Number(a.assigned_staff_id)===actorId)||
        scope.fixedAccounts.some(a=>Number(a.assigned_staff_id)===actorId)||
        related.some(r=>Number(r.requested_by)===actorId)))
        throw decisionError('A delegated reviewer cannot resolve a conflict involving their own ownership or claim.',403);
      const before={account_id:Number(account.id),assigned_staff_id:account.assigned_staff_id,
        assignments:scope.assignments.map(a=>({id:a.id,client_id:a.client_id,staff_id:a.assigned_staff_id})),
        fixed:scope.fixedAccounts.map(f=>({id:f.id,staff_id:f.assigned_staff_id})),
        claims:related.map(r=>({id:r.id,status:r.status,requested_by:r.requested_by}))};
      // Keep existing account/line records and history; only change active ownership.
      await conn.query('UPDATE client_assignments SET is_active=0,updated_at=NOW() WHERE is_active=1 AND client_id IN ('+
        marks([...allClientIds])+')',[...allClientIds]);
      for (const c of scope.activeClients) await conn.execute(
        'INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1) '+
        'ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()',
        [c.id,account.account_number,staffId,actorId]);
      await conn.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=?',[staffId,actorId,account.id]);
      const [[assignmentProof]]=await conn.execute('SELECT assignment_confirmed_at FROM customer_accounts WHERE id=?',[account.id]);
      const assignmentTime=new Date(assignmentProof.assignment_confirmed_at).toISOString();
      const fixedIds=scope.fixedAccounts.filter(f=>!['inactive','cancelled'].includes(String(f.account_status||'').toLowerCase())).map(f=>Number(f.id));
      if(fixedIds.length) await conn.query('UPDATE fixed_accounts SET assigned_staff_id=?,updated_at=NOW() WHERE id IN ('+marks(fixedIds)+')',[staffId,...fixedIds]);
      // Read back the complete live-in-transaction scope before closing claims.
      const [[mainProof]]=await conn.execute('SELECT assigned_staff_id FROM customer_accounts WHERE id=? FOR UPDATE',[account.id]);
      const [lineProof]=await conn.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN ('+marks(scope.clientIds)+') ORDER BY client_id,id FOR UPDATE',scope.clientIds);
      const expectedLines=[...scope.clientIds].sort((a,b)=>a-b);
      const actualLines=lineProof.map(r=>Number(r.client_id)).sort((a,b)=>a-b);
      const [fixedProof]=fixedIds.length?await conn.query('SELECT id,assigned_staff_id FROM fixed_accounts WHERE id IN ('+marks(fixedIds)+') ORDER BY id FOR UPDATE',fixedIds):[[]];
      if(Number(mainProof?.assigned_staff_id)!==staffId||JSON.stringify(actualLines)!==JSON.stringify(expectedLines)||lineProof.some(r=>Number(r.assigned_staff_id)!==staffId)||fixedProof.length!==fixedIds.length||fixedProof.some(r=>Number(r.assigned_staff_id)!==staffId))
        throw decisionError('Ownership verification failed. No conflict or assignment was changed.');
      const claimIds=related.map(r=>Number(r.id));
      const comment='Ownership resolved by '+actor.full_name+': '+reason;
      for(const r of related){
        const original=parseProposal(r.proposed_data_json);
        // An invalid historical proposal is retained verbatim in the row; it is not interpreted.
        const outcome=Number(r.requested_by)===staffId?'applied':'rejected';
        const resolved=original?JSON.stringify({...original,management_ownership_resolution:{
          account_id:Number(account.id),staff_id:staffId,staff_name:staff.full_name,reviewed_by:actorId,assignment_confirmed_at:assignmentTime,reason
        }}):r.proposed_data_json;
        await conn.execute('UPDATE data_change_requests SET status=?,reviewed_by=?,reviewed_at=NOW(),review_comment=?,applied_at=CASE WHEN ?=\'applied\' THEN COALESCE(applied_at,NOW()) ELSE applied_at END,proposed_data_json=? WHERE id=?',
          [outcome,actorId,comment,outcome,resolved,r.id]);
        closed.add(Number(r.id));
      }
      // Match only the exact system-generated claim references, never unrelated tasks.
      const [messages]=await conn.query("SELECT id,title,message,status,related_client_id FROM staff_tasks WHERE type='notification' AND title IN ('Client ownership conflict','Client claim awaiting approval') AND related_client_id IN ("+
        marks([...allClientIds])+") ORDER BY id FOR UPDATE",[...allClientIds]);
      const claimSet=new Set(allClaims.filter(r=>(!r.client_id||allClientIds.has(Number(r.client_id)))&&(r.request_type!=='claim_account'||!r.record_id||Number(r.record_id)===Number(account.id))).map(r=>Number(r.id)));
      const messageIds=messages.filter(t=>{
        const ref=t.title==='Client ownership conflict'?String(t.message||'').match(/\bResolve conflict #(\d+):/i):String(t.message||'').match(/\brequest\s*#(\d+)\b/i);
        return ref&&claimSet.has(Number(ref[1]));
      }).map(t=>Number(t.id));
      if(messageIds.length){
        const openIds=messages.filter(t=>messageIds.includes(Number(t.id))&&!['completed','cancelled'].includes(t.status)).map(t=>Number(t.id));
        if(openIds.length){
          await conn.query("UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),completed_at=NOW(),completion_note=? WHERE id IN ("+marks(openIds)+")",[comment,...openIds]);
          for(const id of openIds)await conn.execute('INSERT INTO staff_task_comments(task_id,staff_id,comment) VALUES (?,?,?)',[id,actorId,comment]);
        }
        // These are existing compatibility tables; absence is allowed only for the named table.
        for(const [table,sql,params] of [
          ['staff_task_notifications','UPDATE staff_task_notifications SET resolved_at=COALESCE(resolved_at,NOW()),is_read=1,read_at=COALESCE(read_at,NOW()) WHERE task_id IN ('+marks(messageIds)+')',messageIds],
          ['staff_task_workflow',"UPDATE staff_task_workflow SET workflow_state='accepted',completed_by=COALESCE(completed_by,?),completed_at=COALESCE(completed_at,NOW()),acknowledged_by=?,acknowledged_at=NOW() WHERE workflow_state NOT IN ('accepted','cancelled') AND task_id IN ("+marks(messageIds)+")",[actorId,actorId,...messageIds]]
        ])try{await conn.query(sql,params);}catch(e){if(e.code!=='ER_NO_SUCH_TABLE'||!String(e.sqlMessage||e.message).includes(table))throw e;}
      }
      await conn.execute("INSERT INTO staff_tasks(type,title,message,priority,status,assigned_to,created_by,due_at,related_client_id,email_status) VALUES ('notification','Client ownership decision',?,'normal','unread',?,?,NOW(),?,'not_configured')",
        ['Account '+account.account_number+' and '+scope.activeClients.length+' linked line(s) are assigned to you.',staffId,actorId,scope.activeClients[0].id]);
      const after={account_id:Number(account.id),staff_id:staffId,staff_name:staff.full_name,client_ids:scope.clientIds,
        fixed_ids:fixedIds,closed_claim_ids:claimIds,closed_notification_ids:messageIds,reason};
      await auditDecision(conn,{user:actor,ipAddress:options.ipAddress,userAgent:options.userAgent},request,scope,before,
        {...after,result_classification:'management_ownership_resolution'},'client_claim_conflict_resolved');
      groups.push(after);
    }
    await conn.commit();
    return {accounts:groups.length,closedClaims:closed.size};
  } catch(e) { await conn.rollback();throw e; } finally {conn.release();}
}

// Reallocate a complete verified account, not a single row. This is a separate
// operation from a contested ownership decision. Never close pending claims or
// transfer a worklist silently. The visible account/line selection must be fresh.
async function reassignAccount(clientIdValue, recipientValue, options = {}, database = db) {
  const actor=options.user, actorId=positiveId(actor?.id), clientId=positiveId(clientIdValue), recipient=positiveId(recipientValue);
  const reason=clean(options.reason,500);
  const expected=String(options.expectedClientIds||'').split(',').map(positiveId);
  const expectedOwner=String(options.expectedOwner??'');
  if(!actorId||!clientId||!recipient||!reason||!expected.length||expected.some(x=>!x)||!expected.includes(clientId)||
    (expectedOwner!==''&&!positiveId(expectedOwner)))throw decisionError('Choose a valid account, active recipient and reason.',400);
  const inherited=['owner','manager'].includes(actor.role);
  if(!inherited&&(!options.allowDelegated||recipient===actorId))throw decisionError('Account reassignment is not authorised for this recipient.',403);
  const conn=await database.getConnection();
  try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    await conn.beginTransaction();
    const ids=uniqueIds([actorId,recipient]).sort((a,b)=>a-b);
    const [staff]=await conn.query('SELECT id,role,is_active,deleted_at FROM staff_users WHERE id IN ('+placeholders(ids)+') ORDER BY id FOR UPDATE',ids);
    const currentActor=staff.find(x=>Number(x.id)===actorId), target=staff.find(x=>Number(x.id)===recipient);
    if(!currentActor||currentActor.role!==actor.role||Number(currentActor.is_active)!==1||currentActor.deleted_at!=null)throw decisionError('Staff identity changed.',403);
    if(!target||Number(target.is_active)!==1||target.deleted_at!=null)throw decisionError('The selected staff member is not active.',409);
    if(!inherited&&!await require('./tk2m-staff-delegations').allowedInTransaction(conn,actor,'customers.assign'))throw decisionError('This responsibility is no longer authorised.',403);
    const scope=await loadLockedScope(conn,{client_id:clientId,request_type:'claim_client'},{});
    const active=scope.clientIds.sort((a,b)=>a-b), beforeIds=uniqueIds(expected).sort((a,b)=>a-b);
    const account=scope.accounts[0], number=scope.accountNumber;
    if(!scope.requestedClient||Number(scope.requestedClient.is_active)!==1||JSON.stringify(active)!==JSON.stringify(beforeIds)||
      normaliseAccount(options.expectedAccount)!==number||scope.accounts.length!==1||!number||
      !['active','provisional'].includes(clean(account?.account_status,40).toLowerCase())||
      scope.activeClients.some(c=>Number(c.account_id)!==Number(account.id)||normaliseAccount(c.account_number)!==number)||
      scope.assignments.some(a=>!active.includes(Number(a.client_id))||normaliseAccount(a.account_number)!==number)||
      scope.fixedAccounts.some(f=>!['inactive','cancelled'].includes(clean(f.account_status,40).toLowerCase())))
      throw decisionError('Account links changed, are ambiguous, or include fixed services. Review the account before reallocating.');
    if(scope.pendingClaims.length)throw decisionError('Resolve the pending ownership claim before reassigning this account.');
    const owners=uniqueIds([...scope.assignments.map(a=>a.assigned_staff_id),account.assigned_staff_id]);
    if(owners.length>1||String(owners[0]||'')!==expectedOwner)throw decisionError('Account ownership changed or is disputed. Refresh and review first.');
    if(owners[0]===recipient)throw decisionError('This account is already assigned to that staff member.');
    const [open]=await conn.query("SELECT id FROM tk2m_upgrade_worklist_items WHERE client_id IN ("+placeholders(active)+") AND status NOT IN ('upgraded','declined') ORDER BY id FOR UPDATE",active);
    if(open.length)throw decisionError('An active upgrade worklist exists. Complete or reconcile the outstanding work first.');
    await conn.query('UPDATE client_assignments SET is_active=0,updated_at=NOW() WHERE is_active=1 AND client_id IN ('+placeholders(active)+')',active);
    for(const id of active)await conn.execute('INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()',[id,account.account_number,recipient,actorId]);
    await conn.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=?',[recipient,actorId,account.id]);
    const [proof]=await conn.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN ('+placeholders(active)+') ORDER BY client_id FOR UPDATE',active);
    if(proof.length!==active.length||proof.some((r,i)=>Number(r.client_id)!==active[i]||Number(r.assigned_staff_id)!==recipient))throw decisionError('Assignment verification failed; no changes were saved.');
    await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[actorId,'account_reassigned','customer_accounts',account.id,'Verified account reassignment',JSON.stringify({staff_id:owners[0]||null,client_ids:active}),JSON.stringify({staff_id:recipient,client_ids:active,reason})]);
    await conn.commit();
    return {accountId:Number(account.id),lines:active.length};
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}

// Canonical account ownership action used by the management register. This
// is deliberately not a fabricated claim: existing pending claims must be
// resolved in their own audited workflow. Supports mobile, fixed and mixed
// accounts with exact, unambiguous relational evidence.
async function changeCanonicalOwnership(accountIdValue,recipientValue,options={},database=db){
  const actor=options.user,actorId=positiveId(actor?.id),accountId=positiveId(accountIdValue),recipient=positiveId(recipientValue);
  const operation=String(options.operation||''),reason=clean(options.reason,1000),revision=String(options.revision||'');
  if(!actorId||!accountId||!recipient||!reason||!['transfer','reconcile'].includes(operation)||!/^[a-f0-9]{64}$/.test(revision))
    throw decisionError('Select a valid account, staff member, decision and reason. Reload the account before confirming.',400);
  const baseline=['owner','manager'].includes(actor.role),cap=operation==='reconcile'?'ownership.resolve':'customers.assign';
  if(!baseline&&(!options.allowDelegated||recipient===actorId))throw decisionError('This ownership responsibility is not authorised for this recipient.',403);
  const conn=await database.getConnection();
  try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await conn.beginTransaction();
    const staffIds=uniqueIds([actorId,recipient]).sort((a,b)=>a-b);
    const [people]=await conn.query('SELECT id,full_name,role,is_active,deleted_at FROM staff_users WHERE id IN ('+placeholders(staffIds)+') ORDER BY id FOR UPDATE',staffIds);
    const who=people.find(p=>Number(p.id)===actorId),target=people.find(p=>Number(p.id)===recipient);
    if(!who||who.role!==actor.role||Number(who.is_active)!==1||who.deleted_at!=null)throw decisionError('Staff identity changed.',403);
    if(!target||Number(target.is_active)!==1||target.deleted_at!=null)throw decisionError('The selected staff member is not active.');
    if(!baseline&&(target.role==='owner'||!await require('./tk2m-staff-delegations').allowedInTransaction(conn,actor,cap)))throw decisionError('This ownership responsibility is unavailable for that recipient.',403);
    const scope=await loadLockedScope(conn,{request_type:'claim_account',record_id:accountId},{});
    const input={clients:scope.activeClients,accounts:scope.accounts,assignments:scope.assignments,fixedAccounts:scope.fixedAccounts,accountNumber:scope.accountNumber,pendingClaims:scope.pendingClaims};
    const evidence=ownership.inspect(input);
    await cohortLineScope.rejectMixedAccountWrite(conn,scope.accounts,scope.assignments);
    const account=evidence.account;
    if(!evidence.verified||Number(account?.id)!==accountId)throw decisionError('Account identity or linked records are ambiguous or inactive. Verify the account linkage first.');
    if(ownership.revision(input)!==revision)throw decisionError('Ownership or linked records changed. Reload the account and review the current evidence.');
    if(scope.pendingClaims.length)throw decisionError('Resolve the pending ownership claims in the Approval Centre before changing this account.');
    if(operation==='transfer'&&evidence.disputed)throw decisionError('Resolve conflicting ownership evidence before transferring.');
    if(operation==='reconcile'&&!evidence.disputed&&!evidence.incomplete)throw decisionError('Ownership evidence is already consistent. Use ordinary reallocation for a transfer.');
    if(!baseline&&operation==='reconcile'&&evidence.owners.some(o=>o.id===actorId))throw decisionError('A delegated reviewer cannot resolve their own account ownership.',403);
    if(operation==='transfer'&&!evidence.incomplete&&evidence.owners.length===1&&evidence.owners[0].id===recipient)throw decisionError('This account is already assigned to that staff member.');
    const active=[...scope.clientIds].sort((a,b)=>a-b),fixedIds=scope.fixedAccounts.filter(ownership.activeFixed).map(f=>Number(f.id)).sort((a,b)=>a-b);
    if(active.length){
      const [open]=await conn.query("SELECT id FROM tk2m_upgrade_worklist_items WHERE client_id IN ("+placeholders(active)+") AND status NOT IN ('upgraded','declined') ORDER BY id FOR UPDATE",active);
      if(open.length)throw decisionError('An active upgrade worklist exists. Complete or reconcile the outstanding work first.');
    }
    const before={account_id:accountId,staff_id:account.assigned_staff_id,client_assignments:scope.assignments.map(a=>({id:a.id,client_id:a.client_id,staff_id:a.assigned_staff_id})),fixed_accounts:scope.fixedAccounts.filter(ownership.activeFixed).map(f=>({id:f.id,staff_id:f.assigned_staff_id}))};
    if(active.length){
      await conn.query('UPDATE client_assignments SET is_active=0,updated_at=NOW() WHERE is_active=1 AND client_id IN ('+placeholders(active)+')',active);
      for(const id of active)await conn.execute('INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()',[id,account.account_number,recipient,actorId]);
    }
    await conn.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=?',[recipient,actorId,accountId]);
    if(fixedIds.length)await conn.query('UPDATE fixed_accounts SET assigned_staff_id=?,updated_at=NOW() WHERE id IN ('+placeholders(fixedIds)+')',[recipient,...fixedIds]);
    const [[proof]]=await conn.execute('SELECT assigned_staff_id FROM customer_accounts WHERE id=? FOR UPDATE',[accountId]);
    const [lines]=active.length?await conn.query('SELECT client_id,assigned_staff_id FROM client_assignments WHERE is_active=1 AND client_id IN ('+placeholders(active)+') ORDER BY client_id,id FOR UPDATE',active):[[]];
    const [fixed]=fixedIds.length?await conn.query('SELECT id,assigned_staff_id FROM fixed_accounts WHERE id IN ('+placeholders(fixedIds)+') ORDER BY id FOR UPDATE',fixedIds):[[]];
    if(Number(proof?.assigned_staff_id)!==recipient||lines.length!==active.length||lines.some((r,i)=>Number(r.client_id)!==active[i]||Number(r.assigned_staff_id)!==recipient)||
      fixed.length!==fixedIds.length||fixed.some((r,i)=>Number(r.id)!==fixedIds[i]||Number(r.assigned_staff_id)!==recipient))throw decisionError('Complete ownership readback failed. No changes were saved.');
    const after={account_id:accountId,staff_id:recipient,client_ids:active,fixed_ids:fixedIds,reason,operation};
    await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[actorId,operation==='reconcile'?'account_ownership_reconciled':'account_reassigned','customer_accounts',accountId,operation==='reconcile'?'Verified ownership evidence reconciliation':'Verified complete account reassignment',JSON.stringify(before),JSON.stringify(after)]);
    await conn.commit();return {accountId,lines:active.length,fixedAccounts:fixedIds.length};
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}

// Legacy new-record/unnumbered-to-numbered capture may fill the exact line
// using the already verified account owner; it cannot transfer an existing
// account or change ownership on other lines. Ambiguity stays for review.
async function inheritVerifiedLineAssignment(clientIdValue,requestedStaffValue,actorValue,database=db){
  const clientId=positiveId(clientIdValue),actorId=positiveId(actorValue),requested=positiveId(requestedStaffValue);
  if(!clientId||!actorId)return null;
  const conn=await database.getConnection();
  try{
    await conn.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');await conn.beginTransaction();
    const scope=await loadLockedScope(conn,{request_type:'claim_client',client_id:clientId},{});
    const evidence=ownership.inspect({clients:scope.activeClients,accounts:scope.accounts,assignments:scope.assignments,fixedAccounts:scope.fixedAccounts,accountNumber:scope.accountNumber});
    const account=evidence.account;
    if(!scope.clientIds.includes(clientId)||!evidence.verified||evidence.disputed||scope.pendingClaims.length){await conn.commit();return null;}
    let staffId=evidence.owners[0]?.id||null;
    // Initial ownership is safe only for a genuinely single-record account.
    if(!staffId&&scope.clientIds.length===1&&!evidence.fixedCount&&!scope.assignments.length)staffId=requested;
    if(!staffId){await conn.commit();return null;}
    const [[staff]]=await conn.execute('SELECT id,is_active,deleted_at FROM staff_users WHERE id=? FOR UPDATE',[staffId]);
    if(!staff||Number(staff.is_active)!==1||staff.deleted_at!=null){await conn.commit();return null;}
    const current=scope.assignments.filter(a=>Number(a.client_id)===clientId);
    if(!current.length)await conn.execute('INSERT INTO client_assignments(client_id,account_number,assigned_staff_id,assigned_by,is_active) VALUES (?,?,?,?,1) ON DUPLICATE KEY UPDATE account_number=VALUES(account_number),assigned_staff_id=VALUES(assigned_staff_id),assigned_by=VALUES(assigned_by),is_active=1,updated_at=NOW()',[clientId,account.account_number,staffId,actorId]);
    if(!account.assigned_staff_id&&scope.clientIds.length===1&&!evidence.fixedCount)
      await conn.execute('UPDATE customer_accounts SET assigned_staff_id=?,assigned_by=?,assignment_confirmed_at=NOW() WHERE id=?',[staffId,actorId,account.id]);
    await conn.commit();return staffId;
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}

async function decorateLegacyClaimTasks(tasks, user, database = db) {
  const requestIds = uniqueIds(tasks.map(extractLegacyClaimRequestId));
  if (!requestIds.length) return tasks.map(task => ({ ...task, legacyClaim: null }));
  const [requests] = await database.query(`SELECT id,request_type,status,required_approval_role,proposed_data_json
    FROM data_change_requests WHERE id IN (${placeholders(requestIds)})`, requestIds);
  const byId = new Map(requests.map(row => [Number(row.id), row]));
  return tasks.map(task => {
    const id = extractLegacyClaimRequestId(task);
    const request = byId.get(id);
    const pending = request && PENDING.has(request.status);
    return { ...task, legacyClaim: request ? {
      requestId: id, status: request.status, pending, canDecide: pending && canDecide(user, request),
      ownerOnly: requiresOwner(request,parseProposal(request.proposed_data_json)),
      openUrl: `/clients/assignment-centre?view=pending&focus_request=${id}`
    } : null };
  });
}

module.exports = { LEGACY_TITLE, extractLegacyClaimRequestId, canDecide, classify, decideLegacyClaim, decorateLegacyClaimTasks, resolveOwnershipConflicts, reassignAccount, changeCanonicalOwnership, inheritVerifiedLineAssignment };
