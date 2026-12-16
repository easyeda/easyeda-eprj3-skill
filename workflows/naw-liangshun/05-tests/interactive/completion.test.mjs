import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluatePcbCompletion, completionVerifierIdentity, verifyCompletionRequiredQuality } from '../../02-pcb-generator/assets/runtime/interactive/completion.mjs';
import { finalizeTask } from '../../02-pcb-generator/assets/runtime/interactive/journal.mjs';
import { ensureTaskDirs, writeState, writeJson, physicalHash, geometryHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { projectFileManifest } from '../../02-pcb-generator/assets/runtime/interactive/project-manifest.mjs';
import { layoutFingerprint } from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import { sha256 } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import { rec } from '../../02-pcb-generator/assets/runtime/scripts/p2-lib.mjs';
import { verifyFinalNetlists } from '../../02-pcb-generator/assets/runtime/interactive/final-netlist.mjs';
import { normalizeDrcReport } from '../../02-pcb-generator/assets/runtime/interactive/drc-report.mjs';

// These are decision-layer fixtures; they are not native PCB acceptance evidence.
const coldSteps = () => [
  { step: 'close-writer', ok: true, detail: { ok: true, closed: true, sessionId: 'writer', raw: { sessionId: 'writer', status: 'closed' } } },
  { step: 'cold-open', ok: true, sessionId: 'cold' },
];
function fixture() {
  const bindings = { projectPath: 'fixture.eprj3', sourceHash: 'a'.repeat(64), netlistSha256: 'b'.repeat(64), constraintsSha256: 'c'.repeat(64) };
  const quality = { schema: 'pcb-required-quality/v1', ok: true, status: 'PASS',
    ...Object.fromEntries(['artifactSha256', 'inputSha256', 'contractSha256', 'policySha256', 'verifierSha256'].map((key, i) => [key, String(i + 1).repeat(64)])),
    checks: [{ rule: 'REQUIRED_CONTRACT', status: 'PASS' }, { rule: 'TEARDROP_GEOMETRY', status: 'PASS', applicable: 1 }],
    resolvedContract: { ground: { mode: 'pour-only', nets: ['GND'] } }, routingAuthorization: { enforced: true, allowed: true } };
  const state = { revision: 3, geometryHash: 'geometry', status: 'PARTIAL_SAVED', bindings,
    workflow: { reviewRequired: true, stage: 'ROUTING', currentReview: { reviewId: 'review-3', layoutFingerprint: 'layout', bindings: { ...bindings } },
      routingApproval: { approved: true, reviewId: 'review-3', layoutFingerprint: 'layout', source: 'Explicit fixture authorization' } } };
  const final = { ok: true, finalStatus: 'PARTIAL_VERIFIED', revision: 3, geometryHash: 'geometry', projectPath: bindings.projectPath,
    coldSessionClose: { ok: true, closed: true, sessionId: 'cold', raw: { sessionId: 'cold', status: 'closed' } }, steps: coldSteps(),
    coldOpenConsistent: true, countsConsistent: true, readIntegrity: { complete: true }, fingerprintPrecisionMil: .0001,
    beforePhysicalHash: 'd'.repeat(64), afterPhysicalHash: 'd'.repeat(64), drc: { checked: true, total: 0, byType: {} },
    unfinished: { totals: { unconnected: 0 }, unconnectedNets: [] }, notVerified: [], notRun: ['IMPEDANCE', 'CURRENT_CARRYING', 'DFM'],
    completionVerifier: completionVerifierIdentity(), requiredQuality: structuredClone(quality),
    checks: { INDEPENDENT_NETLIST: { status: 'PASS' }, NET_TOPOLOGY_READBACK: { status: 'PASS' }, COMPONENT_IDENTITY: { status: 'PASS' },
      PROJECT_CONSTRAINTS: { status: 'PASS', project: { ok: true, checks: [{ rule: 'FIXED_OUTLINE', status: 'PASS' }] } },
      ROUTING_GEOMETRY: { ok: true, status: 'PASS' }, GROUND_POUR_CONNECTIVITY: { status: 'PASS' }, TEARDROP: { status: 'PASS' } } };
  return { target: 'pcb', final, state, constraints: { pcb: {} }, operations: [], requiredQuality: quality, inputsCurrent: true, filesCurrent: true };
}

test('only explicit PCB evaluation completes; partial retains its saved status and input objects', () => {
  const input = fixture(), before = structuredClone(input), result = evaluatePcbCompletion(input);
  assert.equal(result.eligible, true); assert.equal(result.status, 'PCB_VERIFIED');
  assert.equal(result.applicability.DIFFERENTIAL_PAIR.status, 'NOT_APPLICABLE');
  assert.equal(result.applicability.EQUAL_LENGTH.status, 'NOT_APPLICABLE');
  assert.deepEqual(input, before);
  const partial = evaluatePcbCompletion({ ...input, target: 'partial' });
  assert.equal(partial.eligible, true); assert.equal(partial.status, 'PARTIAL_VERIFIED');
  assert.equal(input.final.finalStatus, 'PARTIAL_VERIFIED');
});

test('thermal actions require independent cold persistence even when old geometry hashes agree',()=>{
  const input=fixture();input.operations.push({kind:'commit',action:'modify_pad_heatwelding'});
  assert.ok(evaluatePcbCompletion(input).blockers.some(c=>c.rule==='COLD_PAD_HEATWELDING'));
  input.final.beforePadHeatWeldingHash='a'.repeat(64);input.final.afterPadHeatWeldingHash='a'.repeat(64);
  input.final.padHeatWeldingConsistent=true;assert.equal(evaluatePcbCompletion(input).eligible,true);
  input.final.afterPadHeatWeldingHash='b'.repeat(64);
  assert.ok(evaluatePcbCompletion(input).blockers.some(c=>c.rule==='COLD_PAD_HEATWELDING'));
});

const failures = [
  ['missing current DRC', p => p.final.drc.checked = false, 'NATIVE_DRC_ZERO'],
  ['connection DRC error', p => { p.final.drc.total = 1; p.final.drc.byType = { 'Connection Error': 1 }; }, 'NATIVE_DRC_ZERO'],
  ['inconsistent DRC summary', p => p.final.drc.byType = { 'Clearance Error': 1 }, 'NATIVE_DRC_ZERO'],
  ['unconnected signal', p => p.final.unfinished.unconnectedNets.push({ net: 'SIG', groupCount: 2 }), 'ENDPOINT_CONNECTIVITY'],
  ['unconnected count', p => p.final.unfinished.totals.unconnected = 1, 'ENDPOINT_CONNECTIVITY'],
  ['mechanically unverified pad continuity', p => p.final.unfinished.totals.notVerified = 1, 'ENDPOINT_CONNECTIVITY'],
  ['incomplete readback', p => p.final.readIntegrity.complete = false, 'COLD_GEOMETRY'],
  ['cold geometry mismatch', p => p.final.afterPhysicalHash = 'e'.repeat(64), 'COLD_GEOMETRY'],
  ['unconfirmed cold close', p => p.final.coldSessionClose.raw.status = 'closing', 'CLOSED_COLD_SESSION'],
  ['missing writer closure', p => p.final.steps.shift(), 'COLD_SESSION_LIFECYCLE'],
  ['unconfirmed writer closure', p => p.final.steps[0].detail.raw.status = 'closing', 'COLD_SESSION_LIFECYCLE'],
  ['missing cold-open step', p => p.final.steps.pop(), 'COLD_SESSION_LIFECYCLE'],
  ['failed cold-open step', p => p.final.steps[1].ok = false, 'COLD_SESSION_LIFECYCLE'],
  ['reused writer session', p => { p.final.steps[0].detail.sessionId = 'cold'; p.final.steps[0].detail.raw.sessionId = 'cold'; }, 'COLD_SESSION_LIFECYCLE'],
  ['wrong cold-open session', p => p.final.steps[1].sessionId = 'another-cold', 'COLD_SESSION_LIFECYCLE'],
  ['cold-open before writer close', p => p.final.steps.reverse(), 'COLD_SESSION_LIFECYCLE'],
  ['stale revision', p => p.final.revision++, 'CURRENT_FINALIZE'],
  ['changed inputs', p => p.inputsCurrent = false, 'INPUT_HASHES'],
  ['changed native files', p => p.filesCurrent = false, 'PROJECT_HASHES'],
  ['recovery state', p => p.state.status = 'RECOVERY_REQUIRED', 'SETTLED_ACTIONS'],
  ['no independent netlist', p => p.final.checks.INDEPENDENT_NETLIST.status = 'NOT_RUN', 'INDEPENDENT_NETLIST'],
  ['identity mismatch', p => p.final.checks.COMPONENT_IDENTITY.status = 'NOT_VERIFIED', 'COMPONENT_IDENTITY'],
  ['hard board thickness mismatch', p => p.final.checks.PROJECT_CONSTRAINTS.project.checks.push({ rule: 'BOARD_THICKNESS', status: 'FAIL' }), 'DECLARED_PROJECT_REQUIREMENTS'],
  ['missing routing approval', p => p.state.workflow.routingApproval.approved = false, 'ROUTING_AUTHORIZED'],
  ['approval for another review', p => p.state.workflow.routingApproval.reviewId = 'old-review', 'ROUTING_AUTHORIZED'],
  ['stale live layout approval', p => p.requiredQuality.routingAuthorization.allowed = false, 'ROUTING_AUTHORIZED'],
  ['legacy unstaged task', p => delete p.state.workflow, 'ROUTING_AUTHORIZED'],
  ['diagnostic exception despite zero DRC', p => p.constraints.pcb.diagnosticRouting = { path: 'diagnostic.json' }, 'DIAGNOSTIC_ROUTING_EXCLUDED'],
  ['missing ground proof', p => p.final.checks.GROUND_POUR_CONNECTIVITY.status = 'NOT_RUN', 'GROUND_POUR_CONNECTIVITY'],
  ['missing teardrops', p => p.final.checks.TEARDROP.status = 'NOT_RUN', 'TEARDROP'],
  ['actual missing teardrop coverage', p => p.requiredQuality.checks[1].status = 'FAIL', 'REQUIRED_COPPER_QUALITY'],
  ['narrow signal copper', p => p.requiredQuality.checks.push({ rule: 'ROUTED_TARGET_WIDTHS', status: 'FAIL' }), 'REQUIRED_COPPER_QUALITY'],
  ['ordinary GND track', p => p.requiredQuality.checks.push({ rule: 'GROUND_NO_TRACKS:GND', status: 'FAIL' }), 'REQUIRED_COPPER_QUALITY'],
  ['missing active copper layer', p => p.requiredQuality.checks.push({ rule: 'GROUND_POUR_MATERIALIZED:GND', status: 'FAIL' }), 'REQUIRED_COPPER_QUALITY'],
  ['new required verifier', p => p.requiredQuality.verifierSha256 = 'f'.repeat(64), 'REQUIRED_QUALITY_BINDING'],
  ['new completion verifier', p => p.final.completionVerifier.sha256 = 'e'.repeat(64), 'CURRENT_COMPLETION_VERIFIER'],
  ['unverified check retained', p => p.final.notVerified.push('UNKNOWN_HARD_REQUIREMENT'), 'NO_UNVERIFIED_CHECKS'],
];
for (const [name, change, rule] of failures) test('full completion refuses ' + name, () => {
  const input = fixture(); change(input);
  const result = evaluatePcbCompletion(input);
  assert.equal(result.eligible, false); assert.equal(result.status, 'NOT_VERIFIED');
  assert.ok(result.blockers.some(check => check.rule === rule), rule);
});

test('missing applicability is proved from actual copper, rather than pretending an action ran', () => {
  const input = fixture(); input.requiredQuality.checks[1].applicable = 0;
  input.final.requiredQuality = structuredClone(input.requiredQuality);
  input.final.checks.TEARDROP.status = 'NOT_RUN';
  input.requiredQuality.resolvedContract.ground.nets = [];
  delete input.final.checks.GROUND_POUR_CONNECTIVITY;
  const result = evaluatePcbCompletion(input);
  assert.equal(result.eligible, true);
  assert.equal(result.checks.find(check => check.rule === 'TEARDROP').status, 'NOT_APPLICABLE');
  assert.equal(result.checks.find(check => check.rule === 'GROUND_POUR_CONNECTIVITY').status, 'NOT_APPLICABLE');
});

test('a bound failing copper report distinguishes quality failure from changed artifact hashes',()=>{
 const input=fixture();input.requiredQuality.ok=false;input.requiredQuality.status='NOT_VERIFIED';
 input.requiredQuality.checks.push({rule:'COLD_NATIVE_DRC',status:'FAIL',count:3});
 input.final.requiredQuality=structuredClone(input.requiredQuality);
 const report=evaluatePcbCompletion(input),rule=name=>report.checks.find(c=>c.rule===name);
 assert.equal(report.eligible,false);assert.equal(rule('REQUIRED_COPPER_QUALITY').status,'NOT_VERIFIED');
 assert.equal(rule('REQUIRED_QUALITY_BINDING').status,'PASS');assert.equal(rule('ROUTING_AUTHORIZED').status,'PASS');
 input.requiredQuality.artifactSha256='e'.repeat(64);
 assert.equal(evaluatePcbCompletion(input).checks.find(c=>c.rule==='REQUIRED_QUALITY_BINDING').status,'NOT_VERIFIED');
});

test('an unavailable copper contract cannot classify declared ground connectivity as inapplicable',()=>{
 const input=fixture();input.requiredQuality={schema:'pcb-required-quality/v1',ok:false,checks:[]};
 input.constraints={pcb:{gndByPour:true,groundNets:['RETURN']}};input.final.checks.GROUND_POUR_CONNECTIVITY.status='NOT_RUN';
 const report=evaluatePcbCompletion(input);assert.equal(report.eligible,false);
 assert.equal(report.checks.find(c=>c.rule==='GROUND_POUR_CONNECTIVITY').status,'NOT_VERIFIED');
 delete input.constraints.pcb.groundNets;
 assert.equal(evaluatePcbCompletion(input).checks.find(c=>c.rule==='GROUND_POUR_CONNECTIVITY').status,'NOT_VERIFIED');
 input.constraints.pcb.gndByPour=false;
 assert.equal(evaluatePcbCompletion(input).checks.find(c=>c.rule==='GROUND_POUR_CONNECTIVITY').status,'NOT_APPLICABLE');
});

test('declared differential checks stay unverified while equal-length uses shared measurements', () => {
  const input = fixture(); input.constraints.pcb.differentialPairs = [{ name: 'USB', positive: 'DP', negative: 'DM', maxSkewMil: 10 }];
  input.constraints.pcb.equalLengthGroups = [{ name: 'BUS', paths: [], toleranceMil: 5 }];
  assert.equal(evaluatePcbCompletion(input).eligible, false);
  input.final.checks.PROJECT_CONSTRAINTS.project.checks.push(...['DIFF_CORNERS', 'DIFF_WIDTH:USB', 'DIFF_VIA_COUNT:USB', 'DIFF_SKEW:USB', 'EQUAL_LENGTH:BUS']
    .map(rule => ({ rule, status: 'PASS' })));
  const measured = evaluatePcbCompletion(input);
  assert.equal(measured.eligible, false); assert.equal(measured.applicability.DIFFERENTIAL_PAIR.status, 'NOT_VERIFIED');
  assert.equal(measured.applicability.EQUAL_LENGTH.status, 'PASS');
  input.constraints.pcb.differentialPairs = [];
  assert.equal(evaluatePcbCompletion(input).eligible, true);
});

const fullPair = () => ({ name: 'USB', positive: 'DP', negative: 'DM', widthMil: 8, gapMil: 6, impedanceOhm: 90, maxSkewMil: 10 });
function differentialFixture() {
  const input = fixture();
  input.constraints.pcb.differentialPairs = [fullPair()];
  input.constraints.pcb.stackup = { source: 'Synthetic parameter fixture; no fabrication or impedance verification' };
  input.final.checks.PROJECT_CONSTRAINTS.project.checks.push(...['DIFF_CORNERS', 'DIFF_WIDTH:USB', 'DIFF_VIA_COUNT:USB',
    'DIFF_SKEW:USB', 'DIFF_IMPEDANCE_GAP:USB'].map(rule => ({ rule, status: 'PASS' })));
  return input;
}
for (const key of ['widthMil', 'gapMil', 'impedanceOhm', 'maxSkewMil']) test('declared differential pair requires explicit ' + key + ' despite PASS labels', () => {
  const input = differentialFixture(); delete input.constraints.pcb.differentialPairs[0][key];
  const result = evaluatePcbCompletion(input);
  assert.equal(result.eligible, false);
  assert.ok(result.applicability.DIFFERENTIAL_PAIR.missing.includes('USB.' + key));
  assert.equal(result.applicability.IMPEDANCE.status, 'NOT_VERIFIED');
});
test('declared differential pair needs project stackup and an implemented calibrated verifier', () => {
  const input = differentialFixture();
  const result = evaluatePcbCompletion(input);
  assert.equal(result.eligible, false); assert.equal(result.applicability.DIFFERENTIAL_PAIR.missing.length, 0);
  assert.deepEqual(result.applicability.DIFFERENTIAL_PAIR.unsupported, ['COUPLED_GAP_VERIFICATION', 'CALIBRATED_STACKUP_IMPEDANCE']);
  delete input.constraints.pcb.stackup;
  assert.ok(evaluatePcbCompletion(input).applicability.DIFFERENTIAL_PAIR.missing.includes('pcb.stackup'));
});

test('declared impedance and current capacity never pass through geometry-only evidence', () => {
  for (const [rule, setup] of [
    ['IMPEDANCE', p => p.constraints.pcb.differentialPairs = [{ name: 'USB', positive: 'DP', negative: 'DM', impedanceOhm: 90, maxSkewMil: 10 }]],
    ['CURRENT_CARRYING', p => p.constraints.pcb.powerNets = [{ name: 'VIN', currentA: 1, widthMil: 30 }]],
  ]) {
    const input = fixture(); setup(input); const result = evaluatePcbCompletion(input);
    assert.equal(result.eligible, false); assert.ok(result.blockers.some(check => check.rule === rule));
  }
});

test('failed complete request still leaves partial evaluation semantics available', () => {
  const input = fixture(); input.final.drc.total = 5;
  const result = evaluatePcbCompletion({ ...input, target: 'partial' });
  assert.equal(result.eligible, false); assert.equal(result.status, 'PARTIAL_VERIFIED');
});

test('invalid target is rejected before any session or task lookup', async () => {
  assert.throws(() => evaluatePcbCompletion({ target: 'manufacture' }), /target/);
  await assert.rejects(finalizeTask('nonexistent-completion-fixture', { target: 'manufacture' }), /target/);
});

test('required quality recomputation refuses a status-only receipt before opening EDA', t => {
  const taskId = 'test-completion-unbound-' + process.pid, dirs = ensureTaskDirs(taskId);
  t.after(() => { assert.ok(path.resolve(dirs.base).startsWith(path.resolve('runtime/interactive') + path.sep)); fs.rmSync(dirs.base, { recursive: true, force: true }); });
  writeState(taskId, { status: 'PARTIAL_SAVED', revision: 0, bindings: { projectPath: path.join(dirs.base, 'board.eprj3') } });
  writeJson(dirs.taskFile, { source: '.', mode: 'interactive' });
  const result = verifyCompletionRequiredQuality(taskId, { finalStatus: 'PCB_VERIFIED', revision: 0, projectPath: path.join(dirs.base, 'board.eprj3') }, {});
  assert.equal(result.ok, false); assert.equal(result.status, 'NOT_VERIFIED');
  assert.match(result.checks[0].reason, /closure/);
});

function frozenFixture(t) {
  const taskId = 'test-completion-frozen-' + process.pid, dirs = ensureTaskDirs(taskId);
  t.after(() => { assert.ok(path.resolve(dirs.base).startsWith(path.resolve('runtime/interactive') + path.sep)); fs.rmSync(dirs.base, { recursive: true, force: true }); });
  const targetDir = path.join(dirs.base, 'project'), sourceDir = path.join(dirs.base, 'source');
  fs.mkdirSync(path.join(targetDir, 'pcb'), { recursive: true }); fs.mkdirSync(sourceDir, { recursive: true });
  const sourceFile = path.join(sourceDir, 'input.eprj3'); fs.writeFileSync(sourceFile, 'synthetic source input');
  const sourceHash = cryptoHash('input.eprj3:' + fs.readFileSync(sourceFile, 'utf8') + '\n');
  const project = path.join(targetDir, 'fixture.eprj3'), native = path.join(targetDir, 'pcb', 'PCB1.epcb2');
  writeJson(project, { profile: { schematics: { sch: { uuid: 'sch' } }, pcbs: { pcb: { uuid: 'pcb' } } } });
  const outline = [0, 0, 'L', 1000, 0, 1000, 1000, 0, 1000, 0, 0];
  const records = [rec('DOCHEAD', 1, 'head', { docType: 'PCB', uuid: 'pcb' }),
    rec('LAYER', 2, 'top', { layerId: 1, layerType: 'TOP', use: true }),
    rec('LAYER', 3, 'bottom', { layerId: 2, layerType: 'BOTTOM', use: true }),
    rec('POLY', 4, 'outline', { layerId: 11, path: outline }),
    rec('COMPONENT', 5, 'component', { layerId: 1, x: 200, y: 200, angle: 0,
      attrs: { Designator: 'R', Footprint: 'fp', Device: 'dev', 'Unique ID': 'uid' } }),
    rec('PAD_NET', 6, '["PAD_NET","component","1","pad"]', { padNet: 'SIG' }),
    rec('DOCHEAD', 7, 'fp-head', { docType: 'FOOTPRINT', uuid: 'fp' }),
    rec('PAD', 8, 'pad', { layerId: 1, num: '1', centerX: 0, centerY: 0, padAngle: 0,
      specialPad: [], defaultPad: { padType: 'RECT', width: 20, height: 20 } })];
  fs.writeFileSync(native, records.join('\n'));
  const board = { project: { pcbUuid: 'pcb', schematicUuid: 'sch' }, readIntegrity: { complete: true }, copperLayers: 2,
    outline: { path: outline }, components: [{ ref: 'R', componentId: 'component', x: 200, y: 200, rotationDeg: 0, layerId: 1,
      pads: [{ padNumber: '1', net: 'SIG', x: 200, y: 200, rotationDeg: 0, w: 20, h: 20, hw: 10, hh: 10, layerId: 1, through: false }] }],
    lines: [], vias: [], pours: [], solidFills: [], drc: [] };
  const constraints = { pcb: { layers: 2, gndByPour: false, netRoles: { SIG: 'signal' }, outline } };
  const constraintFile = path.join(dirs.base, 'constraints.json'), netlist = path.join(dirs.base, 'input.net');
  writeJson(constraintFile, constraints); writeJson(netlist, { nets: [{ name: 'SIG', pins: ['R.1'] }] });
  const bindings = { projectPath: project, targetDir, sourceHash, constraintsSha256: sha256(fs.readFileSync(constraintFile)), netlistSha256: sha256(fs.readFileSync(netlist)) };
  const review = { reviewId: 'frozen-review', layoutFingerprint: layoutFingerprint(board), bindings: { ...bindings },
    files: [{ path: project, sha256: sha256(fs.readFileSync(project)) }] };
  const state = { status: 'PARTIAL_SAVED', revision: 0, geometryHash: geometryHash(board), bindings,
    workflow: { reviewRequired: true, stage: 'ROUTING', currentReview: review,
      routingApproval: { approved: true, source: 'Synthetic test authorization', reviewId: review.reviewId, layoutFingerprint: review.layoutFingerprint } } };
  const originalTaskFile = path.join(dirs.base, 'original-task.json');
  const task = { schema: 'pcb-interactive-task/v1', taskId, source: sourceDir, constraints: constraintFile, netlist, mode: 'interactive' };
  writeState(taskId, state); writeJson(originalTaskFile, task); writeJson(dirs.taskFile, { ...task, _sourceTaskFile: originalTaskFile });
  writeJson(path.join(dirs.evidenceDir, 'source-contract.json'), {
    components: [{ ref: 'R', footprintUuid: 'fp', deviceUuid: 'dev', uniqueId: 'uid' }], nets: [{ name: 'SIG', pins: ['R.1'] }] });
  const exported = { ok: true, project: { pcbUuid: 'pcb', schematicUuid: 'sch' },
    jlcNetlist: { version: '2.0.0', components: { component: { props: { Designator: 'R', Footprint: 'fp', Device: 'dev', 'Unique ID': 'uid',
      DeviceName: 'part', Name: 'value' }, pinInfoMap: { '1': { number: '1', net: 'SIG' } } } } },
    pcbNetlist: '[\nDESIGNATOR\nR\nFOOTPRINT\nfp\n]\n(\nSIG\nR-1\n)' };
  const checks = verifyFinalNetlists(taskId, board, exported), netlistFile = path.join(dirs.evidenceDir, 'netlists.json');
  writeJson(netlistFile, { taskId, revision: 0, sessionId: 'cold', exported, checks });
  const coldFile = path.join(dirs.evidenceDir, 'cold.json');
  writeJson(coldFile, { taskId, revision: 0, sessionId: 'cold', board, nativePcbSha256: sha256(fs.readFileSync(native)) });
  const final = { projectPath: project, revision: 0, geometryHash: state.geometryHash,
    coldSessionClose: { ok: true, closed: true, sessionId: 'cold', raw: { sessionId: 'cold', status: 'closed' } }, steps: coldSteps(),
    fingerprintPrecisionMil: .0001, afterPhysicalHash: physicalHash(board, { nativePrecision: true }),
    drc: { checked: true, total: 0, byType: {} }, deliveryFiles: projectFileManifest(project), checks,
    netlistEvidence: { path: netlistFile, sha256: sha256(fs.readFileSync(netlistFile)) },
    coldBoardEvidence: { path: coldFile, sha256: sha256(fs.readFileSync(coldFile)) } };
  return { taskId, dirs, state, board, constraints, final, native, sourceFile, coldFile, netlistFile, originalTaskFile, exported };
}
const cryptoHash = value => sha256(value);

test('required quality reads current native bytes and binds cold/source/contract/verifier evidence', t => {
  const input = frozenFixture(t), report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, true, JSON.stringify(report)); assert.equal(report.inputsCurrent, true); assert.equal(report.filesCurrent, true);
  assert.equal(report.routingAuthorization.allowed, true);
  assert.equal(report.teardropOptions.edgeClearanceMil, 12.1001);
  assert.equal(report.teardropOptions.sources.edgeClearanceMil, 'default-conservative');
  assert.equal(report.teardropOptions.sources.minimumClearanceMil, 'shared-rule-floor');
  assert.ok(report.checks.some(check => check.rule === 'COLD_ARTIFACT_BINDING' && check.status === 'PASS'));
  assert.equal(report.checks.find(check => check.rule === 'TEARDROP_GEOMETRY').applicable, 0);
  assert.equal(report.artifactSha256, sha256(fs.readFileSync(input.native)));
  for (const key of ['inputSha256', 'contractSha256', 'policySha256', 'verifierSha256']) assert.match(report[key], /^[a-f0-9]{64}$/);
  fs.appendFileSync(input.sourceFile, 'changed');
  assert.equal(verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints).ok, false);
});

test('rehashed native changes cannot borrow an old cold board snapshot', t => {
  const input = frozenFixture(t);
  fs.writeFileSync(input.native, fs.readFileSync(input.native, 'utf8').replace('"width":20', '"width":21'));
  input.final.deliveryFiles = projectFileManifest(input.final.projectPath);
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.match(report.checks[0].reason, /不一致/);
});

test('cold evidence is task-local and still requires its original exact bytes', t => {
  const input = frozenFixture(t);
  fs.appendFileSync(input.coldFile, ' ');
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.match(report.checks[0].reason, /changed/);
});

for (const key of ['netlist', 'constraints']) test('current original task cannot remove its bound ' + key + ' declaration', t => {
  const input = frozenFixture(t), task = JSON.parse(fs.readFileSync(input.originalTaskFile, 'utf8'));
  delete task[key]; writeJson(input.originalTaskFile, task);
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.equal(report.inputsCurrent, false); assert.match(report.checks[0].reason, /Original task declaration changed/);
});
for (const key of ['source', 'netlist', 'constraints', 'output', 'taskId', 'layers', 'runtime']) test('current original task cannot replace its bound ' + key, t => {
  const input = frozenFixture(t), task = JSON.parse(fs.readFileSync(input.originalTaskFile, 'utf8'));
  task[key] = key === 'layers' ? 4 : 'changed-route'; writeJson(input.originalTaskFile, task);
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.equal(report.inputsCurrent, false); assert.match(report.checks[0].reason, /Original task declaration changed/);
});
test('a rehashed closed native file cannot borrow pre-close observation for even metadata-only changes', t => {
  const input = frozenFixture(t);
  fs.appendFileSync(input.native, '\n'); input.final.deliveryFiles = projectFileManifest(input.final.projectPath);
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.equal(report.frozenNativeCurrent, false); assert.match(report.checks[0].reason, /Native PCB bytes changed/);
});
test('readonly required quality independently rejects missing writer closure evidence', t => {
  const input = frozenFixture(t); input.final.steps.shift();
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.match(report.checks[0].reason, /Writer closure/);
});
for (const drc of [undefined, [{ type: 'Connection Error', net: 'SIG' }]]) test('cold native DRC must contain actual zero errors despite a zero receipt summary: ' + JSON.stringify(drc), t => {
  const input = frozenFixture(t), snapshot = JSON.parse(fs.readFileSync(input.coldFile, 'utf8'));
  if (drc === undefined) delete snapshot.board.drc; else snapshot.board.drc = drc;
  writeJson(input.coldFile, snapshot); input.final.coldBoardEvidence.sha256 = sha256(fs.readFileSync(input.coldFile));
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.match(report.checks[0].reason, /actual zero-error native DRC/);
});

function frozenDrc(input,drc){
 const snapshot=JSON.parse(fs.readFileSync(input.coldFile,'utf8'));snapshot.board.drc=drc;
 writeJson(input.coldFile,snapshot);input.final.coldBoardEvidence.sha256=sha256(fs.readFileSync(input.coldFile));
 input.final.drc=normalizeDrcReport(drc);return snapshot;
}

test('matching nonzero cold DRC retains routing authorization and exact required-copper bindings',t=>{
 const input=frozenFixture(t),errors=[{name:'Connection Error',count:3,list:[{net:'SIG',errorType:'Connection Error'}]}];
 frozenDrc(input,errors);const report=verifyCompletionRequiredQuality(input.taskId,input.final,input.constraints);
 assert.equal(report.ok,false);assert.equal(report.status,'NOT_VERIFIED');
 assert.equal(report.frozenNativeCurrent,true);assert.equal(report.inputsCurrent,true);assert.equal(report.filesCurrent,true);
 assert.equal(report.routingAuthorization.allowed,true);assert.equal(report.routingAuthorization.enforced,true);
 assert.equal(report.checks.find(c=>c.rule==='COLD_NATIVE_DRC').status,'FAIL');
 assert.equal(report.checks.find(c=>c.rule==='COLD_NATIVE_DRC').count,3);
 assert.ok(report.resolvedContract.ground);assert.equal(report.artifactSha256,sha256(fs.readFileSync(input.native)));
 assert.ok(report.checks.some(c=>c.rule==='CURRENT_NETLIST_EVIDENCE'&&c.status==='PASS'));
 input.final.requiredQuality=report;
 const result=evaluatePcbCompletion({target:'pcb',final:input.final,state:input.state,constraints:input.constraints,
  requiredQuality:report,inputsCurrent:true,filesCurrent:true});
 assert.equal(result.status,'NOT_VERIFIED');assert.equal(result.eligible,false);
 for(const rule of ['NATIVE_DRC_ZERO','REQUIRED_COPPER_QUALITY'])assert.ok(result.blockers.some(c=>c.rule===rule));
 for(const rule of ['ROUTING_AUTHORIZED','REQUIRED_QUALITY_BINDING'])assert.equal(result.checks.find(c=>c.rule===rule).status,'PASS');
});

test('nonzero DRC does not hide missing declared ground pours',t=>{
 const input=frozenFixture(t);Object.assign(input.constraints.pcb,{gndByPour:true,groundNets:['SIG'],netRoles:{SIG:'ground'}});
 const task=JSON.parse(fs.readFileSync(input.originalTaskFile,'utf8'));writeJson(task.constraints,input.constraints);
 input.state.bindings.constraintsSha256=sha256(fs.readFileSync(task.constraints));
 input.state.workflow.currentReview.bindings={...input.state.bindings};writeState(input.taskId,input.state);
 frozenDrc(input,[{name:'Connection Error',count:2,list:[{net:'SIG',errorType:'Connection Error'}]}]);
 const report=verifyCompletionRequiredQuality(input.taskId,input.final,input.constraints);
 assert.equal(report.ok,false);assert.equal(report.routingAuthorization.allowed,true);
 assert.equal(report.resolvedContract.ground.mode,'pour-only');assert.deepEqual(report.resolvedContract.ground.nets,['SIG']);
 assert.equal(report.checks.find(c=>c.rule==='GROUND_POUR_MATERIALIZED:SIG').status,'FAIL');
 input.final.requiredQuality=report;input.final.checks.GROUND_POUR_CONNECTIVITY={status:'NOT_RUN'};input.final.checks.TEARDROP={status:'NOT_RUN'};
 const result=evaluatePcbCompletion({target:'pcb',final:input.final,state:input.state,constraints:input.constraints,
  requiredQuality:report,inputsCurrent:true,filesCurrent:true});
 assert.equal(result.eligible,false);
 assert.equal(result.checks.find(c=>c.rule==='GROUND_POUR_CONNECTIVITY').status,'NOT_VERIFIED');
});

for(const [name,change]of [
 ['changed total',f=>f.final.drc.total++],
 ['changed type',f=>f.final.drc.byType={'Clearance Error':2}],
 ['changed per-net objects',f=>f.final.drc.unconnectedObjectsByNet={FOREIGN:1}],
 ['unread DRC',f=>f.final.drc.checked=false],
])test('nonzero frozen DRC rejects '+name,t=>{
 const input=frozenFixture(t);frozenDrc(input,[{name:'Connection Error',count:2,list:[{net:'SIG',errorType:'Connection Error'}]}]);change(input);
 const report=verifyCompletionRequiredQuality(input.taskId,input.final,input.constraints);
 assert.equal(report.ok,false);assert.match(report.checks[0].reason,/differs from its receipt/);
 assert.equal(report.routingAuthorization,undefined);
});

test('nonzero DRC still refuses changed native bytes before any diagnostic binding can pass',t=>{
 const input=frozenFixture(t);frozenDrc(input,[{name:'Connection Error',count:1}]);fs.appendFileSync(input.native,'\n');
 input.final.deliveryFiles=projectFileManifest(input.final.projectPath);
 const report=verifyCompletionRequiredQuality(input.taskId,input.final,input.constraints);
 assert.equal(report.ok,false);assert.equal(report.frozenNativeCurrent,false);assert.equal(report.routingAuthorization,undefined);
 assert.match(report.checks[0].reason,/Native PCB bytes changed/);
});
test('current independent logical checks must agree with the hash-bound cold export and receipt', t => {
  const input = frozenFixture(t); input.final.checks.INDEPENDENT_NETLIST.pins = 123;
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.equal(report.checks.find(check => check.rule === 'CURRENT_NETLIST_EVIDENCE').status, 'NOT_VERIFIED');
});
test('netlist evidence is required and cannot be substituted with rehashed exports from another cold session', t => {
  const input = frozenFixture(t), reference = input.final.netlistEvidence;
  delete input.final.netlistEvidence;
  assert.equal(verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints).ok, false);
  const evidence = JSON.parse(fs.readFileSync(input.netlistFile, 'utf8')); evidence.sessionId = 'another-cold';
  writeJson(input.netlistFile, evidence); input.final.netlistEvidence = { ...reference, sha256: sha256(fs.readFileSync(input.netlistFile)) };
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, input.constraints);
  assert.equal(report.ok, false); assert.match(report.checks[0].reason, /evidence task, revision or session differs/);
});

test('a partial task without optional independent inputs still proves its frozen native and input preservation', t => {
  const input = frozenFixture(t), task = JSON.parse(fs.readFileSync(input.originalTaskFile, 'utf8'));
  delete task.netlist; delete task.constraints;
  const { netlistSha256, constraintsSha256, ...bindings } = input.state.bindings;
  writeState(input.taskId, { ...input.state, bindings }); writeJson(input.originalTaskFile, task);
  writeJson(input.dirs.taskFile, { ...task, _sourceTaskFile: input.originalTaskFile });
  const report = verifyCompletionRequiredQuality(input.taskId, input.final, {});
  assert.equal(report.inputsCurrent, true); assert.equal(report.filesCurrent, true); assert.equal(report.frozenNativeCurrent, true);
  assert.equal(report.ok, false); assert.equal(report.checks.find(check => check.rule === 'CURRENT_NETLIST_EVIDENCE').status, 'NOT_VERIFIED');
});

const moduleUrl = file => new URL('../../02-pcb-generator/assets/runtime/interactive/' + file, import.meta.url).href;
function isolatedFinalize(input, mode, target = 'pcb') {
  // Every native boundary is replaced in a fresh process. No real CLI or EDA can be reached.
  const script = `
    import { mock } from 'node:test';
    import fs from 'node:fs';
    const input = JSON.parse(process.env.PCB_COMPLETION_TEST_INPUT);
    const session = await import(${JSON.stringify(moduleUrl('session.mjs'))});
    let opens = 0, closes = 0;
    mock.module(${JSON.stringify(moduleUrl('session.mjs'))}, { namedExports: { ...session,
      openWriterSession: async (id, projectPath) => {
        const sessionId = 'synthetic-cold-' + (++opens);
        session.writeSession(id, { sessionId, projectPath }); return { ok: true, sessionId, reused: false };
      },
      closeWriterSession: async id => {
        const record = session.readSession(id); closes++;
        if (input.mode === 'close-change' && record.sessionId.startsWith('synthetic-cold-')) fs.appendFileSync(input.native, '\\n');
        session.writeSession(id, { ...record, closedAt: new Date().toISOString() });
        return { ok: true, closed: true, sessionId: record.sessionId, raw: { sessionId: record.sessionId, status: 'closed' } };
      }
    } });
    const observation = await import(${JSON.stringify(moduleUrl('observe.mjs'))});
    mock.module(${JSON.stringify(moduleUrl('observe.mjs'))}, { namedExports: { ...observation,
      readBoard: async (_id, options = {}) => ({ ok: true, board: { ...structuredClone(input.board), ok: true,
        ...(options.includePadHeatWelding ? { padHeatWelding: {schema:'pcb-pad-heatwelding/v1',complete:true,
          pads:input.board.components.flatMap(c=>(c.pads||[]).map(p=>({id:c.componentId+':'+p.padNumber,
            heatWelding:input.mode==='heat-loss'&&!session.readSession(input.taskId).sessionId.startsWith('synthetic-cold-')
              ? {connectionMethod:'Direct-connected'}:null})))}} : {}),
        drc: input.mode === 'failed' ? [{ type: 'Connection Error' }] : [] } })
    } });
    const cliUrl = ${JSON.stringify(new URL('../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs', import.meta.url).href)};
    const cli = await import(cliUrl);
    mock.module(cliUrl, { namedExports: { ...cli, invokeFile: async (_id, file) => {
      if (file.endsWith('agent-save.js')) return { ok: true, value: { ok: true, saveReturned: true } };
      if (file.endsWith('agent-final-netlists.js')) return { ok: true, value: input.exported };
      throw Error('Unexpected native boundary: ' + file);
    } } });
    const { finalizeTask } = await import(${JSON.stringify(moduleUrl('journal.mjs'))});
    const { readState, readOperations } = await import(${JSON.stringify(moduleUrl('task.mjs'))});
    session.writeSession(input.taskId, { sessionId: 'synthetic-writer', projectPath: input.final.projectPath });
    const result = await finalizeTask(input.taskId, { constraints: input.constraints, target: input.target });
    process.stdout.write(JSON.stringify({ result, state: readState(input.taskId), operations: readOperations(input.taskId), opens, closes }));
  `;
  const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env,
      PCB_COMPLETION_TEST_INPUT: JSON.stringify({ ...input, mode, target }) },
  });
  assert.equal(child.status, 0, child.stderr + child.stdout);
  return JSON.parse(child.stdout);
}
for (const mode of ['passed', 'failed']) test('already PCB_VERIFIED task safely rechecks through READY when new audit ' + mode, t => {
  const input = frozenFixture(t);
  writeState(input.taskId, { ...input.state, status: 'FINALIZING' });
  writeState(input.taskId, { ...input.state, status: 'PCB_VERIFIED' });
  const output = isolatedFinalize(input, mode);
  assert.equal(output.result.finalStatus, mode === 'passed' ? 'PCB_VERIFIED' : 'NOT_VERIFIED', JSON.stringify(output.result));
  assert.equal(output.state.status, mode === 'passed' ? 'PCB_VERIFIED' : 'PARTIAL_SAVED');
  assert.equal(output.result.ok, mode === 'passed'); assert.equal(output.opens, 1); assert.equal(output.closes, 2);
  assert.equal(output.operations.filter(operation => operation.kind === 'finalize-recheck').length, 1);
  if (mode === 'failed') {
    assert.ok(fs.readdirSync(input.dirs.evidenceDir).some(name => name.startsWith('finalize-failed-')));
    assert.equal(JSON.parse(fs.readFileSync(input.dirs.receiptFile, 'utf8')).code, 'PCB_NOT_VERIFIED');
  }
});
test('partial finalize preserves failed close-time native evidence instead of retaining PARTIAL_VERIFIED', t => {
  const input = frozenFixture(t), output = isolatedFinalize(input, 'close-change', 'partial');
  assert.equal(output.result.finalStatus, 'NOT_VERIFIED'); assert.equal(output.result.requiredQuality.frozenNativeCurrent, false);
  assert.ok(output.result.notVerified.includes('CURRENT_FROZEN_NATIVE'));
  assert.equal(output.state.status, 'PARTIAL_SAVED');
  assert.equal(JSON.parse(fs.readFileSync(input.dirs.receiptFile, 'utf8')).finalStatus, 'NOT_VERIFIED');
});

test('finalize refuses lost thermal attributes after reopening even with identical component and copper geometry',t=>{
  const input=frozenFixture(t),output=isolatedFinalize(input,'heat-loss');
  assert.equal(output.result.finalStatus,'NOT_VERIFIED');
  assert.equal(output.result.padHeatWeldingConsistent,false);
  assert.equal(output.result.beforePhysicalHash,output.result.afterPhysicalHash);
  assert.ok(output.result.completion.blockers.some(c=>c.rule==='COLD_PAD_HEATWELDING'));
});
