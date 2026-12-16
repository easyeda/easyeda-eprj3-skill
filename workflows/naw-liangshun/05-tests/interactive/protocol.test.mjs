import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ACTIONS, COORD_SOURCES, ERROR_CODES, TASK_SCHEMA, ACTION_SCHEMA, OBSERVE_SCHEMA,
  ProtocolError, actionRequestHash, sha256, stableStringify,
  validateActionRequest, validateObserveRequest, validateSuggestRequest, validateTaskFile,
} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const task = (over = {}) => ({ schema: TASK_SCHEMA, taskId: 'demo-001', source: 'D:/in/board', ...over });
const act = (over = {}) => ({
  schema: ACTION_SCHEMA,
  taskId: 'demo-001',
  attemptId: 'attempt-0001',
  operationId: 'op-000001',
  observedRevision: 0,
  action: 'move_component',
  target: { ref: 'R1' },
  parameters: { x: 1000, y: 2000, unit: 'mil' },
  ...over,
});

test('local repair permits only explicit via selection and replacement arrays',()=>{
  const request=act({action:'ripup_local',target:{},parameters:{net:'S',lineIds:['line'],viaIds:['via'],
    vias:[{x:100,y:100,diameterMil:24,holeMil:12}],x0:0,y0:0,x1:200,y1:200,
    segments:[{layerId:1,x1:100,y1:100,x2:200,y2:100}],widthMil:10,unit:'mil'}});
  assert.doesNotThrow(()=>validateActionRequest(request));
  for(const key of ['viaIds','vias'])assert.throws(()=>validateActionRequest({...request,parameters:{...request.parameters,[key]:'bad'}}));
});

test('任务校验：接受合法任务，拒绝未知字段', () => {
  assert.doesNotThrow(() => validateTaskFile(task()));
  assert.throws(() => validateTaskFile(task({ evil: 'rm -rf /' })), /未知字段/);
  assert.throws(() => validateTaskFile(task({ schema: 'pcb-workflow-task/v1' })), /需要 schema/);
  assert.throws(() => validateTaskFile(task({ taskId: 'Bad Name' })), /taskId/);
});

test('任务校验：mode 只接受 interactive，layers 只接受 auto/2/4', () => {
  assert.doesNotThrow(() => validateTaskFile(task({ mode: 'interactive', layers: 4 })));
  assert.throws(() => validateTaskFile(task({ mode: 'route' })), /mode/);
  assert.throws(() => validateTaskFile(task({ layers: 6 })), /layers/);
});

test('动作校验：合法 move_component 通过', () => {
  assert.doesNotThrow(() => validateActionRequest(act()));
});

test('动作校验：parameters 白名单挡住任意参数注入', () => {
  assert.throws(() => validateActionRequest(act({ parameters: { x: 1, y: 2, unit: 'mil', skipChecks: true } })),
    /不接受字段/);
  assert.throws(() => validateActionRequest(act({ parameters: { x: 1, y: 2, unit: 'mil', code: 'process.exit()' } })),
    /不接受字段/);
});

test('动作校验：target 白名单与必需项', () => {
  assert.throws(() => validateActionRequest(act({ target: { ref: 'R1', uuid: 'x' } })), /不接受字段/);
  assert.throws(() => validateActionRequest(act({ target: undefined })), /需要 target/);
});

test('动作校验：单位必须显式声明 mil，角度与层号范围受控', () => {
  assert.throws(() => validateActionRequest(act({ parameters: { x: 1, y: 2 } })), /缺少必需参数: unit/);
  assert.throws(() => validateActionRequest(act({ parameters: { x: 1, y: 2, unit: 'mm' } })), /只接受 mil/);
  assert.throws(() => validateActionRequest(act({ parameters: { x: 1, y: 2, unit: 'mil', layerId: 15 } })),
    /只接受 1 \/ 2/);
});

test('动作校验：operationId / attemptId 格式与 observedRevision 必填', () => {
  assert.throws(() => validateActionRequest(act({ operationId: 'x' })), /operationId/);
  assert.throws(() => validateActionRequest(act({ attemptId: 'a1' })), /attemptId/);
  assert.throws(() => validateActionRequest(act({ observedRevision: undefined })), /observedRevision/);
  assert.throws(() => validateActionRequest(act({ observedRevision: -1 })), /observedRevision/);
});

test('动作校验：未实现的动作显式拒绝，不静默降级', () => {
  for (const name of ['place_module']) {
    assert.throws(() => validateActionRequest(act({ action: name, target: {}, parameters: { x: 1, y: 2, unit: 'mil' } })),
      /未实现/, name);
  }
});

test('动作校验：create_segment 需要一个有效线宽并受限', () => {
  const req = act({
    action: 'create_segment', target: undefined,
    parameters: { net: 'N1', layerId: 1, x1: 0, y1: 0, x2: 100, y2: 0, widthMil: 8, unit: 'mil' },
  });
  assert.doesNotThrow(() => validateActionRequest(req));
  assert.throws(() => validateActionRequest({ ...req, parameters: { ...req.parameters, widthMil: 0 } }), /不得小于/);
  assert.throws(() => validateActionRequest({ ...req, parameters: { ...req.parameters, layerId: 3 } }), /只接受/);
});

test('请求哈希只覆盖动作语义：revision 变化不影响幂等判定', () => {
  const a = act({ observedRevision: 0 });
  const b = act({ observedRevision: 7 });
  assert.equal(actionRequestHash(a), actionRequestHash(b));
  const c = act({ parameters: { x: 1001, y: 2000, unit: 'mil' } });
  assert.notEqual(actionRequestHash(a), actionRequestHash(c));
});

test('请求哈希对键序稳定', () => {
  assert.equal(stableStringify({ a: 1, b: { c: 2, d: 3 } }), stableStringify({ b: { d: 3, c: 2 }, a: 1 }));
  assert.equal(sha256('x'), sha256('x'));
});

test('观察请求：query 取值与必需参数', () => {
  assert.doesNotThrow(() => validateObserveRequest({ schema: OBSERVE_SCHEMA, query: 'board' }));
  assert.doesNotThrow(() => validateObserveRequest({ query: 'component', ref: 'R1' }));
  assert.throws(() => validateObserveRequest({ query: 'component' }), /componentId 或 ref/);
  assert.throws(() => validateObserveRequest({ query: 'net' }), /需要 net/);
  assert.throws(() => validateObserveRequest({ query: 'region', region: { x0: 0, y0: 0, x1: 10 } }), /region\./);
  assert.throws(() => validateObserveRequest({ query: 'region', region: { x0: 0, y0: 0, x1: 10, y1: -5 } }), /x1>x0/);
  assert.throws(() => validateObserveRequest({ query: 'board', limit: 9999 }), /limit/);
  assert.throws(() => validateObserveRequest({ query: 'board', raw: true }), /未知字段/);
});

test('observation offset supports only component-list pages and rejects invalid ranges', () => {
  for (const query of ['board', 'components']) {
    assert.doesNotThrow(() => validateObserveRequest({ query, limit: 1, offset: 0 }));
    assert.doesNotThrow(() => validateObserveRequest({ query, limit: 500, offset: 1000 }));
    for (const offset of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null])
      assert.throws(() => validateObserveRequest({ query, offset }), /offset/);
  }
  for (const request of [{ query: 'component', ref: 'R1' }, { query: 'net', net: 'GND' }, { query: 'region', region: { x0: 0, y0: 0, x1: 10, y1: 10 } }])
    assert.throws(() => validateObserveRequest({ ...request, offset: 0 }), /offset/);
});

test('compact CLI preserves the full structured result and error exit code', () => {
  const cli = fileURLToPath(new URL('../../pcb-agent.mjs', import.meta.url));
  const invoke = (extra) => spawnSync(process.execPath, [cli, 'observe', '--target', 'pcb', ...extra], { encoding: 'utf8' });
  const pretty = invoke([]), compact = invoke(['--compact']);
  assert.equal(pretty.status, 1, pretty.stderr);
  assert.equal(compact.status, 1, compact.stderr);
  assert.deepEqual(JSON.parse(compact.stdout), JSON.parse(pretty.stdout));
  assert.equal(compact.stdout.trim().split('\n').length, 1);
  assert.ok(compact.stdout.length < pretty.stdout.length);
  const invalid = spawnSync(process.execPath, [cli, 'observe', '--compact', 'yes'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(JSON.parse(invalid.stdout).error.message, /compact/);
});

test('建议请求：placement 与 path 的必需项', () => {
  assert.doesNotThrow(() => validateSuggestRequest({ kind: 'placement', ref: 'R1' }));
  assert.throws(() => validateSuggestRequest({ kind: 'placement' }), /componentId 或 ref/);
  assert.doesNotThrow(() => validateSuggestRequest({
    kind: 'path', net: 'N1', from: { x: 0, y: 0 }, to: { x: 100, y: 0 },
  }));
  assert.throws(() => validateSuggestRequest({ kind: 'path', net: 'N1', from: { x: 0, y: 0 } }), /to/);
  assert.throws(() => validateSuggestRequest({ kind: 'board' }), /kind/);
  assert.throws(() => validateSuggestRequest({ kind: 'path', net: 'N1', from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, count: 99 }), /count/);
});

test('建议请求：代码实际使用的 layerId/gridMil/rings 必须被白名单接受并校验', () => {
  /* 这三项在 cmdSuggest 里被读取；若白名单不允许，它们就是永远用不上的死参数。 */
  assert.doesNotThrow(() => validateSuggestRequest({
    kind: 'path', net: 'N1', from: { x: 0, y: 0 }, to: { x: 100, y: 0 }, layerId: 2,
  }));
  assert.doesNotThrow(() => validateSuggestRequest({
    kind: 'placement', ref: 'R1', gridMil: 100, rings: 3,
  }));
  /* 范围仍受控 */
  assert.throws(() => validateSuggestRequest({
    kind: 'path', net: 'N1', from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, layerId: 3,
  }), /layerId/);
  assert.throws(() => validateSuggestRequest({ kind: 'placement', ref: 'R1', gridMil: 0 }), /gridMil/);
  assert.throws(() => validateSuggestRequest({ kind: 'placement', ref: 'R1', gridMil: 9999 }), /gridMil/);
  assert.throws(() => validateSuggestRequest({ kind: 'placement', ref: 'R1', rings: 0 }), /rings/);
  assert.throws(() => validateSuggestRequest({ kind: 'placement', ref: 'R1', rings: 99 }), /rings/);
});

test('建议请求：两脚件可指定任意角度，但仅限单个器件的布局候选',()=>{
  assert.doesNotThrow(()=>validateSuggestRequest({kind:'placement',ref:'R1',orientations:[0,22.5,135,317.25]}));
  assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'R1',orientations:[45,405]}),/不能重复/);
  assert.throws(()=>validateSuggestRequest({kind:'path',net:'N1',from:{x:0,y:0},to:{x:10,y:0},orientations:[45]}),/仅供 placement/);
  assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'R1',orientations:[]}),/1\.\.24/);
  assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'R1',orientations:[Infinity]}),/有限角度/);
});
test('requireReachability 只用于带 probeTop 的 placement',()=>{
 assert.doesNotThrow(()=>validateSuggestRequest({kind:'placement',ref:'R1',probeTop:1,requireReachability:true}));
 assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'R1',requireReachability:true}),/probeTop/);
 assert.throws(()=>validateSuggestRequest({kind:'path',net:'N1',from:{x:0,y:0},to:{x:1,y:1},requireReachability:true}),/仅供 placement/);
 assert.throws(()=>validateSuggestRequest({kind:'placement',ref:'R1',probeTop:1,requireAllReachable:true}),/需要同时开启/);
 assert.doesNotThrow(()=>validateSuggestRequest({kind:'placement',ref:'R1',probeTop:1,requireReachability:true,requireAllReachable:true}));
});
test('错误码：每个码都有模型可直接执行的下一步', async () => {
  const { ERROR_NEXT_STEP, RECONCILE_REQUIRED } = await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  for (const code of Object.values(ERROR_CODES)) {
    assert.ok(ERROR_NEXT_STEP[code], '缺少 nextStep: ' + code);
  }
  for (const code of [ERROR_CODES.WRITE_UNCERTAIN, ERROR_CODES.READBACK_MISMATCH, ERROR_CODES.SESSION_LOST]) {
    assert.ok(RECONCILE_REQUIRED.has(code), code + ' 必须先对账');
  }
});

test('坐标来源：采用审阅布局与四类基础来源区分，仍可逐器件调整', async () => {
  const {MOVABLE_SOURCES}=await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  assert.equal(COORD_SOURCES.ADOPTED_LAYOUT,'adopted_reviewed_layout');
  assert.ok(MOVABLE_SOURCES.has(COORD_SOURCES.ADOPTED_LAYOUT));
});

test('坐标来源：四类互不相同，且只有非锁定来源可移动', async () => {
  const { MOVABLE_SOURCES, COORD_SOURCE_VALUES } = await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  assert.ok(COORD_SOURCE_VALUES.length >= 5);
  assert.ok(!MOVABLE_SOURCES.has(COORD_SOURCES.MECHANICAL_FIXED));
  assert.ok(!MOVABLE_SOURCES.has(COORD_SOURCES.USER_PREFERRED));
  assert.ok(MOVABLE_SOURCES.has(COORD_SOURCES.GENERATED_SEED));
  assert.ok(MOVABLE_SOURCES.has(COORD_SOURCES.AGENT_CHOICE));
});

test('协议错误对象带 code 与 nextStep', () => {
  const e = new ProtocolError(ERROR_CODES.STALE_STATE, '过期');
  assert.equal(e.code, ERROR_CODES.STALE_STATE);
  assert.equal(e.nextStep, 'observe');
});

test('动作定义自洽：已实现动作必有 target/parameters 定义', () => {
  for (const [name, def] of Object.entries(ACTIONS)) {
    if (def.implemented !== true) continue;
    assert.ok(Array.isArray(def.target), name + ' 缺 target');
    assert.ok(def.parameters && typeof def.parameters === 'object', name + ' 缺 parameters');
  }
});
