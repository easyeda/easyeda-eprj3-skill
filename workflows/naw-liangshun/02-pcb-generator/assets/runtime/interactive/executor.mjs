/**
 * executor.mjs —— 受控执行、写后读回、失败对账（M2 / M3）
 *
 * 一次动作的闭环（设计文档 5.2）：
 *   ① 核对任务状态、写租约、revision、operationId 幂等
 *   ② 读当前板状态（观察事实），用 guard 做准入检查
 *   ③ 落盘 prepare 记录（opId/请求哈希/写前快照）——先记后写
 *   ④ 通过官方 CLI 执行
 *   ⑤ 读回实际对象，比较「预期 vs 实际」
 *   ⑥ 通过才提交日志并推进 revision；否则进入恢复/对账
 *
 * 三条不许妥协的规则：
 *   - API 返回成功 ≠ 完成。必须读回（UR-29）。
 *   - 原生会合并同网导线。所以除了新 ID，还要比较受影响网络的铜箔净变化。
 *   - CLI 超时不取消操作。超时后只对账，绝不自动重发。
 */
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { invokeFile,invokeFileArgs } from '../workflow/lib/lceda.mjs';
import {
  ERROR_CODES, ProtocolError, actionRequestHash, sha256, stableStringify,
} from './protocol.mjs';
import {
  assertRevision, assertWritable, appendOperation, checkIdempotency,
  evidencePath, geometryHash, readOperations, readState, requireState, writeEvidence, writeJson, writeState,
  assertNoPendingWrites, physicalHash, padHeatWeldingHash, bindPadHeatWelding, verifyPadHeatWelding,
} from './task.mjs';
import { acquireLease, releaseLease, requireWriterSession } from './session.mjs';
import { readBoard } from './observe.mjs';
import { buildRules, checkPlacement, checkSegment, checkVia,postViaNeckBudgetChecks } from './guard.mjs';
import {prepareFanoutRules} from './fanout-cache.mjs';
import {needsNativeHoleBinding} from './fanout.mjs';
import { validateCustomPath } from './candidates.mjs';
import { readFault, faultPause } from './faults.mjs';
import { loadGroundPlan, verifyGroundApplication, verifyGroundAccessRepair } from './ground.mjs';
import { verifyComponentMove, createPlacementSourceBinding, markPlacementAccepted } from './placement-proof.mjs';
import { loadLocalPlan, verifyLocal,verifyLocalNativePours } from './local.mjs';
import { saveForFinishing, buildFinishPlan, verifyFinish, verifyFinishNative,readBoundNative,readBoundLayoutNative,nativeFile } from './finishing.mjs';
import {nativeRecords} from '../scripts/pcb-native-geometry.mjs';
import { loadLayoutPlan, verifyLayoutApplication, verifyLayoutNative,verifyPlacementNativeApplication,nativePlacementView,layoutCircuitForState,bindPlacementProjectRules,projectCircuit } from './layout.mjs';
import { loadRoutePlan, applyClosedRoute, verifyRouteApplication, verifyRouteNative, loadRoutePartialRestorePlan } from './routing.mjs';
import { verifyCopperDelta, coveredLine } from './copper-proof.mjs';
import { assertGeometryBudget } from './budget.mjs';
import {finishScope} from './finish-authorization.mjs';
import {assertStageAllows,updateLayoutStage} from './stages.mjs';
import {bindRequiredRoutingRules,verifyRequiredRoutingRequest,REQUIRED_ROUTING_ACTIONS} from './required-routing.mjs';
import {placementOnlyDeclaration,placementOnlyResult} from './placement-only.mjs';
import {diagnosticThicknessRoutingActive,diagnosticThicknessRoutingBinding,verifyDiagnosticThicknessRepresentation} from './diagnostic-thickness-routing.mjs';
import {readDesignatorBounds,checkDesignatorPlacement,verifyDesignatorBounds,invalidateDesignatorReview} from './designator.mjs';
import {stageNativeDispatchArgs,preflightNativeDispatch,releaseNativeDispatchArgs,finishNativeDispatchArgs,finishedDispatchReceipt} from './native-dispatch-args.mjs';
import {writeNativeDispatchScript} from './native-dispatch-hash.mjs';

export const ACT_CODE = path.join(import.meta.dirname, 'code', 'agent-act.js');
export const SOURCE_LAYOUT_CODE = path.join(import.meta.dirname, 'code', 'agent-source-layout.js');
export const SAVE_CODE = path.join(import.meta.dirname, 'code', 'agent-save.js');

const now = () => new Date().toISOString();
const round = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** A persisted scope cannot disappear when its input declaration is removed. */
export function assertPlacementOnlyAction(taskId,request,constraints,state,{board}={}) {
  const pcb=constraints.pcb||constraints;
  const markers=[state?.placementOnly,state?.bindings?.placementOnly].filter(value=>value!==undefined);
  if(!Object.hasOwn(pcb,'placementOnly')&&!markers.length)return null;
  const binding=placementOnlyDeclaration(pcb,{taskId});
  if(!binding)throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,
    '仅布局任务的 placementOnly 授权不得移除；解决阻断后另建严格任务');
  if(markers.some(marker=>stableStringify(marker)!==stableStringify(binding)))
    throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,'仅布局持久绑定与当前授权不符');
  if(!['move_component','place_component'].includes(request?.action))
    throw new ProtocolError(ERROR_CODES.ACTION_UNSUPPORTED,'仅布局任务只允许经过检查的单器件布局动作');
  if(board!==undefined){
    const scoped=placementOnlyResult(pcb,{ok:true,checks:[]},board,{taskId});
    if(!scoped.ok)throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,
      '仅布局任务必须完整读回受支持的无铜板',{checks:scoped.checks});
  }
  return binding;
}

export function assertDiagnosticThicknessAction(taskId,request,constraints,state,{board,raw}={}){
  const pcb=constraints.pcb||constraints;
  if(!diagnosticThicknessRoutingActive(pcb,state))return null;
  const binding=diagnosticThicknessRoutingBinding(pcb,state,{taskId});
  if(state?.authoringMode!=='ai-single-object'||['plan_layout','apply_layout','plan_route','apply_route'].includes(request?.action))
    throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,'诊断板厚任务仅允许受控单对象作者模式');
  if(board!==undefined){
    const currentRaw=raw??nativeRecords(fs.readFileSync(nativeFile(taskId),'utf8'));
    verifyDiagnosticThicknessRepresentation(pcb,binding,{board,raw:currentRaw});
  }
  return binding;
}

/** 幂等查询：同一 operationId 的完整记录序列（prepare → 终态） */
export function operationRecords(taskId, operationId) {
  return readOperations(taskId).filter((r) => r.operationId === operationId);
}

/** 取某 operationId 的最新一条记录 */
export function latestOperation(taskId, operationId) {
  const recs = operationRecords(taskId, operationId);
  return recs.length ? recs[recs.length - 1] : null;
}

/* ── 主执行入口 ───────────────────────────────────────────────── */

/**
 * 执行一个已校验的动作请求。
 *
 * 返回统一结构：
 *   { ok, status, revision, deduplicated?, diff?, checks?, pending?, evidence? }
 * status ∈ ACCEPTED / REJECTED / UNCERTAIN / DEDUPLICATED
 */
export async function executeAction(taskId, request, { constraints = {}, coordSourceOf, leaseMs } = {}) {
  const state = requireState(taskId);
  assertWritable(taskId, state);
  assertNoPendingWrites(taskId,{allowRoutePartial:request.action==='restore_route_partial'});
  const fault = readFault(taskId);

  /* ① 幂等：三态判定（commit / 悬空 prepare / 已终结可重试）。
     这两类前置拒绝（OPERATION_CONFLICT / WRITE_UNCERTAIN）以前直接抛给 CLI 层，
     账上看不见；现在统一记进操作日志，便于复盘「为什么这些请求没生效」。 */
  let prior;
  try {
    prior = checkIdempotency(taskId, request);
  } catch (e) {
    if (e instanceof ProtocolError) {
      if (e.code === ERROR_CODES.WRITE_UNCERTAIN) {
        /* 悬空 prepare：不是「拒绝」，是「结局未知」——按不确定处理 */
        return endUncertain(taskId, state, request, actionRequestHash(request), e.code, e.message, e.detail || {});
      }
      return endRejected(taskId, state, request, actionRequestHash(request), e.code, e.message, e.detail || {});
    }
    throw e;
  }
  if (prior?.deduplicated) {
    const last = prior.prior;
    /* 去重也要进审计：否则「重复请求被拦了多少次」在账上看不见 */
    appendOperation(taskId, {
      kind: 'deduplicated', at: now(), operationId: request.operationId,
      requestHash: actionRequestHash(request), action: request.action,
      replayedFrom: last ? last.at : null, observedRevision: request.observedRevision,
    });
    const cur = readState(taskId);
    const bumped = { ...cur, counts: { ...cur.counts } };
    bumped.counts.actions = (bumped.counts.actions || 0) + 1;
    bumped.counts.deduplicated = (bumped.counts.deduplicated || 0) + 1;
    saveState(taskId, bumped);
    return {
      ok: true, status: 'DEDUPLICATED', deduplicated: true,
      operationId: request.operationId, revision: bumped.revision,
      note: '同一 operationId 与相同参数已提交过，未重复执行（不会重复创建铜箔）',
      priorResult: last ? { status: last.status, at: last.at, diff: last.diff || null } : null,
      evidence: last ? last.evidence || null : null,
    };
  }
  const isRetry = prior?.retry === true;
  if (request.attemptId !== state.attemptId) return endRejected(taskId, state, request,
    actionRequestHash(request), ERROR_CODES.STALE_STATE, 'attemptId 已过期，先 observe 当前 attempt');

  /* ② 版本：旧状态直接拒绝，要求重新观察（UR-28）。同样记入审计。 */
  try {
    assertRevision(state, request.observedRevision);
    assertPlacementOnlyAction(taskId,request,constraints,state);
    assertDiagnosticThicknessAction(taskId,request,constraints,state);
  } catch (e) {
    if (e instanceof ProtocolError) {
      return endRejected(taskId, state, request, actionRequestHash(request), e.code, e.message, e.detail || {});
    }
    throw e;
  }

  /* ③ 写租约：单写者 */
  const lease = acquireLease(taskId, { leaseMs });
  if (!lease.ok) {
    return {
      ok: false, status: 'REJECTED', revision: state.revision,
      error: { code: ERROR_CODES.RECOVERY_REQUIRED, message: lease.message, nextStep: 'reconcile' },
      lease: { reason: lease.reason, holder: lease.holder },
    };
  }

  const requestHash = actionRequestHash(request);
  const started=performance.now(),timing={schema:'pcb-action-timing/v1',taskId,operationId:request.operationId,action:request.action};
  const measure=async(name,fn)=>{const t=performance.now();try{return await fn();}finally{timing[name]=Math.round((performance.now()-t)*100)/100;}};
  let rules = buildRules(constraints);
  let preparedRecord = null;
  try {
    assertRevision(requireState(taskId), request.observedRevision);
    assertNoPendingWrites(taskId);
    /* ④ 读板 + 准入检查 */
    const read = await measure('preReadMs',()=>readBoard(taskId, { includeDrc: false,includePadHeatWelding:request.action==='modify_pad_heatwelding' }));
    if (!read.ok) {
      return endRejected(taskId, state, request, requestHash, read.code || ERROR_CODES.SESSION_LOST, read.message,
        { needsReconcile: !!read.needsReconcile });
    }
    const board = read.board;
    const placementOnlyBinding=assertPlacementOnlyAction(taskId,request,constraints,requireState(taskId),{board});
    const diagnosticThicknessBinding=assertDiagnosticThicknessAction(taskId,request,constraints,requireState(taskId),{board});
    if (board.solidFills?.length&&!['repair_ground_access','finish_copper'].includes(request.action)) throw new ProtocolError(ERROR_CODES.ACTION_UNSUPPORTED,
      '已有铜 FILL 后的增量编辑尚未开放；先保留现有收尾证据');
    if (state.geometryHash && state.geometryHash !== geometryHash(board)) {
      throw new ProtocolError(ERROR_CODES.STALE_STATE, '实际板几何与已登记版本不符；先对账，不能直接基于旧 revision 继续');
    }
    assertStageAllows(state,request,board,constraints);
    if(Object.hasOwn(constraints.pcb??constraints,'gpioBundle')&&request.action!=='connect_path')
      throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,'GPIO-only task requires a reviewed point-to-point path');
    if (board.pours?.length && !['apply_pours', 'finish_copper', 'repair_ground_access','replace_copper','modify_pad_heatwelding'].includes(request.action)) {
      throw new ProtocolError(ERROR_CODES.ACTION_UNSUPPORTED, '当前尚未开放既有铺铜后的增量几何编辑与重建；不能沿用旧地铜连通证据');
    }
    const groundPlan = ['apply_pours','repair_ground_access'].includes(request.action)
      ? loadGroundPlan(taskId, request.parameters.planHash, board, constraints) : null;
    let groundSourceBefore=null,groundCircuit=null;
    if(request.action==='repair_ground_access'&&(groundPlan.accessMode!=='anchored-ground-fill'||groundPlan.bridges?.some(b=>b.continuous))){
      groundSourceBefore=readBoundNative(taskId,board).raw;groundCircuit=projectCircuit(taskId,constraints);
    }
    if(board.solidFills?.length&&request.action!=='finish_copper'&&!['anchored-ground-fill','anchored-ground-via-fill'].includes(groundPlan?.accessMode))throw new ProtocolError(ERROR_CODES.ACTION_UNSUPPORTED,
      'Existing FILLs permit only independently checked additive ground bridge repair');
    if (request.action === 'repair_ground_access' && groundPlan?.repairOnly !== true) (()=>{throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,'repair_ground_access 需要 repairOnly 地接入计划')})();
    const localPlan = request.action === 'replace_copper'
      ? await loadLocalPlan(taskId, request.parameters.planHash, board, constraints) : null;
    let layoutPlan = null;
    if (request.action === 'apply_layout') {
      await saveForFinishing(taskId);
      layoutPlan = loadLayoutPlan(taskId, request.parameters.planHash, board, constraints);
    }
    let routeRestorePlan = null;
    if (request.action === 'restore_route_partial') {
      routeRestorePlan = loadRoutePartialRestorePlan(taskId, board, request.parameters.originalOperationId);
    }
    let routePlan = null;
    if (request.action === 'apply_route') {
      await saveForFinishing(taskId);
      routePlan = loadRoutePlan(taskId, request.parameters.planHash, board, constraints);
    }
    let finishPlan = null;
    if (request.action === 'finish_copper') {
      await saveForFinishing(taskId);
      finishPlan = buildFinishPlan(taskId, board, constraints,request.parameters);
    }
    if (board.readIntegrity?.complete === false) throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '写前对象读取不完整');
    if (request.expectedGeometryHash && request.expectedGeometryHash !== geometryHash(board)) {
      throw new ProtocolError(ERROR_CODES.STALE_STATE, '实际几何与请求绑定不符');
    }

    let heatBinding=null,heatSourceBefore=null;
    if(request.action==='modify_pad_heatwelding'){
      await saveForFinishing(taskId);
      heatSourceBefore=readBoundNative(taskId,board).raw;
      heatBinding=bindPadHeatWelding(board,request,heatSourceBefore);
    }

    let placementBoard=board,placementSourceBinding=null,placementContext=null,designatorBounds=null,designatorCheck=null;
    if(['place_component','move_component'].includes(request.action)){
      await saveForFinishing(taskId);const {raw}=readBoundLayoutNative(taskId,board);
      placementSourceBinding=createPlacementSourceBinding(raw,board,request);
      placementContext={raw:structuredClone(raw),coordSources:structuredClone(state.coordSources||{})};
      const circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
      if(board.lines.length||board.vias.some(v=>!v.footprintVia)){
        const review=state.workflow?.currentReview;
        if(circuit.pcb.boardThickness||review?.diagnosticException||review?.diagnosticThicknessAcceptance)
          throw new ProtocolError(ERROR_CODES.ACTION_UNSUPPORTED,'Routed-board placement review does not support declared thickness or diagnostic review scopes');
      }
      placementBoard=nativePlacementView(board,raw,circuit);
      rules=bindPlacementProjectRules(rules,raw,circuit,board,{coordSources:state.coordSources,taskId});
      if(request.parameters.designator){
        designatorBounds=await readDesignatorBounds(taskId,raw);
        designatorCheck=checkDesignatorPlacement(placementBoard,request,designatorBounds);
        if(!designatorCheck.ok)return endRejected(taskId,state,request,requestHash,ERROR_CODES.CONSTRAINT_VIOLATION,
          'Designator placement failed native text clearance checks',{checks:designatorCheck.checks,pending:designatorCheck.pending});
        placementContext.designatorBounds=designatorBounds;
      }
    }
    if(REQUIRED_ROUTING_ACTIONS.includes(request.action))rules=bindRequiredRoutingRules(board,rules,projectCircuit(taskId,constraints));
    if(rules.gpio&&(!verifyRequiredRoutingRequest(board,request,rules).ok||board.lines.some(l=>l.net===request.parameters.net)))
      throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,'GPIO path is unbound, changed, or already occupied');
    const newVias=request.action==='create_via'||request.action==='connect_path'&&request.parameters?.vias?.length>0;
    if((rules.signalFanout||rules.groundAccess||newVias&&needsNativeHoleBinding(board))&&['create_segment','create_via','connect_path'].includes(request.action)){
      const bound=await measure('fanoutPrepareMs',()=>prepareFanoutRules(taskId,board,rules,constraints));
      rules=bound.rules;timing.fanoutCache=bound.cache;
    }
    const pre = await measure('preCheckMs',()=>preCheck(placementBoard, request, rules, { coordSourceOf }));
    if(localPlan){
      const removed=new Set(localPlan.beforeLines.map(l=>l.id)),
        finalBoard={...board,lines:[...(board.lines||[]).filter(l=>!removed.has(l.id)),...localPlan.segments]},
        totals=postViaNeckBudgetChecks(finalBoard,rules,localPlan.nets??[localPlan.net]).filter(c=>c.status==='FAIL');
      if(totals.length){pre.checks.push(...totals);pre.ok=false;pre.message='Replacement exceeds a shared all-layer power neck budget';}
    }
    if(designatorCheck){pre.checks=[...(pre.checks||[]),...designatorCheck.checks];pre.pending=[...(pre.pending||[]),...designatorCheck.pending];}
    if (!pre.ok) {
      const code = pre.unsupported ? ERROR_CODES.UNSUPPORTED_GEOMETRY : ERROR_CODES.CONSTRAINT_VIOLATION;
      const fail = endRejected(taskId, state, request, requestHash, code, pre.message || '动作未通过准入检查', {
        checks: pre.checks, pending: pre.pending, detail: pre.detail,
      });
      return fail;
    }

    /* ⑤ 先记后写：prepare 记录落盘，崩溃后可据此判断「可能已写入」 */
    if(finishPlan)finishScope({taskId,state:requireState(taskId),board,constraints,parameters:request.parameters,
      nativeSha256:sha256(fs.readFileSync(nativeFile(taskId))),tears:finishPlan.tears});
    assertGeometryBudget(taskId);
    const dispatchId = crypto.randomUUID();
    const beforeEvidence = 'before-' + request.operationId + '-' + dispatchId + '.json';
    writeEvidence(taskId, beforeEvidence, { request, board, constraints, groundPlan, localPlan, finishPlan, layoutPlan, routePlan, routeRestorePlan,placementSourceBinding,placementContext,heatBinding,
      ...(groundSourceBefore?{groundSourceBefore,groundCircuit}:{}),
      ...(heatSourceBefore?{heatSourceBefore}:{}) });
    preparedRecord = {
      kind: 'prepare', at: now(), operationId: request.operationId, requestHash,
      action: request.action, target: request.target || null,
      executionContract:['move_component','place_component'].includes(request.action)?'pcb-source-layout/v2':'pcb-agent-act/v1',
      parameters: request.parameters || null,
      /* UR-25：操作目标、选择理由要落到操作日志里，不能只躺在 evidence 文件里 */
      intent: request.intent || null,
      attemptId: state.attemptId,
      observedRevision: request.observedRevision,
      retryOf: isRetry ? request.operationId : undefined,
      beforeGeometryHash: geometryHash(board),
      beforePhysicalHash: physicalHash(board), beforeEvidence, dispatchId,
      ...(heatBinding?{heatBindingHash:heatBinding.sha256,beforePadHeatWeldingHash:heatBinding.beforeHeatHash,
        heatSourceBeforeHash:sha256(stableStringify(heatSourceBefore))}:{}),
      ...(placementSourceBinding?{placementSourceBindingHash:placementSourceBinding.sha256}:{}),
      ...(placementContext?{placementContextHash:sha256(stableStringify(placementContext))}:{}),
      ...(placementOnlyBinding?{placementOnly:placementOnlyBinding}:{}),
      ...(diagnosticThicknessBinding?{diagnosticThicknessRouting:diagnosticThicknessBinding}:{}),
      executionFinished: 'execution-' + dispatchId + '-finished.json',
      beforeCounts: {
        components: (board.components || []).length,
        lines: (board.lines || []).length,
        vias: (board.vias || []).length,
      },
      pid: process.pid,
    };
    appendOperation(taskId, preparedRecord);
    await faultPause(taskId, fault, 'after-prepare');

    /* ⑥ 执行 */
    const sess = await requireWriterSession(taskId);
    if (!sess.ok) {
      return endUncertain(taskId, state, request, requestHash, ERROR_CODES.SESSION_LOST, sess.message);
    }
    const sourceLayout = ['move_component','place_component'].includes(request.action);
    const layoutTarget = sourceLayout ? placementBoard.components.find(c=>(request.target?.componentId&&c.componentId===request.target.componentId)||(request.target?.ref&&c.ref===request.target.ref)) : null;
    /* Source guard must compare the source record with the same native fields that
       pcb_Primitive* exposed during pre-read. A merely close float is not a valid
       guard: setDocumentSource is a source-level replacement and must fail closed
       when the uniquely identified record differs. */
    const payload = { action: sourceLayout ? 'move_component' : request.action, target: sourceLayout&&layoutTarget?{ref:layoutTarget.ref,componentId:layoutTarget.componentId}:request.target || {}, parameters: request.parameters || {}, ...(sourceLayout?{before: layoutTarget ? {componentId:layoutTarget.componentId,ref:layoutTarget.ref,x:layoutTarget.x,y:layoutTarget.y,rotationDeg:layoutTarget.rotationDeg,layerId:layoutTarget.layerId} : null}:{}),
      ...(placementSourceBinding?.designator?{designatorBinding:placementSourceBinding.designator}:{}),
      execution: { taskId, operationId: request.operationId, requestHash, dispatchId,
        finishedPath: evidencePath(taskId, preparedRecord.executionFinished) },
      ...(groundPlan ? { groundPlan } : {}),
      ...(heatBinding ? { heatBinding } : {}),
      ...(localPlan ? { localPlan } : {}), ...(finishPlan ? { finishPlan } : {}),
      ...(layoutPlan ? { layoutPlan } : {}),
      ...(routePlan ? { routePlan } : {}), ...(routeRestorePlan ? { restorePlan: routeRestorePlan } : {}),
      ...(request.parameters?.resumeViasOnly === true ? { resumeViasOnly: true } : {}),
      ...(fault ? { fault: { stage: fault.stage, delayMs: fault.delayMs } } : {}),
    };
    let localDispatch=null;
    const stagedDispatch=!!localPlan||['create_segment','create_via','connect_path'].includes(request.action);
    const argsFile = evidencePath(taskId, 'act-' + request.operationId + (stagedDispatch?'-'+dispatchId:'') + '-args.json');
    if(stagedDispatch){
      payload.pcbUuid=board.project?.pcbUuid;
      localDispatch=stageNativeDispatchArgs({projectDir:state.bindings.targetDir,operationId:request.operationId,args:payload,evidenceFile:argsFile});
      writeEvidence(taskId,'dispatch-'+dispatchId+'-args-binding.json',localDispatch);
      const ready=await preflightNativeDispatch(sess.sessionId,localDispatch,{componentCount:board.components.length});
      writeEvidence(taskId,'dispatch-'+dispatchId+'-preflight.json',ready);
      if(!ready.ok){
        if(ready.finished)releaseNativeDispatchArgs(localDispatch);
        return ready.finished?endRejected(taskId,state,request,requestHash,ERROR_CODES.PROTOCOL_INVALID,
          '铜箔派发预检失败，未派发几何',{preflight:ready})
          :endUncertain(taskId,state,request,requestHash,ERROR_CODES.WRITE_UNCERTAIN,
            '铜箔派发预检结果未知；保留参数并先对账',{preflight:ready});
      }
    }else writeJson(argsFile, payload);
    /* Keep argument bytes out of the command line; staged copper also binds a preflight and receipt. */
    assertPlacementOnlyAction(taskId,request,constraints,requireState(taskId),{board});
    assertDiagnosticThicknessAction(taskId,request,constraints,requireState(taskId),{board});
    assertGeometryBudget(taskId);
    appendOperation(taskId, { kind: 'dispatch', at: now(), operationId: request.operationId, dispatchId, sessionId: sess.sessionId });
    appendOperation(taskId, { kind:'geometry-dispatch', at:now(),operationId:request.operationId,action:request.action });
    const codeFile = localDispatch?writeNativeDispatchScript(ACT_CODE,evidencePath(taskId,'dispatch-'+dispatchId+'-native.js')).path
      :sourceLayout ? SOURCE_LAYOUT_CODE : ACT_CODE;
    const options={timeoutMs:fault?.stage.endsWith('-delay')?2000:120_000,label:'interactive/act:'+request.action};
    const r = await measure('nativeWriteMs',()=>localDispatch
      ?invokeFile(sess.sessionId,codeFile,{...options,args:{__argsFile:localDispatch.path.split(path.sep).join('/'),
        __execution:payload.execution,__argsSha256:localDispatch.sha256}})
      :invokeFileArgs(sess.sessionId,codeFile,{...options,argsFile}));
    if(localDispatch){
      const file=payload.execution.finishedPath;
      let receipt=null;try{receipt=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
      finishNativeDispatchArgs(localDispatch,receipt,payload.execution);
      if(!finishedDispatchReceipt(receipt,payload.execution))return endUncertain(taskId,state,request,requestHash,
        ERROR_CODES.WRITE_UNCERTAIN,'铜箔派发缺少匹配的完成回执；保留参数并先对账',{nativeDispatchBinding:'dispatch-'+dispatchId+'-args-binding.json'});
    }
    await faultPause(taskId, fault, 'after-invoke');

    /* CLI 层失败：可能是超时（操作可能已生效）或 API 报错（通常未生效）。
       两种情况都必须读回确认，绝不能凭返回码断言。 */
    if (!r.ok) {
      const uncertain = r.needsReconcile === true;
      const after = await tryReadBoard(taskId);
      const code = uncertain ? ERROR_CODES.WRITE_UNCERTAIN : ERROR_CODES.PROTOCOL_INVALID;
      if (after) {
        const verdict = classifyWriteOutcome(preparedRecord, after.board, request);
        return endUncertain(taskId, state, request, requestHash, code,
          'CLI 调用失败（' + JSON.stringify(r.error) + '）' + (uncertain ? '；且为超时，操作可能已生效' : ''),
          { reconciled: verdict, afterCounts: countsOf(after.board) });
      }
      return endUncertain(taskId, state, request, requestHash, code,
        'CLI 调用失败且无法读回：' + JSON.stringify(r.error), { needsReconcile: true });
    }

    const v = r.value || {};
    if (routeRestorePlan) v.routeRestorePlan = routeRestorePlan;
    if (groundPlan) v.groundPlan = groundPlan;
    if (localPlan) v.localPlan = localPlan;
    if (finishPlan) v.finishPlan = finishPlan;
    if (layoutPlan) v.layoutPlan = layoutPlan;
    if (routePlan) v.routePlan = routePlan;
    if (sourceLayout) v.sourceLayout = { beforeSha256: v.beforeSha256 ?? null, afterSha256: v.afterSha256 ?? null,
      setDocumentSource: v.setDocumentSource === true, saved: v.saved === true, updated: v.updated || [], attrs: v.attrs || [] };
    if (v.ok !== true) {
      /* API 明确报错：读回确认是否残留部分写入 */
      const after = await tryReadBoard(taskId);
      if (localPlan && after && v.rolledBack === true) {
        const restored = verifyLocal(board, after.board, localPlan, { rollback: true,groundRebuilt:v.groundRebuilt===true,creationInventory:v.restored });
        if(restored.ok&&localPlan.pourProtection){
          await saveForFinishing(taskId);
          restored.ok=verifyLocalNativePours(localPlan,readBoundNative(taskId,after.board).raw);
        }
        if (restored.ok) {
          const evidence = 'rollback-' + preparedRecord.dispatchId + '.json';
          writeEvidence(taskId, evidence, { request, localPlan, board: after.board, verify: restored, error: v.error });
          appendOperation(taskId, { kind: 'rollback', at: now(), operationId: request.operationId,
            verified: true, removedLineIds: localPlan.beforeLines.map(l=>l.id),
            restoredLineIds: restored.diff.createdLineIds, removedViaIds:(localPlan.beforeVias||[]).map(v=>v.id),
            restoredViaIds:restored.diff.createdViaIds, evidence, afterPhysicalHash: physicalHash(after.board) });
          return endRejected(taskId, state, request, requestHash, ERROR_CODES.CONSTRAINT_VIOLATION,
            '替换执行失败，已按原几何补偿并通过读回', { detail: { rollbackVerified: true, evidence, error: v.error } });
        }
      }
      const partial = after ? classifyWriteOutcome(preparedRecord, after.board, request) : null;
      if (!partial) return endUncertain(taskId, state, request, requestHash,
        ERROR_CODES.READBACK_MISMATCH, '执行失败且无法读取实际板，不能断言未执行');
      if (partial && partial.changed !== false) {
        return endUncertain(taskId, state, request, requestHash, ERROR_CODES.READBACK_MISMATCH,
          '执行报告失败但板状态已变化，可能是部分写入：' + (v.error || '未知'), { reconciled: partial });
      }
      return endRejected(taskId, state, request, requestHash, ERROR_CODES.PROTOCOL_INVALID,
        '执行失败（板状态未变化）: ' + (v.error || '未知'), { apiError: v.error, apiStack: v.stack });
    }

    if (routePlan) v.closedRouteProof = await applyClosedRoute(taskId, board, routePlan);
    /* ⑦ 写后读回：比较预期与实际 */
    const after = await measure('postReadMs',()=>tryReadBoard(taskId,{includePadHeatWelding:request.action==='modify_pad_heatwelding'}));
    if (!after) {
      return endUncertain(taskId, state, request, requestHash, ERROR_CODES.READBACK_MISMATCH,
        '写后无法读回工程，不能确认动作结果', { act: summarizeAct(v) });
    }
    assertDiagnosticThicknessAction(taskId,request,constraints,requireState(taskId),{board:after.board});
    if(sourceLayout){
        if(v.saved!==true)await saveForFinishing(taskId);
      v.placementSourceBinding=placementSourceBinding;
      v.placementSourceAfter=readBoundLayoutNative(taskId,after.board).raw;
    }
    if(heatBinding){
      v.heatBinding=heatBinding;
      v.heatSourceAfter=readBoundNative(taskId,after.board).raw;
    }
    const verify = verifyOutcome(board, after.board, request, v, rules);
    if(verify.ok&&designatorBounds){
      const afterBounds=await readDesignatorBounds(taskId,v.placementSourceAfter,{forceIds:[request.parameters.designator.attributeId]});
      const textProof=verifyDesignatorBounds(designatorBounds,afterBounds,request,verify.diff.sourceProof);
      verify.diff.designatorProof=textProof;
      if(!textProof.ok){verify.ok=false;verify.message=textProof.message;}
      else {
        const circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true}),afterPlacement=nativePlacementView(after.board,v.placementSourceAfter,circuit);
        const attr=afterBounds.items.find(x=>x.id===request.parameters.designator.attributeId);
        const checked=checkDesignatorPlacement(afterPlacement,{...request,parameters:{...request.parameters,designator:{...request.parameters.designator,expectedAttributeSha256:attr.attributeSha256}}},afterBounds);
        verify.diff.designatorProof.clearance=checked;
        if(!checked.ok){verify.ok=false;verify.message='Native saved Designator failed clearance recheck';}
      }
    }
    if(verify.ok&&localPlan?.pourProtection){
      await saveForFinishing(taskId);
      verify.ok=verifyLocalNativePours(localPlan,readBoundNative(taskId,after.board).raw);
      if(!verify.ok)verify.message='局部替换后原生 POUR 定义变化，须对账';
    }
    if (routeRestorePlan) {
      const restored = after.board.lines.length===0 && after.board.vias.length===0
        && physicalHash(after.board,{nativePrecision:true})===routeRestorePlan.beforePhysicalHash;
      if(!restored){verify.ok=false;verify.message='过孔回滚后未恢复为写前纯布局';}
    }
    if (sourceLayout && verify.ok) {
      const circuit=layoutCircuitForState(taskId,constraints,state,{layoutOnly:true});
      verify.diff.nativeProof=verifyPlacementNativeApplication(placementContext.raw,v.placementSourceAfter,circuit,request,
        {coordSources:placementContext.coordSources,beforeBoard:board,afterBoard:after.board,taskId});
      if(verify.diff.nativeProof.ok!==true){verify.ok=false;verify.message='实际单器件布局未通过原生增量项目约束复验';}
    }
    if (layoutPlan && verify.ok) {
      await saveForFinishing(taskId);
      verify.diff.nativeProof = verifyLayoutNative(taskId, after.board, constraints);
      if (verify.diff.nativeProof.status !== 'PASS') {
        verify.ok = false; verify.message = '实际布局未通过原生文件的项目约束复验';
      }
    }
    if (routePlan && verify.ok) {
      await saveForFinishing(taskId);
      verify.diff.nativeProof = verifyRouteNative(taskId, after.board, routePlan);
      if (verify.diff.nativeProof.status !== 'PASS') {
        verify.ok = false; verify.message = '实际原生铜箔未通过完整路径复验';
      }
    }
    if (finishPlan && verify.ok) {
      await saveForFinishing(taskId);
      verify.diff.nativeProof = verifyFinishNative(taskId, after.board, constraints);
      if (verify.diff.nativeProof.status !== 'PASS') {
        verify.ok = false; verify.message = '泪滴写后原生几何覆盖未通过';
      }
    }
    const evidenceFile = 'act-' + request.operationId + '.json';
    writeEvidence(taskId, evidenceFile, {
      at: now(), request, act: summarizeAct(v), verify,
      beforeHash: preparedRecord.beforeGeometryHash, afterHash: geometryHash(after.board),
      ...(!verify.ok||request.action==='replace_copper'||request.action==='repair_ground_access'||request.action==='finish_copper'?{afterBoard:after.board}:{}),
    });

    if (!verify.ok) {
      return endUncertain(taskId, state, request, requestHash, ERROR_CODES.READBACK_MISMATCH,
        verify.message || '写后读回与预期不符', { verify, act: summarizeAct(v), evidence: evidenceFile });
    }

    /* ⑧ 提交：推进 revision、记录差异 */
    const routedPlacement=sourceLayout&&verify.diff.nativeProof?.incremental?.copperPlacement?.ok===true
      ?{operationId:request.operationId,evidence:evidenceFile,evidenceSha256:sha256(fs.readFileSync(evidencePath(taskId,evidenceFile)))}:undefined;
    const next = invalidateDesignatorReview(markPlacementAccepted(updateLayoutStage({ ...readState(taskId) },after.board,{routedPlacement}),request.action,request.target,after.board),request);
    if(placementOnlyBinding)next.bindings={...next.bindings,placementOnly:placementOnlyBinding};
    if(diagnosticThicknessBinding)next.bindings={...next.bindings,diagnosticThicknessRouting:diagnosticThicknessBinding};
    next.revision = state.revision + 1;
    next.status = 'ACTIVE';
    next.lastOperationId = request.operationId;
    next.geometryHash = geometryHash(after.board);
    if(heatBinding)next.padHeatWeldingHash=padHeatWeldingHash(after.board);
    next.counts = { ...next.counts };
    next.counts.actions = (next.counts.actions || 0) + 1;
    next.counts.accepted = (next.counts.accepted || 0) + 1;
    next.progress = bumpProgress(next, 'accept');
    const commitRecord = {
      kind: 'commit', at: now(), operationId: request.operationId, requestHash,
      action: request.action, observedRevision: request.observedRevision,
      committedRevision: next.revision,
      intent: request.intent || null,
      diff: verify.diff,
      affectedNets: verify.affectedNets || [],
      evidence: evidenceFile,
      timing:{...timing,totalMs:Math.round((performance.now()-started)*100)/100},
      afterPhysicalHash: physicalHash(after.board),
      ...(heatBinding?{afterPadHeatWeldingHash:padHeatWeldingHash(after.board)}:{}),
    };
    appendOperation(taskId, commitRecord);
    if(routeRestorePlan){appendOperation(taskId,{kind:'rollback',at:now(),operationId:routeRestorePlan.originalOperationId,
      restoredBy:request.operationId,verified:true,removedViaIds:routeRestorePlan.currentVias.map(v=>v.id),evidence:evidenceFile,afterPhysicalHash:physicalHash(after.board)});
      appendOperation(taskId,{kind:'reject',at:now(),operationId:routeRestorePlan.originalOperationId,requestHash:readOperations(taskId).find(x=>x.kind==='prepare'&&x.operationId===routeRestorePlan.originalOperationId)?.requestHash,action:'apply_route',code:ERROR_CODES.READBACK_MISMATCH,recovered:true,verdict:'ROLLED_BACK',evidence:evidenceFile});}
    await faultPause(taskId, fault, 'after-commit');
    saveState(taskId, next);

    return {
      ok: true, status: 'ACCEPTED',
      operationId: request.operationId,
      revision: next.revision,
      geometryHash: next.geometryHash,
      action: request.action,
      ...(placementOnlyBinding?{scopeStatus:'PLACEMENT_ONLY_NOT_VERIFIED',strictOk:false}:{}),
      ...(diagnosticThicknessBinding?{scopeStatus:'DIAGNOSTIC_ROUTING_NOT_VERIFIED',strictOk:false,pcbVerified:false,manufacturingAllowed:false}:{}),
        stage:next.workflow?.stage||'LEGACY_UNSTAGED',
      diff: verify.diff,
      affectedNets: verify.affectedNets || [],
      checks: pre.checks,
      pending: pre.pending,
      ...(v.sourceLayout ? { sourceLayout: v.sourceLayout } : {}),
      ruleSource: rules.source,
      evidence: evidencePath(taskId, evidenceFile),
      timing:{...timing,totalMs:Math.round((performance.now()-started)*100)/100},
      note: '已通过读回确认；本动作的完成不等于整板验收',
    };
  } catch (e) {
    if (e instanceof ProtocolError) {
      if (preparedRecord) return endUncertain(taskId, state, request, requestHash,
        ERROR_CODES.RECOVERY_REQUIRED, e.message, e.detail || {});
      return endRejected(taskId, state, request, requestHash, e.code, e.message, e.detail || {});
    }
    return endUncertain(taskId, state, request, requestHash, ERROR_CODES.RECOVERY_REQUIRED,
      '执行中抛出未预期异常: ' + String(e.message || e), { stack: String(e.stack || '').slice(0, 600) });
  } finally {
    timing.totalMs=Math.round((performance.now()-started)*100)/100;
    // Diagnostic evidence does not replace the prepare/dispatch/commit protocol.
    try{writeEvidence(taskId,'timing-'+request.operationId+'-'+Date.now()+'.json',timing);}catch{ /* Keep the action outcome if diagnostic storage fails. */ }
    releaseLease(taskId);
  }
}

function saveState(taskId, state) {
  writeState(taskId, state);
}

/* ── 前置检查 ─────────────────────────────────────────────────── */

async function preCheck(board, request, rules, { coordSourceOf }) {
  const P = request.parameters || {};
  const T = request.target || {};
  switch (request.action) {
    case 'replace_copper':
    case 'apply_layout':
    case 'apply_route':
    case 'restore_route_partial':
    case 'repair_ground_access':
    case 'finish_copper': return { ok: true, checks: [{ rule: 'BOUND_COPPER_PLAN', status: 'PASS' }], pending: [] };
    case 'modify_pad_heatwelding': return {ok:true,checks:[{rule:'BOUND_PAD_HEATWELDING',status:'PASS'}],pending:['COLD_PAD_HEATWELDING_CONNECTIVITY']};
    case 'apply_pours': return { ok: true, checks: [{ rule: 'GROUND_PLAN_BINDING', status: 'PASS' }],
      pending: ['GROUND_POUR_CONNECTIVITY'] };
    case 'move_component':
    case 'place_component': {
      const target = findComponent(board, T);
      if (!target) {
        return { ok: false, unsupported: false, message: '目标器件不存在: ' + (T.ref || T.componentId),
          detail: { target: T } };
      }
      const chk = checkPlacement(board, target, P, rules, { coordSourceOf });
      return {
        ok: chk.ok,
        checks: chk.checks, pending: chk.pending,
        message: chk.ok ? null : failureMessage(chk.checks),
        detail: { ref: target.ref, conflicts: chk.conflicts, box: chk.box },
        unsupported: chk.checks.some((c) => c.rule === 'PAD_GEOMETRY' && c.status === 'FAIL'),
      };
    }
    case 'create_segment': {
      const seg = {
        net: P.net, layerId: P.layerId, x1: P.x1, y1: P.y1, x2: P.x2, y2: P.y2, widthMil: P.widthMil,
      };
      const chk = checkSegment(board, seg, rules, { anchor:P.anchorMode||'both' });
      const totals=postViaNeckBudgetChecks({...board,lines:[...(board.lines||[]),seg]},rules,[seg.net]).filter(c=>c.status==='FAIL');
      if(totals.length){chk.checks.push(...totals);chk.ok=false;}
      return {
        ok: chk.ok, checks: chk.checks, pending: [...chk.pending,...(P.anchorMode&&P.anchorMode!=='both'?['ENDPOINT_CONNECTIVITY']:[])],
        message: chk.ok ? null : failureMessage(chk.checks),
        detail: { conflicts: chk.conflicts, padConflicts: chk.padConflicts },
      };
    }
    case 'connect_path': {
      const v = validateCustomPath(board, {
        net: P.net, segments: P.segments, vias: P.vias, widthMil: P.widthMil,
      }, rules);
      /* 过孔也要单独检查 */
      const proposed={...board,lines:[...(board.lines||[]),...(v.ok?v.segments:[])]};
      const viaChecks = (P.vias || []).map((x) => checkVia(proposed, { ...x, net: x.net || P.net }, rules));
      const viaFailed = viaChecks.flatMap((c) => c.checks.filter((x) => x.status === 'FAIL'));
      const checks = [...v.perSegment.flatMap((p) => p.check.checks), ...viaChecks.flatMap((c) => c.checks)];
      const merged = dedupeChecks(checks);
      const ok = v.ok && viaFailed.length === 0;
      return {
        ok, checks: merged,
        pending: [...new Set([...v.pending, ...viaChecks.flatMap((c) => c.pending.map((x) => x.rule))])],
        message: ok ? null : (failureMessage(merged) || '路径未通过检查'),
        detail: { failed: [...v.failed, ...viaFailed] },
      };
    }
    case 'create_via': {
      const chk = checkVia(board, { net: P.net, x: P.x, y: P.y, diameterMil: P.diameterMil, holeMil: P.holeMil }, rules);
      return {
        ok: chk.ok, checks: chk.checks, pending: chk.pending,
        message: chk.ok ? null : failureMessage(chk.checks),
        detail: { conflicts: chk.conflicts },
      };
    }
    default:
      return { ok: false, message: '未实现的动作: ' + request.action, checks: [] };
  }
}

function dedupeChecks(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const key = c.rule + '|' + c.status;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function failureMessage(checks) {
  const failed = (checks || []).filter((c) => c.status === 'FAIL');
  if (!failed.length) return null;
  return failed.map((c) => {
    const extra = c.message ? '：' + c.message : '';
    const detail = c.conflicts && c.conflicts.length ? '（冲突 ' + c.conflicts.length + ' 处：'
      + c.conflicts.slice(0, 3).map((x) => x.ref || x.kind || x.net).join(', ') + '）' : '';
    return c.rule + extra + detail;
  }).join('; ');
}

function findComponent(board, T) {
  for (const c of board.components || []) {
    if (T.componentId && c.componentId === T.componentId) return c;
    if (T.ref && c.ref === T.ref) return c;
  }
  return null;
}

/* ── 写后读回验证 ─────────────────────────────────────────────── */

const TOL = 0.6;

/**
 * 比较「预期」与「实际读回」。返回 { ok, message, diff, affectedNets, reconcile }
 * reconcile=true 表示状态不确定（既不能算成功也不能算干净失败），必须对账。
 */
export function verifyOutcome(before, after, request, actResult, rules) {
  if(rules?.gpio&&stableStringify(before.nativeGpioRules)!==stableStringify(after.nativeGpioRules))
    return {ok:false,reconcile:true,message:'GPIO native rules changed during dispatch'};
  if(stableStringify(before.footprintBoundaries?.copperKeepouts??[])!==stableStringify(after.footprintBoundaries?.copperKeepouts??[])
    &&!['place_component','move_component','apply_layout'].includes(request.action))
    return {ok:false,reconcile:true,message:'Native footprint copper keepout readback changed during copper action'};
  if(['move_component','place_component'].includes(request.action))return verifyComponentMove(before,after,request,
    {sourceBinding:actResult?.placementSourceBinding,sourceAfter:actResult?.placementSourceAfter});
  if(REQUIRED_ROUTING_ACTIONS.includes(request.action)&&rules?.requiredRouting){
    const checked=request.action==='replace_copper'?{action:'connect_path',parameters:{net:actResult?.localPlan?.net,segments:actResult?.localPlan?.segments,vias:actResult?.localPlan?.vias||[]}}:request;
    const requiredBefore=request.action==='replace_copper'?{...before,lines:(before.lines||[]).filter(line=>actResult?.localPlan?.protectedNetLines
      ?!actResult.localPlan.beforeLines.some(old=>old.id===line.id):line.net!==actResult?.localPlan?.net),
      vias:(before.vias||[]).filter(v=>!(actResult?.localPlan?.beforeVias||[]).some(old=>old.id===v.id))}:before;
    const required=verifyRequiredRoutingRequest(requiredBefore,checked,rules);
    if(!required.ok)return {ok:false,reconcile:true,message:'请求违反绑定的必需布线规则，不能仅凭几何读回提交',diff:{requiredRouting:required}};
  }
  const result=verifyRequestedOutcome(before,after,request,actResult,rules);
  if(!result.ok||!['create_segment','connect_path','create_via'].includes(request.action))return result;
  const copper=verifyCopperDelta(before,after,request);
  if(!copper.ok)return {...result,ok:false,reconcile:true,copperProof:copper,message:'写入未能证明既有铜箔完整保留，或出现请求范围外的铜箔'};
  return {...result,diff:{...result.diff,createdLineIds:copper.createdLineIds,createdViaIds:copper.createdViaIds,
    undoSafe:copper.undoSafe,mergedExistingCopper:copper.mergedExistingCopper,undoNote:copper.note,
    ...(copper.viaMatch.requested?{viaMatch:copper.viaMatch}:{})}};
}
function verifyRequestedOutcome(before, after, request, actResult, rules) {
  const P = request.parameters || {};
  const T = request.target || {};
  switch (request.action) {
    case 'apply_layout': return verifyLayoutApplication(before, after, actResult.layoutPlan);
    case 'restore_route_partial': return {ok:after.lines.length===0&&after.vias.length===0&&physicalHash(after,{nativePrecision:true})===actResult.routeRestorePlan.beforePhysicalHash,diff:{restores:actResult.routeRestorePlan.originalOperationId,status:'RESTORED_LAYOUT_ONLY'}};
    case 'apply_route': return verifyRouteApplication(before, after, actResult.routePlan);
    case 'replace_copper': return verifyLocal(before, after, actResult.localPlan,{groundRebuilt:actResult.groundRebuilt===true,creationInventory:actResult.created});
    case 'finish_copper': {
      const proof=verifyFinish(before, after, actResult.finishPlan);
      return before.solidFills?.length&&actResult.groundRebuilt!==true
        ?{...proof,ok:false,message:'Finishing over repaired ground requires successful native pour rebuild completion'}:proof;
    }
    case 'apply_pours': {
      const proof=verifyGroundApplication(before,after,actResult.groundPlan);
      return actResult.groundRebuilt===true?proof:{...proof,ok:false,reconcile:true,message:'地铜应用缺少原生铺铜重建结束凭证，须对账'};
    }
    case 'repair_ground_access': {
      const proof=verifyGroundAccessRepair(before,after,actResult.groundPlan);
      return actResult.groundRebuilt===true?proof:{...proof,ok:false,reconcile:true,message:'地接入修复缺少原生铺铜重建结束凭证，须对账'};
    }
    case 'modify_pad_heatwelding': {
      return verifyPadHeatWelding(before,after,request,actResult.heatBinding,
        {sourceAfter:actResult.heatSourceAfter,groundRebuilt:actResult.groundRebuilt===true,saved:actResult.heatSaved===true});
    }
    case 'create_segment': {
      const net = P.net;
      const found = findSegmentInBoard(after, P);
      const netBefore = (before.lines || []).filter((l) => String(l.net) === net).length;
      const netAfter = (after.lines || []).filter((l) => String(l.net) === net).length;
      const removed = (actResult.removedLineIds || []).length;
      const diff = {
        net,
        requestedSegment: { x1: P.x1, y1: P.y1, x2: P.x2, y2: P.y2, layerId: P.layerId, widthMil: P.widthMil },
        foundInReadback: !!found,
        found: found ? { id: found.id, x1: found.x1, y1: found.y1, x2: found.x2, y2: found.y2, widthMil: found.widthMil } : null,
        /* 记录本次写入后能确认归属的线段 ID：撤回要靠它做精确删除，绝不按网批量删 */
        createdLineIds: found ? [found.id] : [],
        netSegmentDelta: { before: netBefore, after: netAfter, delta: netAfter - netBefore },
        removedSegmentIds: removed,
        actDelta: actResult.delta || null,
      };
      if (removed > 0) {
        /* 原生合并会删除被覆盖的旧段；这不是错误，但必须记录并确认净像素没丢 */
        diff.note = '原生执行删除了 ' + removed + ' 条既有线段（可能是合并），已记录 ID 供核对';
      }
      if (found) return { ok: true, diff, affectedNets: [net] };
      /* 没找到原样段：可能被合并成了更长的段。检查该网络的连通性是否至少没退化 */
      const stillThere = hasCoveringSegment(after, P);
      if (stillThere) {
        return { ok: true, diff: { ...diff, mergedByNative: true }, affectedNets: [net] };
      }
      /* 原生在同网交叉点把请求段拆成多段（PE4 实测）：单条线覆盖不了，但首尾相接、不窄于请求的
         同网同层共线铜箔的并集可以。既有铜箔是否完整保留、有无范围外铜箔由 verifyCopperDelta 另行证明。 */
      if (coveredByUnion(before, after, P)) {
        return { ok: true, diff: { ...diff, splitByNative: true }, affectedNets: [net] };
      }
      return {
        ok: false, reconcile: true, diff,
          message: '读回无法证明请求导线的完整几何（原生合并、吸附偏移或未生效均可能）；需对账，不能凭连通性或对象数量判成功',
      };
    }
    case 'create_via': {
      const v = (after.vias || []).find((x) => String(x.net) === P.net
        && Math.hypot((x.x ?? 0) - P.x, (x.y ?? 0) - P.y) <= TOL
        && Math.abs(x.diameterMil - P.diameterMil) <= TOL && Math.abs(x.holeMil - P.holeMil) <= TOL);
      const beforeVias = (before.vias || []).filter((x) => String(x.net) === P.net).length;
      const afterVias = (after.vias || []).filter((x) => String(x.net) === P.net).length;
      const diff = {
        net: P.net, foundInReadback: !!v, via: v || null,
        netViaDelta: { before: beforeVias, after: afterVias, delta: afterVias - beforeVias },
      };
      return v ? { ok: true, diff, affectedNets: [P.net] }
        : { ok: false, reconcile: true, diff, message: '读回找不到请求的过孔' };
    }
    case 'connect_path': {
      const segs = P.segments || [];
      const vias = P.vias || [];
      const segResults = segs.map((s) => {
        const hit = findSegmentInBoard(after, { ...s, widthMil: s.widthMil ?? P.widthMil });
        return { requested: s, found: !!hit, id: hit ? hit.id : null };
      });
      const viaResults = vias.map((v) => {
        const hit = (after.vias || []).find((x) => String(x.net) === String(v.net || P.net)
          && Math.hypot((x.x ?? 0) - v.x, (x.y ?? 0) - v.y) <= TOL
          && Math.abs(x.diameterMil - v.diameterMil) <= TOL && Math.abs(x.holeMil - v.holeMil) <= TOL);
        return { requested: v, found: !!hit, id: hit ? hit.id : null };
      });
      const missingSegs = segResults.filter((s) => !s.found);
      const missingVias = viaResults.filter((v) => !v.found);
      const diff = {
        net: P.net,
        segments: { requested: segs.length, found: segResults.length - missingSegs.length, missing: missingSegs },
        vias: { requested: vias.length, found: viaResults.length - missingVias.length, missing: missingVias },
        /* 撤回依据：本次读回确认归属的图元 ID 清单 */
        createdLineIds: segResults.filter((s) => s.id != null).map((s) => s.id),
        createdViaIds: viaResults.filter((v) => v.id != null).map((v) => v.id),
      };
      let splitByNative = false;
      const covered = missingSegs.length ? segResults.every((s) => {
        if (s.found) return true;
        const full = { ...s.requested, net: s.requested.net ?? P.net, widthMil: s.requested.widthMil ?? P.widthMil };
        if (hasCoveringSegment(after, full)) return true;
        if (coveredByUnion(before, after, full)) { splitByNative = true; return true; }
        return false;
      }) : true;
      if (!missingSegs.length && !missingVias.length) return { ok: true, diff, affectedNets: [P.net] };
      if (covered && !missingVias.length) return { ok: true, diff: { ...diff, mergedByNative: true, ...(splitByNative ? { splitByNative: true } : {}) }, affectedNets: [P.net] };
      return {
        ok: false, reconcile: true, diff,
        message: '路径读回不完整：缺 ' + missingSegs.length + '/' + segs.length + ' 段、'
          + missingVias.length + '/' + vias.length + ' 孔',
      };
    }
    default:
      return { ok: false, reconcile: true, message: '未实现的动作无法验证: ' + request.action };
  }
}

function findSegmentInBoard(board, s) {
  for (const l of board.lines || []) {
    if (String(l.net) !== String(s.net)) continue;
    if (Number(l.layerId) !== Number(s.layerId)) continue;
    if (Math.abs(l.widthMil - s.widthMil) > TOL) continue;
    const forward = Math.hypot(l.x1 - s.x1, l.y1 - s.y1) <= TOL && Math.hypot(l.x2 - s.x2, l.y2 - s.y2) <= TOL;
    const reverse = Math.hypot(l.x1 - s.x2, l.y1 - s.y2) <= TOL && Math.hypot(l.x2 - s.x1, l.y2 - s.y1) <= TOL;
    if (forward || reverse) return l;
  }
  return null;
}

/** 请求段是否被读回中同网同层、不窄于请求的共线铜箔以无缺口的并集（容差 0.0002mil）完整覆盖。
 *  本次写入必须确有新线对象出现，避免把"什么都没写"的空操作当成拆分成功。 */
function coveredByUnion(before, after, s) {
  const beforeIds = new Set((before.lines || []).map((l) => l.id));
  if (!(after.lines || []).some((l) => !beforeIds.has(l.id))) return false;
  return coveredLine({ net: String(s.net), layerId: Number(s.layerId), x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, widthMil: s.widthMil },
    after.lines || []);
}

/** 读回中是否有一段同网同层导线完整覆盖请求段（应对原生合并/拆分） */
function hasCoveringSegment(board, s) {
  const reqLen = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  if (reqLen < 0.01) return false;
  for (const l of board.lines || []) {
    if (String(l.net) !== String(s.net)) continue;
    if (Number(l.layerId) !== Number(s.layerId)) continue;
    if (Math.abs(l.widthMil - s.widthMil) > TOL) continue;
    const a = pointOnSegment(s.x1, s.y1, l);
    const b = pointOnSegment(s.x2, s.y2, l);
    if (a && b) return true;
  }
  return false;
}

function pointOnSegment(x, y, seg, tol = TOL) {
  const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(x - seg.x1, y - seg.y1) <= tol;
  let t = ((x - seg.x1) * dx + (y - seg.y1) * dy) / len2;
  if (t < -1e-9 || t > 1 + 1e-9) return false;
  const px = seg.x1 + Math.max(0, Math.min(1, t)) * dx;
  const py = seg.y1 + Math.max(0, Math.min(1, t)) * dy;
  return Math.hypot(x - px, y - py) <= tol;
}

function countsOf(board) {
  return {
    components: (board.components || []).length,
    lines: (board.lines || []).length,
    vias: (board.vias || []).length,
  };
}

function summarizeAct(v) {
  return { ok: v.ok, created: v.created || [], modified: v.modified || [], delta: v.delta || null,
    ...(v.groundRebuilt!==undefined?{groundRebuilt:v.groundRebuilt===true}:{}),
    ...(v.beforePads ? { beforePads: v.beforePads, afterPads: v.afterPads || [] } : {}),
    removedLineIds: v.removedLineIds || [], removedViaIds: v.removedViaIds || [],
    ...(v.sourceLayout ? { sourceLayout: v.sourceLayout } : {}) };
}

/** 判断一次「结果未知」的写入实际落在哪一类：未执行/已执行/部分执行/未知 */
export function classifyWriteOutcome(prepared, afterBoard, request) {
  if (!prepared) return { changed: null, verdict: 'UNKNOWN' };
  if(request.parameters?.designator)return {changed:null,verdict:'UNKNOWN',reason:'Designator changes require full source and native text BBox reconciliation'};
  if(request.action==='modify_pad_heatwelding'){
    const afterHash=padHeatWeldingHash(afterBoard);
    if(!prepared.beforePadHeatWeldingHash||!afterHash)return {changed:null,verdict:'UNKNOWN'};
    const changed=prepared.beforePadHeatWeldingHash!==afterHash||prepared.beforePhysicalHash!==physicalHash(afterBoard);
    return {changed,verdict:changed?'UNKNOWN':'NOT_EXECUTED'};
  }
  const before = prepared.beforeCounts || {};
  const after = countsOf(afterBoard);
  const changed = prepared.beforePhysicalHash ? prepared.beforePhysicalHash !== physicalHash(afterBoard)
    : before.components !== after.components || before.lines !== after.lines || before.vias !== after.vias;
  const expected = expectedCountDelta(request);
  let verdict = 'UNKNOWN';
  if (!changed) verdict = 'NOT_EXECUTED';
  else if (expected.components === after.components - before.components
    && expected.lines === after.lines - before.lines
    && expected.vias === after.vias - before.vias) verdict = 'FULLY_EXECUTED';
  else verdict = 'PARTIAL_OR_MERGED';
  return { changed, verdict, before, after, expected };
}

function expectedCountDelta(request) {
  const P = request.parameters || {};
  switch (request.action) {
    case 'move_component':
    case 'place_component': return { components: 0, lines: 0, vias: 0 };
    case 'create_segment': return { components: 0, lines: 1, vias: 0 };
    case 'create_via': return { components: 0, lines: 0, vias: 1 };
    case 'connect_path': return {
      components: 0,
      lines: (P.segments || []).length,
      vias: (P.vias || []).length,
    };
    default: return { components: 0, lines: 0, vias: 0 };
  }
}

async function tryReadBoard(taskId,options={}) {
  try {
    const r = await readBoard(taskId, { includeDrc: false,...options });
    return r.ok ? r : null;
  } catch {
    return null;
  }
}

/* ── 终态记录 ─────────────────────────────────────────────────── */

function endRejected(taskId, state, request, requestHash, code, message, extra = {}) {
  const record = {
    kind: 'reject', at: now(), operationId: request.operationId, requestHash,
    action: request.action, code, message, ...extra,
  };
  appendOperation(taskId, record);
  const next = { ...readState(taskId) };
  next.counts = { ...next.counts };
  next.counts.actions = (next.counts.actions || 0) + 1;
  next.counts.rejected = (next.counts.rejected || 0) + 1;
  next.progress = bumpProgress(next, code);
  saveState(taskId, next);
  const hint = noProgressHint(next);
  return {
    ok: false, status: 'REJECTED', revision: next.revision,
    operationId: request.operationId,
    error: { code, message, nextStep: nextStepFor(code) },
    checks: extra.checks || undefined,
    pending: extra.pending || undefined,
    detail: extra.detail || undefined,
    noProgress: hint || undefined,
    note: '动作被拒绝；工程未发生未登记修改',
  };
}

function endUncertain(taskId, state, request, requestHash, code, message, extra = {}) {
  const record = {
    kind: 'uncertain', at: now(), operationId: request.operationId, requestHash,
    action: request.action, code, message, ...extra,
  };
  appendOperation(taskId, record);
  const next = { ...readState(taskId) };
  next.status = 'RECOVERY_REQUIRED';
  next.counts = { ...next.counts };
  next.counts.actions = (next.counts.actions || 0) + 1;
  next.progress = bumpProgress(next, code);
  saveState(taskId, next);
  return {
    ok: false, status: 'UNCERTAIN', revision: next.revision,
    operationId: request.operationId,
    error: { code, message, nextStep: 'reconcile' },
    detail: extra,
    noProgress: noProgressHint(next) || undefined,
    note: '结果不确定：先运行 reconcile 对账，禁止盲目重发写命令',
  };
}

function nextStepFor(code) {
  return {
    [ERROR_CODES.STALE_STATE]: 'observe',
    [ERROR_CODES.CONSTRAINT_VIOLATION]: 'suggest-or-adjust',
    [ERROR_CODES.UNSUPPORTED_GEOMETRY]: 'stop-and-report',
    [ERROR_CODES.SESSION_LOST]: 'reconcile',
    [ERROR_CODES.WRITE_UNCERTAIN]: 'reconcile',
    [ERROR_CODES.READBACK_MISMATCH]: 'reconcile',
    [ERROR_CODES.RECOVERY_REQUIRED]: 'reconcile',
    [ERROR_CODES.OPERATION_CONFLICT]: 'new-operation-id',
    [ERROR_CODES.PROTOCOL_INVALID]: 'fix-request',
    [ERROR_CODES.TARGET_NOT_FOUND]: 'observe',
  }[code] || 'stop-and-report';
}

/* ── 无进展诊断（UR-31） ──────────────────────────────────────────
 *
 * 必须持久化：每个 CLI 命令都是独立 Node 进程，模块级计数器跨调用永远归零，
 * 那样「连续失败多少次」根本看不见。所以计数写进 state.json 的 progress 字段。
 * 阈值是暂定值，需在基准采集中校准（设计文档 10.4「具体次数和阈值在开发基准中制定」）。
 */
export const NO_PROGRESS_THRESHOLD = 5;

function bumpProgress(state, kind) {
  const p = { ...(state.progress || { consecutiveRejects: 0, lastRejectCode: null, maxConsecutiveRejects: 0 }) };
  if (kind === 'accept') {
    if (p.consecutiveRejects >= NO_PROGRESS_THRESHOLD) {
      p.lastNoProgressAt = new Date().toISOString();
    }
    p.consecutiveRejects = 0;
    p.lastRejectCode = null;
  } else {
    p.consecutiveRejects = (p.consecutiveRejects || 0) + 1;
    p.lastRejectCode = kind;
    p.maxConsecutiveRejects = Math.max(p.maxConsecutiveRejects || 0, p.consecutiveRejects);
  }
  return p;
}

/** 当前是否已达到无进展阈值，需要提示模型换策略 */
export function noProgressHint(state) {
  const n = state?.progress?.consecutiveRejects || 0;
  if (n < NO_PROGRESS_THRESHOLD) return null;
  return {
    rule: 'NO_PROGRESS',
    consecutiveRejects: n,
    lastRejectCode: state.progress.lastRejectCode || null,
    message: '连续 ' + n + ' 次动作被拒绝（阈值 ' + NO_PROGRESS_THRESHOLD
      + '）：同一策略继续下去大概率还是失败。先 reconcile + observe 看清现状，或换候选/换目标/停下报告。',
  };
}


