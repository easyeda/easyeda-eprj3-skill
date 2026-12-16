/* rejection-matrix.mjs —— 系统性验证「每条拒绝路径都给出正确的 code + nextStep」。
 *
 * 为什么需要：弱模型处理失败的方式取决于 nextStep。如果错误码笼统、nextStep 给错方向，
 * 模型就会反复改请求、重发写命令，而正确动作可能是「先对账」或「直接停手」。
 * 这个脚本把所有可触发的拒绝路径跑一遍，逐条核对 (code, nextStep) 组合。
 *
 * 只读 + 临时任务：不触碰交付任务，不改工程。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  ERROR_CODES, ERROR_NEXT_STEP, RECONCILE_REQUIRED,
  ProtocolError, validateActionRequest, validateObserveRequest,
} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {
  taskDirs, ensureTaskDirs, writeState, assertWritable, assertRevision,
  appendOperation, checkIdempotency,
} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { actionRequestHash } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const TASK = 'test-matrix-' + process.pid;
const clean = () => {
  const d = taskDirs(TASK);
  if (fs.existsSync(d.base)) fs.rmSync(d.base, { recursive: true, force: true });
};
clean();
process.on('exit', clean);

const rows = [];
function expectThrow(label, fn, wantedCode, wantedNext) {
  try {
    fn();
    rows.push({ label, ok: false, got: 'NO_THROW', wanted: wantedCode });
  } catch (e) {
    const code = e instanceof ProtocolError ? e.code : '(non-protocol)';
    const next = e instanceof ProtocolError ? e.nextStep : '(none)';
    const ok = code === wantedCode && (wantedNext === undefined || next === wantedNext);
    rows.push({ label, ok, got: code, gotNext: next, wanted: wantedCode, wantedNext });
  }
}

const base = () => ({
  revision: 0, status: 'READY', attemptId: 'attempt-0001',
  counts: { actions: 0, accepted: 0, rejected: 0, deduplicated: 0 },
});
const action = (over = {}) => ({
  schema: 'pcb-interactive-action/v1', taskId: TASK, attemptId: 'attempt-0001',
  operationId: 'op-000001', observedRevision: 0, action: 'move_component',
  target: { ref: 'R1' }, parameters: { x: 1, y: 2, unit: 'mil' }, ...over,
});

ensureTaskDirs(TASK);
writeState(TASK, base());

/* ① 协议层：参数注入与非法取值 → PROTOCOL_INVALID / fix-request */
expectThrow('parameters 塞入未知字段', () => validateActionRequest(action({
  parameters: { x: 1, y: 2, unit: 'mil', skipChecks: true },
})), ERROR_CODES.PROTOCOL_INVALID, 'fix-request');
expectThrow('单位不是 mil', () => validateActionRequest(action({
  parameters: { x: 1, y: 2, unit: 'mm' },
})), ERROR_CODES.PROTOCOL_INVALID, 'fix-request');
expectThrow('未实现的动作', () => validateActionRequest(action({
  action: 'place_module', target: undefined, parameters: { x: 1, y: 2, unit: 'mil' },
})), ERROR_CODES.PROTOCOL_INVALID, 'fix-request');
expectThrow('observerequest 未知字段', () => validateObserveRequest({ query: 'board', raw: 1 }),
  ERROR_CODES.PROTOCOL_INVALID, 'fix-request');

/* ② 状态不可写 → STATE_NOT_WRITABLE / reconcile */
expectThrow('RECOVERY_REQUIRED 不接受写动作',
  () => assertWritable(TASK, { ...base(), status: 'RECOVERY_REQUIRED' }),
  ERROR_CODES.STATE_NOT_WRITABLE, 'reconcile');
/* ③ 已验收状态不可写 → PROTOCOL_INVALID / fix-request */
expectThrow('PCB_VERIFIED 不接受写动作',
  () => assertWritable(TASK, { ...base(), status: 'PCB_VERIFIED' }),
  ERROR_CODES.PROTOCOL_INVALID, 'fix-request');

/* ④ 版本过期 → STALE_STATE / observe */
expectThrow('旧观测版本', () => assertRevision({ ...base(), revision: 5 }, 4),
  ERROR_CODES.STALE_STATE, 'observe');

/* ⑤ 幂等：同号异参 → OPERATION_CONFLICT */
const req = action({ operationId: 'op-conflict' });
appendOperation(TASK, {
  kind: 'commit', at: new Date().toISOString(), operationId: 'op-conflict',
  requestHash: actionRequestHash(req), action: 'move_component', committedRevision: 1,
});
expectThrow('同 operationId 换参数', () => checkIdempotency(TASK, action({
  operationId: 'op-conflict', parameters: { x: 9, y: 9, unit: 'mil' },
})), ERROR_CODES.OPERATION_CONFLICT, 'new-operation-id');
/* 同号同参 → 去重，不抛 */
const dedupResult = checkIdempotency(TASK, req);
if (!dedupResult || dedupResult.deduplicated !== true) {
  rows.push({ label: '同 operationId 同参数应去重', ok: false, got: JSON.stringify(dedupResult) });
} else {
  rows.push({ label: '同 operationId 同参数应去重', ok: true, got: 'DEDUPLICATED' });
}

/* ⑥ 悬空 prepare → WRITE_UNCERTAIN / reconcile，且必须在对账集合里 */
const dangling = action({ operationId: 'op-dangling' });
appendOperation(TASK, {
  kind: 'prepare', at: new Date().toISOString(), operationId: 'op-dangling',
  requestHash: actionRequestHash(dangling), action: 'move_component',
});
expectThrow('有 prepare 无终态', () => checkIdempotency(TASK, dangling),
  ERROR_CODES.WRITE_UNCERTAIN, 'reconcile');

/* ⑦ 每个错误码都必须有 nextStep，且「需先对账」的那几个不能给别的方向 */
for (const code of Object.values(ERROR_CODES)) {
  const next = ERROR_NEXT_STEP[code];
  rows.push({ label: '错误码 ' + code + ' 有 nextStep', ok: !!next, got: next });
}
for (const code of RECONCILE_REQUIRED) {
  const next = ERROR_NEXT_STEP[code];
  rows.push({
    label: code + ' 的 nextStep 必须是 reconcile',
    ok: next === 'reconcile', got: next, wanted: 'reconcile',
  });
}

/* 输出 */
const bad = rows.filter((r) => !r.ok);
for (const r of rows) {
  if (r.ok) continue;
  console.log('✗ ' + r.label + '  期望 ' + (r.wanted || '') + (r.wantedNext ? '/' + r.wantedNext : '')
    + '  实际 ' + r.got + (r.gotNext ? '/' + r.gotNext : ''));
}
console.log('');
console.log('拒绝路径矩阵: ' + rows.length + ' 项, 通过 ' + (rows.length - bad.length) + ', 失败 ' + bad.length);
process.exitCode = bad.length ? 1 : 0;
