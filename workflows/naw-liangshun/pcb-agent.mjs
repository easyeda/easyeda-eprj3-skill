#!/usr/bin/env node
/**
 * pcb-agent.mjs —— AI 交互式 PCB 工作流入口（协议 pcb-interactive-task/v1）
 *
 * 与旧入口 `pcb-task.mjs plan/run/status` 的关系：
 *   - 旧入口语义完全不变（整板自动跑），本文件**不修改**它。
 *   - 本入口是新的「逐步交互」协议：观察 → 选候选/自定义 → 受控执行 → 写后读回 → 保存/继续。
 *   - 两者共用同一套共享实现（CLI 封装、副本隔离、几何读回、原生验收），不各写一套 PCB 核心。
 *
 * 命令：
 *   analyze   --task <json>                    只读分析源工程，不建副本、不启动 EDA
 *   approve   --task <json> --decision <json>   记录预算/方案确认（绑定计划哈希）
 *   prepare   --task <json>                    建隔离副本、导入原器件与网络、读回真实几何
 *   observe   --task <json> [--query <json>]   结构化观察（整板摘要 / 器件 / 网络 / 区域）
 *   suggest   --task <json> --request <json>   算法候选（位置 / 路径）
 *   act       --task <json> --request <json>   受控动作（含写后读回）
 *   route     --task <json>                    布线一次运行到底，结束后等待用户审阅
 *   check     --task <json> [--scope local|board]
 *   save      --task <json>                    保存原生部分工程
 *   checkpoint--task <json>                    记录检查点
 *   undo      --task <json> --operation <op>   补偿撤回（核对实际恢复）
 *   reconcile --task <json>                    对账：会话/租约/残留动作/恢复路径
 *             --refresh-layout-baseline       新隔离纯布局分支的读回版本刷新（关闭/冷开/推进版本）
 *   resume    --task <json>                    新 attempt 重开写会话
 *   branch    --task <json> --name <newTaskId> 复制任务与工程分支
 *             --project-params <json>          纯布局分支补充电气/接口方向声明，重新审阅
 *             --diagnostic-authorization <json> 显式诊断修复分支授权，需 --repair-limits
 *   finalize  --task <json> [--target partial|pcb] 保存→关闭→冷开→对应目标验收
 *   manufacture --task <json>                  当前冷开验收后导出并核对制造文件
 *   status    --task <json>                    只读状态汇总
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {defaultOutputDir} from './02-pcb-generator/assets/runtime/workflow/config.mjs';

import {
  ERROR_CODES, COORD_SOURCES, ProtocolError, failResult,
  validateTaskFile, validateObserveRequest, validateSuggestRequest, validateActionRequest,
  OBSERVE_SCHEMA, APPROVAL_SCHEMA, ACTION_SCHEMA, sha256, stableStringify, actionScope,
} from './02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {
  ensureTaskDirs, readState, writeState, requireState, taskDirs, writeJson,
  readOperations, geometryHash, assertNoPendingWrites, unresolvedWrites, nextAttemptId, physicalHash, appendOperation,
} from './02-pcb-generator/assets/runtime/interactive/task.mjs';
import {
  acquireLease, releaseLease, readLease, readSession, openWriterSession,
  closeWriterSession,
  withWriterLease,
} from './02-pcb-generator/assets/runtime/interactive/session.mjs';
import { observe, withoutBoard, readBoard } from './02-pcb-generator/assets/runtime/interactive/observe.mjs';
import { placementCandidates, pathCandidates } from './02-pcb-generator/assets/runtime/interactive/candidates.mjs';
import { FUSION_KINDS, fusionSuggestion } from './02-pcb-generator/assets/runtime/interactive/fusion.mjs';
import {previewPlacementRows} from './02-pcb-generator/assets/runtime/interactive/placement-rows.mjs';
import {readDesignatorBounds} from './02-pcb-generator/assets/runtime/interactive/designator.mjs';
import {predictPlacementGeometry,verifyLayout} from './02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from './02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import { placementReachabilityGate } from './02-pcb-generator/assets/runtime/interactive/placement-probe.mjs';
import { buildRules } from './02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {bindRequiredRoutingRules} from './02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {verifyBoardThicknessReceipt} from './02-pcb-generator/assets/runtime/workflow/lib/board-thickness.mjs';
import {prepareFanoutRules,planningImplementationKey} from './02-pcb-generator/assets/runtime/interactive/fanout-cache.mjs';
import {inspectRoutingQuality} from './02-pcb-generator/assets/runtime/interactive/routing-quality.mjs';
import { executeAction } from './02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {
  saveProject, checkpoint, undoOperation, reconcileTask, resumeTask, finalizeTask,
} from './02-pcb-generator/assets/runtime/interactive/journal.mjs';
import { connectivityReport } from './02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import { planGround, applyGroundConnectivityProof } from './02-pcb-generator/assets/runtime/interactive/ground.mjs';
import { buildInitialization, resolveInitializationLayers } from './02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import { coldInitializationBaseline } from './02-pcb-generator/assets/runtime/interactive/initialization-cold.mjs';
import { planLayoutAction,nativePlacementView,layoutCircuitForState,projectCircuit,bindPlacementProjectRules,verifyPreparedInitialization } from './02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {saveForFinishing,readBoundNative,selectNativeFile} from './02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import { planRouteAction } from './02-pcb-generator/assets/runtime/interactive/routing.mjs';
import { attachCandidateActions, planStepAction } from './02-pcb-generator/assets/runtime/interactive/suggest-actions.mjs';
import { groupPreview, writeGroupPlan, readGroupPlan, nextPlanStep } from './02-pcb-generator/assets/runtime/interactive/group-plan.mjs';
import { autoRoute, AutoRouteStop, connectionOptions } from './02-pcb-generator/assets/runtime/interactive/auto-route.mjs';
import { withLayoutKeyCache } from './02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import { taskBudgetStatus,budgetStatus } from './02-pcb-generator/assets/runtime/interactive/budget.mjs';
import {initialWorkflow,assertStageAllows,assertAuthoringAllows,approveReviewedLayout,reviewFilesCurrent,routingPermission} from './02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {saveLayoutReview,saveRoutedPlacementReview,saveSnapshot,savedLayoutBranchSource} from './02-pcb-generator/assets/runtime/interactive/review.mjs';
import {restoreUncertain} from './02-pcb-generator/assets/runtime/interactive/restore.mjs';
import {repairBranchConstraints,routingBranchConstraints,projectBranchConstraints,verifyProjectBranchLayout,projectBranchWorkflow,inspectProjectBranchSource,carryReviewedLayout,adoptBranchBaseline,adoptedLayoutProvenance,adoptedLayoutConstraints} from './02-pcb-generator/assets/runtime/interactive/continuation.mjs';
import {nativePcbGeometry} from './02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {reworkAttachedPlacement,resolveAttachedPlacement} from './02-pcb-generator/assets/runtime/interactive/attached-placement-task.mjs';
import {memoizedFailure} from './02-pcb-generator/assets/runtime/interactive/suggestion-memory.mjs';
import {manufactureTask,manufacturingStatus} from './02-pcb-generator/assets/runtime/interactive/manufacturing.mjs';
import {refreshLayoutBaseline} from './02-pcb-generator/assets/runtime/interactive/layout-baseline.mjs';
import {currentProjectFiles} from './02-pcb-generator/assets/runtime/interactive/project-manifest.mjs';
import {evaluatePcbCompletion,verifyCompletionRequiredQuality,completionVerifierIdentity} from './02-pcb-generator/assets/runtime/interactive/completion.mjs';
import {placementOnlyDeclaration} from './02-pcb-generator/assets/runtime/interactive/placement-only.mjs';
import {diagnosticThicknessRoutingDeclaration,diagnosticThicknessRoutingBinding,diagnosticThicknessRoutingActive} from './02-pcb-generator/assets/runtime/interactive/diagnostic-thickness-routing.mjs';
import {prepareDiagnosticRepairBranch,auditDiagnosticRepairLifecycle,diagnosticRepairAuditFailureState,verifyDiagnosticRepairCopy,sealDiagnosticRepairBranch} from './02-pcb-generator/assets/runtime/interactive/diagnostic-repair-branch.mjs';
import {verifyLayoutNative,verifyProjectNative} from './02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {projectFiles} from './02-pcb-generator/assets/runtime/interactive/versions.mjs';
import {validateFootprintRevision,applyFootprintRevision,recoverFootprintRevision} from './02-pcb-generator/assets/runtime/interactive/footprint-revision.mjs';
import {reconstructTask} from './02-pcb-generator/assets/runtime/interactive/reconstruction.mjs';
import {sourceDigest} from './02-pcb-generator/assets/runtime/interactive/source-digest.mjs';
import {resolveSourceFootprintDocuments} from './02-pcb-generator/assets/runtime/scripts/pcb-footprint-boundary.mjs';
import {bindFootprintVias} from './02-pcb-generator/assets/runtime/scripts/pcb-footprint-vias.mjs';
import {reviseLayoutRequirements} from './02-pcb-generator/assets/runtime/interactive/layout-requirements.mjs';
import {auditLayoutArrangement} from './02-pcb-generator/assets/runtime/interactive/layout-arrangement.mjs';
import {bindLayoutServicePlan} from './02-pcb-generator/assets/runtime/interactive/layout-service-plan.mjs';
import {layoutServiceInventory} from './02-pcb-generator/assets/runtime/workflow/lib/layout-services.mjs';
import {currentPathInventory} from './02-pcb-generator/assets/runtime/workflow/lib/current-path-inventory.mjs';
import {parseJlcNetlist} from './02-pcb-generator/assets/runtime/workflow/lib/jlc-netlist.mjs';
import {verifyRoutedSourceAdoption} from './02-pcb-generator/assets/runtime/interactive/routed-source-adoption.mjs';
import {reworkAdoptedTask,resolveAdoptedReplacement,reviseAdoptedPositionSources,reopenRoutingRework,reopenLoadedRoutingRework} from './02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
import {reviseRoutingInput} from './02-pcb-generator/assets/runtime/interactive/routing-input.mjs';
import {refreshSavedReadback} from './02-pcb-generator/assets/runtime/interactive/readback-refresh.mjs';
import {settleSavedCheckpoint} from './02-pcb-generator/assets/runtime/interactive/saved-checkpoint-recovery.mjs';

const WORKSPACE = import.meta.dirname;
const requireTrue = (ok, message) => { if (!ok) throw new Error(message); };
const readJsonFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/* ── 参数解析 ─────────────────────────────────────────────────── */

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') { out.help = true; continue; }
    if (!k.startsWith('--')) { out._.push(k); continue; }
    const name = k.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { out[name] = true; continue; }
    out[name] = next;
    i++;
  }
  return out;
}

function finalizationTarget(value) {
  if (value === undefined) return 'partial';
  if (!['partial', 'pcb'].includes(value)) throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID, '--target must be partial or pcb');
  return value;
}

/** 读取 JSON 参数：既接受文件路径，也接受内联 JSON 字符串（以 { 开头） */
function readParam(value, what) {
  requireTrue(typeof value === 'string' && value.trim(), '缺少 ' + what);
  const t = value.trim();
  if (t.startsWith('{')) {
    try {
      return JSON.parse(t);
    } catch (e) {
      throw new Error(what + ' 的内联 JSON 解析失败: ' + String(e.message || e));
    }
  }
  const f = path.resolve(WORKSPACE, t);
  requireTrue(fs.existsSync(f), what + ' 文件不存在: ' + f);
  return readJsonFile(f);
}

/* ── 任务装载 ─────────────────────────────────────────────────── */

/** 解析任务：返回 { task, taskFile, paths, constraints } */
function loadTask(taskArg, { mustExist = true } = {}) {
  requireTrue(typeof taskArg === 'string' && taskArg.length > 0, '缺少 --task <任务JSON>');
  const taskFile = path.resolve(WORKSPACE, taskArg);
  requireTrue(!mustExist || fs.existsSync(taskFile), '任务文件不存在: ' + taskFile);
  const task = validateTaskFile(readJsonFile(taskFile));
  const base = path.dirname(taskFile);
  const resolve = (v) => (typeof v === 'string' && v.trim() ? path.resolve(base, v) : null);
  const dirs = ensureTaskDirs(task.taskId);
  const paths = {
    source: resolve(task.source),
    netlist: resolve(task.netlist),
    constraints: resolve(task.constraints),
    adoptedLayoutReview: resolve(task.adoptedLayoutReview),
    adoptedLayoutOperations: resolve(task.adoptedLayoutOperations),
    output: resolve(task.output) || defaultOutputDir(WORKSPACE),
  };
  /* 任务文件本身也留一份到任务目录，便于任务目录自包含 */
  if (!fs.existsSync(dirs.taskFile)) {
    writeJson(dirs.taskFile, { ...task, _sourceTaskFile: taskFile });
  }
  const constraints = paths.constraints && fs.existsSync(paths.constraints) ? readJsonFile(paths.constraints) : {};
  return { task, taskFile, paths, constraints, dirs };
}

/** 坐标来源表：区分机械锁定 / 用户偏好 / 算法初值 / AI 选择（UR-16） */
function coordSourceResolver({ constraints, state }) {
  const pcb = constraints.pcb || constraints || {};
  const locked = new Set((pcb.lockedRefs || []).map(String));
  const positions = pcb.positions && typeof pcb.positions === 'object' ? pcb.positions : {};
  const agentChoices = state?.coordSources || {};
  return (ref) => {
    if (locked.has(String(ref))) return COORD_SOURCES.MECHANICAL_FIXED;
    if (agentChoices[ref] === COORD_SOURCES.AGENT_CHOICE) return COORD_SOURCES.AGENT_CHOICE;
    if (agentChoices[ref] === COORD_SOURCES.ADOPTED_LAYOUT) return COORD_SOURCES.ADOPTED_LAYOUT;
    if (state?.adoptedLayout?.schema==='pcb-adopted-layout/v1'&&state.adoptedLayout.identityEqual===true) return COORD_SOURCES.ADOPTED_LAYOUT;
    if (Object.prototype.hasOwnProperty.call(positions, ref)) return COORD_SOURCES.USER_PREFERRED;
    /* 导入后由 EDA 自动散放的位置是初值，绝不能当成用户指定 */
    return COORD_SOURCES.GENERATED_SEED;
  };
}

function assertInputBindings(paths, state) {
  if (!!paths.netlist !== !!state.bindings?.netlistSha256
    || !!paths.constraints !== !!state.bindings?.constraintsSha256
    || (paths.netlist && (!fs.existsSync(paths.netlist) || sha(paths.netlist) !== state.bindings?.netlistSha256))
    || (paths.constraints && (!fs.existsSync(paths.constraints) || sha(paths.constraints) !== state.bindings?.constraintsSha256))) {
    throw new ProtocolError(ERROR_CODES.STALE_STATE, '网表或约束已改变，原任务绑定失效；使用新 taskId 和当前工程输入');
  }
  if(state.bindings?.placementOnly){
    const constraints=paths.constraints?readJsonFile(paths.constraints):{};
    const current=placementOnlyDeclaration(constraints.pcb||constraints,{taskId:state.bindings.placementOnly.taskId});
    if(stableStringify(current)!==stableStringify(state.bindings.placementOnly))
      throw new ProtocolError(ERROR_CODES.STALE_STATE,'仅布局授权或范围绑定改变；不得沿用原任务升级布线或验收');
  }
  const constraints=paths.constraints?readJsonFile(paths.constraints):{};
  if(diagnosticThicknessRoutingActive(constraints.pcb||constraints,state))
    diagnosticThicknessRoutingBinding(constraints.pcb||constraints,state,{taskId:state.bindings?.diagnosticThicknessRouting?.taskId});
}

function assertNotPlacementOnly(state,constraints,operation){
  if(state?.bindings?.placementOnly||Object.hasOwn(constraints.pcb||constraints,'placementOnly'))
    throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,'仅布局任务禁止'+operation+'；须解决原阻断后以新严格任务重新冷开和审阅');
}

/* ── analyze：只读分析 ────────────────────────────────────────── */

async function cmdAnalyze(args) {
  const { task, paths, constraints, dirs } = loadTask(args.task);
  const { resolveProjectSource, readExternalNetlist, compareNetlists } = await import('./02-pcb-generator/scripts/from-project.mjs');

  const findings = [];
  const source = resolveProjectSource(paths.source);
  const manifest = source.manifest;
  const schematics = Object.keys(manifest.profile?.schematics || {});
  const boards = Object.keys(manifest.profile?.boards || {});
  const pcbs = Object.keys(manifest.profile?.pcbs || {});
  if (pcbs.length === 0) findings.push({ kind: 'NO_PCB', message: '源工程只有原理图，没有 PCB；prepare 会创建并关联 PCB' });
  let netlistInfo = null;
  if (paths.netlist) {
    if (!fs.existsSync(paths.netlist)) {
      findings.push({ kind: 'NETLIST_MISSING', message: '任务声明的独立网表不存在: ' + paths.netlist });
    } else {
      const ext = readExternalNetlist(paths.netlist);
      netlistInfo = { path: paths.netlist, format: ext.format, nets: ext.nets.length, pins: ext.nets.reduce((s, n) => s + n.pins.length, 0), sha256: ext.sha256 };
    }
  } else {
    findings.push({ kind: 'NO_EXTERNAL_NETLIST', message: '未提供独立网表；只能用原理图导出的网表核对，报告须说明证据来源' });
  }

  let serviceInventory=null,currentPaths=null;
  if(paths.netlist&&fs.existsSync(paths.netlist)){
    try{const text=fs.readFileSync(paths.netlist,'utf8').replace(/^\uFEFF/,'');
      const parsed=text.trimStart().startsWith('{')?JSON.parse(text):null;
      if(parsed?.components){const sourceCircuit=parseJlcNetlist(parsed);serviceInventory=layoutServiceInventory({...sourceCircuit,pcb:constraints.pcb||constraints});
        currentPaths=currentPathInventory(parsed,constraints.pcb||constraints);
        if(currentPaths.unresolved.length)findings.push({kind:'POWER_WIDTH_REVIEW_REQUIRED',nets:currentPaths.unresolved,
          message:'Functional load/switch/sense paths need explicit width review before routing; signal default is not a current rating.'});}
      else findings.push({kind:'SERVICE_INVENTORY_METADATA_REQUIRED',message:'Complete service inventory needs component metadata in addition to net names.'});
    }catch(e){findings.push({kind:'SERVICE_INVENTORY_NOT_VERIFIED',message:e.message});}
  }
  const plan = {
    ok: true,
    taskId: task.taskId,
    mode: 'analyze',
    source: { dir: source.dir, index: source.index, schematics, boards, pcbs, profile: manifest.profile ? 'present' : 'missing' },
    externalNetlist: netlistInfo,
    constraints: { path: paths.constraints, declared: Object.keys(constraints.pcb || constraints || {}).length > 0 },
    layerPreference: task.layers ?? constraints.pcb?.layers ?? 'auto',
    willCreatePcb: pcbs.length === 0,
    edaStarted: false,
    findings,
    serviceInventory,
    currentPaths,
    nextStep: 'prepare',
    note: 'analyze 是只读的：不复制工程、不打开 EDA、不写锁或收据',
  };
  writeJson(dirs.planFile, plan);

  /* 复杂度估算（估时的输入，不是承诺） */
  const estimate = estimateComplexity({ netlistInfo, boards: boards.length, schematics: schematics.length, pcbs: pcbs.length });
  writeJson(path.join(dirs.base, 'plan.json'), { ...plan, estimate });
  return { ...plan, estimate };
}

function estimateComplexity({ netlistInfo, pcbs }) {
  const pins = netlistInfo?.pins ?? null;
  const nets = netlistInfo?.nets ?? null;
  /* 只用「可观测的输入量」给出区间；没有历史样本时明确标为低置信 */
  const bases = [];
  if (pins !== null) {
    const low = Math.max(3, Math.round(pins * 0.15));
    const high = Math.max(low + 5, Math.round(pins * 0.6));
    bases.push({ driver: 'connectedPins', pins, rangeMinutes: [low, high] });
  }
  return {
    confidence: bases.length ? 'low (no historical samples for this board)' : 'none',
    bases,
    note: '这只是估时输入；实际执行前必须由用户确认预算。没有历史统计时不得承诺精确分钟数。',
    missingForBetterEstimate: ['本工程历史运行时间', '密集焊盘/细间距统计', '固定机械件数量', '层数与参考层方案'],
  };
}

/* ── approve：记录用户确认 ────────────────────────────────────── */

async function diagnosticRepairColdAudit(taskId,state,constraints,{requirePermission=true,expectedBoard}={}) {
  const result=await auditDiagnosticRepairLifecycle({taskId,state,constraints,requirePermission,expectedBoard,io:{
    open:()=>openWriterSession(taskId,state.bindings.projectPath),session:()=>readSession(taskId),
    read:()=>readBoard(taskId,{includeDrc:true}),save:()=>saveProject(taskId,{reason:'diagnostic-repair-branch'}),
    bound:board=>readBoundNative(taskId,board),close:()=>closeWriterSession(taskId),
    files:()=>projectFiles(path.dirname(state.bindings.projectPath)),
    verify:board=>({layout:verifyLayoutNative(taskId,board,constraints,{allowExistingCopperForPlacement:true}),
      project:verifyProjectNative(taskId,board,constraints,{layoutOnly:true})}),
  }});
  const file=path.join(taskDirs(taskId).evidenceDir,'diagnostic-repair-cold-'+Date.now()+'-'+crypto.randomBytes(4).toString('hex')+'.json');
  writeJson(file,result);
  const persistedResult=readJsonFile(file);
  appendOperation(taskId,{kind:result.ok?'diagnostic-repair-cold-audit':'diagnostic-repair-cold-rejected',at:new Date().toISOString(),
    revision:state.revision,evidence:file,code:persistedResult.code||null});
  if(!result.ok){
    const current=requireState(taskId),next=diagnosticRepairAuditFailureState(current,persistedResult);
    if(next!==current)writeState(taskId,next);
    throw new ProtocolError(persistedResult.code||'READBACK_MISMATCH',persistedResult.message||'Diagnostic repair cold audit failed',{evidence:file});
  }
  return {audit:persistedResult,auditFile:file};
}

async function cmdApprove(args) {
  const { task, dirs, paths, taskFile, constraints } = loadTask(args.task);
  requireTrue(args.decision, '缺少 --decision <批准记录JSON>');
  const decisionFile = path.resolve(WORKSPACE, args.decision);
  requireTrue(fs.existsSync(decisionFile), '批准记录不存在: ' + decisionFile);
  const decision = readJsonFile(decisionFile);
  /* 批准记录允许的字段：预算与范围必须可审计，但不接受任意字段（避免塞入可执行内容） */
  const allowed = new Set([
    'approved', 'approvedBy', 'approvedAt', 'budget', 'planHash', 'notes', 'source',
    'scope', 'notInScope', 'fixture', 'plannedActions', 'negativeTests', 'reviewId', 'diagnosticExceptionHash', 'diagnosticThicknessAuthorizationSha256',
  ]);
  const bad = Object.keys(decision).filter((k) => !allowed.has(k));
  requireTrue(bad.length === 0, '批准记录含未知字段: ' + bad.join(', '));
  requireTrue(typeof decision.approved === 'boolean', 'decision.approved 必须是布尔值');
  if(args.stage!==undefined) {
    requireTrue(args.stage==='routing','--stage 目前仅支持 routing');
    assertNotPlacementOnly(readState(task.taskId),constraints,'布线批准');
    return withWriterLease(task.taskId,async()=>{
      let state=requireState(task.taskId);assertInputBindings(paths,state);assertNoPendingWrites(task.taskId);
      requireTrue(state.status!=='RECOVERY_REQUIRED','未结算任务不能批准布线');
      const diagnosticCarry=Boolean(args['carry-layout']&&state.diagnosticRepairBranch);
      let actual;
      if(!diagnosticCarry){
        const opened=await openWriterSession(task.taskId,state.bindings.projectPath);requireTrue(opened.ok,'无法打开当前工程核对布局');
        actual=await readBoard(task.taskId);requireTrue(actual.ok&&actual.board.readIntegrity?.complete!==false,'布局实际读回不完整');
      }
      if(args['carry-layout']){
        requireTrue(args['carry-layout']===true&&state.branchedFrom,'--carry-layout 仅供保留已确认布局的独立修复分支');
        const r=state.workflow?.currentReview;requireTrue(r&&reviewFilesCurrent(r),'父布局文件哈希不完整');
        const sourceDoc=readJsonFile(r.coordinatesPath),origin=state.workflow.continuationSource;
        requireTrue(origin&&sha256(stableStringify(origin.constraints))===origin.constraintsHash,'父约束绑定不完整');
        let diagnosticContinuation;
        if(state.diagnosticRepairBranch){
          requireTrue(fs.existsSync(state.diagnosticRepairBranch.path)&&sha(state.diagnosticRepairBranch.path)===state.diagnosticRepairBranch.sha256,'诊断修复分支证据缺失或哈希改变');
          const proof=readJsonFile(state.diagnosticRepairBranch.path);
          diagnosticContinuation=await diagnosticRepairColdAudit(task.taskId,state,constraints,{requirePermission:false,expectedBoard:proof.copy.board});
          actual={ok:true,board:diagnosticContinuation.audit.board};
        }else await saveForFinishing(task.taskId);
        const {raw}=readBoundNative(task.taskId,actual.board);
        const {resolveProjectSource}=await import('./02-pcb-generator/scripts/from-project.mjs');
        const {selectNativeFile}=await import('./02-pcb-generator/assets/runtime/interactive/finishing.mjs');
        const source=resolveProjectSource(r.projectPath),pcbs=Object.values(source.manifest.profile.pcbs||{});
        requireTrue(pcbs.length===1,'父布局不能唯一定位 PCB');
        const sourceRaw=nativePcbGeometry(selectNativeFile(path.join(source.dir,'pcb'),pcbs[0].uuid));
        const carried=carryReviewedLayout(state,actual.board,raw,sourceRaw,sourceDoc.board,origin.constraints,constraints,{diagnosticContinuation});
        const file=path.join(dirs.evidenceDir,'layout-continuation-'+Date.now()+'.json');
        writeJson(file,{...carried,board:actual.board,at:new Date().toISOString()});
        carried.files=[...carried.files,{path:file,sha256:sha(file)}];carried.coordinatesPath=file;
        const adopted=adoptBranchBaseline(state,geometryHash(actual.board),readOperations(task.taskId),{evidence:file,source:decision.source});
        state=adopted.state;if(adopted.record)appendOperation(task.taskId,adopted.record);
        state.workflow={...state.workflow,currentReview:carried};state.geometryHash=geometryHash(actual.board);
      }
      requireTrue(!(state.workflow?.currentReview?.routedPlacement||state.workflow?.currentReview?.routingElectrical)||decision.budget===undefined,'布线中的位置或电气复核不得重新设置原预算');
      const next=approveReviewedLayout(state,state.workflow?.currentReview,actual.board,decision,constraints);
      if(decision.approved&&decision.budget){
        const prior=fs.existsSync(dirs.approvalFile)?readJsonFile(dirs.approvalFile):{};
        const approval={...prior,approved:true,approvedAt:decision.approvedAt||new Date().toISOString(),budget:decision.budget,source:decision.source,decisionFile,decisionSha256:sha(decisionFile)};
        budgetStatus(approval,readOperations(task.taskId));writeJson(dirs.approvalFile,approval);
      }
      next.workflow.routingApproval=next.workflow.routingApproval?{...next.workflow.routingApproval,decisionFile,decisionSha256:sha(decisionFile)}:null;
      writeState(task.taskId,next);appendOperation(task.taskId,{kind:'routing-approval',at:new Date().toISOString(),reviewId:decision.reviewId,approved:decision.approved,decisionFile,decisionSha256:sha(decisionFile)});
      return {ok:true,stage:next.workflow.stage,reviewId:decision.reviewId,note:'仅记录指定布局版本的布线确认；尚未执行任何布线'};
    });
  }
  const planFile = dirs.planFile;
  requireTrue(fs.existsSync(planFile), '缺少 plan.json；先运行 analyze');
  const planHash = sha256(stableStringify(readJsonFile(planFile)));
  if (decision.planHash && decision.planHash !== planHash) {
    return { ok: false, code: 'STALE_STATE', message: '批准记录绑定的 planHash 与当前计划不符；请重新 analyze 后再确认', currentPlanHash: planHash };
  }
  const record = {
    schema: APPROVAL_SCHEMA,
    approved: decision.approved,
    approvedBy: decision.approvedBy || 'unknown',
    approvedAt: decision.approvedAt || new Date().toISOString(),
    planHash,
    budget: decision.budget || null,
    source: decision.source || 'file',
    notes: decision.notes || null,
    scope:decision.scope||[],notInScope:decision.notInScope||[],decisionFile,decisionSha256:sha(decisionFile),
    bindings:{...(readState(task.taskId)?.bindings||{}),taskSha256:sha(taskFile),
      netlistSha256:paths.netlist&&fs.existsSync(paths.netlist)?sha(paths.netlist):null,
      constraintsSha256:paths.constraints&&fs.existsSync(paths.constraints)?sha(paths.constraints):null},
    caveat: '可写 JSON 不具备可信人类身份。本记录只能称为「流程确认」，不是模型无法伪造的安全授权。',
  };
  writeJson(dirs.approvalFile, record);
  /* 状态跟着批准结果走，但「记录批准」本身已经是成功操作：
     状态迁移失败时如实报告，不让它把整个 approve 变成失败（否则记录与结果不一致）。 */
  const state = readState(task.taskId);
  let statusChange = null;
  if (state) {
    const target = decision.approved
      ? (state.status === 'ANALYZED' ? 'READY' : state.status)
      : 'AWAITING_APPROVAL';
    try {
      state.status = target;
      writeState(task.taskId, state);
      statusChange = { ok: true, to: target };
    } catch (e) {
      statusChange = { ok: false, attempted: target, error: String(e.message || e) };
    }
  }
  return { ok: true, approval: record, statusChange };
}

/* ── prepare：副本 + 导入 + 读回 ──────────────────────────────── */

async function cmdAdoptRoutedSource(args){
  const {task,paths,constraints,dirs}=loadTask(args.task);
  return withWriterLease(task.taskId,async()=>{
    requireTrue(!readState(task.taskId),'Adoption must not overwrite an existing task');
    const plan=readParam(args.plan,'adoption plan');
    requireTrue(plan.taskId===task.taskId&&path.resolve(plan.sourceProject)===path.resolve(paths.source)
      &&path.dirname(path.resolve(plan.targetProject))===path.join(paths.output,task.taskId)
      &&path.resolve(plan.independentNetlist.path)===path.resolve(paths.netlist),'Adoption task paths differ');
    requireTrue(!readSession(task.taskId)||readSession(task.taskId).closedAt,'Adoption session must be confirmed closed');
    const proof=verifyRoutedSourceAdoption(plan),board=readJsonFile(proof.bindings.coldAudit.path).board;
    const evidence=path.join(dirs.evidenceDir,'source-adoption.json');writeJson(evidence,proof);
    const source=readJsonFile(proof.bindings.sourceContract.path);
    writeJson(path.join(dirs.evidenceDir,'source-contract.json'),source);
    writeJson(path.join(dirs.evidenceDir,'circuit.json'),{...source,pcb:constraints.pcb||constraints});
    const state={revision:0,status:'READY',attemptId:'attempt-0001',authoringMode:task.authoringMode,
      counts:{actions:0,accepted:0,rejected:0,deduplicated:0},geometryHash:proof.geometryHash,
      workflow:{...initialWorkflow(),stage:'ADOPTED_REWORK'},coordSources:Object.fromEntries(board.components.map(c=>[c.ref,COORD_SOURCES.ADOPTED_LAYOUT])),
      adoptedRouting:{path:evidence,sha256:sha(evidence)},
      bindings:{sourceHash:proof.sourceDigest,netlistSha256:sha(paths.netlist),constraintsSha256:sha(paths.constraints),
        projectPath:proof.projectPath,targetDir:path.dirname(proof.projectPath),copperLayers:board.copperLayers},
      baseline:{components:board.components.length,pads:board.components.reduce((n,c)=>n+c.pads.length,0),lines:board.lines.length,vias:board.vias.length}};
    writeState(task.taskId,state);appendOperation(task.taskId,{kind:'source-adoption',at:new Date().toISOString(),revision:0,evidence,sha256:sha(evidence)});
    return {ok:true,taskId:task.taskId,revision:0,status:'ADOPTED_REWORK',projectPath:proof.projectPath,evidence,routingAllowed:false,pcbVerified:false};
  });
}
async function cmdReworkAdopted(args){
  const {task,paths,constraints}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));
  if(args['reopen-loaded-source']===true)return reopenLoadedRoutingRework({taskId:task.taskId,paths,constraints,request:readParam(args.request,'reopen loaded source request')});
  if(args['reopen-routing']===true)return reopenRoutingRework({taskId:task.taskId,paths,constraints,request:readParam(args.request,'reopen routing rework')});
  return reworkAdoptedTask({taskId:task.taskId,paths,constraints,request:readParam(args.request,'adopted replacement request'),repairLoadedSource:args['repair-loaded-source']===true});
}
async function cmdReworkAttachedPlacement(args){
  const {task,paths,constraints}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));
  return reworkAttachedPlacement({taskId:task.taskId,paths,constraints,request:readParam(args.request,'attached placement request')});
}
async function cmdReviseAdoptedInput(args){
  const {task,paths,constraints}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));
  if(requireState(task.taskId).workflow?.stage==='ROUTING')return reviseRoutingInput({taskId:task.taskId,paths,constraints,request:readParam(args.request,'routing electrical input revision')});
  return reviseAdoptedPositionSources({taskId:task.taskId,paths,constraints,request:readParam(args.request,'adopted input revision')});
}
async function cmdPrepare(args) {
  const { task, paths, constraints: boundConstraints, dirs } = loadTask(args.task);
  const constraints = paths.adoptedLayoutReview ? adoptedLayoutConstraints(boundConstraints,readJsonFile(paths.adoptedLayoutReview)) : boundConstraints;
  requireTrue(args.visible===undefined||typeof args.visible==='boolean','--visible 必须为开关');
  const fp = await import('./02-pcb-generator/scripts/from-project.mjs');
  const { doctor, invokeFile, invokeFileArgs, sleep } = await import('./02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs');
  const { normalizeCircuit } = await import('./02-pcb-generator/assets/runtime/workflow/lib/normalize.mjs');
  const { parseJlcNetlist } = await import('./02-pcb-generator/assets/runtime/workflow/lib/jlc-netlist.mjs');

  const existing = readState(task.taskId);
  if (existing && existing.status !== 'ANALYZED') {
    return {
      ok: false, code: 'PROTOCOL_INVALID',
      message: '任务已 prepare（status=' + existing.status + '）。重新准备请用新 taskId 或 branch',
      revision: existing.revision,
    };
  }

  const targetDir = path.join(paths.output, task.taskId);
  requireTrue(!fs.existsSync(targetDir), '目标副本已存在: ' + targetDir + '；请用新的 taskId');

  /* ① 源工程校验 + 独立网表 */
  const source = fp.resolveProjectSource(paths.source);
  const external = paths.netlist ? fp.readExternalNetlist(paths.netlist) : null;
  const sourceHashBefore = sourceDigest(source.dir);
  let setup = buildInitialization(constraints, { layers: task.layers, taskId:task.taskId });

  /* ② 复制并隔离（不改源工程） */
  const copied = fp.copyAndIsolate(paths.source, targetDir, task.taskId);
  const projectPath = path.join(targetDir, task.taskId + '.eprj3');
  const evidence = dirs.evidenceDir;
  writeJson(path.join(evidence, 'copy-proof.json'), { source: paths.source, target: targetDir, files: copied.proof.length });

  /* ③ 写租约：prepare 会写工程，必须有单写者 */
  const lease = acquireLease(task.taskId);
  if (!lease.ok) return { ok: false, code: 'RECOVERY_REQUIRED', message: lease.message, lease: lease.holder };

  let sessionId = null;
  const steps = [];
  try {
    /* ④ 环境门禁 */
    const doc = await doctor({ timeout: 60_000 });
    steps.push({ step: 'doctor', ok: doc.ok === true && doc.value?.connected === true, detail: doc.value || doc.error });
    requireTrue(doc.ok && doc.value?.connected === true, 'EDA 桥接未连接：' + JSON.stringify(doc.error || doc.value));

    /* ⑤ 打开副本，导出原理图网表（此时 PCB 尚未创建，只要求工程载入） */
    const opened = await openWriterSession(task.taskId, projectPath, { expectPcb: false, ...(args.visible===true?{headless:false}:{}) });
    requireTrue(opened.ok, '打开副本失败: ' + (opened.message || opened.reason));
    sessionId = opened.sessionId;
    steps.push({ step: 'open', ok: true, sessionId });

    const exportDir = path.join(targetDir, 'exports');
    fs.mkdirSync(exportDir, { recursive: true });
    const netlistRun = await invokeFile(sessionId, path.join(WORKSPACE, '02-pcb-generator/assets/runtime/workflow/code/from-project-netlist.js'), {
      args: { exportDir }, timeoutMs: 240_000, label: 'interactive/netlist',
    });
    const nv = netlistRun.value || {};
    requireTrue(netlistRun.ok && nv.ok === true, '网表导出失败: ' + JSON.stringify(netlistRun.error || nv.error));
    steps.push({ step: 'netlist-export', ok: true, pages: nv.pageCount, bytes: (nv.netlistText || '').length });

    const comps = nv.jlcNetlistText ? (parseJlcNetlist(nv.jlcNetlistText).components || []) : fp.parseNetlistComponents(nv.netlistText);
    const nets = nv.jlcNetlistText ? (parseJlcNetlist(nv.jlcNetlistText).nets || []) : fp.parseNetlistNets(nv.netlistText);
    requireTrue(comps.length > 0, '网表解析不出器件');
    requireTrue(nets.length > 0, '网表解析不出网络');

    /* 独立网表核对（有则必须一致） */
    let netlistComparison = null;
    if (external) {
      netlistComparison = fp.compareNetlists(nets, external.nets);
      writeJson(path.join(evidence, 'external-netlist-check.json'), netlistComparison);
      requireTrue(netlistComparison.ok, '独立网表与原理图不一致，已停止: '
        + JSON.stringify(netlistComparison.differences.slice(0, 10)));
      steps.push({ step: 'netlist-compare', ok: true, pins: netlistComparison.pins });
    }

    /* ⑥ 电路契约（保留源器件身份与封装，不重新匹配） */
    const circuit = fp.buildCircuit({ name: task.taskId, components: comps, nets });
    const schematicPositions = nv.componentPositions || {};
    for (const c of circuit.components) if (schematicPositions[c.ref]) [c.x, c.y] = schematicPositions[c.ref];
    circuit.pcb = { ...(constraints.pcb || constraints || {}) };
    if (paths.adoptedLayoutReview) {
      const adopted = adoptedLayoutConstraints(constraints, readJsonFile(paths.adoptedLayoutReview));
      circuit.pcb = { ...(adopted.pcb || adopted) };
    }
    if (task.layers) circuit.pcb.layers = task.layers === 'auto' ? 'auto' : Number(task.layers);
    buildInitialization(constraints, { layers: task.layers, refs: comps.map(c=>c.ref), taskId:task.taskId });
    writeJson(path.join(evidence, 'source-contract.json'), circuit);
    const normalized = normalizeCircuit(circuit);
    requireTrue(!normalized.errors?.length, '项目约束未通过: ' + (normalized.errors || []).join('; '));
    setup = resolveInitializationLayers(setup, normalized.circuit);
    writeJson(path.join(evidence, 'circuit.json'), normalized.circuit);
    steps.push({ step: 'circuit', ok: true, components: comps.length, nets: nets.length });

    /* ⑦ 创建并关联 PCB（只有原理图时） */
    const schematic = Object.values(copied.manifest.profile.schematics || {})[0];
    const board = Object.values(copied.manifest.profile.boards || {})[0];
    const prepared = await invokeFile(sessionId, path.join(WORKSPACE, '02-pcb-generator/assets/runtime/workflow/code/from-project-prepare.js'), {
      args: { schematicUuid: schematic.uuid, boardName: board?.title }, timeoutMs: 180_000, label: 'interactive/prepare-pcb',
    });
    const pv = prepared.value || {};
    writeJson(path.join(evidence, 'pcb-preparation.json'), prepared);
    requireTrue(prepared.ok && pv.ok === true, 'PCB 创建/关联失败: ' + JSON.stringify(prepared.error || pv.error));
    steps.push({ step: 'prepare-pcb', ok: true, detail: pv });

    /* ⑧ 导入原器件与网络（强制导入只调用一次，随后有界轮询器件事实） */
    const importCode = path.join(WORKSPACE, '02-pcb-generator/assets/runtime/interactive/code/agent-import.js');
    let imported = await invokeFile(sessionId, importCode, {
      args: { schematicUuid: schematic.uuid, expectComponents: comps.length, setup }, timeoutMs: 240_000, label: 'interactive/import',
    });
    if(imported.ok&&imported.value?.initializationDeferred===true){
      writeJson(path.join(evidence,'import-deferred-footprint-vias.json'),imported);
      const observed=await readBoard(task.taskId,{includeFootprintSources:true});
      requireTrue(observed.ok,'封装过孔初始化前读取失败');
      const board=observed.board,source=board.footprintBoundarySources;
      const raw=resolveSourceFootprintDocuments(source,{pcbUuid:board.project?.pcbUuid,components:board.components});
      requireTrue(raw.ok,'封装过孔初始化源验证失败: '+raw.reason);
      const bound=bindFootprintVias(raw,board);
      requireTrue(bound.vias.length>0&&bound.vias.every(v=>v.footprintVia),'独立或归属不明过孔不能作为空板初始化');
      const documentSource=source.documentSource??Buffer.from(source.documentSourceBase64,'base64').toString('utf8');
      const initializationArgs=path.join(evidence,'proven-footprint-via-initialization-args.json');
      writeJson(initializationArgs,{schematicUuid:schematic.uuid,expectComponents:comps.length,setup,
        footprintViaInitializationProof:{schema:'footprint-via-initialization/v1',pcbUuid:board.project.pcbUuid,documentSource,vias:bound.vias}});
      imported=await invokeFileArgs(sessionId,importCode,{argsFile:initializationArgs,
        timeoutMs:240_000,label:'interactive/initialize-proven-footprint-vias'});
    }
    const iv = imported.value || {};
    writeJson(path.join(evidence, 'import-changes.json'), imported);
    requireTrue(imported.ok && iv.ok === true, '导入原器件/网络失败: ' + JSON.stringify(imported.error || iv.error));
    requireTrue(iv.saved === true, '初始化保存未确认成功');
    /* 双保险：即使 EDA 侧脚本说自己成功，这里也按源网表核对件数。
       缺件的板继续往下走，后面所有观察与动作都会基于错误的板子。 */
    requireTrue(Number(iv.componentCount) === comps.length,
      '导入器件数与源网表不符: ' + iv.componentCount + '/' + comps.length
        + '（缺件的副本不能继续用，旧副本已保留）');
    steps.push({ step: 'import', ok: true, components: iv.componentCount, pads: iv.padCount });

    /* ⑨ 关闭writer后冷开，避免把改层尚未刷新的叠层缓存登记为 revision 0。 */
    const cold = await coldInitializationBaseline({importResult:iv,writerSessionId:sessionId,setup,
      closeWriter:()=>closeWriterSession(task.taskId),
      openCold:()=>openWriterSession(task.taskId,projectPath),
      readCold:()=>readBoard(task.taskId,{includeDrc:false}),
      closeCold:()=>closeWriterSession(task.taskId),
      recoverOpenedSession:()=>readSession(task.taskId)});
    writeJson(path.join(evidence,'initialization-cold.json'),cold);
    steps.push({step:'initialization-cold-open',ok:cold.ok,sessionId:cold.sessionId||null,stackupCheck:cold.stackupCheck||null});
    requireTrue(cold.ok,'初始化冷开基线失败: '+(cold.message||''));
    sessionId=cold.sessionId;
    const boardState = cold.board;
    requireTrue((boardState.components || []).length > 0, '读回 0 个器件：不接受空板作为成功');
    const activePcbs=Object.values(fp.resolveProjectSource(projectPath).manifest.profile.pcbs||{});
    requireTrue(activePcbs.length===1,'初始化必须唯一定位当前原生 PCB 文档');
    const nativeFile=selectNativeFile(path.join(targetDir,'pcb'),activePcbs[0].uuid);
    const setupCheck = verifyPreparedInitialization(boardState,{file:nativeFile,circuit,setup});
    writeJson(path.join(evidence, 'initialization-check.json'), { setup, ...setupCheck });
    requireTrue(setupCheck.ok, '声明的层数、板框或固定位置未落入原生 PCB：' + JSON.stringify(setupCheck.checks.filter(c=>c.status==='FAIL')));
    requireTrue(sourceHashBefore === sourceDigest(source.dir), '初始化期间源工程文件变化；禁止继续');

    const conn = connectivityReport(boardState);
    const state = {
      revision: 0,
      status: 'READY',
      ...(task.authoringMode ? { authoringMode: task.authoringMode } : {}),
      attemptId: 'attempt-0001',
      workflow: initialWorkflow(),
      geometryHash: null,
      coordSources: paths.adoptedLayoutReview
        ? adoptedLayoutProvenance(readJsonFile(paths.adoptedLayoutReview), paths.adoptedLayoutOperations, boardState, constraints)
        : buildInitialCoordSources(boardState, constraints),
      counts: { actions: 0, accepted: 0, rejected: 0, deduplicated: 0 },
      bindings: {
        sourceHash: sourceHashBefore,
        ...(setup.placementOnly?{placementOnly:placementOnlyDeclaration(constraints.pcb||constraints,{taskId:task.taskId})}:{}),
        ...(setup.diagnosticThicknessRouting?{diagnosticThicknessRouting:diagnosticThicknessRoutingDeclaration(constraints.pcb||constraints,{taskId:task.taskId})}:{}),
        netlistSha256: paths.netlist && fs.existsSync(paths.netlist) ? sha(paths.netlist) : null,
        constraintsSha256: paths.constraints && fs.existsSync(paths.constraints) ? sha(paths.constraints) : null,
        ...(paths.adoptedLayoutReview ? { adoptedLayoutReviewPath: paths.adoptedLayoutReview, adoptedLayoutReviewSha256: sha(paths.adoptedLayoutReview), adoptedLayoutOperationsPath: paths.adoptedLayoutOperations, adoptedLayoutOperationsSha256: sha(paths.adoptedLayoutOperations) } : {}),
        projectPath,
        targetDir,
        copperLayers: boardState.copperLayers ?? null,
      },
      baseline: {
        components: (boardState.components || []).length,
        pads: (boardState.components || []).reduce((s, c) => s + (c.pads || []).length, 0),
        lines: (boardState.lines || []).length,
        vias: (boardState.vias || []).length,
        connectivity: conn.totals,
      },
    };
    state.geometryHash = geometryHash(boardState);
    writeState(task.taskId, state);
    writeJson(path.join(evidence, 'baseline-board.json'), {
      at: new Date().toISOString(), revision: 0, geometryHash: state.geometryHash,
      counts: state.baseline, outline: boardState.outline || null,
    });

    return {
      ok: true, taskId: task.taskId, status: state.status, revision: 0,
      ...(state.bindings.placementOnly?{scope:'placement-only',scopeStatus:'PLACEMENT_ONLY_NOT_VERIFIED',strictOk:setupCheck.strictOk===true,
        placementOnly:state.bindings.placementOnly,deferredChecks:setupCheck.deferredChecks||[],routingAllowed:false,pcbVerified:false}:{}),
      ...(state.bindings.diagnosticThicknessRouting?{scope:'diagnostic-routing',scopeStatus:'DIAGNOSTIC_ROUTING_NOT_VERIFIED',strictOk:false,
        diagnosticThicknessRouting:state.bindings.diagnosticThicknessRouting,deferredChecks:setupCheck.deferredChecks||[],pcbVerified:false,manufacturingAllowed:false}:{}),
      projectPath, targetDir,
      source: { dir: source.dir, hash: state.bindings.sourceHash },
      externalNetlist: external ? { path: paths.netlist, sha256: external.sha256, pins: netlistComparison?.pins ?? null } : null,
      imported: { components: iv.componentCount, pads: iv.padCount, expectedComponents: comps.length },
      board: {
        components: (boardState.components || []).length,
        copperLayers: boardState.copperLayers ?? null,
        outline: boardState.outline ? { bbox: boardState.outline.bbox, reader: boardState.outline.reader } : null,
        counts: { lines: (boardState.lines || []).length, vias: (boardState.vias || []).length },
      },
      connectivity: conn.totals,
      coordSources: state.coordSources,
      steps,
      evidence,
      nextStep: 'observe --query {"query":"board"}',
      note: '导入后的器件位置是 EDA 自动散放（generated_seed），不是用户指定位置',
    };
  } catch (e) {
    const message = String(e.message || e);
    const state = {
      revision: 0, status: 'FAILED', attemptId: 'attempt-0001',
      failure: { at: new Date().toISOString(), message, steps },
      counts: { actions: 0, accepted: 0, rejected: 0, deduplicated: 0 },
    };
    writeState(task.taskId, state);
    writeJson(path.join(evidence, 'prepare-failure.json'), { message, steps, stack: String(e.stack || '').slice(0, 1500) });
    /* 失败也保留副本与证据，不自动删除（便于复现） */
    return {
      ok: false, code: 'PREPARE_FAILED', message, steps,
      evidence, targetDir,
      note: '失败副本与证据已保留，便于复现；不要盲目重跑，换新 taskId',
    };
  } finally {
    releaseLease(task.taskId);
  }
}

/** 初始坐标来源：只有约束里显式给出的才算用户/机械，其余是算法初值 */
function buildInitialCoordSources(board, constraints) {
  const pcb = constraints.pcb || constraints || {};
  const locked = new Set((pcb.lockedRefs || []).map(String));
  const positions = pcb.positions && typeof pcb.positions === 'object' ? pcb.positions : {};
  const out = {};
  for (const c of board.components || []) {
    if (locked.has(String(c.ref))) out[c.ref] = COORD_SOURCES.MECHANICAL_FIXED;
    else if (Object.prototype.hasOwnProperty.call(positions, c.ref)) out[c.ref] = COORD_SOURCES.USER_PREFERRED;
    else out[c.ref] = COORD_SOURCES.GENERATED_SEED;
  }
  return out;
}

/* ── observe ──────────────────────────────────────────────────── */

async function cmdObserve(args) {
  const { task, constraints } = loadTask(args.task);
  /* 三种指定方式：--query <文件|内联JSON>、--ref <位号>、--net <网络名>。
     后两者是为 Windows PowerShell 的命令行引号地狱准备的简写。 */
  let req;
  if (args.query) req = readParam(args.query, '--query 观察请求');
  else if (args.ref) req = { schema: OBSERVE_SCHEMA, query: 'component', ref: args.ref };
  else if (args.net) req = { schema: OBSERVE_SCHEMA, query: 'net', net: args.net };
  else req = { schema: OBSERVE_SCHEMA, query: 'board' };
  for (const key of ['limit', 'offset']) if (args[key] !== undefined) {
    requireTrue(typeof args[key] === 'number' || (typeof args[key] === 'string' && args[key].trim()), '--' + key + ' requires a number');
    req[key] = Number(args[key]);
  }
  req = validateObserveRequest(req);
  const state = requireState(task.taskId);
  const coordSourceOf = coordSourceResolver({ constraints, state });
  const r = await observe(task.taskId, req, { coordSourceOf });
  if (!r.ok) return r;
  return withoutBoard(r);
}

/* ── suggest ──────────────────────────────────────────────────── */

export async function prepareSuggestionRules(taskId,board,rules,constraints,prepare=prepareFanoutRules){
  return (await prepare(taskId,board,rules,constraints)).rules;
}

async function cmdSuggest(args) {
  const { task, constraints, paths, taskFile } = loadTask(args.task);
  requireTrue(args.request, '缺少 --request <建议请求JSON>');
  const req = readParam(args.request, '--request 建议请求');
  validateSuggestRequest(req);
  const state = requireState(task.taskId);
  assertInputBindings(paths,state);
  let rules = buildRules(constraints);
  const read = await readBoard(task.taskId, { includeDrc: false });
  if (!read.ok) return read;
  const board = read.board;
  if(board.readIntegrity?.complete===false)throw new ProtocolError(ERROR_CODES.READBACK_MISMATCH,'观察不完整，不能生成可执行候选');
  if(state.geometryHash!==geometryHash(board))throw new ProtocolError(ERROR_CODES.STALE_STATE,'实际板与已登记版本不一致；先对账');

  if (FUSION_KINDS.includes(req.kind)) {
    let actual = board;
    const coordSourceOf = coordSourceResolver({constraints,state});
    let nativeRaw=null;
    if (['relation','layout_program','service_axis','geometry_audit'].includes(req.kind)) {
      await saveForFinishing(task.taskId);
      const {raw} = readBoundNative(task.taskId,board); nativeRaw=raw;
      const circuit = layoutCircuitForState(task.taskId,constraints,state,{layoutOnly:true});
      actual = nativePlacementView(board,raw,circuit);
      rules = bindPlacementProjectRules(rules,raw,circuit,board,{coordSources:state.coordSources});
    } else if (req.kind === 'routing_grid') {
      rules = bindRequiredRoutingRules(board,rules,projectCircuit(task.taskId,constraints));
      rules = await prepareSuggestionRules(task.taskId,board,rules,constraints);
    }
    let result = fusionSuggestion(actual,req,rules,{coordSourceOf,raw:nativeRaw});
    if (req.kind === 'geometry_audit') result = {...result,executionStatus:'READ_ONLY_DIAGNOSTIC'};
    if (req.kind === 'relation') {
      const target = actual.components.find(c => c.ref === req.input.target.ref);
      result = attachCandidateActions(result,
        {taskId:task.taskId,taskFile,state,board,kind:'placement',target});
    } else if (req.kind === 'routing_grid') {
      result = {...result,selections:result.candidates.map(candidate => {
        const target={net:candidate.net,segments:candidate.segments,vias:candidate.vias,widthMil:candidate.widthMil};
        return attachCandidateActions({candidates:[candidate]},
          {taskId:task.taskId,taskFile,state,board,kind:'path',target}).candidates[0];
      }),
        executionNote:'Execute only one selection, then observe and replan against the new revision.'};
    } else if (req.kind === 'layout_program' && result.ok && result.serialOrder.length) {
      const next = result.serialOrder[0], target = actual.components.find(c => c.ref === next.ref);
      result.next = attachCandidateActions({candidates:[next]}, {taskId:task.taskId,taskFile,state,board,kind:'placement',target}).candidates[0];
    } else if(req.kind==='layout_program'&&result.ok===false) result.next=null;
    const output = {...result,revision:state.revision,geometryHash:state.geometryHash};
    writeJson(path.join(taskDirs(task.taskId).candidatesDir,'fusion-'+req.kind+'-'+state.revision+'.json'),output);
    return output;
  }

  if(req.kind==='placement_rows'){
    await saveForFinishing(task.taskId);const {raw}=readBoundNative(task.taskId,board);
    const circuit=layoutCircuitForState(task.taskId,constraints,state,{layoutOnly:true}),placementBoard=nativePlacementView(board,raw,circuit);
    let designatorBounds,textPending;
    try{designatorBounds=await readDesignatorBounds(task.taskId,raw);}catch(error){textPending={status:'NOT_VERIFIED',reason:error.message};}
    const result=previewPlacementRows(placementBoard,circuit,rules,{count:req.count??3,maxCandidates:req.maxCandidates??96,coordSourceOf:coordSourceResolver({constraints,state}),designatorBounds,nativeSource:raw,
      validateFinal:(_board,poses)=>{const predicted=predictPlacementGeometry(raw,poses),geometry=verifyLayout(predicted,circuit),project=verifyProjectConstraints(predicted,circuit,{includeArrangementDiagnostics:false});
        return {ok:geometry.ok&&project.ok,failedRules:project.checks.filter(c=>c.status!=='PASS').map(c=>c.rule),geometry};}});
    const output={...result,...(textPending?{textPending}:{}),revision:state.revision,geometryHash:state.geometryHash};
    writeJson(path.join(taskDirs(task.taskId).candidatesDir,'placement-rows-'+state.revision+'.json'),output);
    return output;
  }
  if (req.kind === 'placement') {
    const target = (board.components || []).find((c) => (req.componentId && c.componentId === req.componentId) || (req.ref && c.ref === req.ref));
    if (!target) return { ok: false, code: 'TARGET_NOT_FOUND', message: '找不到器件: ' + (req.ref || req.componentId) };
    const coordSourceOf = coordSourceResolver({ constraints, state });
    await saveForFinishing(task.taskId);const {raw}=readBoundNative(task.taskId,board);
    const placementCircuit=layoutCircuitForState(task.taskId,constraints,state,{layoutOnly:true});
    const placementBoard=nativePlacementView(board,raw,placementCircuit);
    rules=bindPlacementProjectRules(rules,raw,placementCircuit,board,{coordSources:state.coordSources});
    const placementTarget=placementBoard.components.find(c=>c.componentId===target.componentId);
    let r = placementCandidates(placementBoard, placementTarget, rules, {
      circuit:placementCircuit,
      count: req.count || 5, gridMil: req.gridMil || 50, rings: req.rings || 6, coordSourceOf,
      /* M4（UR-19）：出口探测与可选可达性探针。默认不做探针，避免把候选变成隐式布线。 */
      ...(req.exitLengthMil !== undefined ? { exitLengthMil: req.exitLengthMil } : {}),
      ...(Array.isArray(req.orientations) ? { orientations: req.orientations } : {}),
      probeTop: req.probeTop || 0,raw,searchBudget:req.searchBudget,
    });
    if(req.requireReachability===true){
      r={...r,candidates:r.candidates.map(c=>({...c,reachabilityGate:placementReachabilityGate(c.reachability,{all:req.requireAllReachable===true})}))};
    }
    r=attachCandidateActions(r,{taskId:task.taskId,taskFile,state,board,kind:'placement',target});
    writeJson(path.join(taskDirs(task.taskId).candidatesDir, 'placement-' + (target.ref || target.componentId) + '.json'),
      { at: new Date().toISOString(), revision: state.revision, request: req, result: r });
    return { ok: r.ok, revision: state.revision, geometryHash: state.geometryHash, kind: 'placement', ref: target.ref, ...r };
  }
  rules=bindRequiredRoutingRules(board,rules,projectCircuit(task.taskId,constraints));
  rules=await prepareSuggestionRules(task.taskId,board,rules,constraints);
  if(req.kind==='connections'){
    const r=withLayoutKeyCache(()=>connectionOptions(board,rules,{limit:req.limit||20,offset:req.offset||0,nets:req.nets||null,layerChanges:req.layerChanges||[]}));
    writeJson(path.join(taskDirs(task.taskId).candidatesDir,'connections-'+state.revision+'-'+(req.offset||0)+'.json'),
      {at:new Date().toISOString(),revision:state.revision,request:req,result:r});
    return {...r,revision:state.revision,geometryHash:state.geometryHash,kind:'connections',
      executionNote:'清单不含执行请求：选定后用 suggest path（单层）或单连接 suggest group 加 layerChange（换层）取得版本绑定的动作'};
  }
  if(req.kind==='group'||req.kind==='plan_step'){
    let doc,planFile,r={};
    if(req.kind==='group'){
      r=groupPreview(board,req,rules);
      if(r.complete){({file:planFile,doc}=writeGroupPlan(task.taskId,{revision:state.revision,geometryHash:state.geometryHash,request:req,selections:r.selections}));}
      writeJson(path.join(taskDirs(task.taskId).candidatesDir,'group-'+sha256(stableStringify(req)).slice(0,12)+'.json'),
        {at:new Date().toISOString(),revision:state.revision,request:req,result:r,planFile:planFile||null});
    }else({file:planFile,doc}=readGroupPlan(task.taskId,path.resolve(WORKSPACE,req.plan)));
    const next=doc?nextPlanStep(board,doc,rules):null;
    const nextAction=next?planStepAction({taskId:task.taskId,taskFile,state,board,next}):null;
    return {ok:req.kind==='group'?r.ok:!!next?.ok,revision:state.revision,geometryHash:state.geometryHash,kind:req.kind,...r,
      planFile:planFile||null,planHash:doc?.planHash||null,next,nextAction,
      executionNote:'预演与计划都不写 PCB；每次只执行 nextAction 一步，执行器按当时实际几何复查'};
  }
  const implementation=planningImplementationKey();
  let r = memoizedFailure({file:path.join(taskDirs(task.taskId).candidatesDir,'suggestion-failures.json'),board,request:req,constraints,implementation,
    generate:()=>pathCandidates(board, req, rules, { layerId: req.layerId || 1, count: req.count || 5 })});
  r=attachCandidateActions(r,{taskId:task.taskId,taskFile,state,board,kind:'path'});
  writeJson(path.join(taskDirs(task.taskId).candidatesDir, 'path-' + req.net + '.json'),
    { at: new Date().toISOString(), revision: state.revision, request: req, result: r });
  return { ok: r.ok, revision: state.revision, geometryHash: state.geometryHash, kind: 'path', ...r };
}

/* ── act ──────────────────────────────────────────────────────── */

async function cmdAct(args) {
  const { task, constraints, paths } = loadTask(args.task);
  requireTrue(args.request, '缺少 --request <动作请求JSON>');
  const request = readParam(args.request, '--request 动作请求');
  if(args.reason!==undefined) {
    requireTrue(typeof args.reason==='string'&&args.reason.trim().length>0&&args.reason.length<=2000,'--reason 需为 1..2000 字符的决策说明');
    request.intent={...(request.intent||{}),reason:args.reason};
  }
  validateActionRequest(request);
  requireTrue(request.taskId === task.taskId, '动作请求的 taskId 与任务不符: ' + request.taskId);
  const state = requireState(task.taskId);
  assertInputBindings(paths, state);
  assertAuthoringAllows(state,request);
  const coordSourceOf = coordSourceResolver({ constraints, state });
  /* 大范围动作（plan_layout/plan_route 等）超出首版动作表，必须如实回传给模型，
     避免被当成常规手段（需求 UR-26：不能悄悄退回一次整板全自动重跑）。 */
  const scope = actionScope(request.action);
  const withScope = (result) => (scope ? { ...result, scope } : result);
  if (['plan_ground', 'ripup_local', 'plan_layout', 'plan_route'].includes(request.action)) {
    if (request.attemptId !== state.attemptId) throw new ProtocolError(ERROR_CODES.STALE_STATE, 'attemptId 已过期，先 observe 当前 attempt');
    if (request.action === 'ripup_local') {
      const { planLocal } = await import('./02-pcb-generator/assets/runtime/interactive/local.mjs');
      return withScope(await planLocal(task.taskId, request, constraints));
    }
    if(['plan_ground','plan_route'].includes(request.action)){
      const actual=await readBoard(task.taskId);if(!actual.ok)return actual;assertStageAllows(state,request,actual.board,constraints);
    }
    if (request.action === 'plan_layout') return withScope(await planLayoutAction(task.taskId, request, constraints));
    if (request.action === 'plan_route') return withScope(await planRouteAction(task.taskId, request, constraints));
    return withScope(await planGround(task.taskId, request, constraints));
  }
  const r = await executeAction(task.taskId, request, { constraints, coordSourceOf });

  /* 记录 AI 选择的坐标来源，便于下次观察区分意图 */
  if (r.ok && r.status === 'ACCEPTED'
    && ['move_component', 'place_component'].includes(request.action)) {
    const next = readState(task.taskId);
    next.coordSources = { ...(next.coordSources || {}) };
    const ref = request.target?.ref;
    if (ref) next.coordSources[ref] = COORD_SOURCES.AGENT_CHOICE;
    writeState(task.taskId, next);
  }
  return withScope({ taskId: task.taskId, operationId: request.operationId, action: request.action, ...r });
}

/* ── route：布线阶段一次运行到底 ───────────────────────────────
   交互约定：布局保存后停一次（用户确认布局并给布线预算），布线结束后停一次（用户审阅结果）。
   中间每个对象仍走 cmdAct 的完整检查、写入、读回与预算计数；遇到需要对账的问题立即停止。 */

async function cmdRoute(args) {
  const target = finalizationTarget(args.target);
  const { task, paths, constraints, dirs } = loadTask(args.task);
  const state = requireState(task.taskId);
  assertNotPlacementOnly(state,constraints,'布线');
  assertInputBindings(paths, state);
  if(state.authoringMode==='ai-single-object')throw new ProtocolError(ERROR_CODES.CONSTRAINT_VIOLATION,
    '当前任务为 AI 单对象作者模式：route 整板自动布线被禁止；请逐网络使用 suggest path/connect_path 或 create_segment');
  const budget = taskBudgetStatus(task.taskId);
  if (!budget.enforced || !budget.canDispatch) throw new ProtocolError(ERROR_CODES.BUDGET_EXHAUSTED,
    '自动布线需要用户确认的有效几何动作预算（approve --stage routing 的 budget）；当前' + (budget.enforced ? '预算已用完或不在有效期' : '未设置预算'), budget);
  const num = (k, d, lo, hi) => {
    if (args[k] === undefined) return d;
    const v = Number(args[k]);
    requireTrue(Number.isInteger(v) && v >= lo && v <= hi, '--' + k + ' 需为 ' + lo + '..' + hi + ' 的整数');
    return v;
  };
  const options = { maxActions: num('max-actions', undefined, 1, 100000), maxPasses: num('max-passes', 3, 1, 10),
    saveEvery: num('save-every', 120, 10, 10000), batchSize: num('batch-size', 4, 2, 8) };
  const pcb = constraints.pcb || constraints;
  const act = async (action, parameters, reason) => {
    const s = requireState(task.taskId);
    const req = { schema: ACTION_SCHEMA, taskId: task.taskId, attemptId: s.attemptId, operationId: 'op-auto-' + crypto.randomBytes(12).toString('hex'),
      observedRevision: s.revision, expectedGeometryHash: s.geometryHash, action, parameters: { ...parameters, unit: 'mil' }, intent: { reason } };
    return ctxAct(req);
  };
  const ctxAct = async (req) => {
    try { return await cmdAct({ task: args.task, request: JSON.stringify(req) }); }
    catch (e) { return { ok: false, status: 'ERROR', error: { code: e.code || ERROR_CODES.PROTOCOL_INVALID, message: String(e.message || e) } }; }
  };
  /* 地铜与泪滴只在工程显式声明参数时执行；准入拒绝如实记录，写入不确定立即停止 */
  const copperFinish = async () => {
    const steps = [];
    const one = async (action, parameters) => {
      const r = await act(action, parameters, '自动布线收尾 ' + action);
      if (r.status === 'UNCERTAIN' || r.status === 'ERROR') throw new AutoRouteStop(r.error?.code || 'WRITE_UNCERTAIN', r.error?.message || action + ' 结果不确定');
      steps.push({ action, ok: !!r.ok, status: r.status || null, error: r.error || null });
      return r;
    };
    if (pcb.groundPour) {
      const planned = await one('plan_ground', { net: pcb.groundPour.net });
      if (planned.ok) await one('apply_pours', { planHash: planned.planHash });
    }
    if (pcb.finishing?.teardrops && steps.every((s) => s.ok)) await one('finish_copper', {});
    return { status: steps.every((s) => s.ok) ? 'EXECUTED' : 'REJECTED', steps };
  };

  const run = async () => {
    const first = await readBoard(task.taskId);
    if (!first.ok) return first;
    if (first.board.readIntegrity?.complete === false) throw new ProtocolError(ERROR_CODES.READBACK_MISMATCH, '观察不完整，不能开始自动布线');
    if (state.geometryHash !== geometryHash(first.board)) throw new ProtocolError(ERROR_CODES.STALE_STATE, '实际板与已登记版本不一致；先对账');
    assertStageAllows(state, { action: 'create_segment' }, first.board,constraints);
    let cached = first.board;
    const report = await autoRoute({
      taskId: task.taskId,
      read: async () => {
        if (cached) { const b = cached; cached = null; return b; }
        const r = await readBoard(task.taskId);
        if (!r.ok || r.board.readIntegrity?.complete === false) throw new AutoRouteStop(r.code || 'READBACK_MISMATCH', r.message || '读板不完整');
        return r.board;
      },
      rules: async (board) => (await prepareFanoutRules(task.taskId, board,
        bindRequiredRoutingRules(board,buildRules(constraints),projectCircuit(task.taskId,constraints)),constraints)).rules,
      state: () => requireState(task.taskId),
      act: ctxAct,
      save: async (reason) => {
        const r = await saveProject(task.taskId, { reason });
        if (!r.ok) throw new AutoRouteStop('SAVE_FAILED', r.message || '阶段保存失败');
        return r;
      },
      finalize: () => finalizeTask(task.taskId, { constraints, target }),
      copperFinish: pcb.groundPour || pcb.finishing?.teardrops ? copperFinish : undefined,
    }, options);
    const file = path.join(dirs.evidenceDir, 'auto-route-' + Date.now() + '.json');
    writeJson(file, { ...report, options });
    return { ok: report.outcome !== 'STOPPED_NEEDS_RECONCILE' && (target !== 'pcb' || report.finalize?.finalStatus === 'PCB_VERIFIED'), taskId: task.taskId, reportFile: file, outcome: report.outcome,
      stopped: report.stopped, start: report.start, stats: report.stats, passes: report.passes, stems: report.stems,
      unroutedCount: report.unrouted?.length ?? null, unrouted: report.unrouted, partial: report.partial, copper: report.copper,
      finalize: report.finalize, note: report.note,
      nextStep: report.outcome === 'STOPPED_NEEDS_RECONCILE' ? 'reconcile' : 'ASK_USER_TO_REVIEW_ROUTING' };
  };

  const lceda = await import('./02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs');
  if (lceda.activeCliTransport() || args.transport === 'cli') return run();
  let transport;
  try {
    const { openOfficialCliTransport } = await import('./02-pcb-generator/assets/runtime/workflow/lib/lceda-mcp.mjs');
    transport = await openOfficialCliTransport();
  } catch (e) {
    return { ...await run(), transport: { kind: 'cli', fallbackReason: String(e.message || e) } };
  }
  try { return { ...await lceda.withCliTransport(transport, run), transport: { kind: 'official-mcp' } }; }
  finally { await transport.close(); }
}

/* ── check ────────────────────────────────────────────────────── */

async function cmdCheck(args) {
  const { task, constraints, dirs } = loadTask(args.task);
  const state = requireState(task.taskId);
  const scope = args.scope || 'local';
  /* scope 决定是否跑原生 DRC。不校验会静默降级成 local，
     但报告里仍会写出传入的字符串，导致「检查范围」与「实际执行」不符。 */
  requireTrue(['local', 'board'].includes(scope), '--scope 只接受 local 或 board，收到: ' + JSON.stringify(scope));
  const status = await cmdStatus(args), file = path.join(dirs.evidenceDir, 'finalize.json');
  const receipt = fs.existsSync(file) ? readJsonFile(file) : null;
  const completionTracked = !!receipt && (receipt.target !== undefined || !!receipt.completion || !!receipt.completionVerifier || receipt.finalStatus === 'PCB_VERIFIED');
  if (readSession(task.taskId)?.closedAt && completionTracked) {
    const current = status.verification?.current === true;
    return {ok:current,taskId:task.taskId,scope,revision:state.revision,finalStatus:current?receipt.finalStatus:'NOT_VERIFIED',
      connectivity:current?receipt.unfinished?.totals:null,unconnectedNets:current?receipt.unfinished?.unconnectedNets:[],
      drc:current?receipt.drc:{checked:false,status:'NOT_VERIFIED'},checks:current?receipt.checks:{},
      completion:status.verification?.completion||null,verification:status.verification,
      proofSource:current?'matching-current-cold-finalize-receipt':null,evidenceMode:'closed-cold-evidence-read-only',
      pending:current?[...new Set([...(receipt.notRun||[]),...(receipt.notVerified||[])])]
        .filter(rule=>!['PASS','NOT_APPLICABLE'].includes(status.verification?.completion?.applicability?.[rule]?.status))
        .map(rule=>({rule,status:(receipt.notVerified||[]).includes(rule)?'NOT_VERIFIED':'NOT_RUN'})):[],
      note:'This check revalidates bound closed cold evidence and native copper without opening an EDA session.'};
  }
  const read = await readBoard(task.taskId, { includeDrc: scope === 'board' });
  if (!read.ok) return read;
  const board = read.board;
  let conn = connectivityReport(board);
  const rules = buildRules(constraints);
  /* 与 finalize 共用同一个 DRC 归一化口径：给类型与数量，而不是把整棵原生嵌套结构丢给模型 */
  const { normalizeDrcReport } = await import('./02-pcb-generator/assets/runtime/interactive/journal.mjs');
  const drc = scope === 'board'
    ? normalizeDrcReport(board.drc, board.drcError, board.drcUnavailable)
    : { checked: false, status: 'NOT_RUN', note: '未执行（scope=local）；需要原生明细请用 --scope board' };
  const boundProof = status.verification?.current === true && ['PARTIAL_VERIFIED','PCB_VERIFIED'].includes(receipt?.finalStatus)
    && physicalHash(board, { nativePrecision: receipt.fingerprintPrecisionMil === 0.0001 }) === receipt.afterPhysicalHash
    && board.readIntegrity?.complete !== false;
  const checks = boundProof ? structuredClone(receipt.checks || {}) : {};
  const routingQuality=inspectRoutingQuality(board,rules);
  checks.ROUTING_GEOMETRY=routingQuality;
  if (scope === 'board' && (!drc.checked || drc.total !== 0)) delete checks.GROUND_POUR_CONNECTIVITY;
  if (checks.GROUND_POUR_CONNECTIVITY?.status === 'PASS') conn = applyGroundConnectivityProof(conn, checks.GROUND_POUR_CONNECTIVITY);
  /* 交叉核对：原生 DRC 报的未连对象数应与本工作流的连通性分析一致，不一致要显式提示 */
  const drcUnconnected = drc.checked && drc.byType
    ? Object.entries(drc.byType).filter(([k]) => /Connection Error/i.test(k)).reduce((s, [, v]) => s + v, 0)
    : null;
  const crossCheck = drcUnconnected === null ? null : {
    nativeDrcUnconnected: drcUnconnected,
    workflowUnconnectedPads: conn.totals.unconnectedPads,
    agree: drcUnconnected === conn.totals.unconnectedPads,
    note: drcUnconnected === conn.totals.unconnectedPads
      ? '原生 DRC 的未连对象数与本工作流的未连焊盘数一致'
      : '两者不一致：可能是原生合并/重复物理盘/未计入对象的差异，不要只信其中一个',
  };
  return {
    ok: routingQuality.ok&&(!drc.checked||Object.entries(drc.byType||{}).every(([type,count])=>!count||/Connection Error/i.test(type))),
    taskId: task.taskId, scope, revision: state.revision,
    connectivity: conn.totals,
    unconnectedNets: conn.nets.filter((n) => n.status === 'UNCONNECTED').map((n) => ({ net: n.net, padCount: n.padCount, groupCount: n.groupCount })),
    singlePinNets: conn.nets.filter((n) => n.status === 'SINGLE_PIN').map((n) => n.net),
    drc,
    drcCrossCheck: crossCheck,
    ruleSource: rules.source,
    checks,
    proofSource: boundProof ? 'matching-current-cold-finalize-receipt' : null,
    completion: status.verification?.completion || null,
    pending: [
      'GROUND_POUR_CONNECTIVITY', 'TEARDROP', 'DIFFERENTIAL_PAIR', 'EQUAL_LENGTH',
      'IMPEDANCE', 'CURRENT_CARRYING', 'THERMAL', 'MECHANICAL_3D', 'DFM',
    ].filter(rule=>checks[rule]?.status!=='PASS'
      &&!(boundProof&&['PASS','NOT_APPLICABLE'].includes(status.verification?.completion?.applicability?.[rule]?.status))).map((rule) => ({ rule, status: 'NOT_RUN',
      reason: ['GROUND_POUR_CONNECTIVITY','TEARDROP'].includes(rule) ? '本次没有可沿用的有效冷开分项证据；请完成动作后 finalize' : '本轮交互闭环未实现该验证器' })),
    note: 'check 不修改工程；未连网络是部分工程的正常状态，不能报告为已完成',
  };
}

/* ── status ───────────────────────────────────────────────────── */

async function cmdStatus(args) {
  const { task, dirs, paths, constraints } = loadTask(args.task);
  const state = readState(task.taskId);
  const ops = readOperations(task.taskId);
  const sess = readSession(task.taskId);
  const lease = readLease(task.taskId);
  const placementOnly=state?.bindings?.placementOnly||Object.hasOwn(constraints.pcb||constraints,'placementOnly');
  const diagnosticThickness=diagnosticThicknessRoutingActive(constraints.pcb||constraints,state);
  const commits = ops.filter((o) => o.kind === 'commit');
  const finalFile = path.join(dirs.evidenceDir, 'finalize.json');
  const final = fs.existsSync(finalFile) ? readJsonFile(finalFile) : null;
  const pcbTarget = final?.target === 'pcb' || final?.finalStatus === 'PCB_VERIFIED';
  const completionTracked = pcbTarget || !!final && (final.target !== undefined || !!final.completion || !!final.completionVerifier);
  const hasManifest = Array.isArray(final?.deliveryFiles) && final.deliveryFiles.length > 0;
  let filesMatch = false, filesError = null;
  if (hasManifest) {
    try { currentProjectFiles(final.projectPath, final.deliveryFiles); filesMatch = true; }
    catch (error) { filesError = String(error.message || error); }
  }
  let inputsMatch = false, inputsError = null;
  try {
    if(completionTracked){
      const snapshot=readJsonFile(dirs.taskFile),fields=['schema','taskId','source','netlist','constraints','output','runtime','mode','layers','budget',
        'authoringMode','adoptedLayoutReview','adoptedLayoutOperations'];
      requireTrue(fields.every(key=>stableStringify(task[key])===stableStringify(snapshot[key])),
        'Current task declaration differs from its bound task snapshot');
    }
    const sourceRoot = paths.source && (fs.statSync(paths.source).isDirectory() ? paths.source : path.dirname(paths.source));
    inputsMatch = !!state && (paths.netlist ? sha(paths.netlist) === state.bindings?.netlistSha256 : !state.bindings?.netlistSha256)
      && (paths.constraints ? sha(paths.constraints) === state.bindings?.constraintsSha256 : !state.bindings?.constraintsSha256)
      && (!state.bindings?.sourceHash || !!sourceRoot && sourceDigest(sourceRoot) === state.bindings.sourceHash);
    if(state)assertInputBindings(paths,state);
  } catch (error) { inputsMatch=false;inputsError = String(error.message || error); }
  const thicknessReceipt=verifyBoardThicknessReceipt(constraints.pcb||constraints,final?.checks?.PROJECT_CONSTRAINTS?.project?.checks);
  const reviewThicknessReceipt=verifyBoardThicknessReceipt(constraints.pcb||constraints,state?.workflow?.currentReview?.project?.project?.checks);
  let diagnosticScope=null;
  if(diagnosticThickness){
    try{
      requireTrue(inputsMatch,'Diagnostic scope inputs or authorization changed');
      const review=state?.workflow?.currentReview;
      requireTrue(review&&reviewFilesCurrent(review),'Current diagnostic cold review is missing or changed');
      const savedReview=readJsonFile(review.coordinatesPath);
      requireTrue(savedReview.reviewId===review.reviewId&&savedReview.layoutFingerprint===review.layoutFingerprint,'Diagnostic cold-review identity changed');
      const permission=routingPermission(state,savedReview.board,constraints);
      diagnosticScope={active:true,authorizationCurrent:true,readbackSource:'last-closed-cold-review',liveReadback:false,
        routingAllowed:permission.allowed===true,permission,pcbVerified:false,manufacturingAllowed:false};
    }catch(error){diagnosticScope={active:true,routingAllowed:false,authorizationCurrent:false,pcbVerified:false,manufacturingAllowed:false,reason:String(error.message||error)};}
  }
  const baseCurrent = !!final && final.projectPath === state?.bindings?.projectPath && filesMatch && inputsMatch && final.revision === state?.revision
    && final.geometryHash === state?.geometryHash && unresolvedWrites(ops).length === 0&&thicknessReceipt.ok;
  const requiredQuality = completionTracked && baseCurrent ? verifyCompletionRequiredQuality(task.taskId,final,constraints) : null;
  const completion = completionTracked ? evaluatePcbCompletion({target:pcbTarget?'pcb':'partial',final,state,constraints,operations:ops,requiredQuality,
    inputsCurrent:inputsMatch,filesCurrent:filesMatch}) : null;
  const identity = completionTracked ? completionVerifierIdentity() : null;
  const identityCurrent = !completionTracked || identity?.stable === true && stableStringify(final?.completionVerifier) === stableStringify(identity);
  const qualityHashes = ['artifactSha256','inputSha256','contractSha256','policySha256','verifierSha256'];
  const qualityCurrent = !completionTracked || requiredQuality?.ok === true && final?.requiredQuality?.ok === true
    && qualityHashes.every(key => typeof requiredQuality[key] === 'string' && requiredQuality[key] === final.requiredQuality[key]);
  const preservedCompletion = !completionTracked || ['partial','pcb'].includes(final.target) && identityCurrent
    && requiredQuality?.inputsCurrent === true && requiredQuality.filesCurrent === true && requiredQuality.frozenNativeCurrent === true
    && completion.checks.find(check=>check.rule==='COLD_SESSION_LIFECYCLE')?.status==='PASS'
    && sess?.closedOk === true && !!sess.closedAt;
  const current = !placementOnly && !diagnosticThickness && baseCurrent && preservedCompletion
    && (!pcbTarget || final?.target === 'pcb' && final?.finalStatus === 'PCB_VERIFIED'
    && final?.completion?.eligible === true && completion?.eligible === true && identityCurrent && qualityCurrent
    && sess?.closedOk === true && !!sess.closedAt);
  return {
    ok: !!state && (!(placementOnly||diagnosticThickness)||inputsMatch) && (!hasManifest || current),
    taskId: task.taskId,
    status: state?.status ?? 'NOT_PREPARED',
    revision: state?.revision ?? null,
    attemptId: state?.attemptId ?? null,
    geometryHash: state?.geometryHash ?? null,
    finalStatus: current ? final.finalStatus : 'NOT_VERIFIED',
    ...(placementOnly?{scope:'placement-only',scopeStatus:'PLACEMENT_ONLY_NOT_VERIFIED',placementOnly:state?.bindings?.placementOnly||null,
      routingAllowed:false,pcbVerified:false,scopeInputsCurrent:inputsMatch,scopeInputError:inputsError}:{}),
    ...(diagnosticThickness?{scope:'diagnostic-routing',scopeStatus:'DIAGNOSTIC_ROUTING_NOT_VERIFIED',diagnosticThicknessRouting:diagnosticScope,
      routingAllowed:diagnosticScope?.routingAllowed===true,pcbVerified:false,manufacturingAllowed:false}:{}),
    manufacturing: manufacturingStatus(task.taskId, state, { inputsCurrent: inputsMatch, constraints }),
    verification: final ? { current, filesMatch, inputsMatch, filesError, inputsError,
      scope:completionTracked?'current-completion-receipt':'legacy-partial-cold-receipt',
      ...(completionTracked?{completion,completionVerifierCurrent:identityCurrent,requiredQualityCurrent:qualityCurrent,requiredQuality}:{}),
      ...(thicknessReceipt.configured?{boardThickness:thicknessReceipt}:{}),
      verified: current ? final.verified : [], notRun: final.notRun, checks: current ? final.checks : null,
      drc: current ? final.drc : null, unfinished: current ? final.unfinished : null,
      reason: current ? null : '缺少交付哈希、输入/文件已变更或当前版本未验证，不能沿用历史验证结果' } : null,
    taskDir: dirs.base,
    session: sess ? { sessionId: sess.sessionId, projectPath: sess.projectPath, closedAt: sess.closedAt || null } : null,
    lease: lease ? { pid: lease.pid, expiresAt: lease.expiresAt } : null,
    counts: state?.counts ?? null,
    ...(state?.authoringMode ? { authoring: { mode: state.authoringMode,
      placements: state.coordSources ? Object.values(state.coordSources).reduce((m,source)=>(m[source]=(m[source]||0)+1,m),{}) : null,
      seededRefs: state.coordSources ? Object.entries(state.coordSources).filter(([,source])=>source==='generated_seed').map(([ref])=>ref).sort() : [] } } : {}),
    budget:taskBudgetStatus(task.taskId),
    workflow:state?.workflow?{stage:state.workflow.stage,reviewRequired:true,reviewId:state.workflow.currentReview?.reviewId||null,
      projectPath:state.workflow.currentReview?.projectPath||null,previewPath:state.workflow.currentReview?.previewPath||null,
      reviewFilesCurrent:reviewFilesCurrent(state.workflow.currentReview),trialOnly:state.workflow.routingApproval?.trialOnly===true,
      routingApproved:!placementOnly&&state.workflow.routingApproval?.trialOnly!==true&&state.workflow.stage==='ROUTING'&&state.workflow.routingApproval?.approved===true&&inputsMatch&&reviewFilesCurrent(state.workflow.currentReview)
        &&(diagnosticThickness?diagnosticScope?.routingAllowed===true:reviewThicknessReceipt.ok),
      ...(diagnosticThickness?{diagnosticThickness:diagnosticScope}:{}),
      ...(reviewThicknessReceipt.configured?{boardThickness:reviewThicknessReceipt}:{})}: {stage:'LEGACY_UNSTAGED',reviewRequired:false},
    operations: {
      total: ops.length,
      commits: commits.length,
      rejects: ops.filter((o) => o.kind === 'reject').length,
      uncertain: ops.filter((o) => o.kind === 'uncertain').length,
      checkpoints: ops.filter((o) => o.kind === 'checkpoint').length,
      lastCommit: commits.length ? commits[commits.length - 1] : null,
    },
    baseline: state?.baseline ?? null,
    note: state ? null : '任务尚未 prepare；先运行 analyze 与 prepare',
  };
}

/* ── 其它命令 ─────────────────────────────────────────────────── */

async function cmdSave(args) {
  const { task } = loadTask(args.task);
  if(args['adopted-routing-review']===true){const {constraints,paths}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));return {taskId:task.taskId,...await saveLayoutReview(task.taskId,constraints,{adoptedRoutingReview:true,paths})};}
  if(args['routing-placement-review']===true){const {constraints,paths}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));return {taskId:task.taskId,...await saveRoutedPlacementReview(task.taskId,constraints)};}
  if(args.snapshot){return {taskId:task.taskId,...await saveSnapshot(task.taskId,{kind:args.snapshot,recoveryEvidence:args['recovery-evidence']===true})};}
  if(args['for-review']===true||args['layout-done']===true){const {constraints,paths}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));return {taskId:task.taskId,...await saveLayoutReview(task.taskId,constraints)};}
  const r = await saveProject(task.taskId, { reason: args.reason || 'manual', recoveryEvidence: args['recovery-evidence'] === true });
  if (r.ok && !r.savedForEvidence) await checkpoint(task.taskId, { label: 'after-save' });
  return { taskId: task.taskId, ...r };
}

async function cmdCheckpoint(args) {
  const { task } = loadTask(args.task);
  const r = await checkpoint(task.taskId, { label: args.label || '' });
  return { taskId: task.taskId, ...r };
}

async function cmdUndo(args) {
  const { task, constraints } = loadTask(args.task);
  requireTrue(args.operation, '缺少 --operation <operationId>');
  requireTrue(args['preserve-later'] === undefined || args['preserve-later'] === true, '--preserve-later 必须是无值标志');
  requireTrue(!(args['preserve-later'] && args['restore-uncertain']), '--preserve-later 不能与 --restore-uncertain 同用');
  if(args['recovery-limits']!==undefined)requireTrue(args['restore-uncertain']===true&&typeof args['recovery-limits']==='string','--recovery-limits requires --restore-uncertain and a declaration file');
  if(args['restore-uncertain']===true){const {paths}=loadTask(args.task);assertInputBindings(paths,requireState(task.taskId));return {taskId:task.taskId,...await restoreUncertain(task.taskId,args.operation,constraints,{recoveryLimitsFile:args['recovery-limits']})};}
  const r = await undoOperation(task.taskId, args.operation, { constraints, preserveLater: args['preserve-later'] === true });
  return { taskId: task.taskId, ...r };
}

async function cmdReconcile(args) {
  const { task,paths,constraints } = loadTask(args.task);
  if(args['refresh-saved-readback']===true){
    requireTrue(args.resolve!==true&&!args['settle-saved-checkpoint']&&!args['refresh-layout-baseline'],'Saved readback refresh cannot mix recovery strategies');
    assertInputBindings(paths,requireState(task.taskId));return refreshSavedReadback({taskId:task.taskId,paths,constraints,request:readParam(args.request,'--request')});
  }
  const checkpointPending=readOperations(task.taskId).some(r=>r.kind==='reject'&&r.verdict==='NOT_PERSISTED_SAVED_CHECKPOINT'
    &&r.settlementRevision>requireState(task.taskId).revision);
  if(args['settle-saved-checkpoint']===true||args.resolve===true&&checkpointPending){
    requireTrue(args.resolve===true,'--settle-saved-checkpoint requires --resolve');
    assertInputBindings(paths,requireState(task.taskId));
    return settleSavedCheckpoint({taskId:task.taskId,paths,constraints,
      request:args.request?readParam(args.request,'--request'):undefined});
  }
  if(args.resolve===true&&unresolvedWrites(readOperations(task.taskId)).some(r=>r.action==='adopted-attached-placement')){
    assertInputBindings(paths,requireState(task.taskId));return resolveAttachedPlacement({taskId:task.taskId,paths,constraints,restoreProtectedLines:args['restore-protected-lines']===true});
  }
  if(args.resolve===true&&unresolvedWrites(readOperations(task.taskId)).some(r=>r.action==='adopted-net-replacement')
    &&readState(task.taskId)?.workflow?.stage==='ADOPTED_REWORK'){
    assertInputBindings(paths,requireState(task.taskId));return resolveAdoptedReplacement({taskId:task.taskId,paths,purgeLoadedSource:args['purge-loaded-source']===true});
  }
  if(args['footprint-revision']===true){
    requireTrue(args.resolve===true,'封装改版恢复需要 reconcile --resolve --footprint-revision');
    assertInputBindings(paths,requireState(task.taskId));
    return {taskId:task.taskId,...await recoverFootprintRevision(task.taskId)};
  }
  if(args['refresh-layout-baseline']===true){
    requireTrue(args.resolve!==true,'--refresh-layout-baseline 不能与 --resolve 同时使用');
    const state=requireState(task.taskId);assertInputBindings(paths,state);
    const {resolveProjectSource}=await import('./02-pcb-generator/scripts/from-project.mjs');
    if(sourceDigest(resolveProjectSource(paths.source).dir)!==state.bindings?.sourceHash)
      throw new ProtocolError('STALE_STATE','来源工程输入已改变，不能刷新布局基线');
    return {taskId:task.taskId,...await refreshLayoutBaseline(task.taskId)};
  }
  const r = await reconcileTask(task.taskId, { resolve: args.resolve === true, constraints });
  return { taskId: task.taskId, ...r };
}

async function cmdResume(args) {
  const { task, paths, constraints } = loadTask(args.task);
  assertInputBindings(paths,requireState(task.taskId));
  const r = await resumeTask(task.taskId,{constraints});
  return { taskId: task.taskId, ...r };
}

async function cmdFinalize(args) {
  const target = finalizationTarget(args.target);
  const { task, paths, constraints } = loadTask(args.task);
  assertInputBindings(paths, requireState(task.taskId));
  const r = await finalizeTask(task.taskId, { constraints, target });
  return { taskId: task.taskId, ...r };
}

async function cmdManufacture(args) {
  const { task, taskFile, paths, constraints } = loadTask(args.task);
  assertInputBindings(paths, requireState(task.taskId));
  return manufactureTask(task.taskId, { task: { ...task, _sourceTaskFile: taskFile }, paths, constraints });
}

async function cmdBranch(args) {
  const { task } = loadTask(args.task);
  return withWriterLease(task.taskId, () => cmdBranchLocked(args));
}
async function cmdBranchLocked(args) {
  const { task, taskFile: parentTaskFile, paths, constraints } = loadTask(args.task);
  requireTrue(args.name, '缺少 --name <新taskId>');
  requireTrue(/^[a-z0-9][a-z0-9_-]{0,79}$/.test(args.name), '新 taskId 需为小写英文/数字/-/_');
  const state = requireState(task.taskId);
  assertNotPlacementOnly(state,constraints,'分支续用范围');
  const footprintRevision=args['footprint-revision']?readParam(args['footprint-revision'],'--footprint-revision'):null;
  if(footprintRevision){
    requireTrue(!['repair-limits','diagnostic-authorization','from-layout','adopt-reviewed-layout','routing-params','project-params','authoring-mode'].some(k=>args[k]!==undefined),
      '封装改版分支不能混合其他分支模式');
    requireTrue(footprintRevision.sourceTaskId===task.taskId&&footprintRevision.sourceRevision===state.revision&&footprintRevision.sourceGeometryHash===state.geometryHash,
      '封装改版计划必须绑定父任务当前版本');
    requireTrue(state.authoringMode==='ai-single-object'&&state.workflow?.stage==='LAYOUT','封装改版仅支持逐件纯布局阶段');
  }
  const repairLimits=args['repair-limits']?readParam(args['repair-limits'],'--repair-limits'):null;
  let nextConstraints=repairLimits?repairBranchConstraints(constraints,repairLimits):null;
  const diagnosticBranch=Object.hasOwn(args,'diagnostic-authorization');
  let diagnosticPlan,diagnosticSource,diagnosticCopy,diagnosticSealed;
  if(diagnosticBranch){
    requireTrue(repairLimits&&!['from-layout','adopt-reviewed-layout','routing-params','project-params','authoring-mode'].some(k=>args[k]!==undefined),
      '诊断修复分支只支持显式 --repair-limits 和 --diagnostic-authorization，不混合其他分支模式');
    requireTrue(typeof args['diagnostic-authorization']==='string','缺少诊断修复分支授权文件');
    diagnosticPlan=prepareDiagnosticRepairBranch({parentState:state,parentTaskId:task.taskId,childTaskId:args.name,constraints,limits:repairLimits,
      authorizationFile:path.resolve(WORKSPACE,args['diagnostic-authorization'])});
    nextConstraints=diagnosticPlan.constraints;
  }else requireTrue(!diagnosticThicknessRoutingActive(constraints.pcb||constraints,state),
    '诊断板厚任务分支需要显式 --diagnostic-authorization 和 --repair-limits；不得暗中继承父任务授权');
  /* 布线阶段参数（地铜/泪滴/平面层）不改变器件与焊盘；布局确认仍须原生几何逐项比对后才能延续 */
  const sourceContractFile=path.join(taskDirs(task.taskId).evidenceDir,'source-contract.json');
  if(args['routing-params']){
    const extra=readParam(args['routing-params'],'--routing-params');
    const source=['groundAccess','groundNets','gndByPour'].some(k=>Object.hasOwn(extra??{},k))?readJsonFile(sourceContractFile):undefined;
    nextConstraints=routingBranchConstraints(nextConstraints||constraints,extra,source);
  }
  const projectParameters=args['project-params']?projectBranchConstraints(constraints,readParam(args['project-params'],'--project-params'),
    readJsonFile(sourceContractFile),{options:args,layers:task.layers}):null;
  if(projectParameters)nextConstraints=projectParameters.constraints;
  assertNoPendingWrites(task.taskId);
  requireTrue(state.status !== 'RECOVERY_REQUIRED', '恢复未结算时禁止分支伪装成 READY');
  const srcDirs = taskDirs(task.taskId);
  const dstDirs = ensureTaskDirs(args.name);
  requireTrue(!fs.existsSync(dstDirs.stateFile), '目标任务已存在: ' + args.name);

  /* ① 先复制工程：必须重建文档 UUID，否则父子两个副本同时打开会撞身份。
     copyDir 只复制文件、不做隔离，所以这里复用 from-project 的 copyAndIsolate。 */
  assertInputBindings(paths,state);
  const savedLayout=args['from-layout']?savedLayoutBranchSource(state,args['from-layout']):null;
  const branchAuthoringMode=args['authoring-mode'];
  if(branchAuthoringMode!==undefined)requireTrue(branchAuthoringMode==='ai-single-object','--authoring-mode 目前仅支持 ai-single-object');
  const adoptReviewedLayout=args['adopt-reviewed-layout']===true;
  requireTrue(!adoptReviewedLayout||!!savedLayout,'--adopt-reviewed-layout 必须与有效的 --from-layout 同时使用');
  const branchReviewDoc=savedLayout?JSON.parse(fs.readFileSync(state.workflow.currentReview.coordinatesPath,'utf8')):null;
  if(adoptReviewedLayout){
    const b=branchReviewDoc?.board;
    requireTrue(b&&!b.lines?.length&&!b.vias?.length&&!b.pours?.length&&!b.solidFills?.length,'采用分支要求父审阅为纯布局');
  }
  const oldProject = savedLayout?.projectPath||state.bindings?.projectPath;
  let newProject = null;
  let projectParameterProof = null;
  const projectNote = [];
  if (oldProject && fs.existsSync(oldProject)) {
    if(!savedLayout){
      if(diagnosticPlan){
        diagnosticSource=await diagnosticRepairColdAudit(task.taskId,state,constraints);
      }else if(projectParameters){
        projectParameterProof=await inspectProjectBranchSource({
          open:()=>openWriterSession(task.taskId,oldProject),
          save:()=>saveProject(task.taskId,{reason:'branch'}),
          inspect:async()=>{
            const observed=await readBoard(task.taskId);
            requireTrue(observed.ok,'工程声明分支需要完整实际布局读回');
            const {raw}=readBoundNative(task.taskId,observed.board);
            return {...verifyProjectBranchLayout(state,observed.board,raw,projectParameters),
              sourceContractFile,sourceContractFileSha256:sha(sourceContractFile)};
          },
          close:()=>closeWriterSession(task.taskId),
        });
      }else{
        if(footprintRevision){
          const opened=await openWriterSession(task.taskId,oldProject);
          requireTrue(opened.ok,'分支前无法打开绑定工程');
        }
        const saved=await saveProject(task.taskId,{reason:'branch'});
        requireTrue(saved.ok,'分支前保存失败');
        const closed=await closeWriterSession(task.taskId);
        requireTrue(closed.ok,'分支前写会话关闭失败，禁止复制工程');
      }
      if(footprintRevision){
        const native=nativePcbGeometry(selectNativeFile(path.join(state.bindings.targetDir,'pcb'),
          Object.values((await import('./02-pcb-generator/scripts/from-project.mjs')).resolveProjectSource(oldProject).manifest.profile.pcbs)[0].uuid));
        validateFootprintRevision(native,footprintRevision);
      }
    }else projectNote.push({step:'verified-saved-layout-source',ok:true,...savedLayout});
    const { copyAndIsolate } = await import('./02-pcb-generator/scripts/from-project.mjs');
    const oldDir = path.dirname(oldProject);
    const newDir = path.join(paths.output, args.name);
    requireTrue(!fs.existsSync(newDir), '目标工程目录已存在: ' + newDir);
    const copied = copyAndIsolate(oldDir, newDir, args.name);
    newProject = path.join(newDir, args.name + '.eprj3');
    if(diagnosticPlan)diagnosticCopy=verifyDiagnosticRepairCopy({parentProject:oldProject,childProject:newProject,childTaskId:args.name,
      parentAudit:diagnosticSource.audit,constraints});
    projectNote.push({ step: 'copy-and-isolate', ok: true, files: copied.proof.length });
    if(projectParameterProof)projectParameterProof.isolatedFiles=copied.proof;
  } else {
    requireTrue(!projectParameters,'工程声明分支需要当前已绑定的原生工程');
    projectNote.push({ step: 'copy-and-isolate', ok: false, message: '父任务没有可用工程路径，分支只有任务记录' });
  }

  /* ② 复制任务记录（操作历史一并带过去，便于追溯分支来源）。
     排除 session/lock：新分支必须有自己的写会话与租约。 */
  const newTaskFile = path.join(path.dirname(parentTaskFile), args.name + '.json');
  requireTrue(!fs.existsSync(newTaskFile),'目标任务文件已存在: '+newTaskFile);
  if(diagnosticPlan){
    requireTrue(newProject&&diagnosticSource&&diagnosticCopy,'诊断修复分支需要已关闭冷开的完整独立原生工程');
    diagnosticSealed=sealDiagnosticRepairBranch({plan:diagnosticPlan,parentState:state,parentAudit:diagnosticSource.audit,
      parentAuditFile:diagnosticSource.auditFile,copy:diagnosticCopy,evidenceDir:dstDirs.evidenceDir});
    nextConstraints=diagnosticSealed.constraints;
  }
  const constraintsFile=nextConstraints?path.join(path.dirname(parentTaskFile),args.name+'-constraints.json'):null;
  if(constraintsFile){requireTrue(!fs.existsSync(constraintsFile),'分支约束文件已存在');writeJson(constraintsFile,nextConstraints);}
  const newTask = { ...readJsonFile(srcDirs.taskFile), taskId: args.name,_sourceTaskFile:newTaskFile,
    ...(constraintsFile?{constraints:path.basename(constraintsFile)}:{}), ...(branchAuthoringMode?{authoringMode:branchAuthoringMode}:{}) };
  writeJson(dstDirs.taskFile, newTask);
  for (const f of fs.readdirSync(srcDirs.base, { withFileTypes: true })) {
    if (f.isDirectory()) continue;
    if (['session.json', 'writer.lock', 'task.json', 'state.json', 'receipt.json', 'fault-injection.json', 'fault-reached.json'].includes(f.name)) continue;
    fs.copyFileSync(path.join(srcDirs.base, f.name), path.join(dstDirs.base, f.name));
  }
  for (const sub of ['evidence', 'checkpoints', 'candidates']) {
    const from = path.join(srcDirs.base, sub);
    if (fs.existsSync(from)) copyDir(from, path.join(dstDirs.base, sub));
  }

  /* ③ 新 state：revision 继承父的值（分支从父的已确认状态继续），
     attempt 换新号，避免与继承来的历史记录重号。编号口径与 resume 一致：按去重后的 attempt 数量。 */
  const nextAttempt = nextAttemptId(state, readOperations(task.taskId));
  const newState = {
    ...state,
    status: 'READY',
    attemptId: nextAttempt,
    ...(branchAuthoringMode?{authoringMode:branchAuthoringMode}:{}),
    ...(adoptReviewedLayout?(()=>{const reviewDoc=branchReviewDoc,components=reviewDoc.board?.components||[];const sources=Object.fromEntries(components.map(c=>[c.ref,state.coordSources?.[c.ref]==='mechanical_fixed'?'mechanical_fixed':'adopted_reviewed_layout']));const mechanical=Object.values(sources).filter(v=>v==='mechanical_fixed').length;return {geometryHash:geometryHash(reviewDoc.board),coordSources:sources,adoptedLayout:{schema:'pcb-adopted-layout/v1',sourceReviewId:savedLayout.reviewId,sourceReviewPath:state.workflow.currentReview.coordinatesPath,identityEqual:true,lineCount:0,viaCount:0,pourCount:0,counts:{adoptedReviewedLayout:components.length-mechanical,agentChoice:0,mechanicalFixed:mechanical},note:'从用户已确认的纯布局建立独立作者分支；继承器件统一登记为采用布局，未伪装成本轮AI重放'}}})():{}),
    branchedFrom: { taskId: task.taskId, revision: state.revision, at: new Date().toISOString(),...(savedLayout?{savedLayoutId:savedLayout.reviewId}:{}) },
    bindings: {
      ...(state.bindings || {}),
      ...(newProject ? { projectPath: newProject, targetDir: path.dirname(newProject) } : {}),
      ...(constraintsFile?{constraintsSha256:sha(constraintsFile)}:{}),
      ...(diagnosticSealed?{diagnosticThicknessRouting:diagnosticSealed.binding}:{}),
    },
    ...(diagnosticSealed?{diagnosticRepairBranch:diagnosticSealed.marker}:{}),
    workflow:footprintRevision?initialWorkflow():state.workflow?{...state.workflow,stage:'LAYOUT',routingApproval:null,
      continuationApproval:state.workflow.routingApproval||null,
      continuationSource:{constraints,constraintsHash:sha256(stableStringify(constraints))}}:state.workflow,
  };
  if(projectParameterProof){
    const evidenceFile=path.join(dstDirs.evidenceDir,'project-parameter-branch.json');
    writeJson(evidenceFile,{...projectParameterProof,sourceTaskId:task.taskId,taskId:args.name,
      newProjectPath:newProject,constraintsFile,constraintsFileSha256:sha(constraintsFile)});
    writeJson(path.join(dstDirs.evidenceDir,'project-parameter-circuit.json'),projectParameters.circuit);
    newState.workflow=projectBranchWorkflow(state);
    newState.projectParameterBranch={evidence:evidenceFile,sha256:sha(evidenceFile),sourceTaskId:task.taskId,
      sourceRevision:state.revision,reviewRequired:true};
  }
  writeState(args.name, newState);

  /* ④ 生成分支自己的任务文件：否则拿到新 taskId 也无法用（loadTask 要求文件存在）。 */
  if (!fs.existsSync(newTaskFile)) {
    const publicTask = { ...newTask };
    delete publicTask._sourceTaskFile;
    writeJson(newTaskFile, publicTask);
  }

  if(footprintRevision){
    const revised=await applyFootprintRevision(args.name,footprintRevision,{parentTaskId:task.taskId,parentRevision:state.revision});
    return {...revised,from:task.taskId,to:args.name,taskFile:newTaskFile,projectPath:newProject,steps:projectNote};
  }

  return {
    ok: true, from: task.taskId, to: args.name,
    revision: state.revision, attemptId: nextAttempt, projectPath: newProject,
    taskFile: newTaskFile,
    inheritedOperations: readOperations(args.name).length,
    ...(projectParameterProof?{projectParameters:{status:projectParameterProof.status,reviewRequired:true,
      evidence:newState.projectParameterBranch.evidence}}:{}),
    ...(diagnosticSealed?{diagnosticRepair:{status:'AWAITING_DIAGNOSTIC_CONTINUATION_APPROVAL',evidence:diagnosticSealed.marker.path,
      pcbVerified:false,manufacturingAllowed:false}}:{}),
    steps: projectNote,
    note: '分支复制了父任务的操作历史与工程，但重建了文档 UUID、换了新 attempt、不继承写会话；'
      + '继承来的历史记录里 operationId 仍指向父任务上下文，判断归属请看 branchedFrom',
  };
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/* ── 主流程 ───────────────────────────────────────────────────── */

async function cmdReconstruct(args) {
  const allowed = new Set(['_', 'task', 'plan']);
  if (Object.keys(args).some(key => !allowed.has(key)) || typeof args.plan !== 'string')
    throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID, 'reconstruct requires --task and --plan only');
  return reconstructTask({...loadTask(args.task), plan: readJsonFile(path.resolve(WORKSPACE, args.plan))});
}

async function cmdReviseLayoutRequirements(args){
  const loaded=loadTask(args.task);
  assertInputBindings(loaded.paths,requireState(loaded.task.taskId));
  return reviseLayoutRequirements({...loaded,request:readParam(args.request,'--request')});
}
async function cmdAuditLayoutArrangement(args){
  const loaded=loadTask(args.task),state=requireState(loaded.task.taskId);assertInputBindings(loaded.paths,state);
  const request=readParam(args.request,'--request'),read=await readBoard(loaded.task.taskId);
  if(!read.ok)return read;
  const {raw}=readBoundLayoutNative(loaded.task.taskId,read.board);
  const board=nativePlacementView(read.board,raw,layoutCircuitForState(loaded.task.taskId,loaded.constraints,state,{layoutOnly:true}));
  return {taskId:loaded.task.taskId,revision:state.revision,...auditLayoutArrangement(board,request)};
}
async function cmdBindLayoutServicePlan(args){
  const loaded=loadTask(args.task);assertInputBindings(loaded.paths,requireState(loaded.task.taskId));
  return bindLayoutServicePlan({...loaded,request:readParam(args.request,'--request')});
}

const COMMANDS = {
  'rework-attached-placement': cmdReworkAttachedPlacement,
  'adopt-routed-source': cmdAdoptRoutedSource,
  'rework-adopted': cmdReworkAdopted,
  'bind-layout-service-plan': cmdBindLayoutServicePlan,
  'revise-layout-requirements': cmdReviseLayoutRequirements,
  'audit-layout-arrangement': cmdAuditLayoutArrangement,
  analyze: cmdAnalyze,
  approve: cmdApprove,
  'revise-adopted-input': cmdReviseAdoptedInput,
  prepare: cmdPrepare,
  observe: cmdObserve,
  suggest: cmdSuggest,
  act: cmdAct,
  route: cmdRoute,
  check: cmdCheck,
  save: cmdSave,
  checkpoint: cmdCheckpoint,
  undo: cmdUndo,
  reconcile: cmdReconcile,
  resume: cmdResume,
  branch: cmdBranch,
  reconstruct: cmdReconstruct,
  finalize: cmdFinalize,
  manufacture: cmdManufacture,
  status: cmdStatus,
};

const HELP = `AI 交互式 PCB 工作流（pcb-interactive-task/v1）

node pcb-agent.mjs <命令> --task <任务JSON> [其它参数]

命令：
  analyze    只读分析源工程（不建副本、不启动 EDA）
  approve    记录预算/方案；--stage routing 确认指定布局（需 --decision）
  prepare    建隔离副本、导入原器件与网络、读回真实几何
  adopt-routed-source 精确核对已隔离的已有铜副本（--plan），进入待返工阶段
  rework-adopted 执行绑定已有铜归属的有限单网或2..8网原子替换（--request），不授予普通布线批准
  rework-attached-placement 有界拆除附着导线、源码移动单件并重建（--request），异常先对账
  observe    结构化观察（缺省整板摘要；--ref/--net；--limit；board/components 可 --offset 分页）
  suggest    候选/计划（kind=placement|placement_rows|path|connections|group|plan_step；只给建议）
  act        受控动作（需 --request，含写后读回）
  route      布线一次运行到底（需已确认布局与布线预算；--target partial|pcb；--max-actions/--max-passes/--save-every/--batch-size）
  check      检查当前状态（--scope local|board）
  save       保存原生部分工程；--layout-done 标记布局已保存等待确认；--snapshot failure|partial 留版
  checkpoint 记录检查点
  undo       补偿撤回（需 --operation）；--preserve-later 证明后保留独立后续新增；--restore-uncertain 有限异常补偿
  reconcile  对账：会话/租约/残留动作/恢复路径
  resume     新 attempt 重开写会话
  branch     复制为新的交互任务（需 --name）；--project-params 补充电气/接口方向声明并重新审阅
  reconstruct 保留未结算失败，从严格验证的冻结工程建立新基线（需 --plan；不继承批准/预算/撤回）
  revise-layout-requirements 已保存且关闭的纯布局工程变更明确的顶插接口边缘要求（需 --request；重新审阅）
  bind-layout-service-plan 绑定已预演合格的完整服务组布局，逐件执行并在最终审阅严格检查（需 --request）
  audit-layout-arrangement 当前原生外廓核查显式服务边距及功能行对齐/等距/居中（需 --request）
  finalize   保存→关闭→冷开→验收；--target partial（默认）保存部分工程，--target pcb 要求完整 PCB 验收
  manufacture 当前冷开验收后导出 Gerber/BOM/PnP/网表，核对内容并关闭会话
  status     只读状态汇总

--compact  输出紧凑 JSON，内容不变；常驻命令流本身已使用紧凑 JSON。

任务 JSON 见 tasks/agent/ 下的示例；字段与错误码见
02-pcb-generator/assets/runtime/interactive/protocol.mjs。`;

/** Same command handlers for the one-shot CLI and the persistent command stream. */
export async function runAgentCommand(command,args){
  try{
    const fn=COMMANDS[command];if(!fn)throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,'未知命令: '+command);
    if(args.target!==undefined&&!['finalize','route'].includes(command))throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,'--target is supported only by finalize and route');
    if(args.compact!==undefined&&typeof args.compact!=='boolean')throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,'--compact is a boolean flag');
    if((args.limit!==undefined||args.offset!==undefined)&&command!=='observe')throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID,'--limit/--offset are supported only by observe');
    return await fn({...args,_:[command]});
  }catch(e){
    if(e instanceof ProtocolError)return failResult(e.code,e.message,e.detail?{detail:e.detail}:{});
    return failResult(ERROR_CODES.PROTOCOL_INVALID,String(e.message||e),{stack:String(e.stack||'').slice(0,1200)});
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help || args._.length === 0) {
    console.log(HELP);
    return 0;
  }
  const command = args._[0];
  const fn = COMMANDS[command];
  if (!fn) {
    console.error('未知命令: ' + command + '\n\n' + HELP);
    return 1;
  }
  try {
    const result = await runAgentCommand(command,args);
    /* 输出约定：始终输出结构化 JSON（机器可读），错误时 exitCode=1 */
    console.log(JSON.stringify(result, null, args.compact === true ? undefined : 2));
    return result && result.ok === false ? 1 : 0;
  } catch (e) {
    if (e instanceof ProtocolError) {
      console.log(JSON.stringify(failResult(e.code, e.message, e.detail ? { detail: e.detail } : {}), null, 2));
      return 1;
    }
    console.log(JSON.stringify(failResult(ERROR_CODES.PROTOCOL_INVALID, String(e.message || e), { stack: String(e.stack || '').slice(0, 1200) }), null, 2));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
