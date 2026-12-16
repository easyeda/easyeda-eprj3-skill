import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PRESERVED_UNDO_CONTRACT, bindPersistedUndoProof, buildPreservedUndoProof, preservedUndoRecoveryVerdict,
} from '../../02-pcb-generator/assets/runtime/interactive/undo-proof.mjs';
import { undoOperation, reconcileTask } from '../../02-pcb-generator/assets/runtime/interactive/journal.mjs';
import { buildRules } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { bindRequiredRoutingRules } from '../../02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {
  appendOperation, ensureTaskDirs, geometryHash, physicalHash, readOperations, readState, taskDirs,
  writeJson, writeState,
} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { writeSession } from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import { ACTION_SCHEMA, actionRequestHash, sha256, stableStringify } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import { withCliTransport } from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';

const constraints = { pcb: { layers: 2, signalWidthMil: 8 } };
const route = (operationId, net, line, revision, beforeBoard, beforeEvidence) => {
  const parameters = { net, segments: [{ layerId: 1, x1: line.x1, y1: line.y1,
    x2: line.x2, y2: line.y2, widthMil: line.widthMil }], widthMil: line.widthMil, unit: 'mil' };
  const request = { schema: ACTION_SCHEMA, taskId: 'undo-proof-fixture', attemptId: 'attempt-0001',
    operationId, observedRevision: revision - 1, action: 'connect_path', parameters };
  const afterBoard = { ...beforeBoard, lines: [...beforeBoard.lines, line] };
  return {
    prepare: { kind: 'prepare', operationId, action: request.action, requestHash: actionRequestHash(request),
      beforeEvidence, beforePhysicalHash: physicalHash(beforeBoard), parameters },
    commit: { kind: 'commit', operationId, action: request.action, requestHash: actionRequestHash(request),
      committedRevision: revision, afterPhysicalHash: physicalHash(afterBoard),
      diff: { undoSafe: true, mergedExistingCopper: false, splitByNative: false,
        createdLineIds: [line.id], createdViaIds: [], removedLineIds: [], removedViaIds: [] } },
    image: { board: beforeBoard, request, constraints }, afterBoard,
  };
};

function fixture({ dependent = false } = {}) {
  const nets = dependent
    ? [{ name: 'SIG', pins: ['A.1', 'B.1', 'C.1'] }]
    : [{ name: 'TARGET', pins: ['A.1', 'B.1'] }, { name: 'LATER', pins: ['A.2', 'B.2'] }];
  const pad = (number, net, x, y) => ({ padNumber: String(number), net, x, y, w: 20, h: 20,
    hw: 10, hh: 10, rotationDeg: 0, layerId: 1, through: false });
  const component = (ref, x, y, pads) => ({ componentId: ref, ref, x, y, rotationDeg: 0,
    layerId: 1, pads });
  const components = dependent
    ? [component('A', 100, 100, [pad(1, 'SIG', 100, 100)]),
      component('B', 200, 100, [pad(1, 'SIG', 200, 100)]),
      component('C', 300, 100, [pad(1, 'SIG', 300, 100)])]
    : [component('A', 100, 200, [pad(1, 'TARGET', 100, 200), pad(2, 'LATER', 100, 500)]),
      component('B', 200, 200, [pad(1, 'TARGET', 200, 200), pad(2, 'LATER', 200, 500)])];
  const circuit = { name: 'undo-proof-fixture', components: components.map(({ ref }) => ({ ref })), nets,
    pcb: constraints.pcb };
  const board = { copperLayers: 2, readIntegrity: { complete: true },
    nativeHoleRules: { supported: true, holeClearanceMil: 10 },
    outline: { path: [0, 0, 'L', 1000, 0, 1000, 1000, 0, 1000, 0, 0],
      bbox: { x0: 0, y0: 0, x1: 1000, y1: 1000 } },
    components, lines: [], vias: [], pours: [], solidFills: [] };
  const targetLine = dependent
    ? { id: 'target-line', net: 'SIG', layerId: 1, x1: 100, y1: 100, x2: 200, y2: 100, widthMil: 8 }
    : { id: 'target-line', net: 'TARGET', layerId: 1, x1: 100, y1: 200, x2: 200, y2: 200, widthMil: 8 };
  const target = route('op-target', targetLine.net, targetLine, 1, board, 'before-target.json');
  const laterLine = dependent
    ? { id: 'later-line', net: 'SIG', layerId: 1, x1: 200, y1: 100, x2: 300, y2: 100, widthMil: 8 }
    : { id: 'later-line', net: 'LATER', layerId: 1, x1: 100, y1: 500, x2: 200, y2: 500, widthMil: 8 };
  const later = route('op-later', laterLine.net, laterLine, 2, target.afterBoard, 'before-later.json');
  const currentBoard = later.afterBoard;
  const evidence = new Map([[target.prepare.beforeEvidence, target.image], [later.prepare.beforeEvidence, later.image]]);
  const operations = [target.prepare, target.commit, later.prepare, later.commit];
  const rules = bindRequiredRoutingRules(currentBoard, buildRules(constraints), circuit);
  const proof = buildPreservedUndoProof({ operations, targetId: 'op-target', currentBoard,
    readEvidence: name => evidence.get(name), constraints, rules,
    unlocked: { lineIds: ['target-line', 'later-line'], viaIds: [] } });
  return { circuit, constraints, board, target, later, currentBoard, evidence, operations, rules, proof, targetId: 'op-target',
    readEvidence: name => evidence.get(name), unlocked: { lineIds: ['target-line', 'later-line'], viaIds: [] } };
}

function taskDir(taskId) {
  const dirs = ensureTaskDirs(taskId);
  assert.equal(path.dirname(path.resolve(dirs.base)), path.resolve(taskDirs('').base));
  return dirs;
}

test('default undo still refuses committed later work before any native session is needed', async () => {
  const taskId = 'test-undo-default-' + process.pid + '-' + Date.now(), dirs = taskDir(taskId);
  try {
    writeState(taskId, { status: 'ACTIVE', revision: 2 });
    appendOperation(taskId, { kind: 'commit', operationId: 'op-target', action: 'create_segment', at: '2026-01-01T00:00:00.000Z' });
    appendOperation(taskId, { kind: 'commit', operationId: 'op-later', action: 'create_segment', at: '2026-01-01T00:00:01.000Z' });
    const result = await undoOperation(taskId, 'op-target');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RECOVERY_REQUIRED');
    assert.equal(result.laterOperations.length, 1);
    assert.equal(readState(taskId).revision, 2);
  } finally { fs.rmSync(dirs.base, { recursive: true, force: true }); }
});

test('preserve-later accepts a fully bound independent additive route and rejects target-dependent copper', () => {
  const independent = fixture();
  assert.deepEqual(independent.proof.lineIds, ['target-line']);
  assert.deepEqual(independent.proof.viaIds, []);
  assert.deepEqual(independent.proof.replayed.map(row => row.operationId), ['op-later']);
  assert.equal(physicalHash(independent.proof.expectedBoard, { nativePrecision: true }), independent.proof.expectedPhysicalHash);
  const persisted = bindPersistedUndoProof(independent.proof);
  assert.equal(persisted.proofHash, sha256(stableStringify(JSON.parse(JSON.stringify(independent.proof)))));
  assert.deepEqual(persisted.proof, JSON.parse(JSON.stringify(independent.proof)));

  assert.throws(() => fixture({ dependent: true }), error => error.code === 'RECOVERY_REQUIRED'
    && /接入目标|失去锚点/.test(error.message));
});

test('preserve-later refuses missing native hole rules, locked objects, and an extra projection side effect', () => {
  const f = fixture();
  const noHoleRules = structuredClone(f.currentBoard); delete noHoleRules.nativeHoleRules;
  assert.throws(() => buildPreservedUndoProof({ ...f, currentBoard: noHoleRules }), /缺少当前原生孔距/);
  assert.throws(() => buildPreservedUndoProof({ ...f,
    unlocked: { lineIds: ['later-line'], viaIds: [] } }), /未锁定证明/);

  const extra = { ...f.currentBoard, lines: [...f.currentBoard.lines,
    { id: 'untracked-line', net: 'LATER', layerId: 1, x1: 400, y1: 500, x2: 450, y2: 500, widthMil: 8 }] };
  assert.throws(() => buildPreservedUndoProof({ ...f, currentBoard: extra }), /增量不完整|物理哈希链断裂|投影不等于当前整板/);
});

test('an unfinished preserve-later dispatch stays UNKNOWN even when the readback looks complete', () => {
  const f = fixture(), image = { board: f.currentBoard, proof: f.proof };
  assert.equal(preservedUndoRecoveryVerdict(image, f.proof.expectedBoard, { completed: false }), 'UNKNOWN');
});

async function prepareRecoveryFixture({ existingCompensation = false, finished = true, invalidEvidence = false,
  reconcileEvidenceCompensation = false } = {}) {
  const f = fixture(), taskId = 'test-undo-reconcile-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2), dirs = taskDir(taskId);
  const undoId = 'undo-op-target', dispatchId = 'dispatch-' + taskId;
  const request = { taskId, action: 'undo_created', parameters: { operationId: 'op-target', preserveLater: true } };
  const requestHash = actionRequestHash(request);
  const { proof: persistedProof, proofHash } = bindPersistedUndoProof(f.proof);
  const prepare = { kind: 'prepare', operationId: undoId, action: 'undo_created', requestHash, dispatchId,
    executionContract: PRESERVED_UNDO_CONTRACT, beforeEvidence: 'before-preserved-undo.json',
    beforePhysicalHash: physicalHash(f.currentBoard), proofHash, executionFinished: 'finished.json',
    undoes: 'op-target', parameters: request.parameters };
  writeState(taskId, { status: 'RECOVERY_REQUIRED', revision: 2, geometryHash: geometryHash(f.currentBoard) });
  writeSession(taskId, { sessionId: 'synthetic-undo-session', projectPath: 'synthetic-project', closedAt: null });
  writeJson(path.join(dirs.evidenceDir, prepare.beforeEvidence), { request, board: f.currentBoard, constraints, proof: persistedProof });
  appendOperation(taskId, prepare);
  appendOperation(taskId, { kind: 'dispatch', operationId: undoId, dispatchId, requestHash, sessionId: 'synthetic-undo-session' });
  if (finished) writeJson(path.join(dirs.evidenceDir, prepare.executionFinished), { finished: true, taskId, dispatchId, requestHash });
  if (existingCompensation) {
    const evidenceName = reconcileEvidenceCompensation ? 'reconcile-' + dispatchId + '.json' : 'undo-evidence.json';
    writeJson(path.join(dirs.evidenceDir, evidenceName), { operationId: 'op-target', proofHash,
      plan: { kind: 'delete_created', lineIds: f.proof.lineIds, viaIds: f.proof.viaIds },
      act: { ok: true }, verify: { ok: true }, beforeBoard: f.currentBoard, afterBoard: f.proof.expectedBoard,
      beforeHash: geometryHash(f.currentBoard), afterHash: geometryHash(f.proof.expectedBoard),
      beforePhysicalHash: physicalHash(f.currentBoard), afterPhysicalHash: physicalHash(f.proof.expectedBoard) });
    appendOperation(taskId, { kind: 'compensate', operationId: undoId, undoes: 'op-target', committedRevision: 3,
      verify: { ok: true }, evidence: evidenceName });
    if (invalidEvidence) fs.rmSync(path.join(dirs.evidenceDir, evidenceName));
  }
  const transport = { execute: async args => {
    if (args[0] === 'session' && args[1] === 'list')
      return { ok: true, value: { sessions: [{ id: 'synthetic-undo-session', state: 'open' }] } };
    const codeFile = args[args.indexOf('--code-file') + 1];
    assert.ok(codeFile?.endsWith('agent-observe.js'), 'only a read-only board observation is expected');
    return { ok: true, value: { ok: true, ...structuredClone(f.proof.expectedBoard) } };
  } };
  return { f, taskId, dirs, transport };
}

test('reconcile repairs a crash after compensate by reusing its revision exactly once', async () => {
  const f = await prepareRecoveryFixture({ existingCompensation: true, reconcileEvidenceCompensation: true });
  try {
    const result = await withCliTransport(f.transport, () => reconcileTask(f.taskId, { resolve: true, constraints }));
    assert.equal(result.ok, true);
    assert.equal(result.verdict, 'FULLY_EXECUTED');
    const operations = readOperations(f.taskId);
    assert.equal(operations.filter(row => row.kind === 'compensate' && row.operationId === 'undo-op-target').length, 1);
    assert.equal(operations.filter(row => row.kind === 'commit' && row.operationId === 'undo-op-target').length, 1);
    assert.equal(operations.find(row => row.kind === 'commit' && row.operationId === 'undo-op-target').committedRevision, 3);
    assert.equal(readState(f.taskId).revision, 3);
  } finally { fs.rmSync(f.dirs.base, { recursive: true, force: true }); }
});

test('reconcile refuses an unfinished dispatch and refuses a prior compensate without its bound evidence', async () => {
  const running = await prepareRecoveryFixture({ finished: false });
  try {
    const result = await withCliTransport(running.transport, () => reconcileTask(running.taskId, { resolve: true, constraints }));
    assert.equal(result.ok, false);
    assert.equal(result.verdict, 'UNKNOWN');
    assert.equal(readState(running.taskId).status, 'RECOVERY_REQUIRED');
    assert.equal(readOperations(running.taskId).some(row => row.kind === 'commit' && row.operationId === 'undo-op-target'), false);
  } finally { fs.rmSync(running.dirs.base, { recursive: true, force: true }); }

  const missing = await prepareRecoveryFixture({ existingCompensation: true, invalidEvidence: true });
  try {
    await assert.rejects(withCliTransport(missing.transport,
      () => reconcileTask(missing.taskId, { resolve: true, constraints })), /已有保留后续补偿缺少一致证据/);
    assert.equal(readOperations(missing.taskId).filter(row => row.kind === 'compensate' && row.operationId === 'undo-op-target').length, 1);
    assert.equal(readOperations(missing.taskId).some(row => row.kind === 'commit' && row.operationId === 'undo-op-target'), false);
    assert.equal(readState(missing.taskId).status, 'RECOVERY_REQUIRED');
  } finally { fs.rmSync(missing.dirs.base, { recursive: true, force: true }); }
});
