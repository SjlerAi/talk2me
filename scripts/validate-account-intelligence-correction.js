'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {phone,contactKey,editsFor,saveCorrection}=require('../src/services/account-intelligence-correction');
const client={client_name:'Synthetic original',first_name:'',surname:'',company_name:'',cell_number:'0710000001',cell_number_normalised:'27710000001',alt_number:'',main_contact_name:'',main_contact_number:'',email:'',city_town:'',id_number:'',birthday:null};
const body=(row,override={})=>({...Object.fromEntries(Object.entries(row).filter(([k])=>!k.endsWith('_normalised')).map(([k,v])=>['detail_'+k,String(v??'')])),...override});
test('South African number normalization and invalid input',()=>{
 assert.equal(phone('071 000 0001'),'27710000001');
 assert.equal(phone('+27 (71) 000-0001'),'27710000001');
 assert.equal(phone(''),null);
 assert.throws(()=>phone('abc'));
});
test('contact targets must be explicit CRM row IDs',()=>{
 assert.deepEqual(contactKey('client:101'),{kind:'client',id:101});
 assert.deepEqual(contactKey('fixed:202'),{kind:'fixed',id:202});
 assert.throws(()=>contactKey('client:1 OR 1=1'));
});
test('only changed identity fields are returned; main contact normalized',()=>{
 assert.deepEqual(editsFor(client,'client',body(client)),{});
 assert.deepEqual(editsFor(client,'client',body(client,{detail_client_name:'Synthetic current',detail_main_contact_number:'0710000002'})),{client_name:'Synthetic current',main_contact_number_normalised:'27710000002',main_contact_number:'0710000002'});
});
test('explicit service number correction preserves unrelated fields',()=>{
 assert.deepEqual(editsFor(client,'client',body(client,{detail_cell_number:'0710000003'})),{cell_number_normalised:'27710000003',cell_number:'0710000003'});
 assert.throws(()=>editsFor(client,'client',body(client,{detail_cell_number:''})),/cannot be cleared/);
 assert.throws(()=>editsFor(client,'client',body(client,{detail_email:'not an email'})));
 assert.throws(()=>editsFor(client,'client',body(client,{detail_birthday:'2000-02-30'})));
});
test('fixed contact corrections retain the service and normalize phone',()=>{
 const row={customer_name:'Synthetic fixed',contact_name:'',contact_number:'',email:'',authorised_contact_name:'',authorised_contact_number:'',authority_status:'unknown'};
 assert.deepEqual(editsFor(row,'fixed',body(row,{detail_contact_number:'0210000001'})),{contact_number_normalised:'27210000001',contact_number:'0210000001'});
 assert.throws(()=>editsFor(row,'fixed',body(row,{detail_authority_status:'invalid'})));
});
test('staff and unconfirmed edits fail before accessing the database',async()=>{
 const db={getConnection(){throw Error('must not access DB');}};
 await assert.rejects(saveCorrection(db,{confirm_change:'1'},{id:1,role:'staff'}),{status:403});
 await assert.rejects(saveCorrection(db,{},{id:1,role:'manager'}),/Confirm/);
});
