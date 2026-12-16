import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {prepareReconstruction, verifyReconstructionCopy} from '../../02-pcb-generator/assets/runtime/interactive/reconstruction.mjs';
import {sourceDigest} from '../../02-pcb-generator/assets/runtime/interactive/source-digest.mjs';
import {copyAndIsolate} from '../../02-pcb-generator/scripts/from-project.mjs';
import {taskDirs, ensureTaskDirs, writeState, writeJson, appendOperation, readOperations, unresolvedWrites} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {writeSession} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {projectFiles} from '../../02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {projectFileManifest} from '../../02-pcb-generator/assets/runtime/interactive/project-manifest.mjs';
import {auditFrozenVersion, auditNativeEvolution} from '../../02-pcb-generator/assets/runtime/interactive/source-evolution.mjs';
import {nativeRecords} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {sha256, stableStringify, validateTaskFile} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {runAgentCommand} from '../../pcb-agent.mjs';

const hash = file => sha256(fs.readFileSync(file));
const binding = file => ({path: file, sha256: hash(file)});
const read = file => JSON.parse(fs.readFileSync(file));
const record = (type, id, body) => JSON.stringify({type, id, ticket: 1}) + '||' + JSON.stringify(body) + '|';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-reconstruction-'));
  const id = 'test-reconstruct-' + crypto.randomBytes(8).toString('hex'), childId = id + '-next';
  const dirs = ensureTaskDirs(id);
  t.after(() => {
    for (const target of [dirs.base, taskDirs(childId).base, root]) {
      const allowed = target === root ? path.resolve(os.tmpdir()) : path.resolve('runtime/interactive');
      assert.ok(path.resolve(target).startsWith(allowed + path.sep));
      fs.rmSync(target, {recursive: true, force: true});
    }
  });
  const layoutDir = path.join(root, 'layout'); fs.mkdirSync(path.join(layoutDir, 'pcb'), {recursive: true});
  const ids = {boards: 'a'.repeat(16), schematics: 'b'.repeat(16), sheets: 'c'.repeat(16), pcbs: 'd'.repeat(16)};
  const manifest = {name: 'layout', default_sheet: ids.sheets, profile: Object.fromEntries(Object.entries(ids)
    .map(([group, uuid]) => [group, {[uuid]: {uuid, title: group}}]))};
  const layoutProject = path.join(layoutDir, 'layout.eprj3'); writeJson(layoutProject, manifest);
  fs.writeFileSync(path.join(layoutDir, 'pcb/PCB1.epcb2'), [
    record('DOCHEAD', '', {uuid: ids.pcbs, docType: 'PCB'}),
    record('LAYER', 'top', {layerId: 1, layerType: 'TOP', use: true}),
    record('COMPONENT', 'part', {x: 100, y: 100, angle: 0, layerId: 1, attrs: {Footprint: 'e'.repeat(16)}}),
    record('ATTR', 'ref', {parentId: 'part', key: 'Designator', value: 'IC1'}),
    record('PAD_NET', '["PAD_NET","part","PAD","pin"]', {padNet: 'GND'}),
    record('DOCHEAD', '', {uuid: 'e'.repeat(16), docType: 'FOOTPRINT'}),
    record('PAD', 'pin', {num: '1', centerX: 0, centerY: 0, layerId: 1, padAngle: 0,
      defaultPad: {padType: 'RECT', width: 20, height: 20}}),
  ].join('\n'));
  fs.writeFileSync(path.join(layoutDir, 'sheet.esch2'), record('DOCHEAD', '', {uuid: ids.sheets, docType: 'SCH'}));
  const source = path.join(root, 'source'); copyAndIsolate(layoutDir, source, 'source');
  const layoutManifest = path.join(layoutDir, 'version-manifest.json');
  writeJson(layoutManifest, {dir: layoutDir, projectPath: layoutProject, files: projectFiles(layoutDir)});
  writeJson(path.join(layoutDir, 'layout-review.json'), {reviewId: 'layout-one', revision: 1, layoutFingerprint: 'layout-hash',
    files: [binding(layoutManifest)]});
  const parentDir = path.join(root, 'parent'); copyAndIsolate(layoutDir, parentDir, 'parent');
  const routedFile = path.join(parentDir, 'pcb/PCB1.epcb2');
  fs.writeFileSync(routedFile, fs.readFileSync(routedFile, 'utf8').replace(
    record('DOCHEAD', '', {uuid: 'e'.repeat(16), docType: 'FOOTPRINT'}),
    record('LINE', 'wire', {netName: 'GND', layerId: 1, startX: 100, startY: 100, endX: 150, endY: 100, width: 8})
      + '\n' + record('DOCHEAD', '', {uuid: 'e'.repeat(16), docType: 'FOOTPRINT'})));
  const parentProject = path.join(parentDir, 'parent.eprj3');
  const frozenDir = path.join(root, 'failure'); copyAndIsolate(parentDir, frozenDir, 'failure');
  const frozenProject = path.join(frozenDir, 'failure.eprj3'), frozenManifest = path.join(frozenDir, 'version-manifest.json');
  fs.unlinkSync(frozenManifest);
  writeJson(frozenManifest, {dir: frozenDir, projectPath: frozenProject, files: projectFiles(frozenDir)});
  const constraintsFile = path.join(root, 'constraints.json'), netlist = path.join(root, 'netlist.enet');
  writeJson(constraintsFile, {pcb: {}}); writeJson(netlist, {nets: [{name: 'GND', pins: ['IC1.1']}]});
  const task = {schema: 'pcb-interactive-task/v1', taskId: id, source, netlist, constraints: constraintsFile,
    mode: 'interactive', authoringMode: 'ai-single-object', layers: 4, output: root};
  const taskFile = path.join(root, 'task.json'); writeJson(taskFile, task);
  const state = {status: 'RECOVERY_REQUIRED', revision: 2, authoringMode: 'ai-single-object', geometryHash: 'geometry',
    coordSources: {IC1: 'agent_choice'}, bindings: {projectPath: parentProject, sourceHash: sourceDigest(source),
      constraintsSha256: hash(constraintsFile), netlistSha256: hash(netlist)}};
  writeState(id, state);
  const decisionFile = path.join(root, 'decision.json'); writeJson(decisionFile, {approved: true, reviewId: 'layout-one'});
  appendOperation(id, {kind: 'layout-review', reviewId: 'layout-one', revision: 1, layoutFingerprint: 'layout-hash', projectPath: layoutProject});
  appendOperation(id, {kind: 'routing-approval', reviewId: 'layout-one', decisionFile, decisionSha256: hash(decisionFile)});
  appendOperation(id, {kind: 'project-version', revision: 2, version: {kind: 'failure', projectPath: frozenProject,
    files: projectFiles(frozenDir), originalFiles: projectFiles(parentDir)}});
  const operationId = 'uncertain', dispatchId = 'dispatch-one', requestHash = 'request';
  const executionFinished = 'finished.json';
  appendOperation(id, {kind: 'prepare', operationId, dispatchId, requestHash, action: 'modify_pad_heatwelding', executionFinished});
  appendOperation(id, {kind: 'dispatch', operationId, dispatchId});
  appendOperation(id, {kind: 'geometry-dispatch', operationId, action: 'modify_pad_heatwelding'});
  appendOperation(id, {kind: 'uncertain', operationId});
  const finished = path.join(dirs.evidenceDir, executionFinished);
  writeJson(finished, {finished: true, taskId: id, operationId, dispatchId, requestHash});
  const sessionId = 'closed-writer'; writeSession(id, {sessionId, closedOk: true, closedAt: 'now'});
  const closure = path.join(root, 'closure.json');
  writeJson(closure, {schema: 'pcb-recovery-writer-close/v1', taskId: id, operationId, dispatchId, sessionId,
    finishedReceipt: binding(finished), confirmedClosed: true,
    close: {ok: true, closed: true, sessionId, raw: {status: 'closed', sessionId}},
    stateSha256: hash(dirs.stateFile), journalSha256: hash(dirs.operationsFile), after: projectFileManifest(parentProject)});
  const provenance = path.join(root, 'provenance.json');
  writeJson(provenance, {schema: 'pcb-source-provenance-checkpoint/v1', taskId: id,
    journal: binding(dirs.operationsFile), independentNetlistSha256: hash(netlist),
    frozen: [auditFrozenVersion({projectPath: frozenProject, expectedManifestSha256: hash(frozenManifest)})],
    evolution: auditNativeEvolution({beforeProjectPath: layoutProject, afterProjectPath: frozenProject})});
  const parsed = nativeRecords(fs.readFileSync(path.join(frozenDir, 'pcb/PCB1.epcb2'), 'utf8'));
  const main = parsed.docs.find(doc => doc.docType === 'PCB'), surviving = {};
  for (const type of ['LINE', 'VIA', 'POUR']) {
    const records = main.recs.filter(rec => rec.type === type);
    surviving[type] = {count: records.length, savedBodiesSha256: sha256(stableStringify(records
      .map(rec => ({id: rec.id, body: rec.body})).sort((a, b) => a.id.localeCompare(b.id))))};
  }
  const ownership = path.join(root, 'ownership.json');
  writeJson(ownership, {schema: 'pcb-copper-ownership-checkpoint/v1', taskId: id, idOwnershipMatched: true,
    commitsChecked: 1, inputs: [{file: dirs.operationsFile, sha256: hash(dirs.operationsFile)}], surviving,
    strictFullBoardChainIntact: false, hashBreaks: [{revision: 2}], modifications: [], savedProjectionDifferences: []});
  for (const file of ['source-contract.json', 'circuit.json']) writeJson(path.join(dirs.evidenceDir, file), {});
  const authorization = path.join(root, 'authorization.json');
  writeJson(authorization, {schema: 'pcb-reconstruction-authorization/v1', approved: true, parentTaskId: id, childTaskId: childId,
    operationId, source: 'Explicit test delegation', preserveParentFailure: true, budgetStartsAfterRecovery: true});
  const plan = {schema: 'pcb-reconstruction-plan/v1', parentTaskId: id, parentRevision: 2, parentGeometryHash: 'geometry',
    childTaskId: childId, operationId, frozenProjectPath: frozenProject, finishedReceipt: binding(finished),
    writerClosure: binding(closure), sourceProvenance: binding(provenance), copperOwnership: binding(ownership),
    authorization: binding(authorization), acknowledgeHistoricalDiscontinuities: true, inheritUndoHistory: false};
  return {root, id, dirs, plan, parentDir, layoutDir, source, closure, ownership, provenance, authorization,
    context: {task, taskFile, paths: {source, netlist, constraints: constraintsFile, output: root}, constraints: {pcb: {}}, plan}};
}

test('preflight preserves parent, unresolved operation and historical discontinuities', t => {
  const f = fixture(t), before = projectFiles(f.parentDir), stateHash = hash(f.dirs.stateFile), journalHash = hash(f.dirs.operationsFile);
  const result = prepareReconstruction(f.context);
  assert.equal(result.grantsRecovery, false); assert.equal(result.copperHistory.inheritedUndoHistory, false);
  assert.equal(result.copperHistory.strictFullBoardChainIntact, false);
  assert.equal(unresolvedWrites(readOperations(f.id)).length, 1);
  assert.equal(hash(f.dirs.stateFile), stateHash); assert.equal(hash(f.dirs.operationsFile), journalHash);
  assert.deepEqual(projectFiles(f.parentDir), before); assert.equal(fs.existsSync(taskDirs(f.plan.childTaskId).base), false);
});

for (const [label, change, reason] of [
  ['wrong revision', f => { f.plan.parentRevision++; }, /current parent/],
  ['wrong operation', f => { f.plan.operationId = 'other'; }, /Only one completed uncertain/],
  ['inherited undo', f => { f.plan.inheritUndoHistory = true; }, /discard historical undo/],
  ['unacknowledged gaps', f => { f.plan.acknowledgeHistoricalDiscontinuities = false; }, /retain discontinuities/],
  ['changed source', f => { fs.appendFileSync(path.join(f.source, 'sheet.esch2'), '\n'); }, /Parent inputs changed/],
  ['changed parent', f => { fs.appendFileSync(path.join(f.parentDir, 'pcb/PCB1.epcb2'), '\n'); }, /Native project bytes changed/],
  ['changed journal', f => { appendOperation(f.id, {kind: 'note'}); }, /closure is not independently bound/],
  ['changed constraints', f => { writeJson(f.context.paths.constraints, {pcb: {newRule: true}}); }, /Parent inputs changed/],
  ['changed bound receipt', f => { writeJson(f.plan.finishedReceipt.path, {finished: true}); }, /evidence hash differs/],
  ['unconfirmed close', f => { const c = read(f.closure); c.close.raw.status = 'unknown'; writeJson(f.closure, c); f.plan.writerClosure = binding(f.closure); }, /closure is not independently bound/],
  ['unbound layout', f => { const p = path.join(f.layoutDir, 'layout-review.json'); const r = read(p); r.layoutFingerprint = 'other'; writeJson(p, r); }, /Historical layout review differs/],
  ['changed ownership input', f => { const o = read(f.ownership); o.inputs[0].sha256 = '0'.repeat(64); writeJson(f.ownership, o); f.plan.copperOwnership = binding(f.ownership); }, /Copper ownership input changed/],
  ['changed copper digest', f => { const o = read(f.ownership); o.surviving.LINE.savedBodiesSha256 = '0'.repeat(64); writeJson(f.ownership, o); f.plan.copperOwnership = binding(f.ownership); }, /Frozen copper differs/],
  ['missing authorization', f => { const a = read(f.authorization); a.approved = false; writeJson(f.authorization, a); f.plan.authorization = binding(f.authorization); }, /authorization missing/],
  ['existing destination', f => { fs.mkdirSync(path.join(f.root, f.plan.childTaskId)); }, /destination already exists/],
]) test('preflight rejects ' + label, t => {
  const f = fixture(t); change(f);
  assert.throws(() => prepareReconstruction(f.context), reason);
});

test('copy verifier accepts only exact supported isolation and rejects extra or changed bytes', t => {
  const f = fixture(t), sourceProject = f.plan.frozenProjectPath, targetDir = path.join(f.root, 'copy'), childTaskId = f.plan.childTaskId;
  const expectedSourceFiles = projectFiles(path.dirname(sourceProject));
  copyAndIsolate(path.dirname(sourceProject), targetDir, childTaskId);
  const args = {sourceProject, targetProject: path.join(targetDir, childTaskId + '.eprj3'), childTaskId, expectedSourceFiles};
  const result = verifyReconstructionCopy(args); assert.equal(result.pcbVerified, false); assert.equal(Object.keys(result.documentUuidMap).length, 4);
  fs.writeFileSync(path.join(targetDir, 'extra.txt'), 'extra'); assert.throws(() => verifyReconstructionCopy(args), /extra or missing/);
  fs.unlinkSync(path.join(targetDir, 'extra.txt'));
  fs.appendFileSync(path.join(targetDir, 'pcb/PCB1.epcb2'), '\n'); assert.throws(() => verifyReconstructionCopy(args), /bytes differ/);
});

test('source digest matches legacy sorted path and byte algorithm', t => {
  const f = fixture(t), expected = crypto.createHash('sha256');
  const walk = dir => { for (const e of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, e.name); if (e.isDirectory()) walk(full); else {
      expected.update(path.relative(f.source, full).replaceAll('\\', '/') + ':'); expected.update(fs.readFileSync(full)); expected.update('\n');
    }
  }}; walk(f.source); assert.equal(sourceDigest(f.source), expected.digest('hex'));
});

test('CLI rejects reconstruction without plan or with incompatible mutation flags', async () => {
  for (const args of [{task: 'missing'}, {task: 'missing', plan: 'missing', name: 'other'}, {task: 'missing', plan: 'missing', target: 'pcb'}]) {
    const result = await runAgentCommand('reconstruct', args); assert.equal(result.ok, false); assert.equal(result.error.code, 'PROTOCOL_INVALID');
  }
});

// Replace only native boundaries in an isolated module instance. The real
// preflight, copies, journal, state machine and cold lifecycle still execute.
async function reconstructionHarness(f, mode) {
  const moduleFile = path.resolve('02-pcb-generator/assets/runtime/interactive/reconstruction.mjs');
  let source = fs.readFileSync(moduleFile, 'utf8');
  const key = '__reconstruction_' + crypto.randomBytes(8).toString('hex'), calls = [];
  let opens = 0, closes = 0;
  const board = {readIntegrity: {complete: true}, project: {pcbUuid: 'pcb'}, copperLayers: 4,
    components: [{ref: 'IC1', componentId: 'part', x: 100, y: 100, rotationDeg: 0, layerId: 1, pads: []}],
    lines: [], vias: [], pours: [], outline: null, drc: []};
  const childId = f.plan.childTaskId, childDir = path.join(f.root, childId);
  const childNative = () => path.join(childDir, 'pcb/PCB1.epcb2');
  const closed = sessionId => ({ok: true, closed: true, sessionId, raw: {status: 'closed', sessionId}});
  const native = {
    openWriterSession: async () => {
      opens++; calls.push('open'); const sessionId = 'session-' + opens;
      writeSession(childId, {sessionId, closedAt: null});
      return {ok: true, sessionId, reused: mode === 'reused-cold' && opens === 2};
    },
    closeWriterSession: async () => {
      closes++; calls.push('close'); const sessionId = 'session-' + opens;
      const unknown = mode === 'first-close-unknown' && closes === 1 || mode === 'cold-close-unknown' && opens === 2;
      writeSession(childId, {sessionId, closedAt: 'closed', closedOk: !unknown});
      if (mode === 'changed-on-cold-close' && opens === 2) fs.appendFileSync(childNative(), '\n');
      return unknown ? {...closed(sessionId), raw: {status: 'unknown', sessionId}} : closed(sessionId);
    },
    readBoard: async (_id, options) => {
      calls.push(options.includeDrc ? 'cold-read' : 'warm-read');
      if (mode === 'cold-read-throws' && opens === 2) throw Error('synthetic read failure');
      const result = structuredClone(board);
      if (mode === 'cold-geometry-change' && opens === 2) result.components[0].x++;
      return {ok: true, board: result};
    },
    readBoundNative: () => ({file: childNative(), raw: {docs: []}}),
    nativeMatchesBoard: () => true,
    layoutCircuitForState: () => ({}),
    bindNativeLayoutOutline: (raw, circuit) => ({raw, circuit}),
    verifyNativePlacementGeometry: () => ({ok: mode !== 'placement-fails', status: mode === 'placement-fails' ? 'FAIL' : 'PASS'}),
    verifyProjectNative: () => ({status: mode === 'project-fails' ? 'FAIL' : 'PASS'}),
    verifyFinalNetlists: () => mode === 'netlist-missing' ? {} : {COMPONENT_IDENTITY: {status: 'PASS'},
      NET_TOPOLOGY_READBACK: {status: 'PASS'}, INDEPENDENT_NETLIST: {status: mode === 'netlist-fails' ? 'FAIL' : 'PASS'}},
    invokeFile: async () => {calls.push('netlist'); return {ok: true, value: {ok: true}};},
  };
  globalThis[key] = native;
  const replacements = [
    ["import {withWriterLease, readSession, openWriterSession, closeWriterSession} from './session.mjs';",
      "import {withWriterLease, readSession} from './session.mjs';\nconst {openWriterSession, closeWriterSession} = globalThis[KEY];"],
    ["import {readBoundNative, selectNativeFile, nativeMatchesBoard} from './finishing.mjs';",
      "import {selectNativeFile} from './finishing.mjs';\nconst {readBoundNative, nativeMatchesBoard} = globalThis[KEY];"],
    ["import {readBoard} from './observe.mjs';", "const {readBoard} = globalThis[KEY];"],
    ["import {bindNativeLayoutOutline, layoutCircuitForState, verifyNativePlacementGeometry, verifyProjectNative} from './layout.mjs';",
      "const {bindNativeLayoutOutline, layoutCircuitForState, verifyNativePlacementGeometry, verifyProjectNative} = globalThis[KEY];"],
    ["import {verifyFinalNetlists} from './final-netlist.mjs';", "const {verifyFinalNetlists} = globalThis[KEY];"],
    ["import {invokeFile} from '../workflow/lib/lceda.mjs';", "const {invokeFile} = globalThis[KEY];"],
  ];
  for (const [from, to] of replacements) {
    assert.ok(source.includes(from), 'native boundary import changed');
    source = source.replace(from, to.replaceAll('KEY', JSON.stringify(key)));
  }
  source = source.replace(/from '([^']+)'/g, (_match, specifier) =>
    'from ' + JSON.stringify(specifier.startsWith('.') ? pathToFileURL(path.resolve(path.dirname(moduleFile), specifier)).href : specifier));
  source = source.replaceAll('import.meta.dirname', JSON.stringify(path.dirname(moduleFile)));
  try {
    const isolated = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    return {result: await isolated.reconstructTask(f.context), calls, childId, childDir};
  } finally {delete globalThis[key];}
}

test('reconstruction lifecycle preserves failure and withholds approval until all gates pass', async t => {
  for (const [mode, expected] of [
    ['success', null],
    ['first-close-unknown', /baseline close unconfirmed/],
    ['cold-close-unknown', /close was not confirmed/],
    ['cold-read-throws', /synthetic read failure/],
    ['reused-cold', /requires a new session/],
    ['changed-on-cold-close', /Native bytes changed after cold close/],
    ['cold-geometry-change', /cold geometry differs/],
    ['placement-fails', /independent acceptance failed/],
    ['project-fails', /independent acceptance failed/],
    ['netlist-fails', /independent acceptance failed/],
    ['netlist-missing', /independent acceptance failed/],
  ]) await t.test(mode, async sub => {
    const f = fixture(sub), parentState = hash(f.dirs.stateFile), parentJournal = hash(f.dirs.operationsFile);
    const h = await reconstructionHarness(f, mode), state = read(taskDirs(h.childId).stateFile);
    const evidence = read(h.result.evidence);
    assert.equal(hash(f.dirs.stateFile), parentState); assert.equal(hash(f.dirs.operationsFile), parentJournal);
    assert.equal(unresolvedWrites(readOperations(f.id)).length, 1);
    assert.equal(h.result.pcbVerified, false); assert.equal(h.result.budgetActivated, false);
    assert.equal(h.result.parentFailureResolved, false); assert.equal(state.counts.actions, 0);
    assert.equal(state.workflow.routingApproval, null);
    assert.equal(fs.existsSync(taskDirs(h.childId).approvalFile), false);
    assert.equal(readOperations(h.childId).some(row => row.kind === 'commit' || row.kind === 'prepare'), false);
    if (!expected) {
      assert.equal(h.result.ok, true, h.result.message); assert.equal(state.status, 'READY');
      assert.equal(state.workflow.stage, 'AWAITING_LAYOUT_REVIEW');
      assert.equal(state.workflow.currentReview.finalDrcAccepted, false);
      assert.deepEqual(h.calls, ['open', 'warm-read', 'close', 'open', 'cold-read', 'netlist', 'close']);
      assert.ok(evidence.cold.deliveryFiles.length > 0);
      assert.equal(validateTaskFile(read(h.result.taskFile)).taskId, h.childId);
      const status = await runAgentCommand('status', {task: h.result.taskFile});
      assert.equal(status.ok, true, JSON.stringify(status));
    } else {
      assert.equal(h.result.ok, false); assert.match(h.result.message, expected);
      assert.equal(state.status, 'RECOVERY_REQUIRED'); assert.equal(state.workflow.currentReview, null);
      assert.equal(evidence.cold?.deliveryFiles, undefined);
      assert.equal(h.calls.at(-1), 'close');
    }
  });
});
