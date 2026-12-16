import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {verifyReconstructedGroundCold} from '../../02-pcb-generator/assets/runtime/interactive/ground-baseline.mjs';
import {ensureTaskDirs, writeState, writeJson, appendOperation,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {buildGroundBridgePlan,verifyGroundBridgeRepair} from '../../02-pcb-generator/assets/runtime/interactive/ground-bridges.mjs';

function fixture(t) {
  const id = 'test-ground-baseline-' + crypto.randomBytes(8).toString('hex'), dirs = ensureTaskDirs(id);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-ground-baseline-'));
  t.after(() => {
    assert.ok(path.resolve(dirs.base).startsWith(path.resolve('runtime/interactive') + path.sep));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dirs.base, {recursive: true, force: true});
    fs.rmSync(root, {recursive: true, force: true});
  });
  const bind = file => ({path: file, sha256: sha256(fs.readFileSync(file))});
  const file = (name, value) => {const target = path.join(root, name); writeJson(target, value); return bind(target);};
  const constraints = {pcb: {gndByPour: true, groundNets: ['RETURN'], layers: 2, clearanceMil: 6,
    edgeClearanceMil: 10,signalWidthMil:8, groundPour: {net: 'RETURN', layers: [1, 2], insetMil: 10,accessWidthMil:8}}};
  const constraintFile = file('constraints.json', constraints);
  const bindings = {constraintsSha256: constraintFile.sha256, projectPath: path.join(root, 'board.eprj3')};
  const board = {readIntegrity: {complete: true}, copperLayers: 2,
    components: [{id: 'part', ref: 'A1', x: 100, y: 100, layerId: 1, rotationDeg: 0, pads: [
      {id: 'pad', padNumber: '1', net: 'RETURN', x: 100, y: 100, hw: 10, hh: 10, layerId: 1}]}],
    lines: [], vias: [{id: 'via', net: 'RETURN', x: 150, y: 100, diameterMil: 24, holeMil: 12}],
    solidFills: [], outline: {path: [0, 0, 'L', 0, 1000, 1000, 1000, 1000, 0, 0, 0]},
    nativeGroundRules: {defaultsOnly: true, copperClearanceMil: 10}, drc: [],
    pours: [1, 2].map(layerId => ({id: 'pour' + layerId, net: 'RETURN', layerId, fillCount: 2,
      preserveSilos: false, fillMethod: 'solid', polygon: [[10, 10, 'L', 10, 990, 990, 990, 990, 10, 10, 10]]}))};
  const close = sessionId => ({ok: true, closed: true, sessionId, raw: {status: 'closed', sessionId}});
  const evidence = {schema: 'pcb-reconstruction/v1', ok: true, status: 'RECONSTRUCTED_REQUIRES_APPROVAL',
    parentFailurePreserved: true, pendingWriteResolved: false, thermalSuccessClaimed: false, pcbVerified: false,
    preflight: {childTaskId: id, parentTaskId: 'failed-parent',
      parentState: file('parent-state.json', {status: 'RECOVERY_REQUIRED'}),
      parentJournal: file('parent-journal.json', {unresolved: true}), inputs: [constraintFile]},
    beforeBoard: structuredClone(board),
    baselineChecks: {board: structuredClone(board), placement: {ok: true}, project: {status: 'PASS'},
      netlists: Object.fromEntries(['COMPONENT_IDENTITY', 'NET_TOPOLOGY_READBACK', 'INDEPENDENT_NETLIST']
        .map(rule => [rule, {status: 'PASS'}]))},
    writerSessionClose: close('writer'), cold: {ok: true, board: structuredClone(board), coldSessionClose: close('cold')},
    savedNative: {sha256: 'a'.repeat(64)},
    review: {bindings, coldOpenConsistent: true, coldProof: {bothNativeReadbacksBound: true, postCloseNativeBound: true,
      savedNativeSha256: 'a'.repeat(64), coldNativeSha256: 'a'.repeat(64)}, files: [file('frozen-native.json', {immutable: true})]}};
  const state = {status: 'READY', revision: 0, bindings,
    reconstructedFrom: {taskId: 'failed-parent', parentFailureResolved: false, inheritedUndoHistory: false}};
  const evidenceFile = path.join(dirs.evidenceDir, 'reconstruction.json');
  const reseal = () => {
    writeJson(evidenceFile, evidence); state.reconstruction = bind(evidenceFile); writeState(id, state);
    fs.writeFileSync(dirs.operationsFile, '');
    appendOperation(id, {kind: 'reconstruction-baseline', revision: 0, parentTaskId: 'failed-parent',
      evidenceSha256: state.reconstruction.sha256, inheritedUndoHistory: false});
  };
  reseal();
  return {id, dirs, board, constraints, evidence, state, evidenceFile, reseal,
    verify: (drc = {checked: true, total: 0}, consistent = true) => verifyReconstructedGroundCold(id, board, constraints, drc, consistent)};
}

test('reconstructed ground admits current clean cold proof without invented pour commits or thermal success', t => {
  const f = fixture(t), result = f.verify();
  assert.equal(result.status, 'PASS', result.reason); assert.equal(result.padCount, 1);
  assert.equal(result.parentFailureResolved, false); assert.equal(result.inheritedUndoHistory, false);
});
test('finishing fills and nonempty rebuilt island counts preserve the admitted ground baseline', t => {
  const f = fixture(t); f.board.solidFills.push({id: 'tear', net: 'SIGNAL', layerId: 1});
  f.board.pours[0].fillCount = 10; appendOperation(f.id, {kind: 'commit', action: 'finish_copper', committedRevision: 1});
  assert.equal(f.verify().status, 'PASS');
});

for(const [label,mutate] of [['valid',()=>{}],['changed plan',f=>{const e=JSON.parse(fs.readFileSync(f.beforeFile));e.groundPlan.bridges[0].widthMil=7;writeJson(f.beforeFile,e);}],
  ['unrecorded fill',f=>f.board.solidFills.push({...f.board.solidFills[0],id:'unexpected'})],
  ['missing prepare',f=>{const rows=fs.readFileSync(f.dirs.operationsFile,'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.kind!=='prepare');fs.writeFileSync(f.dirs.operationsFile,rows.map(r=>JSON.stringify(r)+'\n').join(''));}],
  ['wrong request hash',f=>{const e=JSON.parse(fs.readFileSync(f.actFile));e.request.operationId='wrong';writeJson(f.actFile,e);}]]){
  test('reconstructed cold proof replays additive ground FILL repair: '+label,t=>{
    const f=fixture(t),before=structuredClone(f.board);
    const plan=buildGroundBridgePlan(before,f.constraints,{taskId:f.id,revision:0,net:'RETURN',bridges:[{fromId:'pad',toId:'via',layerId:1,widthMil:8}]});
    f.board.solidFills=plan.fills.map((p,i)=>({id:'bridge'+i,net:p.net,layerId:p.layerId,polygon:p.polygon,fillMode:0,widthMil:.2}));
    const request={schema:'pcb-agent-action/v1',taskId:f.id,attemptId:'a',operationId:'repair',observedRevision:0,action:'repair_ground_access',parameters:{planHash:plan.planHash,unit:'mil'}};
    const requestHash=actionRequestHash(request);f.beforeFile=path.join(f.dirs.evidenceDir,'before-repair.json');f.actFile=path.join(f.dirs.evidenceDir,'act-repair.json');
    writeJson(f.beforeFile,{board:before,constraints:f.constraints,groundPlan:plan,request});
    writeJson(f.actFile,{request,act:{ok:true},verify:verifyGroundBridgeRepair(before,f.board,plan)});
    appendOperation(f.id,{kind:'prepare',operationId:'repair',requestHash,observedRevision:0,beforePhysicalHash:physicalHash(before),beforeEvidence:'before-repair.json'});
    appendOperation(f.id,{kind:'commit',action:'repair_ground_access',operationId:'repair',requestHash,committedRevision:1,evidence:'act-repair.json',afterPhysicalHash:physicalHash(f.board)});
    mutate(f);const result=f.verify();assert.equal(result.status,label==='valid'?'PASS':'NOT_VERIFIED',result.reason);
  });
}

for (const [label, mutate] of [
  ['pad geometry', f => f.board.components[0].pads[0].x += 1],
  ['pad net', f => f.board.components[0].pads[0].net = 'OTHER'],
  ['pad identity', f => f.board.components[0].pads[0].id = 'other'],
  ['component orientation', f => f.board.components[0].rotationDeg = 90],
  ['removed ground via', f => f.board.vias.pop()],
  ['changed via hole', f => f.board.vias[0].holeMil = 13],
  ['ordinary ground LINE', f => f.board.lines.push({id: 'bad', net: 'RETURN'})],
  ['changed pour boundary', f => f.board.pours[0].polygon[0][0] += 1],
  ['empty ground layer', f => f.board.pours[0].fillCount = 0],
  ['missing ground layer', f => f.board.pours.pop()],
  ['preserved silos', f => f.board.pours[0].preserveSilos = true],
  ['overridden native rules', f => f.board.nativeGroundRules.defaultsOnly = false],
  ['native clearance drift', f => f.board.nativeGroundRules.copperClearanceMil = 5],
  ['incomplete read', f => f.board.readIntegrity.complete = false],
  ['actual native DRC error', f => f.board.drc.push({type: 'Connection Error'})],
  ['unavailable actual native DRC', f => f.board.drc = null],
  ['changed geometry commit', f => appendOperation(f.id, {kind: 'commit', action: 'repair_ground_access'})],
  ['missing admission', f => fs.writeFileSync(f.dirs.operationsFile, '')],
  ['altered reconstruction bytes', f => fs.appendFileSync(f.evidenceFile, ' ')],
  ['changed failed-parent journal', f => fs.appendFileSync(f.evidence.preflight.parentJournal.path, ' ')],
  ['changed frozen review', f => fs.appendFileSync(f.evidence.review.files[0].path, ' ')],
  ['changed project constraints', f => f.constraints.pcb.clearanceMil = 5],
]) test('rejects ' + label, t => {const f = fixture(t); mutate(f); assert.equal(f.verify().status, 'NOT_VERIFIED');});

for (const [label, mutate] of [
  ['reused cold session', f => f.evidence.cold.coldSessionClose = f.evidence.writerSessionClose],
  ['unconfirmed cold close', f => f.evidence.cold.coldSessionClose.raw.status = 'open'],
  ['missing independent netlist', f => delete f.evidence.baselineChecks.netlists.INDEPENDENT_NETLIST],
  ['non-clean baseline DRC', f => {f.evidence.baselineChecks.board.drc = [{}]; f.evidence.cold.board.drc = [{}];}],
  ['false parent settlement', f => f.evidence.pendingWriteResolved = true],
  ['inherited undo', f => f.state.reconstructedFrom.inheritedUndoHistory = true],
]) test('rejects resealed ' + label, t => {const f = fixture(t); mutate(f); f.reseal(); assert.equal(f.verify().status, 'NOT_VERIFIED');});

test('zero summary or unavailable consistency cannot replace actual clean cold evidence', t => {
  const f = fixture(t); assert.equal(f.verify({checked: false, total: 0}).status, 'NOT_VERIFIED');
  assert.equal(f.verify({checked: true, total: 0}, false).status, 'NOT_VERIFIED');
});
test('ordinary tasks retain the existing planned-ground acceptance path', t => {
  const f = fixture(t); delete f.state.reconstruction; writeState(f.id, f.state);
  assert.equal(f.verify().status, 'NOT_RUN');
});
