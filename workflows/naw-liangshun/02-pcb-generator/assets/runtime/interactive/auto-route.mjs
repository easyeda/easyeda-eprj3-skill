/**
 * auto-route.mjs —— 布线阶段一次运行到底（用户确认布局与布线预算之后）。
 *
 * 交互约定：整个工程只在两处停下问用户——布局保存待审阅时、布线运行结束时。
 * 中间不再逐步等待 AI 判断：本模块按网络生成连接、同模块预演、逐对象执行。
 *
 * 不放宽任何检查：每个对象仍是一条独立的 act 请求，由执行器做版本、几何哈希、
 * 规则准入、预算、写后读回。普通规则拒绝只跳过该候选并记录；写入不确定、读回不符、
 * 会话丢失、版本漂移、预算耗尽等「别的问题」立即停止，交给用户或对账流程。
 */
import crypto from 'node:crypto';
import { netConnectivity } from './geometry.mjs';
import { fanoutProgress, withLayoutKeyCache } from './fanout.mjs';
import { isGroundNet, copperLayerSet } from './guard.mjs';
import { groupPreview, checkSteps, layerChangeCandidates } from './group-plan.mjs';
import { pathCandidates } from './candidates.mjs';
import { ACTION_SCHEMA } from './protocol.mjs';
import {requiredFanoutParts} from '../scripts/pcb-outward-fanout.mjs';

export const AUTO_ROUTE_SCHEMA = 'pcb-auto-route-report/v1';
/** 这些结果不是「这条候选不合适」，而是需要人或对账处理的问题：立即停止 */
export const STOP_CODES = new Set(['WRITE_UNCERTAIN', 'READBACK_MISMATCH', 'RECOVERY_REQUIRED', 'SESSION_LOST',
  'STATE_NOT_WRITABLE', 'STALE_STATE', 'BUDGET_EXHAUSTED', 'OPERATION_CONFLICT', 'PROTOCOL_INVALID', 'UNSUPPORTED_GEOMETRY',
  'ACTION_UNSUPPORTED']);
/** 这些停止原因下写入状态是明确的：保存并冷开验收部分成果 */
const CLEAN_STOPS = new Set(['ACTION_LIMIT', 'BUDGET_EXHAUSTED', 'NO_PROGRESS']);

export class AutoRouteStop extends Error {
  constructor(code, message, detail = {}) { super(message); this.code = code; this.detail = detail; }
}

const round = (v) => Math.round(v * 100) / 100;
const padKey = (p) => p.ref + '.' + p.padNumber;

/* ── 连接清单：每条未连通网按实际连通分组做最小生成树 ─────── */

/** 未连通的非地网 → 连接清单（组间最近焊盘对），短连接在前。GND 走铺铜，不在此列。 */
export function routingTasks(board, rules) {
  const byNet = new Map();
  for (const c of board.components || []) for (const p of c.pads || []) {
    const net = String(p.net || '');
    if (!net) continue;
    if (!byNet.has(net)) byNet.set(net, []);
    byNet.get(net).push({ ref: c.ref, padNumber: String(p.padNumber), x: p.x, y: p.y });
  }
  const tasks = [];
  for (const [net, pads] of byNet) {
    if (pads.length < 2 || (isGroundNet(net, rules) && rules.gndByPour)) continue;
    const conn = netConnectivity(board, net);
    if (conn.connected) continue;
    const at = new Map(pads.map((p) => [padKey(p), p]));
    const groups = conn.groups.map((g) => g.pads.map((p) => at.get(p.ref + '.' + p.padNumber)).filter(Boolean)).filter((g) => g.length);
    const tree = [...groups[0]], rest = groups.slice(1);
    while (rest.length) {
      let best = null;
      rest.forEach((g, gi) => { for (const a of tree) for (const b of g) {
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (!best || d < best.d) best = { d, a, b, gi };
      } });
      const { a, b } = best;
      tasks.push({ id: net + ':' + padKey(a) + '-' + padKey(b), net, from: { ref: a.ref, padNumber: a.padNumber },
        to: { ref: b.ref, padNumber: b.padNumber }, lengthMil: round(best.d),
        box: [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)] });
      tree.push(...rest[best.gi]); rest.splice(best.gi, 1);
    }
  }
  return tasks.sort((x, y) => x.lengthMil - y.lengthMil);
}

/**
 * AI 逐连接布线用的候选清单：一次读板，列出剩余连接各自的单层候选与换层候选。
 * 只读、不生成执行请求；AI 选定后再用 suggest path / 单连接 group 取得版本绑定的动作。
 * 调用方须在 withLayoutKeyCache 内同步调用（规划期间布局不变）。
 */
export function connectionOptions(board, rules, { limit = 20, offset = 0, nets = null, layerChanges = [] } = {}) {
  const started = performance.now();
  let all = routingTasks(board, rules);
  if (nets) { const wanted = new Set(nets); all = all.filter((t) => wanted.has(t.net)); }
  const rows = all.slice(offset, offset + limit).map((t) => {
    const p = pathCandidates(board, { net: t.net, from: t.from, to: t.to, searchBudget: { maxShapes: 800, maxDurationMs: 3000 } }, rules, { count: 3 });
    const top = (p.candidates || []).map((c) => ({ id: c.id, lengthMil: c.lengthMil, segments: c.segments.length,
      layers: [...new Set(c.segments.map((s) => s.layerId))], ...(c.goal ? { goal: c.goal } : {}) }));
    const layerChange = layerChanges.map((L) => {
      const r = layerChangeCandidates(board, { net: t.net, from: t.from, to: t.to, layerChange: { layerId: L } }, rules, { count: 2 });
      return { layerId: L, ok: r.ok, ...(r.ok ? {} : { reason: r.reason || 'NO_CANDIDATE' }),
        candidates: r.candidates.map((c) => ({ id: c.id, lengthMil: c.lengthMil, vias: c.vias })) };
    });
    return { connection: t.id, net: t.net, from: t.from, to: t.to, directMil: t.lengthMil, top,
      ...(top.length ? {} : { topReason: p.reason || null, topRejected: (p.rejected || []).slice(0, 2).map((j) => ({ id: j.id, failedRules: j.failedRules })) }),
      layerChange };
  });
  return { ok: true, remaining: all.length, offset, count: rows.length, rows, elapsedMs: round(performance.now() - started),
    note: '只读清单：候选已过准入检查但未写入；时钟、阻抗、载流仍需按工程判断' };
}

/** 空间相邻的连接分成一批（同模块），每批最多 maxSize 条，供同模块预演。 */
export function batchTasks(tasks, { maxSize = 4, marginMil = 150 } = {}) {
  const near = (a, b) => a[0] - marginMil <= b[2] && b[0] - marginMil <= a[2] && a[1] - marginMil <= b[3] && b[1] - marginMil <= a[3];
  const out = [];
  for (const t of tasks) {
    const b = out.find((x) => x.length < maxSize && x.some((u) => near(u.box, t.box)));
    if (b) b.push(t); else out.push([t]);
  }
  return out;
}

/** Compare the bounded set of actual copper layers using the same path score. */
export function planBatch(board, batch, rules, { count = 3 } = {}) {
  const inner = copperLayerSet(rules, board).filter((l) => l !== 1);
  const conns = batch.map((t) => ({ id: t.id, net: t.net, from: t.from, to: t.to }));
  let last = null,best = null;
  for (const L of inner.length ? inner : [null]) {
    const r = groupPreview(board, { connections: conns.map((c) => (L ? { ...c, layerChange: { layerId: L } } : c)), count }, rules);
    if (r.reason === 'OUTWARD_FANOUT_PREREQUISITE') return { ok: false, reason: r.reason, result: r };
    if (r.complete && (!best || r.totalScore < best.totalScore))
      best={ok:true,selections:r.selections,layerId:L,totalScore:r.totalScore};
    last = r;
  }
  return best||{ ok: false, reason: last?.nextStep || 'NO_CANDIDATE', result: last };
}

/* ── 执行：一条请求一个对象 ─────────────────────────────────── */

async function runSteps(ctx, run, steps, label) {
  let executed = 0;
  for (const [i, step] of steps.entries()) {
    if (run.maxActions !== undefined && run.stats.dispatched >= run.maxActions) throw new AutoRouteStop('ACTION_LIMIT', '达到本次运行的动作上限');
    const s = ctx.state();
    const req = { schema: ACTION_SCHEMA, taskId: ctx.taskId, attemptId: s.attemptId,
      operationId: 'op-auto-' + crypto.randomBytes(12).toString('hex'), observedRevision: s.revision,
      expectedGeometryHash: s.geometryHash, action: step.action, parameters: { ...step.parameters, unit: 'mil' },
      intent: { reason: '自动布线 ' + label + ' 第 ' + (i + 1) + '/' + steps.length + ' 步；执行器复查实际几何与规则' } };
    const t = performance.now();
    const r = await ctx.act(req);
    run.stats.actMs += performance.now() - t;
    run.stats.dispatched++;
    if (r.status === 'ACCEPTED') {
      run.stats.accepted++; executed++; run.consecutiveRejects = 0;
      if (run.saveEvery && run.stats.accepted % run.saveEvery === 0) await ctx.save('auto-route-checkpoint-' + run.stats.accepted);
      continue;
    }
    const code = r.error?.code || r.code || 'UNKNOWN';
    if (r.status === 'REJECTED' && !STOP_CODES.has(code)) {
      run.stats.rejected++;
      if (++run.consecutiveRejects >= run.maxConsecutiveRejects) throw new AutoRouteStop('NO_PROGRESS', '连续 ' + run.consecutiveRejects + ' 次准入拒绝，停止以免空耗');
      return { ok: false, code, executed, message: r.error?.message || r.message || null };
    }
    throw new AutoRouteStop(code, r.error?.message || r.message || '执行器返回 ' + (r.status || 'ERROR'), { operationId: req.operationId, status: r.status || null });
  }
  return { ok: true, executed };
}

/* ── 主流程 ─────────────────────────────────────────────────── */

/**
 * ctx: { taskId, read(), rules(board), state(), act(req), save(reason), finalize(), copperFinish?(board) }
 * 运行到：全部信号连通 / 无法继续前进 / 遇到停止条件。最后保存并 finalize（不确定写入时不 finalize）。
 */
export async function autoRoute(ctx, { maxPasses = 3, saveEvery = 120, maxActions, maxConsecutiveRejects = 40, batchSize = 4 } = {}) {
  const started = performance.now();
  const run = { stats: { dispatched: 0, accepted: 0, rejected: 0, actMs: 0, planMs: 0, readMs: 0 }, saveEvery, maxActions,
    maxConsecutiveRejects, consecutiveRejects: 0 };
  const report = { schema: AUTO_ROUTE_SCHEMA, taskId: ctx.taskId, startedAt: new Date().toISOString(), simulated: !!ctx.simulated,
    stems: { executed: 0, failed: [] }, passes: [], partial: [], unrouted: [], stopped: null, copper: null, finalize: null };
  const failures = new Map();
  const read = async () => { const t = performance.now(); try { return await ctx.read(); } finally { run.stats.readMs += performance.now() - t; } };
  /* 离线规划在同一块读回板上叠加虚拟铜箔，布局不变：只在这段同步调用内缓存布局绑定键 */
  const plan = (fn) => { const t = performance.now(); try { return withLayoutKeyCache(fn); } finally { run.stats.planMs += performance.now() - t; } };
  let board, rules;
  try {
    board = await read();
    rules = await ctx.rules(board);
    const startTasks = routingTasks(board, rules);
    report.start = { connections: startTasks.length, nets: new Set(startTasks.map((t) => t.net)).size };

    /* ① 工程出口：先按出口计划逐段补齐（一段一条命令） */
    if (rules.signalFanout && rules.fanoutBinding?.ok) {
      const nets = [...new Set(rules.fanoutBinding.plan.stems.filter((s) => s.kind === 'SIGNAL_STEM' && !isGroundNet(s.net, rules)).map((s) => s.net))];
      for (const net of nets) {
        const p = plan(() => fanoutProgress(board, rules, net));
        if (!p.ok) { report.stems.failed.push({ net, reason: p.reason }); continue; }
        for (const m of p.missing) {
          const variants=[m.stem.parts,requiredFanoutParts(rules.fanoutBinding.plan,m.stem)].map(parts=>{
            const steps=parts.map(l=>({action:'create_segment',parameters:{net:l.net,layerId:l.layer,
              x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w,anchorMode:'start'}}));
            return {steps,chk:plan(()=>checkSteps(board,steps,rules))};
          });
          const {steps,chk}=variants.find(v=>v.chk.ok)??variants[0];
          if (!chk.ok) { report.stems.failed.push({ net, pad: m.pad, reason: 'FANOUT_REWORK_REQUIRED', rules: [...new Set(chk.failed.map((f) => f.rule))] }); continue; }
          const r = await runSteps(ctx, run, steps, 'stem ' + m.pad);
          report.stems.executed += r.executed;
          if (r.ok) board = chk.board;
          else { report.stems.failed.push({ net, pad: m.pad, reason: r.code }); board = await read(); }
        }
      }
      board = await read();
    }

    /* ② 连接：按空间分批同模块预演，逐对象执行；失败的连接下一轮在新板上重试 */
    for (let pass = 1; pass <= maxPasses; pass++) {
      const tasks = routingTasks(board, rules);
      if (!tasks.length) break;
      let connected = 0;
      for (const batch of batchTasks(tasks, { maxSize: batchSize })) {
        const live = batch.filter((t) => !sameGroup(board, t));
        if (!live.length) continue;
        let plans = [plan(() => planBatch(board, live, rules))];
        if (!plans[0].ok && live.length > 1) plans = live.map((t) => plan(() => planBatch(board, [t], rules)));
        let dirty = false;
        for (const [i, p] of plans.entries()) {
          if (!p.ok) {
            for (const t of plans.length === 1 ? live : [live[i]]) failures.set(t.id, { reason: p.reason, individual: p.result?.individual?.find((x) => x.connection === t.id) || null });
            continue;
          }
          if (dirty) {
            board = await read();
            const subset = plans.length === 1 ? live : [live[i]], again = plan(() => planBatch(board, subset, rules));
            if (!again.ok) { for (const t of subset) failures.set(t.id, { reason: again.reason }); continue; }
            p.selections = again.selections;
          }
          for (const sel of p.selections) {
            const r = await runSteps(ctx, run, sel.steps, sel.connection);
            dirty = true;
            if (r.ok) { connected++; failures.delete(sel.connection); continue; }
            failures.set(sel.connection, { reason: r.code, message: r.message });
            if (r.executed) report.partial.push({ connection: sel.connection, net: sel.net, executedSteps: r.executed, totalSteps: sel.steps.length, code: r.code });
            break; /* 同批后续方案依赖这一条的预演结果，重新读板再规划 */
          }
        }
        if (dirty) board = await read();
      }
      report.passes.push({ pass, connectionsAtStart: tasks.length, connected });
      if (!connected) break;
    }
    const remaining = routingTasks(board, rules);
    report.unrouted = remaining.map((t) => ({ connection: t.id, net: t.net, lengthMil: t.lengthMil, ...(failures.get(t.id) || { reason: 'NOT_ATTEMPTED' }) }));

    /* ③ 地铜与泪滴：信号全部连通后才做（既有铺铜后不再开放增量编辑） */
    if (!remaining.length && ctx.copperFinish) report.copper = await ctx.copperFinish(board);
    else report.copper = { status: 'NOT_RUN', reason: remaining.length ? '仍有未连通信号；铺铜后不能再增量编辑' : '当前工程未声明地铜/泪滴参数' };
  } catch (e) {
    if (!(e instanceof AutoRouteStop)) throw e;
    report.stopped = { code: e.code, message: e.message, ...e.detail };
  }

  /* ④ 收尾：写入状态明确时保存并冷开验收；不确定写入只停下，等待对账 */
  const clean = !report.stopped || CLEAN_STOPS.has(report.stopped.code);
  if (report.stopped && clean && rules) {
    /* 中途停止时按实际板重新列出未完成连接，不能沿用开始时的清单 */
    try { board = await read(); report.unrouted = routingTasks(board, rules).map((t) => ({ connection: t.id, net: t.net,
      lengthMil: t.lengthMil, ...(failures.get(t.id) || { reason: 'NOT_ATTEMPTED' }) })); }
    catch (e) { report.unrouted = null; report.unroutedError = String(e.message || e); }
  }
  report.finalize = clean ? await ctx.finalize() : { status: 'NOT_RUN', reason: '写入结果需要先 reconcile，不能直接验收' };
  run.stats.totalMs = performance.now() - started;
  for (const k of ['actMs', 'planMs', 'readMs', 'totalMs']) run.stats[k] = Math.round(run.stats[k]);
  report.stats = run.stats;
  report.finishedAt = new Date().toISOString();
  report.outcome = report.stopped ? (clean ? 'STOPPED_PARTIAL_SAVED' : 'STOPPED_NEEDS_RECONCILE')
    : report.unrouted.length || report.partial.length ? 'PARTIAL' : 'SIGNALS_CONNECTED';
  report.note = '连通与准入由执行器逐对象复查；时钟、阻抗、载流、回流路径仍为 NOT_VERIFIED，需在布线审阅时由用户确认';
  return report;
}

function sameGroup(board, t) {
  const c = netConnectivity(board, t.net);
  const g = (p) => c.groups.findIndex((x) => x.pads.some((q) => q.ref === p.ref && String(q.padNumber) === String(p.padNumber)));
  const a = g(t.from);
  return a >= 0 && a === g(t.to);
}

/* ── 离线模拟：同一流程，动作改为在虚拟板上用同一准入检查 ─── */

export function simulationContext(board, rules, { taskId = 'simulation' } = {}) {
  let b = structuredClone(board), revision = 0;
  const finalized = { called: 0 };
  return {
    taskId, simulated: true, finalized,
    read: async () => b,
    rules: async () => rules,
    state: () => ({ attemptId: 'attempt-sim', revision, geometryHash: 'sim-' + revision }),
    act: async (req) => {
      const r = withLayoutKeyCache(() => checkSteps(b, [{ action: req.action, parameters: req.parameters }], rules, 'sim-' + revision));
      if (!r.ok) return { ok: false, status: 'REJECTED', operationId: req.operationId,
        error: { code: 'CONSTRAINT_VIOLATION', message: [...new Set(r.failed.map((f) => f.rule))].join(',') } };
      b = r.board; revision++;
      return { ok: true, status: 'ACCEPTED', operationId: req.operationId, revision, geometryHash: 'sim-' + revision };
    },
    save: async () => ({ ok: true }),
    finalize: async () => { finalized.called++; return { status: 'SIMULATED', note: '离线模拟不保存、不冷开、不跑原生 DRC' }; },
    board: () => b,
  };
}
