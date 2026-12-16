import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  TASK_SCHEMA, ACTION_SCHEMA, ERROR_CODES, ProtocolError, actionRequestHash,
} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {
  taskDirs, ensureTaskDirs, writeState, readState, requireState, assertWritable, assertRevision,
  appendOperation, readOperations, findOperation, checkIdempotency, geometryHash, writeJson,
} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {
  verifyOutcome, classifyWriteOutcome, operationRecords, latestOperation,
} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';

/* ── 测试任务目录（固定在 runtime/interactive 下，测试后清理） ──── */

const TASK = 'test-state-' + process.pid;
const clean = () => {
  const d = taskDirs(TASK);
  if (fs.existsSync(d.base)) fs.rmSync(d.base, { recursive: true, force: true });
};
clean();
process.on('exit', clean);

const initState = (over = {}) => ({
  revision: 0, status: 'READY', attemptId: 'attempt-0001',
  geometryHash: null, counts: { actions: 0, accepted: 0, rejected: 0, deduplicated: 0 },
  ...over,
});

const action = (over = {}) => ({
  schema: ACTION_SCHEMA, taskId: TASK, attemptId: 'attempt-0001',
  operationId: 'op-000001', observedRevision: 0,
  action: 'move_component', target: { ref: 'R1' },
  parameters: { x: 100, y: 200, unit: 'mil' }, ...over,
});

function atomicWriteFixture(t, platform = 'win32') {
  const d = ensureTaskDirs(TASK), file = path.join(d.base, 'atomic-' + t.name.replace(/[^a-z0-9]/gi, '-') + '.json');
  const original = JSON.stringify({ revision: 1 }), next = { revision: 2 };
  fs.writeFileSync(file, original);
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  const sleeps = [];
  t.mock.method(Atomics, 'wait', (_array, _index, _value, timeout) => { sleeps.push(timeout); return 'timed-out'; });
  return { file, original, next, sleeps, tmp: file + '.tmp-' + process.pid };
}

test('writeJson retries transient Windows rename errors without removing the old destination', t => {
  const f = atomicWriteFixture(t), rename = fs.renameSync, codes = ['EPERM', 'EACCES', 'EBUSY'];
  let calls = 0;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
    assert.deepEqual(JSON.parse(fs.readFileSync(source, 'utf8')), f.next);
    const code = codes[calls++];
    if (code) throw Object.assign(new Error(code), { code });
    return rename(source, destination);
  });
  assert.equal(writeJson(f.file, f.next), f.file);
  assert.equal(calls, 4);
  assert.deepEqual(f.sleeps, [10, 20, 40]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')), f.next);
  assert.equal(fs.existsSync(f.tmp), false);
});

test('writeJson bounds permanent Windows rename failures and preserves the destination', t => {
  const f = atomicWriteFixture(t), error = Object.assign(new Error('held open'), { code: 'EPERM' });
  let calls = 0;
  t.mock.method(fs, 'renameSync', () => { calls++; throw error; });
  assert.throws(() => writeJson(f.file, f.next), actual => actual === error);
  assert.equal(calls, 6);
  assert.deepEqual(f.sleeps, [10, 20, 40, 80, 160]);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.tmp, 'utf8')), f.next);
});

test('writeJson does not retry unrelated rename errors', t => {
  const f = atomicWriteFixture(t), error = Object.assign(new Error('I/O failed'), { code: 'EIO' });
  let calls = 0;
  t.mock.method(fs, 'renameSync', () => { calls++; throw error; });
  assert.throws(() => writeJson(f.file, f.next), actual => actual === error);
  assert.equal(calls, 1); assert.deepEqual(f.sleeps, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
});

test('writeJson does not retry Windows sharing codes on other platforms', t => {
  const f = atomicWriteFixture(t, 'linux'), error = Object.assign(new Error('permission denied'), { code: 'EPERM' });
  let calls = 0;
  t.mock.method(fs, 'renameSync', () => { calls++; throw error; });
  assert.throws(() => writeJson(f.file, f.next), actual => actual === error);
  assert.equal(calls, 1); assert.deepEqual(f.sleeps, []);
  assert.equal(fs.readFileSync(f.file, 'utf8'), f.original);
});

/* ── 状态 ─────────────────────────────────────────────────────── */

test('状态：未写入时 requireState 明确报错，不伪造默认状态', () => {
  const other = 'test-missing-' + process.pid;
  assert.throws(() => requireState(other), /prepare/);
});

test('状态：写入后可读回，含 revision 与状态', () => {
  ensureTaskDirs(TASK);
  writeState(TASK, initState());
  const s = requireState(TASK);
  assert.equal(s.revision, 0);
  assert.equal(s.status, 'READY');
  assert.ok(s.updatedAt);
});

test('状态：只允许 READY/ACTIVE/PARTIAL_SAVED 接受写动作', () => {
  assert.doesNotThrow(() => assertWritable(TASK, initState({ status: 'READY' })));
  assert.doesNotThrow(() => assertWritable(TASK, initState({ status: 'ACTIVE' })));
  assert.doesNotThrow(() => assertWritable(TASK, initState({ status: 'PARTIAL_SAVED' })));
  for (const status of ['ANALYZED', 'RECOVERY_REQUIRED', 'FAILED', 'PCB_VERIFIED']) {
    assert.throws(() => assertWritable(TASK, initState({ status })), /不接受写动作/, status);
  }
});

test('状态：RECOVERY_REQUIRED 的下一步必须是 reconcile，不是改请求', () => {
  /* 用 fix-request 会引导模型去改参数，而实际应该先对账确认工程状态 */
  let err = null;
  try { assertWritable(TASK, initState({ status: 'RECOVERY_REQUIRED' })); } catch (e) { err = e; }
  assert.ok(err instanceof ProtocolError);
  assert.equal(err.code, ERROR_CODES.STATE_NOT_WRITABLE);
  assert.equal(err.nextStep, 'reconcile');
  assert.deepEqual(err.detail.allowedStates, ['READY', 'ACTIVE', 'PARTIAL_SAVED']);
  /* 其它不可写状态仍走协议错误（改请求或停手），不要一律报 reconcile */
  let err2 = null;
  try { assertWritable(TASK, initState({ status: 'PCB_VERIFIED' })); } catch (e) { err2 = e; }
  assert.equal(err2.code, ERROR_CODES.PROTOCOL_INVALID);
});

test('revision：过期观察版本被拒，并说明当前版本', () => {
  const s = initState({ revision: 5 });
  assert.doesNotThrow(() => assertRevision(s, 5));
  let err = null;
  try { assertRevision(s, 4); } catch (e) { err = e; }
  assert.ok(err instanceof ProtocolError);
  assert.equal(err.code, ERROR_CODES.STALE_STATE);
  assert.equal(err.detail.currentRevision, 5);
  assert.equal(err.nextStep, 'observe');
});

/* ── 幂等三态 ─────────────────────────────────────────────────── */

test('幂等：无记录时返回 null（正常执行）', () => {
  assert.equal(checkIdempotency(TASK, action({ operationId: 'op-fresh' })), null);
});

test('幂等：已 commit 的同参请求 → deduplicated（不重复创建）', () => {
  const req = action({ operationId: 'op-done' });
  appendOperation(TASK, {
    kind: 'commit', at: new Date().toISOString(), operationId: 'op-done',
    requestHash: actionRequestHash(req), action: 'move_component', committedRevision: 1,
  });
  const r = checkIdempotency(TASK, req);
  assert.equal(r.deduplicated, true);
  assert.equal(r.prior.committedRevision, 1);
});

test('幂等：同 operationId 换参数 → OPERATION_CONFLICT', () => {
  const req = action({ operationId: 'op-done', parameters: { x: 999, y: 999, unit: 'mil' } });
  assert.throws(() => checkIdempotency(TASK, req), (e) => e.code === ERROR_CODES.OPERATION_CONFLICT);
});

test('幂等：只有 prepare 没有终态 → WRITE_UNCERTAIN（先对账，不许重发）', () => {
  const req = action({ operationId: 'op-dangling' });
  appendOperation(TASK, {
    kind: 'prepare', at: new Date().toISOString(), operationId: 'op-dangling',
    requestHash: actionRequestHash(req), action: 'move_component',
  });
  assert.throws(() => checkIdempotency(TASK, req), (e) => e.code === ERROR_CODES.WRITE_UNCERTAIN);
});

test('幂等：reject 终态 + 同 hash → 允许重试（上次未确认写入）', () => {
  const req = action({ operationId: 'op-retry' });
  appendOperation(TASK, {
    kind: 'prepare', at: new Date().toISOString(), operationId: 'op-retry',
    requestHash: actionRequestHash(req), action: 'move_component',
  });
  appendOperation(TASK, {
    kind: 'reject', at: new Date().toISOString(), operationId: 'op-retry',
    requestHash: actionRequestHash(req), action: 'move_component', code: ERROR_CODES.STALE_STATE,
  });
  const r = checkIdempotency(TASK, req);
  assert.equal(r.retry, true);
  assert.equal(r.deduplicated, undefined);
});

test('操作日志：追加式、可筛选、latestOperation 取最后一条', () => {
  const ops = readOperations(TASK);
  assert.ok(ops.some((o) => o.operationId === 'op-done'));
  const recs = operationRecords(TASK, 'op-retry');
  assert.equal(recs.length, 2);
  assert.equal(latestOperation(TASK, 'op-retry').kind, 'reject');
});

/* ── 几何哈希 ─────────────────────────────────────────────────── */

test('几何哈希：位置/朝向/面别/铜箔计数/板框变化都能体现', () => {
  const base = {
    outline: { bbox: { x0: 0, y0: 0, x1: 100, y1: 100 } },
    counts: { components: 1, lines: 0, vias: 0, pours: 0 }, copperLayers: 2,
    components: [{ ref: 'R1', x: 10, y: 10, rotationDeg: 0, layerId: 1 }],
  };
  const h0 = geometryHash(base);
  assert.equal(geometryHash(structuredClone(base)), h0, '同样的事实必须给出同样的哈希');
  const moved = structuredClone(base);
  moved.components[0].x = 20;
  assert.notEqual(geometryHash(moved), h0);
  const rotated = structuredClone(base);
  rotated.components[0].rotationDeg = 90;
  assert.notEqual(geometryHash(rotated), h0);
  const flipped = structuredClone(base);
  flipped.components[0].layerId = 2;
  assert.notEqual(geometryHash(flipped), h0);
  const coppered = structuredClone(base);
  coppered.counts.lines = 1;
  assert.notEqual(geometryHash(coppered), h0);
});

test('几何哈希：铜箔内容与数量都计入（只比数量会漏掉替换）', () => {
  /* EDA 侧返回的是对象数组，没有 counts 字段。早期实现按 board.counts?.lines 取值，
     导致铜箔变化完全不影响哈希，让「读回是否真的变了」永远为假。 */
  const base = {
    outline: { bbox: { x0: 0, y0: 0, x1: 100, y1: 100 } },
    copperLayers: 2,
    components: [{ ref: 'R1', x: 10, y: 10, rotationDeg: 0, layerId: 1 }],
    lines: [], vias: [], pours: [],
  };
  const hEmpty = geometryHash(base);

  const oneLine = structuredClone(base);
  oneLine.lines = [{ net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 50, y2: 0, widthMil: 8 }];
  assert.notEqual(geometryHash(oneLine), hEmpty, '加一段导线必须改变哈希');

  const twoLines = structuredClone(oneLine);
  twoLines.lines.push({ net: 'N1', layerId: 1, x1: 50, y1: 0, x2: 100, y2: 0, widthMil: 8 });
  assert.notEqual(geometryHash(twoLines), geometryHash(oneLine), '再加一段也必须改变哈希');

  /* 数量相同但几何不同（替换）也要区分 */
  const replaced = structuredClone(oneLine);
  replaced.lines = [{ net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 50, y2: 40, widthMil: 8 }];
  assert.notEqual(geometryHash(replaced), geometryHash(oneLine), '同数量不同几何必须区分');

  const viaAdded = structuredClone(oneLine);
  viaAdded.vias = [{ net: 'N1', x: 50, y: 0, diameterMil: 24 }];
  assert.notEqual(geometryHash(viaAdded), geometryHash(oneLine), '加过孔必须改变哈希');
});

test('几何哈希：同时支持 counts 字段与数组两种输入', () => {
  const withArrays = {
    components: [{ ref: 'R1', x: 1, y: 1, rotationDeg: 0, layerId: 1 }],
    lines: [{ net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 1, y2: 0, widthMil: 8 }],
    vias: [], outline: null,
  };
  const h = geometryHash(withArrays);
  assert.equal(typeof h, 'string');
  assert.equal(h.length, 64);
  /* 只有计数、没有明细的输入也不会崩 */
  const countsOnly = { components: [{ ref: 'R1', x: 1, y: 1, rotationDeg: 0, layerId: 1 }], counts: { lines: 1, vias: 0, pours: 0 }, outline: null };
  assert.equal(typeof geometryHash(countsOnly), 'string');
});

test('几何哈希：键序无关（对象字段顺序不影响结果）', () => {
  const a = { components: [{ ref: 'R1', x: 1, y: 2, rotationDeg: 0, layerId: 1 }], counts: { lines: 0 }, outline: null };
  const b = { outline: null, counts: { lines: 0 }, components: [{ layerId: 1, rotationDeg: 0, y: 2, x: 1, ref: 'R1' }] };
  assert.equal(geometryHash(a), geometryHash(b));
});

/* ── 写后读回判定 ─────────────────────────────────────────────── */

const board = (comps, lines = [], vias = []) => ({
  components: comps, lines, vias,
  outline: { bbox: { x0: 0, y0: 0, x1: 1000, y1: 800 } },
});

test('读回：器件位置与请求一致 → 通过', () => {
  const before = board([{ componentId: 'c1', ref: 'R1', x: 100, y: 100, rotationDeg: 0, layerId: 1 }]);
  const after = board([{ componentId: 'c1', ref: 'R1', x: 300, y: 400, rotationDeg: 0, layerId: 1 }]);
  const req = action({ parameters: { x: 300, y: 400, unit: 'mil' } });
  const v = verifyOutcome(before, after, req, { delta: { components: 0, lines: 0, vias: 0 } }, {});
  assert.equal(v.ok, true);
  assert.deepEqual(v.diff.position.after, { x: 300, y: 400 });
});

test('读回：器件位置不符 → 不通过且要求对账', () => {
  const before = board([{ componentId: 'c1', ref: 'R1', x: 100, y: 100, rotationDeg: 0, layerId: 1 }]);
  const after = board([{ componentId: 'c1', ref: 'R1', x: 200, y: 400, rotationDeg: 0, layerId: 1 }]);
  const req = action({ parameters: { x: 300, y: 400, unit: 'mil' } });
  const v = verifyOutcome(before, after, req, {}, {});
  assert.equal(v.ok, false);
  assert.equal(v.reconcile, true);
  assert.match(v.message, /读回.*与预期不符/);
});

test('读回：旋转/面别不符 → 拒绝并要求对账，不能丢弃可能已写入的动作', () => {
  const before = board([{ componentId: 'c1', ref: 'R1', x: 100, y: 100, rotationDeg: 0, layerId: 1 }]);
  const after = board([{ componentId: 'c1', ref: 'R1', x: 300, y: 400, rotationDeg: 45, layerId: 1 }]);
  const req = action({ parameters: { x: 300, y: 400, rotationDeg: 90, unit: 'mil' } });
  const v = verifyOutcome(before, after, req, {}, {});
  assert.equal(v.ok, false);
  assert.equal(v.reconcile, true);
});

test('读回：导线原样存在 → 通过', () => {
  const b1 = board([], []);
  const b2 = board([], [{ id: 'l1', net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 300, y2: 100, widthMil: 8 }]);
  const req = action({
    action: 'create_segment', target: undefined,
    parameters: { net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 300, y2: 100, widthMil: 8, unit: 'mil' },
  });
  const v = verifyOutcome(b1, b2, req, { delta: { lines: 1 } }, {});
  assert.equal(v.ok, true);
  assert.equal(v.diff.foundInReadback, true);
});

test('读回：反向端点也算同一段（EDA 可能改变端点顺序）', () => {
  const b1 = board([], []);
  const b2 = board([], [{ id: 'l1', net: 'N1', layerId: 1, x1: 300, y1: 100, x2: 100, y2: 100, widthMil: 8 }]);
  const req = action({
    action: 'create_segment', target: undefined,
    parameters: { net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 300, y2: 100, widthMil: 8, unit: 'mil' },
  });
  assert.equal(verifyOutcome(b1, b2, req, {}, {}).ok, true);
});

test('读回：原生合并成更长导线时，覆盖关系被认作成功并标注 mergedByNative', () => {
  const b1 = board([], [
    {id:'left',net:'N1',layerId:1,x1:50,y1:100,x2:100,y2:100,widthMil:8},
    {id:'right',net:'N1',layerId:1,x1:300,y1:100,x2:600,y2:100,widthMil:8},
  ]);
  const b2 = board([], [{ id: 'l1', net: 'N1', layerId: 1, x1: 50, y1: 100, x2: 600, y2: 100, widthMil: 8 }]);
  const req = action({
    action: 'create_segment', target: undefined,
    parameters: { net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 300, y2: 100, widthMil: 8, unit: 'mil' },
  });
  const v = verifyOutcome(b1, b2, req, {}, {});
  assert.equal(v.ok, true);
  assert.equal(v.diff.mergedByNative, true);
  assert.equal(v.diff.undoSafe, false);
});

test('读回：导线既不存在也没被覆盖 → 不通过且要求对账', () => {
  const b1 = board([], []);
  const b2 = board([], [{ id: 'l1', net: 'OTHER', layerId: 1, x1: 100, y1: 900, x2: 300, y2: 900, widthMil: 8 }]);
  const req = action({
    action: 'create_segment', target: undefined,
    parameters: { net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 300, y2: 100, widthMil: 8, unit: 'mil' },
  });
  const v = verifyOutcome(b1, b2, req, {}, {});
  assert.equal(v.ok, false);
  assert.equal(v.reconcile, true);
});

test('读回：connect_path 部分成功 → 明确报缺几段几孔', () => {
  const b1 = board([], []);
  const b2 = board([], [{ id: 'l1', net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 200, y2: 100, widthMil: 8 }]);
  const req = action({
    action: 'connect_path', target: undefined,
    parameters: {
      net: 'N1', widthMil: 8, unit: 'mil',
      segments: [
        { net: 'N1', layerId: 1, x1: 100, y1: 100, x2: 200, y2: 100, widthMil: 8 },
        { net: 'N1', layerId: 1, x1: 200, y1: 100, x2: 200, y2: 400, widthMil: 8 },
      ],
    },
  });
  const v = verifyOutcome(b1, b2, req, {}, {});
  assert.equal(v.ok, false);
  assert.equal(v.diff.segments.found, 1);
  assert.equal(v.diff.segments.requested, 2);
  assert.match(v.message, /缺 1\/2 段/);
});

/* ── 状态迁移校验 ─────────────────────────────────────────────── */

test('状态迁移：禁止把失败/终态直接改成可写状态', async () => {
  const { validateStateTransition } = await import('../../02-pcb-generator/assets/runtime/interactive/task.mjs');
  /* 正常路径必须放行 */
  for (const [from, to] of [
    ['ANALYZED', 'READY'], ['ANALYZED', 'AWAITING_APPROVAL'], ['AWAITING_APPROVAL', 'READY'],
    ['READY', 'ACTIVE'], ['ACTIVE', 'ACTIVE'], ['READY', 'PARTIAL_SAVED'], ['ACTIVE', 'PARTIAL_SAVED'],
    ['ACTIVE', 'RECOVERY_REQUIRED'], ['RECOVERY_REQUIRED', 'READY'], ['PARTIAL_SAVED', 'ACTIVE'],
    ['FAILED', 'READY'], ['PCB_VERIFIED', 'READY'],
  ]) {
    assert.equal(validateStateTransition(from, to), to, from + '→' + to + ' 应允许');
  }
  /* 关键禁止项：终态不能原地复活成可写状态 */
  assert.throws(() => validateStateTransition('PCB_VERIFIED', 'ACTIVE'), /不允许的状态迁移/);
  assert.throws(() => validateStateTransition('LAYOUT_VERIFIED', 'ACTIVE'), /不允许的状态迁移/);
  assert.throws(() => validateStateTransition('GENERATION_VERIFIED', 'ACTIVE'), /不允许的状态迁移/);
  assert.throws(() => validateStateTransition('FAILED', 'ACTIVE'), /不允许的状态迁移/);
  /* 对账后允许保存部分工程，但不允许直接跳到终态验收 */
  assert.doesNotThrow(() => validateStateTransition('RECOVERY_REQUIRED', 'PARTIAL_SAVED'));
  assert.throws(() => validateStateTransition('RECOVERY_REQUIRED', 'PCB_VERIFIED'), /不允许的状态迁移/);
  assert.throws(() => validateStateTransition('ACTIVE', 'PCB_VERIFIED'), /不允许的状态迁移/,
    '整板验收只能经 FINALIZING 进入，不能从一个普通动作直接跳到 PCB_VERIFIED');
  /* 用户撤回批准：任何已就绪状态都要能退回 AWAITING_APPROVAL，否则 approve --decision 会崩 */
  for (const from of ['READY', 'ACTIVE', 'PARTIAL_SAVED', 'RECOVERY_REQUIRED']) {
    assert.doesNotThrow(() => validateStateTransition(from, 'AWAITING_APPROVAL'),
      from + ' → AWAITING_APPROVAL（撤回批准）必须允许');
  }
  /* 未知状态直接拒绝 */
  assert.throws(() => validateStateTransition('READY', 'MADE_UP'), /未知任务状态/);
});

test('状态迁移：写盘入口统一校验（不给绕过留口子）', () => {
  const T2 = 'test-transition-' + process.pid;
  const d2 = taskDirs(T2);
  try {
    writeState(T2, { ...initState({ status: 'ANALYZED' }) });
    /* 合法迁移写得进去 */
    writeState(T2, { ...initState({ status: 'READY' }) });
    assert.equal(readState(T2).status, 'READY');
    /* 非法迁移被写盘入口挡住，且旧状态没被改坏 */
    assert.throws(() => writeState(T2, { ...initState({ status: 'PCB_VERIFIED' }) }), /不允许的状态迁移/);
    writeState(T2, { ...initState({ status: 'READY', revision: 3 }) });
    assert.throws(() => writeState(T2, { ...initState({ status: 'PCB_VERIFIED' }) }), /不允许的状态迁移/);
    const cur = readState(T2);
    assert.equal(cur.status, 'READY');
    assert.equal(cur.revision, 3, '被拒绝的写不能改动已有状态');
  } finally {
    if (fs.existsSync(d2.base)) fs.rmSync(d2.base, { recursive: true, force: true });
  }
});

/* ── 无进展诊断（必须持久化） ─────────────────────────────────── */

test('无进展诊断：计数写进 state 而不是模块内存（每个命令都是独立进程）', async () => {
  const { NO_PROGRESS_THRESHOLD, noProgressHint } = await import('../../02-pcb-generator/assets/runtime/interactive/executor.mjs');
  assert.ok(Number.isInteger(NO_PROGRESS_THRESHOLD) && NO_PROGRESS_THRESHOLD >= 2,
    '阈值必须是明确的正整数，不能是未验证的魔法数');

  /* 未达阈值：不提示 */
  assert.equal(noProgressHint({ progress: { consecutiveRejects: 1 } }), null);
  /* 无 progress 字段（旧任务）：也不提示，不崩 */
  assert.equal(noProgressHint({}), null);
  assert.equal(noProgressHint(null), null);
  /* 达阈值：给出可执行提示 */
  const hint = noProgressHint({
    progress: { consecutiveRejects: NO_PROGRESS_THRESHOLD, lastRejectCode: 'CONSTRAINT_VIOLATION' },
  });
  assert.ok(hint);
  assert.equal(hint.rule, 'NO_PROGRESS');
  assert.equal(hint.consecutiveRejects, NO_PROGRESS_THRESHOLD);
  assert.match(hint.message, /换候选|reconcile|观察/);
});

/* ── 对账分类 ─────────────────────────────────────────────────── */

test('对账分类：未变化 → NOT_EXECUTED', () => {
  const prep = { beforeCounts: { components: 1, lines: 0, vias: 0 } };
  const after = board([{ componentId: 'c1', ref: 'R1', x: 1, y: 1 }], []);
  const r = classifyWriteOutcome(prep, after, { action: 'create_segment', parameters: {} });
  assert.equal(r.changed, false);
  assert.equal(r.verdict, 'NOT_EXECUTED');
});

test('对账分类：变化量与预期一致 → FULLY_EXECUTED', () => {
  const prep = { beforeCounts: { components: 1, lines: 0, vias: 0 } };
  const after = board([{ componentId: 'c1', ref: 'R1', x: 1, y: 1 }],
    [{ id: 'l1', net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 10, y2: 0, widthMil: 8 }]);
  const r = classifyWriteOutcome(prep, after, { action: 'create_segment', parameters: {} });
  assert.equal(r.verdict, 'FULLY_EXECUTED');
});

test('对账分类：数量对不上 → PARTIAL_OR_MERGED（不能算成功）', () => {
  const prep = { beforeCounts: { components: 1, lines: 2, vias: 0 } };
  const after = board([{ componentId: 'c1', ref: 'R1', x: 1, y: 1 }],
    [{ id: 'l1', net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 10, y2: 0, widthMil: 8 }]);
  const r = classifyWriteOutcome(prep, after, {
    action: 'connect_path', parameters: { segments: [1, 2], vias: [] },
  });
  assert.equal(r.verdict, 'PARTIAL_OR_MERGED');
});

test('对账分类：没有 prepare 记录 → UNKNOWN', () => {
  const after = board([], []);
  assert.equal(classifyWriteOutcome(null, after, {}).verdict, 'UNKNOWN');
});
