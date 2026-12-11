'use strict';
// Pure contract for the live existing-record editor. Omitted fields are not
// writes. Never default an existing customer's identity, dates or status.
const own=(object,key)=>Object.prototype.hasOwnProperty.call(object,key);
function fail(status,message){const e=new Error(message);e.status=status;e.expose=true;return e;}
const BASIC=Object.freeze({client_name:255,first_name:120,surname:120,company_name:255,cell_number:50,alt_number:50,email:255,city_town:150,id_number:30,package_name:255,handset:255,notes:5000});
const ACCOUNT=['account_number','lifecycle_status','line_status'];
const MANAGEMENT=['lead_source','lead_status','main_contact_name','main_contact_number','account_authority_status','authority_notes','assigned_staff_id','is_active','next_service','authority_scope'];
const AUTHORITY=['main_contact_name','main_contact_number','account_authority_status','authority_notes'];
function dateInput(value){
  if(value==null||value==='')return '';
  const v=value instanceof Date&&!Number.isNaN(value.getTime())?[value.getFullYear(),String(value.getMonth()+1).padStart(2,'0'),String(value.getDate()).padStart(2,'0')].join('-'):/^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(String(value))?String(value).slice(0,10):'';
  return validDate(v)?v:'';
}
function validDate(v){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||Number(v.slice(0,4))<1000)return false;
  const d=new Date(v+'T00:00:00Z');
  return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===v;
}
function addMonths(date,term){
  const [y,m,d]=date.split('-').map(Number);
  const target=new Date(Date.UTC(y,m-1+term,1));
  const last=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate();
  target.setUTCDate(Math.min(d,last));
  const result=target.toISOString().slice(0,10);
  if(!validDate(result))throw fail(400,'The calculated upgrade date is outside the valid date range.');
  return result;
}
function input(body,key,max=5000){
  if(typeof body[key]!=='string')throw fail(400,'Invalid customer form field: '+key);
  const value=body[key].trim();
  if(value.length>max)throw fail(400,'Customer form field is too long: '+key);
  return value;
}
const blank=v=>v==null?'':String(v);
function numberString(value){return blank(value).trim().replace(/\s+/g,'').toUpperCase();}
function phone(value){const digits=blank(value).replace(/\D/g,'');return !digits?null:digits.length===10&&digits.startsWith('0')?'27'+digits.slice(1):digits;}
function changed(a,b){return blank(a)!==blank(b);}
function patchCustomer(client,body,{role,delegated=false}){
  const extended=['owner','manager'].includes(role);
  const accountAccess=extended||role==='admin'||delegated;
  if(!accountAccess&&ACCOUNT.some(k=>own(body,k)))throw fail(403,'The account-details responsibility is required.');
  if(!extended&&MANAGEMENT.some(k=>own(body,k)))throw fail(403,'Management fields require Owner or Manager access.');
  const patch={};
  function put(k,v,previous=client[k]){if(changed(v,previous))patch[k]=v;}
  function text(k,max){if(!own(body,k))return;if(typeof body[k]==='string'&&body[k]===blank(client[k]))return;let v=input(body,k,max);if(k==='email')v=v.toLowerCase();if(k==='client_name'&&!v)throw fail(400,'Enter a client or company name.');put(k,v||null);}
  function enumField(k,allowed){if(!own(body,k))return;const v=input(body,k,40);if(v===blank(client[k]))return;if(!allowed.includes(v))throw fail(400,'Invalid '+k.replaceAll('_',' ')+' selection.');put(k,v||null);}
  for(const [k,max] of Object.entries(BASIC))text(k,max);
  enumField('customer_type',['','unknown','individual','business']);
  for(const k of ['birthday','previous_upgrade_date','cancellation_date']){
    if(!own(body,k))continue;
    const v=input(body,k,10),previous=dateInput(client[k]);
    if(v===previous)continue;
    if(v&&!validDate(v))throw fail(400,'Enter a valid '+k.replaceAll('_',' ')+'.');
    if(k==='previous_upgrade_date'&&!v&&previous)throw fail(409,'Preserve historical upgrade dates. Use the reviewed upgrade correction workflow.');
    put(k,v||null,previous);
  }
  // Retain an existing manually verified birthday. Derive only when the ID
  // is explicitly changed and there is no recorded or entered birthday.
  if(own(patch,'id_number')&&patch.id_number&&!dateInput(client.birthday)&&!patch.birthday&&!body.birthday){
    const digits=patch.id_number.replace(/\D/g,'');
    if(/^\d{13}$/.test(digits)){
      const yy=Number(digits.slice(0,2)),now=new Date().getUTCFullYear();
      const candidate=String(yy>now%100?1900+yy:2000+yy)+'-'+digits.slice(2,4)+'-'+digits.slice(4,6);
      if(validDate(candidate))patch.birthday=candidate;
    }
  }
  if(own(body,'monthly_invoice_amount')){
    const v=input(body,'monthly_invoice_amount',20),previous=client.monthly_invoice_amount;
    if(v&&!/^\d{1,10}(?:\.\d{1,2})?$/.test(v))throw fail(400,'Enter a non-negative invoice amount with at most two decimal places.');
    const value=v===''?null:Number(v).toFixed(2);
    const before=previous==null||previous===''?null:Number(previous).toFixed(2);
    if(value!==before)patch.monthly_invoice_amount=value;
  }
  if(own(body,'contract_term_months')){
    const v=input(body,'contract_term_months',10);
    if(v!==blank(client.contract_term_months)){
      if(!['24','36'].includes(v))throw fail(400,'Choose a supported contract term.');
      patch.contract_term_months=Number(v);
    }
  }
  if(own(patch,'previous_upgrade_date')||own(patch,'contract_term_months')){
    const previous=own(patch,'previous_upgrade_date')?patch.previous_upgrade_date:dateInput(client.previous_upgrade_date);
    const term=own(patch,'contract_term_months')?patch.contract_term_months:Number(client.contract_term_months);
    if(previous&&validDate(previous)&&[24,36].includes(term)){
      const next=addMonths(previous,term);
      patch.next_upgrade_date=next;patch.upgrade_date=next;
    }else if(previous||client.next_upgrade_date||client.upgrade_date){
      throw fail(409,'The existing upgrade dates need reviewed correction before changing the contract term.');
    }
  }
  if(accountAccess){
    if(own(body,'account_number')){
      const v=input(body,'account_number',80);
      if((client.account_id||numberString(client.account_number))&&numberString(v)!==numberString(client.account_number))throw fail(409,'Use the reviewed account correction workflow to change a linked official account number.');
      // Normalisation and canonical link resolution happen inside the database
      // transaction, not in this pure form contract.
      if(numberString(v)!==numberString(client.account_number))patch.account_number=v;
    }
    enumField('lifecycle_status',['prospect','client','inactive','lost']);
    enumField('line_status',['unknown','active','inactive','cancelled','suspended']);
    if(role==='manager'&&own(patch,'lifecycle_status')&&['inactive','lost'].includes(patch.lifecycle_status))throw fail(409,'Use the protected prospect or contract workflow for this status change.');
  }
  if(extended){
    if(own(body,'is_active')&&input(body,'is_active',1)!==String(Number(client.is_active)))throw fail(409,'Use the protected archive or restore workflow to change active status.');
    text('lead_source',255);enumField('lead_status',['','new','contacted','qualified','converted','not_interested']);
    text('main_contact_name',255);text('main_contact_number',50);text('authority_notes',5000);
    enumField('account_authority_status',['','unknown','confirmed','not_authorised']);
    if(own(patch,'main_contact_number'))patch.main_contact_number_normalised=phone(patch.main_contact_number);
  }
  if(own(patch,'cell_number'))patch.cell_number_normalised=phone(patch.cell_number);
  return patch;
}
module.exports={own,fail,dateInput,validDate,addMonths,patchCustomer,numberString,phone,ACCOUNT,MANAGEMENT,AUTHORITY};
