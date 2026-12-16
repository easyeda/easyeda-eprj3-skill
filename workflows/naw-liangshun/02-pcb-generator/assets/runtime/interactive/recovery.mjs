/** Settle interrupted writes using before-images and renderer completion receipts. */
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, actionRequestHash, sha256, stableStringify } from './protocol.mjs';
import { appendOperation, geometryHash, physicalHash, readOperations, requireState,
  taskDirs, unresolvedWrites, writeEvidence, writeState, padHeatWeldingHash,padHeatWeldingUnchanged } from './task.mjs';
import { acquireLease, processAlive, releaseLease, sessionAlive, readSession } from './session.mjs';
import { readBoard } from './observe.mjs';
import { verifyOutcome,assertDiagnosticThicknessAction } from './executor.mjs';
import { placementSourceBindingHash,markPlacementAccepted } from './placement-proof.mjs';
import { buildRules } from './guard.mjs';
import { verifyLocal,verifyLocalNativePours } from './local.mjs';
import { verifyFinishNative, saveForFinishing, readBoundNative, readBoundLayoutNative, nativeMatchesBoard } from './finishing.mjs';
import {predictPlacementGeometry} from '../workflow/lib/layout-only.mjs';
import { verifyLayoutApplication, verifyLayoutNative,verifyPlacementNativeApplication,layoutCircuitForState,projectCircuit,nativePlacementView } from './layout.mjs';
import {designatorSourceUnchanged,readDesignatorBounds,verifyDesignatorBounds,checkDesignatorPlacement,invalidateDesignatorReview} from './designator.mjs';
import { verifyRouteApplication, verifyRouteNative } from './routing.mjs';
import { verifyCopperDelta } from './copper-proof.mjs';
import {verifyRestore,settleRestoredOriginal} from './restore.mjs';
import {updateLayoutStage} from './stages.mjs';
import {bindRequiredRoutingRules,REQUIRED_ROUTING_ACTIONS} from './required-routing.mjs';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Placement-only native proofs remain usable for recovery while preserving
 * their deferred thickness status; a status string of PASS is not required. */
export function acceptsPlacementRecoveryProof(proof) {
  return proof?.ok === true && (proof.status === 'PASS'
    || proof.status === 'PLACEMENT_ONLY_NOT_VERIFIED' && proof.project?.scopeStatus === 'PLACEMENT_ONLY_NOT_VERIFIED'
      && proof.project?.strictOk === false && proof.strictOk === false);
}

export function recoveryVerificationRules(taskId,before){
  const rules=buildRules(before.constraints);
  return REQUIRED_ROUTING_ACTIONS.includes(before.request?.action)
    ?bindRequiredRoutingRules(before.board,rules,projectCircuit(taskId,before.constraints)):rules;
}

/** Only reconcile serialization drift for a committed, copper-free translation.
 * The complete native file is reversed to the before pose and checked against
 * the bound before-image. This is not permission to accept arbitrary changes.
 */
export function savedPlacementPrecisionProof(before,actual,request,raw,recordedAfterHash){
  const empty=b=>!['lines','vias','pours','solidFills'].some(k=>b[k]?.length);
  if(!empty(before)||!empty(actual)||!['move_component','place_component'].includes(request.action))return false;
  const target=before.components.find(c=>request.target.componentId?c.componentId===request.target.componentId:c.ref===request.target.ref);
  const after=actual.components.find(c=>c.componentId===target?.componentId),p=request.parameters;
  if(!target||!after||(p.rotationDeg??target.rotationDeg)!==target.rotationDeg||(p.layerId??target.layerId)!==target.layerId)return false;
  const expected=structuredClone(before),t=expected.components.find(c=>c.componentId===target.componentId);
  t.x=p.x;t.y=p.y;
  if(![geometryHash(expected),geometryHash(expected,{legacyAngles:true})].includes(recordedAfterHash)||actual.components.length!==expected.components.length)return false;
  const n=x=>typeof x==='number'?Math.round(x*10000)/10000:Array.isArray(x)?x.map(n):x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,n(v)])):x;
  if(geometryHash(n(expected))!==geometryHash(n(actual)))return false;
  if(physicalHash({...before,components:[]},{nativePrecision:true})!==physicalHash({...actual,components:[]},{nativePrecision:true}))return false;
  for(const c of expected.components){const a=actual.components.find(x=>x.componentId===c.componentId&&x.ref===c.ref);
    if(!a||Math.abs(c.x-a.x)>.000051||Math.abs(c.y-a.y)>.000051||Math.abs((((c.rotationDeg-a.rotationDeg)%360)+540)%360-180)>.000001||c.layerId!==a.layerId||c.locked!==a.locked)return false;}
  if(!nativeMatchesBoard(raw,actual))return false;
  const reversed=predictPlacementGeometry(raw,{[target.ref]:{x:target.x,y:target.y,rotation:target.rotationDeg,layer:target.layerId}});
  return nativeMatchesBoard(reversed,before);
}

/** Unexpected side effects are blocked. Native merges require a separate copper proof. */
export function unaffectedObjectsMatch(before, after, request, plans = {}) {
  if(plans.restorePlan)return verifyRestore(after,plans.restorePlan).ok;
  if (['create_segment','connect_path','create_via'].includes(request.action)) return verifyCopperDelta(before,after,request).ok;
  if (request.action === 'apply_layout') return verifyLayoutApplication(before, after, plans.layoutPlan).ok;
  if (request.action === 'apply_route') return verifyRouteApplication(before, after, plans.routePlan).ok;
  if (request.action === 'replace_copper') return verifyLocal(before, after, plans.localPlan,{groundRebuilt:plans.groundRebuilt===true,creationInventory:plans.creationInventory}).ok;
  if (request.action === 'finish_copper') {
    return verifyOutcome(before, after, request, { finishPlan: plans.finishPlan,groundRebuilt:plans.groundRebuilt===true }).ok;
  }
  if(['apply_pours','repair_ground_access'].includes(request.action))return verifyOutcome(before,after,request,{groundPlan:plans.groundPlan,groundRebuilt:plans.groundRebuilt===true}).ok;
  if(request.action==='modify_pad_heatwelding')return verifyOutcome(before,after,request,plans).ok;
  if(['move_component','place_component'].includes(request.action)&&plans.placementSourceBinding)
    return verifyOutcome(before,after,request,plans).ok;
  const a = structuredClone(before), b = structuredClone(after);
  if (['move_component', 'place_component'].includes(request.action)) {
    const target = request.target;
    const other = (c) => !(target.componentId ? c.componentId === target.componentId : c.ref === target.ref);
    a.components = a.components.filter(other); b.components = b.components.filter(other);
  } else {
    const expected = request.action === 'create_segment' ? [1, 0]
      : request.action === 'create_via' ? [0, 1]
      : request.action === 'connect_path' ? [request.parameters.segments.length, (request.parameters.vias || []).length] : null;
    if (expected && ((b.lines || []).length - (a.lines || []).length !== expected[0]
      || (b.vias || []).length - (a.vias || []).length !== expected[1]
      || (b.pours || []).length !== (a.pours || []).length)) return false;
    for (const field of ['lines', 'vias', 'pours']) {
      const beforeIds = new Set((a[field] || []).map((x) => x.id));
      const existing = (b[field] || []).filter((x) => beforeIds.has(x.id));
      if (existing.length !== beforeIds.size) return false;
      b[field] = existing;
    }
  }
  return physicalHash(a,{nativePrecision:true,canonicalAngles:true}) === physicalHash(b,{nativePrecision:true,canonicalAngles:true});
}

export async function resolvePendingWrites(taskId,{constraints={}}={}) {
  let state = requireState(taskId);
  const ops = readOperations(taskId);let pending = unresolvedWrites(ops);
  const owner = pending.find((p) => p.pid !== process.pid && processAlive(p.pid));
  if (owner) return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '原执行进程仍存活，禁止结算或接管', pid: owner.pid };
  const lease = acquireLease(taskId, { takeover: true });
  if (!lease.ok) return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: lease.message };
  try {
    const heatPending=pending.some(p=>p.action==='modify_pad_heatwelding'),lastCommit=[...ops].reverse().find(r=>r.kind==='commit');
    const actual = await readBoard(taskId,{includePadHeatWelding:heatPending||!!lastCommit?.afterPadHeatWeldingHash});
    if (!actual.ok || actual.board.readIntegrity?.complete === false) {
      return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '对账需要完整的实际板读回；先 resume 恢复会话', detail: actual };
    }
    const board = actual.board, resolutions = [];
    try{assertDiagnosticThicknessAction(taskId,null,constraints,state,{board});}
    catch(error){return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'诊断授权或当前叠层绑定未通过；保留未结算写入并禁止提交',
      scopeStatus:'DIAGNOSTIC_ROUTING_NOT_VERIFIED',pcbVerified:false,manufacturingAllowed:false,
      detail:String(error.message||error),actualHash:physicalHash(board),unresolved:pending.map(p=>p.operationId)};}
    // A crash after a verified restore commit must not strand the original failed operation.
    for(const c of ops.filter(x=>x.kind==='commit'&&x.action==='restore_uncertain')){
      const prep=ops.find(x=>x.kind==='prepare'&&x.operationId===c.operationId),image=prep?.beforeEvidence&&read(path.join(taskDirs(taskId).evidenceDir,prep.beforeEvidence));
      if(image?.restorePlan&&pending.some(x=>x.operationId===image.restorePlan.originalOperationId)&&verifyRestore(board,image.restorePlan).ok)settleRestoredOriginal(taskId,image.restorePlan,board,c.evidence);
    }
    pending=unresolvedWrites(readOperations(taskId));
    const last = [...ops].reverse().find((r) => r.kind === 'commit');
    if (last && last.committedRevision > state.revision) {
      if (!last.afterPhysicalHash || last.afterPhysicalHash !== physicalHash(board)
        ||last.afterPadHeatWeldingHash&&last.afterPadHeatWeldingHash!==padHeatWeldingHash(board)) {
        return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '已提交日志与实际板不一致，不能补写 state' };
      }
      state = { ...state, revision: last.committedRevision, geometryHash: geometryHash(board), status: 'ACTIVE',
        lastOperationId: last.operationId, counts: { ...state.counts,
          accepted: ops.filter((r) => r.kind === 'commit').length } };
      const committedTarget=last.diff?.ref?{ref:last.diff.ref}:ops.find(r=>r.kind==='prepare'&&r.operationId===last.operationId)?.target;
      state=markPlacementAccepted(state,last.action,committedTarget,board);
      const committedRequest=ops.find(r=>r.kind==='prepare'&&r.operationId===last.operationId);
      state=invalidateDesignatorReview(state,committedRequest||{});
      writeState(taskId, state);
      resolutions.push({ operationId: last.operationId, verdict: 'STATE_REPAIRED_FROM_COMMIT' });
    }
    for (const p of pending) {
      const dispatch = [...ops].reverse().find((r) => r.kind === 'dispatch' && r.dispatchId === p.dispatchId);
      let completed = !dispatch,executionReceipt=null;
      if (dispatch) {
        const finishedFile = p.executionFinished && path.join(taskDirs(taskId).evidenceDir, p.executionFinished);
        if (finishedFile && fs.existsSync(finishedFile)) {
          const done = read(finishedFile);
          completed = done.finished === true && done.dispatchId === p.dispatchId
            && done.requestHash === p.requestHash && done.taskId === taskId;
          if(completed)executionReceipt=done;
        }
        if (!completed && readSession(taskId)?.sessionId !== dispatch.sessionId) {
          const old = await sessionAlive(dispatch.sessionId);
          completed = !old.ok && ['CLOSED_FLAG', 'NOT_LISTED'].includes(old.reason);
        }
      }
      if (!p.beforeEvidence) {
        resolutions.push({ operationId: p.operationId, verdict: 'UNKNOWN', reason: '缺少写前证据' });
        continue;
      }
      const before = read(path.join(taskDirs(taskId).evidenceDir, p.beforeEvidence));
      if (physicalHash(before.board) !== p.beforePhysicalHash) throw new Error('写前证据哈希不匹配');
      let heatSourceAfter=null;
      if(p.action==='modify_pad_heatwelding'){
        try{
          const binding=before.heatBinding,{sha256:bindingHash,...body}=binding||{};
          if(!binding||!p.heatBindingHash||bindingHash!==p.heatBindingHash||bindingHash!==sha256(stableStringify(body))
            ||p.beforePadHeatWeldingHash!==padHeatWeldingHash(before.board)||p.requestHash!==actionRequestHash(before.request))throw Error('Missing or mismatched heat prepare binding');
          heatSourceAfter=readBoundNative(taskId,board).raw;
        }catch(error){resolutions.push({operationId:p.operationId,verdict:'UNKNOWN',reason:String(error.message||error)});continue;}
      }
      let unchanged = p.action==='modify_pad_heatwelding'
        ?padHeatWeldingUnchanged(before.board,board,before.heatBinding,heatSourceAfter):physicalHash(board) === p.beforePhysicalHash;
      let designatorSourceAfter=null;
      if(before.request?.parameters?.designator){
        await saveForFinishing(taskId);designatorSourceAfter=readBoundLayoutNative(taskId,board).raw;
        unchanged=unchanged&&designatorSourceUnchanged(before.placementSourceBinding,designatorSourceAfter);
      }
      /* Renderer completion receipts are strongly preferred. If a process died
         after a source-level single-object write but before its receipt was
         written, the actual board can still prove the exact requested result:
         only the one target changed, all other geometry is byte-equivalent, and
         the target pose exactly matches the request. A closed old session is
         required; this path never retries or fabricates a write. */
      if (!completed && p.executionContract!=='pcb-source-layout/v2' && !unchanged && p.beforeEvidence && ['move_component','place_component'].includes(p.action)
          && before.request && p.requestHash === actionRequestHash(before.request)
          && physicalHash({...before.board,components:[]},{nativePrecision:true}) === physicalHash({...board,components:[]},{nativePrecision:true})) {
        const target = before.board.components.find(c => p.action ? (before.request.target?.componentId ? c.componentId === before.request.target.componentId : c.ref === before.request.target.ref) : false);
        const afterTarget = target && board.components.find(c => c.componentId === target.componentId && c.ref === target.ref);
        const reqP = before.request.parameters || {};
        const sameOthers = target && before.board.components.length === board.components.length
          && before.board.components.every(c => c.componentId === target.componentId ? true : (() => {
            const a = board.components.find(x => x.componentId === c.componentId && x.ref === c.ref);
            return !!a && Math.abs(a.x-c.x) <= 0.00011 && Math.abs(a.y-c.y) <= 0.00011
              && Math.abs((((a.rotationDeg-c.rotationDeg)%360)+540)%360-180) <= 0.00011
              && a.layerId === c.layerId && a.locked === c.locked;
          })());
        const exactPose = afterTarget && Math.abs(afterTarget.x-reqP.x) <= 0.00011 && Math.abs(afterTarget.y-reqP.y) <= 0.00011
          && Math.abs((((afterTarget.rotationDeg-(reqP.rotationDeg??target.rotationDeg))%360)+540)%360-180) <= 0.00011
          && afterTarget.layerId === (reqP.layerId ?? target.layerId);
        if (sameOthers && exactPose && before.request.action === p.action) {
          completed = true;
          appendOperation(taskId,{kind:'renderer-receipt-missing',at:new Date().toISOString(),operationId:p.operationId,
            recoveredBy:'actual-native-pose-and-protected-geometry',beforeEvidence:p.beforeEvidence,actualGeometryHash:geometryHash(board)});
        }
      }
      if (!completed) {
        resolutions.push({ operationId: p.operationId, verdict: 'UNKNOWN', reason: '执行尚未确认结束或缺少写前证据' });
        continue;
      }
      // Reconcile must recompute against the actual board with the current verifier; never trust an older verdict file.
      let placementSourceAfter=null;
      if(p.placementSourceBindingHash||before.placementSourceBinding){
        if(!p.placementSourceBindingHash||placementSourceBindingHash(before.placementSourceBinding)!==p.placementSourceBindingHash)throw Error('写前源绑定哈希与prepare不符');
        if(designatorSourceAfter)placementSourceAfter=designatorSourceAfter;
        else {await saveForFinishing(taskId);placementSourceAfter=readBoundLayoutNative(taskId,board).raw;}
      }
      if(p.placementContextHash||before.placementContext){
        if(!before.placementContext||!p.placementContextHash||sha256(stableStringify(before.placementContext))!==p.placementContextHash)throw Error('写前增量布局上下文与prepare哈希不符');
        if(!placementSourceAfter||!before.placementSourceBinding)throw Error('增量布局恢复缺少原生源双读回绑定');
      }
      let recoveryRules,requiredRuleError;
      try{recoveryRules=recoveryVerificationRules(taskId,before);}
      catch(error){requiredRuleError={code:error.code||'CONSTRAINT_VIOLATION',message:error.message,detail:error.detail};}
      const verify = before.restorePlan?verifyRestore(board,before.restorePlan):requiredRuleError
        ?{ok:false,message:'恢复时必需布线规则绑定失败',diff:{requiredRuleError}}
        :verifyOutcome(before.board, board, before.request, {...before,placementSourceAfter,heatSourceAfter,
          heatSaved:executionReceipt?.heatSaved===true&&executionReceipt?.heatBindingHash===before.heatBinding?.sha256,
          groundRebuilt:executionReceipt?.groundRebuilt===true,created:executionReceipt?.created}, recoveryRules);
      if(verify.ok&&before.request.parameters?.designator){
        const captured=before.placementContext?.designatorBounds;
        if(!captured){verify.ok=false;verify.message='Missing bound native text before-image';}
        else {
          const actual=await readDesignatorBounds(taskId,placementSourceAfter,{forceIds:[before.request.parameters.designator.attributeId]});
          const proof=verifyDesignatorBounds(captured,actual,before.request,verify.diff.sourceProof);verify.diff.designatorProof=proof;
          if(!proof.ok){verify.ok=false;verify.message=proof.message;}
          else {
            const circuit=layoutCircuitForState(taskId,before.constraints,state,{layoutOnly:true}),view=nativePlacementView(board,placementSourceAfter,circuit);
            const attr=actual.items.find(x=>x.id===before.request.parameters.designator.attributeId);
            const q={...before.request,parameters:{...before.request.parameters,designator:{...before.request.parameters.designator,expectedAttributeSha256:attr.attributeSha256}}};
            proof.clearance=checkDesignatorPlacement(view,q,actual);
            if(!proof.clearance.ok){verify.ok=false;verify.message='Saved native text clearance failed during reconcile';}
          }
        }
      }
      if(before.routeRestorePlan){verify.ok=board.lines.length===0&&board.vias.length===0&&physicalHash(board,{nativePrecision:true})===before.routeRestorePlan.beforePhysicalHash;}
      if (before.finishPlan && verify.ok) {
        await saveForFinishing(taskId);
        verify.diff.nativeProof = verifyFinishNative(taskId, board, before.constraints);
        verify.ok = verify.diff.nativeProof.status === 'PASS';
      }
      if(before.placementContext&&verify.ok){
        const circuit=layoutCircuitForState(taskId,before.constraints,state,{layoutOnly:true});
        verify.diff.nativeProof=verifyPlacementNativeApplication(before.placementContext.raw,placementSourceAfter,circuit,before.request,
          {coordSources:before.placementContext.coordSources,beforeBoard:before.board,afterBoard:board,taskId});
        verify.ok=acceptsPlacementRecoveryProof(verify.diff.nativeProof);
      }
      if ((before.layoutPlan || ['move_component','place_component'].includes(before.request.action)&&!before.placementContext) && verify.ok) {
        await saveForFinishing(taskId);
        verify.diff.nativeProof = verifyLayoutNative(taskId, board, before.constraints);
        verify.ok = verify.diff.nativeProof.status === 'PASS';
      }
      if (before.routePlan && verify.ok) {
        await saveForFinishing(taskId);
        verify.diff.nativeProof = verifyRouteNative(taskId, board, before.routePlan);
        verify.ok = verify.diff.nativeProof.status === 'PASS';
      }
      let localNativeOk=true;
      if(before.localPlan?.pourProtection){
        await saveForFinishing(taskId);
        localNativeOk=verifyLocalNativePours(before.localPlan,readBoundNative(taskId,board).raw);
      }
      const protectedOk = localNativeOk&&unaffectedObjectsMatch(before.board, board, before.request,
        {...before,placementSourceAfter,heatSourceAfter,heatSaved:executionReceipt?.heatSaved===true&&executionReceipt?.heatBindingHash===before.heatBinding?.sha256,
          groundRebuilt:executionReceipt?.groundRebuilt===true,creationInventory:executionReceipt?.created});
      const rolledBack = before.localPlan && verifyLocal(before.board, board, before.localPlan,
        { rollback: true,groundRebuilt:executionReceipt?.groundRebuilt===true,creationInventory:executionReceipt?.restored });
      if(rolledBack&&!localNativeOk)rolledBack.ok=false;
      // apply_route is two native stages: vias first, then exact LINE adaptation.
      // A via-only board is a verified intermediate state, not an unknown write.
      const routeViaPartial = before.routePlan && !before.board.lines.length && !board.lines.length
        && verifyRouteApplication(before.board,board,before.routePlan,{linesPending:true}).ok;
      const verdict = unchanged ? 'NOT_EXECUTED' : routeViaPartial ? 'APPLY_ROUTE_PARTIAL_VERIFIED'
        : (rolledBack?.ok ? 'ROLLED_BACK' : (verify.ok && protectedOk ? 'FULLY_EXECUTED' : 'PARTIAL_OR_UNKNOWN'));
      const evidence = 'reconcile-' + p.dispatchId + '.json';
      writeEvidence(taskId, evidence, { at: new Date().toISOString(), operationId: p.operationId,
        verdict, verify, protectedOk, actualHash: physicalHash(board), board,
        ...(['replace_copper','repair_ground_access','finish_copper'].includes(p.action)?{request:before.request,afterBoard:board,executionReceipt,
          act:{ok:executionReceipt?.ok===true,groundRebuilt:executionReceipt?.groundRebuilt===true,created:executionReceipt?.created}}:{}) });
      if (verdict === 'FULLY_EXECUTED') {
        assertDiagnosticThicknessAction(taskId,before.request,constraints,state,{board});
        const committedRevision = state.revision + 1;
        appendOperation(taskId, { kind: 'commit', at: new Date().toISOString(), operationId: p.operationId,
          requestHash: p.requestHash, action: p.action, committedRevision, observedRevision: p.observedRevision,
          diff: verify.diff, recovered: true, evidence, afterPhysicalHash: physicalHash(board),
          ...(p.action==='modify_pad_heatwelding'?{afterPadHeatWeldingHash:padHeatWeldingHash(board)}:{}) });
        state = { ...invalidateDesignatorReview(state,before.request), revision: committedRevision, geometryHash: geometryHash(board),
          ...(p.action==='modify_pad_heatwelding'?{padHeatWeldingHash:padHeatWeldingHash(board)}:{}),
          lastOperationId: p.operationId, counts: { ...state.counts, accepted: (state.counts.accepted || 0) + 1 } };
        state=markPlacementAccepted(state,p.action,before.request.target,board);
        if(before.restorePlan)settleRestoredOriginal(taskId,before.restorePlan,board,evidence);
      } else if (verdict === 'APPLY_ROUTE_PARTIAL_VERIFIED') {
        appendOperation(taskId,{kind:'route-via-partial',at:new Date().toISOString(),operationId:p.operationId,
          requestHash:p.requestHash,action:p.action,planHash:before.routePlan.planHash,evidence,afterPhysicalHash:physicalHash(board)});
        state={...state,revision:state.revision+1,geometryHash:geometryHash(board),status:'ACTIVE',lastOperationId:p.operationId,
          counts:{...state.counts,accepted:(state.counts.accepted||0)+1}};
      } else if (verdict === 'NOT_EXECUTED' || verdict === 'ROLLED_BACK') {
        if (verdict === 'ROLLED_BACK') appendOperation(taskId, { kind: 'rollback', at: new Date().toISOString(),
          operationId: p.operationId, verified: true, removedLineIds: before.localPlan.beforeLines.map(l=>l.id),
          restoredLineIds: rolledBack.diff.createdLineIds, removedViaIds:(before.localPlan.beforeVias||[]).map(v=>v.id),
          restoredViaIds:rolledBack.diff.createdViaIds, evidence, afterPhysicalHash: physicalHash(board) });
        appendOperation(taskId, { kind: 'reject', at: new Date().toISOString(), operationId: p.operationId,
          requestHash: p.requestHash, action: p.action, code: ERROR_CODES.WRITE_UNCERTAIN,
          recovered: true, verdict, evidence });
        state = { ...state, counts: { ...state.counts, rejected: (state.counts.rejected || 0) + 1 } };
      }
      resolutions.push({ operationId: p.operationId, verdict, evidence });
    }
    // route-via-partial is a separately verified terminal stage. It must
    // remain visible in the operation log but no longer blocks the next stage.
    let remaining = unresolvedWrites(readOperations(taskId));
    if(remaining.length&&remaining.every(p=>p.action==='apply_route'))remaining=remaining.filter(p=>!readOperations(taskId).some(r=>r.kind==='route-via-partial'&&r.operationId===p.operationId));
    const currentOps = readOperations(taskId);
    const accepted = currentOps.filter((r) => r.kind === 'commit').length;
    const rejected = currentOps.filter((r) => r.kind === 'reject').length;
    const deduplicated = currentOps.filter((r) => r.kind === 'deduplicated').length;
    state.counts = { ...state.counts, accepted, rejected, deduplicated,
      actions: accepted + rejected + deduplicated + remaining.length };
    if(!remaining.length&&!resolutions.length&&geometryHash(board)!==state.geometryHash&&last?.committedRevision===state.revision
      &&['move_component','place_component'].includes(last.action)){
      const prep=ops.find(x=>x.kind==='prepare'&&x.operationId===last.operationId);
      try {
        const image=read(path.join(taskDirs(taskId).evidenceDir,prep.beforeEvidence)),done=read(path.join(taskDirs(taskId).evidenceDir,last.evidence));
        if(physicalHash(image.board)===prep.beforePhysicalHash&&actionRequestHash(image.request)===prep.requestHash
          &&actionRequestHash(done.request)===prep.requestHash&&done.verify?.ok&&done.afterHash===state.geometryHash){
          await saveForFinishing(taskId);const {raw}=readBoundNative(taskId,board);
          if(savedPlacementPrecisionProof(image.board,board,image.request,raw,state.geometryHash)){
            const evidence='saved-precision-'+Date.now()+'.json',previousHash=state.geometryHash;
            writeEvidence(taskId,evidence,{operationId:last.operationId,beforeEvidence:prep.beforeEvidence,previousHash,board,
              geometryHash:geometryHash(board),scope:'committed-copper-free-translation-native-reverse-proof'});
            state.geometryHash=geometryHash(board);
            appendOperation(taskId,{kind:'saved-precision-reconcile',at:new Date().toISOString(),operationId:last.operationId,revision:state.revision,previousHash,geometryHash:state.geometryHash,evidence});
            resolutions.push({operationId:last.operationId,verdict:'SAVED_PRECISION_RECONCILED',evidence});
          }
        }
      }catch { /* Missing or mismatched native proof keeps recovery blocked. */ }
    }
    const consistent = !remaining.length && (resolutions.length > 0 || geometryHash(board) === state.geometryHash);
    state.status = consistent ? 'READY' : 'RECOVERY_REQUIRED';
    state=updateLayoutStage(state,board);writeState(taskId, state);
    return { ok: consistent, code: consistent ? undefined : ERROR_CODES.RECOVERY_REQUIRED,
      revision: state.revision, resolutions, unresolved: remaining.map((p) => p.operationId),
      message: consistent ? '已按实际读回结算；未重新执行任何原生修改' : '存在部分写入、运行中操作或未登记变更，继续阻断写入' };
  } finally { releaseLease(taskId); }
}


