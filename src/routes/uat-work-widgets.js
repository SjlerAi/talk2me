const express = require('express');
const db = require('../config/db');
const {taskWorklistId,ownerReviewTask}=require('../services/tk2m-upgrade-worklists');
const { requireAuth } = require('../middleware/auth');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureAgentResponsibilitySchema } = require('../services/office-intelligence-agent');
const {prepareNaturalCommand,chooseNaturalCommand,continueNaturalPronoun,naturalNameReply,continueNaturalIncomplete,naturalDetailReply}=require('../services/cudo-natural-plan');
const {sendNaturalCommand}=require('../services/cudo-natural-send');
const { trackEvent } = require('../services/usage-telemetry');
const chatAudit = require('../services/staff-chat-audit');
const tk2mCommsLive=String(process.env.CRM_LIVE_MODE||'').toLowerCase()==='true';
const tk2mChatWindow=tk2mCommsLive?'AND created_at>=DATE_SUB(NOW(),INTERVAL 2 DAY)':'';
const tk2mMessageWindow=tk2mCommsLive?'AND m.created_at>=DATE_SUB(NOW(),INTERVAL 2 DAY)':'';
const tk2mTaskWindow=tk2mCommsLive?'AND t.created_at>=DATE_SUB(NOW(),INTERVAL 2 DAY)':'';
const {getArchiveCutoffs}=require('../services/tk2m-communications-archive');
const { getTaskAttachmentDownload } = require('../services/work-dispatch');
const { ensureWorkOperatingSchema, getMyWorkOverview, getOfficeScorecard, getTargetCentre, saveTargetGoal, getMonthlyImportSummary } = require('../services/work-operating-model');

const router = express.Router();
const IS_UAT = String(process.env.UAT_MODE || '').trim().toLowerCase() === 'true';
const MANAGEMENT_ROLES = new Set(['owner', 'admin', 'manager']);
const ACTIVE_TASKS = "('unread','seen','in_progress')";
const privateRoot = String(process.env.PRIVATE_UPLOAD_DIR || '').trim();
const voiceDir = path.join(privateRoot, 'messages', 'voice');
const taskAttachmentDir = path.join(privateRoot, 'tasks', 'attachments');
let schemaPromise;

function management(user) {
  return Boolean(user && MANAGEMENT_ROLES.has(String(user.role || '').toLowerCase()));
}

function idOf(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function clean(value, max = 5000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// An optional usage-audit write must never prevent receiving or sending a
// customer's/staff member's message. Failures are server logged for repair.
async function auditBestEffort(label,fn) {
  try{return await fn();}
  catch(error){console.error('Staff chat audit '+label+' failed:',error.message);return null;}
}

function staffShortName(row) {
  const email=clean(row?.email,255).toLowerCase();
  const username=clean(row?.username,80).toLowerCase();
  if(email==='gerda@talk-online.co.za'||username==='gerda') return 'Gerda';
  const first=clean(row?.first_name,120);
  if(first){
    if(/^van\s+zyl$/i.test(first)) return 'Van Zyl';
    return first.split(/\s+/)[0];
  }
  if(username && !username.includes('@')){
    if(username==='vanzyl') return 'Van Zyl';
    return username.charAt(0).toUpperCase()+username.slice(1);
  }
  const full=clean(row?.full_name,180);
  return full ? full.split(/\s+/)[0] : clean(row?.email,255) || 'Staff';
}

function broadcastEligibleStaff(row,actorId) {
  const username=clean(row?.username,80).toLowerCase();
  const email=clean(row?.email,255).toLowerCase();
  const fullName=clean(row?.full_name,180).toLowerCase();
  return Number(row?.id)!==Number(actorId)
    && !['test','uat-test'].includes(username)
    && !/^test(?:[._+-]|@)/.test(email)
    && fullName!=='test';
}


function sqlDateTime(value) {
  const raw = clean(value, 19);
  if (!raw) return null;
  const normalized = raw.replace('T', ' ');
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(normalized)) return null;
  return normalized.length === 16 ? `${normalized}:00` : normalized;
}

function directKey(a, b) {
  const first = Math.min(Number(a), Number(b));
  const second = Math.max(Number(a), Number(b));
  return `direct:${first}:${second}`;
}

async function resolveConversation(userId, token) {
  const raw = clean(token, 80);
  if (raw === 'office') return { token: 'office', key: 'office', type: 'office', other: null };
  const match = raw.match(/^direct:(\d+)$/);
  if (!match) return null;
  const otherId = idOf(match[1]);
  if (!otherId || otherId === Number(userId)) return null;
  const [[staff]] = await db.execute('SELECT id,full_name,role FROM staff_users WHERE id=:id AND is_active=1 LIMIT 1', { id: otherId });
  if (!staff) return null;
  return { token: `direct:${otherId}`, key: directKey(userId, otherId), type: 'direct', other: staff };
}

function authorisedForKey(userId, key) {
  if (key === 'office') return true;
  const match = String(key || '').match(/^direct:(\d+):(\d+)$/);
  return Boolean(match && (Number(match[1]) === Number(userId) || Number(match[2]) === Number(userId)));
}

async function ensureSchema() {
  if (!IS_UAT) throw new Error('UAT work widgets are disabled outside UAT.');
  if (!schemaPromise) {
    schemaPromise = (async () => {
      if (!privateRoot || privateRoot === '/home/uent/talk2me_private_uploads') throw new Error('UAT work widgets require the isolated private upload directory.');
      fs.mkdirSync(voiceDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(taskAttachmentDir, { recursive: true, mode: 0o700 });
      await db.query(`CREATE TABLE IF NOT EXISTS staff_chat_messages (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        conversation_key VARCHAR(80) NOT NULL,
        sender_staff_id BIGINT UNSIGNED NOT NULL,
        message_type VARCHAR(20) NOT NULL DEFAULT 'text',
        body TEXT NULL,
        voice_filename VARCHAR(255) NULL,
        voice_mime VARCHAR(100) NULL,
        voice_bytes BIGINT UNSIGNED NULL,
        voice_seconds SMALLINT UNSIGNED NULL,
        related_client_id BIGINT UNSIGNED NULL,
        related_task_id BIGINT UNSIGNED NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_staff_chat_conversation (conversation_key,id),
        KEY idx_staff_chat_sender (sender_staff_id,created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await db.query(`CREATE TABLE IF NOT EXISTS staff_chat_reads (
        staff_id BIGINT UNSIGNED NOT NULL,
        conversation_key VARCHAR(80) NOT NULL,
        last_read_message_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (staff_id,conversation_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await auditBestEffort('schema',()=>chatAudit.ensureSchema());
      await db.query(`CREATE TABLE IF NOT EXISTS staff_task_workflow (
        task_id BIGINT UNSIGNED NOT NULL,
        workflow_state VARCHAR(40) NOT NULL DEFAULT 'active',
        my_priority_date DATE NULL,
        completed_by BIGINT UNSIGNED NULL,
        completed_at DATETIME NULL,
        acknowledged_by BIGINT UNSIGNED NULL,
        acknowledged_at DATETIME NULL,
        returned_by BIGINT UNSIGNED NULL,
        returned_at DATETIME NULL,
        return_reason TEXT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (task_id),
        KEY idx_task_workflow_state (workflow_state,updated_at),
        KEY idx_task_workflow_priority (my_priority_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await db.query(`CREATE TABLE IF NOT EXISTS staff_task_notifications (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        task_id BIGINT UNSIGNED NOT NULL,
        recipient_staff_id BIGINT UNSIGNED NOT NULL,
        actor_staff_id BIGINT UNSIGNED NULL,
        event_type VARCHAR(50) NOT NULL,
        notification_text VARCHAR(500) NOT NULL,
        action_required TINYINT(1) NOT NULL DEFAULT 0,
        is_read TINYINT(1) NOT NULL DEFAULT 0,
        read_at DATETIME NULL,
        resolved_at DATETIME NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_task_notifications_recipient (recipient_staff_id,resolved_at,is_read,created_at),
        KEY idx_task_notifications_task (task_id,recipient_staff_id,action_required,resolved_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await db.query(`CREATE TABLE IF NOT EXISTS staff_task_attachments (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        task_id BIGINT UNSIGNED NOT NULL,
        comment_id BIGINT UNSIGNED NULL,
        uploaded_by BIGINT UNSIGNED NOT NULL,
        original_name VARCHAR(255) NOT NULL,
        stored_filename VARCHAR(255) NOT NULL,
        mime_type VARCHAR(120) NOT NULL,
        file_bytes BIGINT UNSIGNED NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_task_attachments_task (task_id,created_at),
        KEY idx_task_attachments_comment (comment_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

const mimeExtensions = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav'
};

const voiceStorage = multer.diskStorage({
  destination(req, file, callback) {
    try {
      fs.mkdirSync(voiceDir, { recursive: true, mode: 0o700 });
      callback(null, voiceDir);
    } catch (error) { callback(error); }
  },
  filename(req, file, callback) {
    const extension = mimeExtensions[String(file.mimetype || '').toLowerCase()] || '.webm';
    callback(null, `${Date.now()}-${crypto.randomBytes(12).toString('hex')}${extension}`);
  }
});

const uploadVoice = multer({
  storage: voiceStorage,
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter(req, file, callback) {
    const mime = String(file.mimetype || '').toLowerCase();
    callback(mimeExtensions[mime] ? null : new Error('Unsupported voice-note format.'), Boolean(mimeExtensions[mime]));
  }
}).single('voice');


const taskFileTypes = new Map([
  ['.pdf', new Set(['application/pdf'])],
  ['.doc', new Set(['application/msword'])],
  ['.docx', new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document'])],
  ['.xls', new Set(['application/vnd.ms-excel'])],
  ['.xlsx', new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])],
  ['.ppt', new Set(['application/vnd.ms-powerpoint'])],
  ['.pptx', new Set(['application/vnd.openxmlformats-officedocument.presentationml.presentation'])],
  ['.csv', new Set(['text/csv','application/csv','application/vnd.ms-excel','text/plain'])],
  ['.txt', new Set(['text/plain'])],
  ['.rtf', new Set(['application/rtf','text/rtf'])],
  ['.jpg', new Set(['image/jpeg'])],
  ['.jpeg', new Set(['image/jpeg'])],
  ['.png', new Set(['image/png'])],
  ['.webp', new Set(['image/webp'])]
]);

function taskFileExtension(file) {
  return path.extname(String(file?.originalname || '')).toLowerCase();
}

const taskAttachmentStorage = multer.diskStorage({
  destination(req, file, callback) {
    try {
      fs.mkdirSync(taskAttachmentDir, { recursive: true, mode: 0o700 });
      callback(null, taskAttachmentDir);
    } catch (error) { callback(error); }
  },
  filename(req, file, callback) {
    const extension = taskFileExtension(file);
    callback(null, `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${extension}`);
  }
});

const uploadTaskFiles = multer({
  storage: taskAttachmentStorage,
  limits: { fileSize: 15 * 1024 * 1024, files: 5 },
  fileFilter(req, file, callback) {
    const extension = taskFileExtension(file);
    const allowedMimes = taskFileTypes.get(extension);
    const mime = String(file.mimetype || '').toLowerCase();
    const allowed = Boolean(allowedMimes && allowedMimes.has(mime));
    callback(allowed ? null : new Error('Only PDF, Word, Excel, PowerPoint, CSV, text, RTF and common image files can be attached.'), allowed);
  }
}).array('attachments', 5);

function cleanupTaskFiles(files) {
  for (const file of Array.isArray(files) ? files : []) {
    if (file?.path) fs.unlink(file.path, () => {});
  }
}

function taskUploadMiddleware(req, res, next) {
  uploadTaskFiles(req, res, error => {
    if (!error) return next();
    cleanupTaskFiles(req.files);
    return res.status(400).json({ ok: false, error: error.message || 'The attachment could not be uploaded.' });
  });
}

async function saveTaskAttachments({ taskId, commentId, userId, files }) {
  const received = Array.isArray(files) ? files : [];
  for (const file of received) {
    await db.execute(`INSERT INTO staff_task_attachments
      (task_id,comment_id,uploaded_by,original_name,stored_filename,mime_type,file_bytes)
      VALUES (:taskId,:commentId,:userId,:originalName,:storedFilename,:mimeType,:fileBytes)`, {
      taskId,
      commentId: commentId || null,
      userId,
      originalName: clean(path.basename(String(file.originalname || 'attachment')), 255),
      storedFilename: path.basename(String(file.filename || '')),
      mimeType: clean(file.mimetype, 120),
      fileBytes: Number(file.size || 0)
    });
  }
  return received.length;
}

function taskAccessibleTo(task, user) {
  const userId = Number(user?.id);
  return Boolean(task && (management(user) || Number(task.assigned_to) === userId || Number(task.created_by) === userId));
}

async function markConversationRead(userId, key, messageId) {
  if (!messageId) return;
  await db.execute(`INSERT INTO staff_chat_reads (staff_id,conversation_key,last_read_message_id)
    VALUES (:userId,:key,:messageId)
    ON DUPLICATE KEY UPDATE last_read_message_id=GREATEST(last_read_message_id,VALUES(last_read_message_id)),updated_at=NOW()`, {
    userId, key, messageId
  });
}

async function conversationSummary(userId, token, name, staffId = null, archiveChatId = 0) {
  const resolved = staffId ? { key: directKey(userId, staffId) } : { key: 'office' };
  const [[latest]] = await db.execute(`SELECT m.id,m.message_type,m.body,m.created_at,m.sender_staff_id,s.full_name sender_name
    FROM staff_chat_messages m JOIN staff_users s ON s.id=m.sender_staff_id
    WHERE m.conversation_key=:key AND m.id>:archiveChatId ${tk2mMessageWindow} ORDER BY m.id DESC LIMIT 1`, { key: resolved.key, archiveChatId });
  const [[read]] = await db.execute('SELECT last_read_message_id FROM staff_chat_reads WHERE staff_id=:userId AND conversation_key=:key LIMIT 1', { userId, key: resolved.key });
  const [[count]] = await db.execute(`SELECT COUNT(*) total FROM staff_chat_messages
    WHERE conversation_key=:key AND id>GREATEST(:lastRead,:archiveChatId) AND sender_staff_id<>:userId ${tk2mChatWindow}`, {
    key: resolved.key, lastRead: Number(read?.last_read_message_id || 0), archiveChatId, userId
  });
  return {
    token,
    name,
    staffId,
    unread: Number(count?.total || 0),
    latest: latest ? {
      id: latest.id,
      type: latest.message_type,
      preview: latest.message_type === 'voice' ? 'Voice note' : clean(latest.body, 90),
      senderName: latest.sender_name,
      senderId: latest.sender_staff_id,
      createdAt: latest.created_at
    } : null
  };
}

async function taskNotification({ taskId, recipientId, actorId, eventType, message, actionRequired = false }) {
  if (!recipientId || Number(recipientId) === Number(actorId)) return;
  await db.execute(`INSERT INTO staff_task_notifications
    (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required)
    VALUES (:taskId,:recipientId,:actorId,:eventType,:message,:required)`, {
    taskId, recipientId, actorId: actorId || null, eventType, message: clean(message, 500), required: actionRequired ? 1 : 0
  });
}

async function getTask(taskId) {
  const [[task]] = await db.execute(`SELECT t.*,ass.full_name assigned_name,creator.full_name created_by_name,
    cl.client_name related_client_name,
    COALESCE(w.workflow_state,CASE WHEN t.status='completed' THEN 'accepted' ELSE 'active' END) workflow_state,
    w.my_priority_date,w.completed_at workflow_completed_at,w.acknowledged_at,w.returned_at,w.return_reason
    FROM staff_tasks t
    JOIN staff_users ass ON ass.id=t.assigned_to
    JOIN staff_users creator ON creator.id=t.created_by
    LEFT JOIN clients cl ON cl.id=t.related_client_id
    LEFT JOIN staff_task_workflow w ON w.task_id=t.id
    WHERE t.id=:taskId LIMIT 1`, { taskId });
  return task || null;
}

router.get('/api/uat/widgets/health', async (req, res) => {
  if (!IS_UAT || String(process.env.CRM_LIVE_MODE || '').toLowerCase()==='true') return res.sendStatus(404);
  try {
    await ensureSchema();
    const [rows] = await db.execute(`SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('staff_chat_messages','staff_chat_reads','staff_tasks','staff_task_workflow','staff_task_attachments')`);
    const names = new Set(rows.map(row => row.TABLE_NAME));
    res.json({
      status: names.size === 5 ? 'ok' : 'error',
      environment: 'uat',
      chat: names.has('staff_chat_messages') && names.has('staff_chat_reads'),
      tasks: names.has('staff_tasks') && names.has('staff_task_workflow'),
      taskAttachments: names.has('staff_task_attachments'),
      voiceDirectory: privateRoot === '/home/uent/talk2me_uat_private_uploads' ||
        (String(process.env.CRM_STAGE_MODE || '').toLowerCase()==='true' &&
         privateRoot === '/home/talk/crm-migration/staging-uploads/talk2me_uat_private_uploads') ||
        (String(process.env.CRM_LIVE_MODE || '').toLowerCase()==='true' &&
         privateRoot === '/home/talk/crm-live/uploads/talk2me_uat_private_uploads')
    });
  } catch (error) {
    res.status(503).json({ status: 'error', environment: 'uat' });
  }
});

router.get('/api/uat/work/health', async (req,res) => {
  if (!IS_UAT || String(process.env.CRM_LIVE_MODE || '').toLowerCase()==='true') return res.sendStatus(404);
  try {
    await ensureWorkOperatingSchema();
    const [rows]=await db.execute(`SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('staff_target_goals','staff_target_weekly')`);
    const names=new Set(rows.map(row=>row.TABLE_NAME));
    res.json({
      status:names.size===2?'ok':'error',
      environment:'uat',
      workOperatingModel:true,
      targets:names.has('staff_target_goals')&&names.has('staff_target_weekly'),
      myWork:true,
      scorecard:true,
      importSummary:true
    });
  } catch(error) {
    res.status(503).json({status:'error',environment:'uat',workOperatingModel:false,error:error.message});
  }
});

router.get('/api/uat/work/overview', requireAuth, async (req,res,next) => {
  try {
    await ensureSchema();
    const overview=await getMyWorkOverview({userId:Number(req.session.user.id),month:req.query.month});
    res.json({ok:true,overview});
  } catch(error){next(error);}
});

router.get('/api/uat/work/scorecard', requireAuth, async (req,res,next) => {
  try {
    if(String(req.session.user.role||'').toLowerCase()!=='owner') return res.sendStatus(403);
    const scorecard=await getOfficeScorecard({rangeKey:req.query.range||'month'});
    res.json({ok:true,scorecard});
  } catch(error){next(error);}
});

router.get('/api/uat/work/targets', requireAuth, async (req,res,next) => {
  try {
    const owner=String(req.session.user.role||'').toLowerCase()==='owner';
    const requested=owner?idOf(req.query.staff_id):Number(req.session.user.id);
    const targets=await getTargetCentre({staffId:requested,month:req.query.month,actorId:Number(req.session.user.id)});
    res.json({ok:true,owner,targets});
  } catch(error){next(error);}
});

router.post('/api/uat/work/targets/:id', requireAuth, async (req,res,next) => {
  try {
    if(String(req.session.user.role||'').toLowerCase()!=='owner') return res.sendStatus(403);
    await saveTargetGoal({
      goalId:idOf(req.params.id),
      actorId:Number(req.session.user.id),
      targetValue:req.body?.target,
      weeks:Array.isArray(req.body?.weeks)?req.body.weeks:[]
    });
    const targets=await getTargetCentre({month:req.body?.month,actorId:Number(req.session.user.id)});
    res.json({ok:true,targets});
  } catch(error){next(error);}
});

router.get('/api/uat/work/import-summary', requireAuth, async (req,res,next) => {
  try {
    if(String(req.session.user.role||'').toLowerCase()!=='owner') return res.sendStatus(403);
    const summary=await getMonthlyImportSummary({month:req.query.month});
    res.json({ok:true,summary});
  } catch(error){next(error);}
});

router.get('/api/uat/chat/bootstrap', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const userId = Number(req.session.user.id);
    const [staff] = await db.execute('SELECT id,full_name,role FROM staff_users WHERE is_active=1 ORDER BY full_name');
    const archive=await getArchiveCutoffs(db,userId);
    const conversations = [await conversationSummary(userId, 'office', 'Office', null, archive.chatId)];
    for (const person of staff) {
      if (Number(person.id) === userId) continue;
      conversations.push(await conversationSummary(userId, `direct:${person.id}`, person.full_name, person.id, archive.chatId));
    }
    const [[system]] = await db.execute(`SELECT COUNT(*) total FROM staff_task_notifications
      WHERE recipient_staff_id=:userId AND id>:archivedWorkflowId AND resolved_at IS NULL AND (is_read=0 OR action_required=1) ${tk2mChatWindow}`, { userId,archivedWorkflowId:archive.workflowId });
    res.json({
      ok: true,
      user: { id: userId, name: req.session.user.full_name, role: req.session.user.role },
      staff,
      conversations,
      unreadTotal: conversations.reduce((sum, item) => sum + item.unread, 0),
      systemUnread: Number(system?.total || 0)
    });
  } catch (error) { next(error); }
});

router.get('/api/uat/chat/messages', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const userId = Number(req.session.user.id);
    const conversation = await resolveConversation(userId, req.query.conversation);
    if (!conversation) return res.status(400).json({ ok: false, error: 'Invalid conversation.' });
    const archive=await getArchiveCutoffs(db,userId);
    const [rows] = await db.execute(`SELECT m.*,s.full_name sender_name
      FROM staff_chat_messages m JOIN staff_users s ON s.id=m.sender_staff_id
      WHERE m.conversation_key=:key AND m.id>:archivedChatId ${tk2mMessageWindow} ORDER BY m.id DESC LIMIT 120`, { key: conversation.key,archivedChatId:archive.chatId });
    const messages = rows.reverse().map(row => ({
      id: row.id,
      senderId: row.sender_staff_id,
      senderName: row.sender_name,
      type: row.message_type,
      body: row.body || '',
      voiceUrl: row.message_type === 'voice' ? `${res.locals.basePath}/api/uat/chat/voice/${row.id}` : null,
      voiceSeconds: row.voice_seconds || null,
      relatedClientId: row.related_client_id || null,
      relatedTaskId: row.related_task_id || null,
      createdAt: row.created_at
    }));
    const lastId = messages.length ? Number(messages[messages.length - 1].id) : 0;
    const [[readBefore]] = await db.execute(
      'SELECT last_read_message_id FROM staff_chat_reads WHERE staff_id=:userId AND conversation_key=:key LIMIT 1',
      {userId,key:conversation.key});
    const unreadBefore = Number(readBefore?.last_read_message_id||0);
    const firstOpened = Number(await auditBestEffort('message receipts',()=>
      chatAudit.saveMessageReads(db,userId,conversation.key,
        rows.filter(row=>Number(row.id)>unreadBefore)))||0);
    await markConversationRead(userId, conversation.key, lastId);
    await trackEvent({staffId:userId,eventType:'work_chat_opened',screenKey:'work_messages',
      routePath:'/api/uat/chat/messages',moduleName:'work',httpMethod:'GET',httpStatus:200,
      metadata:{conversationType:conversation.type,newReadReceipts:firstOpened}});
    res.json({ ok: true, conversation: { token: conversation.token, type: conversation.type, name: conversation.other?.full_name || 'Office' }, messages });
  } catch (error) { next(error); }
});

router.post('/api/uat/chat/messages', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const userId = Number(req.session.user.id);
    const conversation = await resolveConversation(userId, req.body.conversation);
    if (!conversation) return res.status(400).json({ ok: false, error: 'Choose a valid conversation.' });
    const body = clean(req.body.body, 4000);
    if (!body) return res.status(400).json({ ok: false, error: 'Type a message.' });
    const relatedClientId = idOf(req.body.related_client_id);
    const relatedTaskId = idOf(req.body.related_task_id);
    const replyToMessageId=await auditBestEffort('text reply lookup',()=>
      chatAudit.lastIncomingAwaitingReply(db,userId,conversation.key));
    const [result] = await db.execute(`INSERT INTO staff_chat_messages
      (conversation_key,sender_staff_id,message_type,body,related_client_id,related_task_id)
      VALUES (:key,:userId,'text',:body,:relatedClientId,:relatedTaskId)`, {
      key: conversation.key, userId, body, relatedClientId, relatedTaskId
    });
    await markConversationRead(userId, conversation.key, result.insertId);
    if(replyToMessageId)await auditBestEffort('text reply link',()=>
      chatAudit.saveMessageReply(db,result.insertId,replyToMessageId,userId));
    await trackEvent({
      staffId:userId,eventType:'work_message_sent',screenKey:'work_messages',routePath:'/api/uat/chat/messages',
      moduleName:'work',entityType:'staff_chat_messages',entityId:result.insertId,httpMethod:'POST',httpStatus:200,
      metadata:{conversationType:conversation.type,replyLinked:Boolean(replyToMessageId)}
    });
    res.json({ ok: true, id: result.insertId });
  } catch (error) { next(error); }
});

router.post('/api/uat/chat/voice', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    uploadVoice(req, res, async error => {
      if (error) return res.status(400).json({ ok: false, error: error.message || 'Voice note could not be uploaded.' });
      try {
        const userId = Number(req.session.user.id);
        const conversation = await resolveConversation(userId, req.body.conversation);
        if (!conversation || !req.file) {
          if (req.file?.path) fs.unlink(req.file.path, () => {});
          return res.status(400).json({ ok: false, error: !conversation ? 'Choose a valid conversation.' : 'No voice note received.' });
        }
        const seconds = Math.max(1, Math.min(180, Number(req.body.duration_seconds || 1)));
        const relatedClientId = idOf(req.body.related_client_id);
        const relatedTaskId = idOf(req.body.related_task_id);
        const replyToMessageId=await auditBestEffort('voice reply lookup',()=>
          chatAudit.lastIncomingAwaitingReply(db,userId,conversation.key));
        const [result] = await db.execute(`INSERT INTO staff_chat_messages
          (conversation_key,sender_staff_id,message_type,voice_filename,voice_mime,voice_bytes,voice_seconds,related_client_id,related_task_id)
          VALUES (:key,:userId,'voice',:filename,:mime,:bytes,:seconds,:relatedClientId,:relatedTaskId)`, {
          key: conversation.key, userId, filename: req.file.filename, mime: req.file.mimetype, bytes: req.file.size, seconds,
          relatedClientId, relatedTaskId
        });
        await markConversationRead(userId, conversation.key, result.insertId);
        if(replyToMessageId)await auditBestEffort('voice reply link',()=>
          chatAudit.saveMessageReply(db,result.insertId,replyToMessageId,userId));
        await trackEvent({staffId:userId,eventType:'work_voice_message_sent',screenKey:'work_messages',
          routePath:'/api/uat/chat/voice',moduleName:'work',
          entityType:'staff_chat_messages',entityId:result.insertId,httpMethod:'POST',httpStatus:200,
          metadata:{conversationType:conversation.type,replyLinked:Boolean(replyToMessageId)}});
        res.json({ ok: true, id: result.insertId });
      } catch (inner) {
        if (req.file?.path) fs.unlink(req.file.path, () => {});
        next(inner);
      }
    });
  } catch (error) { next(error); }
});

router.get('/api/uat/chat/voice/:id', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const id = idOf(req.params.id);
    if (!id) return res.sendStatus(404);
    const [[message]] = await db.execute(`SELECT id,conversation_key,voice_filename,voice_mime,voice_bytes
      FROM staff_chat_messages WHERE id=:id AND message_type='voice' LIMIT 1`, { id });
    if (!message || !authorisedForKey(Number(req.session.user.id), message.conversation_key)) return res.sendStatus(404);
    const filename = path.basename(String(message.voice_filename || ''));
    const filePath = path.join(voiceDir, filename);
    if (!filename || !fs.existsSync(filePath)) return res.sendStatus(404);
    res.set('Cache-Control', 'private, no-store');
    res.type(message.voice_mime || 'audio/webm');
    res.sendFile(filePath);
  } catch (error) { next(error); }
});

router.get('/api/uat/chat/system', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const userId = Number(req.session.user.id);
    const archive=await getArchiveCutoffs(db,userId);
    const [alerts] = await db.execute(`SELECT n.id,n.task_id,n.event_type,n.notification_text,n.action_required,n.is_read,n.created_at,t.title,t.priority,t.status
      FROM staff_task_notifications n JOIN staff_tasks t ON t.id=n.task_id
      WHERE n.recipient_staff_id=:userId AND n.id>:archivedWorkflowId AND n.resolved_at IS NULL AND (n.is_read=0 OR n.action_required=1) ${tk2mCommsLive?'AND n.created_at>=DATE_SUB(NOW(),INTERVAL 2 DAY)':''}
      ORDER BY n.action_required DESC,n.created_at DESC,n.id DESC LIMIT 80`, { userId, archivedWorkflowId:archive.workflowId });
    res.json({ ok: true, alerts: alerts.map(row => ({
      id: row.id, taskId: row.task_id, type: row.event_type, text: row.notification_text,
      actionRequired: Boolean(row.action_required), isRead: Boolean(row.is_read), createdAt: row.created_at,
      taskTitle: row.title, priority: row.priority, status: row.status
    })) });
  } catch (error) { next(error); }
});

router.post('/api/uat/chat/system/:id/read', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    await db.execute(`UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW())
      WHERE id=:id AND recipient_staff_id=:userId`, { id: idOf(req.params.id), userId: Number(req.session.user.id) });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.get('/api/uat/tasks', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const userId = Number(req.session.user.id);
    const isManager = management(req.session.user);
    const archive=await getArchiveCutoffs(db,userId);
    const requestedScope = String(req.query.scope || 'mine').toLowerCase();
    const requestedView = String(req.query.view || 'latest').toLowerCase();
    const requestedFilter = String(req.query.filter || 'all').toLowerCase();
    const legacyCompleted = requestedScope === 'completed';
    const scope = requestedScope === 'sent'
      ? 'sent'
      : requestedScope === 'team' && isManager
        ? 'team'
        : 'mine';
    const view = ['latest','urgent','attention'].includes(requestedView) ? requestedView : 'latest';
    const filter = legacyCompleted
      ? 'completed'
      : ['all','new','old','7days','14days','month','history_all','today','week','overdue','upcoming','completed'].includes(requestedFilter)
        ? requestedFilter
        : 'all';

    const where = scope === 'sent'
      ? 't.created_by=:userId'
      : scope === 'team'
        ? '1=1'
        : 't.assigned_to=:userId';
    const archiveWhere=scope==='mine' ? "AND (t.type<>'notification' OR t.id>:archiveTaskId)" : '';

    const activeStatusWhere = `(t.status IN ${ACTIVE_TASKS} OR (t.status='completed' AND w.workflow_state='awaiting_sender_ack'))`;
    const historyFilter = ['new','old','7days','14days','month','history_all'].includes(filter);
    const statusWhere = filter === 'completed'
      ? "t.status='completed'"
      : historyFilter
        ? "t.status<>'cancelled'"
        : activeStatusWhere;
    const unreadExpr = scope === 'team' ? 'COALESCE(an.unread_count,0)' : 'COALESCE(mn.unread_count,0)';
    const actionExpr = scope === 'team' ? 'COALESCE(an.action_count,0)' : 'COALESCE(mn.action_count,0)';
    const notificationExpr = scope === 'team' ? 'an.notification_at' : 'mn.notification_at';
    const unreadStatusExpr = scope === 'team'
      ? "t.status='unread'"
      : "(t.status='unread' AND t.assigned_to=:userId)";
    const returnedExpr = scope === 'team'
      ? "w.workflow_state='returned'"
      : "(w.workflow_state='returned' AND t.assigned_to=:userId)";
    const approvalExpr = scope === 'team'
      ? "w.workflow_state='awaiting_sender_ack'"
      : "(w.workflow_state='awaiting_sender_ack' AND t.created_by=:userId)";
    const attentionExpr = `(${unreadExpr}>0 OR ${actionExpr}>0 OR ${unreadStatusExpr} OR ${returnedExpr} OR ${approvalExpr})`;
    const urgentExpr = `(t.due_at<NOW() OR DATE(t.due_at)=CURDATE() OR t.priority='urgent' OR w.workflow_state IN ('returned','awaiting_sender_ack') OR ${actionExpr}>0)`;

    const viewWhere = filter === 'completed'
      ? '1=1'
      : view === 'urgent'
        ? urgentExpr
        : view === 'attention'
          ? attentionExpr
          : '1=1';

    const activityExpr = `GREATEST(COALESCE(lc.latest_comment_at,t.created_at),COALESCE(w.updated_at,t.created_at),COALESCE(t.updated_at,t.created_at))`;
    const filterWhere = filter === 'new'
      ? `${activityExpr}>=DATE_SUB(NOW(),INTERVAL 1 DAY)`
      : filter === 'old'
        ? `${activityExpr}<DATE_SUB(NOW(),INTERVAL 14 DAY)`
        : filter === '7days'
          ? `${activityExpr}>=DATE_SUB(NOW(),INTERVAL 7 DAY)`
          : filter === '14days'
            ? `${activityExpr}>=DATE_SUB(NOW(),INTERVAL 14 DAY)`
            : filter === 'month'
              ? `${activityExpr}>=DATE_FORMAT(CURRENT_DATE(),'%Y-%m-01')`
              : filter === 'today'
                ? 'DATE(t.due_at)=CURDATE()'
                : filter === 'week'
                  ? 't.due_at>=DATE_SUB(CURDATE(),INTERVAL WEEKDAY(CURDATE()) DAY) AND t.due_at<DATE_ADD(DATE_SUB(CURDATE(),INTERVAL WEEKDAY(CURDATE()) DAY),INTERVAL 7 DAY)'
                  : filter === 'overdue'
                    ? "t.due_at<NOW() AND t.status<>'completed'"
                    : filter === 'upcoming'
                      ? 't.due_at>=DATE_ADD(CURDATE(),INTERVAL 1 DAY)'
                      : '1=1';

    const orderBy = filter === 'completed'
      ? 'COALESCE(t.completed_at,w.acknowledged_at,t.updated_at,t.created_at) DESC'
      : view === 'urgent'
        ? `CASE WHEN t.due_at<NOW() THEN 0 WHEN DATE(t.due_at)=CURDATE() THEN 1 WHEN t.priority='urgent' THEN 2 WHEN ${actionExpr}>0 THEN 3 ELSE 4 END,
           t.due_at IS NULL,t.due_at,
           last_activity_at DESC`
        : view === 'attention'
          ? `${actionExpr} DESC,${unreadExpr} DESC,COALESCE(${notificationExpr},last_activity_at) DESC,last_activity_at DESC`
          : 'last_activity_at DESC,t.created_at DESC';

    const joins = `
      LEFT JOIN staff_users ass ON ass.id=t.assigned_to
      JOIN staff_users creator ON creator.id=t.created_by
      LEFT JOIN clients cl ON cl.id=t.related_client_id
      LEFT JOIN staff_task_workflow w ON w.task_id=t.id
      LEFT JOIN (
        SELECT task_id,MAX(id) latest_comment_id,MAX(created_at) latest_comment_at
        FROM staff_task_comments GROUP BY task_id
      ) lc ON lc.task_id=t.id
      LEFT JOIN staff_task_comments latest_comment ON latest_comment.id=lc.latest_comment_id
      LEFT JOIN staff_users latest_staff ON latest_staff.id=latest_comment.staff_id
      LEFT JOIN (
        SELECT task_id,COUNT(*) attachment_count
        FROM staff_task_attachments GROUP BY task_id
      ) af ON af.task_id=t.id
      LEFT JOIN (
        SELECT task_id,
          SUM(CASE WHEN resolved_at IS NULL AND is_read=0 THEN 1 ELSE 0 END) unread_count,
          SUM(CASE WHEN resolved_at IS NULL AND action_required=1 THEN 1 ELSE 0 END) action_count,
          MAX(CASE WHEN resolved_at IS NULL THEN created_at END) notification_at
        FROM staff_task_notifications
        WHERE recipient_staff_id=:userId
        GROUP BY task_id
      ) mn ON mn.task_id=t.id
      LEFT JOIN (
        SELECT task_id,
          SUM(CASE WHEN resolved_at IS NULL AND is_read=0 THEN 1 ELSE 0 END) unread_count,
          SUM(CASE WHEN resolved_at IS NULL AND action_required=1 THEN 1 ELSE 0 END) action_count,
          MAX(CASE WHEN resolved_at IS NULL THEN created_at END) notification_at
        FROM staff_task_notifications
        GROUP BY task_id
      ) an ON an.task_id=t.id`;

    const [tasks] = await db.execute(`SELECT
      t.id,t.title,t.message,t.priority,t.status,t.due_at,t.created_at,t.completed_at,t.completion_note,t.assigned_to,t.created_by,
      ass.full_name assigned_name,creator.full_name created_by_name,cl.client_name related_client_name,t.related_client_id,
      COALESCE(w.workflow_state,CASE WHEN t.status='completed' THEN 'accepted' ELSE 'active' END) workflow_state,
      w.completed_at workflow_completed_at,w.acknowledged_at,w.returned_at,w.return_reason,
      latest_comment.comment latest_update,latest_comment.created_at latest_update_at,latest_staff.full_name latest_update_by,
      COALESCE(af.attachment_count,0) attachment_count,
      ${unreadExpr} unread_count,${actionExpr} action_count,
      ${notificationExpr} notification_at,
      ${activityExpr} last_activity_at,
      CASE WHEN t.due_at IS NOT NULL AND t.due_at<NOW() AND t.status<>'completed' THEN 1 ELSE 0 END is_overdue,
      CASE WHEN t.due_at IS NOT NULL AND DATE(t.due_at)=CURDATE() AND t.status<>'completed' THEN 1 ELSE 0 END due_today,
      CASE WHEN ${attentionExpr} THEN 1 ELSE 0 END needs_attention
      FROM staff_tasks t
      ${joins}
      WHERE ${where} ${archiveWhere} ${tk2mTaskWindow} AND ${statusWhere} AND (${viewWhere}) AND (${filterWhere})
      ORDER BY ${orderBy}
      LIMIT 160`, { userId,archiveTaskId:archive.notificationTaskId });

    const [countRows] = await db.execute(`SELECT
      COUNT(*) latest,
      COALESCE(SUM(CASE WHEN ${urgentExpr} THEN 1 ELSE 0 END),0) urgent,
      COALESCE(SUM(CASE WHEN ${attentionExpr} THEN 1 ELSE 0 END),0) attention
      FROM staff_tasks t
      LEFT JOIN staff_task_workflow w ON w.task_id=t.id
      LEFT JOIN (
        SELECT task_id,
          SUM(CASE WHEN resolved_at IS NULL AND is_read=0 THEN 1 ELSE 0 END) unread_count,
          SUM(CASE WHEN resolved_at IS NULL AND action_required=1 THEN 1 ELSE 0 END) action_count,
          MAX(CASE WHEN resolved_at IS NULL THEN created_at END) notification_at
        FROM staff_task_notifications
        WHERE recipient_staff_id=:userId
        GROUP BY task_id
      ) mn ON mn.task_id=t.id
      LEFT JOIN (
        SELECT task_id,
          SUM(CASE WHEN resolved_at IS NULL AND is_read=0 THEN 1 ELSE 0 END) unread_count,
          SUM(CASE WHEN resolved_at IS NULL AND action_required=1 THEN 1 ELSE 0 END) action_count,
          MAX(CASE WHEN resolved_at IS NULL THEN created_at END) notification_at
        FROM staff_task_notifications
        GROUP BY task_id
      ) an ON an.task_id=t.id
      WHERE ${where} ${archiveWhere} ${tk2mTaskWindow} AND ${activeStatusWhere}`, { userId,archiveTaskId:archive.notificationTaskId });

    const counts = {
      latest: Number(countRows?.[0]?.latest || 0),
      urgent: Number(countRows?.[0]?.urgent || 0),
      attention: Number(countRows?.[0]?.attention || 0)
    };
    const [staffRows] = await db.execute('SELECT id,full_name,first_name,username,email,role FROM staff_users WHERE is_active=1 ORDER BY full_name');
    const staff=staffRows.map(row=>({
      ...row,
      display_name:staffShortName(row),
      broadcast_eligible:broadcastEligibleStaff(row,userId)
    }));
    res.json({ ok: true, scope, view, filter, counts, management: isManager, staff, tasks });
  } catch (error) { next(error); }
});
router.get('/api/uat/tasks/:id', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const taskId = idOf(req.params.id);
    if (!taskId) return res.sendStatus(404);
    let task = await getTask(taskId);
    if (!task) return res.sendStatus(404);
    const userId = Number(req.session.user.id);
    const isManager = management(req.session.user);
    const assignee = Number(task.assigned_to) === userId;
    const creator = Number(task.created_by) === userId;
    if (!isManager && !assignee && !creator) return res.sendStatus(403);
    if (assignee && task.status === 'unread') {
      await db.execute(`UPDATE staff_tasks SET status='seen',seen_at=COALESCE(seen_at,NOW()) WHERE id=:taskId`, { taskId });
      await db.execute(`INSERT INTO staff_task_workflow (task_id,workflow_state) VALUES (:taskId,'active') ON DUPLICATE KEY UPDATE task_id=VALUES(task_id)`, { taskId });
      await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,'Opened / seen')`, { taskId, userId });
      await taskNotification({ taskId, recipientId: task.created_by, actorId: userId, eventType: 'seen', message: `${task.assigned_name} opened “${task.title}”.` });
      task = await getTask(taskId);
    }
    await db.execute(`UPDATE staff_task_notifications SET is_read=1,read_at=COALESCE(read_at,NOW())
      WHERE task_id=:taskId AND recipient_staff_id=:userId AND action_required=0`, { taskId, userId });
    const [comments] = await db.execute(`SELECT c.id,c.comment,c.created_at,c.staff_id,s.full_name
      FROM staff_task_comments c JOIN staff_users s ON s.id=c.staff_id WHERE c.task_id=:taskId ORDER BY c.created_at ASC,c.id ASC`, { taskId });
    const [attachments] = await db.execute(`SELECT a.id,a.task_id,a.comment_id,a.uploaded_by,a.original_name,a.mime_type,a.file_bytes,a.created_at,s.full_name uploaded_by_name
      FROM staff_task_attachments a JOIN staff_users s ON s.id=a.uploaded_by
      WHERE a.task_id=:taskId ORDER BY a.created_at ASC,a.id ASC`, { taskId });
    const upgradeList=await taskWorklistId(db,task);
    const waitingApproval = task.status === 'completed' && task.workflow_state === 'awaiting_sender_ack';
    const archived = task.status === 'cancelled' || (task.status === 'completed' && task.workflow_state === 'accepted');
    await trackEvent({
      staffId:userId,eventType:'work_task_opened',screenKey:'work',routePath:`/api/uat/tasks/${taskId}`,
      moduleName:'work',entityType:'staff_tasks',entityId:taskId,httpMethod:'GET',httpStatus:200
    });
    res.json({
      ok: true,
      task,
      upgradeWorklistUrl:upgradeList?res.locals.basePath+'/upgrade-worklists/'+upgradeList:null,
      comments,
      attachments: attachments.map(item => ({
        id: item.id,
        taskId: item.task_id,
        commentId: item.comment_id,
        uploadedBy: item.uploaded_by,
        uploadedByName: item.uploaded_by_name,
        name: item.original_name,
        mime: item.mime_type,
        bytes: Number(item.file_bytes || 0),
        createdAt: item.created_at,
        url: `${res.locals.basePath}/api/uat/tasks/${taskId}/attachments/${item.id}`
      })),
      permissions: {
        canUpdate: !upgradeList && (isManager || assignee) && ((assignee && req.session.user.role==='owner') || !await ownerReviewTask(db,task)) && !waitingApproval && !archived,
        canReschedule: !upgradeList && (isManager || assignee || creator) && !waitingApproval && !archived,
        canApprove: (isManager || creator) && waitingApproval,
        canReturn: !upgradeList && (isManager || creator) && waitingApproval,
        openWorklistDirect:Boolean(upgradeList&&assignee),
        canComment: isManager || assignee || creator
      }
    });
  } catch (error) { next(error); }
});

// One sentence -> CRM name resolution -> draft -> one explicit confirmation.
// The task description is free-form: there is no preset task catalogue.
router.post('/api/uat/tasks/command',requireAuth,async(req,res,next)=>{
 try{
  if(!management(req.session.user))return res.status(403).json({ok:false,error:'Only management can delegate staff work.'});
  const message=clean(req.body?.message,3000);
  if(!message)return res.status(400).json({ok:false,error:'Say who should do what.'});
  await ensureSchema();
  const userId=Number(req.session.user.id);
  const pending=req.session.workCommandPending;
  const result=pending?.type==='natural_pronoun_question'&&naturalNameReply(message)
   ?await continueNaturalPronoun(pending,message,{requesterId:userId})
   :pending?.type==='natural_instruction_detail'&&naturalDetailReply(message)
     ?await continueNaturalIncomplete(pending,message,{requesterId:userId})
     :await prepareNaturalCommand({message,source:req.body?.source==='voice'?'voice':'text',requesterId:userId});
  if(!result.handled)return res.status(422).json({ok:false,error:'Cudo could not identify the intended recipient and instruction. Use “Ask Johnny to phone Stefan” or “Johnny must phone Stefan”.'});
  req.session.workCommandPending=result.pendingAction||null;
  res.set('Cache-Control','no-store');
  res.json({ok:true,intent:result.intent,text:result.text,preview:result.preview||null,
   choices:result.choices||[],actions:result.actions||[],rows:result.rows||[]});
 }catch(error){next(error);}
});
router.post('/api/uat/tasks/command/choice',requireAuth,async(req,res,next)=>{
 try{
  if(!management(req.session.user))return res.sendStatus(403);
  const result=await chooseNaturalCommand(req.session.workCommandPending,req.body?.choice,{requesterId:Number(req.session.user.id)});
  req.session.workCommandPending=result.pendingAction||null;
  res.json({ok:true,intent:result.intent,text:result.text,preview:result.preview||null,
   choices:result.choices||[],actions:result.actions||[],rows:result.rows||[]});
 }catch(error){res.status(400).json({ok:false,error:error.message});}
});
router.post('/api/uat/tasks/command/confirm',requireAuth,async(req,res,next)=>{
 try{
  if(!management(req.session.user))return res.sendStatus(403);
  await ensureSchema();
  const draft=req.session.workCommandPending;
  if(!draft||draft.type!=='natural_instruction')return res.status(409).json({ok:false,error:'Prepare the CRM instruction before sending.'});
  const result=await sendNaturalCommand({draft,actorId:Number(req.session.user.id),typedName:req.body?.typedName});
  req.session.workCommandPending=null;
  try{
   await trackEvent({staffId:Number(req.session.user.id),eventType:'work_task_created',
    screenKey:'work',routePath:'/api/uat/tasks/command/confirm',moduleName:'work',
    entityType:'staff_tasks',entityId:result.taskId,httpMethod:'POST',httpStatus:200,
    metadata:{naturalCommand:true,channel:draft.channel,
      recipientId:draft.assignee.id,source:draft.source,duplicate:Boolean(result.duplicate)}});
  }catch(error){console.error('Natural task telemetry error:',error.message);}
  return res.json({ok:true,text:result.text,taskId:result.taskId,
   status:result.duplicate?'duplicate':'sent',actionOk:true});
 }catch(error){res.status(400).json({ok:false,error:error.message});}
});
router.post('/api/uat/tasks/command/cancel',requireAuth,async(req,res)=>{
 if(!management(req.session.user))return res.sendStatus(403);
 req.session.workCommandPending=null;
 res.json({ok:true,text:'Cancelled. No message or task was sent.'});
});

router.post('/api/uat/tasks', requireAuth, taskUploadMiddleware, async (req, res, next) => {
  let taskFilesPersisted = false;
  try {
    await ensureSchema();
    const title = clean(req.body.title, 180);
    const message = clean(req.body.message, 5000);
    const rawAssignedTo = clean(req.body.assigned_to, 40).toLowerCase();
    const sendToEverybody = rawAssignedTo === 'all';
    const assignedTo = sendToEverybody ? null : idOf(req.body.assigned_to);
    const priority = ['normal','high','urgent'].includes(String(req.body.priority || '')) ? String(req.body.priority) : 'normal';
    const dueAt = sqlDateTime(req.body.due_at);
    const relatedClientId = idOf(req.body.related_client_id);
    const actorId = Number(req.session.user.id);
    const isManager = management(req.session.user);

    if (!title || !message || (!sendToEverybody && !assignedTo)) {
      cleanupTaskFiles(req.files);
      return res.status(400).json({ ok:false, error:'Choose a person or Everybody, and enter a title and task.' });
    }
    if (sendToEverybody && !isManager) {
      cleanupTaskFiles(req.files);
      return res.status(403).json({ ok:false, error:'Only management can assign a task to Everybody.' });
    }

    let recipients=[];
    if(sendToEverybody){
      const [rows]=await db.execute(`SELECT id,full_name,first_name,username,email,role
        FROM staff_users WHERE is_active=1 ORDER BY full_name`);
      recipients=rows.filter(row=>broadcastEligibleStaff(row,actorId));
      if(!recipients.length){
        cleanupTaskFiles(req.files);
        return res.status(400).json({ok:false,error:'There are no active staff members available for Everybody.'});
      }
    }else{
      const [[recipient]]=await db.execute(`SELECT id,full_name,first_name,username,email,role
        FROM staff_users WHERE id=:id AND is_active=1 LIMIT 1`,{id:assignedTo});
      if(!recipient){
        cleanupTaskFiles(req.files);
        return res.status(400).json({ok:false,error:'The assigned staff member was not found.'});
      }
      recipients=[recipient];
    }

    if (relatedClientId) {
      const [[client]] = await db.execute('SELECT id FROM clients WHERE id=:id LIMIT 1', { id: relatedClientId });
      if (!client) {
        cleanupTaskFiles(req.files);
        return res.status(400).json({ ok:false, error:'The related customer was not found.' });
      }
    }
    if(dueAt) await ensureAgentResponsibilitySchema();

    const conn=await db.getConnection();
    const created=[];
    try{
      await conn.beginTransaction();
      for(const recipient of recipients){
        const recipientId=Number(recipient.id);
        const [result]=await conn.execute(`INSERT INTO staff_tasks
          (type,title,message,priority,assigned_to,created_by,due_at,related_client_id,email_status)
          VALUES ('task',:title,:message,:priority,:assignedTo,:createdBy,:dueAt,:relatedClientId,'not_requested')`,{
          title,message,priority,assignedTo:recipientId,createdBy:actorId,dueAt,relatedClientId
        });
        const taskId=Number(result.insertId);
        await conn.execute(`INSERT INTO staff_task_workflow (task_id,workflow_state,my_priority_date)
          VALUES (:taskId,'active',DATE(:dueAt))
          ON DUPLICATE KEY UPDATE task_id=VALUES(task_id),my_priority_date=VALUES(my_priority_date)`,{taskId,dueAt});
        const [createdComment]=await conn.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment)
          VALUES (:taskId,:userId,'Task created')`,{taskId,userId:actorId});
        for(const file of Array.isArray(req.files)?req.files:[]){
          await conn.execute(`INSERT INTO staff_task_attachments
            (task_id,comment_id,uploaded_by,original_name,stored_filename,mime_type,file_bytes)
            VALUES (:taskId,:commentId,:userId,:originalName,:storedFilename,:mimeType,:fileBytes)`,{
            taskId,
            commentId:Number(createdComment.insertId),
            userId:actorId,
            originalName:clean(path.basename(String(file.originalname||'attachment')),255),
            storedFilename:path.basename(String(file.filename||'')),
            mimeType:clean(file.mimetype,120),
            fileBytes:Number(file.size||0)
          });
        }
        if(dueAt){
          await conn.execute(`INSERT INTO agent_task_watches
            (task_id,issued_by,assigned_to,due_at,alert_enabled,overdue_alerted_at)
            VALUES (:taskId,:issuedBy,:assignedTo,:dueAt,1,NULL)
            ON DUPLICATE KEY UPDATE issued_by=VALUES(issued_by),assigned_to=VALUES(assigned_to),due_at=VALUES(due_at),
              alert_enabled=1,overdue_alerted_at=NULL,updated_at=NOW()`,{
            taskId,issuedBy:actorId,assignedTo:recipientId,dueAt
          });
        }
        if(recipientId!==actorId){
          await conn.execute(`INSERT INTO staff_task_notifications
            (task_id,recipient_staff_id,actor_staff_id,event_type,notification_text,action_required)
            VALUES (:taskId,:recipientId,:actorId,'assigned',:message,0)`,{
            taskId,recipientId,actorId,
            message:clean(`${req.session.user.full_name} assigned “${title}” to you.`,500)
          });
        }
        created.push({id:taskId,assignedTo:recipientId,name:staffShortName(recipient)});
      }
      await conn.commit();
      taskFilesPersisted=true;
    }catch(error){
      await conn.rollback();
      throw error;
    }finally{
      conn.release();
    }

    await trackEvent({
      staffId:actorId,eventType:'work_task_created',screenKey:'work',
      routePath:'/api/uat/tasks',moduleName:'work',entityType:'staff_tasks',entityId:created[0]?.id||null,
      httpMethod:'POST',httpStatus:200,
      metadata:{
        assignedTo:sendToEverybody?'all':assignedTo,
        recipientCount:created.length,
        priority,
        hasDueDate:Boolean(dueAt),
        attachmentCount:Array.isArray(req.files)?req.files.length:0
      }
    });
    res.json({
      ok:true,
      id:created[0]?.id||null,
      ids:created.map(item=>item.id),
      count:created.length,
      everybody:sendToEverybody,
      recipients:created.map(item=>({id:item.assignedTo,name:item.name}))
    });
  } catch (error) {
    if (!taskFilesPersisted) cleanupTaskFiles(req.files);
    next(error);
  }
});

router.post('/api/uat/tasks/:id/status', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const taskId = idOf(req.params.id);
    const task = await getTask(taskId);
    if (!task) return res.sendStatus(404);
    const userId = Number(req.session.user.id);
    const isManager = management(req.session.user);
    if (!isManager && Number(task.assigned_to) !== userId) return res.sendStatus(403);
    if((req.session.user.role!=='owner'||Number(task.assigned_to)!==userId)&&await ownerReviewTask(db,task))return res.sendStatus(403);
    if(await taskWorklistId(db,task))return res.status(409).json({ok:false,error:'Record each outcome in the CRM upgrade worklist; generic task completion is disabled.'});
    const status = String(req.body.status || '');
    if (!['seen','in_progress','completed','cancelled'].includes(status) || (status === 'cancelled' && !isManager)) return res.status(400).json({ ok: false, error: 'That task status is not available.' });
    const completionNote = clean(req.body.completion_note, 4000);
    await db.execute(`INSERT INTO staff_task_workflow (task_id,workflow_state) VALUES (:taskId,'active') ON DUPLICATE KEY UPDATE task_id=VALUES(task_id)`, { taskId });
    if (status === 'completed') {
      if (!completionNote) return res.status(400).json({ ok: false, error: 'Add a short completion note.' });
      const selfAssigned = Number(task.created_by) === Number(task.assigned_to);
      await db.execute(`UPDATE staff_tasks SET status='completed',seen_at=COALESCE(seen_at,NOW()),started_at=COALESCE(started_at,NOW()),completed_at=NOW(),completion_note=:note WHERE id=:taskId`, { taskId, note: completionNote });
      await db.execute(`UPDATE staff_task_workflow SET workflow_state=:state,completed_by=:userId,completed_at=NOW(),acknowledged_by=:ackBy,acknowledged_at=:ackAt,returned_by=NULL,returned_at=NULL,return_reason=NULL WHERE task_id=:taskId`, {
        taskId, userId, state: selfAssigned ? 'accepted' : 'awaiting_sender_ack', ackBy: selfAssigned ? userId : null, ackAt: selfAssigned ? new Date() : null
      });
      await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,:comment)`, { taskId, userId, comment: `Task completed — ${completionNote}` });
      await ensureAgentResponsibilitySchema();
      await db.execute(`UPDATE agent_task_watches SET alert_enabled=0,updated_at=NOW() WHERE task_id=:taskId`, { taskId });
      await db.execute(`UPDATE staff_task_notifications
        SET resolved_at=COALESCE(resolved_at,NOW()),is_read=1,read_at=COALESCE(read_at,NOW())
        WHERE task_id=:taskId AND event_type IN ('agent_deadline_reminder','agent_deadline_missed') AND resolved_at IS NULL`, { taskId });
      if (!selfAssigned) await taskNotification({ taskId, recipientId: task.created_by, actorId: userId, eventType: 'completed', actionRequired: true, message: `${task.assigned_name} completed “${task.title}”. Review it.` });
    } else if (status === 'cancelled') {
      await db.execute(`UPDATE staff_tasks SET status='cancelled',completed_at=NOW() WHERE id=:taskId`, { taskId });
      await db.execute(`UPDATE staff_task_workflow SET workflow_state='cancelled' WHERE task_id=:taskId`, { taskId });
      await ensureAgentResponsibilitySchema();
      await db.execute(`UPDATE agent_task_watches SET alert_enabled=0,updated_at=NOW() WHERE task_id=:taskId`, { taskId });
    } else {
      await db.execute(`UPDATE staff_tasks SET status=:status,seen_at=CASE WHEN :status IN ('seen','in_progress') THEN COALESCE(seen_at,NOW()) ELSE seen_at END,started_at=CASE WHEN :status='in_progress' THEN COALESCE(started_at,NOW()) ELSE started_at END WHERE id=:taskId`, { taskId, status });
      await db.execute(`UPDATE staff_task_workflow SET workflow_state=:state WHERE task_id=:taskId`, { taskId, state: status === 'in_progress' ? 'in_progress' : 'active' });
      await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,:comment)`, { taskId, userId, comment: `Status changed to ${status.replaceAll('_',' ')}` });
      await taskNotification({ taskId, recipientId: task.created_by, actorId: userId, eventType: status, message: `${task.assigned_name} changed “${task.title}” to ${status.replaceAll('_',' ')}.` });
    }
    res.json({ ok: true });
  } catch (error) { next(error); }
});

router.post('/api/uat/tasks/:id/reschedule', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    await ensureAgentResponsibilitySchema();
    const taskId = idOf(req.params.id);
    const task = await getTask(taskId);
    if (!task) return res.sendStatus(404);
    const userId = Number(req.session.user.id);
    const isManager = management(req.session.user);
    const assignee = Number(task.assigned_to) === userId;
    const creator = Number(task.created_by) === userId;
    const waitingApproval = task.status === 'completed' && task.workflow_state === 'awaiting_sender_ack';
    const archived = task.status === 'cancelled' || (task.status === 'completed' && task.workflow_state === 'accepted');
    if ((!isManager && !assignee && !creator) || waitingApproval || archived) return res.sendStatus(403);
    if(await taskWorklistId(db,task))return res.status(409).json({ok:false,error:'Record follow-up dates on the individual upgrade lines.'});

    const dueAt = sqlDateTime(req.body.due_at);
    const reason = clean(req.body.reason, 2000);
    if (!dueAt) return res.status(400).json({ ok: false, error: 'Choose the new follow-up date and time.' });
    if (!reason) return res.status(400).json({ ok: false, error: 'Add a short reason for moving the task.' });

    const [[labels]] = await db.execute(`SELECT
      DATE_FORMAT(due_at,'%d %b %Y %H:%i') old_due,
      DATE_FORMAT(:dueAt,'%d %b %Y %H:%i') new_due
      FROM staff_tasks WHERE id=:taskId LIMIT 1`, { dueAt, taskId });

    const conn = await db.getConnection();
    let savedDueAt = null;
    let savedDueLabel = null;
    try {
      await conn.beginTransaction();
      await conn.execute(`UPDATE staff_tasks SET due_at=:dueAt,updated_at=NOW() WHERE id=:taskId`, { dueAt, taskId });

      const [[persisted]] = await conn.execute(`SELECT
        DATE_FORMAT(due_at,'%Y-%m-%d %H:%i:%s') persisted_due,
        DATE_FORMAT(due_at,'%d %b %Y %H:%i') persisted_label
        FROM staff_tasks WHERE id=:taskId LIMIT 1`, { taskId });
      savedDueAt = String(persisted?.persisted_due || '');
      savedDueLabel = String(persisted?.persisted_label || '');
      if (savedDueAt !== dueAt) throw new Error('The new follow-up date could not be verified after saving.');

      await conn.execute(`INSERT INTO staff_task_workflow (task_id,workflow_state,my_priority_date)
        VALUES (:taskId,'active',DATE(:dueAt))
        ON DUPLICATE KEY UPDATE my_priority_date=VALUES(my_priority_date),updated_at=NOW()`, { taskId, dueAt });
      await conn.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment)
        VALUES (:taskId,:userId,:comment)`, {
        taskId,
        userId,
        comment: `Follow-up moved from ${labels?.old_due || 'no due date'} to ${savedDueLabel || labels?.new_due || dueAt} — ${reason}`
      });
      await conn.execute(`INSERT INTO agent_task_watches
        (task_id,issued_by,assigned_to,due_at,alert_enabled,overdue_alerted_at)
        VALUES (:taskId,:issuedBy,:assignedTo,:dueAt,1,NULL)
        ON DUPLICATE KEY UPDATE issued_by=VALUES(issued_by),assigned_to=VALUES(assigned_to),due_at=VALUES(due_at),
          alert_enabled=1,overdue_alerted_at=NULL,updated_at=NOW()`, {
        taskId,
        issuedBy: task.created_by,
        assignedTo: task.assigned_to,
        dueAt
      });
      await conn.execute(`UPDATE staff_task_notifications
        SET resolved_at=COALESCE(resolved_at,NOW()),is_read=1,read_at=COALESCE(read_at,NOW())
        WHERE task_id=:taskId AND event_type IN ('agent_deadline_reminder','agent_deadline_missed') AND resolved_at IS NULL`, { taskId });
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }

    const counterpart = assignee ? task.created_by : task.assigned_to;
    await taskNotification({
      taskId,
      recipientId: counterpart,
      actorId: userId,
      eventType: 'rescheduled',
      message: `${req.session.user.full_name} moved “${task.title}” to ${savedDueLabel || labels?.new_due || dueAt}: ${reason}`
    });
    await trackEvent({
      staffId:userId,eventType:'work_task_rescheduled',screenKey:'work',routePath:`/api/uat/tasks/${taskId}/reschedule`,
      moduleName:'work',entityType:'staff_tasks',entityId:taskId,httpMethod:'POST',httpStatus:200
    });
    return res.json({ ok: true, dueAt: savedDueAt, dueLabel: savedDueLabel, verified: true });
  } catch (error) { next(error); }
});

router.post('/api/uat/tasks/:id/decision', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const taskId = idOf(req.params.id);
    const task = await getTask(taskId);
    if (!task) return res.sendStatus(404);
    const userId = Number(req.session.user.id);
    if (!management(req.session.user) && Number(task.created_by) !== userId) return res.sendStatus(403);
    if (task.status !== 'completed' || task.workflow_state !== 'awaiting_sender_ack') return res.status(400).json({ ok: false, error: 'This task is not waiting for approval.' });
    const action = String(req.body.action || '');
    const upgradeList=await taskWorklistId(db,task);
    if(upgradeList){
      if(action!=='accept')return res.status(409).json({ok:false,error:'Verified upgrade contracts cannot be reopened through generic task controls.'});
      const [[pending]]=await db.execute("SELECT COUNT(*) n FROM tk2m_upgrade_worklist_items WHERE worklist_id=? AND status<>'upgraded'",[upgradeList]);
      if(Number(pending.n)!==0)return res.status(409).json({ok:false,error:'Individual upgrade lines are still outstanding.'});
    }
    if (action === 'accept') {
      await db.execute(`UPDATE staff_task_workflow SET workflow_state='accepted',acknowledged_by=:userId,acknowledged_at=NOW(),return_reason=NULL WHERE task_id=:taskId`, { taskId, userId });
      await db.execute(`UPDATE staff_task_notifications SET resolved_at=NOW(),is_read=1,read_at=COALESCE(read_at,NOW()) WHERE task_id=:taskId AND recipient_staff_id=:userId AND action_required=1 AND resolved_at IS NULL`, { taskId, userId });
      await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,'Task accepted and archived')`, { taskId, userId });
      await taskNotification({ taskId, recipientId: task.assigned_to, actorId: userId, eventType: 'accepted', message: `${req.session.user.full_name} accepted “${task.title}”.` });
      return res.json({ ok: true });
    }
    if (action === 'return') {
      const reason = clean(req.body.reason, 2000);
      if (!reason) return res.status(400).json({ ok: false, error: 'Explain what still needs to be done.' });
      await db.execute(`UPDATE staff_tasks SET status='in_progress',completed_at=NULL,completion_note=NULL WHERE id=:taskId`, { taskId });
      await db.execute(`UPDATE staff_task_workflow SET workflow_state='returned',returned_by=:userId,returned_at=NOW(),return_reason=:reason,acknowledged_by=NULL,acknowledged_at=NULL WHERE task_id=:taskId`, { taskId, userId, reason });
      await ensureAgentResponsibilitySchema();
      if (task.due_at) {
        await db.execute(`INSERT INTO agent_task_watches
          (task_id,issued_by,assigned_to,due_at,alert_enabled,overdue_alerted_at)
          VALUES (:taskId,:issuedBy,:assignedTo,:dueAt,1,NULL)
          ON DUPLICATE KEY UPDATE issued_by=VALUES(issued_by),assigned_to=VALUES(assigned_to),due_at=VALUES(due_at),
            alert_enabled=1,overdue_alerted_at=NULL,updated_at=NOW()`, {
          taskId,
          issuedBy: task.created_by,
          assignedTo: task.assigned_to,
          dueAt: task.due_at
        });
      }
      await db.execute(`UPDATE staff_task_notifications SET resolved_at=NOW(),is_read=1,read_at=COALESCE(read_at,NOW()) WHERE task_id=:taskId AND recipient_staff_id=:userId AND action_required=1 AND resolved_at IS NULL`, { taskId, userId });
      await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,:comment)`, { taskId, userId, comment: `Returned for more work — ${reason}` });
      await taskNotification({ taskId, recipientId: task.assigned_to, actorId: userId, eventType: 'returned', actionRequired: true, message: `${req.session.user.full_name} returned “${task.title}”: ${reason}` });
      return res.json({ ok: true });
    }
    res.status(400).json({ ok: false, error: 'Choose accept or return.' });
  } catch (error) { next(error); }
});


router.get('/api/uat/tasks/:id/attachments/:attachmentId', requireAuth, async (req, res, next) => {
  try {
    await ensureSchema();
    const taskId = idOf(req.params.id);
    const attachmentId = idOf(req.params.attachmentId);
    if (!taskId || !attachmentId) return res.sendStatus(404);
    const task = await getTask(taskId);
    if (!task || !taskAccessibleTo(task, req.session.user)) return res.sendStatus(404);
    const attachment = await getTaskAttachmentDownload({
      taskId,
      fileId:attachmentId,
      user:req.session.user
    });
    if (!attachment) return res.sendStatus(404);
    const displayName = path.basename(String(attachment.name || 'attachment')).replace(/["\r\n]/g, '_');
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `inline; filename="${displayName}"`);
    res.type(attachment.mime || 'application/octet-stream');
    return res.sendFile(attachment.path);
  } catch (error) { next(error); }
});

router.post('/api/uat/tasks/:id/comments', requireAuth, taskUploadMiddleware, async (req, res, next) => {
  let taskFilesPersisted = false;
  try {
    await ensureSchema();
    const taskId = idOf(req.params.id);
    const task = await getTask(taskId);
    if (!task) { cleanupTaskFiles(req.files); return res.sendStatus(404); }
    const userId = Number(req.session.user.id);
    if (!taskAccessibleTo(task, req.session.user)) { cleanupTaskFiles(req.files); return res.sendStatus(403); }
    const comment = clean(req.body.comment, 5000);
    const fileCount = Array.isArray(req.files) ? req.files.length : 0;
    if (!comment && !fileCount) { cleanupTaskFiles(req.files); return res.status(400).json({ ok: false, error: 'Type an update or attach a file.' }); }
    const commentText = comment || (fileCount === 1 ? 'Attached 1 file' : `Attached ${fileCount} files`);
    const [commentResult] = await db.execute(`INSERT INTO staff_task_comments (task_id,staff_id,comment) VALUES (:taskId,:userId,:comment)`, { taskId, userId, comment: commentText });
    await saveTaskAttachments({ taskId, commentId: commentResult.insertId, userId, files: req.files });
    taskFilesPersisted = true;
    const recipients = new Set([Number(task.assigned_to), Number(task.created_by)]);
    recipients.delete(userId);
    const notice = comment
      ? `${req.session.user.full_name} added an update to “${task.title}”: ${comment}`
      : `${req.session.user.full_name} attached ${fileCount} file${fileCount === 1 ? '' : 's'} to “${task.title}”.`;
    for (const recipientId of recipients) await taskNotification({ taskId, recipientId, actorId: userId, eventType: 'comment', message: notice });
    res.json({ ok: true, attachments: fileCount });
  } catch (error) {
    if (!taskFilesPersisted) cleanupTaskFiles(req.files);
    next(error);
  }
});

module.exports = router;
module.exports.ensureSchema = ensureSchema;
