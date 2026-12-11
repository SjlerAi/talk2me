'use strict';

const express = require('express');
const crypto = require('node:crypto');
const delegation=require('../middleware/tk2m-staff-delegation');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { requireRole } = require('../middleware/permissions');
const { runMatching, loadReferenceData, matchSingleRow } = require('../services/monthly-import-matcher');
const { stageBaseDetailsBatch } = require('../services/base-details-stager');
const { unifyBaseAccounts } = require('../services/base-details-account-unifier');
const { syncMobileEvents } = require('../services/mobile-event-ledger');
const { loadPendingMobileSummary, rematchPendingMobileImports } = require('../services/pending-mobile-rematcher');
const { audit } = require('../services/audit');

const router = express.Router();
const management=req=>['owner','manager'].includes(req.session?.user?.role);
const viewAccess=delegation.guardAny(['base_details.report','base_details.reconcile','base_details.rematch'],['owner','manager','admin'],requireRole('owner','manager','admin'));
const reconcileAccess=delegation.guard('base_details.reconcile',['owner','manager'],requireRole('owner','manager'));
const rematchAccess=delegation.guard('base_details.rematch',['owner','manager'],requireRole('owner','manager'));
function csrf(req){if(!req.session.baseDetailsCsrf)req.session.baseDetailsCsrf=crypto.randomBytes(32).toString('hex');return req.session.baseDetailsCsrf;}
function valid(req){const a=String(req.body?.base_details_csrf||''),b=String(req.session.baseDetailsCsrf||'');return /^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
function fail(status,message){return Object.assign(Error(message),{status});}
function denied(res,e){return res.status(e.status).render('error',{title:'Base Details',message:e.message});}
async function reconcileDelegated(req,res){
  if(!valid(req)||req.body.confirm_reconcile!=='yes')throw fail(403,'Confirm this exact batch in a current Base Details form.');
  const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)throw fail(400,'Invalid Base Details batch.');
  const conn=await db.getConnection();
  try{
    await conn.beginTransaction();
    if(!await delegation.inTransaction(req,res,conn,'base_details.reconcile'))throw fail(403,'Base reconciliation responsibility was withdrawn.');
    const [[batch]]=await conn.execute('SELECT id,import_type,source_system,status FROM monthly_import_batches WHERE id=? FOR UPDATE',[id]);
    if(!batch||batch.import_type!=='base_details'||batch.source_system!=='VODACOM_BASE'||batch.status!=='confirmed')throw fail(409,'Choose a confirmed VODACOM_BASE batch. No other report can be matched through this responsibility.');
    const [rows]=await conn.execute(`SELECT r.*,b.import_type FROM monthly_import_rows r JOIN monthly_import_batches b ON b.id=r.batch_id LEFT JOIN monthly_import_matches m ON m.import_row_id=r.id LEFT JOIN monthly_import_actions a ON a.import_row_id=r.id WHERE r.batch_id=? AND r.import_status='confirmed' AND ((m.id IS NULL AND a.id IS NULL) OR (m.review_status='pending' AND a.approval_status='pending' AND a.applied_status='not_applied')) ORDER BY r.id FOR UPDATE`,[id]);
    const references=await loadReferenceData(conn),summary={total:0,exact_match:0,possible_match:0,new_record:0,conflict:0};
    for(const row of rows){const result=await matchSingleRow(conn,row,{references});if(!String(result.actionType||'').startsWith('stage_base_'))throw fail(409,'A row requires a protected matching operation. No reconciliation was saved.');summary.total++;summary[result.classification]=(summary[result.classification]||0)+1;}
    await conn.execute('INSERT INTO audit_log(staff_id,action_type,entity_type,entity_id,description,after_json) VALUES(?,?,?,?,?,?)',[req.session.user.id,'delegated_base_details_reconciled','monthly_import_batches',id,'Reconciled confirmed pending Base Details rows without publication',JSON.stringify(summary)]);
    await conn.commit();return summary;
  }catch(e){await conn.rollback();throw e;}finally{conn.release();}
}

async function schemaReady() {
  const [rows] = await db.query(`
    SELECT TABLE_NAME FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('mobile_base_current','mobile_base_snapshots','mobile_events','staff_external_codes','monthly_import_batches','monthly_import_matches','monthly_import_actions')
  `);
  return new Set(rows.map(row => row.TABLE_NAME)).size === 7;
}

async function loadCentre() {
  const [batches] = await db.query(`
    SELECT b.id,b.original_filename,b.file_hash,b.status,b.total_rows,b.valid_rows,b.duplicate_rows,b.exception_rows,
      b.created_at,b.confirmed_at,u.full_name imported_by_name,
      COUNT(m.id) reconciled_rows,
      COALESCE(SUM(m.classification='exact_match'),0) exact_matches,
      COALESCE(SUM(m.classification='possible_match'),0) possible_matches,
      COALESCE(SUM(m.classification='new_record'),0) new_records,
      COALESCE(SUM(m.classification='conflict'),0) conflicts,
      COALESCE(SUM(a.action_type='stage_base_existing_client'),0) existing_client,
      COALESCE(SUM(a.action_type='stage_base_existing_history'),0) existing_history,
      COALESCE(SUM(a.action_type='stage_base_new_service_existing_account'),0) new_service_existing_account,
      COALESCE(SUM(a.action_type='stage_base_new_service_new_account'),0) new_service_new_account,
      COALESCE(SUM(a.action_type='stage_base_account_alias_review'),0) account_alias_review,
      COALESCE(SUM(a.action_type='stage_base_account_conflict'),0) account_conflicts,
      (SELECT COUNT(*) FROM mobile_base_snapshots s WHERE s.batch_id=b.id) snapshot_rows
    FROM monthly_import_batches b
    LEFT JOIN staff_users u ON u.id=b.imported_by
    LEFT JOIN monthly_import_rows r ON r.batch_id=b.id AND r.import_status='confirmed'
    LEFT JOIN monthly_import_matches m ON m.import_row_id=r.id
    LEFT JOIN monthly_import_actions a ON a.import_row_id=r.id
    WHERE b.import_type='base_details' AND b.source_system='VODACOM_BASE'
    GROUP BY b.id
    ORDER BY b.created_at DESC,b.id DESC
  `);

  const [conflicts] = await db.query(`
    SELECT b.id batch_id,b.original_filename,r.source_row_number,r.phone_normalised,r.account_number,r.customer_name,
      m.classification,m.match_reason,m.candidate_json,a.action_type
    FROM monthly_import_batches b
    JOIN monthly_import_rows r ON r.batch_id=b.id
    JOIN monthly_import_matches m ON m.import_row_id=r.id
    JOIN monthly_import_actions a ON a.import_row_id=r.id
    WHERE b.import_type='base_details' AND b.source_system='VODACOM_BASE'
      AND a.action_type IN ('stage_base_account_conflict','stage_base_account_alias_review','stage_base_invalid_identity')
    ORDER BY b.created_at DESC,b.id DESC,r.source_row_number
    LIMIT 250
  `);

  const [[baseSummary]] = await db.query(`
    SELECT COUNT(*) current_lines,
      SUM(account_id IS NOT NULL) linked_accounts,
      SUM(account_id IS NULL) unlinked_accounts,
      SUM(client_id IS NOT NULL) linked_clients,
      SUM(eligible_upgrade_flag='Y') eligible_upgrades,
      SUM(churn_risk_ind='Y') churn_risk
    FROM mobile_base_current
  `);
  const [[eventSummary]] = await db.query(`
    SELECT COUNT(*) events,
      SUM(event_type='activation') activations,
      SUM(event_type='upgrade') upgrades,
      SUM(staff_id IS NOT NULL) staff_matched,
      SUM(UPPER(TRIM(COALESCE(agent_code,'')))='SADMIN') system_events,
      SUM(agent_code IS NOT NULL AND staff_id IS NULL AND UPPER(TRIM(agent_code))<>'SADMIN') staff_unmapped
    FROM crm_v_mobile_events_current
  `);
  const pendingMobileSummary = await loadPendingMobileSummary();
  return {
    batches,
    conflicts,
    baseSummary: baseSummary || {},
    eventSummary: eventSummary || {},
    pendingMobileSummary
  };
}

router.get('/backoffice/base-details', requireAuth, viewAccess, async (req, res, next) => {
  try {
    const ready = await schemaReady();
    const data = ready
      ? await loadCentre()
      : { batches: [], conflicts: [], baseSummary: {}, eventSummary: {}, pendingMobileSummary: {} };
    return res.render('base-details-centre', {
      title: 'Base Details Centre', schemaReady: ready,
      management:management(req), canReconcile:await delegation.has(req,res,'base_details.reconcile',{log:false}),canRematch:await delegation.has(req,res,'base_details.rematch',{log:false}),baseDetailsCsrf:csrf(req),
      batches: data.batches, conflicts: data.conflicts,
      baseSummary: data.baseSummary, eventSummary: data.eventSummary,
      pendingMobileSummary: data.pendingMobileSummary,
      notice: String(req.query.notice || '').slice(0, 500),
      error: String(req.query.error || '').slice(0, 700)
    });
  } catch (error) { next(error); }
});

router.post('/backoffice/base-details/:id/reconcile', requireAuth, reconcileAccess, async (req, res) => {
  try {
    if (!await schemaReady()) throw new Error('Apply the reviewed Base Details foundation SQL before reconciling.');
    const summary = management(req)?await runMatching({ batchId: req.params.id }):await reconcileDelegated(req,res);
    if(management(req))await audit(req, {
      actionType: 'base_details_reconciliation_run', entityType: 'monthly_import_batches', entityId: Number(req.params.id),
      description: `Base Details reconciliation analysed ${summary.total} confirmed rows without changing customer records.`,
      after: summary
    });
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?notice=${encodeURIComponent(
      `Reconciliation complete: ${summary.total} rows; ${summary.exact_match} exact, ${summary.possible_match} possible/history, ${summary.new_record} new service stages, ${summary.conflict} conflicts.`
    )}`);
  } catch (error) {
    if(!management(req)&&[400,403,409].includes(error.status))return denied(res,error);
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?error=${encodeURIComponent(error.message)}`);
  }
});

router.post('/backoffice/base-details/:id/stage', requireAuth, requireRole('owner','manager'), async (req, res) => {
  try {
    if (!await schemaReady()) throw new Error('Apply the reviewed Base Details foundation SQL before staging.');
    const summary = await stageBaseDetailsBatch({ batchId: req.params.id, userId: req.session.user.id });
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?notice=${encodeURIComponent(
      `Base Details staged safely: ${summary.total} current service rows and source snapshots. CRM customers/accounts were not created, merged, overwritten or deleted.`
    )}`);
  } catch (error) {
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?error=${encodeURIComponent(error.message)}`);
  }
});

router.post('/backoffice/base-details/unify-accounts', requireAuth, requireRole('owner','manager'), async (req, res) => {
  try {
    if (!await schemaReady()) throw new Error('Apply the reviewed Base Details foundation SQL first.');
    const summary = await unifyBaseAccounts({ userId: req.session.user.id });
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?notice=${encodeURIComponent(
      `Account unification complete: ${summary.createdAccounts} genuinely missing account(s) created; ${summary.linkedExisting + summary.linkedCreated} current line link(s) updated; ${summary.aliasConflicts} ambiguous legacy core(s) left untouched.`
    )}`);
  } catch (error) {
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?error=${encodeURIComponent(error.message)}`);
  }
});

router.post('/backoffice/base-details/rematch-pending-mobile', requireAuth, rematchAccess, async (req, res) => {
  try {
    if (!await schemaReady()) throw new Error('Apply the reviewed Base Details foundation SQL first.');
    if(!management(req)&&(!valid(req)||req.body.confirm_rematch!=='yes'))throw fail(403,'Confirm re-matching the pending mobile rows in a current form.');
    const summary = management(req)?await rematchPendingMobileImports():await rematchPendingMobileImports({authorize:conn=>delegation.inTransaction(req,res,conn,'base_details.rematch'),userId:req.session.user.id});
    if(management(req))await audit(req, {
      actionType: 'pending_mobile_imports_rematched', entityType: 'monthly_import_actions', entityId: null,
      description: `Re-matched ${summary.total} still-pending, not-applied activation/upgrade import decisions against the current Base Details layer.`,
      after: summary
    });
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?notice=${encodeURIComponent(
      `Pending mobile re-match complete: ${summary.total} row(s) rechecked; ${summary.protectedByBase} previous new-customer proposal(s) are now protected by the current Base Details layer; ${summary.newRecord} still require new-customer review.`
    )}`);
  } catch (error) {
    if(!management(req)&&[400,403,409].includes(error.status))return denied(res,error);
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?error=${encodeURIComponent(error.message)}`);
  }
});

router.post('/backoffice/base-details/sync-events', requireAuth, requireRole('owner','manager'), async (req, res) => {
  try {
    if (!await schemaReady()) throw new Error('Apply the reviewed Base Details foundation SQL first.');
    const summary = await syncMobileEvents({ userId: req.session.user.id });
    const unmapped = summary.unmappedCodes.length ? ` Unmapped staff code(s): ${summary.unmappedCodes.join(', ')}.` : '';
    const system = summary.systemEvents ? ` ${summary.systemEvents} system-admin event(s).` : '';
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?notice=${encodeURIComponent(
      `Mobile event ledger synchronised ${summary.total} activation/upgrade row(s); ${summary.staffMatched} staff matches, ${summary.staffUnmapped} unmapped.${system}${unmapped}`
    )}`);
  } catch (error) {
    return res.redirect(`${res.locals.basePath}/backoffice/base-details?error=${encodeURIComponent(error.message)}`);
  }
});

module.exports = router;
