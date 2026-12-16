/**
 * journal.mjs —— 保存、检查点、撤回、恢复与最终收尾（M3 / UR-13 / UR-14 / UR-15）
 *
 * 反复强调的三件事，代码里逐条落实：
 *   1. 撤回必须核对**实际恢复结果**。只把内存状态改回去不算撤回。
 *   2. 允许保存未连完的原生工程，但必须标为部分工程，并分别报告
 *      「JSON 候选」与「已写入原生铜箔」。
 *   3. 最终收尾必须：保存 → 关闭写会话 → 新会话冷开 → 读回 → 比较哈希。
 *      会话关闭失败绝不允许继续冷开或交付。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { invokeFile, invokeFileArgs } from '../workflow/lib/lceda.mjs';
import { ERROR_CODES, ACTION_SCHEMA, ProtocolError, actionRequestHash, sha256, stableStringify } from './protocol.mjs';
import {
  appendOperation, evidencePath, geometryHash, readOperations, readState, requireState,
  taskDirs, writeEvidence, writeJson, writeState,
  assertNoPendingWrites, unresolvedWrites, physicalHash, padHeatWeldingHash, nextAttemptId,
} from './task.mjs';
import {
  closeWriterSession, openWriterSession, readSession, reconcile, requireWriterSession,
  withWriterLease, sessionAlive,
} from './session.mjs';
import { readBoard, summarize } from './observe.mjs';
import { SAVE_CODE, executeAction,assertDiagnosticThicknessAction } from './executor.mjs';
import {diagnosticThicknessRoutingActive} from './diagnostic-thickness-routing.mjs';
import { connectivityReport } from './geometry.mjs';
import {assertStageAllows,updateLayoutStage} from './stages.mjs';
import { resolvePendingWrites } from './recovery.mjs';
import { verifyGroundCold, applyGroundConnectivityProof,combineGroundPlans,groundResultCounts } from './ground.mjs';
import {verifyReconstructedGroundCold} from './ground-baseline.mjs';
import {verifyGroundRepairReplay} from './ground-replay.mjs';
import { verifyFinishNative, readBoundNative } from './finishing.mjs';
import { verifyProjectNative, projectCircuit } from './layout.mjs';
import { deletionRestoresBefore } from './copper-proof.mjs';
import { assertGeometryBudget } from './budget.mjs';
import {buildRules} from './guard.mjs';
import {inspectRoutingQuality} from './routing-quality.mjs';
import { completeColdAudit, confirmedSessionClose } from './cold-audit.mjs';
import { verifyFinalNetlists } from './final-netlist.mjs';
import { evaluatePcbCompletion, verifyCompletionRequiredQuality, completionVerifierIdentity } from './completion.mjs';
import { normalizeDrcReport } from './drc-report.mjs';
import { projectFileManifest } from './project-manifest.mjs';
import { bindRequiredRoutingRules } from './required-routing.mjs';
import { prepareFanoutRules } from './fanout-cache.mjs';
import { saveForFinishing } from './finishing.mjs';
import { PRESERVED_UNDO_CONTRACT, bindPersistedUndoProof, buildPreservedUndoProof, verifyPreservedUndoBoard, preservedUndoRecoveryVerdict } from './undo-proof.mjs';

const now = () => new Date().toISOString();
const round = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/* ── 保存 ─────────────────────────────────────────────────────── */

/**
 * 保存原生工程。返回实际保存结果 + 落盘文件哈希（不是「已保存」的自述）。
 */
export async function saveProject(taskId, options = {}) {
  return withWriterLease(taskId, () => saveProjectLocked(taskId, options));
}
async function saveProjectLocked(taskId, { reason = 'manual', recoveryEvidence = false } = {}) {
  const state = requireState(taskId);
  let recoveryProof = null;
  if (recoveryEvidence) {
    const pending = unresolvedWrites(readOperations(taskId));
    const p = pending.length === 1 ? pending[0] : null;
    const recFile = p?.dispatchId ? path.join(taskDirs(taskId).evidenceDir, 'reconcile-' + p.dispatchId + '.json') : null;
    const doneFile = p?.executionFinished ? path.join(taskDirs(taskId).evidenceDir, p.executionFinished) : null;
    if (state.status !== 'RECOVERY_REQUIRED' || !recFile || !doneFile || !fs.existsSync(recFile) || !fs.existsSync(doneFile)) {
      return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '恢复证据保存需要已完成的执行凭证及部分写入对账' };
    }
    const rec = JSON.parse(fs.readFileSync(recFile, 'utf8')), done = JSON.parse(fs.readFileSync(doneFile, 'utf8'));
    const actual = await readBoard(taskId);
    if (rec.verdict !== 'PARTIAL_OR_UNKNOWN' || done.finished !== true || done.taskId !== taskId || done.dispatchId !== p.dispatchId
      || done.requestHash !== p.requestHash || !actual.ok || actual.board.readIntegrity?.complete === false
      || physicalHash(actual.board) !== rec.actualHash) {
      return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '当前板与已结束的部分写入对账不一致，禁止保存为恢复证据' };
    }
    recoveryProof = { operationId: p.operationId, physicalHash: rec.actualHash };
  } else assertNoPendingWrites(taskId);
  const sess = await requireWriterSession(taskId);
  if (!sess.ok) {
    return {
      ok: false, code: 'SESSION_LOST',
      message: '没有写会话，无法保存；先 reconcile 确认工程状态',
      nextStep: 'reconcile',
    };
  }
  const r = await invokeFile(sess.sessionId, SAVE_CODE, {
    args: { reason }, timeoutMs: 120_000, label: 'interactive/save',
  });
  const value = r.value || {};
  const evidence = {
    at: now(), reason, revision: state.revision,
    ok: r.ok && value.ok === true,
    saveReturned: value.saveReturned ?? null,
    counts: value.counts || null,
    error: value.error || (r.ok ? null : JSON.stringify(r.error)),
    projectPath: readSession(taskId)?.projectPath || null,
    fileHashes: hashProjectFiles(readSession(taskId)?.projectPath),
  };
  writeEvidence(taskId, recoveryEvidence ? 'recovery-save-' + Date.now() + '.json'
    : 'save-' + String(state.revision).padStart(4, '0') + '.json', { ...evidence, recoveryProof });

  if (!evidence.ok) {
    return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '保存失败: ' + (evidence.error || '未知'), detail: evidence };
  }
  if (recoveryEvidence) {
    const after = await readBoard(taskId);
    const stable = after.ok && physicalHash(after.board) === recoveryProof.physicalHash;
    appendOperation(taskId, { kind: 'recovery-save', at: now(), ...recoveryProof, stable, fileHashes: evidence.fileHashes });
    return { ...evidence, ok: stable, status: 'RECOVERY_REQUIRED', savedForEvidence: stable,
      isComplete: false, message: '仅保存未结算的原生失败现场；revision、状态和原操作结局均未改变' };
  }

  /* 保存成功：标记已保存状态，但仍需说明这是不是完整工程 */
  const next = { ...state };
  next.status = state.status === 'READY' ? 'ACTIVE' : state.status;
  next.lastSavedAt = evidence.at;
  next.lastSavedRevision = state.revision;
  writeState(taskId, next);

  return { ok: true, savedRevision: state.revision, ...evidence, partialNote: partialWorksNotice(state) };
}

/** 明确区分「原生已写入」与「仅 JSON 候选」 */
export function partialWorksNotice(state) {
  return {
    nativeProjectSaved: true,
    status: state.status,
    isComplete: false,
    message: '已保存的是**部分工程**：布局/布线可能未完成，未连网络仍然存在。'
      + '这不是 PCB_VERIFIED，也不能作为整板验收依据。',
    nextStep: 'observe 查看 remaining，或 finalize 做收尾检查',
  };
}

function hashProjectFiles(projectPath, { strict = false } = {}) {
  if (!projectPath || !fs.existsSync(projectPath)) {
    if (strict) throw Error('Delivery project is missing');
    return null;
  }
  const out = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if (strict) throw error; return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.(eprj3|epcb2|esch2|ecfg|epan2|evar)$/i.test(e.name)) continue;
      try {
        const st = fs.statSync(full);
        out.push({
          path: path.relative(path.dirname(projectPath), full).replaceAll('\\', '/'),
          bytes: st.size,
          mtime: st.mtime.toISOString(),
          sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        });
      } catch (error) { if (strict) throw error; }
    }
  };
  walk(path.dirname(projectPath));
  return out;
}

/* ── 检查点 ───────────────────────────────────────────────────── */

/**
 * 记一个检查点：把当前 revision 的板事实与工程文件状态固化，供撤回/恢复对照。
 * 不复制整个工程（成本过高），而是记录对象清单摘要与文件哈希；
 * 恢复时以「实际读回 + 补偿动作」为准，不以快照回滚文件。
 */
export async function checkpoint(taskId, { label = '' } = {}) {
  const state = requireState(taskId);
  const read = await readBoard(taskId, { includeDrc: false });
  if (!read.ok) return { ok: false, ...read };
  const board = read.board;
  const conn = connectivityReport(board);
  const doc = {
    at: now(), label, revision: state.revision,
    geometryHash: geometryHash(board),
    status: state.status,
    counts: {
      components: (board.components || []).length,
      lines: (board.lines || []).length,
      vias: (board.vias || []).length,
      pours: (board.pours || []).length,
    },
    connectivity: conn.totals,
    components: (board.components || []).map((c) => ({
      componentId: c.componentId, ref: c.ref, x: round(c.x), y: round(c.y),
      rotationDeg: c.rotationDeg, layerId: c.layerId, locked: c.locked === true,
    })),
    projectFiles: hashProjectFiles(readSession(taskId)?.projectPath),
  };
  const file = path.join(taskDirs(taskId).checkpointsDir, 'rev-' + String(state.revision).padStart(4, '0') + '.json');
  writeJson(file, doc);
  appendOperation(taskId, { kind: 'checkpoint', at: doc.at, revision: state.revision, label, file });
  return { ok: true, checkpoint: file, revision: state.revision, connectivity: conn.totals };
}

/* ── 撤回（补偿动作 + 实际读回核对） ───────────────────────────── */

const UNDOABLE = new Set(['move_component', 'place_component', 'create_segment', 'connect_path', 'create_via']);

/**
 * 撤回一个已提交的动作。
 *
 * 做法：用**补偿动作**（移回原位 / 删除本次创建的对象），而不是回滚文件。
 * 理由：EDA 原生不提供事务；文件级回滚会与打开中的会话冲突，且无法证明原生对象一致。
 * 撤回后必须重新读回并核对，核对不通过就进入 RECOVERY_REQUIRED，不报告成功。
 */
export async function undoOperation(taskId, operationId, options = {}) {
  const commit=readOperations(taskId).find(r=>r.operationId===operationId&&r.kind==='commit');
  if(commit&&['move_component','place_component'].includes(commit.action))return undoPlacementAction(taskId,operationId,options);
  return withWriterLease(taskId, () => undoOperationLocked(taskId, operationId, options));
}
async function undoPlacementAction(taskId,operationId,{constraints={}}={}){
  assertNoPendingWrites(taskId);
  const state=requireState(taskId),ops=readOperations(taskId),commit=ops.find(r=>r.operationId===operationId&&r.kind==='commit');
  if(ops.some(r=>r.kind==='compensate'&&r.undoes===operationId))return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'动作已撤回，不得重复补偿'};
  if(ops.some(r=>r.kind==='commit'&&r.at>commit.at))return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'该动作后有已提交动作，禁止盲目级联撤回'};
  const prep=ops.find(r=>r.kind==='prepare'&&r.operationId===operationId);
  const file=prep?.beforeEvidence&&path.join(taskDirs(taskId).evidenceDir,prep.beforeEvidence);
  if(!file||!fs.existsSync(file))return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'撤回缺少完整写前快照'};
  const image=JSON.parse(fs.readFileSync(file,'utf8')),target=prep.target||{};
  if(!image.request||actionRequestHash(image.request)!==prep.requestHash||physicalHash(image.board)!==prep.beforePhysicalHash)return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'撤回写前快照的请求或几何绑定不符'};
  const matches=(image.board?.components||[]).filter(c=>(target.componentId&&c.componentId===target.componentId)||(target.ref&&c.ref===target.ref));
  if(matches.length!==1)return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'撤回写前器件身份不唯一'};
  const old=matches[0];
  const request={schema:ACTION_SCHEMA,taskId,attemptId:state.attemptId,operationId:'undo-'+operationId,observedRevision:state.revision,
    expectedGeometryHash:state.geometryHash,action:'move_component',target:{ref:old.ref,componentId:old.componentId},
    parameters:{x:old.x,y:old.y,rotationDeg:old.rotationDeg,layerId:old.layerId,unit:'mil'},intent:{reason:'Restore the complete guarded pose of '+operationId}};
  const result=await executeAction(taskId,request,{constraints});
  if(!result.ok)return result;
  appendOperation(taskId,{kind:'compensate',at:now(),operationId:request.operationId,undoes:operationId,committedRevision:result.revision,evidence:result.evidence});
  return {...result,status:'UNDONE',undoes:operationId,note:'通过相同源码写入、结束凭证及完整保护对象读回恢复写前姿态；历史保留'};
}
async function undoOperationLocked(taskId, operationId, { constraints = {}, preserveLater = false } = {}) {
  assertNoPendingWrites(taskId);
  const state = requireState(taskId);
  const ops = readOperations(taskId);
  const commit = ops.find((r) => r.operationId === operationId && r.kind === 'commit');
  if (!commit) {
    return { ok: false, code: 'TARGET_NOT_FOUND', message: '找不到已提交的操作: ' + operationId };
  }
  if (!UNDOABLE.has(commit.action)) {
    return { ok: false, code: 'ACTION_UNSUPPORTED', message: '该动作类型暂不支持撤回: ' + commit.action };
  }
  /* 同一操作只能撤回一次：重复撤回会在已经恢复的状态上再执行一次补偿，
     可能把后来做的合法改动一起抹掉，而且账上会出现两条 compensate 记录。 */
  const already = ops.find((r) => r.kind === 'compensate' && r.undoes === operationId);
  if (already) {
    return {
      ok: false, code: ERROR_CODES.RECOVERY_REQUIRED,
      message: operationId + ' 已于 ' + already.at + ' 撤回（compensate 记录已存在）；不要重复撤回，先 reconcile',
      alreadyUndoneAt: already.at,
    };
  }
  /* 有后续依赖时不得盲目撤回（设计文档 5.1） */
  const later = ops.filter((r) => r.kind === 'commit' && r.at > commit.at);
  if (later.length && !preserveLater) {
    return {
      ok: false, code: ERROR_CODES.RECOVERY_REQUIRED,
      message: '该操作之后还有 ' + later.length + ' 个已提交动作；撤回需要一并分析影响范围。'
        + '本轮不自动级联撤回，请先 branch 出分支再处理。',
      laterOperations: later.map((r) => ({ operationId: r.operationId, action: r.action, at: r.at })),
    };
  }

  const prepare = ops.find((r) => r.operationId === operationId && r.kind === 'prepare');
  const before = prepare ? await readBeforeState(taskId, prepare) : null;
  const req = { action: commit.action, parameters: prepare?.parameters || null, target: prepare?.target || null };

  const sess = await requireWriterSession(taskId);
  if (!sess.ok) {
    return { ok: false, code: 'SESSION_LOST', message: '没有写会话，无法撤回；先 reconcile' };
  }

  const read = await readBoard(taskId, { includeDrc: false });
  if (!read.ok) return { ok: false, ...read };
  const boardNow = read.board;
  if(boardNow.readIntegrity?.complete===false)return {ok:false,code:ERROR_CODES.RECOVERY_REQUIRED,message:'撤回前对象读取不完整，禁止修改'};
  if (preserveLater) return undoPreservingLater(taskId, operationId, { constraints, state, ops, boardNow, sess, commit });

  /* 生成补偿脚本 */
  const plan = buildCompensation(commit, prepare, boardNow);
  if (!plan.ok) {
    return { ok: false, code: plan.code || ERROR_CODES.RECOVERY_REQUIRED, message: plan.message, detail: plan.detail };
  }
  let copperBeforeImage=null;
  if(plan.summary?.kind==='delete_created') {
    const imageFile=prepare?.beforeEvidence&&path.join(taskDirs(taskId).evidenceDir,prepare.beforeEvidence);
    const image=imageFile&&fs.existsSync(imageFile)?JSON.parse(fs.readFileSync(imageFile,'utf8')):null;
    if(!image?.board || !deletionRestoresBefore(image.board,boardNow,plan.summary))return {
      ok:false,code:ERROR_CODES.ACTION_UNSUPPORTED,
      message:'删除本次 ID 不能完整恢复写前板；可能涉及原生合并或其他修改，禁止破坏既有铜箔'};
    copperBeforeImage=image.board;
  }

  const argsFile = evidencePath(taskId, 'undo-' + operationId + '-args.json');
  assertGeometryBudget(taskId);
  appendOperation(taskId,{kind:'geometry-dispatch',at:now(),operationId:'undo-'+operationId,action:'undo'});
  writeJson(argsFile, plan.payload);
  const r = await invokeFileArgs(sess.sessionId, path.join(import.meta.dirname, 'code', 'agent-undo.js'), {
    argsFile, timeoutMs: 120_000, label: 'interactive/undo',
  });
  const value = r.value || {};

  /* 实际读回核对：撤回是否真的生效 */
  const after = await readBoard(taskId, { includeDrc: false });
  const verify = after.ok ? verifyUndo(commit, prepare, plan, after.board) : { ok: false, message: '撤回后无法读回' };
  if(verify.ok&&copperBeforeImage&&(after.board.readIntegrity?.complete===false
    ||!deletionRestoresBefore(copperBeforeImage,after.board,{}))) {
    verify.ok=false;verify.message='本次铜箔虽已删除，但实际板未完整恢复写前快照，不能报告撤回成功';
  }

  const evidenceFile = 'undo-' + operationId + '.json';
  writeEvidence(taskId, evidenceFile, {
    at: now(), operationId, plan: plan.summary, act: value, verify,
    beforeHash: geometryHash(boardNow), afterHash: after.ok ? geometryHash(after.board) : null,
    beforePhysicalHash: physicalHash(boardNow), afterPhysicalHash: after.ok ? physicalHash(after.board) : null,
    beforeBoard: boardNow, afterBoard: after.ok ? after.board : null,
  });

  if (r.ok && value.ok === true && verify.ok) {
    const next = updateLayoutStage({ ...state },after.board);
    next.revision = state.revision + 1;
    next.status = 'ACTIVE';
    next.geometryHash = after.ok ? geometryHash(after.board) : null;
    writeState(taskId, next);
    appendOperation(taskId, {
      kind: 'compensate', at: now(), operationId: 'undo-' + operationId,
      undoes: operationId, committedRevision: next.revision, verify, evidence: evidenceFile,
    });
    return {
      ok: true, status: 'UNDONE', revision: next.revision,
      undoes: operationId, verify, evidence: evidencePath(taskId, evidenceFile),
      note: '撤回通过读回核对；revision 前进而不回退（历史不删除）',
    };
  }

  const next = { ...state };
  next.status = 'RECOVERY_REQUIRED';
  writeState(taskId, next);
  appendOperation(taskId, { kind: 'uncertain', at: now(), operationId: 'undo-' + operationId, undoes: operationId, act: value, verify, evidence: evidenceFile });
  return {
    ok: false, status: 'UNCERTAIN', code: ERROR_CODES.RECOVERY_REQUIRED,
    message: '撤回未通过读回核对: ' + (verify.message || value.error || '未知'),
    detail: { act: value, verify }, evidence: evidencePath(taskId, evidenceFile),
    note: '不要重复撤回；先 reconcile 或 branch',
  };
}

async function readBeforeState(taskId, prepare) {
  /* prepare 里已有写前计数与几何哈希；这里只做存在性校验 */
  return prepare ? { counts: prepare.beforeCounts, hash: prepare.beforeGeometryHash } : null;
}

function preservedUndoEvidenceReader(taskId) {
  return name => {
    if (typeof name !== 'string' || path.basename(name) !== name) throw Error('非法历史证据文件名');
    return JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).evidenceDir, name), 'utf8'));
  };
}

async function undoPreservingLater(taskId, operationId, { constraints, state, ops, boardNow, sess, commit }) {
  if (state.status === 'RECOVERY_REQUIRED') return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '先对账未结算写入，禁止重复历史撤回' };
  let proof;
  try {
    if (!['create_segment', 'connect_path', 'create_via'].includes(commit.action)) throw Error('保留后续仅支持纯新增铜箔动作');
    // A fresh native read supplies hole rules; saved source supplies explicit unlocked flags for vias too.
    await saveForFinishing(taskId);
    let rules = bindRequiredRoutingRules(boardNow, buildRules(constraints), projectCircuit(taskId, constraints));
    rules = (await prepareFanoutRules(taskId, boardNow, rules, constraints)).rules;
    const { raw } = readBoundNative(taskId, boardNow), docs = raw.docs.filter(doc => doc.docType === 'PCB');
    if (docs.length !== 1) throw Error('需要唯一且与当前读回匹配的原生 PCB');
    const unlocked = { lineIds: [], viaIds: [] };
    for (const record of docs[0].recs) if (record.body?.locked === false) {
      if (record.type === 'LINE') unlocked.lineIds.push(record.id);
      if (record.type === 'VIA') unlocked.viaIds.push(record.id);
    }
    proof = buildPreservedUndoProof({ operations: ops, targetId: operationId, currentBoard: boardNow,
      readEvidence: preservedUndoEvidenceReader(taskId), constraints, rules, unlocked });
  } catch (error) {
    return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: String(error.message || error), detail: error.detail };
  }
  const dispatchId = crypto.randomUUID(), undoId = 'undo-' + operationId, beforeEvidence = 'before-' + undoId + '-' + dispatchId + '.json';
  const payload = { action: 'delete_primitives', lineIds: proof.lineIds, viaIds: proof.viaIds };
  const request = { taskId, action: 'undo_created', parameters: { operationId, preserveLater: true } }, requestHash = actionRequestHash(request);
  const { proof: persistedProof, proofHash } = bindPersistedUndoProof(proof);
  const finished = 'execution-' + dispatchId + '-finished.json';
  assertGeometryBudget(taskId);
  writeEvidence(taskId, beforeEvidence, { request, board: boardNow, constraints, proof: persistedProof });
  appendOperation(taskId, { kind: 'prepare', at: now(), operationId: undoId, action: request.action, requestHash, dispatchId,
    executionContract: PRESERVED_UNDO_CONTRACT, beforeEvidence, beforePhysicalHash: physicalHash(boardNow), proofHash,
    executionFinished: finished, undoes: operationId, parameters: request.parameters });
  // A standard unresolved prepare survives resume and all ordinary write-admission paths.
  writeState(taskId, { ...state, status: 'RECOVERY_REQUIRED' });
  const argsFile = evidencePath(taskId, undoId + '-args.json'); writeJson(argsFile, payload);
  appendOperation(taskId, { kind: 'dispatch', at: now(), operationId: undoId, dispatchId, requestHash, sessionId: sess.sessionId });
  appendOperation(taskId, { kind: 'geometry-dispatch', at: now(), operationId: undoId, action: 'undo' });
  let result, after;
  try {
    result = await invokeFileArgs(sess.sessionId, path.join(import.meta.dirname, 'code', 'agent-undo.js'), {
      argsFile, timeoutMs: 120_000, label: 'interactive/undo-preserve-later' });
    if (result.ok === true && result.value?.action === 'delete_primitives' && typeof result.value.ok === 'boolean')
      writeEvidence(taskId, finished, { finished: true, at: now(), taskId, dispatchId, requestHash });
    after = await readBoard(taskId, { includeDrc: false });
  } catch (error) {
    appendOperation(taskId, { kind: 'uncertain', at: now(), operationId: undoId, undoes: operationId, message: String(error.message || error) });
    return { ok: false, status: 'UNCERTAIN', code: ERROR_CODES.RECOVERY_REQUIRED, message: '历史撤回派发或读回不确定，先 reconcile --resolve，禁止重试' };
  }
  const verify = after.ok ? verifyPreservedUndoBoard(proof, after.board) : { ok: false, message: '撤回后无法完整读回' };
  const evidence = undoId + '.json';
  writeEvidence(taskId, evidence, { at: now(), operationId, plan: { kind: 'delete_created', lineIds: proof.lineIds, viaIds: proof.viaIds },
    act: result.value || {}, verify, proofHash, beforeBoard: boardNow, afterBoard: after.ok ? after.board : null,
    beforeHash: geometryHash(boardNow), afterHash: after.ok ? geometryHash(after.board) : null,
    beforePhysicalHash: physicalHash(boardNow), afterPhysicalHash: after.ok ? physicalHash(after.board) : null });
  if (result.ok && result.value?.ok === true && verify.ok) {
    return settlePreservedUndo(taskId, state, { operationId: undoId, requestHash, undoes: operationId }, after.board, evidence, verify);
  }
  appendOperation(taskId, { kind: 'uncertain', at: now(), operationId: undoId, undoes: operationId, verify, evidence });
  return { ok: false, status: 'UNCERTAIN', code: ERROR_CODES.RECOVERY_REQUIRED, message: verify.message || '撤回执行结束状态不确定，先对账', evidence: evidencePath(taskId, evidence) };
}

function settlePreservedUndo(taskId, state, prepare, board, evidence, verify) {
  const operationId = prepare.operationId, ops = readOperations(taskId);
  const priorCommits = ops.filter(row => row.kind === 'commit' && row.operationId === operationId);
  if (priorCommits.length) throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '保留后续撤回已有结算提交，不得重复结算');
  const priorCompensates = ops.filter(row => row.kind === 'compensate' && row.operationId === operationId);
  if (priorCompensates.length > 1) throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '保留后续撤回存在重复补偿记录，禁止自动结算');
  let revision = state.revision + 1, appendCompensate = true;
  if (priorCompensates.length) {
    const prior = priorCompensates[0], pending = ops.find(row => row.kind === 'prepare' && row.operationId === operationId);
    if (!pending || prior.undoes !== prepare.undoes || prior.verify?.ok !== true
        || !Number.isInteger(prior.committedRevision) || prior.committedRevision !== revision
        || typeof prior.evidence !== 'string')
      throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '已有保留后续补偿记录与待结算操作不一致');
    try {
      const readEvidence = preservedUndoEvidenceReader(taskId), image = readEvidence(pending.beforeEvidence);
      const priorEvidence = readEvidence(prior.evidence), plan = priorEvidence.plan;
      if (sha256(stableStringify(image.proof)) !== pending.proofHash
          || priorEvidence.operationId !== prior.undoes || priorEvidence.proofHash !== pending.proofHash
          || priorEvidence.act?.ok !== true || priorEvidence.verify?.ok !== true
          || plan?.kind !== 'delete_created'
          || stableStringify(plan.lineIds || []) !== stableStringify(image.proof.lineIds || [])
          || stableStringify(plan.viaIds || []) !== stableStringify(image.proof.viaIds || [])
          || physicalHash(priorEvidence.beforeBoard) !== physicalHash(image.board)
          || physicalHash(priorEvidence.afterBoard) !== physicalHash(board)
          || !verifyPreservedUndoBoard(image.proof, priorEvidence.afterBoard).ok
          || !verifyPreservedUndoBoard(image.proof, board).ok)
        throw new Error('原补偿证据与当前完整投影不一致');
    } catch (error) {
      throw new ProtocolError(ERROR_CODES.RECOVERY_REQUIRED, '已有保留后续补偿缺少一致证据，禁止自动结算: ' + String(error.message || error));
    }
    revision = prior.committedRevision;
    appendCompensate = false;
  }
  const next = updateLayoutStage({ ...state, revision, status: 'ACTIVE', geometryHash: geometryHash(board) }, board);
  if (appendCompensate)
    appendOperation(taskId, { kind: 'compensate', at: now(), operationId, undoes: prepare.undoes, committedRevision: revision, verify, evidence });
  appendOperation(taskId, { kind: 'commit', at: now(), operationId, action: 'undo_created', requestHash: prepare.requestHash,
    committedRevision: revision, afterPhysicalHash: physicalHash(board), afterHash: geometryHash(board), evidence });
  writeState(taskId, next);
  return { ok: true, status: 'UNDONE', revision, undoes: prepare.undoes, preservedLater: true, verify, evidence: evidencePath(taskId, evidence) };
}

async function resolvePreservedUndo(taskId, constraints) {
  return withWriterLease(taskId, async () => {
    const state = requireState(taskId), ops = readOperations(taskId), pending = unresolvedWrites(ops);
    if (pending.length !== 1 || pending[0].executionContract !== PRESERVED_UNDO_CONTRACT)
      return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '混合未结算历史禁止自动恢复' };
    const prepare = pending[0], readEvidence = preservedUndoEvidenceReader(taskId);
    let image, completed = false;
    try {
      image = readEvidence(prepare.beforeEvidence);
      if (physicalHash(image.board) !== prepare.beforePhysicalHash
          || image.proof.beforePhysicalHash !== prepare.beforePhysicalHash
          || sha256(stableStringify(image.proof)) !== prepare.proofHash
          || actionRequestHash(image.request) !== prepare.requestHash
          || !stableStringify(image.constraints) || stableStringify(image.constraints) !== stableStringify(constraints))
        throw Error('历史撤回写前证据、约束或投影哈希不匹配');
      const dispatch = ops.findLast(row => row.kind === 'dispatch' && row.dispatchId === prepare.dispatchId);
      completed = !dispatch;
      if (dispatch) {
        const finishedFile = path.join(taskDirs(taskId).evidenceDir, prepare.executionFinished);
        if (fs.existsSync(finishedFile)) {
          const receipt = readEvidence(prepare.executionFinished);
          completed = receipt.finished === true && receipt.dispatchId === prepare.dispatchId
            && receipt.requestHash === prepare.requestHash && receipt.taskId === taskId;
        }
        if (!completed) {
          const old = await sessionAlive(dispatch.sessionId);
          completed = !old.ok && ['CLOSED_FLAG', 'NOT_LISTED'].includes(old.reason);
        }
      }
    } catch (error) {
      return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: String(error.message || error) };
    }
    const read = await readBoard(taskId, { includeDrc: false });
    if (!read.ok) return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '历史撤回对账无法读回当前板' };
    const verdict = preservedUndoRecoveryVerdict(image, read.board, { completed });
    const evidence = 'reconcile-' + prepare.dispatchId + '.json';
    const verify = verifyPreservedUndoBoard(image.proof, read.board);
    writeEvidence(taskId, evidence, { at: now(), operationId: prepare.undoes, verdict, verify, proofHash: prepare.proofHash,
      plan: { kind: 'delete_created', lineIds: image.proof.lineIds, viaIds: image.proof.viaIds },
      act: { ok: verdict === 'FULLY_EXECUTED', recoveredBy: 'finished-dispatch-and-complete-board-projection' },
      beforeBoard: image.board, afterBoard: read.board, beforeHash: geometryHash(image.board), afterHash: geometryHash(read.board),
      beforePhysicalHash: physicalHash(image.board), afterPhysicalHash: physicalHash(read.board) });
    if (verdict === 'FULLY_EXECUTED')
      return { ...settlePreservedUndo(taskId, state, prepare, read.board, evidence, verify), verdict };
    if (verdict === 'NOT_EXECUTED') {
      appendOperation(taskId, { kind: 'reject', at: now(), operationId: prepare.operationId, requestHash: prepare.requestHash,
        action: prepare.action, verdict, evidence, message: '已确证执行结束，当前整板严格保持写前状态' });
      writeState(taskId, { ...state, status: 'ACTIVE', geometryHash: geometryHash(read.board) });
      return { ok: true, verdict, revision: state.revision, evidence: evidencePath(taskId, evidence) };
    }
    writeState(taskId, { ...state, status: 'RECOVERY_REQUIRED' });
    return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, verdict, message: '撤回仍在运行或实际板是部分/未知状态，禁止继续修改', evidence: evidencePath(taskId, evidence) };
  }, { takeover: true });
}

function buildCompensation(commit, prepare, boardNow) {
  if(commit.diff?.undoSafe===false)return {ok:false,code:'ACTION_UNSUPPORTED',
    message:'本次原生写入合并或复用了既有铜箔，删除创建 ID 会破坏原铜；需要显式局部补偿，禁止假撤回'};
  const params = prepare?.parameters || {};
  const target = prepare?.target || {};
  switch (commit.action) {
    case 'move_component':
    case 'place_component': {
      /* 移回写前状态：位置**和**旋转都要恢复。
         只恢复位置会留下「报告说已撤回、实际朝向还是改过的」的假撤回——
         本工作流实测踩过：R3 撤回后位置回到原位但仍是 90°，而写前是 0°。 */
      const before = commit.diff?.position?.before;
      const beforeRot = commit.diff?.rotation?.before;
      if (!before || !Number.isFinite(before.x) || !Number.isFinite(before.y)) {
        return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '缺少写前坐标，无法补偿（旧记录没有保存 before 位置）' };
      }
      const parameters = { x: before.x, y: before.y, unit: 'mil' };
      if (Number.isFinite(beforeRot)) parameters.rotationDeg = beforeRot;
      return {
        ok: true,
        summary: { kind: 'restore_position', ref: commit.diff?.ref || target.ref, to: before, rotationDeg: Number.isFinite(beforeRot) ? beforeRot : null },
        payload: {
          action: 'place_component',
          target: { componentId: target.componentId, ref: commit.diff?.ref || target.ref },
          parameters,
        },
      };
    }
    case 'create_segment':
    case 'connect_path':
    case 'create_via': {
      /* 删除本次创建的对象：只删「提交时读回确认归属」的 ID，绝不按网/按几何批量删 */
      const ids = collectCreatedIds(commit);
      if (!ids.lines.length && !ids.vias.length) {
        return {
          ok: false, code: ERROR_CODES.RECOVERY_REQUIRED,
          message: '缺少本次创建对象的 ID，无法安全删除（避免误删他人铜箔）',
          detail: { diffKeys: Object.keys(commit.diff || {}) },
        };
      }
      return {
        ok: true,
        summary: { kind: 'delete_created', lineIds: ids.lines, viaIds: ids.vias },
        payload: { action: 'delete_primitives', lineIds: ids.lines, viaIds: ids.vias },
      };
    }
    default:
      return { ok: false, code: 'ACTION_UNSUPPORTED', message: '不支持补偿的动作: ' + commit.action };
  }
}

function collectCreatedIds(commit) {
  const d = commit.diff || {};
  const lines = [];
  const vias = [];
  /* 优先用显式记录的创建 ID（connect_path / create_segment 都写这个字段） */
  for (const id of d.createdLineIds || []) if (id != null) lines.push(id);
  for (const id of d.createdViaIds || []) if (id != null) vias.push(id);
  /* 兼容旧记录与 create_via 的形状 */
  if (d.found?.id != null && !lines.includes(d.found.id)) lines.push(d.found.id);
  if (d.via?.id != null && !vias.includes(d.via.id)) vias.push(d.via.id);
  return { lines: [...new Set(lines)], vias: [...new Set(vias)] };
}

function verifyUndo(commit, prepare, plan, boardAfter) {
  const kind = plan.summary?.kind;
  if (kind === 'restore_position') {
    const ref = plan.summary.ref;
    const comp = (boardAfter.components || []).find((c) => c.ref === ref);
    if (!comp) return { ok: false, message: '读回找不到器件 ' + ref };
    const dx = Math.abs(comp.x - plan.summary.to.x);
    const dy = Math.abs(comp.y - plan.summary.to.y);
    const posOk = dx <= 0.6 && dy <= 0.6;
    /* 旋转也必须核对：只比位置会把「位置回来了但朝向还是改过的」当成撤回成功 */
    const rotBefore = plan.summary.rotationDeg;
    const norm = (a) => ((Number(a) || 0) % 360 + 360) % 360;
    const rotOk = rotBefore === null || rotBefore === undefined
      ? true
      : Math.abs(norm(comp.rotationDeg) - norm(rotBefore)) <= 0.5;
    if (!posOk) {
      return { ok: false, message: '器件未回到写前位置：期望 (' + plan.summary.to.x + ',' + plan.summary.to.y
        + ')，实际 (' + round(comp.x) + ',' + round(comp.y) + ')' };
    }
    if (!rotOk) {
      return { ok: false, message: '器件位置已恢复但旋转未恢复：期望 ' + rotBefore + '°，实际 ' + round(comp.rotationDeg) + '°' };
    }
    return { ok: true, at: { x: round(comp.x), y: round(comp.y) }, rotationDeg: comp.rotationDeg };
  }
  if (kind === 'delete_created') {
    /* 删除类补偿必须核对「真的删掉了」：算了 still 却不判等于没检查 */
    const stillLines = (boardAfter.lines || []).filter((l) => plan.summary.lineIds.includes(l.id));
    const stillVias = (boardAfter.vias || []).filter((v) => plan.summary.viaIds.includes(v.id));
    if (stillLines.length || stillVias.length) {
      return {
        ok: false,
        message: '仍有 ' + stillLines.length + ' 段导线 / ' + stillVias.length + ' 个过孔未被删除'
          + '（ID: ' + [...stillLines.map((l) => l.id), ...stillVias.map((v) => v.id)].join(',') + '）',
        residual: { lines: stillLines.length, vias: stillVias.length },
      };
    }
    return { ok: true, removed: { lines: plan.summary.lineIds.length, vias: plan.summary.viaIds.length } };
  }
  return { ok: false, message: '未知补偿类型' };
}

/* ── 恢复 / 继续 ──────────────────────────────────────────────── */

/** 对账：确认当前工程与会话的真实状态，给出可执行的恢复路径 */
export async function reconcileTask(taskId, { resolve = false, constraints = {} } = {}) {
  if (resolve) {
    if (unresolvedWrites(readOperations(taskId)).some(row => row.executionContract === PRESERVED_UNDO_CONTRACT))
      return resolvePreservedUndo(taskId, constraints);
    return resolvePendingWrites(taskId,{constraints});
  }
  const state = readState(taskId);
  if (!state) return { ok: false, code: 'PROTOCOL_INVALID', message: '任务尚未 prepare' };
  const ops = readOperations(taskId);
  const dangling = findDanglingOperations(ops);
  const rec = await reconcile(taskId, async () => {
    const r = await readBoard(taskId, { includeDrc: false });
    if (!r.ok) throw new Error(r.message);
    return summarize(r.board);
  });
  const lastCommit = [...ops].reverse().find((o) => o.kind === 'commit');
  const lastCheckpoint = [...ops].reverse().find((o) => o.kind === 'checkpoint');
  return {
    ok: true,
    revision: state.revision,
    status: state.status,
    session: rec.session,
    lease: rec.lease,
    boardReadable: !!rec.boardReadable,
    verdict: rec.verdict,
    danglingOperations: dangling,
    unresolvedWrites: unresolvedWrites(ops).map((p) => ({ operationId: p.operationId, action: p.action })),
    lastCommit: lastCommit ? { operationId: lastCommit.operationId, action: lastCommit.action, at: lastCommit.at, revision: lastCommit.committedRevision } : null,
    lastCheckpoint: lastCheckpoint ? { revision: lastCheckpoint.revision, at: lastCheckpoint.at, file: lastCheckpoint.file } : null,
    recoveryPaths: recoveryPathsFor(state, rec, dangling),
  };
}

/** 找出「有 prepare 但没有终态记录」的动作：这些是崩溃/超时的残留 */
export function findDanglingOperations(ops) {
  /* 终态集合：commit / reject / uncertain，以及补偿动作的 compensate。
     漏掉 compensate 会把「已经撤回完的动作」误报成悬空残留。 */
  const TERMINAL = new Set(['commit', 'reject', 'uncertain', 'compensate']);
  const byId = new Map();
  for (const r of ops) {
    if (!r.operationId) continue;
    if (!byId.has(r.operationId)) byId.set(r.operationId, []);
    byId.get(r.operationId).push(r);
  }
  const out = [];
  for (const [id, recs] of byId) {
    const hasPrepare = recs.some((r) => r.kind === 'prepare');
    if (!hasPrepare) continue;              /* 没有 prepare 就没有「可能已写入」的疑问 */
    const hasTerminal = recs.some((r) => TERMINAL.has(r.kind));
    if (!hasTerminal) out.push({ operationId: id, prepareAt: recs[0].at, action: recs[0].action });
  }
  return out;
}

function recoveryPathsFor(state, rec, dangling) {
  const paths = [];
  if (dangling.length) {
    paths.push({
      kind: 'RECONCILE_DANGLING',
      message: '存在 ' + dangling.length + ' 个未收尾的动作；先读回确认是否已写入，再决定提交或补偿',
      operations: dangling,
    });
  }
  if (rec.verdict !== 'SESSION_ALIVE_BOARD_READABLE') {
    paths.push({
      kind: 'REOPEN_OR_BRANCH',
      message: '写会话不可用（' + rec.verdict + '）：可 resume 重开会话，或从最近检查点 branch 出新任务；不要在打开的工程上直接改 .epcb2',
    });
  }
  if (state.status === 'RECOVERY_REQUIRED') {
    paths.push({
      kind: 'STOP_AND_REPORT',
      message: '任务处于 RECOVERY_REQUIRED：在人工确认前不要继续写；可用 undo 补偿最近一次已提交动作（需其 before 证据）',
    });
  }
  if (!paths.length) {
    paths.push({ kind: 'CONTINUE', message: '状态一致，可以继续 observe/act' });
  }
  return paths;
}

/** resume：为同一任务开启新的 attempt（不是重跑旧的全量 run） */
export async function resumeTask(taskId,{constraints={}}={}) {
  return withWriterLease(taskId, () => resumeTaskLocked(taskId,constraints), { takeover: true });
}
async function resumeTaskLocked(taskId,constraints) {
  const state = requireState(taskId);
  const diagnosticThickness=diagnosticThicknessRoutingActive(constraints.pcb||constraints,state);
  if(diagnosticThickness){
    try{assertDiagnosticThicknessAction(taskId,null,constraints,state);}
    catch(error){return {ok:false,code:'CONSTRAINT_VIOLATION',message:String(error.message||error),pcbVerified:false,manufacturingAllowed:false};}
  }
  const recs = readOperations(taskId);
  const nextAttempt = nextAttemptId(state, recs);
  /* 工程路径优先取 session 记录；session 丢失（崩溃、branch 之后）时回落到 state 绑定，
     否则「会话丢了」会被误报成「没有绑定工程」，把可恢复的情形说成不可恢复。 */
  const sess = readSession(taskId);
  const projectPath = sess?.projectPath || state.bindings?.projectPath || null;
  if (!projectPath || !fs.existsSync(projectPath)) {
    return {
      ok: false, code: 'SESSION_LOST',
      message: '任务没有可用的工程路径（session 与 state 绑定均缺失）: ' + String(projectPath),
    };
  }
  const reopened = await openWriterSession(taskId, projectPath);
  if (!reopened.ok) {
    return { ok: false, code: 'SESSION_LOST', message: '重开工程失败: ' + (reopened.message || reopened.reason) };
  }
  if(diagnosticThickness){
    try{
      const actual=await readBoard(taskId,{includeDrc:false});
      if(!actual.ok)throw Error('诊断恢复未取得完整当前读回');
      assertDiagnosticThicknessAction(taskId,null,constraints,state,{board:actual.board});
    }catch(error){
      const closed=await closeWriterSession(taskId);
      if(!confirmedSessionClose(closed,reopened.sessionId))writeState(taskId,{...state,status:'RECOVERY_REQUIRED'});
      return {ok:false,code:confirmedSessionClose(closed,reopened.sessionId)?'CONSTRAINT_VIOLATION':'RECOVERY_REQUIRED',
        message:String(error.message||error),writerSessionClose:closed,pcbVerified:false,manufacturingAllowed:false};
    }
  }
  const pending = unresolvedWrites(recs);
  const next = { ...state, attemptId: nextAttempt, status: pending.length ? 'RECOVERY_REQUIRED' : state.status };
  writeState(taskId, next);
  appendOperation(taskId, { kind: 'attempt', at: now(), attemptId: nextAttempt, mode: 'resume', sessionId: reopened.sessionId });
  return { ok: true, attemptId: nextAttempt, sessionId: reopened.sessionId, revision: state.revision,
    requiresReconcile: next.status === 'RECOVERY_REQUIRED',
    projectPath, fromSessionRecord: !!sess?.projectPath,
    note: 'resume 只重开写会话并新建 attempt，不重跑旧的整板流程' };
}

/* ── 最终收尾 ─────────────────────────────────────────────────── */

/**
 * finalize：保存 → 关闭写会话 → 新会话冷开 → 读回核对 + 原生 DRC。
 *
 * 缺省保留部分工程收尾；target=pcb 只有全部硬要求经当前验证器通过才能整板验收。
 * 这里如实输出：
 *   - 已实现并通过的检查
 *   - 仍未实现的检查（NOT_RUN / PENDING）
 *   - 原生 DRC 的类型与数量
 */
export async function finalizeTask(taskId, { constraints = {}, target = 'partial' } = {}) {
  if (!['partial', 'pcb'].includes(target)) throw Error('Completion target must be partial or pcb');
  return withWriterLease(taskId, () => finalizeTaskLocked(taskId, constraints, target));
}
async function finalizeTaskLocked(taskId, constraints, target) {
  assertNoPendingWrites(taskId);
  let state = requireState(taskId);
  const steps = [];
  const projectPath = readSession(taskId)?.projectPath || null;
  if (!projectPath) {
    return { ok: false, code: 'SESSION_LOST', message: '任务没有绑定工程路径' };
  }
  if (state.status === 'PCB_VERIFIED') {
    writeState(taskId, { ...state, status: 'READY' });
    appendOperation(taskId, { kind: 'finalize-recheck', at: now(), revision: state.revision,
      geometryHash: state.geometryHash, previousStatus: state.status, target });
    state = requireState(taskId);
  }

  /* ⓪ 确保有可用的写会话：上一次 finalize 可能已经把它关掉了。
     finalize 的语义是「在我活着的时候这一步才动工」，所以先把它救活。 */
  const sess0 = await requireWriterSession(taskId);
  if (!sess0.ok) {
    const reopened0 = await openWriterSession(taskId, projectPath);
    steps.push({ step: 'ensure-writer', ok: reopened0.ok, detail: { reason: sess0.code, message: sess0.message, sessionId: reopened0.sessionId } });
    if (!reopened0.ok) {
      return {
        ok: false, code: 'SESSION_LOST',
        message: '写会话不可用且无法重开: ' + (reopened0.message || reopened0.reason || sess0.message),
        steps,
      };
    }
  } else {
    steps.push({ step: 'ensure-writer', ok: true, detail: { sessionId: sess0.sessionId, reused: true } });
  }

  /* ① 保存前先读一次板事实作为「冷开比对」基准。
     不能用 state.geometryHash：那是历史值，若期间几何算法或统计口径变化会造成假不一致。 */
  const beforeRead = await readBoard(taskId, { includeDrc: false, includePadHeatWelding: true });
  if (!beforeRead.ok || beforeRead.board.readIntegrity?.complete === false || !padHeatWeldingHash(beforeRead.board)) {
    return { ok: false, code: ERROR_CODES.READBACK_MISMATCH, message: '保存前未取得完整基线，禁止冷开验收' };
  }
  const beforeHash = beforeRead.ok ? geometryHash(beforeRead.board) : null;
  assertStageAllows(state,{action:'finalize'},beforeRead.board,constraints);
  const beforePhysicalHash = physicalHash(beforeRead.board, { nativePrecision: true });
  const beforePadHeatWeldingHash = padHeatWeldingHash(beforeRead.board);
  const coldPhysicalHash = b => physicalHash(b, { nativePrecision: true });
  writeEvidence(taskId, 'finalize-baseline-' + Date.now() + '.json', { board: beforeRead.board,
    fingerprintPrecisionMil: 0.0001, physicalHash: beforePhysicalHash, padHeatWeldingHash: beforePadHeatWeldingHash });
  const beforeCounts = beforeRead.ok ? {
    components: (beforeRead.board.components || []).length,
    lines: (beforeRead.board.lines || []).length,
    vias: (beforeRead.board.vias || []).length,
  } : null;
  steps.push({ step: 'pre-save-readback', ok: beforeRead.ok, geometryHash: beforeHash, counts: beforeCounts });

  /* ② 保存 */
  const saved = await saveProject(taskId, { reason: 'finalize' });
  steps.push({ step: 'save', ok: saved.ok, detail: { saveReturned: saved.saveReturned, counts: saved.counts } });
  if (!saved.ok) {
    return { ok: false, code: ERROR_CODES.RECOVERY_REQUIRED, message: '收尾保存失败，禁止继续冷开', steps };
  }

  /* ③ 关闭写会话（必须确认成功） */
  const writerId = readSession(taskId)?.sessionId;
  let closed;
  try { closed = await closeWriterSession(taskId); }
  catch (error) { closed = { ok: false, sessionId: writerId, error: String(error?.message || error) }; }
  const writerClosed = confirmedSessionClose(closed, writerId);
  steps.push({ step: 'close-writer', ok: writerClosed, detail: closed });
  if (!writerClosed) {
    writeState(taskId, { ...requireState(taskId), status: 'RECOVERY_REQUIRED' });
    writeEvidence(taskId, 'finalize-failed-' + state.revision + '-' + Date.now() + '.json', { step: 'close-writer', closed, steps });
    return {
      ok: false, code: ERROR_CODES.RECOVERY_REQUIRED,
      message: '写会话关闭失败，禁止冷开或交付；须先对账',
      steps,
    };
  }

  /* ④ 冷开：新会话重新打开同一工程 */
  const result = await completeColdAudit({
    previousSessionId: writerId,
    recoverOpenedSession: () => readSession(taskId),
    open: async () => {
      const reopened = await openWriterSession(taskId, projectPath);
      steps.push({ step: 'cold-open', ok: reopened.ok && !reopened.reused && reopened.sessionId !== writerId, sessionId: reopened.sessionId });
      return reopened;
    },
    close: async opened => {
      const coldClosed = await closeWriterSession(taskId);
      steps.push({ step: 'close-cold-audit', ok: confirmedSessionClose(coldClosed, opened.sessionId), detail: coldClosed });
      return coldClosed;
    },
    hashFiles: () => projectFileManifest(projectPath),
    audit: async reopened => {
      /* ⑤ 冷开读回 + 原生 DRC */
      const read = await readBoard(taskId, { includeDrc: true, slice: 'all', includePadHeatWelding: true });
      steps.push({ step: 'readback', ok: read.ok });
      if (!read.ok) {
        return { ok: false, code: ERROR_CODES.READBACK_MISMATCH, message: '冷开读回失败: ' + read.message, steps };
      }
      const board = read.board;
      const bindEvidence = file => ({ path: file, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
      let nativePcbSha256 = null, nativeBindingError = null;
      try { nativePcbSha256 = crypto.createHash('sha256').update(fs.readFileSync(readBoundNative(taskId, board).file)).digest('hex'); }
      catch (error) { nativeBindingError = String(error.message || error); }
      const coldBoardEvidence = bindEvidence(writeEvidence(taskId, 'finalize-cold-board-' + state.revision + '-' + Date.now() + '.json', {
        taskId, revision: state.revision, sessionId: reopened.sessionId, board, nativePcbSha256, nativeBindingError,
      }));
      const netlistExport = await invokeFile(reopened.sessionId, path.join(import.meta.dirname, 'code', 'agent-final-netlists.js'), {
        args: { pcbUuid: board.project?.pcbUuid, schematicUuid: board.project?.schematicUuid },
        timeoutMs: 180_000, label: 'interactive/final-netlists',
      });
      const exported = netlistExport.ok ? netlistExport.value : { ok: false, error: JSON.stringify(netlistExport.error) };
      const netlistChecks = verifyFinalNetlists(taskId, board, exported);
      const netlistEvidence = bindEvidence(writeEvidence(taskId, 'finalize-netlists-' + state.revision + '-' + Date.now() + '.json', {
        taskId, sessionId: reopened.sessionId, revision: state.revision, exported, checks: netlistChecks,
      }));
      steps.push({ step: 'cold-netlists', ok: Object.values(netlistChecks).every(check => check.status === 'PASS'), checks: netlistChecks });
      let conn = connectivityReport(board);
      const drc = normalizeDrcReport(board.drc, board.drcError, board.drcUnavailable);
      const hash = geometryHash(board);

      const summary = summarize(board);
      /* 观察不完整时不能给出结论性数字：先明确降级，别让「未连 7 项」这种数字被当成事实 */
      const readIncomplete = board.readIntegrity && board.readIntegrity.complete === false;
      if (readIncomplete) {
        steps.push({ step: 'read-integrity', ok: false, detail: board.readIntegrity });
      } else {
        steps.push({ step: 'read-integrity', ok: true });
      }
      const applied = [...readOperations(taskId)].reverse().find((r) => r.kind === 'commit' && r.action === 'apply_pours');
      const planFile = applied?.diff?.planHash
        ? path.join(taskDirs(taskId).candidatesDir, 'ground-' + applied.diff.planHash + '.json') : null;
      const initialGroundPlan = planFile && fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, 'utf8')) : null;
      const groundRepairs=readOperations(taskId).filter(r=>r.kind==='commit'&&r.action==='repair_ground_access'&&r.committedRevision>applied?.committedRevision);
      const repairPlans=groundRepairs.map(r=>JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir,'ground-'+r.diff.planHash+'.json'),'utf8')));
      const additiveGroundRepair=repairPlans.some(p=>p.accessMode!=='reservation-only');
      const plan=additiveGroundRepair?initialGroundPlan:combineGroundPlans(initialGroundPlan,repairPlans);
      const afterPadHeatWeldingHash = padHeatWeldingHash(board);
      const padHeatWeldingConsistent = !!afterPadHeatWeldingHash && beforePadHeatWeldingHash === afterPadHeatWeldingHash;
      const groundColdConsistent = !readIncomplete && padHeatWeldingConsistent && beforePhysicalHash === coldPhysicalHash(board);
      const groundCheck = state.reconstruction
        ? verifyReconstructedGroundCold(taskId, board, constraints, drc, groundColdConsistent)
        : additiveGroundRepair?verifyGroundRepairReplay(taskId,board,constraints,initialGroundPlan,drc,groundColdConsistent)
          : verifyGroundCold(board, plan, drc, groundColdConsistent);
      conn = applyGroundConnectivityProof(conn, groundCheck);
      const unfinished = {
        unconnectedNets: conn.nets.filter((n) => n.status === 'UNCONNECTED').map((n) => ({ net: n.net, padCount: n.padCount, groupCount: n.groupCount })),
        ...(conn.totals.notVerified?{notVerifiedNets:conn.nets.filter(n=>n.status==='NOT_VERIFIED').map(n=>({net:n.net,padCount:n.padCount,unverifiedPads:n.unverifiedPads}))}:{}),
        singlePinNets: conn.totals.singlePin,
        totals: conn.totals,
        ground:buildRules(constraints).groundNets.size?[...buildRules(constraints).groundNets].map(net=>groundResultCounts(board,net,drc,groundCheck)):[],
      };

      /* ⑥ 保存前后一致性：冷开读回的结构必须与保存前一致 */
      const afterCounts = {
        components: (board.components || []).length,
        lines: (board.lines || []).length,
        vias: (board.vias || []).length,
      };
      const coldConsistent = beforePhysicalHash === coldPhysicalHash(board) && padHeatWeldingConsistent;
      const countsConsistent = beforeCounts
        ? JSON.stringify(beforeCounts) === JSON.stringify(afterCounts)
        : null;
      const finished = readOperations(taskId).some(r=>r.kind==='commit'&&r.action==='finish_copper');
      const tearCheck = !finished ? { status: 'NOT_RUN', reason: '没有已提交的泪滴收尾动作' }
        : !coldConsistent || readIncomplete ? { status: 'NOT_VERIFIED', reason: '泪滴冷开读回不完整或不一致' }
        : verifyFinishNative(taskId, board, constraints);
      const projectCheck = !coldConsistent || readIncomplete ? {status:'NOT_VERIFIED',reason:'冷开板不完整或不一致'}
        : verifyProjectNative(taskId,board,constraints,target === 'pcb' ? { layoutOnly: false } : {});
      const routingCheck=projectCheck.routingQuality||inspectRoutingQuality(board,buildRules(constraints));
      const nonConnectionDrc=drc.checked&&Object.entries(drc.byType||{}).some(([type,count])=>count>0&&!/Connection Error/i.test(type));

      return {
        ok: true,
        finalStatus: readIncomplete ? 'READBACK_INCOMPLETE' : (!coldConsistent || !countsConsistent ? 'READBACK_MISMATCH'
          : projectCheck.status!=='PASS'||!routingCheck.ok||nonConnectionDrc
            || Object.values(netlistChecks).some(check => check.status !== 'PASS') ? 'NOT_VERIFIED' : 'PARTIAL_VERIFIED'),
        /* 只列真的取到证据的项。DRC 没拿到明细时不计入 —— 那是本轮实现诚实性的底线。 */
        verified: readIncomplete ? ['BOARD_READABLE'] : [
          'BOARD_READABLE',
          ...Object.entries(netlistChecks).filter(([, check]) => check.status === 'PASS').map(([name]) => name),
          ...(coldConsistent && countsConsistent ? ['COLD_OPEN_CONSISTENCY'] : []),
          ...(drc.checked ? ['NATIVE_DRC_READ'] : []),
          ...(groundCheck.status === 'PASS' ? ['GROUND_POUR_CONNECTIVITY'] : []),
          ...(tearCheck.status === 'PASS' ? ['TEARDROP'] : []),
          ...(projectCheck.status === 'PASS' ? ['PROJECT_CONSTRAINTS'] : []),
          ...(routingCheck.ok?['ROUTING_GEOMETRY']:[]),
        ],
        notRun: [
          ...(readIncomplete ? ['OBJECT_READ_INTEGRITY'] : []),
          ...(drc.checked ? [] : ['NATIVE_DRC_DETAIL']),
          ...(groundCheck.status === 'NOT_RUN' ? ['GROUND_POUR_CONNECTIVITY'] : []),
          ...(tearCheck.status === 'NOT_RUN' ? ['TEARDROP'] : []),
          ...Object.entries(netlistChecks).filter(([, check]) => check.status === 'NOT_RUN').map(([name]) => name),
          'IMPEDANCE',
          'CURRENT_CARRYING',
          'THERMAL',
          'MECHANICAL_3D',
          'DFM',
        ],
        readIntegrity: board.readIntegrity || null,
        checks: { ...netlistChecks, GROUND_POUR_CONNECTIVITY: groundCheck, TEARDROP: tearCheck, PROJECT_CONSTRAINTS:projectCheck,ROUTING_GEOMETRY:routingCheck },
        notVerified: [...(groundCheck.status === 'NOT_VERIFIED' ? ['GROUND_POUR_CONNECTIVITY'] : []),
          ...(!['PASS','NOT_RUN'].includes(tearCheck.status) ? ['TEARDROP'] : []),
          ...(projectCheck.status!=='PASS' ? ['PROJECT_CONSTRAINTS'] : []),
          ...(!routingCheck.ok?['ROUTING_GEOMETRY']:[]),...(nonConnectionDrc?['NATIVE_DRC_NON_CONNECTION']:[]),
          ...Object.entries(netlistChecks).filter(([, check]) => !['PASS', 'NOT_RUN'].includes(check.status)).map(([name]) => name)],
        revision: state.revision,
        geometryHash: hash,
        coldOpenConsistent: coldConsistent,
        countsConsistent,
        beforeCounts,
        afterCounts,
        previouslyKnownHash: beforeHash,
        beforePhysicalHash,
        afterPhysicalHash: coldPhysicalHash(board),
        beforePadHeatWeldingHash,
        afterPadHeatWeldingHash,
        padHeatWeldingConsistent,
        fingerprintPrecisionMil: 0.0001,
        counts: summary.counts,
        copperLayers: board.copperLayers ?? null,
        outline: summary.outline,
        drc,
        unfinished,
        sourceFindings: conn.nets.filter((n) => n.status === 'SINGLE_PIN').map((n) => ({ kind: 'SINGLE_PIN_NET', net: n.net, preserved: true })),
        steps,
        projectPath,
        coldBoardEvidence,
        netlistEvidence,
        note: '冷开读回、网表核对与验收会话关闭分别记录；只有显式 PCB 目标及全部当前必需检查通过才能整板验收',
      };
    },
  });
  if (!result.ok) {
    writeEvidence(taskId, 'finalize-failed-' + state.revision + '-' + Date.now() + '.json', { ...result, steps });
    if (result.code === ERROR_CODES.RECOVERY_REQUIRED) writeState(taskId, { ...requireState(taskId), status: 'RECOVERY_REQUIRED' });
    return { ...result, steps };
  }
  result.target = target;
  result.completionVerifier = completionVerifierIdentity();
  result.requiredQuality = verifyCompletionRequiredQuality(taskId, result, constraints);
  if (result.requiredQuality.frozenNativeCurrent === false) {
    result.finalStatus = 'NOT_VERIFIED';
    result.notVerified.push('CURRENT_FROZEN_NATIVE');
    result.checks.CURRENT_FROZEN_NATIVE = { status: 'NOT_VERIFIED', reason: 'Closed native bytes differ from the cold observation' };
  }
  result.completion = evaluatePcbCompletion({ target, final: result, state: requireState(taskId), constraints,
    operations: readOperations(taskId), requiredQuality: result.requiredQuality,
    inputsCurrent: result.requiredQuality.inputsCurrent, filesCurrent: result.requiredQuality.filesCurrent });
  for (const [rule, check] of Object.entries(result.completion.applicability)) {
    result.checks[rule] = check;
    result.notRun = result.notRun.filter(name => name !== rule);
    if (check.status === 'NOT_RUN') result.notRun.push(rule);
    if (['NOT_VERIFIED', 'FAIL'].includes(check.status) && !result.notVerified.includes(rule)) result.notVerified.push(rule);
    if (check.status === 'PASS' && !result.verified.includes(rule)) result.verified.push(rule);
  }
  if (target === 'pcb') {
    result.completion = evaluatePcbCompletion({ target, final: result, state: requireState(taskId), constraints,
      operations: readOperations(taskId), requiredQuality: result.requiredQuality,
      inputsCurrent: result.requiredQuality.inputsCurrent, filesCurrent: result.requiredQuality.filesCurrent });
    result.finalStatus = result.completion.status;
    result.ok = result.completion.eligible;
    if (!result.ok) {
      result.code = 'PCB_NOT_VERIFIED';
      result.message = 'PCB completion is blocked; current cold evidence is preserved';
      writeEvidence(taskId, 'finalize-failed-' + state.revision + '-' + Date.now() + '.json', result);
    }
  }
  writeEvidence(taskId, 'finalize.json', result);
  writeEvidence(taskId, 'finalize-' + state.revision + '-' + Date.now() + '.json', result);
  writeJson(taskDirs(taskId).receiptFile, { schema: 'pcb-interactive-receipt/v1', taskId,
    ...result, bindings: state.bindings,
    pendingChecks: [...result.notRun, ...result.notVerified],
    verificationScope: ['actual-native-object-readback', 'closed-writer-cold-open', 'closed-cold-audit-before-delivery-hash',
      ...(result.drc.checked ? ['native-DRC'] : []),
      ...(result.checks.INDEPENDENT_NETLIST.status === 'PASS' ? ['independent-cold-netlist'] : []),
      ...(result.checks.GROUND_POUR_CONNECTIVITY.status === 'PASS' ? ['ground-pour-native-connectivity'] : []),
      ...(result.checks.TEARDROP.status === 'PASS' ? ['independent-native-teardrop-geometry'] : []),
      ...(result.finalStatus === 'PCB_VERIFIED' ? ['current-required-copper-quality', 'declared-hard-project-requirements'] : [])] });

  const next = { ...requireState(taskId), status: 'PARTIAL_SAVED', lastFinalizedAt: now(), geometryHash: result.geometryHash };
  writeState(taskId, next);
  if (result.finalStatus === 'PCB_VERIFIED') {
    writeState(taskId, { ...next, status: 'FINALIZING' });
    writeState(taskId, { ...next, status: 'PCB_VERIFIED' });
  }
  appendOperation(taskId, { kind: 'finalize', at: next.lastFinalizedAt, revision: state.revision, geometryHash: result.geometryHash,
    target, finalStatus: result.finalStatus, completion: result.completion,
    drc: result.drc, unfinished: result.unfinished.totals, coldSessionClose: result.coldSessionClose });
  return result;
}

/**
 * 把原生 DRC 明细归一成 {status, total, byType}。
 * finalize 与 check 共用这一份口径，避免同一块板在两处给出不同的 DRC 结论。
 */
export { normalizeDrcReport } from './drc-report.mjs';
