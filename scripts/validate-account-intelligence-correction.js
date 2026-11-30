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

const {proposalFor,requirePending,validateDecision}=require('../src/services/account-intelligence-identity-review');
test('proposal keys ignore repeat documents and case, but change with material evidence',()=>{
 const account={id:101,display_name:'Synthetic Current',account_number:'BQA001',account_number_normalised:'BQA001'};
 const a=proposalFor('BQA001',account,{id:1,source_customer_name:'Synthetic Prior'});
 const b=proposalFor('BQA001',account,{id:2,source_customer_name:' synthetic  prior '});
 assert.equal(a.fingerprint,b.fingerprint);
 assert.equal(proposalFor('BQA001',account,{id:3,source_customer_name:'synthetic current'}),null);
 assert.notEqual(a.fingerprint,proposalFor('BQA001',account,{id:3,source_customer_name:'Synthetic New'}).fingerprint);
 assert.notEqual(a.fingerprint,proposalFor('BQA002',account,{id:4,source_customer_name:'Synthetic Prior'}).fingerprint);
 assert.throws(()=>requirePending({...a,decision:{decision:'rejected'}},a.fingerprint),{status:409});
 assert.throws(()=>requirePending(a,'other'),{status:409});
 assert.throws(()=>validateDecision({id:1,role:'staff'},'Synthetic valid reason'),{status:403});
});

test('service corrections require actual SA mobile numbers and do not retire unchanged numbers',()=>{
 assert.throws(()=>editsFor(client,'client',body(client,{detail_cell_number:'0210000001'})),/South African mobile/);
});
test('explicitly restored account core is no longer retired for that account',()=>{
 const {retiredAccountCores}=require('../src/services/crm-identity-import-guard');
 const event=(id,a,b)=>({entity_id:id,before_json:{account:{account_number:a}},after_json:{renumber:true,account:{id,account_number:b}}});
 assert.deepEqual([...retiredAccountCores([event(1,'BQA1','BQA2'),event(1,'BQA2','BQA1')])],['BQA2']);
 assert.deepEqual([...retiredAccountCores([event(1,'BQA1','BQA2'),event(1,'BQA2','BQA1'),event(2,'BQA1','BQA3')])],['BQA2','BQA1']);
});

test('spreadsheet proposals require an unambiguous verified target and do not infer new phone from a name',()=>{
 const {buildReferences,detectProposal}=require('../src/services/crm-import-identity-review');
 const a={id:101,display_name:'Synthetic current',account_number:'BQA001',account_number_normalised:'BQA001'};
 const c={id:201,account_id:101,account_number:'BQA001',client_name:'Synthetic current line',cell_number:'0710000001',cell_number_normalised:'27710000001'};
 const refs=buildReferences([{entity_type:'clients',entity_id:201,old_phone:'2771000002',new_phone:'27710000001'}],[a],[c]);
 const row={id:1,import_type:'upgrade',customer_name:'Synthetic prior',phone_original:'0710000009',account_number:'BQA001',raw_data_json:'{}'};
 assert.equal(detectProposal(row,{classification:'new_record',candidates:{clients:[]}},refs),null);
 const other={...row,phone_original:'0710000001'};
 assert.equal(detectProposal(other,{classification:'conflict',proposedClientId:201,candidates:{clients:[{id:201},{id:999}]}},refs),null);
 const exact=detectProposal(other,{classification:'exact_match',proposedClientId:201,proposedAccountId:101,candidates:{clients:[{id:201}]}},refs);
 assert.equal(exact.proposed.detail_client_name,'Synthetic prior');
 assert.equal(Object.hasOwn(exact.proposed,'detail_cell_number'),false);
});
