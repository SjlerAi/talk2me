'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const bulkPath = path.join(root, 'src', 'services', 'monthly-import-bulk-finaliser.js');
const finaliserPath = path.join(root, 'src', 'services', 'monthly-import-finaliser.js');
const routePath = path.join(root, 'src', 'routes', 'monthly-import-management.js');
const managementViewPath = path.join(root, 'views', 'monthly-import-management.ejs');
const previewViewPath = path.join(root, 'views', 'monthly-import-bulk-preview.ejs');
const resultsViewPath = path.join(root, 'views', 'monthly-import-bulk-results.ejs');

const {
  BULK_CHUNK_SIZE,
  classifyBulkSafety,
  buildCounts,
  finaliseBulkSafe
} = require(bulkPath);

function evidence(overrides = {}) {
  return {
    clientsByPhone: new Map(),
    accountsByNumber: new Map(),
    accountsById: new Map(),
    fixedByNumber: new Map(),
    fixedByAccountId: new Map(),
    fixedById: new Map(),
    services: [],
    servicesById: new Map(),
    importPhoneCounts: new Map(),
    importAccountCounts: new Map(),
    ...overrides
  };
}


const reconciliation=require(path.join(root,'src','services','tk2m-import-evidence-reconciliation.js'));
const R={row_id:1,action_id:1,match_id:1,batch_id:14,action_type:'stage_base_existing_client',classification:'exact_match',import_status:'confirmed',applied_status:'not_applied',review_status:'pending',approval_status:'pending',row_fingerprint:'base-hash',phone_original:'0820000000',account_number:'AB123',target_entity_type:'clients',target_entity_id:20,proposed_client_id:20};
const H={...R,row_id:2,action_id:2,batch_id:12,action_type:'link_existing_mobile_base',target_entity_type:'mobile_base_current',target_entity_id:30,row_fingerprint:'event-hash',source_system:'B12',import_type:'upgrade',transaction_day:'2026-08-01',package_name:'Synthetic'};
const E={...H,row_id:3,action_id:3,action_type:'link_mobile_client',target_entity_type:'clients',target_entity_id:20,row_fingerprint:'client-hash'};
const fixture=()=>({accounts:[{id:10,account_number:'AB123'}],clients:[{id:20,account_id:10,cell_number:'0820000000',cell_number_normalised:'27820000000',is_active:1,package_name:'Synthetic',previous_upgrade_date:'2026-08-01',next_upgrade_date:'2028-08-01',upgrade_date:'2028-08-01',contract_term_months:24,last_upgrade_consultant:'QA'}],base:[{id:30,source_row_id:1,source_batch_id:14,source_row_fingerprint:'base-hash',msisdn_normalised:'27820000000',account_id:10,account_code:'AB123',client_id:20}],master:[{source_id:30,mobile_base_id:30,phone:'27820000000',crm_account_id:10,crm_client_id:20,link_state:'verified_crm_supplier_link'}],events:[{import_row_id:2,batch_id:12,source_row_fingerprint:'event-hash',msisdn_normalised:'27820000000',source_system:'B12',event_type:'upgrade',transaction_day:'2026-08-01',account_id:10,client_id:20,mobile_base_current_id:30,package_name:'Synthetic'},{import_row_id:3,batch_id:12,source_row_fingerprint:'client-hash',msisdn_normalised:'27820000000',source_system:'B12',event_type:'upgrade',transaction_day:'2026-08-01',account_id:10,client_id:20,mobile_base_current_id:30,package_name:'Synthetic'}],decisions:[]});
const classify=(change=()=>{},rs=[R,H,E])=>{const f=fixture();change(f);return reconciliation.buildReconciliation(rs,f);};
const accepted=classify();
assert.equal(accepted.size,3);
for(const v of accepted.values()){assert.equal(v.safe,false);assert.equal(v.category,'evidence_only');}
assert.equal(buildCounts([...accepted.values()]).evidenceOnly,3);
assert.equal(buildCounts([...accepted.values()]).exceptions,0);
assert.equal(classify(f=>f.accounts.push({id:11,account_number:'AB123'})).size,0);
assert.equal(classify(f=>f.base[0].source_row_fingerprint='changed').size,0);
assert.equal(classify(f=>f.master[0].link_state='needs_conflict_review').size,0);
assert.equal(classify(f=>f.master.push({...f.master[0]})).size,0);
assert.equal(classify(f=>f.master[0].phone='27820000001').size,0);
assert.equal(classify(f=>f.clients.push({...f.clients[0],id:21,account_id:11})).size,0);
assert.equal(classify(f=>f.decisions.push({account_id:10,decision:'rejected'})).size,0);
assert.equal(classify(f=>f.events[0].transaction_day='2026-07-01').has(2),false);
assert.equal(classify(f=>f.events[0].package_name='different').has(2),false);
assert.equal(classify(f=>f.events.push({...f.events[0]})).has(2),false);
assert.equal(classify(f=>f.events.push({...f.events[0],source_row_fingerprint:'wrong'})).has(2),false);
assert.equal(classify(()=>{},[R,{...R,action_id:99},H,E]).size,0);
assert.equal(reconciliation.blockHistoricalBulk(R,{safe:false,category:'exception'},true).reconciliationGroup,'historical_account');
assert.equal(reconciliation.blockHistoricalBulk(H,{safe:false,category:'exception'},true).reconciliationGroup,'historical_transaction');
assert.equal(reconciliation.blockHistoricalBulk({...E,action_type:'create_mobile_record'},{safe:true,category:'new_mobile'},true).reconciliationGroup,'historical_customer');
assert.equal(reconciliation.blockHistoricalBulk({...R,review_status:'rejected'},{safe:false,category:'exception'},true).category,'exception');
assert.equal(classify(f=>f.clients[0].next_upgrade_date=null).has(3),false);
assert.equal(classify(f=>f.clients[0].is_active=0).has(3),false);
assert.equal(classify(()=>{},[{...R,review_status:'rejected'},H,E]).size,0);
assert.equal(classify(()=>{},[{...R,action_type:'stage_base_account_conflict'},H,E]).size,0);
assert.equal(classify(()=>{},[{...R,target_entity_id:21},H,E]).size,0);
assert.equal(reconciliation.blockHistoricalBulk({...E},{safe:true,category:'existing_mobile'},true).safe,false);
assert.equal(reconciliation.blockHistoricalBulk({...E,batch_id:20},{safe:true},true).safe,true);
assert.equal(reconciliation.historicalWriteHeld({...E,applied_status:'failed'},true),true);
assert.equal(reconciliation.historicalWriteHeld(E,true),true);
assert.equal(reconciliation.historicalWriteHeld({...E,applied_status:'applied'},true),false);
assert.equal(reconciliation.historicalWriteHeld({...E,batch_id:20},true),false);
assert.equal(reconciliation.historicalWriteHeld(E,false),false);
assert.equal(reconciliation.historicalWriteHeld({...E,action_type:'resolve_mobile_conflict'},true),false);
assert.equal(reconciliation.blockHistoricalBulk(E,{safe:true},false).safe,true);
console.log('TK2M_HISTORICAL_EVIDENCE_SYNTHETIC_PASS');

const base = {
  action_id: 1, id: 1, match_id: 11, row_id: 101, batch_id: 7, source_row_number: 4,
  original_filename: 'dealer.xlsx', import_status: 'confirmed', classification: 'exact_match',
  review_status: 'pending', approval_status: 'pending', applied_status: 'not_applied',
  phone_original: '0820000000', phone_normalised: '27820000000', customer_name: 'Safe Customer',
  row_fingerprint: 'hash-1', action_type: 'link_mobile_client',
  target_entity_type: 'clients', target_entity_id: 10, proposed_client_id: 10
};

let result = classifyBulkSafety(base, evidence({
  clientsByPhone: new Map([['27820000000', [{ id: 10 }]]])
}));
assert(result.safe && result.category === 'existing_mobile', 'Exact unique mobile update should be bulk safe');

result = classifyBulkSafety({
  ...base, action_type: 'create_mobile_record', classification: 'new_record',
  target_entity_id: null, proposed_client_id: null
}, evidence({ importPhoneCounts: new Map([['27820000000', 1]]) }));
assert(result.safe && result.category === 'new_mobile', 'Valid unique named mobile creation should be bulk safe');

const fixedService = { id: 20, fixed_account_id: 30, source_row_hash: 'hash-1', order_number: 'SO1', solution_id: 'SOL1' };
result = classifyBulkSafety({
  ...base, action_type: 'link_fixed_service', match_domain: 'fixed',
  target_entity_type: 'fixed_services', target_entity_id: 20, proposed_fixed_service_id: 20,
  order_number: 'SO1', solution_id: 'SOL1', account_number: 'VB100'
}, evidence({ services: [fixedService], servicesById: new Map([[20, fixedService]]) }));
assert(result.safe && result.category === 'fixed', 'Exact unique fixed update should be bulk safe');

result = classifyBulkSafety({
  ...base, action_type: 'create_fixed_account_and_service', classification: 'new_record',
  match_domain: 'fixed', review_status: 'approved', approval_status: 'approved',
  target_entity_type: 'customer_accounts', target_entity_id: null, account_number: 'VB200'
}, evidence({ importAccountCounts: new Map([['VB200', 1]]) }));
assert(result.safe && result.category === 'fixed', 'Individually approved unique fixed creation should be bulk safe');

result = classifyBulkSafety({
  ...base, action_type: 'resolve_mobile_conflict', classification: 'conflict',
  review_status: 'pending', approval_status: 'pending'
}, evidence());
assert(!result.safe && result.category === 'conflict', 'Unresolved conflict must be excluded');
result = classifyBulkSafety({
  ...base, action_type: 'resolve_mobile_conflict', classification: 'conflict',
  review_status: 'approved', approval_status: 'approved', target_entity_id: 10,
  proposed_client_id: 10, candidate_json: JSON.stringify({ clients: [{ id: 10 }, { id: 11 }] })
}, evidence({ clientsByPhone: new Map([['27820000000', [{ id: 10 }, { id: 11 }]]]) }));
assert(result.safe, 'Approved resolved mobile selection should be safe while the selected target remains valid');

result = classifyBulkSafety({
  ...base, action_type: 'create_mobile_record', classification: 'new_record',
  customer_name: '', target_entity_id: null, proposed_client_id: null
}, evidence({ importPhoneCounts: new Map([['27820000000', 1]]) }));
assert(!result.safe && result.category === 'missing_information', 'Missing name must be excluded for new mobile creation');
result = classifyBulkSafety({
  ...base, action_type: 'create_mobile_record', classification: 'new_record',
  target_entity_id: null, proposed_client_id: null
}, evidence({
  clientsByPhone: new Map([['27820000000', [{ id: 88 }]]]),
  importPhoneCounts: new Map([['27820000000', 1]])
}));
assert(!result.safe && /live customer/i.test(result.reason), 'Duplicate live phone must be excluded');

result = classifyBulkSafety({
  ...base, action_type: 'create_mobile_record', classification: 'new_record',
  phone_original: 'invalid', phone_normalised: null, target_entity_id: null, proposed_client_id: null
}, evidence());
assert(!result.safe && /canonical mobile/i.test(result.reason), 'Missing or invalid canonical phone must be excluded');

result = classifyBulkSafety({
  ...base, action_type: 'create_fixed_account_and_service', classification: 'new_record',
  match_domain: 'fixed', review_status: 'approved', approval_status: 'approved', account_number: 'VB300'
}, evidence({
  accountsByNumber: new Map([['VB300', [{ id: 300 }]]]),
  importAccountCounts: new Map([['VB300', 1]])
}));
assert(!result.safe && /now exists/i.test(result.reason), 'Duplicate account number must be excluded');
result = classifyBulkSafety({
  ...base, action_type: 'create_fixed_account_and_service', classification: 'new_record',
  match_domain: 'fixed', review_status: 'pending', approval_status: 'pending', account_number: 'VB301'
}, evidence({ importAccountCounts: new Map([['VB301', 1]]) }));
assert(!result.safe && result.category === 'fixed_approval', 'Fixed creation awaiting a business decision must be excluded');

result = classifyBulkSafety(base, evidence({
  clientsByPhone: new Map([['27820000000', [{ id: 99 }]]])
}));
assert(!result.safe && /stale|multiple/i.test(result.reason), 'Stale exact mobile target must be excluded');

for (const state of ['rejected', 'deferred']) {
  result = classifyBulkSafety({ ...base, approval_status: state }, evidence());
  assert(!result.safe, `${state} row must be excluded`);
}
result = classifyBulkSafety({ ...base, applied_status: 'applied' }, evidence());
assert(!result.safe && result.category === 'completed', 'Already applied action must be skipped');
result = classifyBulkSafety({
  ...base, applied_status: 'applied', action_type: 'create_mobile_record', live_account_number: ''
}, evidence());
assert(!result.safe && result.requiredAction === 'Assign account number', 'Provisional customer must remain in the account-number exception queue');
result = classifyBulkSafety({ ...base, action_type: 'unsupported_write' }, evidence());
assert(!result.safe && /not supported/i.test(result.reason), 'Unsupported action must be excluded');
result = classifyBulkSafety({ ...base, applied_status: 'failed', error_text: 'Needs investigation' }, evidence());
assert(!result.safe && result.category === 'failed' && result.requiredAction === 'Check failed record',
  'Failed row must remain excluded for supported retry investigation');

assert.strictEqual(BULK_CHUNK_SIZE, 25, 'Bulk processing must use bounded chunks');

function fakeConnection() {
  return {
    began: 0, committed: 0, rolledBack: 0, released: 0, statements: [],
    async beginTransaction() { this.began += 1; },
    async commit() { this.committed += 1; },
    async rollback() { this.rolledBack += 1; },
    release() { this.released += 1; },
    async query(sql) { this.statements.push(sql); return [[], []]; },
    async execute(sql) { this.statements.push(sql); return [{ affectedRows: 1 }, []]; }
  };
}

function action(id, phone, extra = {}) {
  return {
    ...base, action_id: id, id, match_id: id + 100, row_id: id + 200,
    source_row_number: id, phone_original: phone, phone_normalised: phone,
    target_entity_id: id + 1000, proposed_client_id: id + 1000, ...extra
  };
}

(async () => {
  const previewRows = [1, 2, 3, 4].map(id => ({
    ...action(id, `2782000000${id}`), safe: true, category: 'existing_mobile', reason: 'Preview safe'
  }));
  const preview = {
    filters: { batch: 7, panel: '1' },
    rows: previewRows,
    safeRows: previewRows,
    excludedRows: [],
    counts: { ...buildCounts(previewRows), selected: 4, safe: 4 }
  };
  const currentActions = [
    action(1, '27820000001'),
    action(2, '27820000002'),
    action(3, '27820000003', { applied_status: 'applied' }),
    action(4, '27820000004', {
      action_type: 'resolve_mobile_conflict', classification: 'conflict',
      review_status: 'pending', approval_status: 'pending'
    })
  ];
  const currentEvidence = evidence({
    clientsByPhone: new Map([
      ['27820000001', [{ id: 1001 }]],
      ['27820000002', [{ id: 1002 }]],
      ['27820000003', [{ id: 1003 }]]
    ])
  });
  const connections = [];
  const audits = [];
  let completionCalls = 0;
  const execution = await finaliseBulkSafe({ batch: 7, panel: '1' }, { userId: 9, ip: '127.0.0.1', userAgent: 'validator' }, {
    connectionFactory: async () => {
      const connection = fakeConnection();
      connections.push(connection);
      return connection;
    },
    previewLoader: async () => preview,
    actionLoader: async () => currentActions,
    evidenceLoader: async () => currentEvidence,
    actionCompleter: async (connection, row) => {
      completionCalls += 1;
      if (row.id === 2) throw new Error('Isolated row failure');
      return { actionId: row.id, targetType: 'clients', targetId: row.target_entity_id };
    },
    auditWriter: async (connection, context, actionType, entityType, entityId, description, before, after) => {
      audits.push({ actionType, entityId, before, after });
    }
  });
  assert.strictEqual(execution.counts.selected, preview.counts.selected, 'Preview and execution selected counts must match');
  assert.strictEqual(execution.counts.applied, 1, 'One safe row should apply');
  assert.strictEqual(execution.counts.skipped, 1, 'Already-applied row should be skipped');
  assert.strictEqual(execution.counts.exception, 1, 'Newly unsafe row should move to exceptions');
  assert.strictEqual(execution.counts.failed, 1, 'Isolated action failure should be reported');
  assert.strictEqual(completionCalls, 2, 'Only rows still classified safe may reach the finaliser');
  assert(connections[0].statements.some(sql => sql.startsWith('SAVEPOINT bulk_row_')));
  assert(connections[0].statements.some(sql => sql.startsWith('ROLLBACK TO SAVEPOINT bulk_row_')),
    'One unsafe execution must not roll back other rows');
  assert(audits.some(row => row.actionType === 'monthly_import_bulk_action_failed'));
  assert(audits.some(row => row.actionType === 'monthly_import_bulk_finalised'), 'Bulk operation aggregate must be audited');

  let secondCompletionCalls = 0;
  const second = await finaliseBulkSafe({ batch: 7 }, { userId: 9 }, {
    connectionFactory: async () => fakeConnection(),
    previewLoader: async () => preview,
    actionLoader: async () => currentActions.map(row => ({ ...row, applied_status: 'applied' })),
    evidenceLoader: async () => currentEvidence,
    actionCompleter: async () => { secondCompletionCalls += 1; },
    auditWriter: async () => {}
  });
  assert.strictEqual(second.counts.applied, 0);
  assert.strictEqual(secondCompletionCalls, 0, 'Second execution must never reapply completed actions');
  assert.strictEqual(second.counts.skipped, 4, 'Second execution should skip all completed rows');

  const stableRows = [action(11, '27820000011'), action(12, '27820000012')]
    .map(row => ({ ...row, safe: true, category: 'existing_mobile', reason: 'Preview safe' }));
  const stablePreview = {
    filters: { batch: 7 }, rows: stableRows, safeRows: stableRows, excludedRows: [],
    counts: { ...buildCounts(stableRows), selected: 2, safe: 2 }
  };
  const stableEvidence = evidence({
    clientsByPhone: new Map([
      ['27820000011', [{ id: 1011 }]],
      ['27820000012', [{ id: 1012 }]]
    ])
  });
  const stableExecution = await finaliseBulkSafe({ batch: 7 }, { userId: 9 }, {
    connectionFactory: async () => fakeConnection(),
    previewLoader: async () => stablePreview,
    actionLoader: async () => stableRows,
    evidenceLoader: async () => stableEvidence,
    actionCompleter: async (connection, row) => ({ actionId: row.id, targetType: 'clients', targetId: row.target_entity_id }),
    auditWriter: async () => {}
  });
  assert.strictEqual(stableExecution.counts.applied, stablePreview.counts.safe,
    'When state is unchanged, preview safe count must equal execution applied count');

  // A durable identity NO is resolved history, never another exception or write.
  const rejectedIdentity=action(21,'27820000021',{
    review_status:'rejected',approval_status:'rejected',
    candidate_json:JSON.stringify({identityReview:{key:'a'.repeat(64),blocksImport:true,decision:'rejected'}})
  });
  const rejectedClass=classifyBulkSafety(rejectedIdentity,evidence());
  assert(!rejectedClass.safe&&rejectedClass.category==='identity_rejected');
  const rejectedRow={...rejectedIdentity,...rejectedClass};
  const wasSafe=action(22,'27820000022',{safe:true,category:'existing_mobile'});
  let prohibitedWrites=0;
  const rejectedResults=await finaliseBulkSafe({batch:7},{userId:9},{
    connectionFactory:async()=>fakeConnection(),
    previewLoader:async()=>({filters:{batch:7},rows:[rejectedRow,wasSafe],safeRows:[wasSafe],excludedRows:[rejectedRow],counts:{selected:2,safe:1}}),
    actionLoader:async()=>[{...rejectedIdentity,id:22,action_id:22,match_id:122}],
    evidenceLoader:async()=>evidence(),
    actionCompleter:async()=>{prohibitedWrites+=1;},
    auditWriter:async()=>{}
  });
  assert.strictEqual(rejectedResults.counts.applied,0);
  assert.strictEqual(rejectedResults.counts.skipped,2);
  assert.strictEqual(rejectedResults.counts.exception,0);
  assert.strictEqual(prohibitedWrites,0);
  const bulkSource = fs.readFileSync(bulkPath, 'utf8');
  for (const forbidden of ['DELETE FROM clients', 'DELETE FROM fixed_accounts', 'UPDATE clients SET is_active=0',
    'UPDATE fixed_accounts SET account_status', 'MERGE']) {
    assert(!bulkSource.toUpperCase().includes(forbidden.toUpperCase()), `Bulk service contains forbidden mutation: ${forbidden}`);
  }
  for (const required of ['FOR UPDATE', 'SAVEPOINT', 'ROLLBACK TO SAVEPOINT',
    'monthly_import_bulk_action_applied', 'monthly_import_bulk_finalised']) {
    assert(bulkSource.includes(required), `Bulk safety mechanism missing: ${required}`);
  }
  const finaliserSource = fs.readFileSync(finaliserPath, 'utf8');
  assert(finaliserSource.includes('completeMonthlyImportAction'));
  assert(finaliserSource.includes('loadMonthlyImportActions'));

  const route = require(routePath);
  const gate = route.ownerManagerOnly;
  for (const role of ['owner', 'manager']) {
    let allowed = false;
    gate({ session: { user: { role } } }, {}, () => { allowed = true; });
    assert(allowed, `${role} should be allowed to use bulk workflow`);
  }
  let denied = 0;
  gate({ session: { user: { role: 'staff' } } }, {
    status(code) { denied = code; return this; }, render() { return this; }
  }, () => {});
  assert.strictEqual(denied, 403, 'Staff must be denied');

  const managementView = fs.readFileSync(managementViewPath, 'utf8');
  const previewView = fs.readFileSync(previewViewPath, 'utf8');
  const resultsView = fs.readFileSync(resultsViewPath, 'utf8');
  for (const label of ['Safe to process', 'Existing customers to update', 'New customers to create',
    'Fixed records', 'Exceptions', 'Conflicts', 'Missing information', 'Fixed approvals',
    'Failed', 'Already completed', 'These records can be approved together',
    'These records need individual attention']) {
    assert(managementView.includes(label), `Bulk management wording missing: ${label}`);
  }
  assert(managementView.includes('Preview <%= bulkCounts.safe %> safe records'));
  assert(managementView.includes('Approve and finalise <%= bulkCounts.safe %> safe records'));
  assert(managementView.includes('Review <%= humanExceptions %> exceptions'));
  assert.strictEqual((managementView.match(/class="panel mim-bulk-section/g) || []).length, 2,
    'Safe records and exceptions must use separate summary sections');
  assert(!managementView.includes('class="mim-bulk-counts"'),
    'The dense inline bulk count summary must be removed');
  assert(previewView.includes('No live customer records will be merged or deleted.'));
  assert(previewView.includes('return_query'));
  assert(resultsView.includes('Back to filtered results'));
  for (const view of [managementView, previewView, resultsView]) {
    assert(view.includes('panel=1'), 'Bulk navigation must preserve panel=1');
  }

  console.log('Bulk Monthly Import validator passed.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
