/** Settle a proven loss of a bounded unsaved via suffix without replaying native writes. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError, actionRequestHash, sha256, stableStringify} from './protocol.mjs';
import {physicalHash, geometryHash, requireState, readOperations, unresolvedWrites, taskDirs,
  writeEvidence, appendOperation, writeState} from './task.mjs';
import {verifyCopperDelta} from './copper-proof.mjs';
import {withWriterLease, readSession, processAlive, sessionAlive, openWriterSession, closeWriterSession} from './session.mjs';
import {readBoardSession} from './observe.mjs';
import {readBoundNative} from './finishing.mjs';
import {completeColdAudit} from './cold-audit.mjs';
import {projectFileManifest, currentProjectFiles} from './project-manifest.mjs';
import {preserveProjectVersion} from './versions.mjs';

const contract = 'pcb-saved-checkpoint-settlement/v1';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const same = (a, b) => stableStringify(a) === stableStringify(b);
const exact = b => physicalHash(b, {nativePrecision: true});
const need = (ok, message) => {if (!ok) throw new ProtocolError('RECOVERY_REQUIRED', message);};
const full = b => b?.readIntegrity?.complete === true && ['components', 'lines', 'vias'].every(k => Array.isArray(b[k]))
  && !b.pours?.length && !b.solidFills?.length && !b.unsupportedCopper?.length;

function completed(taskId, prep, ops, readEvidence) {
  const dispatch = ops.filter(r => r.kind === 'dispatch' && r.operationId === prep.operationId);
  const done = readEvidence(prep.executionFinished);
  need(dispatch.length === 1 && dispatch[0].dispatchId === prep.dispatchId && typeof dispatch[0].sessionId === 'string'
    && done?.finished === true && done.ok === true && done.rolledBack === false
    && done.taskId === taskId && done.operationId === prep.operationId && done.requestHash === prep.requestHash
    && done.dispatchId === prep.dispatchId && path.basename(done.finishedPath || '') === prep.executionFinished,
  'Saved-checkpoint recovery requires the original bound, finished native receipt');
  return {done, sessionId: dispatch[0].sessionId};
}

function floatingSerializationOnly(before, actual) {
  const comparable = b => Object.fromEntries(['components','lines','vias','pours','solidFills','outline','copperLayers',
    'nativeGroundRules','nativeStackup','unsupportedCopper'].map(k => [k, b[k] ?? null]));
  const eq = (a,b) => {
    if (typeof a === 'number' && typeof b === 'number')
      return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Number.EPSILON * Math.max(1,Math.abs(a),Math.abs(b)) * 4;
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      const sort = xs => xs.every(x=>typeof x?.id==='string') ? [...xs].sort((x,y)=>x.id.localeCompare(y.id))
        : xs.every(x=>typeof x?.componentId==='string') ? [...xs].sort((x,y)=>x.componentId.localeCompare(y.componentId)) : xs;
      const aa=sort(a),bb=sort(b);return aa.every((x,i)=>eq(x,bb[i]));
    }
    const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&eq(a[k],b[k]));
  };
  return eq(comparable(before),comparable(actual));
}

/** Accept an exact saved board, 0..8 pure committed vias, then one finished path. */
export function buildSavedCheckpointSettlement({taskId, state, operations: ops, readEvidence, actual, constraints}) {
  need(state.status === 'RECOVERY_REQUIRED' && Number.isInteger(state.lastSavedRevision) && state.lastSavedRevision >= 0
    && Number.isInteger(state.revision) && state.revision >= state.lastSavedRevision
    && state.revision - state.lastSavedRevision <= 8 && full(actual), 'Unsupported saved-checkpoint recovery state');
  const pending = unresolvedWrites(ops);
  need(pending.length === 1 && pending[0].action === 'connect_path', 'Expected one unresolved additive path');
  const p = pending[0], image = readEvidence(p.beforeEvidence), request = image?.request;
  need(p.observedRevision === state.revision && request?.taskId === taskId && request.operationId === p.operationId
    && request.action === p.action && request.observedRevision === p.observedRevision
    && actionRequestHash(request) === p.requestHash && full(image.board)
    && physicalHash(image.board) === p.beforePhysicalHash && geometryHash(image.board) === state.geometryHash
    && same(image.constraints, constraints) && request.parameters?.segments?.length > 0
    && !(request.parameters.vias || []).length, 'Pending path identity, constraints or before-image differs');
  const pcb = constraints.pcb || constraints, net = request.parameters.net;
  need(typeof net === 'string' && net && net !== pcb.groundPour?.net && !(pcb.groundNets || []).includes(net)
    && request.parameters.segments.every(s => s.net === net), 'Recovery excludes ground and mixed-net paths');
  const suffix = ops.filter(r => r.kind === 'commit' && r.committedRevision > state.lastSavedRevision);
  need(suffix.length === state.revision - state.lastSavedRevision && suffix.length <= 8
    && (!suffix.length || ops.indexOf(suffix.at(-1)) < ops.indexOf(p))
    && !ops.slice(suffix.length ? ops.indexOf(suffix[0]) : ops.indexOf(p)).some(r => ['rollback', 'compensate'].includes(r.kind)),
  'Committed suffix is not contiguous or contains compensation');
  const checkpoint = readEvidence('save-' + String(state.lastSavedRevision).padStart(4, '0') + '.json');
  need(checkpoint?.ok === true && checkpoint.saveReturned === true && checkpoint.revision === state.lastSavedRevision
    && checkpoint.at === state.lastSavedAt && checkpoint.projectPath === state.bindings.projectPath
    && checkpoint.fileHashes?.length > 0, 'Missing exact saved checkpoint receipt');
  const missing = [], sessions = [], processIds = [p.pid];
  let baseline = suffix.length ? null : image.board;
  for (const [i, c] of suffix.entries()) {
    const prep = ops.slice(0, ops.indexOf(c)).filter(r => r.kind === 'prepare' && r.operationId === c.operationId).at(-1);
    const before = prep && readEvidence(prep.beforeEvidence);
    const nextPrep = i + 1 < suffix.length
      ? ops.slice(0, ops.indexOf(suffix[i + 1])).filter(r => r.kind === 'prepare' && r.operationId === suffix[i + 1].operationId).at(-1) : p;
    const after = nextPrep && readEvidence(nextPrep.beforeEvidence)?.board, result = readEvidence(c.evidence);
    need(prep && c.action === 'create_via' && prep.action === c.action && c.observedRevision === state.lastSavedRevision + i
      && prep.observedRevision === c.observedRevision && c.committedRevision === c.observedRevision + 1
      && ops.indexOf(c) < ops.indexOf(nextPrep) && before?.request?.taskId === taskId
      && before.request.operationId === c.operationId && before.request.action === c.action
      && before.request.observedRevision === c.observedRevision && prep.requestHash === c.requestHash
      && actionRequestHash(before.request) === c.requestHash && same(result?.request, before.request)
      && full(before.board) && full(after) && physicalHash(before.board) === prep.beforePhysicalHash
      && physicalHash(after) === c.afterPhysicalHash && result.beforeHash === geometryHash(before.board)
      && result.afterHash === geometryHash(after) && same(before.constraints, constraints)
      && c.diff?.undoSafe === true && c.diff.mergedExistingCopper === false && result.verify?.ok === true
      && result.act?.ok === true && !result.act.modified?.length && !result.act.removedLineIds?.length
      && !result.act.removedViaIds?.length, 'Missing or altered committed standalone-via transaction');
    const {done, sessionId} = completed(taskId, prep, ops, readEvidence);
    const delta = verifyCopperDelta(before.board, after, before.request), created = result.act.created;
    need(delta.ok && delta.undoSafe === true && !delta.mergedExistingCopper && delta.createdLineIds.length === 0
      && delta.createdViaIds.length === 1 && same(delta.createdViaIds, c.diff.createdViaIds)
      && !(c.diff.createdLineIds || []).length && created?.length === 1 && created[0].kind === 'via'
      && created[0].id === delta.createdViaIds[0] && same(created, done.created), 'Standalone via copper delta or creation inventory differs');
    const via = after.vias.find(v => v.id === created[0].id), expected = before.request.parameters;
    need(via && via.net === net && expected.net === net && via.locked !== true
      && ['x', 'y', 'diameterMil', 'holeMil'].every(k => Number.isFinite(via[k]) && via[k] === expected[k])
      && !actual.vias.some(v => v.id === via.id), 'Missing via does not exactly match its original request');
    baseline ||= before.board;
    missing.push({operationId: c.operationId, requestHash: c.requestHash, committedRevision: c.committedRevision, via});
    sessions.push(sessionId); processIds.push(prep.pid);
  }
  const terminal = completed(taskId, p, ops, readEvidence), failed = readEvidence('act-' + p.operationId + '.json');
  need(same(failed?.request, request) && full(failed.afterBoard) && failed.act?.ok === true
    && same(failed.act.created, terminal.done.created) && failed.verify?.ok === false,
  'Pending failed path lacks its complete original execution evidence');
  sessions.push(terminal.sessionId);
  if (!suffix.length) {
    const last=ops.filter(r=>r.kind==='commit').at(-1);
    need(last?.committedRevision===state.revision&&last.afterPhysicalHash===p.beforePhysicalHash
      &&floatingSerializationOnly(image.board,actual), 'Zero-suffix recovery requires the saved latest commit and only machine floating-point serialization differences');
  }
  const ids = missing.map(m => m.via.id), projected = {...image.board, vias: image.board.vias.filter(v => !ids.includes(v.id))};
  need(new Set(ids).size === ids.length && exact(projected) === exact(baseline) && exact(actual) === exact(baseline)
    && !failed.act.created.some(o => actual.lines.some(l => l.id === o.id) || actual.vias.some(v => v.id === o.id)),
  'Actual complete board is not the exact saved checkpoint minus only the proven lost suffix');
  need(checkpoint.counts.components === actual.components.length && checkpoint.counts.lines === actual.lines.length
    && checkpoint.counts.vias === actual.vias.length && checkpoint.counts.pours === 0, 'Saved checkpoint counts differ');
  const body = {schema: contract, taskId, revision: state.revision, settlementRevision: state.revision + 1,
    checkpointRevision: state.lastSavedRevision, operationId: p.operationId, requestHash: p.requestHash,
    ...(suffix.length?{}:{serializationOnly:true}),
    constraintsSha256: state.bindings.constraintsSha256, actualPhysicalHash: exact(actual),
    missing, sessionIds: [...new Set(sessions)], processIds: [...new Set(processIds)], checkpointFiles: checkpoint.fileHashes};
  return {...body, planHash: sha256(stableStringify(body))};
}

export function validateSavedCheckpointAuthorization(request, plan) {
  const keys = ['schema', 'scope', 'approved', 'approvedBy', 'source', 'taskId', 'revision', 'operationId', 'requestHash',
    'actualPhysicalHash', 'checkpointRevision', 'constraintsSha256', 'planHash'];
  need(request && keys.every(k => Object.hasOwn(request, k)) && Object.keys(request).every(k => keys.includes(k))
    && request.schema === 'pcb-saved-checkpoint-recovery/v1' && request.scope === 'settle-lost-unsaved-vias-only'
    && request.approved === true && ['user', 'agent-under-user-delegation'].includes(request.approvedBy)
    && typeof request.source === 'string' && request.source.trim()
    && keys.slice(5).every(k => request[k] === plan[k]), 'Saved-checkpoint authorization is absent, stale or outside its exact scope');
  return true;
}

/** The terminal journal row is atomic; a crash before state update can replay only this proof. */
export function savedCheckpointState(state, operations, event, evidence) {
  need(event.kind === 'reject' && event.verdict === 'NOT_PERSISTED_SAVED_CHECKPOINT' && evidence?.plan?.schema === contract
    && event.evidenceSha256 === sha256(stableStringify(evidence)) && event.operationId === evidence.plan.operationId
    && event.requestHash === evidence.plan.requestHash && event.settlementRevision === evidence.plan.settlementRevision
    && [evidence.plan.revision, event.settlementRevision].includes(state.revision)
    && same(event.lostViaIds, evidence.plan.missing.map(m => m.via.id))
    && exact(evidence.board) === evidence.plan.actualPhysicalHash, 'Saved-checkpoint settlement journal or revision differs');
  const {planHash, ...body} = evidence.plan;
  need(planHash === sha256(stableStringify(body)), 'Saved-checkpoint plan hash differs');
  const accepted = operations.filter(r => r.kind === 'commit').length, rejected = operations.filter(r => r.kind === 'reject').length,
    deduplicated = operations.filter(r => r.kind === 'deduplicated').length;
  return {...state, revision: event.settlementRevision, status: 'READY', geometryHash: geometryHash(evidence.board),
    lastOperationId: event.operationId, counts: {...state.counts, accepted, rejected, deduplicated, actions: accepted + rejected + deduplicated},
    savedCheckpointRecovery: {evidence: event.evidence, evidenceSha256: event.evidenceSha256, revision: event.settlementRevision,
      nativeCheckpointRevision: evidence.plan.checkpointRevision, lostViaIds: evidence.plan.missing.map(m => m.via.id),
      nativeGeometryWritten: false}, progress: {...state.progress, consecutiveRejects: 0}};
}

export async function settleSavedCheckpoint({taskId, paths, constraints, request}) {
  return withWriterLease(taskId, async () => {
    const state = requireState(taskId), dirs = taskDirs(taskId), ops = readOperations(taskId);
    const bound = name => {
      need(typeof name === 'string' && path.basename(name) === name, 'Recovery evidence path must be task-local');
      return read(path.join(dirs.evidenceDir, name));
    };
    const prior = ops.findLast(r => r.kind === 'reject' && r.verdict === 'NOT_PERSISTED_SAVED_CHECKPOINT'
      && (request ? r.operationId === request.operationId : r.settlementRevision > state.revision));
    const replay = prior && bound(prior.evidence);
    if (prior && state.revision >= prior.settlementRevision) return {ok: true, status: 'DEDUPLICATED', revision: state.revision,
      evidence: prior.evidence, nativeGeometryWritten: false, pcbVerified: false};
    need(readSession(taskId)?.closedAt && readSession(taskId).closedOk === true, 'Close the recovery writer before saved-checkpoint settlement');
    need(sha256(fs.readFileSync(paths.constraints)) === state.bindings.constraintsSha256
      && sha256(fs.readFileSync(paths.netlist)) === state.bindings.netlistSha256, 'Current netlist or constraints changed');
    const origin = replay?.originState || state, prefix = replay ? ops.slice(0, ops.indexOf(prior)) : ops;
    const files = projectFileManifest(state.bindings.projectPath), previousSessionId = readSession(taskId)?.sessionId;
    let plan, authorization = request || replay?.request;
    const cold = await completeColdAudit({
      open: () => openWriterSession(taskId, state.bindings.projectPath, {headless: false}),
      recoverOpenedSession: () => readSession(taskId), previousSessionId, close: () => closeWriterSession(taskId),
      audit: async ({sessionId}) => {
        const actual = await readBoardSession(sessionId, {includeDrc: false});
        need(actual.ok && full(actual.board), 'Saved-checkpoint cold read is incomplete');
        readBoundNative(taskId, actual.board);
        plan = buildSavedCheckpointSettlement({taskId, state: origin, operations: prefix, readEvidence: bound, actual: actual.board, constraints});
        validateSavedCheckpointAuthorization(authorization, plan);
        currentProjectFiles(state.bindings.projectPath, plan.checkpointFiles);
        for (const pid of plan.processIds) need(!processAlive(pid), 'Original execution process is still alive');
        for (const old of plan.sessionIds) {
          const alive = await sessionAlive(old);
          need(!alive.ok && ['CLOSED_FLAG', 'NOT_LISTED'].includes(alive.reason), 'Original write session is not confirmed stopped');
        }
        if (replay) need(same(plan, replay.plan) && exact(replay.board) === exact(actual.board), 'Journaled settlement proof changed');
        return {ok: true, board: actual.board};
      },
      hashFiles: () => currentProjectFiles(state.bindings.projectPath, files),
    });
    need(cold.ok && cold.coldSessionClose?.ok === true, 'Saved-checkpoint cold audit or closure failed: ' + JSON.stringify(cold));
    let event = prior, evidence = replay;
    if (!event) {
      const archive = preserveProjectVersion(taskId, state, {kind: 'failure'});
      evidence = {schema: contract, at: new Date().toISOString(), originState: state, request: authorization, plan,
        board: cold.board, coldSessionClose: cold.coldSessionClose, files: cold.deliveryFiles, archive,
        nativeGeometryWritten: false, pcbVerified: false};
      const name = 'saved-checkpoint-settlement-' + Date.now() + '.json';
      writeEvidence(taskId, name, evidence);
      event = {kind: 'reject', at: evidence.at, operationId: plan.operationId, requestHash: plan.requestHash, action: 'connect_path',
        code: 'READBACK_MISMATCH', recovered: true, verdict: 'NOT_PERSISTED_SAVED_CHECKPOINT',
        settlementRevision: plan.settlementRevision, lostViaIds: plan.missing.map(m => m.via.id),
        evidence: name, evidenceSha256: sha256(stableStringify(evidence))};
      appendOperation(taskId, event);
    }
    const next = savedCheckpointState(state, readOperations(taskId), event, evidence);
    writeState(taskId, next);
    return {ok: true, status: 'SAVED_CHECKPOINT_SETTLED', revision: next.revision, checkpointRevision: plan.checkpointRevision,
      lostViaIds: event.lostViaIds, evidence: event.evidence, archive: evidence.archive.projectPath,
      nativeGeometryWritten: false, pcbVerified: false,
      message: 'Exact saved checkpoint cold-verified; lost via suffix and failed path retained in history, not replayed. Replan with new operation IDs.'};
  }, {takeover: true});
}
