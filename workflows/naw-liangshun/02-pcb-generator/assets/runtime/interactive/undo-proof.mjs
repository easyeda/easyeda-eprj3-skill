/** Offline proof for removing one additive write while preserving independent later writes. */
import { ProtocolError, actionRequestHash, sha256, stableStringify, validateActionRequest } from './protocol.mjs';
import { physicalHash, geometryHash } from './task.mjs';
import { verifyCopperDelta } from './copper-proof.mjs';
import { checkSegment, checkVia } from './guard.mjs';
import { validateCustomPath } from './candidates.mjs';
import { verifyRequiredRoutingRequest } from './required-routing.mjs';
import { netConnectivity, segmentSegmentDistance, pointSegmentDistance } from './geometry.mjs';

export const PRESERVED_UNDO_CONTRACT = 'pcb-preserved-undo/v1';
const ADDITIVE = new Set(['create_segment', 'connect_path', 'create_via']);
const fail = (message, detail) => { throw new ProtocolError('RECOVERY_REQUIRED', message, detail); };
const same = (a, b) => stableStringify(a) === stableStringify(b);
const nativeHash = board => physicalHash(board, { nativePrecision: true });
const sameIds = (a, b) => same([...a].sort(), [...b].sort());
const ids = xs => xs.map(x => x.id);
const remove = (board, lineIds, viaIds) => ({ ...board,
  lines: board.lines.filter(line => !lineIds.includes(line.id)),
  vias: board.vias.filter(via => !viaIds.includes(via.id)) });

/** Hash the exact JSON representation that the evidence writer will persist. */
export function bindPersistedUndoProof(proof) {
  const persisted = JSON.parse(JSON.stringify(proof));
  return { proof: persisted, proofHash: sha256(stableStringify(persisted)) };
}

function complete(board) {
  if (!board || board.readIntegrity?.complete !== true
      || !['components', 'lines', 'vias'].every(key => Array.isArray(board[key]))
      || board.pours?.length || board.solidFills?.length) fail('历史撤回需要完整且尚无铺铜或 FILL 的板');
  const all = [...ids(board.lines), ...ids(board.vias)];
  if (all.some(id => typeof id !== 'string' || !id) || new Set(all).size !== all.length)
    fail('历史撤回对象 ID 缺失或重复');
}

/** Strict equality at native serialization precision, including every protected object. */
export function verifyPreservedUndoBoard(proof, board) {
  try {
    complete(board);
    const expected = nativeHash(proof.expectedBoard);
    const ok = expected === proof.expectedPhysicalHash && nativeHash(board) === expected;
    return { ok, message: ok ? null : '撤回读回不等于当前整板减去目标 ID 的完整投影' };
  } catch (error) { return { ok: false, message: error.message }; }
}

/** A pending dispatch is settled only after its renderer/session is known to have stopped. */
export function preservedUndoRecoveryVerdict(image, board, { completed = false } = {}) {
  if (!completed) return 'UNKNOWN';
  try {
    complete(board);
    if (nativeHash(image.board) === nativeHash(board)) return 'NOT_EXECUTED';
    return verifyPreservedUndoBoard(image.proof, board).ok ? 'FULLY_EXECUTED' : 'PARTIAL_OR_UNKNOWN';
  } catch { return 'PARTIAL_OR_UNKNOWN'; }
}

function noDanglingAdded(board, addedLines, addedVias, net) {
  const connectivity = netConnectivity(board, net);
  const connectedLines = new Set(connectivity.groups.flatMap(group => group.segments));
  const connectedVias = new Set(connectivity.groups.flatMap(group => group.vias));
  const lines = board.lines.filter(line => line.net === net), vias = board.vias.filter(via => via.net === net);
  return addedLines.every(line => connectedLines.has('s:' + lines.findIndex(x => x.id === line.id)))
    && addedVias.every(via => connectedVias.has('v:' + vias.findIndex(x => x.id === via.id)));
}

function touchesRemovedCopper(step, target) {
  for (const line of step.addedLines) {
    if (target.addedLines.some(old => old.net === line.net && old.layerId === line.layerId
        && segmentSegmentDistance(old, line) <= (old.widthMil + line.widthMil) / 2 + 0.6)) return true;
    if (target.addedVias.some(via => via.net === line.net
        && pointSegmentDistance(via.x, via.y, line.x1, line.y1, line.x2, line.y2) <= (via.diameterMil + line.widthMil) / 2 + 0.6)) return true;
  }
  for (const via of step.addedVias) {
    if (target.addedLines.some(line => line.net === via.net
        && pointSegmentDistance(via.x, via.y, line.x1, line.y1, line.x2, line.y2) <= (via.diameterMil + line.widthMil) / 2 + 0.6)) return true;
    if (target.addedVias.some(old => old.net === via.net
        && Math.hypot(via.x - old.x, via.y - old.y) <= (via.diameterMil + old.diameterMil) / 2 + 0.6)) return true;
  }
  return false;
}

/** Reuse the same segment/path/via guards; validate real additions as well as requested geometry. */
function replayGuard(board, request, addedLines, addedVias, rules) {
  const P = request.parameters, checks = [], required = verifyRequiredRoutingRequest(board, request, rules);
  checks.push(...required.checks);
  let segments = [];
  if (request.action === 'connect_path') {
    const path = validateCustomPath(board, P, rules);
    checks.push(...path.perSegment.flatMap(part => part.check.checks));
    if (!path.ok) fail('后续路径在删除目标后不再合法或失去锚点', { operationId: request.operationId, failed: path.failed });
    segments = path.segments;
  } else if (request.action === 'create_segment') {
    const checked = checkSegment(board, P, rules, { anchor: P.anchorMode || 'both' });
    checks.push(...checked.checks); segments = [P];
  }
  let virtual = { ...board, lines: [...board.lines, ...segments] };
  const requestedVias = request.action === 'create_via' ? [P] : P.vias || [];
  for (const via of requestedVias) {
    const item = { ...via, net: via.net ?? P.net }, checked = checkVia(virtual, item, rules);
    checks.push(...checked.checks);
    virtual = { ...virtual, vias: [...virtual.vias, item] };
  }
  // Native dimensions can differ from requests; actual retained objects must also pass.
  virtual = board;
  for (const line of addedLines) {
    checks.push(...checkSegment(virtual, line, rules, { anchor: 'none' }).checks);
    virtual = { ...virtual, lines: [...virtual.lines, line] };
  }
  for (const via of addedVias) {
    checks.push(...checkVia(virtual, via, rules).checks);
    virtual = { ...virtual, vias: [...virtual.vias, via] };
  }
  const failed = checks.filter(check => check.status === 'FAIL');
  if (failed.length || !required.ok) fail('后续动作在删除目标后未通过当前统一检查', { operationId: request.operationId, failed });
  if (!noDanglingAdded(virtual, addedLines, addedVias, P.net))
    fail('后续新增铜箔依赖目标或含未接入焊盘的孤立部分', { operationId: request.operationId });
  return { board: virtual, checks };
}

/** Pure: readEvidence is read-only; this function never writes, opens EDA or alters inputs. */
export function buildPreservedUndoProof({ operations, targetId, currentBoard, readEvidence, constraints, rules, unlocked }) {
  complete(currentBoard);
  if (currentBoard.nativeHoleRules?.supported !== true
      || !Number.isFinite(currentBoard.nativeHoleRules.holeClearanceMil)
      || currentBoard.nativeHoleRules.holeClearanceMil < 0 || !rules?.requiredRouting)
    fail('历史撤回缺少当前原生孔距或必需布线规则绑定');
  const targetIndex = operations.findIndex(row => row.kind === 'commit' && row.operationId === targetId);
  if (targetIndex < 0) fail('没有目标提交');
  const tail = operations.slice(targetIndex), commits = tail.filter(row => row.kind === 'commit');
  if (new Set(commits.map(row => row.operationId)).size !== commits.length
      || tail.some(row => ['rollback', 'uncertain', 'route-via-partial'].includes(row.kind)))
    fail('复杂或不确定历史不支持保留后续撤回');
  const compensations = tail.filter(row => row.kind === 'compensate');
  if (compensations.length > 1 || compensations.some(row => row.undoes === targetId))
    fail('只支持一次确证恢复的最新补偿，目标不得已撤回');
  const prepared = commits.map(commit => {
    if (!ADDITIVE.has(commit.action) || commit.diff?.undoSafe !== true || commit.diff?.mergedExistingCopper !== false
        || commit.diff?.splitByNative === true || commit.diff?.removedLineIds?.length || commit.diff?.removedViaIds?.length)
      fail('目标及后续必须全为无合并或删除的纯新增动作', { operationId: commit.operationId });
    const index = operations.indexOf(commit), matches = operations.slice(0, index).filter(row =>
      row.kind === 'prepare' && row.operationId === commit.operationId && row.requestHash === commit.requestHash);
    if (matches.length !== 1) fail('提交缺少唯一匹配的 prepare');
    const prepare = matches[0], image = readEvidence(prepare.beforeEvidence);
    complete(image?.board); validateActionRequest(image.request);
    if (image.request.operationId !== commit.operationId || image.request.action !== commit.action
        || prepare.action !== commit.action || prepare.operationId !== image.request.operationId
        || actionRequestHash(image.request) !== commit.requestHash
        || !same(image.request.parameters, prepare.parameters) || !same(image.request.target || null, prepare.target || null)
        || physicalHash(image.board) !== prepare.beforePhysicalHash || !same(image.constraints, constraints))
      fail('历史完整快照、请求、约束或 prepare 哈希不匹配', { operationId: commit.operationId });
    return { commit, prepare, image };
  });

  for (let index = 1; index < prepared.length; index++) if (prepared[index].commit.committedRevision !== prepared[index - 1].commit.committedRevision + 1)
    fail('历史提交 revision 不连续');
  let terminalBoard = currentBoard, compensatedOperation = null;
  if (compensations.length) {
    const compensation = compensations[0], last = prepared.at(-1);
    if (last.commit.operationId !== compensation.undoes || operations.indexOf(compensation) < operations.indexOf(last.commit)
        || compensation.verify?.ok !== true || compensation.committedRevision <= last.commit.committedRevision)
      fail('只接受已确证恢复的最后一个提交补偿');
    const evidence = readEvidence(compensation.evidence), summary = evidence?.plan;
    complete(evidence?.beforeBoard); complete(evidence?.afterBoard);
    if (evidence.operationId !== compensation.undoes || evidence.verify?.ok !== true || evidence.act?.ok !== true
        || summary?.kind !== 'delete_created'
        || !sameIds(summary.lineIds || [], last.commit.diff.createdLineIds || [])
        || !sameIds(summary.viaIds || [], last.commit.diff.createdViaIds || [])
        || evidence.beforePhysicalHash !== physicalHash(evidence.beforeBoard)
        || evidence.afterPhysicalHash !== physicalHash(evidence.afterBoard)
        || evidence.beforeHash !== geometryHash(evidence.beforeBoard) || evidence.afterHash !== geometryHash(evidence.afterBoard)
        || nativeHash(evidence.afterBoard) !== nativeHash(last.image.board)
        || nativeHash(currentBoard) !== nativeHash(last.image.board)) fail('最新补偿缺少完整且一致的原生整板恢复证据');
    terminalBoard = evidence.beforeBoard; compensatedOperation = last.commit.operationId;
  }
  const steps = prepared.map((entry, index) => {
    const { commit, image } = entry, after = prepared[index + 1]?.image.board || terminalBoard;
    const lineIds = commit.diff.createdLineIds || [], viaIds = commit.diff.createdViaIds || [];
    if (!lineIds.length && !viaIds.length || new Set([...lineIds, ...viaIds]).size !== lineIds.length + viaIds.length)
      fail('纯新增归属 ID 为空或重复');
    const delta = verifyCopperDelta(image.board, after, image.request);
    if (!delta.ok || !delta.undoSafe || !sameIds(delta.createdLineIds, lineIds) || !sameIds(delta.createdViaIds, viaIds)
        || physicalHash(after) !== commit.afterPhysicalHash
        || physicalHash(remove(after, lineIds, viaIds)) !== physicalHash(image.board))
      fail('历史增量不完整、对象已变化或物理哈希链断裂', { operationId: commit.operationId });
    const addedLines = after.lines.filter(line => lineIds.includes(line.id)), addedVias = after.vias.filter(via => viaIds.includes(via.id));
    if ([...addedLines, ...addedVias].some(object => object.locked === true)) fail('历史新增对象被锁定');
    if (commit.operationId !== compensatedOperation) {
      if (!lineIds.every(id => unlocked?.lineIds?.includes(id)) || !viaIds.every(id => unlocked?.viaIds?.includes(id)))
        fail('缺少当前原生对象未锁定证明');
    }
    return { ...entry, after, lineIds, viaIds, addedLines, addedVias };
  });
  let projected = { ...steps[0].image.board, nativeHoleRules: currentBoard.nativeHoleRules };
  const replayed = [];
  for (const step of steps.slice(1)) {
    if (step.commit.operationId === compensatedOperation) continue;
    if (touchesRemovedCopper(step, steps[0])) fail('后续铜箔几何接入目标，独立性不能确证', { operationId: step.commit.operationId });
    const checked = replayGuard(projected, step.image.request, step.addedLines, step.addedVias, rules);
    const delta = verifyCopperDelta(projected, checked.board, step.image.request);
    if (!delta.ok || !delta.undoSafe) fail('后续实际新增对象无法在投影板证明');
    projected = checked.board;
    replayed.push({ operationId: step.commit.operationId, action: step.commit.action, checks: checked.checks });
  }
  const target = steps[0], expectedBoard = remove(currentBoard, target.lineIds, target.viaIds);
  if (nativeHash(projected) !== nativeHash(expectedBoard)) fail('重放投影不等于当前整板减去目标，禁止派发');
  return { schema: PRESERVED_UNDO_CONTRACT, targetId, lineIds: target.lineIds, viaIds: target.viaIds,
    beforePhysicalHash: physicalHash(currentBoard), expectedPhysicalHash: nativeHash(expectedBoard),
    expectedBoard, replayed, compensatedOperation };
}
