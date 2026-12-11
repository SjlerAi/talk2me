'use strict';

const express = require('express');
const crypto=require('node:crypto');
const db=require('../config/db');
const { requireAuth } = require('../middleware/auth');
const staffDelegation = require('../middleware/tk2m-staff-delegation');
const {
  STATUS_RULES,
  loadManagement,
  toCsv
} = require('../services/monthly-import-management');
const { retryMonthlyImportAction } = require('../services/monthly-import-finaliser');
const {previewExistingPublication,publishExistingRecords}=require('../services/monthly-import-existing-publication');
const {
  loadBulkPreview,
  withImportSnapshot,
  finaliseBulkSafe
} = require('../services/monthly-import-bulk-finaliser');
const {
  loadExceptionQueue,
  exceptionRevision,delegatedExceptionEligible,classifyRowInCurrentScope,
  correctExceptionRow,
  linkExistingTarget,
  decideException
} = require('../services/monthly-import-exceptions');

function withEvidence(rows,preview){
  const byId=new Map(preview.rows.map(r=>[Number(r.row_id),r]));
  return rows.map(row=>{const r=byId.get(Number(row.row_id));return {...row,reconciliation_category:r?.category||(preview.scopeLimitReached?'not_assessed':''),reconciliation_reason:r?.reason||(preview.scopeLimitReached?'Outside preview limit — narrow filters':'')};});
}

const router = express.Router();
const allowedRoles = new Set(['owner', 'manager']);

function ownerManagerOnly(req, res, next) {
  if (!allowedRoles.has(String(req.session.user?.role || '').toLowerCase())) {
    return res.status(403).render('error', {
      title: 'Access denied',
      message: 'Only an owner or manager can open Monthly Import Management.'
    });
  }
  next();
}

// Viewing evidence is distinct from approval, retry and publication authority.
const reportAccess = staffDelegation.guard('imports.report',['owner','manager'],ownerManagerOnly);
const previewAccess=staffDelegation.guardAny(['imports.report','imports.publish_existing'],['owner','manager'],ownerManagerOnly);
const publishAccess=staffDelegation.guard('imports.publish_existing',['owner','manager'],ownerManagerOnly);
const exceptionAccess=staffDelegation.guardAny(['imports.correct','imports.review'],['owner','manager'],ownerManagerOnly);
const correctionAccess=staffDelegation.guard('imports.correct',['owner','manager'],ownerManagerOnly);
const reviewAccess=staffDelegation.guard('imports.review',['owner','manager'],ownerManagerOnly);
const canManageImports = req => allowedRoles.has(String(req.session.user?.role || '').toLowerCase());

function exceptionCsrf(req){if(!req.session.monthlyImportExceptionCsrf)req.session.monthlyImportExceptionCsrf=crypto.randomBytes(32).toString('hex');return req.session.monthlyImportExceptionCsrf;}
function sameToken(a,b){return typeof a==='string'&&typeof b==='string'&&/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));}
function exceptionError(status,message){return Object.assign(new Error(message),{status});}
function exceptionOptions(req,res,cap){
  if(canManageImports(req))return {};
  if(!sameToken(req.body.exception_csrf,req.session.monthlyImportExceptionCsrf))throw exceptionError(403,'Reopen the exception form before submitting.');
  const review=cap==='imports.review';
  return {
    authorize:async conn=>{if(!await staffDelegation.inTransaction(req,res,conn,cap))throw exceptionError(403,'This exception responsibility has been withdrawn.');},
    validateRow:async(conn,row)=>{
      if(!delegatedExceptionEligible(row,{review,actor:req.session.user.id}))throw exceptionError(403,'This record requires management or independent protected review.');
      if(!sameToken(req.body.exception_revision,exceptionRevision(row)))throw exceptionError(409,'The exception changed. Reopen it before submitting.');
      const {safety}=await classifyRowInCurrentScope(conn,row.id);
      if(safety.safe||['completed','evidence_only'].includes(safety.category))throw exceptionError(409,'This record no longer requires an exception action. Reopen the queue.');
      if(review){
        const [[prior]]=await conn.execute("SELECT COUNT(*) n FROM audit_log WHERE staff_id=? AND entity_type='monthly_import_rows' AND entity_id=? AND action_type='monthly_import_exception_corrected'",[req.session.user.id,row.id]);
        if(Number(prior.n))throw exceptionError(403,'A different authorised reviewer must decide a record you corrected.');
      }
    }
  };
}
function exceptionFailure(req,res,error){
  if(!canManageImports(req)&&[400,403,409].includes(error.status))return res.status(error.status).render('error',{title:'Monthly Import exception',message:error.message});
  return exceptionRedirect(req,res,canManageImports(req)?error.message:'Exception could not be saved. Reopen the record and check its current status.',true);
}
function panelMode(req) {
  return String(req.query.panel || req.body.panel || '') === '1';
}

function returnQuery(req) {
  const query = new URLSearchParams(String(req.body.return_query || ''));
  if (panelMode(req)) query.set('panel', '1');
  return query;
}

function operationContext(req) {
  return {
    userId: req.session.user.id,
    ip: req.ip,
    userAgent: req.headers['user-agent']
  };
}

function exceptionRedirect(req, res, message, isError = false) {
  const query = returnQuery(req);
  query.delete('focus_row');
  query.delete('live_search');
  query.set(isError ? 'error' : 'notice', message);
  return res.redirect(`${res.locals.basePath}/backoffice/monthly-import-management/exceptions?${query.toString()}`);
}

router.get('/backoffice/monthly-import-management', requireAuth, reportAccess, async (req, res, next) => {
  try {
    const [management,bulkPreview]=await withImportSnapshot(async connection=>[
      await loadManagement(req.query,{connection,panelMode:panelMode(req)}),
      await loadBulkPreview(req.query,{connection})
    ]);
    res.render('monthly-import-management', {
      title: 'Monthly Import Management',
      ...management,
      canManageImports: canManageImports(req),
      rows:withEvidence(management.rows,bulkPreview),
      bulkPreview,
      statusRules: STATUS_RULES,
      notice: String(req.query.notice || '').slice(0, 500),
      error: String(req.query.error || '').slice(0, 500)
    });
  } catch (error) { next(error); }
});

router.get('/backoffice/monthly-import-management/bulk/preview',
  requireAuth, previewAccess, async (req, res, next) => {
    try {
      if(req.query.view==='publish'){
        if(!await staffDelegation.has(req,res,'imports.publish_existing',{log:false}))return res.status(403).render('error',{title:'Access denied',message:'Publication is a separate responsibility.'});
        const publication=await previewExistingPublication(req.session.user.id,req.query);
        const token=crypto.randomBytes(32).toString('hex');
        req.session.existingPublication={ids:publication.ids,revision:publication.revision,token,actor:req.session.user.id,expires:Date.now()+10*60*1000};
        res.set('Cache-Control','private, no-store');
        return res.render('monthly-import-bulk-preview',{title:'Publish Approved Existing Records',publication,publicationToken:token,returnQuery:new URLSearchParams({view:'publish',...(publication.batch?{batch:publication.batch}:{}),...(panelMode(req)?{panel:'1'}:{})}).toString()});
      }
      if(!await staffDelegation.has(req,res,'imports.report',{log:false}))return res.status(403).render('error',{title:'Access denied',message:'General import reporting is a separate responsibility.'});
      const preview = await loadBulkPreview(req.query);
      res.render('monthly-import-bulk-preview', {
        title: 'Preview Safe Monthly Import Records',
        canManageImports: canManageImports(req),
        preview,
        returnQuery: new URLSearchParams(req.query).toString()
      });
    } catch (error) { next(error); }
  });

router.get('/backoffice/monthly-import-management/exceptions',
  requireAuth, exceptionAccess, async (req, res, next) => {
    try {
      const manager=canManageImports(req);
      const allowCorrection=manager||await staffDelegation.has(req,res,'imports.correct',{log:false});
      const allowReview=manager||await staffDelegation.has(req,res,'imports.review',{log:false});
      const [priorCorrections]=!manager&&allowReview?await db.execute("SELECT DISTINCT entity_id FROM audit_log WHERE staff_id=? AND entity_type='monthly_import_rows' AND action_type='monthly_import_exception_corrected'",[req.session.user.id]):[[]];
      const ownCorrections=new Set(priorCorrections.map(row=>Number(row.entity_id)));
      const canReviewRow=row=>manager||allowReview&&!ownCorrections.has(Number(row.row_id))&&delegatedExceptionEligible(row,{review:true,actor:req.session.user.id});
      const eligibleRow=row=>manager||(allowCorrection&&delegatedExceptionEligible(row))||canReviewRow(row);
      const queue = await loadExceptionQueue(req.query, { panelMode: panelMode(req),eligibleRow,allowLiveSearch:canReviewRow,candidateOnly:!manager });
      res.render('monthly-import-exceptions', {
        title: 'Resolve Monthly Import Exceptions',
        ...queue,
        manager,allowCorrection,allowReview,exceptionCsrf:manager?'':exceptionCsrf(req),
        rows:queue.rows.map(row=>({...row,canCorrect:manager||allowCorrection&&delegatedExceptionEligible(row),canReview:canReviewRow(row),exceptionRevision:exceptionRevision(row)})),
        returnQuery: new URLSearchParams(req.query).toString(),
        notice: String(req.query.notice || '').slice(0, 500),
        error: String(req.query.error || '').slice(0, 500)
      });
    } catch (error) { next(error); }
  });

router.post('/backoffice/monthly-import-management/exceptions/:rowId/correct',
  requireAuth, correctionAccess, async (req, res) => {
    try {
      const fields = {};
      for (const key of ['customer_name', 'phone_original', 'account_number']) {
        if (Object.prototype.hasOwnProperty.call(req.body, key)) fields[key] = req.body[key];
      }
      const safety = await correctExceptionRow(req.params.rowId, fields, operationContext(req),exceptionOptions(req,res,'imports.correct'));
      return exceptionRedirect(req, res, safety.safe
        ? 'Record corrected and rechecked. It is now safe and has returned to bulk approval.'
        : `Record corrected and rechecked. It still needs attention: ${safety.reason}`);
    } catch (error) {
      return exceptionFailure(req,res,error);
    }
  });

router.post('/backoffice/monthly-import-management/exceptions/:rowId/link',
  requireAuth, reviewAccess, async (req, res) => {
    try {
      const safety = await linkExistingTarget(
        req.params.rowId, req.body.target_type, req.body.target_id, operationContext(req),exceptionOptions(req,res,'imports.review')
      );
      return exceptionRedirect(req, res, safety.safe
        ? 'Live record selected and rechecked. The imported record is now safe for bulk approval.'
        : `Live record selected, but the imported record still needs attention: ${safety.reason}`);
    } catch (error) {
      return exceptionFailure(req,res,error);
    }
  });

router.post('/backoffice/monthly-import-management/exceptions/:rowId/decision',
  requireAuth, reviewAccess, async (req, res) => {
    try {
      if(!canManageImports(req)&&!['defer','reject'].includes(String(req.body.decision)))throw exceptionError(403,'Protected fixed creation approval remains with management.');
      const safety = await decideException(
        req.params.rowId, req.body.decision, req.body.reason, operationContext(req),exceptionOptions(req,res,'imports.review')
      );
      return exceptionRedirect(req, res, safety.safe
        ? 'Decision saved. This record is now safe for bulk approval.'
        : `Decision saved. The record remains excluded: ${safety.reason}`);
    } catch (error) {
      return exceptionFailure(req,res,error);
    }
  });

router.post('/backoffice/monthly-import-management/bulk/publish-existing',
  requireAuth,publishAccess,async(req,res,next)=>{
    const pending=req.session.existingPublication;
    if(!pending||pending.actor!==req.session.user.id||pending.expires<=Date.now()||!sameToken(req.body.publication_token,pending.token)||req.body.confirm_publication!=='yes')return res.status(403).render('error',{title:'Publication confirmation required',message:'Open a fresh preview and confirm the selected existing records.'});
    delete req.session.existingPublication;
    try{
      const result=await publishExistingRecords(operationContext(req),pending,conn=>staffDelegation.inTransaction(req,res,conn,'imports.publish_existing'));
      return res.render('monthly-import-bulk-results',{title:'Approved Existing Records Published',result,publicationMode:true,returnQuery:'view=publish'+(panelMode(req)?'&panel=1':'')});
    }catch(error){
      if([400,403,409].includes(error.status))return res.status(error.status).render('error',{title:'Publication not completed',message:error.message});
      console.error('Existing publication transaction failed',error.code||error.name);
      return res.status(409).render('error',{title:'Publication not completed',message:'The update could not be completed safely. Check the current publication preview before attempting again.'});
    }
  });

router.post('/backoffice/monthly-import-management/bulk/finalise',
  requireAuth, ownerManagerOnly, async (req, res, next) => {
    try {
      if (String(req.body.confirm_bulk || '') !== 'yes') throw new Error('Confirm the bulk-safe finalisation before continuing.');
      const scope = Object.fromEntries(new URLSearchParams(String(req.body.return_query || '')));
      const result = await finaliseBulkSafe(scope, {
        userId: req.session.user.id,
        ip: req.ip,
        userAgent: req.headers['user-agent']
      });
      res.render('monthly-import-bulk-results', {
        title: 'Bulk Monthly Import Results',
        result,
        returnQuery: new URLSearchParams(scope).toString()
      });
    } catch (error) { next(error); }
  });

router.get('/backoffice/monthly-import-management.csv', requireAuth, reportAccess, async (req, res, next) => {
  try {
    const [management,preview]=await withImportSnapshot(async connection=>[
      await loadManagement(req.query,{connection,exportAll:true,panelMode:panelMode(req)}),
      await loadBulkPreview(req.query,{connection})
    ]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="monthly-import-management.csv"');
    res.send(`\uFEFF${toCsv(withEvidence(management.rows,preview))}`);
  } catch (error) { next(error); }
});

router.post('/backoffice/monthly-import-management/actions/:id/retry',
  requireAuth, ownerManagerOnly, async (req, res) => {
    const query = returnQuery(req);
    try {
      const result = await retryMonthlyImportAction(req.params.id, {
        ...operationContext(req)
      });
      query.set('notice', `Action #${result.actionId} completed safely. Live ${result.targetType} #${result.targetId} is now linked.`);
    } catch (error) {
      query.set('error', error.message);
    }
    if (req.body.return_to === 'exceptions') {
      return res.redirect(`${res.locals.basePath}/backoffice/monthly-import-management/exceptions?${query.toString()}`);
    }
    res.redirect(`${res.locals.basePath}/backoffice/monthly-import-management?${query.toString()}`);
  });

module.exports = router;
module.exports.ownerManagerOnly = ownerManagerOnly;
module.exports.operationContext = operationContext;
