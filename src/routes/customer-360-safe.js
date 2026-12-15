const express = require('express');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const cohortLineScope=require('../services/tk2m-cohort-line-scope');
const operational=require('../services/tk2m-operational-ownership');

const router = express.Router();

function logSectionFailure(section, clientId, error) {
  console.error(`[customer-360] ${section} failed for client ${clientId}:`, error && error.message ? error.message : error);
}

async function optionalSection(section, clientId, fallback, loader) {
  try {
    return await loader();
  } catch (error) {
    logSectionFailure(section, clientId, error);
    return fallback;
  }
}

function clean(value, max = 5000) {
  return String(value || '').trim().slice(0, max);
}

async function loadCustomerNoteContext(clientId) {
  const [[client]] = await db.execute(
    'SELECT id,client_name,cell_number,email,account_number FROM clients WHERE id=:id LIMIT 1',
    { id: clientId }
  );
  if (!client) return null;

  const [staff] = await db.query(
    'SELECT id,full_name,role FROM staff_users WHERE is_active=1 AND deleted_at IS NULL ORDER BY full_name'
  );

  const ownership=await optionalSection('customer note ownership',clientId,null,()=>operational.readOperationalOwnership(db,clientId));
  const suggested=ownership?.canSuggest&&staff.some(s=>Number(s.id)===ownership.ownerId)?ownership.ownerId:null;
  return {
    customerRecord:client,
    staff,
    assignedStaffId:suggested,
    ownershipDescription:operational.description(ownership)
  };
}

router.get('/customers/:id/notes/new', requireAuth, async (req, res, next) => {
  try {
    const clientId = Number(req.params.id);
    if (!Number.isFinite(clientId) || clientId <= 0) {
      return res.status(400).render('error', {
        title: 'Invalid customer',
        message: 'The customer record could not be identified.'
      });
    }

    const context = await loadCustomerNoteContext(clientId);
    if (!context) {
      return res.status(404).render('error', {
        title: 'Customer not found',
        message: 'The customer could not be found.'
      });
    }

    res.render('customer-note-add', {
      layout: false,
      title: 'Add Customer Note',
      ...context,
      error: null,
      values: {
        assigned_staff_id: context.assignedStaffId || '',
        note_type: 'inquiry',
        contact_method: 'walk_in'
      }
    });
  } catch (error) {
    next(error);
  }
});

router.post('/customers/:id/notes', requireAuth, async (req, res, next) => {
  const clientId = Number(req.params.id);
  const values = req.body || {};

  try {
    const context = await loadCustomerNoteContext(clientId);
    if (!context) {
      return res.status(404).render('error', {
        title: 'Customer not found',
        message: 'The customer could not be found.'
      });
    }

    const subject = clean(values.subject, 255);
    const noteText = clean(values.note_text);
    const assignedStaffId = Number(values.assigned_staff_id || 0);
    const followUpRequired = values.follow_up_required === '1';
    const followUpAt = values.follow_up_at || null;
    const noteTypes = {
      inquiry: 'Customer Inquiry',
      call: 'Customer Call',
      walk_in: 'Walk-in Interaction',
      complaint: 'Customer Complaint',
      information: 'Customer Information',
      sales: 'Sales Opportunity',
      other: 'Customer Note'
    };
    const noteType = noteTypes[values.note_type] || noteTypes.other;
    const contactMethods = {
      walk_in: 'walk_in',
      phone: 'phone_call',
      phone_call: 'phone_call',
      email: 'email',
      whatsapp: 'whatsapp',
      other: 'other'
    };
    const contactMethod = contactMethods[values.contact_method] || 'other';

    if (!subject) throw new Error('Enter a subject for the customer note.');
    if (!noteText) throw new Error('Enter the customer note or inquiry details.');
    if (!Number.isSafeInteger(assignedStaffId)||assignedStaffId<1) throw new Error('Select the staff member responsible for this interaction.');
    if (followUpRequired && !followUpAt) throw new Error('Select a follow-up date and time.');

    const [[handler]] = await db.execute(
      'SELECT id FROM staff_users WHERE id=:id AND is_active=1 AND deleted_at IS NULL LIMIT 1',
      { id: assignedStaffId }
    );
    if (!handler) throw new Error('Select a valid staff member to handle this interaction.');

    const status = followUpRequired ? 'follow_up' : 'resolved';
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      const [result] = await conn.execute(
        `INSERT INTO inquiries
          (client_id,service_type,staff_id,assigned_staff_id,walkin_or_call,client_name,cell_number,email,
           category_id,category_other,query_text,action_taken,status,follow_up_at,completed_at,completed_by)
         VALUES (:clientId,'general',:capturedBy,:assignedTo,:contactMethod,:clientName,:cellNumber,:email,
           :categoryId,:categoryOther,:subject,:noteText,:status,:followUpAt,:completedAt,:completedBy)`,
        {
          clientId,
          capturedBy: req.session.user.id,
          assignedTo: assignedStaffId,
          contactMethod,
          clientName: context.customerRecord.client_name,
          cellNumber: context.customerRecord.cell_number || null,
          email: context.customerRecord.email || null,
          categoryId: 11,
          categoryOther: noteType,
          subject,
          noteText,
          status,
          followUpAt: followUpRequired ? followUpAt : null,
          completedAt: followUpRequired ? null : new Date(),
          completedBy: followUpRequired ? null : req.session.user.id
        }
      );

      if (followUpRequired) {
        await conn.execute(
          `INSERT INTO staff_tasks
            (type,title,message,priority,status,assigned_to,created_by,due_at,related_client_id,related_inquiry_id,email_status)
           VALUES ('task',:title,:message,'normal','unread',:assignedTo,:createdBy,:dueAt,:clientId,:inquiryId,'not_configured')`,
          {
            title: `Follow up: ${subject}`.slice(0, 200),
            message: noteText,
            assignedTo: assignedStaffId,
            createdBy: req.session.user.id,
            dueAt: followUpAt,
            clientId,
            inquiryId: result.insertId
          }
        );
      }

      await conn.commit();
      return res.redirect(`${res.locals.basePath}/customers/${clientId}/360?note_saved=1`);
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  } catch (error) {
    if (error.message && !error.code) {
      const context = await loadCustomerNoteContext(clientId);
      if (!context) return next(error);
      return res.status(400).render('customer-note-add', {
        layout: false,
        title: 'Add Customer Note',
        ...context,
        error: error.message,
        values
      });
    }
    next(error);
  }
});

router.get('/customers/:id/360', requireAuth, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return res.status(400).render('error', { title: 'Invalid customer', message: 'The customer record could not be identified.' });
    }

    const [[client]] = await db.execute('SELECT * FROM clients WHERE id=:id LIMIT 1', { id });
    if (!client) {
      return res.status(404).render('error', { title: 'Not found', message: 'Client line could not be found.' });
    }

    const accountNumber = String(client.account_number || '').trim();
    const isManagement=['owner','manager','admin'].includes(String(req.session.user?.role||'').toLowerCase());
    let restrictedLine=false;
    if(!isManagement){
      const [[scope]]=await db.execute(`SELECT (${cohortLineScope.clientScopedSql('c.id')}) scoped,(${cohortLineScope.directOwnerSql('c.id',':staffId')}) assigned FROM clients c WHERE c.id=:id`,{id,staffId:Number(req.session.user.id)});
      if(Number(scope?.scoped)&&!Number(scope?.assigned))return res.status(403).render('error',{title:'Access denied',message:'This line is assigned to another staff member.'});
      restrictedLine=Boolean(Number(scope?.scoped));
    }

    const lines = restrictedLine ? [client] : await optionalSection('account lines', id, [client], async () => {
      const [rows] = await db.execute(
        `SELECT * FROM clients
         WHERE id=:id OR (:account<>'' AND account_number=:account)
         ORDER BY line_status='active' DESC,next_upgrade_date,cell_number`,
        { id, account: accountNumber }
      );
      return rows.length ? rows : [client];
    });

    const lineIds = lines.map(line => Number(line.id)).filter(Boolean);
    const phoneNumbers = [...new Set(lines.map(line => String(line.cell_number || '').trim()).filter(Boolean))];

    const history = await optionalSection('interaction history', id, [], async () => {
      if (!lineIds.length) return [];
      const clauses = [`i.client_id IN (${lineIds.map(() => '?').join(',')})`];
      const params = [...lineIds];
      if (phoneNumbers.length) {
        clauses.push(`i.cell_number IN (${phoneNumbers.map(() => '?').join(',')})`);
        params.push(...phoneNumbers);
      }
      const [rows] = await db.query(
        `SELECT i.*,ic.category_name,COALESCE(a.full_name,s.full_name,'Unassigned') responsible_name
         FROM inquiries i
         LEFT JOIN inquiry_categories ic ON ic.id=i.category_id
         LEFT JOIN staff_users a ON a.id=i.assigned_staff_id
         LEFT JOIN staff_users s ON s.id=i.staff_id
         WHERE ${clauses.join(' OR ')}
         ORDER BY i.created_at DESC LIMIT 100`,
        params
      );
      return rows;
    });

    const tasks = await optionalSection('related tasks', id, [], async () => {
      if (!lineIds.length) return [];
      const [rows] = await db.query(
        `SELECT t.*,s.full_name assigned_name
         FROM staff_tasks t
         JOIN staff_users s ON s.id=t.assigned_to
         WHERE t.related_client_id IN (${lineIds.map(() => '?').join(',')})
         ORDER BY t.created_at DESC LIMIT 50`,
        lineIds
      );
      return rows;
    });

    const assignment = await optionalSection('assignment', id, null, async () => {
      const [[row]] = await db.execute(
        `SELECT su.full_name,su.id
         FROM client_assignments a
         JOIN staff_users su ON su.id=a.assigned_staff_id
         WHERE a.is_active=1
           AND (a.client_id=:id OR (:account<>'' AND a.account_number=:account))
         ORDER BY (a.client_id=:id) DESC,a.updated_at DESC LIMIT 1`,
        { id, account: accountNumber }
      );
      return row || null;
    });

    const ownershipContext=await optionalSection('operational ownership',id,null,()=>operational.readOperationalOwnership(db,id));
    const operationalOwnership={...(ownershipContext||{}),description:operational.description(ownershipContext)};

    const assignmentStaff = ['owner','manager','admin'].includes(req.session.user.role)
      ? await optionalSection('assignment staff', id, [], async () => {
          const [rows] = await db.query('SELECT id,full_name,role FROM staff_users WHERE is_active=1 ORDER BY full_name');
          return rows;
        })
      : [];

    const accountRecord = await optionalSection('customer account', id, null, async () => {
      if (client.account_id) {
        const [[row]] = await db.execute(
          `SELECT a.*,s.full_name assigned_staff_name
           FROM customer_accounts a
           LEFT JOIN staff_users s ON s.id=a.assigned_staff_id
           WHERE a.id=:accountId LIMIT 1`,
          { accountId: client.account_id }
        );
        return row || null;
      }
      if (!accountNumber) return null;
      const [[row]] = await db.execute(
        `SELECT a.*,s.full_name assigned_staff_name
         FROM customer_accounts a
         LEFT JOIN staff_users s ON s.id=a.assigned_staff_id
         WHERE a.account_number_normalised=UPPER(REPLACE(TRIM(:account),' ','')) LIMIT 1`,
        { account: accountNumber }
      );
      return row || null;
    });

    const pendingClaim = restrictedLine ? null : await optionalSection('pending claim', id, null, async () => {
      if (!accountRecord || !lineIds.length) return null;
      const [[row]] = await db.query(
        `SELECT r.id,r.requested_by,u.full_name requested_by_name,r.created_at
         FROM data_change_requests r
         JOIN staff_users u ON u.id=r.requested_by
         WHERE r.request_type IN ('claim_account','claim_client')
           AND ((r.request_type='claim_account' AND r.record_id=?) OR r.client_id IN (${lineIds.map(() => '?').join(',')}))
           AND r.status IN ('pending_manager','pending_owner')
         ORDER BY r.created_at LIMIT 1`,
        [accountRecord.id, ...lineIds]
      );
      return row || null;
    });

    const viralcoOpenIssues = accountRecord&&!restrictedLine ? await optionalSection('ViralCo outstanding count', id, null, async ()=>{
      const [[present]]=await db.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='viralco_review_issues'");
      if(!Number(present?.n))return 0;
      const [[row]]=await db.execute("SELECT COUNT(*) n FROM viralco_review_issues WHERE account_id=:id AND status IN ('held','referred') AND version_id IS NOT NULL",{id:accountRecord.id});
      return Number(row?.n||0);
    }):null;
    const pendingAccountRequest = await optionalSection('pending account request', id, null, async () => {
      const [[row]] = await db.execute(
        `SELECT r.id,r.created_at,r.status,u.full_name requested_by_name
         FROM data_change_requests r
         LEFT JOIN staff_users u ON u.id=r.requested_by
         WHERE r.request_type='assign_account_number'
           AND r.status IN ('pending_manager','pending_owner')
           AND (r.client_id=:id OR r.record_id=:id)
         ORDER BY r.created_at LIMIT 1`,
        { id }
      );
      return row || null;
    });

    const pendingFixedServices = restrictedLine ? [] : await optionalSection('pending fixed services',id,[],()=>require('../services/pending-fixed-services').listPendingFixedServices(db,req.session.user,{clientId:id,accountId:accountRecord?.id||null,accountNumber}));
    const fixedAccounts = restrictedLine ? [] : await optionalSection('fixed services', id, [], async () => {
      if (!accountNumber) return [];
      const [rows] = await db.execute(
        `SELECT fa.*,COUNT(fs.id) fixed_service_count
         FROM fixed_accounts fa
         LEFT JOIN fixed_services fs ON fs.fixed_account_id=fa.id
         WHERE fa.account_id=:accountId OR fa.account_number_normalised=UPPER(REPLACE(TRIM(:account),' ','')) OR fa.linked_mobile_account_number=:account
         GROUP BY fa.id`,
        { account: accountNumber, accountId: accountRecord?.id||null }
      );
      return rows;
    });

    const currentMobileServices = [];
    const mobileEvents = [];
    const currentMobileDataReady = false;

    // Authoritative ViralCo fields are shown separately; never reinterpret average spend
    // as an invoice amount or a status code as a confirmed cancellation.
    let providerLine = null;
    const staffId=Number(req.session.user?.id||0);
    const allowedProviderDetail=['owner','manager','admin'].includes(String(req.session.user?.role||'').toLowerCase()) ||
      (staffId>0 && (Number(accountRecord?.assigned_staff_id)===staffId || Number(assignment?.id)===staffId));
    if (String(process.env.UAT_MODE || '').toLowerCase()==='true' && accountRecord && allowedProviderDetail) {
      providerLine = await optionalSection('ViralCo line detail', id, null, async () => {
        const [[table]] = await db.execute("SELECT COUNT(*) total FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='viralco_import_lines'");
        if (!Number(table?.total)) return null;
        const [[row]] = await db.execute(
          'SELECT l.*,DATE_FORMAT(l.earliest_upgrade_date,"%Y-%m-%d") as eligible_iso,'+
          'DATE_FORMAT(l.term_date,"%Y-%m-%d") as term_iso,v.published_at,v.provider_company_name '+
          'FROM viralco_import_lines l JOIN viralco_import_versions v ON v.id=l.version_id '+
          'WHERE v.account_id=:accountId AND v.is_current=1 AND l.matched_client_id=:clientId '+
          'ORDER BY l.id DESC LIMIT 1',{accountId:accountRecord.id,clientId:id}
        );
        return row||null;
      });
    }

    // This is the first LIVE Customer 360 route. The later route in index.js
    // does not run for successful requests, so master relationships must be
    // loaded here as well. A failure in an optional master panel must not
    // break the customer's tasks, notes or editable CRM detail.
    const management = ['owner','manager','admin'].includes(String(req.session.user.role||'').toLowerCase());
    const emptyMaster = { masterCustomer:null, masterServices:[], masterServiceConflict:null };
    const {currentServiceDisplay,currentAccountDisplay}=require('../services/master-register-current-display');
    const masterRegister = management
      ? await optionalSection('one master customer register',id,emptyMaster,async()=>{
          const [[mapping]]=await db.execute(
            'SELECT master_customer_key,master_service_key,master_link_state '+
            'FROM crm_v_master_clients WHERE id=:id LIMIT 1',{id});
          if(!mapping) return emptyMaster;
          const conflict=mapping.master_link_state==='needs_conflict_review'&&mapping.master_service_key
            ? {serviceKey:mapping.master_service_key,phone:client.cell_number} : null;
          if(!mapping.master_customer_key)
            return {...emptyMaster,masterServiceConflict:conflict};
          const [[customer]]=await db.execute(
            'SELECT customer_key,crm_account_id,display_name,account_number,verification_state,service_count '+
            'FROM crm_master_customers WHERE run_id=(SELECT run_id FROM crm_master_active WHERE singleton=1) '+
            'AND customer_key=:key',{key:mapping.master_customer_key});
          if(!customer)return {...emptyMaster,masterServiceConflict:conflict};
          const [services]=await db.execute(
            'SELECT service_key,phone,service_type,crm_client_id,mobile_base_id,fixed_service_id,link_state,display_name '+
            'FROM crm_v_master_service_register WHERE master_customer_key=:key '+
            'ORDER BY service_type,phone,service_key LIMIT 220',{key:customer.customer_key});
          const lineMap=new Map(lines.map(line=>[Number(line.id),line]));
          return {masterCustomer:currentAccountDisplay(customer,accountRecord),masterServices:services.map(s=>currentServiceDisplay(s,lineMap.get(Number(s.crm_client_id)),accountRecord?.id)),masterServiceConflict:conflict};
        })
      : emptyMaster;

    res.render('customer-360', {
      title: client.client_name || 'Customer Workspace',
      ...masterRegister,
      // EJS reserves the render-data key "client" as a compilation option.
      // Passing a record under that key disables server-side include handling.
      customerRecord: client,
      lines,
      history,
      tasks,
      assignment,
      operationalOwnership,
      assignmentStaff,
      accountRecord,
      viralcoOpenIssues,
      pendingClaim,
      pendingAccountRequest,
      fixedAccounts,
      pendingFixedServices,
      fixedSaved: String(req.query.fixed_saved||''),
      providerLine,
      currentMobileDataReady,
      currentMobileServices,
      mobileEvents,
      assigned: req.query.assigned,
      noteSaved: String(req.query.note_saved || '') === '1',
      claimRequested: req.query.claim_requested,
      claimConflict: req.query.claim_conflict,
      claimConflictResolved: req.query.claim_conflict_resolved==='1',
      claimOwner: String(req.query.claim_owner || '').trim().slice(0, 255),
      changeRequested: req.query.change_requested,
      detailsSaved: String(req.query.details_saved || '') === '1',
      converted: String(req.query.converted || '') === '1'
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
