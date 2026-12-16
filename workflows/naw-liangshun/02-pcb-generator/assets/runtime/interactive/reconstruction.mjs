/** Explicit failure-preserving reconstruction; the parent write remains unresolved. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError, sha256, stableStringify, validateTaskFile} from './protocol.mjs';
import {taskDirs, requireState, readOperations, unresolvedWrites, ensureTaskDirs, writeJson,
  writeState, appendOperation, geometryHash, physicalHash} from './task.mjs';
import {withWriterLease, readSession, openWriterSession, closeWriterSession} from './session.mjs';
import {auditFrozenVersion, auditNativeEvolution} from './source-evolution.mjs';
import {projectFiles, preserveProjectVersion, refreshProjectVersionManifest} from './versions.mjs';
import {projectFileManifest, currentProjectFiles} from './project-manifest.mjs';
import {copyAndIsolate, resolveProjectSource} from '../../../scripts/from-project.mjs';
import {isolateProjectDocuments} from '../scripts/p2-lib.mjs';
import {nativePcbGeometry, nativeRecords} from '../scripts/pcb-native-geometry.mjs';
import {sourceDigest} from './source-digest.mjs';
import {readBoundNative, selectNativeFile, nativeMatchesBoard} from './finishing.mjs';
import {verifyFootprintRevisionProvenance} from './footprint-revision.mjs';
import {readBoard} from './observe.mjs';
import {initialWorkflow, layoutFingerprint, assertAuthoringLayoutComplete} from './stages.mjs';
import {bindNativeLayoutOutline, layoutCircuitForState, verifyNativePlacementGeometry, verifyProjectNative} from './layout.mjs';
import {verifyFinalNetlists} from './final-netlist.mjs';
import {completeColdAudit, confirmedSessionClose} from './cold-audit.mjs';
import {layoutDrcEvidence} from '../workflow/lib/quality.mjs';
import {invokeFile} from '../workflow/lib/lceda.mjs';

const need = (condition, message) => {
  if (!condition) throw new ProtocolError('RECOVERY_REQUIRED', message);
};
const hash = file => sha256(fs.readFileSync(file));
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const same = (a, b) => stableStringify(a) === stableStringify(b);
const bound = file => ({path: path.resolve(file), sha256: hash(file)});
const unique = (values, label) => { need(values.length === 1, label + ' must be unique'); return values[0]; };
function readBound(binding) {
  need(binding && typeof binding.path === 'string' && path.isAbsolute(binding.path)
    && /^[a-f0-9]{64}$/.test(binding.sha256 || '') && hash(binding.path) === binding.sha256,
  'Reconstruction evidence hash differs');
  return json(binding.path);
}

/** Revalidate facts rather than accepting the success flags in old audit reports. */
export function prepareReconstruction({task, taskFile, paths, constraints, plan}) {
  const id = task.taskId, dirs = taskDirs(id), state = requireState(id), rows = readOperations(id);
  need(plan?.schema === 'pcb-reconstruction-plan/v1' && plan.parentTaskId === id
    && plan.parentRevision === state.revision && plan.parentGeometryHash === state.geometryHash,
  'Reconstruction plan does not bind the current parent');
  need(state.status === 'RECOVERY_REQUIRED' && state.authoringMode === 'ai-single-object',
    'Reconstruction requires an explicitly failed single-object parent');
  const childId = plan.childTaskId;
  need(typeof childId === 'string' && /^[a-z0-9][a-z0-9-]{2,95}$/.test(childId) && childId !== id,
    'Invalid reconstruction task identity');
  need(!fs.existsSync(taskDirs(childId).base) && !fs.existsSync(path.join(paths.output, childId)),
    'Reconstruction destination already exists; do not replay');
  need(state.bindings.constraintsSha256 === hash(paths.constraints)
    && state.bindings.netlistSha256 === hash(paths.netlist)
    && state.bindings.sourceHash === sourceDigest(resolveProjectSource(paths.source).dir), 'Parent inputs changed');
  need(!state.bindings.placementOnly && !state.bindings.diagnosticThicknessRouting
    && !(constraints.pcb || constraints).diagnosticRouting, 'Scoped diagnostic parents require a separate explicit lifecycle');
  assertAuthoringLayoutComplete(state);
  const pending = unresolvedWrites(rows);
  need(pending.length === 1 && pending[0].operationId === plan.operationId
    && pending[0].action === 'modify_pad_heatwelding', 'Only one completed uncertain thermal write is supported');
  const prepare = pending[0], receipt = readBound(plan.finishedReceipt), closure = readBound(plan.writerClosure);
  need(receipt.finished === true && receipt.taskId === id && receipt.operationId === prepare.operationId
    && receipt.dispatchId === prepare.dispatchId && receipt.requestHash === prepare.requestHash,
  'Execution receipt is not bound to the unresolved dispatch');
  need(path.resolve(plan.finishedReceipt.path) === path.resolve(dirs.evidenceDir, prepare.executionFinished),
    'Execution receipt path differs from the prepare record');
  unique(rows.filter(row => row.kind === 'dispatch' && row.operationId === prepare.operationId
    && row.dispatchId === prepare.dispatchId), 'Thermal dispatch');
  unique(rows.filter(row => row.kind === 'geometry-dispatch' && row.operationId === prepare.operationId
    && row.action === prepare.action), 'Thermal geometry dispatch');
  need(closure.schema === 'pcb-recovery-writer-close/v1' && closure.taskId === id
    && closure.operationId === prepare.operationId && closure.dispatchId === prepare.dispatchId
    && same(closure.finishedReceipt, plan.finishedReceipt)
    && closure.confirmedClosed === true && confirmedSessionClose(closure.close, closure.sessionId)
    && closure.stateSha256 === hash(dirs.stateFile) && closure.journalSha256 === hash(dirs.operationsFile),
  'Parent writer closure is not independently bound');
  const session = readSession(id);
  need(session?.sessionId === closure.sessionId && session.closedOk === true && session.closedAt,
    'Parent writer is not confirmed closed');
  currentProjectFiles(state.bindings.projectPath, closure.after);
  const provenance = readBound(plan.sourceProvenance), ownership = readBound(plan.copperOwnership);
  need(provenance.schema === 'pcb-source-provenance-checkpoint/v1' && provenance.taskId === id
    && provenance.journal?.sha256 === hash(dirs.operationsFile)
    && provenance.independentNetlistSha256 === state.bindings.netlistSha256, 'Source provenance binding differs');
  const frozen = unique(provenance.frozen.filter(item => item.projectPath === plan.frozenProjectPath), 'Frozen failure');
  const versionRow = unique(rows.filter(row => row.kind === 'project-version'
    && row.version?.projectPath === plan.frozenProjectPath), 'Frozen version journal');
  const manifestFile = path.join(path.dirname(plan.frozenProjectPath), 'version-manifest.json');
  const manifestBinding = unique(versionRow.version.files.filter(file => path.resolve(file.path) === path.resolve(manifestFile)), 'Frozen manifest');
  need(versionRow.version.kind === 'failure' && versionRow.revision === state.revision
    && manifestBinding.sha256 === frozen.manifestSha256, 'Frozen failure is not bound to parent history');
  const frozenAudit = auditFrozenVersion({projectPath: plan.frozenProjectPath, expectedManifestSha256: manifestBinding.sha256});
  need(frozenAudit.ok, 'Frozen failure inventory differs');
  // The historical layout review has a known stale self entry; only its independently
  // bound native inventory is reused. No review or approval is inherited.
  const evolution = provenance.evolution;
  need(evolution?.ok === true && evolution.afterProjectPath === plan.frozenProjectPath, 'Source evolution target differs');
  const layoutRow = unique(rows.filter(row => row.kind === 'layout-review'
    && path.resolve(row.projectPath || '') === path.resolve(evolution.beforeProjectPath)), 'Historical layout journal');
  const layoutReview = json(path.join(path.dirname(evolution.beforeProjectPath), 'layout-review.json'));
  need(layoutReview.reviewId === layoutRow.reviewId && layoutReview.revision === layoutRow.revision
    && layoutReview.layoutFingerprint === layoutRow.layoutFingerprint, 'Historical layout review differs');
  const layoutManifest = path.join(path.dirname(evolution.beforeProjectPath), 'version-manifest.json');
  const layoutBinding = unique(layoutReview.files.filter(file => path.resolve(file.path) === path.resolve(layoutManifest)),
    'Historical layout manifest binding');
  need(hash(layoutManifest) === layoutBinding.sha256, 'Historical layout manifest changed');
  const historicalLayout = auditFrozenVersion({projectPath: evolution.beforeProjectPath, expectedManifestSha256: layoutBinding.sha256});
  need(historicalLayout.nativeFilesIntact, 'Historical layout native inventory differs');
  const approval = unique(rows.filter(row => row.kind === 'routing-approval' && row.reviewId === layoutRow.reviewId),
    'Historical layout approval');
  need(hash(approval.decisionFile) === approval.decisionSha256, 'Historical layout decision changed');
  const decision = json(approval.decisionFile);
  need(decision.approved === true && decision.reviewId === layoutRow.reviewId, 'Historical layout decision differs');
  currentProjectFiles(evolution.beforeProjectPath, evolution.nativeFilesBefore);
  currentProjectFiles(evolution.afterProjectPath, evolution.nativeFilesAfter);
  const sourceAudit = auditNativeEvolution({beforeProjectPath: evolution.beforeProjectPath,
    afterProjectPath: evolution.afterProjectPath, transitions: evolution.transitions.map(({used, ...rule}) => rule)});
  need(same(sourceAudit, evolution), 'Protected source evolution no longer reproduces');
  for (const file of versionRow.version.originalFiles.filter(file => /\.(eprj3|epcb2|esch2|ecfg|epan2|evar)$/i.test(file.path)))
    need(hash(file.path) === file.sha256, 'Parent differs from frozen failure source');
  need(ownership.schema === 'pcb-copper-ownership-checkpoint/v1' && ownership.taskId === id
    && ownership.idOwnershipMatched === true && ownership.commitsChecked > 0 && ownership.inputs?.length,
  'Copper ownership evidence missing');
  for (const input of ownership.inputs) need(hash(input.file) === input.sha256, 'Copper ownership input changed');
  need(plan.acknowledgeHistoricalDiscontinuities === true && plan.inheritUndoHistory === false,
    'Reconstruction must retain discontinuities and discard historical undo claims');
  const authorization = readBound(plan.authorization);
  need(authorization.schema === 'pcb-reconstruction-authorization/v1' && authorization.approved === true
    && authorization.parentTaskId === id && authorization.childTaskId === childId
    && authorization.operationId === prepare.operationId && authorization.source?.trim()
    && authorization.preserveParentFailure === true && authorization.budgetStartsAfterRecovery === true,
  'Explicit failure-preserving reconstruction authorization missing');
  const source = resolveProjectSource(plan.frozenProjectPath);
  const active = unique(Object.values(source.manifest.profile.pcbs || {}), 'Frozen active PCB');
  const nativeFile = selectNativeFile(path.join(source.dir, 'pcb'), active.uuid);
  const raw = nativePcbGeometry(nativeFile);
  verifyFootprintRevisionProvenance(state, raw);
  const parsed = nativeRecords(fs.readFileSync(nativeFile, 'utf8'));
  need(parsed.ok, 'Frozen native record stream cannot be parsed');
  const main = unique(parsed.docs.filter(doc => doc.docType === 'PCB'), 'Frozen PCB');
  for (const type of ['LINE', 'VIA', 'POUR']) {
    const records = main.recs.filter(record => record.type === type);
    const saved = ownership.surviving[type];
    need(records.length === saved?.count && sha256(stableStringify(records.map(record => ({id: record.id, body: record.body}))
      .sort((a, b) => a.id.localeCompare(b.id)))) === saved.savedBodiesSha256, 'Frozen copper differs from audited ownership');
  }
  const contracts = ['source-contract.json', 'circuit.json'].map(name => bound(path.join(dirs.evidenceDir, name)));
  return {schema: 'pcb-reconstruction-preflight/v1', parentTaskId: id, childTaskId: childId,
    taskFile: bound(taskFile), plan, parentState: bound(dirs.stateFile), parentJournal: bound(dirs.operationsFile),
    sourceRoot: resolveProjectSource(paths.source).dir, inputs: [bound(paths.constraints), bound(paths.netlist)],
    parentNativeFiles: projectFileManifest(state.bindings.projectPath), frozenAudit, historicalLayout, sourceAudit,
    contracts, state, frozenFiles: projectFiles(source.dir), authorization,
    copperHistory: {strictFullBoardChainIntact: ownership.strictFullBoardChainIntact,
      hashBreaks: ownership.hashBreaks, modifications: ownership.modifications,
      savedProjectionDifferences: ownership.savedProjectionDifferences, inheritedUndoHistory: false},
    grantsRecovery: false, pcbVerified: false};
}

/** Independently reproduce every copied byte with the supported UUID isolation. */
export function verifyReconstructionCopy({sourceProject, targetProject, childTaskId, expectedSourceFiles}) {
  const source = resolveProjectSource(sourceProject), target = resolveProjectSource(targetProject);
  need(path.resolve(source.dir) !== path.resolve(target.dir), 'Reconstruction must isolate its working directory');
  need(same(projectFiles(source.dir), expectedSourceFiles), 'Frozen source changed during copy');
  const isolated = isolateProjectDocuments(source.manifest, childTaskId);
  need(same(target.manifest, isolated.manifest), 'Reconstruction index mapping differs');
  const files = [], expected = new Set();
  for (const entry of expectedSourceFiles) {
    const relative = path.relative(source.dir, entry.path);
    if (/^(exports|reports)([\\/]|$)/i.test(relative)) continue;
    const index = path.resolve(entry.path) === path.resolve(source.index);
    const file = index ? target.index : path.join(target.dir, relative);
    const bytes = fs.readFileSync(entry.path);
    const wanted = index ? Buffer.from(JSON.stringify(isolated.manifest, null, 2))
      : /\.(esch2|epcb2|ecfg|epan2|evar)$/i.test(relative) ? Buffer.from(isolated.remap(bytes.toString('utf8'))) : bytes;
    need(fs.existsSync(file) && fs.readFileSync(file).equals(wanted), 'Reconstruction copied bytes differ: ' + relative);
    expected.add(path.resolve(file)); files.push(bound(file));
  }
  const actual = projectFiles(target.dir);
  need(actual.length === expected.size && actual.every(file => expected.has(path.resolve(file.path))),
    'Reconstruction contains extra or missing files');
  return {schema: 'pcb-reconstruction-copy/v1', files, documentUuidMap: isolated.ids,
    nativeFiles: projectFileManifest(targetProject), pcbVerified: false};
}

function parentUnchanged(preflight) {
  for (const file of [preflight.taskFile, preflight.parentState, preflight.parentJournal, ...preflight.contracts])
    need(hash(file.path) === file.sha256, 'Reconstruction parent evidence changed');
  for (const input of preflight.inputs) need(hash(input.path) === input.sha256, 'Reconstruction input changed');
  need(sourceDigest(preflight.sourceRoot) === preflight.state.bindings.sourceHash, 'Original source changed');
  currentProjectFiles(preflight.state.bindings.projectPath, preflight.parentNativeFiles);
  need(same(projectFiles(path.dirname(preflight.plan.frozenProjectPath)), preflight.frozenFiles), 'Frozen source changed');
}

/** A new baseline is admitted only after independent native, netlist and DRC checks. */
export async function reconstructTask(context) {
  const {task, taskFile, paths, constraints, plan} = context;
  return withWriterLease(task.taskId, async () => {
    const preflight = prepareReconstruction(context), childId = plan.childTaskId;
    return withWriterLease(childId, async () => {
      const dirs = ensureTaskDirs(childId), targetDir = path.join(paths.output, childId);
      const projectPath = path.join(targetDir, childId + '.eprj3');
      const childTask = validateTaskFile({...task, taskId: childId, source: paths.source,
        netlist: paths.netlist, constraints: paths.constraints, output: paths.output});
      let state, firstClose, firstSession;
      const evidenceFile = path.join(dirs.evidenceDir, 'reconstruction.json');
      const evidence = {schema: 'pcb-reconstruction/v1', at: new Date().toISOString(), preflight,
        parentFailurePreserved: true, pendingWriteResolved: false, thermalSuccessClaimed: false, pcbVerified: false};
      try {
        writeJson(dirs.taskFile, childTask);
        copyAndIsolate(path.dirname(plan.frozenProjectPath), targetDir, childId);
        evidence.copy = verifyReconstructionCopy({sourceProject: plan.frozenProjectPath, targetProject: projectPath,
          childTaskId: childId, expectedSourceFiles: preflight.frozenFiles});
        for (const contract of preflight.contracts) {
          const value = readBound(contract); writeJson(path.join(dirs.evidenceDir, path.basename(contract.path)), value);
        }
        state = {revision: 0, status: 'RECOVERY_REQUIRED', attemptId: 'attempt-0001',
          authoringMode: task.authoringMode, geometryHash: null, lastOperationId: null,
          counts: {actions: 0, accepted: 0, rejected: 0, deduplicated: 0}, workflow: initialWorkflow(),
          coordSources: structuredClone(preflight.state.coordSources),
          footprintRevisions: structuredClone(preflight.state.footprintRevisions || []),
          bindings: {sourceHash: preflight.state.bindings.sourceHash, netlistSha256: hash(paths.netlist),
            constraintsSha256: hash(paths.constraints), projectPath, targetDir, copperLayers: task.layers},
          reconstructedFrom: {taskId: task.taskId, revision: preflight.state.revision,
            operationId: plan.operationId, inheritedUndoHistory: false, parentFailureResolved: false}};
        writeState(childId, state);
        const nativeFilesBefore = projectFileManifest(projectPath);
        const opened = await openWriterSession(childId, projectPath);
        need(opened.ok && !opened.reused, 'Reconstruction baseline session failed'); firstSession = opened.sessionId;
        const before = await readBoard(childId, {includeDrc: false});
        need(before.ok && before.board.readIntegrity?.complete === true, 'Reconstruction baseline read incomplete');
        const saved = readBoundNative(childId, before.board);
        evidence.savedNative = bound(saved.file); evidence.beforeBoard = before.board;
        currentProjectFiles(projectPath, nativeFilesBefore);
        firstClose = await closeWriterSession(childId); evidence.writerSessionClose = firstClose;
        need(confirmedSessionClose(firstClose, firstSession), 'Reconstruction baseline close unconfirmed');
        currentProjectFiles(projectPath, nativeFilesBefore);
        let frozen;
        evidence.cold = await completeColdAudit({previousSessionId: firstSession,
          open: () => openWriterSession(childId, projectPath), close: () => closeWriterSession(childId),
          recoverOpenedSession: () => readSession(childId),
          hashFiles: () => {
            need(hash(saved.file) === evidence.savedNative.sha256, 'Native bytes changed after cold close');
            currentProjectFiles(projectPath, nativeFilesBefore); parentUnchanged(preflight);
            return projectFiles(targetDir);
          },
          audit: async openedCold => {
            const actual = await readBoard(childId, {includeDrc: true});
            need(actual.ok && actual.board.readIntegrity?.complete === true, 'Reconstruction cold read incomplete');
            const board = actual.board, {raw, file} = readBoundNative(childId, board);
            need(hash(file) === evidence.savedNative.sha256
              && physicalHash(board, {nativePrecision: true, canonicalAngles: true})
                === physicalHash(before.board, {nativePrecision: true, canonicalAngles: true}), 'Reconstruction cold geometry differs');
            verifyFootprintRevisionProvenance(state, raw);
            need(nativeMatchesBoard(raw, board), 'Reconstruction native identity differs');
            const circuit = layoutCircuitForState(childId, constraints, state, {layoutOnly: true});
            const binding = bindNativeLayoutOutline({...raw, nativeStackup: board.nativeStackup ?? raw.nativeStackup}, circuit, board);
            const placement = verifyNativePlacementGeometry(binding.raw, binding.circuit, {allowExistingCopper: true});
            const project = verifyProjectNative(childId, board, constraints, {layoutOnly: false});
            const drc = layoutDrcEvidence(board);
            const schematicUuid = unique(Object.values(resolveProjectSource(projectPath).manifest.profile.schematics), 'Reconstruction schematic').uuid;
            const run = await invokeFile(openedCold.sessionId, path.resolve(import.meta.dirname, 'code/agent-final-netlists.js'),
              {args: {pcbUuid: board.project.pcbUuid, schematicUuid}, timeoutMs: 180000, label: 'interactive/reconstruction-netlists'});
            need(run.ok && run.value?.ok, 'Reconstruction native netlist export failed');
            const netlists = verifyFinalNetlists(childId, board, run.value);
            frozen = {board, placement, project, drc, netlists};
            evidence.baselineChecks = frozen;
            writeJson(evidenceFile, evidence);
            need(placement.ok && project.status === 'PASS' && drc.ok
              && ['COMPONENT_IDENTITY', 'NET_TOPOLOGY_READBACK', 'INDEPENDENT_NETLIST']
                .every(name => netlists?.[name]?.status === 'PASS'), 'Reconstruction independent acceptance failed');
            return {ok: true, ...frozen};
          }});
        need(evidence.cold.ok, 'Reconstruction cold lifecycle failed: ' + evidence.cold.message);
        const board = frozen.board;
        state = {...state, status: 'READY', geometryHash: geometryHash(board), baseline: {
          components: board.components.length, pads: board.components.reduce((n, component) => n + component.pads.length, 0),
          lines: board.lines.length, vias: board.vias.length, pours: board.pours.length},
          lastSavedAt: new Date().toISOString(), lastSavedRevision: 0};
        const version = preserveProjectVersion(childId, state, {kind: 'reconstruction'});
        const coordinatesPath = path.join(version.dir, 'reconstruction-review.json');
        const review = {schema: 'pcb-existing-copper-review/v1', reviewId: version.versionId, revision: 0,
          projectPath: version.projectPath, coordinatesPath, bindings: state.bindings,
          layoutFingerprint: layoutFingerprint(board), containsExistingCopper: true,
          layout: frozen.placement, project: frozen.project, nativeDrcGate: frozen.drc, netlists: frozen.netlists,
          acceptanceScope: 'CONTINUATION_BASELINE_ONLY', finalDrcAccepted: false,
          coldOpenConsistent: true, coldProof: {savedNativeSha256: evidence.savedNative.sha256,
            coldNativeSha256: hash(saved.file), bothNativeReadbacksBound: true, postCloseNativeBound: true},
          writerSessionClose: firstClose, coldSessionClose: evidence.cold.coldSessionClose,
          inheritedUndoHistory: false, pendingParentWriteResolved: false, pcbVerified: false,
          files: projectFiles(version.dir).filter(entry => path.basename(entry.path) !== 'version-manifest.json')};
        writeJson(coordinatesPath, {...review, board});
        refreshProjectVersionManifest(version);
        review.files.push(bound(coordinatesPath));
        state.workflow = {...initialWorkflow(), stage: 'AWAITING_LAYOUT_REVIEW', currentReview: review};
        evidence.review = review; evidence.ok = true; evidence.status = 'RECONSTRUCTED_REQUIRES_APPROVAL';
        parentUnchanged(preflight); writeJson(evidenceFile, evidence);
        state.reconstruction = bound(evidenceFile); writeState(childId, state);
        appendOperation(childId, {kind: 'reconstruction-baseline', at: new Date().toISOString(), revision: 0,
          parentTaskId: task.taskId, evidence: path.basename(evidenceFile), evidenceSha256: hash(evidenceFile), inheritedUndoHistory: false});
        return {ok: true, status: evidence.status, taskId: childId, taskFile: dirs.taskFile, projectPath,
          reviewId: review.reviewId, parentFailureResolved: false, budgetActivated: false, pcbVerified: false, evidence: evidenceFile};
      } catch (error) {
        const session = readSession(childId);
        if (session?.sessionId && !session.closedAt) evidence.failureClose = await closeWriterSession(childId).catch(closeError => ({ok: false, message: closeError.message}));
        evidence.ok = false; evidence.error = String(error.message || error);
        try {parentUnchanged(preflight);} catch (failure) {evidence.parentIntegrityError = failure.message;}
        writeJson(evidenceFile, evidence);
        if (state) writeState(childId, {...state, status: 'RECOVERY_REQUIRED', workflow: initialWorkflow()});
        return {ok: false, code: 'RECOVERY_REQUIRED', message: evidence.error, evidence: evidenceFile,
          parentFailureResolved: false, budgetActivated: false, pcbVerified: false};
      }
    });
  });
}
