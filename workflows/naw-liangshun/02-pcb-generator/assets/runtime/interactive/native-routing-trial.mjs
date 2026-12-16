import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { copyAndIsolate, resolveProjectSource, readExternalNetlist, compareNetlists } from '../../../scripts/from-project.mjs';
import { bindRequiredNetRoles } from '../scripts/pcb-required-quality.mjs';
import { cli, closeSession, invokeFileArgs } from '../workflow/lib/lceda.mjs';
import { layoutDrcEvidence } from '../workflow/lib/quality.mjs';
import { assertGeometryBudget } from './budget.mjs';
import { completeColdAudit, confirmedSessionClose } from './cold-audit.mjs';
import { selectNativeFile, readNativeBoardFile, readNativeLayoutFile } from './finishing.mjs';
import { netConnectivity } from './geometry.mjs';
import { projectCircuit } from './layout.mjs';
import { readBoardSession } from './observe.mjs';
import { projectFileManifest, currentProjectFiles } from './project-manifest.mjs';
import { ProtocolError, sha256, stableStringify, validateTaskFile } from './protocol.mjs';
import { withWriterLease, waitForProjectReady, sessionAlive } from './session.mjs';
import { sourceDigest } from './source-digest.mjs';
import { routingPermission } from './stages.mjs';
import { appendOperation, assertNoPendingWrites, assertWritable, geometryHash, physicalHash, readOperations, requireState, taskDirs, writeJson } from './task.mjs';

const ACTION = 'native-routing-trial';
const JOB_NOT_RUN = ['GROUND_POUR', 'TEARDROPS', 'MANUFACTURING'];
const need = (condition, code, message, detail) => { if (!condition) throw new ProtocolError(code, message, detail); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hashFile = file => sha256(fs.readFileSync(file));
const equal = (a, b) => stableStringify(a) === stableStringify(b);
const now = () => new Date().toISOString();

export function assertTrialScope({ props, job }) {
  need(props.existingPrimitiveMode === 'keep' && [0, 1, undefined].includes(props.optimization)
    && props.engineConfig === undefined && [0, undefined].includes(props.cornerStyle)
    && props.ignoreNets === undefined && Array.isArray(props.RoutingNets) && props.RoutingNets.length >= 1
    && props.RoutingNets.length <= 8 && Array.isArray(props.layers) && props.layers.length > 0
    && job.cancelOnTimeout === true, 'TRIAL_SCOPE_UNSUPPORTED',
  'Trial requires classic 45-degree keep mode, 1-8 exact nets, explicit layers and cancellation on timeout');
}

export function assertTrialApproval({ taskId, state, request, operationId, requestSha256, approval, decision, budget }) {
  const r = state.workflow?.currentReview, a = state.workflow?.routingApproval;
  const planned = { operationId, requestSha256, observedRevision: state.revision, geometryHash: state.geometryHash, pcbUuid: request.pcbUuid };
  need(state.workflow?.stage === 'ROUTING' && a?.approved === true && a.approvedBy === 'user' && a.trialOnly === true
    && r?.schema === 'pcb-layout-review/v1' && a.reviewId === r.reviewId && r.revision === state.revision
    && r.coldOpenConsistent === true && r.coldProof?.postCloseNativeBound === true
    && r.layout?.status === 'PASS' && r.project?.status === 'PASS' && r.nativeDrcGate?.ok === true
    && !r.containsExistingCopper && !r.diagnosticAcceptance && !r.diagnosticThicknessAcceptance
    && r.workingProjectPath === state.bindings.projectPath, 'TRIAL_REVIEW_REQUIRED',
  'Trial requires a current strict copper-free layout review and explicit user routing approval');
  need(!!request.pcbUuid && !!a.decisionFile && approval?.decisionFile === a.decisionFile && approval?.decisionSha256 === a.decisionSha256
    && decision?.approved === true && decision.approvedBy === 'user' && decision.reviewId === r.reviewId
    && Array.isArray(decision.scope) && decision.scope.includes(ACTION)
    && decision.source === a.source && decision.source === request.authorization.instruction
    && approval.source === decision.source && equal(approval.budget, decision.budget)
    && Array.isArray(decision.plannedActions) && decision.plannedActions.some(item => equal(item, planned)),
  'TRIAL_APPROVAL_MISMATCH', 'Approval must bind this exact trial request, board, revision and operation');
  need(budget.enforced === true && budget.canDispatch === true && Date.parse(budget.deadline) - Date.now() > request.job.timeoutMs,
    'BUDGET_EXHAUSTED', 'The current routing budget cannot cover this job', { taskId, budget });
  return r;
}

export function trialNetPolicy(raw, circuit, props) {
  const bound = bindRequiredNetRoles(raw, circuit);
  need(bound.ok && bound.contract.ok, 'TRIAL_NETWORK_UNBOUND', 'Cannot bind project electrical constraints to PCB pad membership');
  const pcb = circuit.pcb;
  const protectedNames = new Set([
    ...(pcb.differentialPairs ?? []).flatMap(p => [p.positive ?? p.positiveNet, p.negative ?? p.negativeNet]),
    ...(pcb.differentialNets ?? []).flat(),
    ...(pcb.equalLengthGroups ?? []).flatMap(g => (g.paths ?? []).flatMap(p => [p.net, ...(p.segments ?? []).map(s => s.net)])),
    ...(pcb.signalNeckExceptions ?? []).map(p => p.net),
  ]);
  const policy = Object.create(null);
  for (const net of props.RoutingNets) {
    const source = Object.keys(bound.mapping).find(name => bound.mapping[name] === net);
    const terminals = new Set(raw.pads.filter(p => p.net === net).map(p => `${p.ref}.${p.num}`));
    need(source && terminals.size >= 2 && bound.contract.roles[source]?.role === 'signal' && !protectedNames.has(source),
      'TRIAL_NETWORK_UNSUPPORTED', 'Trial needs a normal multi-terminal signal net: ' + net);
    policy[net] = bound.contract.routeWidths[net];
  }
  need(props.layers.every(layer => raw.copperLayers.includes(layer)), 'TRIAL_LAYER_UNAVAILABLE', 'Requested copper layer is not present in the saved PCB');
  return policy;
}

export function trialCopperDelta(before, after, props, widths) {
  const docs = raw => new Map(raw.docs.map(d => [`${d.docType}:${d.meta.uuid}`, d]));
  const initial = docs(before), final = docs(after), created = { lines: [], vias: [] };
  const records = doc => new Map(doc.recs.map(r => [JSON.stringify([r.type, r.id]), r]));
  const protectedRecord = r => ({ type: r.type, id: r.id, body: r.body });
  need(initial.size === before.docs.length && final.size === after.docs.length && initial.size === final.size
    && [...initial.keys()].every(key => final.has(key)), 'READBACK_MISMATCH', 'Trial changed the native document inventory');
  const allowed = new Set(props.RoutingNets);
  for (const [key, doc] of initial) {
    const old = records(doc), actual = records(final.get(key));
    for (const [id, row] of old) {
      const next = actual.get(id);
      need(next && equal(protectedRecord(row), protectedRecord(next)), 'READBACK_MISMATCH', 'Trial changed an existing native object', { id });
    }
    for (const [id, row] of actual) {
      if (old.has(id)) continue;
      const { type, body } = row;
      need(doc.docType === 'PCB' && (type === 'LINE' || type === 'VIA') && allowed.has(body.netName)
        && (type !== 'LINE' || props.layers.includes(body.layerId) && after.lines.some(line => line.id === row.id))
        && (type !== 'VIA' || after.vias.some(via => via.id === row.id)),
      'READBACK_MISMATCH', 'Trial generated copper or records outside its request', { id });
      created[type === 'LINE' ? 'lines' : 'vias'].push(row.id);
    }
  }
  const widthViolations = after.lines.filter(line => created.lines.includes(line.id) && line.w + 1e-6 < widths[line.net])
    .map(({ id, net, w }) => ({ id, net, widthMil: w, expectedMil: widths[net] }));
  return { created, widthViolations };
}

function boundTask(file, task, state, projectPath) {
  const resolve = value => path.resolve(path.dirname(file), value);
  const source = fs.realpathSync(resolve(task.source)), supplied = fs.realpathSync(projectPath);
  const target = fs.realpathSync(state.bindings.targetDir), index = fs.realpathSync(state.bindings.projectPath);
  const sourceDir = fs.statSync(source).isDirectory() ? source : path.dirname(source);
  const rel = path.relative(sourceDir, target);
  need((supplied === target || supplied === index) && path.dirname(index) === target
    && (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)),
  'TRIAL_PROJECT_MISMATCH', 'Only the registered isolated task project can be the trial baseline');
  const netlist = task.netlist && resolve(task.netlist), constraints = task.constraints && resolve(task.constraints);
  need(netlist && constraints && hashFile(netlist) === state.bindings.netlistSha256
    && hashFile(constraints) === state.bindings.constraintsSha256 && sourceDigest(sourceDir) === state.bindings.sourceHash,
  'STALE_STATE', 'Source, independent netlist or constraint hashes differ from the task');
  return { index, target, netlist, constraints: readJson(constraints) };
}

const hasCopper = b => b.lines.length || b.vias.some(v => !v.footprintVia) || b.pours.length || b.solidFills?.length;
const countNets = board => {
  const nets = new Map();
  for (const c of board.components) for (const p of c.pads) if (p.net) {
    if (!nets.has(p.net)) nets.set(p.net, new Set());
    nets.get(p.net).add(`${c.ref}.${p.padNumber}`);
  }
  return [...nets].map(([name, pins]) => ({ name, pins: [...pins] }));
};
const detail = error => ({ code: error.code ?? 'TRIAL_FAILED', message: String(error.message ?? error), detail: error.detail });

function registeredTask(file) {
  need(typeof file === 'string', 'TRIAL_TASK_REQUIRED', 'Use --task with the registered task file');
  file = path.resolve(file);
  const task = validateTaskFile(readJson(file));
  const dirs = taskDirs(task.taskId), { _sourceTaskFile, ...snapshot } = readJson(dirs.taskFile);
  need(typeof _sourceTaskFile === 'string' && path.resolve(_sourceTaskFile) === file && equal(task, snapshot),
    'STALE_STATE', 'Task file is not the registered task declaration');
  return { task, dirs, file };
}

async function openTrialSession(index) {
  const result = await cli(['open', '--path', index, '--headless', 'true'], { timeout: 90000, label: 'native-routing-trial/open' });
  const sessionId = result.value?.sessionId;
  return { ok: result.ok && !!sessionId, sessionId, result };
}

async function closeTrialSession(sessionId) {
  const result = await closeSession(sessionId, { timeout: 120000 });
  return { ok: result.ok === true, closed: result.ok === true, sessionId, raw: result.value ?? result.error };
}

export async function runNativeRoutingTrial({ taskFile, operationId, request, plan }) {
  assertTrialScope(request);
  need(typeof taskFile === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(operationId ?? ''),
    'TRIAL_TASK_REQUIRED', 'Use --task and a unique --operation for any native write');
  const { task, dirs, file } = registeredTask(taskFile), taskId = task.taskId;
  return withWriterLease(taskId, async () => {
    const state = requireState(taskId), ops = readOperations(taskId);
    assertWritable(taskId, state);
    assertNoPendingWrites(taskId);
    need(!ops.some(row => row.operationId === operationId), 'OPERATION_CONFLICT', 'Operation already recorded; inspect evidence, never re-dispatch');
    const pendingTrial = ops.find(row => row.kind === 'native-trial-open' && !ops.some(end => end.kind === 'native-trial-closed'
      && end.operationId === row.operationId));
    need(!pendingTrial, 'RECOVERY_REQUIRED', 'An isolated trial session is not confirmed closed; inspect its retained evidence', pendingTrial);
    const bound = boundTask(file, task, state, plan.projectPath), budget = assertGeometryBudget(taskId);
    const approval = fs.existsSync(dirs.approvalFile) ? readJson(dirs.approvalFile) : null;
    const decisionFile = state.workflow?.routingApproval?.decisionFile;
    const decision = decisionFile && fs.existsSync(decisionFile) && hashFile(decisionFile) === state.workflow.routingApproval.decisionSha256
      ? readJson(decisionFile) : null;
    const review = assertTrialApproval({ taskId, state, request, operationId, requestSha256: plan.requestSha256, approval, decision, budget });
    need(review.deliveryFiles?.length && review.deliveryFiles.every(f => fs.existsSync(f.path) && hashFile(f.path) === f.sha256),
      'STALE_STATE', 'The working project no longer matches its closed layout review');
    const parentFiles = projectFileManifest(bound.index);
    const reviewed = readJson(review.coordinatesPath).board;
    const parentPcb = Object.values(resolveProjectSource(bound.index).manifest.profile.pcbs ?? {});
    need(parentPcb.length === 1 && request.pcbUuid === parentPcb[0].uuid && reviewed?.project?.pcbUuid === request.pcbUuid
      && geometryHash(reviewed) === state.geometryHash && reviewed.readIntegrity?.complete === true && !hasCopper(reviewed)
      && routingPermission(state, reviewed, bound.constraints, { allowTrialOnly: true }).allowed,
    'TRIAL_REVIEW_REQUIRED', 'Approved PCB identity, geometry or routing permission is not current');
    const parentNative = selectNativeFile(path.join(bound.target, 'pcb'), request.pcbUuid);
    need(hashFile(parentNative) === review.coldProof.postCloseNativeSha256, 'STALE_STATE', 'Active PCB bytes differ from closed layout review');
    const parentRaw = readNativeLayoutFile(parentNative, reviewed).raw;
    const props = { ...request.props, optimization: request.props.optimization ?? 1, cornerStyle: 0 };
    const widths = trialNetPolicy(parentRaw, projectCircuit(taskId, bound.constraints), props);
    const external = readExternalNetlist(bound.netlist);
    need(external.sha256 === state.bindings.netlistSha256 && compareNetlists(countNets(reviewed), external.nets).ok,
      'TRIAL_NETWORK_UNBOUND', 'The reviewed PCB pin groups must match the bound independent netlist');

    const runId = crypto.randomUUID(), name = `native-trial-${runId.slice(0, 12)}`;
    const dir = path.join(dirs.evidenceDir, name), index = path.join(dir, `${name}.eprj3`);
    const evidence = path.join(dirs.evidenceDir, `${name}.json`), argsFile = path.join(dirs.evidenceDir, `${name}-args.json`);
    const result = { schema: 'pcb-native-routing-trial/v1', taskId, operationId, runId, reviewId: review.reviewId, revision: state.revision,
      plan, decisionSha256: approval.decisionSha256, props, parentFiles, projectPath: index, at: now(), dispatched: false, notRun: JOB_NOT_RUN };
    copyAndIsolate(bound.target, dir, name);
    const copiedPcb = Object.values(resolveProjectSource(index).manifest.profile.pcbs ?? {});
    need(copiedPcb.length === 1 && copiedPcb[0].uuid !== request.pcbUuid, 'TRIAL_PROJECT_MISMATCH', 'Trial PCB UUID isolation failed');
    const pcbUuid = copiedPcb[0].uuid, native = selectNativeFile(path.join(dir, 'pcb'), pcbUuid);
    result.beforeFiles = projectFileManifest(index);
    writeJson(evidence, result);
    const row = (kind, extra = {}) => appendOperation(taskId, { kind, action: ACTION, operationId,
      requestHash: plan.requestSha256, dispatchId: runId, at: now(), evidence, ...extra });

    let opened, closed, before, beforeRaw, afterLive;
    row('native-trial-open', { projectPath: index });
    try {
      opened = await openTrialSession(index);
      result.writerOpen = opened;
      writeJson(evidence, result);
      need(opened.ok, 'RECOVERY_REQUIRED', 'Could not establish the isolated trial writer');
      const ready = await waitForProjectReady(opened.sessionId);
      need(ready.ok && ready.pcbUuid === pcbUuid, 'TRIAL_PROJECT_MISMATCH', 'Isolated trial PCB did not become ready');
      const read = await readBoardSession(opened.sessionId);
      before = read.board;
      need(read.ok && before.project?.pcbUuid === pcbUuid && before.readIntegrity?.complete === true && !hasCopper(before),
        'READBACK_MISMATCH', 'Trial must load a complete copper-free baseline');
      beforeRaw = readNativeLayoutFile(native, before).raw;
      need(physicalHash(before, { nativePrecision: true, canonicalAngles: true }) === physicalHash(reviewed, { nativePrecision: true, canonicalAngles: true }),
        'READBACK_MISMATCH', 'Isolated baseline differs from the approved physical layout');
      currentProjectFiles(index, result.beforeFiles);
      currentProjectFiles(bound.index, parentFiles);
      writeJson(argsFile, { schema: request.schema, pcbUuid, props, job: request.job, deadline: Date.parse(budget.deadline) });
      const liveBudget = assertGeometryBudget(taskId);
      need(liveBudget.deadline === budget.deadline && Date.parse(liveBudget.deadline) - Date.now() > request.job.timeoutMs,
        'BUDGET_EXHAUSTED', 'Trial budget expired during preparation');
      need(hashFile(plan.sandboxScript) === plan.sandboxSha256 && hashFile(decisionFile) === approval.decisionSha256,
        'STALE_STATE', 'Sandbox or authorization changed during trial preparation');
      row('geometry-dispatch', { sessionId: opened.sessionId, projectPath: index });
      result.dispatched = true;
      result.invocation = await invokeFileArgs(opened.sessionId, plan.sandboxScript,
        { argsFile, timeoutMs: request.job.timeoutMs + 120000 });
      const value = result.invocation.value;
      need(result.invocation.ok && value?.ok && value.saveApiResult === true && value.finalStatus?.state === 'completed'
        && value.project?.pcbUuid === pcbUuid, 'TRIAL_JOB_NOT_CONFIRMED', value?.error ?? 'Job or save was not confirmed');
      const after = await readBoardSession(opened.sessionId);
      need(after.ok && after.board.readIntegrity?.complete === true && after.board.project?.pcbUuid === pcbUuid,
        'READBACK_MISMATCH', 'Trial live post-save reading failed');
      afterLive = after.board;
    } catch (error) { result.failure = detail(error); }
    finally {
      if (opened?.sessionId) {
        try { closed = await closeTrialSession(opened.sessionId); }
        catch (error) { closed = { ok: false, ...detail(error) }; }
      }
      result.writerClose = closed;
      writeJson(evidence, result);
    }

    const writerClosed = !!opened?.sessionId && confirmedSessionClose(closed, opened.sessionId);
    if (writerClosed && afterLive) {
      let coldOpened;
      result.cold = await completeColdAudit({ previousSessionId: opened.sessionId,
        open: async () => {
          coldOpened = await openTrialSession(index);
          result.coldOpen = coldOpened;
          writeJson(evidence, result);
          return coldOpened;
        },
        recoverOpenedSession: () => coldOpened,
        close: s => closeTrialSession(s.sessionId),
        hashFiles: () => currentProjectFiles(index, result.coldFilesBeforeClose),
        audit: async s => {
          const ready = await waitForProjectReady(s.sessionId);
          need(ready.ok && ready.pcbUuid === pcbUuid, 'READBACK_MISMATCH', 'Cold trial loaded the wrong PCB');
          const read = await readBoardSession(s.sessionId, { includeDrc: true });
          need(read.ok && read.board.readIntegrity?.complete === true && read.board.project?.pcbUuid === pcbUuid
            && physicalHash(read.board) === physicalHash(afterLive), 'READBACK_MISMATCH', 'Cold trial differs from live post-save readback');
          result.coldFilesBeforeClose = projectFileManifest(index);
          const raw = readNativeBoardFile(native, read.board).raw;
          const delta = trialCopperDelta(beforeRaw, raw, props, widths);
          const connectivity = props.RoutingNets.map(net => {
            const { connected, groupCount, padCount, segmentCount, viaCount } = netConnectivity(read.board, net);
            return { net, connected, groupCount, padCount, segmentCount, viaCount };
          });
          return { ok: true, delta, connectivity, drc: layoutDrcEvidence(read.board), drcDetails: read.board.drc,
            independentNetlist: compareNetlists(countNets(read.board), external.nets) };
        },
      });
      if (!coldOpened?.sessionId || !confirmedSessionClose(result.cold?.coldSessionClose, coldOpened.sessionId))
        result.failure = detail(new ProtocolError('RECOVERY_REQUIRED', 'Cold trial session was not confirmed closed'));
    }
    if (!writerClosed) result.failure = detail(new ProtocolError('RECOVERY_REQUIRED', 'Trial writer was not confirmed closed'));
    if (writerClosed && (!result.coldOpen || (result.coldOpen.sessionId
      && confirmedSessionClose(result.cold?.coldSessionClose, result.coldOpen.sessionId)))) {
      row('native-trial-closed', { sessionId: opened.sessionId });
    }
    try {
      if (writerClosed) result.afterFiles = projectFileManifest(index);
      currentProjectFiles(bound.index, parentFiles);
    } catch (error) { result.failure = detail(error); }
    const c = result.cold;
    const ok = !result.failure && c?.ok === true && c.drc.ok && c.independentNetlist.ok
      && c.delta.widthViolations.length === 0 && c.connectivity.every(net => net.connected);
    result.conclusion = ok ? 'ISOLATED_TRIAL_READBACK / NOT_VERIFIED' : 'TRIAL_FAILED_OR_NOT_VERIFIED';
    writeJson(evidence, result);
    row('native-trial-result', { conclusion: result.conclusion, dispatched: result.dispatched });
    return { ok, taskId, operationId, revision: state.revision, projectPath: index, evidence, dispatched: result.dispatched,
      conclusion: result.conclusion, job: result.invocation?.value?.finalStatus, failure: result.failure ?? (c?.ok === false ? c : undefined),
      connectivity: c?.connectivity, drc: c?.drc, widthViolations: c?.delta?.widthViolations, notRun: JOB_NOT_RUN };
  });
}

export async function reconcileNativeRoutingTrial(taskFile, operationId) {
  const { task, dirs } = registeredTask(taskFile), taskId = task.taskId;
  return withWriterLease(taskId, async () => {
    const ops = readOperations(taskId), opened = ops.find(row => row.kind === 'native-trial-open' && row.operationId === operationId);
    need(opened, 'TARGET_NOT_FOUND', 'No native trial with this operation ID');
    if (ops.some(row => row.kind === 'native-trial-closed' && row.operationId === operationId))
      return { ok: true, status: 'TRIAL_CLOSED', evidence: opened.evidence, operationId };
    const evidence = readJson(opened.evidence);
    need(path.dirname(opened.evidence) === dirs.evidenceDir && evidence.taskId === taskId && evidence.operationId === operationId
      && evidence.runId === opened.dispatchId && evidence.projectPath === opened.projectPath,
    'RECOVERY_REQUIRED', 'Trial journal and evidence do not match');
    const known = [evidence.writerOpen, evidence.coldOpen].filter(Boolean);
    need(known.length > 0 && known.every(s => s.sessionId), 'RECOVERY_REQUIRED',
      'Trial session identity is missing. Confirm the isolated session has stopped before further trials', { evidence: opened.evidence });
    const sessions = [];
    for (const s of known) {
      const alive = await sessionAlive(s.sessionId);
      sessions.push({ sessionId: s.sessionId, alive });
    }
    const file = path.join(dirs.evidenceDir, `native-trial-reconcile-${crypto.randomUUID()}.json`);
    writeJson(file, { at: now(), taskId, operationId, trialEvidence: opened.evidence, sessions,
      geometryStatus: 'NOT_VERIFIED', reDispatched: false });
    const confirmed = sessions.every(s => s.alive.reason === 'CLOSED_FLAG'
      || confirmedSessionClose(evidence.writerClose, s.sessionId)
      || confirmedSessionClose(evidence.cold?.coldSessionClose, s.sessionId));
    if (!confirmed) return { ok: false, code: 'RECOVERY_REQUIRED', operationId, evidence: file, sessions };
    appendOperation(taskId, { kind: 'native-trial-closed', action: ACTION, operationId, dispatchId: opened.dispatchId, at: now(), evidence: file });
    return { ok: true, status: 'TRIAL_CLOSED', geometryStatus: 'NOT_VERIFIED', operationId, evidence: file };
  });
}
