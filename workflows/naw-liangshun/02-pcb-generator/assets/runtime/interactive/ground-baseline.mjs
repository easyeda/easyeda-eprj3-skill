/** Cold ground proof for an explicitly reconstructed, unchanged copper baseline. */
import fs from 'node:fs';
import path from 'node:path';
import {sha256, stableStringify,actionRequestHash} from './protocol.mjs';
import {requireState, readOperations, taskDirs, physicalHash} from './task.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';
import {buildRules} from './guard.mjs';
import {parseSimpleOutline, outlinePolygonInset} from '../scripts/pcb-simple-outline.mjs';
import {groundPadBindings} from '../scripts/pcb-ground-access.mjs';
import {buildGroundBridgePlan,isGroundBridgePlan,verifyGroundBridgeRepair} from './ground-bridges.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
const equal = (a, b) => stableStringify(a) === stableStringify(b);
const hash = file => sha256(fs.readFileSync(file));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const cleanDrc = board => {
  const items = Array.isArray(board?.drc) ? board.drc : board?.drc?.items ?? board?.drc?.errors;
  return !board?.drcError && !board?.drcUnavailable && Array.isArray(items) && items.length === 0;
};
const physical = board => physicalHash(board, {nativePrecision: true, canonicalAngles: true});
// Finishing may add verified FILLs and rebuild poured islands, not change their definitions.
const protectedPhysical = board => physical({...board, solidFills: [],
  pours: (board.pours || []).map(({fillCount, ...pour}) => pour)});

export function verifyReconstructedGroundCold(taskId, board, constraints, drc, coldConsistent) {
  const state = requireState(taskId);
  if (!state.reconstruction) return {status: 'NOT_RUN', reason: 'No reconstructed ground baseline'};
  try {
    const dirs = taskDirs(taskId), reference = state.reconstruction;
    need(path.resolve(reference.path) === path.join(dirs.evidenceDir, 'reconstruction.json')
      && hash(reference.path) === reference.sha256, 'Reconstruction evidence changed or is outside this task');
    const evidence = read(reference.path), records = readOperations(taskId);
    const admissions = records.filter(record => record.kind === 'reconstruction-baseline');
    need(admissions.length === 1 && admissions[0].revision === 0
      && admissions[0].evidenceSha256 === reference.sha256
      && admissions[0].inheritedUndoHistory === false, 'Missing unique reconstruction admission');
    need(evidence.schema === 'pcb-reconstruction/v1' && evidence.ok === true
      && evidence.status === 'RECONSTRUCTED_REQUIRES_APPROVAL'
      && evidence.preflight?.childTaskId === taskId
      && evidence.preflight?.parentTaskId === state.reconstructedFrom?.taskId
      && admissions[0].parentTaskId === state.reconstructedFrom?.taskId
      && evidence.parentFailurePreserved === true && evidence.pendingWriteResolved === false
      && evidence.thermalSuccessClaimed === false && evidence.pcbVerified === false
      && state.reconstructedFrom?.parentFailureResolved === false
      && state.reconstructedFrom?.inheritedUndoHistory === false, 'Reconstruction provenance is incomplete');
    for (const binding of [evidence.preflight.parentState, evidence.preflight.parentJournal,
      ...evidence.preflight.inputs]) need(binding?.path && hash(binding.path) === binding.sha256,
        'Parent failure or reconstruction input changed');
    const pcb = constraints.pcb || constraints, rules = buildRules(constraints), net = pcb.groundPour?.net;
    const constraintFile = evidence.preflight.inputs.find(binding => binding.sha256 === state.bindings.constraintsSha256);
    need(constraintFile && equal(read(constraintFile.path), constraints)
      && equal(evidence.review?.bindings, state.bindings), 'Current inputs differ from reconstruction');
    need(pcb.gndByPour === true && rules.groundNets.size === 1 && rules.groundNets.has(net),
      'Only one explicit pour-only ground is supported');
    const layers = board.copperLayers === 2 ? [1, 2] : board.copperLayers === 4 ? [1, 2, 15, 16] : null;
    need(layers && equal([...(pcb.groundPour.layers || [])].sort((a, b) => a - b), layers),
      'Ground must cover all declared copper layers');
    const baseline = evidence.baselineChecks?.board, cold = evidence.cold;
    need(baseline?.readIntegrity?.complete === true && evidence.beforeBoard?.readIntegrity?.complete === true
      && physical(baseline) === physical(evidence.beforeBoard) && physical(baseline) === physical(cold?.board),
      'Reconstruction cold board is incomplete or inconsistent');
    need(cold.ok === true && confirmedSessionClose(evidence.writerSessionClose, evidence.writerSessionClose?.sessionId)
      && confirmedSessionClose(cold.coldSessionClose, cold.coldSessionClose?.sessionId)
      && evidence.writerSessionClose.sessionId !== cold.coldSessionClose.sessionId
      && evidence.review.coldOpenConsistent === true
      && evidence.review.coldProof?.bothNativeReadbacksBound === true
      && evidence.review.coldProof?.postCloseNativeBound === true
      && evidence.review.coldProof.savedNativeSha256 === evidence.savedNative?.sha256
      && evidence.review.coldProof.coldNativeSha256 === evidence.savedNative.sha256, 'Reconstruction cold lifecycle is unproven');
    need(evidence.baselineChecks.placement?.ok === true && evidence.baselineChecks.project?.status === 'PASS'
      && ['COMPONENT_IDENTITY', 'NET_TOPOLOGY_READBACK', 'INDEPENDENT_NETLIST']
        .every(rule => evidence.baselineChecks.netlists?.[rule]?.status === 'PASS')
      && cleanDrc(baseline) && cleanDrc(cold.board), 'Reconstruction lacks independent clean cold acceptance');
    need(Array.isArray(evidence.review.files) && evidence.review.files.length > 0
      && evidence.review.files.every(binding => hash(binding.path) === binding.sha256), 'Frozen reconstruction review changed');
    const commits=records.filter(record=>record.kind==='commit');
    need(!(baseline.solidFills || []).length && commits
      .every(record => ['finish_copper','repair_ground_access'].includes(record.action)), 'Baseline ground proof supports finishing and bound additive ground fills only');
    let replay=board;
    for(const commit of [...commits].reverse()){
      if(commit.action==='finish_copper')continue;
      const prepares=records.filter(r=>r.kind==='prepare'&&r.operationId===commit.operationId&&r.requestHash===commit.requestHash);
      need(prepares.length===1,'Ground FILL repair lacks a unique before-image');
      const prep=prepares[0],safe=name=>{
        need(typeof name==='string'&&path.basename(name)===name,'Ground repair evidence is outside this task');
        return read(path.join(dirs.evidenceDir,name));
      };
      const before=safe(prep.beforeEvidence),plan=before.groundPlan,request=before.request,act=safe(commit.evidence);
      need(isGroundBridgePlan(plan)&&request?.action==='repair_ground_access'&&request.taskId===taskId
        &&request.operationId===commit.operationId&&actionRequestHash(request)===commit.requestHash
        &&request.parameters?.planHash===plan.planHash&&plan.taskId===taskId&&plan.revision===prep.observedRevision
        &&commit.committedRevision===plan.revision+1&&request.observedRevision===plan.revision
        &&physicalHash(before.board)===prep.beforePhysicalHash&&physicalHash(replay)===commit.afterPhysicalHash
        &&equal(before.constraints,constraints)&&act.verify?.ok===true&&act.act?.ok===true
        &&equal(act.request,request)&&actionRequestHash(act.request)===commit.requestHash,'Ground FILL repair evidence or commit binding differs');
      const rebuilt=buildGroundBridgePlan(before.board,constraints,{taskId,revision:plan.revision,net:plan.net,bridges:plan.bridges});
      need(equal(rebuilt,plan)&&verifyGroundBridgeRepair(before.board,replay,plan).ok,'Ground FILL repair cannot be independently replayed');
      replay=before.board;
    }
    need(board.readIntegrity?.complete === true && coldConsistent === true && cleanDrc(board)
      && drc?.checked === true && drc.total === 0, 'Current cold read, DRC or save consistency is unproven');
    need(protectedPhysical(board) === protectedPhysical(baseline), 'Protected baseline geometry changed');
    const outline = parseSimpleOutline(board.outline), minimumInset = Math.max(rules.edgeClearanceMil, pcb.groundPour.insetMil);
    need(outline.ok && Number.isFinite(minimumInset) && minimumInset > 0
      && board.pours.length === layers.length
      && layers.every(layer => board.pours.filter(pour => pour.net === net && pour.layerId === layer
        && pour.fillCount > 0 && pour.fillMethod === 'solid' && pour.preserveSilos === false).length === 1),
      'Ground layers are missing, empty or use unsupported fill settings');
    for (const pour of board.pours) {
      const boundary = parseSimpleOutline(pour.polygon);
      const inset = boundary.ok ? outlinePolygonInset(outline, boundary.points) : null;
      need(inset !== null && inset >= minimumInset - 1e-7, 'Ground boundary violates actual board inset');
    }
    need(board.lines.every(line => line.net !== net) && board.nativeGroundRules?.defaultsOnly === true
      && board.nativeGroundRules.copperClearanceMil >= rules.clearanceMil, 'Ground LINE or unsupported native clearance rules');
    const pads = groundPadBindings(board.components.flatMap(component => (component.pads || [])
      .filter(pad => pad.net === net).map(pad => ({...pad, k: component.ref + ':' + pad.padNumber, ref: component.ref,
        id: pad.nativeMechanical?.fields?.primitiveId ?? pad.id}))));
    need(pads.length > 0, 'No physical ground pads');
    return {status: 'PASS', net, padCount: pads.length, readback: true, padMatch: true, padGeometryMatch: true,
      nativeDrcClean: true, coldConsistent: true, proofSource: 'reconstructed-baseline-with-current-cold-native-DRC',
      baselineEvidence: reference, protectedGeometryUnchanged: true, inheritedUndoHistory: false,
      parentFailureResolved: false, scope: 'Unchanged reconstructed pads, copper, pour definitions and native rules; current filled layers and clean cold DRC; no independent poured-island solver'};
  } catch (error) {
    return {status: 'NOT_VERIFIED', reason: String(error.message || error),
      proofSource: 'reconstructed-ground-baseline', parentFailureResolved: false};
  }
}
