import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetStatus } from '../../02-pcb-generator/assets/runtime/interactive/budget.mjs';
test('budget counts actual dispatches including undo, excludes rejected and deduplicated requests',()=>{
  const a={approved:true,approvedAt:'2026-10-28T05:00:00Z',budget:{maxGeometryActions:2,deadline:'2026-10-28T05:30:00Z'}};
  const ops=[{kind:'reject',at:'2026-10-28T05:01:00Z'},{kind:'geometry-dispatch',at:'2026-10-28T05:02:00Z'},
    {kind:'deduplicated',at:'2026-10-28T05:03:00Z'},{kind:'geometry-dispatch',action:'undo',at:'2026-10-28T05:04:00Z'}];
  const s=budgetStatus(a,ops,Date.parse('2026-10-28T05:05:00Z'));assert.equal(s.used,2);assert.equal(s.canDispatch,false);
});
test('deadline stops new writes, absent legacy budgets preserve compatibility, malformed budgets fail closed',()=>{
  assert.equal(budgetStatus(null,[]).enforced,false);
  const a={approved:true,approvedAt:'2026-10-28T05:00:00Z',budget:{maxGeometryActions:20,deadline:'2026-10-28T05:30:00Z'}};
  assert.equal(budgetStatus(a,[],Date.parse('2026-10-28T05:31:00Z')).expired,true);
  assert.throws(()=>budgetStatus({...a,approved:false},[]),/预算/);
});
test('invalid start or empty budget cannot reset counting, and duration uses the earlier deadline',()=>{
  const a={approved:true,approvedAt:'2026-10-28T05:00:00Z',budget:{maxGeometryActions:20,deadline:'2026-10-28T05:30:00Z',maxDurationMs:60000}};
  assert.throws(()=>budgetStatus({...a,approvedAt:'invalid'},[]),/预算/);
  assert.throws(()=>budgetStatus({...a,budget:{}},[]),/预算/);
  assert.throws(()=>budgetStatus({...a,budget:{...a.budget,maxDurationMs:-1}},[]),/预算/);
  assert.equal(budgetStatus(a,[],Date.parse('2026-10-28T05:02:00Z')).canDispatch,false);
  assert.equal(budgetStatus(a,[],Date.parse('2026-10-28T04:59:00Z')).canDispatch,false);
});
