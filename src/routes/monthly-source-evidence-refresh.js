'use strict';

const express = require('express');
const crypto = require('node:crypto');
const delegation = require('../middleware/tk2m-staff-delegation');
const multer = require('multer');
const { requireAuth } = require('../middleware/auth');
const { requireRole } = require('../middleware/permissions');
const { refreshMonthlySourceEvidence } = require('../services/monthly-source-evidence-refresh');

const router = express.Router();
const inherited=req=>['owner','manager'].includes(req.session?.user?.role);
const access=delegation.guard('imports.source_evidence',['owner','manager'],requireRole('owner','manager'));
function token(req){if(!req.session.sourceEvidenceCsrf)req.session.sourceEvidenceCsrf=crypto.randomBytes(32).toString('hex');return req.session.sourceEvidenceCsrf;}
function valid(req){const a=String(req.body?.source_evidence_csrf||''),b=String(req.session.sourceEvidenceCsrf||'');return /^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
const acceptedMimeTypes = new Set([
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream'
]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024, files: 1 },
  fileFilter(req, file, done) {
    const name = String(file.originalname || '').toLowerCase();
    const validExtension = name.endsWith('.xls') || name.endsWith('.xlsx');
    const validMime = acceptedMimeTypes.has(String(file.mimetype || '').toLowerCase());
    return done(validExtension && validMime ? null : new Error('Only genuine .xls and .xlsx spreadsheet reports are accepted.'), validExtension && validMime);
  }
});

router.get('/backoffice/data-import/source-evidence', requireAuth, access, (req, res) => {
  res.render('monthly-source-evidence-refresh', {
    title: 'Refresh Monthly Source Evidence', sourceEvidenceCsrf:token(req), delegatedEvidence:!inherited(req),
    notice: String(req.query.notice || '').slice(0, 500),
    error: String(req.query.error || '').slice(0, 700)
  });
});

router.post('/backoffice/data-import/refresh-source-evidence', requireAuth, access, upload.single('source_evidence_report'), async (req, res) => {
  try {
    if(!inherited(req)&&!valid(req))return res.status(403).render('error',{title:'Source evidence',message:'Reopen the source evidence form before submitting.'});
    if (!req.file) throw new Error('Select the exact original report file that is already in Monthly Import.');
    const result = await refreshMonthlySourceEvidence({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      userId: req.session.user.id,
      authorize:inherited(req)?null:conn=>delegation.inTransaction(req,res,conn,'imports.source_evidence')
    });
    const notice = `Source evidence refreshed for batch #${result.batchId}: ${result.refreshedRows} row(s). Matching, approvals and customer records were not changed.`;
    return res.redirect(`${res.locals.basePath}/backoffice/data-import/source-evidence?notice=${encodeURIComponent(notice)}`);
  } catch (error) {
    if(!inherited(req)&&error.status===403)return res.status(403).render('error',{title:'Source evidence',message:error.message});
    return res.redirect(`${res.locals.basePath}/backoffice/data-import/source-evidence?error=${encodeURIComponent(error.message)}`);
  }
});

module.exports = router;
