/**
 * protocol.mjs —— AI 交互式 PCB 工作流的协议层（M0）
 *
 * 责任边界：只做 schema 常量、参数白名单、字段校验与错误码；不读 EDA、不写工程、不做几何判断。
 * 为什么单独成层：协议是模型、执行器、验收器共用的契约。把它塞进执行器会导致
 * 「模型能改协议就等于能跳过检查」，而协议只该在 M0 冻结后由维护者改动。
 *
 * 单位纪律：所有坐标/长度一律 PCB mil，必须在请求里显式声明 unit:"mil"；
 * 角度为度（rotationDeg），层号为 EDA 原生层号（1=顶层, 2=底层, 15/16=内层）。
 */
import crypto from 'node:crypto';

/* ── schema 标识 ───────────────────────────────────────────────── */

export const TASK_SCHEMA = 'pcb-interactive-task/v1';
export const OBSERVE_SCHEMA = 'pcb-interactive-observe/v1';
export const SUGGEST_SCHEMA = 'pcb-interactive-suggest/v1';
export const ACTION_SCHEMA = 'pcb-interactive-action/v1';
export const RESULT_SCHEMA = 'pcb-interactive-result/v1';
export const APPROVAL_SCHEMA = 'pcb-interactive-approval/v1';

/* ── 失败分类（设计文档 4.5） ───────────────────────────────────── */

export const ERROR_CODES = Object.freeze({
  /** 观察版本过期：必须重新 observe 再提交 */
  STALE_STATE: 'STALE_STATE',
  /** 违反硬约束（碰撞、板边、线宽、净空、锁定对象等） */
  CONSTRAINT_VIOLATION: 'CONSTRAINT_VIOLATION',
  /** 几何/封装形态当前不支持，不得用包围盒冒充 */
  UNSUPPORTED_GEOMETRY: 'UNSUPPORTED_GEOMETRY',
  /** 预算耗尽（时间/动作数/搜索） */
  BUDGET_EXHAUSTED: 'BUDGET_EXHAUSTED',
  /** 连续无进展 */
  NO_PROGRESS: 'NO_PROGRESS',
  /** 写会话丢失（EDA 关闭、工程被切换） */
  SESSION_LOST: 'SESSION_LOST',
  /** 写入结果不确定：先对账，禁止盲目重发 */
  WRITE_UNCERTAIN: 'WRITE_UNCERTAIN',
  /** 写后读回与预期不符 */
  READBACK_MISMATCH: 'READBACK_MISMATCH',
  /** 需要人工/对账恢复后才能继续 */
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
  /** 同一 operationId 携带不同参数（幂等键冲突） */
  OPERATION_CONFLICT: 'OPERATION_CONFLICT',
  /** 协议/参数本身非法 */
  PROTOCOL_INVALID: 'PROTOCOL_INVALID',
  /** 目标对象不存在或身份不符 */
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  /** 任务当前状态不接受写动作（如 RECOVERY_REQUIRED）——下一步是对账，不是改请求 */
  STATE_NOT_WRITABLE: 'STATE_NOT_WRITABLE',
  /** 动作类型本轮未实现 */
  ACTION_UNSUPPORTED: 'ACTION_UNSUPPORTED',
});

/** 每个错误码对应的「下一步该做什么」，供较弱模型直接照做，不许自行猜测 */
export const ERROR_NEXT_STEP = Object.freeze({
  [ERROR_CODES.STALE_STATE]: 'observe',
  [ERROR_CODES.CONSTRAINT_VIOLATION]: 'suggest-or-adjust',
  [ERROR_CODES.UNSUPPORTED_GEOMETRY]: 'stop-and-report',
  [ERROR_CODES.BUDGET_EXHAUSTED]: 'save-and-report',
  [ERROR_CODES.NO_PROGRESS]: 'change-approach-or-stop',
  [ERROR_CODES.SESSION_LOST]: 'reconcile',
  [ERROR_CODES.WRITE_UNCERTAIN]: 'reconcile',
  [ERROR_CODES.READBACK_MISMATCH]: 'reconcile',
  /* 对账永远是可恢复情形的第一步：先确认工程真实状态，再决定 undo 还是 branch */
  [ERROR_CODES.RECOVERY_REQUIRED]: 'reconcile',
  [ERROR_CODES.OPERATION_CONFLICT]: 'new-operation-id',
  [ERROR_CODES.PROTOCOL_INVALID]: 'fix-request',
  [ERROR_CODES.TARGET_NOT_FOUND]: 'observe',
  [ERROR_CODES.STATE_NOT_WRITABLE]: 'reconcile',
  [ERROR_CODES.ACTION_UNSUPPORTED]: 'stop-and-report',
});

/** 需要先对账、绝对禁止自动重发的错误码 */
export const RECONCILE_REQUIRED = Object.freeze(new Set([
  ERROR_CODES.WRITE_UNCERTAIN,
  ERROR_CODES.READBACK_MISMATCH,
  ERROR_CODES.SESSION_LOST,
  ERROR_CODES.RECOVERY_REQUIRED,
]));

/* ── 任务状态机（设计文档 5.1） ─────────────────────────────────── */

export const TASK_STATES = Object.freeze([
  'ANALYZED',          // 已静态分析，未建副本
  'AWAITING_APPROVAL', // 方案已出，等用户确认预算
  'READY',             // 副本已建、PCB 已导入，可开始交互
  'ACTIVE',            // 有未保存的动作
  'PARTIAL_SAVED',     // 已保存未完成工程
  'RECOVERY_REQUIRED', // 需要人工对账
  'FINALIZING',        // 收尾中
  'FAILED',
  'LAYOUT_VERIFIED',
  'PCB_VERIFIED',
  'GENERATION_VERIFIED',
]);

/** 允许执行写动作的状态 */
export const WRITABLE_STATES = Object.freeze(new Set(['READY', 'ACTIVE', 'PARTIAL_SAVED']));

/** 坐标来源（设计文档 6.2 / UR-16）：不得把 normalize 补齐的初值冒充用户指定 */
export const COORD_SOURCES = Object.freeze({
  /** 机械锁定：安装孔、固定连接器等，算法与模型都不得移动 */
  MECHANICAL_FIXED: 'mechanical_fixed',
  /** 用户显式给定坐标 */
  USER_PREFERRED: 'user_preferred',
  /** 算法初值（normalize/autoPlace 自动补齐） */
  GENERATED_SEED: 'generated_seed',
  /** AI 本次选择或自定义 */
  AGENT_CHOICE: 'agent_choice',
  /** 来自已审查并采纳的纯布局；不是本轮新落位 */
  ADOPTED_LAYOUT: 'adopted_reviewed_layout',
});

export const COORD_SOURCE_VALUES = Object.freeze(Object.values(COORD_SOURCES));

/** 只有这两类来源允许被 move_component 移动 */
export const MOVABLE_SOURCES = Object.freeze(new Set([
  COORD_SOURCES.AGENT_CHOICE,
  COORD_SOURCES.GENERATED_SEED,
  COORD_SOURCES.ADOPTED_LAYOUT,
]));

/* ── 动作定义与参数白名单（设计文档 4.3） ────────────────────────── */

/**
 * 每个动作的 parameters 白名单：键 → { type, required, min, max, enum }
 * 白名单是硬边界：未列出的键一律 PROTOCOL_INVALID，模型不能塞 eval/reflection 参数。
 */
export const ACTIONS = Object.freeze({
  move_component: {
    implemented: true,
    target: ['componentId', 'ref'],
    parameters: {
      x: { type: 'number', required: true },
      y: { type: 'number', required: true },
      rotationDeg: { type: 'number', required: false },
      layerId: { type: 'number', required: false, enum: [1, 2] },
      designator: { type: 'object', required: false },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  place_component: {
    implemented: true,
    target: ['componentId', 'ref'],
    parameters: {
      x: { type: 'number', required: true },
      y: { type: 'number', required: true },
      rotationDeg: { type: 'number', required: false },
      layerId: { type: 'number', required: false, enum: [1, 2] },
      designator: { type: 'object', required: false },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  create_segment: {
    implemented: true,
    target: [],
    parameters: {
      net: { type: 'string', required: true },
      layerId: { type: 'number', required: true, enum: [1, 2, 15, 16] },
      x1: { type: 'number', required: true },
      y1: { type: 'number', required: true },
      x2: { type: 'number', required: true },
      y2: { type: 'number', required: true },
      widthMil: { type: 'number', required: true, min: 1, max: 400 },
      anchorMode: { type:'string', required:false, enum:['both','start','end'] },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  connect_path: {
    implemented: true,
    target: [],
    parameters: {
      net: { type: 'string', required: true },
      segments: { type: 'array', required: true },
      vias: { type: 'array', required: false },
      widthMil: { type: 'number', required: true, min: 1, max: 400 },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  create_via: {
    implemented: true,
    target: [],
    parameters: {
      net: { type: 'string', required: true },
      x: { type: 'number', required: true },
      y: { type: 'number', required: true },
      diameterMil: { type: 'number', required: true, min: 6, max: 400 },
      holeMil: { type: 'number', required: true, min: 3, max: 400 },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  /* place_module 显式保留为未实现；铜箔动作分别通过绑定计划或收尾入口开放。 */
  place_module: { implemented: false },

  /* ── 以下四个是「大范围动作」，不在实施计划 §4.3 的首版动作表内 ──
   *
   * 定位（按需求 §1.1 / UR-26 / 计划 §2 §6.3 校正）：
   *   - 本产品的目的是给 AI 一个可干预算法的细粒度入口，
   *     不能把决策重新收回整板算法、也不能「悄悄退回一次整板全自动重跑」（UR-26）。
   *   - 计划 §2 明确 REQUIRE：hybrid route「不直接当局部布线黑盒」，
   *     精确原生铜箔适配应「优先官方 API」「不向模型开放文件补丁」。
   *   - 计划 §6.3 允许「显式的大范围动作」，但要求重新评估预算与影响。
   *
   * 因此它们保留（不删既有工作、保留 F407 这类规模的诊断能力），
   * 但标记 beyondBaseline，一切结果按 NOT_VERIFIED 对待，不进交付主线。
   */
  plan_layout: {
    implemented: true, largeScope: true, beyondBaseline: true, target: [],
    scopeNote: '整板布局规划：超出首版动作表的大范围动作，非交付主线；结果按 NOT_VERIFIED 对待',
    parameters: { unit: { type: 'string', required: true, enum: ['mil'] } },
  },
  apply_layout: {
    implemented: true, largeScope: true, beyondBaseline: true, target: [],
    scopeNote: '整板布局落盘：超出首版动作表的大范围动作，非交付主线',
    parameters: {
      planHash: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  plan_route: {
    implemented: true, largeScope: true, beyondBaseline: true, target: [],
    scopeNote: '整板自动布线：把 hybrid route 当整板黑盒，与计划 §2「不直接当局部布线黑盒」相悖；仅作诊断兜底，非交付主线',
    parameters: {
      engine: { type: 'string', required: true, enum: ['hybrid'] },
      timeBudgetMs: { type: 'number', required: true, min: 1000, max: 900000 },
      maxAttempts: { type: 'number', required: true, min: 1, max: 6 },
      candidateFile: { type: 'string', required: false },
      deferGroundToPour: { type: 'boolean', required: false },
      resumeViasOnly: { type: 'boolean', required: false },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  restore_route_partial: {
    implemented: true, largeScope: true, beyondBaseline: true, riskLevel: 'HIGH', target: [],
    scopeNote: '仅回滚单个已核验 apply_route 部分写入的受控过孔集合；无线段、无铺铜、来源与写前哈希必须匹配',
    parameters: {
      originalOperationId: { type: 'string', required: true },
      unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  apply_route: {
    implemented: true, largeScope: true, beyondBaseline: true, riskLevel: 'HIGH', target: [],
    scopeNote: '关闭 writer 后直接适配原生铜箔文件：计划 §2 要求「优先官方 API、不向模型开放文件补丁」，本动作属高风险非主线，零运行时证据时不得宣称可用',
    parameters: {
      planHash: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
    },
  },
  replace_copper: { implemented: true, target: [], parameters: {
    planHash: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
  } },
  ripup_local: { implemented: true, target: [], parameters: {
    net: { type: 'string', required: true }, lineIds: { type: 'array', required: true },
    nets: { type: 'array' },
    preserveUnselectedLines: { type: 'boolean' },
    viaIds: { type: 'array' }, vias: { type: 'array' },
    repairAuthorization: { type: 'object' },
    x0: { type: 'number', required: true }, y0: { type: 'number', required: true },
    x1: { type: 'number', required: true }, y1: { type: 'number', required: true },
    segments: { type: 'array', required: true }, widthMil: { type: 'number', required: true, min: 1, max: 400 },
    unit: { type: 'string', required: true, enum: ['mil'] },
  } },
  plan_ground: { implemented: true, target: [], parameters: {
    net: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
    padKeys: { type: 'array', required: false },
    bridges: { type: 'array', required: false },
    viaAccess: { type: 'array', required: false },
    repairOnly: { type: 'boolean', required: false },
    reservationRefresh: { type: 'object', required: false },
  } },
  repair_ground_access: { implemented: true, target: [], parameters: {
    planHash: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
  } },
  modify_pad_heatwelding: { implemented: true, target: [], parameters: {
    net: { type: 'string', required: true },
    padIds: { type: 'array', required: true },
    heatWelding: { type: 'object', required: true, nullable: true },
    expectedPadHeatWeldingHash: { type: 'string', required: true },
    unit: { type: 'string', required: true, enum: ['mil'] },
  } },
  apply_pours: { implemented: true, target: [], parameters: {
    planHash: { type: 'string', required: true }, unit: { type: 'string', required: true, enum: ['mil'] },
  } },
  finish_copper: { implemented: true, target: [], parameters: {
    unit: { type: 'string', required: true, enum: ['mil'] },
    finishAuthorization: { type: 'object', required: false },
  } },
});

/**
 * 动作的范围定性。
 *
 * 用于把「这个动作超出首版动作表」如实回传给模型，而不是让模型以为
 * plan_route / apply_route 是常规手段（需求 UR-26 禁止悄悄退回整板全自动）。
 * 返回 null 表示该动作属常规局部动作。
 */
export function actionScope(action) {
  const def = ACTIONS[action];
  if (!def || def.largeScope !== true) return null;
  return {
    largeScope: true,
    beyondBaseline: def.beyondBaseline === true,
    riskLevel: def.riskLevel || 'NORMAL',
    scopeNote: def.scopeNote || null,
    deliveryMainline: false,
  };
}

assertFrozenSanity();

function assertFrozenSanity() {
  for (const [name, def] of Object.entries(ACTIONS)) {
    if (def.implemented !== true) continue;
    for (const side of ['target', 'parameters']) {
      if (!def[side]) throw new Error('动作定义缺 ' + side + ': ' + name);
    }
  }
}

/* ── 校验工具 ─────────────────────────────────────────────────── */

export class ProtocolError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.detail = detail;
    this.nextStep = ERROR_NEXT_STEP[code] || 'stop-and-report';
  }
}

export function reject(message, detail) {
  throw new ProtocolError(ERROR_CODES.PROTOCOL_INVALID, message, detail);
}

export function requireTrue(ok, message, detail) {
  if (!ok) reject(message, detail);
}

/** 稳定字符串化：键排序，用于请求哈希（幂等键不能因键序不同而算出两个哈希） */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** 动作请求的幂等哈希：只覆盖「动作语义」，不含 observedRevision（重发时版本必然已变） */
export function actionRequestHash(action) {
  return sha256(stableStringify({
    action: action.action,
    target: action.target || null,
    parameters: action.parameters || null,
    taskId: action.taskId || null,
  }));
}

/* ── 任务文件校验 ─────────────────────────────────────────────── */

const TASK_ALLOWED = new Set([
  'schema', 'taskId', 'name', 'source', 'netlist', 'constraints',
  'output', 'runtime', 'mode', 'layers', 'budget', 'notes', 'authoringMode', 'adoptedLayoutReview', 'adoptedLayoutOperations',
]);

export function validateTaskFile(task) {
  requireTrue(task && typeof task === 'object' && !Array.isArray(task), '任务必须是 JSON 对象');
  const unknown = Object.keys(task).filter((k) => !TASK_ALLOWED.has(k));
  requireTrue(unknown.length === 0, '任务含未知字段；禁止混入命令或脚本: ' + unknown.join(', '));
  requireTrue(task.schema === TASK_SCHEMA, '需要 schema: ' + TASK_SCHEMA);
  requireTrue(typeof task.taskId === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(task.taskId),
    'taskId 需为小写英文/数字/-/_，最多 80 字符');
  requireTrue(typeof task.source === 'string' && task.source.trim(), '缺少 source 源工程路径');
  if (task.netlist !== undefined) requireTrue(typeof task.netlist === 'string' && task.netlist.trim(), 'netlist 必须是非空路径');
  if (task.constraints !== undefined) requireTrue(typeof task.constraints === 'string' && task.constraints.trim(), 'constraints 必须是非空路径');
  if (task.mode !== undefined) requireTrue(['interactive'].includes(task.mode), 'mode 目前只支持 interactive');
  if (task.authoringMode !== undefined) requireTrue(['ai-single-object'].includes(task.authoringMode), 'authoringMode 目前只支持 ai-single-object');
  if (task.adoptedLayoutReview !== undefined) requireTrue(typeof task.adoptedLayoutReview === 'string' && task.adoptedLayoutReview.trim(), 'adoptedLayoutReview 必须是非空路径');
  if (task.adoptedLayoutOperations !== undefined) requireTrue(typeof task.adoptedLayoutOperations === 'string' && task.adoptedLayoutOperations.trim(), 'adoptedLayoutOperations 必须是非空路径');
  if ((task.adoptedLayoutReview === undefined) !== (task.adoptedLayoutOperations === undefined)) requireTrue(false, 'adoptedLayoutReview 与 adoptedLayoutOperations 必须同时提供');
  if (task.layers !== undefined) requireTrue(['auto', 2, 4].includes(task.layers), 'layers 仅支持 auto / 2 / 4');
  if (task.budget !== undefined) validateBudget(task.budget);
  return task;
}

function validateBudget(budget) {
  requireTrue(budget && typeof budget === 'object' && !Array.isArray(budget), 'budget 必须是对象');
  const allowed = new Set(['maxMinutes', 'maxActions', 'maxVias', 'maxSegments', 'approvedBy', 'approvedAt', 'planHash']);
  const unknown = Object.keys(budget).filter((k) => !allowed.has(k));
  requireTrue(unknown.length === 0, 'budget 含未知字段: ' + unknown.join(', '));
  for (const k of ['maxMinutes', 'maxActions', 'maxVias', 'maxSegments']) {
    if (budget[k] !== undefined) {
      requireTrue(Number.isFinite(budget[k]) && budget[k] > 0, 'budget.' + k + ' 必须是正数');
    }
  }
}

/* ── 观察请求校验 ─────────────────────────────────────────────── */

const OBSERVE_ALLOWED = new Set(['schema', 'query', 'componentId', 'ref', 'net', 'region', 'limit', 'offset','includePadHeatWelding']);

export function validateObserveRequest(req) {
  requireTrue(req && typeof req === 'object' && !Array.isArray(req), '观察请求必须是 JSON 对象');
  const unknown = Object.keys(req).filter((k) => !OBSERVE_ALLOWED.has(k));
  requireTrue(unknown.length === 0, '观察请求含未知字段: ' + unknown.join(', '));
  requireTrue(req.schema === undefined || req.schema === OBSERVE_SCHEMA, '观察请求 schema 必须为 ' + OBSERVE_SCHEMA);
  if(req.includePadHeatWelding!==undefined)requireTrue(typeof req.includePadHeatWelding==='boolean','includePadHeatWelding must be boolean');
  const query = req.query === undefined ? 'board' : req.query;
  requireTrue(['board', 'component', 'net', 'region', 'components'].includes(query),
    'query 仅支持 board / component / components / net / region');
  if (query === 'component') requireTrue(req.componentId || req.ref, 'query=component 需要 componentId 或 ref');
  if (query === 'net') requireTrue(typeof req.net === 'string' && req.net, 'query=net 需要 net 名称');
  if (query === 'region') {
    requireTrue(req.region && typeof req.region === 'object', 'query=region 需要 region 对象');
    for (const k of ['x0', 'y0', 'x1', 'y1']) {
      requireTrue(Number.isFinite(req.region[k]), 'region.' + k + ' 必须是数字（mil）');
    }
    requireTrue(req.region.x1 > req.region.x0 && req.region.y1 > req.region.y0, 'region 需要 x1>x0 且 y1>y0');
  }
  if (req.limit !== undefined) requireTrue(Number.isInteger(req.limit) && req.limit > 0 && req.limit <= 500, 'limit 需为 1..500 的整数');
  if (req.offset !== undefined) {
    requireTrue(['board', 'components'].includes(query), 'offset only supports board or components queries');
    requireTrue(Number.isSafeInteger(req.offset) && req.offset >= 0, 'offset must be a nonnegative safe integer');
  }
  return { ...req, query };
}

/* ── 建议请求校验 ─────────────────────────────────────────────── */

const SUGGEST_ALLOWED = new Set([
  'schema', 'kind', 'componentId', 'ref', 'net', 'from', 'to', 'count', 'constraints',
  /* 下面三项在 cmdSuggest 里被实际使用，必须同时出现在白名单里，
     否则「代码读了但校验不允许」会让参数永远是死参数。 */
  'layerId', 'gridMil', 'rings',
  /* M4：出口探测距离与可达性探针深度（UR-19）。同样必须与 cmdSuggest 同步。 */
  'exitLengthMil', 'probeTop','searchBudget','requireReachability','requireAllReachable',
  /* 两脚件的 AI 指定方向；算法只生成候选，不替模型决定最终角度。 */
  'orientations', 'maxCandidates',
  /* 同模块多连接预演（group）与按实际板续接计划（plan_step）；同样必须与 cmdSuggest 同步。 */
  'connections', 'viaPenaltyMil', 'plan',
  /* 剩余连接候选清单（kind=connections），供 AI 逐条选择 */
  'limit', 'offset', 'nets', 'layerChanges',
]);
const padSpec=(s)=>s&&typeof s==='object'&&!Array.isArray(s)&&typeof s.ref==='string'&&s.ref&&s.padNumber!==undefined
  &&Object.keys(s).every(k=>['ref','padNumber'].includes(k));

function validateGroupConnections(list) {
  /* 1 条也允许：单连接换层同样需要哈希绑定的计划和 plan_step 逐步执行 */
  requireTrue(Array.isArray(list)&&list.length>=1&&list.length<=8,'group 需要 1..8 条 connections');
  const ids=new Set();
  for(const c of list){
    requireTrue(c&&typeof c==='object'&&!Array.isArray(c)&&Object.keys(c).every(k=>['id','net','from','to','layerId','layerChange'].includes(k)),
      'connection 仅接受 id/net/from/to/layerId/layerChange');
    requireTrue(typeof c.net==='string'&&c.net,'connection 需要 net');
    requireTrue(padSpec(c.from)&&padSpec(c.to),'connection 的 from/to 必须是 {ref,padNumber} 焊盘');
    if(c.layerId!==undefined)requireTrue([1,2,15,16].includes(c.layerId),'connection.layerId 只接受 1 / 2 / 15 / 16');
    if(c.layerChange!==undefined){
      const l=c.layerChange;
      requireTrue(l&&typeof l==='object'&&!Array.isArray(l)&&Object.keys(l).every(k=>['layerId','viaDiameterMil','viaHoleMil'].includes(k)),
        'layerChange 仅接受 layerId/viaDiameterMil/viaHoleMil');
      requireTrue([1,2,15,16].includes(l.layerId),'layerChange.layerId 只接受 1 / 2 / 15 / 16');
      for(const k of ['viaDiameterMil','viaHoleMil'])if(l[k]!==undefined)requireTrue(Number.isFinite(l[k])&&l[k]>0&&l[k]<=400,k+' 需为 0..400 的正数');
      if(l.viaDiameterMil!==undefined&&l.viaHoleMil!==undefined)requireTrue(l.viaDiameterMil>l.viaHoleMil,'过孔外径必须大于孔径');
    }
    const id=c.id??c.net+':'+c.from.ref+'.'+c.from.padNumber+'-'+c.to.ref+'.'+c.to.padNumber;
    requireTrue(typeof id==='string'&&!ids.has(id),'connection id 重复: '+id);ids.add(id);
  }
}

export function validateSuggestRequest(req) {
  requireTrue(req && typeof req === 'object' && !Array.isArray(req), '建议请求必须是 JSON 对象');
  if (['relation','layout_program','routing_grid','geometry_audit','service_axis','corridor_capacity','pair_audit'].includes(req.kind)) {
    requireTrue(Object.keys(req).every(k=>['schema','kind','input'].includes(k)), 'Fusion suggestion only accepts schema/kind/input');
    requireTrue(req.schema === SUGGEST_SCHEMA && req.input && typeof req.input === 'object' && !Array.isArray(req.input), 'Fusion suggestion requires schema and structured input');
    const serialized=JSON.stringify(req.input);
    requireTrue(Buffer.byteLength(serialized,'utf8')<=65536,'Fusion suggestion input exceeds 64 KiB');
    if(req.kind==='layout_program') requireTrue(req.input.schema==='pcb-fusion-layout/v1'&&Array.isArray(req.input.operations)
      &&req.input.operations.length>=1&&req.input.operations.length<=64,'Invalid bounded layout-program request');
    if(req.kind==='routing_grid') requireTrue(req.input.schema==='pcb-fusion-routing/v1'&&Array.isArray(req.input.nets)
      &&req.input.nets.length>=1&&req.input.nets.length<=8,'Invalid bounded routing-grid request');
    if(req.kind==='relation') requireTrue(req.input.schema==='pcb-relation-candidates/v1'&&Number.isFinite(req.input.gridMil)
      &&Number.isFinite(req.input.relation?.maxDistanceMil)&&req.input.relation.maxDistanceMil<=500,'Invalid bounded relation request');
    return req;
  }
  const unknown = Object.keys(req).filter((k) => !SUGGEST_ALLOWED.has(k));
  requireTrue(unknown.length === 0, '建议请求含未知字段: ' + unknown.join(', '));
  requireTrue(req.schema === undefined || req.schema === SUGGEST_SCHEMA, '建议请求 schema 必须为 ' + SUGGEST_SCHEMA);
  requireTrue(['placement', 'placement_rows', 'path', 'group', 'plan_step', 'connections'].includes(req.kind), 'kind 仅支持 placement / placement_rows / path / group / plan_step / connections');
  requireTrue(req.maxCandidates===undefined||req.kind==='placement_rows','maxCandidates 仅供 placement_rows');
  for(const k of ['limit','offset','nets','layerChanges'])requireTrue(req[k]===undefined||req.kind==='connections',k+' 仅供 connections');
  if (req.kind === 'placement') {
    requireTrue(req.componentId || req.ref, 'placement 建议需要 componentId 或 ref');
  } else if (req.kind === 'placement_rows') {
    requireTrue(Object.keys(req).every(k=>['schema','kind','count','maxCandidates'].includes(k)),'placement_rows 只接受 count/maxCandidates');
    if(req.maxCandidates!==undefined)requireTrue(Number.isInteger(req.maxCandidates)&&req.maxCandidates>=1&&req.maxCandidates<=192,'maxCandidates 需为 1..192 的整数');
  } else if (req.kind === 'group') {
    validateGroupConnections(req.connections);
    if(req.viaPenaltyMil!==undefined)requireTrue(Number.isFinite(req.viaPenaltyMil)&&req.viaPenaltyMil>=0&&req.viaPenaltyMil<=2000,'viaPenaltyMil 需在 0..2000 之间');
  } else if (req.kind === 'connections') {
    requireTrue(Object.keys(req).every(k=>['schema','kind','limit','offset','nets','layerChanges'].includes(k)),'connections 只接受 limit/offset/nets/layerChanges');
    if(req.limit!==undefined)requireTrue(Number.isInteger(req.limit)&&req.limit>=1&&req.limit<=40,'limit 需为 1..40 的整数');
    if(req.offset!==undefined)requireTrue(Number.isInteger(req.offset)&&req.offset>=0&&req.offset<=5000,'offset 需为 0..5000 的整数');
    if(req.nets!==undefined)requireTrue(Array.isArray(req.nets)&&req.nets.length>=1&&req.nets.length<=200&&req.nets.every(n=>typeof n==='string'&&n),'nets 需为 1..200 个网名');
    if(req.layerChanges!==undefined)requireTrue(Array.isArray(req.layerChanges)&&req.layerChanges.length<=3
      &&req.layerChanges.every(l=>[2,15,16].includes(l))&&new Set(req.layerChanges).size===req.layerChanges.length,'layerChanges 只接受不重复的 2/15/16');
  } else if (req.kind === 'plan_step') {
    requireTrue(typeof req.plan==='string'&&req.plan.trim(),'plan_step 需要 plan（group 预演返回的计划文件）');
    requireTrue(Object.keys(req).every(k=>['schema','kind','plan'].includes(k)),'plan_step 只接受 plan');
  } else {
    requireTrue(typeof req.net === 'string' && req.net, 'path 建议需要 net');
    requireTrue(req.from && typeof req.from === 'object', 'path 建议需要 from {x,y} 或 {pad}');
    requireTrue(req.to && typeof req.to === 'object', 'path 建议需要 to {x,y} 或 {pad}');
  }
  if (req.count !== undefined) requireTrue(Number.isInteger(req.count) && req.count >= 1 && req.count <= 10, 'count 需为 1..10');
  if (req.orientations !== undefined) {
    requireTrue(req.kind === 'placement','orientations 仅供 placement');
    requireTrue(Array.isArray(req.orientations) && req.orientations.length >= 1 && req.orientations.length <= 24,
      'orientations 需为 1..24 个角度');
    requireTrue(req.orientations.every(a => Number.isFinite(a) && Math.abs(a) <= 3600),
      'orientations 每项需为 -3600..3600 的有限角度');
    requireTrue(new Set(req.orientations.map(a => ((a % 360) + 360) % 360)).size === req.orientations.length,
      'orientations 归一化到 0..360 后不能重复');
  }
  if (req.layerId !== undefined) {
    requireTrue([1, 2, 15, 16].includes(req.layerId), 'layerId 只接受 1 / 2 / 15 / 16');
  }
  if (req.gridMil !== undefined) {
    requireTrue(Number.isFinite(req.gridMil) && req.gridMil >= 5 && req.gridMil <= 500, 'gridMil 需在 5..500 之间');
  }
  if (req.rings !== undefined) {
    requireTrue(Number.isInteger(req.rings) && req.rings >= 1 && req.rings <= 20, 'rings 需为 1..20 的整数');
  }
  if (req.exitLengthMil !== undefined) {
    /* 出口探测距离必须有界：太短测不出遮挡，太长会把远处无关器件算成阻挡。 */
    requireTrue(Number.isFinite(req.exitLengthMil) && req.exitLengthMil >= 20 && req.exitLengthMil <= 500,
      'exitLengthMil 需在 20..500 之间');
  }
  if (req.probeTop !== undefined) {
    /* 可达性探针按候选数计费，必须显式有界，避免变相全板布线。 */
    requireTrue(Number.isInteger(req.probeTop) && req.probeTop >= 0 && req.probeTop <= 5,
      'probeTop 需为 0..5 的整数');
  }
  if (req.requireReachability !== undefined || req.requireAllReachable !== undefined) {
    requireTrue(req.kind === 'placement', '可达性门槛仅供 placement');
    for(const k of ['requireReachability','requireAllReachable'])if(req[k]!==undefined)requireTrue(typeof req[k]==='boolean',k+' 必须是布尔值');
    requireTrue((req.requireReachability!==true&&req.requireAllReachable!==true) || req.probeTop >= 1,
      '可达性门槛开启时 probeTop 必须至少为 1');
    requireTrue(req.requireAllReachable !== true || req.requireReachability === true,
      'requireAllReachable 需要同时开启 requireReachability');
  }
  for(const k of ['connections','viaPenaltyMil'])requireTrue(req[k]===undefined||req.kind==='group',k+' 仅供 group');
  requireTrue(req.plan===undefined||req.kind==='plan_step','plan 仅供 plan_step');
  if(req.searchBudget!==undefined&&req.kind==='group'){
    const b=req.searchBudget;
    requireTrue(b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).every(k=>['maxCombinations','maxDurationMs'].includes(k)),'group 的 searchBudget 仅含 maxCombinations/maxDurationMs');
    requireTrue(b.maxCombinations===undefined||Number.isInteger(b.maxCombinations)&&b.maxCombinations>=1&&b.maxCombinations<=20000,'maxCombinations 需为1..20000');
    requireTrue(b.maxDurationMs===undefined||Number.isFinite(b.maxDurationMs)&&b.maxDurationMs>=10&&b.maxDurationMs<=10000,'group 的 maxDurationMs 需为10..10000ms');
  }else if(req.searchBudget!==undefined){
    const b=req.searchBudget;
    requireTrue(['path','placement'].includes(req.kind)&&b&&typeof b==='object'&&!Array.isArray(b)&&Object.keys(b).every(k=>['maxShapes','maxDurationMs'].includes(k)),'searchBudget 仅供单连接或布局试走，包含 maxShapes/maxDurationMs');
    requireTrue(Number.isInteger(b.maxShapes)&&b.maxShapes>=1&&b.maxShapes<=2000,'maxShapes 需为1..2000');
    requireTrue(Number.isFinite(b.maxDurationMs)&&b.maxDurationMs>=10&&b.maxDurationMs<=5000,'maxDurationMs 需为10..5000ms');
  }
  return req;
}

/* ── 动作请求校验 ─────────────────────────────────────────────── */

const ACTION_ALLOWED = new Set([
  'schema', 'taskId', 'attemptId', 'operationId', 'observedRevision',
  'expectedGeometryHash', 'action', 'target', 'parameters', 'intent',
]);

export function validateActionRequest(req) {
  requireTrue(req && typeof req === 'object' && !Array.isArray(req), '动作请求必须是 JSON 对象');
  const unknown = Object.keys(req).filter((k) => !ACTION_ALLOWED.has(k));
  requireTrue(unknown.length === 0, '动作请求含未知字段: ' + unknown.join(', '));
  requireTrue(req.schema === ACTION_SCHEMA, '需要 schema: ' + ACTION_SCHEMA);
  requireTrue(typeof req.taskId === 'string' && req.taskId, '缺少 taskId');
  requireTrue(typeof req.attemptId === 'string' && /^attempt-[A-Za-z0-9_-]{1,40}$/.test(req.attemptId),
    'attemptId 需形如 attempt-0001');
  requireTrue(typeof req.operationId === 'string' && /^op-[A-Za-z0-9_-]{1,40}$/.test(req.operationId),
    'operationId 需形如 op-000021（唯一操作号）');
  requireTrue(Number.isInteger(req.observedRevision) && req.observedRevision >= 0,
    'observedRevision 必须是观察得到的非负整数');

  const def = ACTIONS[req.action];
  requireTrue(def, '未知动作: ' + req.action);
  requireTrue(def.implemented === true, '动作本轮未实现，已明确拒绝: ' + req.action,
    { action: req.action, implemented: false });

  /* target 白名单 */
  if (req.target !== undefined) {
    requireTrue(req.target && typeof req.target === 'object' && !Array.isArray(req.target), 'target 必须是对象');
    const bad = Object.keys(req.target).filter((k) => !def.target.includes(k));
    requireTrue(bad.length === 0, req.action + ' 的 target 不接受字段: ' + bad.join(', '));
  }
  if (def.target.length && !req.target) reject(req.action + ' 需要 target');

  /* parameters 白名单 + 类型/范围 */
  requireTrue(req.parameters && typeof req.parameters === 'object' && !Array.isArray(req.parameters),
    req.action + ' 需要 parameters 对象');
  const spec = def.parameters;
  const badParams = Object.keys(req.parameters).filter((k) => !spec[k]);
  requireTrue(badParams.length === 0, req.action + ' 的 parameters 不接受字段: ' + badParams.join(', '),
    { allowed: Object.keys(spec) });
  for (const [key, rule] of Object.entries(spec)) {
    const v = req.parameters[key];
    if (v === undefined) {
      requireTrue(!rule.required, req.action + ' 缺少必需参数: ' + key);
      continue;
    }
    if (v === null && rule.nullable === true) continue;
    if (rule.type === 'number') {
      requireTrue(Number.isFinite(v), req.action + '.' + key + ' 必须是有限数字');
      if (rule.min !== undefined && v < rule.min) reject(req.action + '.' + key + ' 不得小于 ' + rule.min);
      if (rule.max !== undefined && v > rule.max) reject(req.action + '.' + key + ' 不得大于 ' + rule.max);
    } else if (rule.type === 'string') {
      requireTrue(typeof v === 'string' && v, req.action + '.' + key + ' 必须是非空字符串');
    } else if (rule.type === 'array') {
      /* 必需数组要非空；可选数组允许空数组 —— "没有过孔" 是合法语义，不该被当成缺参 */
      requireTrue(Array.isArray(v), req.action + '.' + key + ' 必须是数组');
      if (rule.required) requireTrue(v.length > 0, req.action + '.' + key + ' 必须是非空数组');
    } else if (rule.type === 'object') {
      requireTrue(v && typeof v === 'object' && !Array.isArray(v), req.action + '.' + key + ' 必须是对象');
    }
    if (rule.enum && !rule.enum.includes(v)) {
      reject(req.action + '.' + key + ' 只接受 ' + rule.enum.join(' / ') + '，收到 ' + JSON.stringify(v));
    }
  }
  if(req.action === 'modify_pad_heatwelding') validatePadHeatWeldingParameters(req.parameters);
  if(req.parameters.designator!==undefined)validateDesignatorParameters(req.parameters.designator);
  if (req.intent !== undefined) {
    requireTrue(req.intent && typeof req.intent === 'object' && !Array.isArray(req.intent), 'intent 必须是对象');
    requireTrue(Object.keys(req.intent).every((k) => ['moduleId', 'reason'].includes(k)),
      'intent 只接受 moduleId / reason');
  }
  return req;
}

export function validateDesignatorParameters(value) {
  requireTrue(value&&typeof value==='object'&&!Array.isArray(value)
    &&Object.keys(value).length===5&&Object.keys(value).every(k=>['attributeId','expectedAttributeSha256','x','y','unit'].includes(k)),
  'designator requires only attributeId/expectedAttributeSha256/x/y/unit');
  requireTrue(typeof value.attributeId==='string'&&!!value.attributeId.trim()&&value.attributeId.length<=200,'designator attributeId is invalid');
  requireTrue(typeof value.expectedAttributeSha256==='string'&&/^[a-f0-9]{64}$/.test(value.expectedAttributeSha256),'designator requires the current complete ATTR SHA256');
  requireTrue(Number.isFinite(value.x)&&Number.isFinite(value.y)&&value.unit==='mil','designator x/y require finite absolute mil coordinates');
  return value;
}

export function validatePadHeatWeldingParameters(p) {
  requireTrue(p && typeof p.net === 'string' && !!p.net && p.unit === 'mil', 'Pad heat welding requires a net and explicit mil units');
  requireTrue(Array.isArray(p.padIds) && p.padIds.length > 0 && p.padIds.length <= 16
    && p.padIds.every(id => typeof id === 'string' && !!id.trim()) && new Set(p.padIds).size === p.padIds.length,
  'Pad heat welding requires 1..16 unique physical pad IDs');
  requireTrue(typeof p.expectedPadHeatWeldingHash === 'string' && /^[a-f0-9]{64}$/.test(p.expectedPadHeatWeldingHash),
    'Pad heat welding requires the current expectedPadHeatWeldingHash');
  const h=p.heatWelding;
  if(h === null) return p;
  requireTrue(h && typeof h === 'object' && !Array.isArray(h)
    && Object.keys(h).every(k => ['connectionMethod','divergenceSpacing','divergenceLineWidth','divergenceAngle'].includes(k))
    && ['Direct-connected','Divergent','Non-connected'].includes(h.connectionMethod), 'Invalid pad heat welding configuration');
  if(h.connectionMethod !== 'Divergent') requireTrue(Object.keys(h).length === 1, 'Direct/no connection must not carry ignored divergence parameters');
  else {
    requireTrue(Number.isFinite(h.divergenceSpacing) && h.divergenceSpacing >= 0 && h.divergenceSpacing <= 400,
      'Divergence spacing must be 0..400 mil');
    requireTrue(Number.isFinite(h.divergenceLineWidth) && h.divergenceLineWidth > 0 && h.divergenceLineWidth <= 400,
      'Divergence width must be >0..400 mil');
    requireTrue(Number.isFinite(h.divergenceAngle) && h.divergenceAngle >= -360 && h.divergenceAngle <= 360,
      'Divergence angle must be -360..360 degrees');
  }
  return p;
}

/* ── 结果对象构造（统一返回形状，设计文档 4.5） ─────────────────── */

export function failResult(code, message, fields) {
  return {
    schema: RESULT_SCHEMA,
    ok: false,
    error: { code, message: String(message || ''), nextStep: ERROR_NEXT_STEP[code] || 'stop-and-report' },
    ...fields,
  };
}

/** 把任意异常转成结构化失败，避免把堆栈当成结论交给模型 */


