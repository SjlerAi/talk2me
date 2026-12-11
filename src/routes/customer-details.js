const express = require('express');
const crypto = require('node:crypto');
const staffDelegation = require('../middleware/tk2m-staff-delegation');
const db = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const { audit } = require('../services/audit');
const { resolveCustomerAccountForWrite } = require('../services/customer-account-link');

const router = express.Router();
const MANAGEMENT = new Set(['owner', 'manager', 'admin']);
const ACCOUNT_CAP='customers.account_details';
const extraFields=['account_number','lifecycle_status','line_status'];
const managementUser=req=>MANAGEMENT.has(String(req.session.user?.role||'').toLowerCase());
const activeRecord=client=>Number(client.is_active)===1&&client.lifecycle_status!=='archived';
function sameToken(a,b){return typeof a==='string'&&typeof b==='string'&&/^[0-9a-f]{64}$/.test(a)&&/^[0-9a-f]{64}$/.test(b)&&crypto.timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));}
function accountToken(req){if(!req.session.accountDetailsCsrf)req.session.accountDetailsCsrf=crypto.randomBytes(32).toString('hex');return req.session.accountDetailsCsrf;}
function accountRevision(client){return crypto.createHash('sha256').update(JSON.stringify(client)).digest('hex');}
function accountDenied(res,message='This account-details responsibility has not been granted or is no longer active.') {return res.status(403).render('error',{title:'Access denied',message});}
async function accountForm(req,res,client){
  const delegatedAccountDetails=!managementUser(req)&&activeRecord(client)&&await staffDelegation.has(req,res,ACCOUNT_CAP,{log:false});
  return {delegatedAccountDetails,accountDetailsCsrf:delegatedAccountDetails?accountToken(req):'',accountDetailsRevision:delegatedAccountDetails?accountRevision(client):''};
}
const accountSearchGuard=staffDelegation.guard(ACCOUNT_CAP,[...MANAGEMENT],(req,res,next)=>managementUser(req)?next():accountDenied(res));

function text(value, max = 255) {
  return String(value || '').trim().slice(0, max);
}

function dateOrNull(value) {
  const clean = text(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : null;
}

function decimalOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalisePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('27') && digits.length === 11) return digits;
  if (digits.startsWith('0') && digits.length === 10) return `27${digits.slice(1)}`;
  return digits;
}

function birthdayFromSaId(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!/^\d{13}$/.test(digits)) return null;
  const yy = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4));
  const dd = Number(digits.slice(4, 6));
  const now = new Date();
  const year = yy > now.getUTCFullYear() % 100 ? 1900 + yy : 2000 + yy;
  const check = new Date(Date.UTC(year, mm - 1, dd));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== mm - 1 || check.getUTCDate() !== dd) return null;
  return `${year}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

async function getClient(id, connection = db, lock = false) {
  const [[client]] = await connection.execute('SELECT * FROM clients WHERE id=:id LIMIT 1' + (lock ? ' FOR UPDATE' : ''), { id });
  return client || null;
}

async function duplicateMatches(id, { cell_number, email, id_number, account_number }, connection = db) {
  const phone = normalisePhone(cell_number);
  const mail = text(email).toLowerCase();
  const identity = text(id_number, 30);
  const account = text(account_number, 100);
  const [rows] = await connection.execute(`SELECT id,client_name,cell_number,email,id_number,account_number,lifecycle_status
    FROM clients
    WHERE id<>:id
      AND NOT (:account<>'' AND account_number=:account)
      AND (
        (:phone IS NOT NULL AND cell_number_normalised=:phone)
        OR (:mail<>'' AND LOWER(email)=:mail)
        OR (:identity<>'' AND id_number=:identity)
      )
    ORDER BY id DESC LIMIT 10`, { id, phone, mail, identity, account });
  return rows;
}

function persistedValue(value) {
  return String(value == null ? '' : value).trim();
}

async function verifySavedCustomer(id, values, connection = db) {
  const saved = await getClient(id, connection);
  if (!saved) throw new Error('The customer disappeared before the update could be verified.');

  const checks = [
    ['client_name', values.client_name],
    ['email', values.email],
    ['cell_number', values.cell_number],
    ['alt_number', values.alt_number],
    ['city_town', values.city_town],
    ['id_number', values.id_number],
    ['account_number', values.account_number],
    ['account_id', values.account_id]
  ];
  const failed = checks.find(([field, expected]) => persistedValue(saved[field]).toLowerCase() !== persistedValue(expected).toLowerCase());
  if (failed) throw new Error(`Customer details did not persist correctly (${failed[0]}). Please try again.`);
  return saved;
}

// Search the existing active customer records; the canonical edit form and
// canonical account-link transaction remain the only write path.
router.get('/customers/account-details',requireAuth,accountSearchGuard,async(req,res,next)=>{
  try{
    res.set('Cache-Control','private, no-store');
    const q=text(req.query.q,100);
    let customers=[];
    if(q.length>=3){
      const [rows]=await db.execute(`SELECT id,client_name,cell_number,account_number,line_status FROM clients
        WHERE is_active=1 AND COALESCE(lifecycle_status,'')<>'archived'
        AND (LOCATE(:q,COALESCE(client_name,''))>0 OR LOCATE(:q,COALESCE(cell_number,''))>0 OR LOCATE(:q,COALESCE(cell_number_normalised,''))>0 OR LOCATE(:q,COALESCE(account_number,''))>0)
        ORDER BY client_name,id LIMIT 50`,{q});
      customers=rows;
    }
    res.render('customer-account-details',{title:'Customer Account Details',q,customers});
  }catch(e){next(e);}
});

router.get('/customers/:id/details', requireAuth, async (req, res, next) => {
  // The operational TK2M has one canonical existing-record edit path.
  // Preserve the explicitly non-live historical environment only.
  if(res.locals.isLive)return require('./tk2m-canonical-customer-edit').get(req,res,next);
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).render('error', { title:'Invalid customer', message:'The customer record could not be identified.' });
    const client = await getClient(id);
    if (!client) return res.status(404).render('error', { title:'Not found', message:'Customer could not be found.' });
    res.render('customer-details', {
      title:'Edit Customer Details',
      client,
      isManagement: managementUser(req),
      ...await accountForm(req,res,client),
      saved: String(req.query.saved || '') === '1',
      converted: String(req.query.converted || '') === '1',
      duplicates: [],
      error: null
    });
  } catch (error) { next(error); }
});

router.post('/customers/:id/details', requireAuth, async (req, res, next) => {
  // The operational TK2M has one canonical existing-record edit path.
  // Preserve the explicitly non-live historical environment only.
  if(res.locals.isLive)return require('./tk2m-canonical-customer-edit').save(req,res,next);
  let conn;
  try {
    const id = Number(req.params.id);
    conn = await db.getConnection();
    await conn.beginTransaction();
    const isManagement=managementUser(req);
    const requestedExtra=!isManagement&&(extraFields.some(k=>Object.prototype.hasOwnProperty.call(req.body,k))||Object.prototype.hasOwnProperty.call(req.body,'account_details_revision'));
    if(requestedExtra&&(!sameToken(req.body.account_details_csrf,req.session.accountDetailsCsrf)||!await staffDelegation.inTransaction(req,res,conn,ACCOUNT_CAP))){
      await conn.rollback();return accountDenied(res);
    }
    const client = await getClient(id, conn, true);
    if (!client) { await conn.rollback(); return res.status(404).render('error', { title:'Not found', message:'Customer could not be found.' }); }
    const delegatedAccountDetails=requestedExtra;
    if(delegatedAccountDetails){
      if(!activeRecord(client)){await conn.rollback();return accountDenied(res,'Only active, non-archived customer records are eligible.');}
      if(!sameToken(req.body.account_details_revision,accountRevision(client))){await conn.rollback();return res.status(409).render('error',{title:'Customer changed',message:'Reopen the customer record before saving the delegated account details.'});}
      if(!['prospect','client','inactive','lost'].includes(req.body.lifecycle_status)||!['unknown','active','inactive','cancelled','suspended'].includes(req.body.line_status)||typeof req.body.account_number!=='string'){
        await conn.rollback();return res.status(400).render('error',{title:'Invalid account details',message:'Submit the account and supported status fields from the existing customer edit form.'});
      }
    }
    const canEditAccountDetails=isManagement||delegatedAccountDetails;
    const values = {
      client_name: text(req.body.client_name, 255),
      first_name: text(req.body.first_name, 120),
      surname: text(req.body.surname, 120),
      company_name: text(req.body.company_name, 255),
      cell_number: text(req.body.cell_number, 50),
      alt_number: text(req.body.alt_number, 50),
      email: text(req.body.email, 255).toLowerCase(),
      city_town: text(req.body.city_town, 150),
      id_number: text(req.body.id_number, 30),
      birthday: dateOrNull(req.body.birthday),
      customer_type: ['unknown','individual','business'].includes(req.body.customer_type) ? req.body.customer_type : 'unknown',
      package_name: text(req.body.package_name, 255),
      handset: text(req.body.handset, 255),
      monthly_invoice_amount: decimalOrNull(req.body.monthly_invoice_amount),
      previous_upgrade_date: dateOrNull(req.body.previous_upgrade_date),
      contract_term_months: Number(req.body.contract_term_months) === 36 ? 36 : 24,
      cancellation_date: dateOrNull(req.body.cancellation_date),
      notes: text(req.body.notes, 5000),
      account_number: canEditAccountDetails && Object.prototype.hasOwnProperty.call(req.body, 'account_number') ? String(req.body.account_number ?? '').trim() : text(client.account_number, 100),
      account_id: client.account_id || null,
      lifecycle_status: canEditAccountDetails && ['prospect','client','inactive','lost'].includes(req.body.lifecycle_status) ? req.body.lifecycle_status : (client.lifecycle_status || 'prospect'),
      line_status: canEditAccountDetails && ['unknown','active','inactive','cancelled','suspended'].includes(req.body.line_status) ? req.body.line_status : (client.line_status || 'unknown')
    };
    if (!values.client_name) values.client_name = client.client_name || `Customer ${id}`;
    if (!values.birthday && values.id_number) values.birthday = birthdayFromSaId(values.id_number);

    const duplicates = await duplicateMatches(id, values, conn);
    if (duplicates.length && String(req.body.confirm_duplicate || '') !== '1') {
      await conn.rollback();
      return res.status(409).render('customer-details', {
        title:'Possible Duplicate Customer', client:{...client,...values}, isManagement, delegatedAccountDetails,accountDetailsCsrf:delegatedAccountDetails?accountToken(req):'',accountDetailsRevision:delegatedAccountDetails?accountRevision(client):'', saved:false, converted:false,
        duplicates, error:'Talk2Me found another customer with matching contact, ID or identity information on a different account. Check the records below before saving.'
      });
    }

    if (canEditAccountDetails) {
      const link = await resolveCustomerAccountForWrite(conn, client, values.account_number, values.client_name, req.session.user.id);
      values.account_number = link.accountNumber;
      values.account_id = link.accountId;
    }
    const phone = normalisePhone(values.cell_number);
    const [updateResult] = await conn.execute(`UPDATE clients SET
      client_name=:client_name,first_name=:first_name,surname=:surname,company_name=:company_name,
      cell_number=:cell_number,cell_number_normalised=:phone,alt_number=:alt_number,email=:email,city_town=:city_town,
      id_number=:id_number,birthday=:birthday,customer_type=:customer_type,package_name=:package_name,handset=:handset,
      monthly_invoice_amount=:monthly_invoice_amount,previous_upgrade_date=:previous_upgrade_date,
      next_upgrade_date=CASE WHEN :previous_upgrade_date IS NULL THEN next_upgrade_date ELSE DATE_ADD(:previous_upgrade_date, INTERVAL :term MONTH) END,
      contract_term_months=:term,cancellation_date=:cancellation_date,notes=:notes,
      account_number=:account_number,account_id=:account_id,lifecycle_status=:lifecycle_status,line_status=:line_status,updated_at=NOW()
      WHERE id=:id`, { ...values, phone, term: values.contract_term_months, id });

    if (!updateResult.affectedRows) throw new Error('Customer details were not updated.');
    const saved = await verifySavedCustomer(id, values, conn);
    if(delegatedAccountDetails){
      if(saved.lifecycle_status!==values.lifecycle_status||saved.line_status!==values.line_status)throw new Error('Delegated status readback did not match.');
      const snapshot=c=>JSON.stringify({account_id:c.account_id,account_number:c.account_number,lifecycle_status:c.lifecycle_status,line_status:c.line_status});
      await conn.execute('INSERT INTO audit_log (staff_id,action_type,entity_type,entity_id,description,before_json,after_json) VALUES (?,?,?,?,?,?,?)',[req.session.user.id,'delegated_customer_account_details_updated','clients',id,'Delegated customer account details updated',snapshot(client),snapshot(saved)]);
    }
    await conn.commit();

    try {
      await audit(req, { actionType: 'customer_details_updated', entityType: 'clients', entityId: id,
        description: 'Customer details updated', before: { account_id: client.account_id, account_number: client.account_number },
        after: { account_id: saved.account_id, account_number: saved.account_number,
          lifecycle_status: saved.lifecycle_status,
          email_updated: persistedValue(client.email).toLowerCase() !== persistedValue(saved.email).toLowerCase() } });
    } catch (_) {}
    res.redirect(`${res.locals.basePath}/customers/${id}/360?details_saved=1`);
  } catch (error) {
    if (conn) await conn.rollback();
    if (error.code === 'ACCOUNT_LINK_REVIEW_REQUIRED') return res.status(409).render('error', { title: 'Account review required', message: error.message });
    next(error);
  } finally { if (conn) conn.release(); }
});

router.post('/customers/:id/convert-to-client', requireAuth, async (req, res, next) => {
  // The operational TK2M has one canonical existing-record edit path.
  // Preserve the explicitly non-live historical environment only.
  if(res.locals.isLive)return require('./tk2m-canonical-customer-edit').convert(req,res,next);
  try {
    const id = Number(req.params.id);
    const client = await getClient(id);
    if (!client) return res.status(404).render('error', { title:'Not found', message:'Customer could not be found.' });
    await db.execute(`UPDATE clients SET lifecycle_status='client',lead_status='converted',is_active=1,updated_at=NOW() WHERE id=:id`, { id });
    try { await audit(req, 'prospect_converted_to_client', 'clients', id, { previous_status:client.lifecycle_status || null }); } catch (_) {}
    res.redirect(`${res.locals.basePath}/customers/${id}/360?converted=1`);
  } catch (error) { next(error); }
});

module.exports = router;
