'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {patchCustomer,dateInput,validDate,addMonths}=require('../src/services/tk2m-customer-edit-contract');
const record={id:50,client_name:'Synthetic customer',notes:'  Original notes  ',account_id:8,account_number:'QA-001',lifecycle_status:'client',line_status:'active',is_active:1,monthly_invoice_amount:'0.00',previous_upgrade_date:new Date(2024,1,29),next_upgrade_date:'2026-02-28',upgrade_date:'2026-02-28',contract_term_months:24,lead_status:'qualified',main_contact_name:'Synthetic authorised contact',account_authority_status:'confirmed'};
const owner={role:'owner'},manager={role:'manager'},staff={role:'staff'};
test('omitted fields, unchanged historical values and zero are not writes',()=>{
 assert.deepEqual(patchCustomer(record,{},owner),{});
 assert.deepEqual(patchCustomer(record,{notes:record.notes,account_number:record.account_number,monthly_invoice_amount:'0',previous_upgrade_date:'2024-02-29',contract_term_months:'24',lifecycle_status:'client',is_active:'1'},owner),{});
 assert.deepEqual(patchCustomer({...record,monthly_invoice_amount:null},{monthly_invoice_amount:''},owner),{});
 assert.deepEqual(patchCustomer(record,{city_town:'Synthetic town'},staff),{city_town:'Synthetic town'});
});
test('management controls remain separated from normal staff and protected actions',()=>{
 assert.throws(()=>patchCustomer(record,{account_number:'QA-001'},staff),{status:403});
 assert.throws(()=>patchCustomer(record,{lead_status:'converted'},staff),{status:403});
 assert.throws(()=>patchCustomer(record,{main_contact_name:'Synthetic changed'},{role:'staff',delegated:true}),{status:403});
 assert.throws(()=>patchCustomer(record,{lifecycle_status:'inactive'},manager),{status:409});
 assert.throws(()=>patchCustomer(record,{is_active:'0'},owner),{status:409});
 assert.throws(()=>patchCustomer(record,{account_number:'QA-002'},owner),{status:409});
 assert.throws(()=>patchCustomer(record,{account_number:''},owner),{status:409});
 assert.deepEqual(patchCustomer(record,{line_status:'suspended'},{role:'staff',delegated:true}),{line_status:'suspended'});
 assert.deepEqual(patchCustomer(record,{lead_status:'contacted',main_contact_name:'New synthetic contact'},manager),{lead_status:'contacted',main_contact_name:'New synthetic contact'});
});
test('date-only fields and explicit contract changes preserve consistent dates',()=>{
 assert.equal(dateInput(record.previous_upgrade_date),'2024-02-29');
 assert.equal(validDate('2025-02-29'),false);
 assert.equal(validDate('2024-02-29'),true);
 assert.equal(addMonths('2024-02-29',24),'2026-02-28');
 assert.deepEqual(patchCustomer(record,{previous_upgrade_date:'2025-01-31',contract_term_months:'36'},owner),{previous_upgrade_date:'2025-01-31',contract_term_months:36,next_upgrade_date:'2028-01-31',upgrade_date:'2028-01-31'});
 assert.throws(()=>patchCustomer(record,{previous_upgrade_date:''},owner),{status:409});
 assert.throws(()=>patchCustomer(record,{birthday:'2025-02-29'},staff),{status:400});
 assert.throws(()=>patchCustomer(record,{monthly_invoice_amount:'NaN'},staff),{status:400});
 assert.throws(()=>patchCustomer(record,{email:['a','b']},staff),{status:400});
 assert.throws(()=>patchCustomer({...record,previous_upgrade_date:null},{contract_term_months:'36'},owner),{status:409});
 assert.deepEqual(patchCustomer(record,{monthly_invoice_amount:''},owner),{monthly_invoice_amount:null});
});
