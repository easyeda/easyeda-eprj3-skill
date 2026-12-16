import test from 'node:test';
import assert from 'node:assert/strict';
import {buildSavedCheckpointSettlement, validateSavedCheckpointAuthorization, savedCheckpointState}
  from '../../02-pcb-generator/assets/runtime/interactive/saved-checkpoint-recovery.mjs';
import {physicalHash, geometryHash, unresolvedWrites} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {actionRequestHash, sha256, stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {verifyCopperDelta} from '../../02-pcb-generator/assets/runtime/interactive/copper-proof.mjs';
import {ownedViaIds} from '../../02-pcb-generator/assets/runtime/interactive/local.mjs';

function fixture() {
  const taskId = 'synthetic-checkpoint', constraints = {pcb: {groundNets: ['GND']}},
    base = {readIntegrity: {complete: true}, components: [], lines: [], vias: [], pours: [], copperLayers: 4},
    boards = [base], operations = [], images = {};
  for (let i = 0; i < 2; i++) {
    const request = {taskId, operationId: 'via-' + i, action: 'create_via', observedRevision: 5 + i,
      parameters: {net: 'SIG', x: 100 + i * 100, y: 100, diameterMil: 20, holeMil: 12, unit: 'mil'}},
      hash = actionRequestHash(request), id = 'native-' + i, before = boards[i],
      after = {...structuredClone(before), vias: [...before.vias, {id, net: 'SIG', x: 100 + i * 100, y: 100, diameterMil: 20, holeMil: 12}]},
      created = [{kind: 'via', id}], delta = verifyCopperDelta(before, after, request);
    assert.equal(delta.ok, true);
    boards.push(after);
    operations.push({kind: 'prepare', operationId: request.operationId, action: request.action, requestHash: hash,
      observedRevision: 5 + i, beforeEvidence: 'before-' + i, beforePhysicalHash: physicalHash(before),
      dispatchId: 'dispatch-' + i, executionFinished: 'finished-' + i, pid: 4000000 + i},
    {kind: 'dispatch', operationId: request.operationId, dispatchId: 'dispatch-' + i, sessionId: 'old-renderer'},
    {kind: 'commit', operationId: request.operationId, action: request.action, requestHash: hash, observedRevision: 5 + i,
      committedRevision: 6 + i, afterPhysicalHash: physicalHash(after), evidence: 'act-' + i,
      diff: {undoSafe: true, mergedExistingCopper: false, createdViaIds: [id], createdLineIds: []}});
    images['before-' + i] = {request, board: before, constraints};
    images['act-' + i] = {request, beforeHash: geometryHash(before), afterHash: geometryHash(after), verify: {ok: true},
      act: {ok: true, created, modified: [], removedLineIds: [], removedViaIds: []}};
    images['finished-' + i] = {taskId, operationId: request.operationId, dispatchId: 'dispatch-' + i, requestHash: hash,
      finishedPath: 'finished-' + i, finished: true, ok: true, rolledBack: false, created};
  }
  const request = {taskId, operationId: 'failed-path', action: 'connect_path', observedRevision: 7,
    parameters: {net: 'SIG', segments: [{net: 'SIG', layerId: 1, x1: 100, y1: 100, x2: 200, y2: 100, widthMil: 8}], vias: []}},
    hash = actionRequestHash(request), created = [{kind: 'line', id: 'failed-native', requested: request.parameters.segments[0]}];
  images.pending = {request, board: boards[2], constraints};
  images['act-failed-path.json'] = {request, afterBoard: {...boards[2], lines: [{id: 'failed-native', ...request.parameters.segments[0]}]},
    verify: {ok: false}, act: {ok: true, created}};
  images['finished-pending'] = {taskId, operationId: request.operationId, requestHash: hash, dispatchId: 'dispatch-pending',
    finishedPath: 'finished-pending', finished: true, ok: true, rolledBack: false, created};
  operations.push({kind: 'prepare', operationId: request.operationId, action: request.action, requestHash: hash,
    observedRevision: 7, beforeEvidence: 'pending', beforePhysicalHash: physicalHash(boards[2]), dispatchId: 'dispatch-pending',
    executionFinished: 'finished-pending', pid: 4000002},
  {kind: 'dispatch', operationId: request.operationId, dispatchId: 'dispatch-pending', sessionId: 'old-renderer'},
  {kind: 'uncertain', operationId: request.operationId});
  const state = {status: 'RECOVERY_REQUIRED', revision: 7, geometryHash: geometryHash(boards[2]), lastSavedRevision: 5,
    lastSavedAt: '2026-01-01T00:00:00Z', bindings: {projectPath: 'synthetic.eprj3', constraintsSha256: 'abc'},
    workflow: {stage: 'ROUTING', routingApproval: {approved: true}}, counts: {accepted: 2, rejected: 0}, progress: {consecutiveRejects: 1}};
  images['save-0005.json'] = {ok: true, saveReturned: true, revision: 5, at: state.lastSavedAt, projectPath: state.bindings.projectPath,
    fileHashes: [{path: 'synthetic.eprj3', sha256: 'a'.repeat(64), bytes: 20}],
    counts: {components: 0, lines: 0, vias: 0, pours: 0}};
  return {taskId, state, operations, readEvidence: name => images[name], actual: structuredClone(base), constraints, images};
}
const plan = f => buildSavedCheckpointSettlement(f);
const authorization = p => ({schema: 'pcb-saved-checkpoint-recovery/v1', scope: 'settle-lost-unsaved-vias-only',
  approved: true, approvedBy: 'agent-under-user-delegation', source: 'Repair this exact failed engineering task',
  ...Object.fromEntries(['taskId', 'revision', 'operationId', 'requestHash', 'actualPhysicalHash', 'checkpointRevision',
    'constraintsSha256', 'planHash'].map(k => [k, p[k]]))});

test('exact saved checkpoint settles only a proven bounded unsaved via suffix and leaves old history intact', () => {
  const f = fixture(), p = plan(f);
  assert.equal(p.checkpointRevision, 5); assert.equal(p.settlementRevision, 8); assert.equal(p.missing.length, 2);
  assert.equal(validateSavedCheckpointAuthorization(authorization(p), p), true);
  const evidence = {plan: p, board: f.actual}, event = {kind: 'reject', operationId: p.operationId, requestHash: p.requestHash,
    verdict: 'NOT_PERSISTED_SAVED_CHECKPOINT', settlementRevision: 8, evidence: 'settlement.json',
    evidenceSha256: sha256(stableStringify(evidence)), lostViaIds: p.missing.map(x => x.via.id)};
  const ops = [...f.operations, event], next = savedCheckpointState(f.state, ops, event, evidence);
  assert.equal(next.revision, 8); assert.equal(next.lastSavedRevision, 5); assert.equal(next.counts.accepted, 2);
  assert.equal(next.status, 'READY'); assert.equal(unresolvedWrites(ops).length, 0);
  assert.deepEqual(next.workflow, f.state.workflow);
  assert.equal(next.savedCheckpointRecovery.nativeGeometryWritten, false);
  assert.equal(ownedViaIds(ops, f.readEvidence).size, 0);
  assert.deepEqual(savedCheckpointState(next, ops, event, evidence), next);
  assert.equal(f.operations.filter(r => r.kind === 'commit').length, 2);
});

for (const [label, mutate] of [
  ['foreign saved copper', f => f.actual.lines.push({id: 'foreign', net: 'N'})],
  ['one missing via still present', f => f.actual.vias.push(f.images.pending.board.vias[0])],
  ['changed old geometry', f => f.actual.outline = {path: [0, 0, 'L', 10, 0]}],
  ['incomplete read', f => f.actual.readIntegrity.complete = false],
  ['ground pour', f => f.actual.pours.push({net: 'GND'})],
  ['unsupported copper', f => f.actual.unsupportedCopper = [{type: 'ARC'}]],
  ['changed saved revision', f => f.state.lastSavedRevision = 4],
  ['missing checkpoint', f => delete f.images['save-0005.json']],
  ['unconfirmed save', f => f.images['save-0005.json'].saveReturned = false],
  ['changed checkpoint date', f => f.images['save-0005.json'].at = 'other'],
  ['changed constraints', f => f.constraints = {pcb: {groundNets: ['OTHER']}}],
  ['different net', f => f.images.pending.request.parameters.net = 'GND'],
  ['altered commit geometry', f => f.images.pending.board.vias[1].holeMil = 10],
  ['missing act proof', f => f.images['act-0'].verify.ok = false],
  ['foreign receipt', f => f.images['finished-0'].taskId = 'foreign'],
  ['unfinished path', f => f.images['finished-pending'].finished = false],
  ['failed standalone via', f => f.images['finished-1'].ok = false],
  ['changed created ID', f => f.images['finished-1'].created = [{kind: 'via', id: 'other'}]],
  ['missing dispatch', f => f.operations = f.operations.filter(r => !(r.kind === 'dispatch' && r.operationId === 'via-0'))],
  ['changed request binding', f => f.images['act-1'].request = {...f.images['act-1'].request, operationId: 'foreign'}],
  ['compensated suffix', f => f.operations.push({kind: 'compensate'})],
  ['noncontiguous revisions', f => f.operations.find(r => r.kind === 'commit').committedRevision = 9],
  ['multiple pending actions', f => f.operations.push({kind: 'prepare', operationId: 'another', action: 'create_segment'})],
  ['saved state', f => f.state.status = 'ACTIVE'],
]) test('saved-checkpoint recovery rejects ' + label, () => {const f = fixture(); mutate(f); assert.throws(() => plan(f));});

test('checkpoint recovery authorization rejects unbound or expanded requests and journal tampering', () => {
  const f = fixture(), p = plan(f);
  for (const patch of [{approved: false}, {scope: 'replay-all'}, {revision: 6}, {planHash: 'changed'}, {source: ''}, {extra: true}])
    assert.throws(() => validateSavedCheckpointAuthorization({...authorization(p), ...patch}, p));
  const evidence = {plan: p, board: f.actual}, event = {kind: 'reject', operationId: p.operationId, requestHash: p.requestHash,
    verdict: 'NOT_PERSISTED_SAVED_CHECKPOINT', settlementRevision: 8, evidenceSha256: 'wrong'};
  assert.throws(() => savedCheckpointState(f.state, f.operations, event, evidence));
});

test('zero lost-via suffix accepts only the exact saved latest commit and machine float serialization', () => {
  const f=fixture();f.state.lastSavedRevision=7;f.actual=structuredClone(f.images.pending.board);
  const checkpoint=structuredClone(f.images['save-0005.json']);checkpoint.revision=7;checkpoint.counts.vias=2;f.images['save-0007.json']=checkpoint;
  const p=plan(f);assert.equal(p.missing.length,0);assert.equal(p.serializationOnly,true);assert.equal(p.settlementRevision,8);
  const l={id:'existing',net:'OTHER',layerId:1,x1:9411.324999999999,y1:0,x2:9500,y2:0,widthMil:8};
  f.images.pending.board.lines=[l];f.actual.lines=[{...l,x1:9411.325}];checkpoint.counts.lines=1;
  f.operations.findLast(r=>r.kind==='prepare').beforePhysicalHash=physicalHash(f.images.pending.board);
  f.operations.findLast(r=>r.kind==='commit').afterPhysicalHash=physicalHash(f.images.pending.board);
  f.state.geometryHash=geometryHash(f.images.pending.board);assert.equal(plan(f).serializationOnly,true);
  f.actual.lines[0].x1+=.00000001;assert.throws(()=>plan(f),/machine floating-point/);
  f.actual.lines[0].x1=9411.325;f.actual.lines[0].id='changed';assert.throws(()=>plan(f));
});
