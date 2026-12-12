'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {classifyArchive,listArchiveEvidence}=require('../src/services/tk2m-archive-provenance');
const before={id:7,is_active:1,lifecycle_status:'client',account_id:4,account_number:'QA-ACCOUNT',cell_number_normalised:'27800000007'};
const base={...before,is_active:0,lifecycle_status:'inactive',client_name:'Synthetic client',line_status:'active',active_assignments:0,audit_id:12,audit_action:'client_archived',audit_before:JSON.stringify(before),audit_after:JSON.stringify({is_active:0,lifecycle_status:'inactive'})};
test('legacy archive evidence cannot itself authorise restoration',()=>{
 assert.equal(classifyArchive(base).state,'legacy');
 const prospect={...base,lifecycle_status:'prospect',audit_action:'prospect_archived',audit_before:JSON.stringify({is_active:1,lifecycle_status:'prospect'}),audit_after:JSON.stringify({is_active:0,lifecycle_status:'prospect'})};
 assert.equal(classifyArchive(prospect).state,'prospect');
 for(const [changes,state] of [
  [{is_active:null},'protected'],[{is_active:1},'protected'],
  [{cancellation_date:'2026-12-01'},'protected'],[{line_status:'cancelled'},'protected'],
  [{lifecycle_status:'merged'},'protected'],[{active_assignments:1},'protected'],
  [{active_assignments:null},'protected'],[{active_assignments:'invalid'},'protected'],
  [{audit_before:'bad-json'},'unknown'],[{audit_action:'client_updated'},'unknown'],
  [{audit_after:'{"is_active":null,"lifecycle_status":"inactive"}'},'unknown'],
  [{audit_before:JSON.stringify({...before,id:99})},'unknown'],
  [{audit_before:JSON.stringify({...before,is_active:null})},'unknown'],
  [{audit_before:JSON.stringify({...before,lifecycle_status:'merged'})},'protected'],
  [{account_id:5},'unknown'],[{cell_number_normalised:'27800000008'},'unknown']
 ]){
  const result=classifyArchive({...base,...changes});
  assert.equal(result.state,state,JSON.stringify(changes));assert.equal(result.restoreAllowed,false);
 }
 assert.equal(classifyArchive(base).restoreAllowed,false);
 assert.equal(classifyArchive(prospect).restoreAllowed,false);
});
test('read-only bounded archive list never returns raw before/after audit JSON',async()=>{
 const rows=Array.from({length:27},(_,i)=>({...base,id:i+1,audit_before:JSON.stringify({...before,id:i+1})}));
 rows.push({...base,id:100,audit_action:null,audit_before:null,audit_after:null});
 rows.push({...base,id:101,cancellation_date:'2026-12-01'});
 const calls=[];
 const db={query:async sql=>{calls.push(sql);assert.match(sql,/^SET STATEMENT max_statement_time=3 FOR SELECT /);return [rows];}};
 const page=await listArchiveEvidence(db);
 assert.equal(page.total,29);assert.equal(page.pages,2);assert.equal(page.rows.length,25);
 assert.deepEqual(page.counts,{prospect:0,legacy:27,protected:1,unknown:1});
 assert.equal(page.executionAllowed,false);assert.ok(page.rows.every(r=>r.restoreAllowed===false));
 assert.ok(page.rows.every(r=>!Object.hasOwn(r,'audit_before')&&!Object.hasOwn(r,'audit_after')&&!Object.hasOwn(r,'cell_number_normalised')));
 assert.equal((await listArchiveEvidence(db,{state:'unknown'})).rows[0].id,100);
 assert.equal((await listArchiveEvidence(db,{page:99})).rows.length,4);
 assert.equal((await listArchiveEvidence(db,{state:['unknown']})).state,'all');
 assert.equal(calls.length,4);
});
