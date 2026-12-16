/**
 * group-plan.mjs —— 同模块多连接离线预演（不写 PCB）。
 *
 * 单连接候选各自合法，不代表同一模块的几条网能同时布下（2026-11-02 F407 时钟实测：
 * 先写入的一条合法时钟线挡住了邻网，后续只能换层）。这里把若干连接的候选放在同一块
 * 虚拟板上逐步检查，选出一组能够共存的方案，然后仍按一条命令一个对象执行。
 *
 * 检查函数与逐动作准入完全相同（checkSegment / checkVia），没有另写宽松判断；
 * 预演通过只说明「按当前实际板，这组对象逐步写入时每步都能过准入」，
 * 不代表时钟、阻抗或其他电气性能合格。每步写入时执行器仍按当时版本复查。
 */
import fs from 'node:fs';
import {requestedViaMatches} from './copper-proof.mjs';
import path from 'node:path';
import { checkSegment, checkVia, targetWidth, copperLayerSet,postViaNeckBudgetChecks } from './guard.mjs';
import { pathCandidates, padEscape } from './candidates.mjs';
import { fanoutProgress, withLayoutKeyCache } from './fanout.mjs';
import { pointSegmentDistance } from './geometry.mjs';
import { mazeMultilayer, createRoutingSearchBudget } from './bounded-route-search.mjs';
import { sha256, stableStringify } from './protocol.mjs';
import { taskDirs, writeJson } from './task.mjs';
import { routeStyleScore, createRouteStyleContext, chamferPolylineVariants, DEFAULT_RIGHT_ANGLE_PENALTY_MIL,
  DEFAULT_BEND_PENALTY_MIL } from './route-style.mjs';

export const GROUP_PLAN_SCHEMA = 'pcb-interactive-group-plan/v1';
/** 过孔折算长度：启发式初值，未经工程基准调校，只用于在合法方案之间排序。 */
export const DEFAULT_VIA_PENALTY_MIL = 100;

const q = (v) => Math.round(v * 10000) / 10000;
const round = (v) => Math.round(v * 100) / 100;
const styleScoring = (viaPenaltyMil) => ({ viaPenaltyMil, rightAnglePenaltyMil: DEFAULT_RIGHT_ANGLE_PENALTY_MIL,
  bendPenaltyMil: DEFAULT_BEND_PENALTY_MIL, objective: 'SOFT',
  note: '软代价 = 铜长 + 过孔折算 + 直角折算 + 转角折算；只在通过全部硬检查的方案间排序，残留直角为显式备选，不代表时钟、阻抗或回流路径合格' });
/* 引出档位：F407 实测排针区 IO 需要更长的外引才能绕过既有出口，增加 400/520 两档，仍是有限集合 */
const LEADS = [30, 50, 80, 120, 170, 230, 300, 400, 520];
const OCT = [...Array(8)].map((_, k) => [Math.cos(k * Math.PI / 4), Math.sin(k * Math.PI / 4)]);
const rot45 = (u, s) => [Math.SQRT1_2 * (u[0] - s * u[1]), Math.SQRT1_2 * (s * u[0] + u[1])];

const seg = (net, layerId, a, b, widthMil, anchorMode) => ({ action: 'create_segment',
  parameters: { net, layerId, x1: q(a[0]), y1: q(a[1]), x2: q(b[0]), y2: q(b[1]), widthMil, anchorMode } });
const via = (net, p, diameterMil, holeMil) => ({ action: 'create_via', parameters: { net, x: q(p[0]), y: q(p[1]), diameterMil, holeMil } });

/* ── 逐步检查（与执行器同一套准入） ─────────────────────────── */

function checkStep(board, step, rules) {
  if(step.action==='create_via')return checkVia(board,step.parameters,rules);
  const checked=checkSegment(board,step.parameters,rules,{anchor:step.parameters.anchorMode||'both'}),
    total=postViaNeckBudgetChecks({...board,lines:[...(board.lines||[]),step.parameters]},rules,[step.parameters.net]).filter(c=>c.status==='FAIL');
  if(total.length){checked.checks.push(...total);checked.ok=false;}
  return checked;
}
function applyStep(board, step, id) {
  const o = { ...step.parameters, id };
  return step.action === 'create_via' ? { ...board, vias: [...(board.vias || []), o] } : { ...board, lines: [...(board.lines || []), o] };
}

/** 按顺序在虚拟板上检查并叠加；第一步失败即返回失败步及规则。 */
export function checkSteps(board, steps, rules, tag = 'virtual') {
  let b = board;
  for (const [i, s] of steps.entries()) {
    const r = checkStep(b, s, rules);
    if (!r.ok) return { ok: false, board: b, failedStep: i, failed: r.checks.filter((c) => c.status === 'FAIL') };
    b = applyStep(b, s, tag + '-' + i);
  }
  return { ok: true, board: b };
}

/** 单层候选转为逐命令步骤：前几段接上一段的末端，末段两端都必须接同网铜。 */
function segmentsToSteps(segments) {
  return segments.map((s, i) => seg(s.net, s.layerId, [s.x1, s.y1], [s.x2, s.y2], s.widthMil,
    i === segments.length - 1 ? 'both' : 'start'));
}

/* ── 换层候选：两端在原层引出，经两个过孔在指定层走中段 ─────── */

function padEnd(board, spec, net) {
  const c = (board.components || []).find((x) => x.ref === spec?.ref);
  const p = c?.pads?.find((x) => String(x.padNumber) === String(spec.padNumber) && String(x.net || '') === net);
  return c && p ? { comp: c, pad: p } : null;
}

function ambiguousLongPadAxis(e) {
  const pad=e.pad,comp=e.comp;
  if(![pad?.x,pad?.y,comp?.x,comp?.y].every(Number.isFinite))return null;
  let ux,uy,half,short;
  const poly=pad.polygonPoints;
  if(Array.isArray(poly)&&poly.length>=3&&poly.every(p=>Array.isArray(p)&&p.length>=2&&p.slice(0,2).every(Number.isFinite))){
    let longest=null;
    for(let i=0,j=poly.length-1;i<poly.length;j=i++){
      const dx=poly[i][0]-poly[j][0],dy=poly[i][1]-poly[j][1],length=Math.hypot(dx,dy);
      if(!longest||length>longest.length)longest={length,dx,dy};
    }
    if(!longest||longest.length<1e-6)return null;
    ux=longest.dx/longest.length;uy=longest.dy/longest.length;
    half=Math.max(...poly.map(([x,y])=>Math.abs((x-pad.x)*ux+(y-pad.y)*uy)));
    short=Math.max(...poly.map(([x,y])=>Math.abs(-(x-pad.x)*uy+(y-pad.y)*ux)));
  }else{
    const hw=pad.hw??0,hh=pad.hh??0;
    if(hw>=hh){ux=1;uy=0;half=hw;short=hh;}else{ux=0;uy=1;half=hh;short=hw;}
  }
  const projection=(pad.x-comp.x)*ux+(pad.y-comp.y)*uy;
  if(!(short>0)||half/short<1.5||Math.abs(projection)>=half)return null;
  return {directions:[[ux,uy],[-ux,-uy]],half};
}

/** 引出点与方向：有已覆盖的工程出口时从出口末端出发，否则沿「器件原点→焊盘」吸附到 45° 方向。 */
function launch(e, progress, net, defaultLayer, board) {
  const stem = progress.stems.find((s) => s.kind === 'SIGNAL_STEM' && s.net === net && s.pad === e.comp.ref + ':' + e.pad.padNumber);
  if (stem) {
    const l = stem.parts[stem.parts.length - 1], L = Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
    return { p: stem.exit, u: [(l.x2 - l.x1) / L, (l.y2 - l.y1) / L], layer: l.layer, fromStem: true };
  }
  /* 通孔焊盘贯穿全部铜层：换层段可直接接到焊盘（本端不打孔），也保留原层引出再打孔的形态 */
  const through = !!e.pad.through || Number(e.pad.layerId) === 12;
  const dx = e.pad.x - e.comp.x, dy = e.pad.y - e.comp.y;
  const layer = !through && [1, 2].includes(Number(e.pad.layerId)) ? Number(e.pad.layerId) : defaultLayer;
  /* 引出方向以焊盘真实长轴为准（旋转 LQFP 用中心方向会把线压在邻盘上）；
     方盘或无法判定外侧时退回「器件中心→焊盘」并吸附 45°，仍由准入检查决定 */
  const esc = padEscape(board, { anchor: { kind: 'pad', ref: e.comp.ref, padNumber: e.pad.padNumber } });
  const ambiguousAxis=esc?null:ambiguousLongPadAxis(e);
  const u = esc ? [esc.ux, esc.uy] : ambiguousAxis ? null : (Math.hypot(dx, dy) < 1e-6 ? null
    : OCT.reduce((b, v) => (v[0] * dx + v[1] * dy > b[0] * dx + b[1] * dy ? v : b)));
  return { p: [e.pad.x, e.pad.y], u, axisDirections:ambiguousAxis?.directions,
    padHalf: esc?.half??ambiguousAxis?.half??null, layer, through, fromStem: false, pad: e.pad };
}

/** 有界引出档位。出口末端不再共线延伸（会被原生合并），改为原地打孔或转 45°。 */
function leadOptions(L, viaDiameterMil) {
  const out = L.through ? [{ k: 'thru', d: 0, v: L.p, noVia: true }] : [];
  if (L.fromStem) out.push({ k: 'at-exit', d: 0, v: L.p });
  const dirs = L.axisDirections || (!L.u ? OCT : L.fromStem ? [rot45(L.u, 1), rot45(L.u, -1)] : [L.u, rot45(L.u, 1), rot45(L.u, -1)]);
  const padReach = L.pad ? (L.padHalf ?? Math.max(L.pad.hw ?? 0, L.pad.hh ?? 0)) + viaDiameterMil / 2 : 0;
  for (const [di, u] of dirs.entries()) for (const d of LEADS) {
    if (d <= padReach) continue; /* 不生成盘中孔 */
    out.push({ k: 'd' + di + '-' + d, d, v: [L.p[0] + u[0] * d, L.p[1] + u[1] * d] });
  }
  return out;
}

/** 工程为该焊盘声明的颈缩例外（层、两端距离、长度均满足时）返回最小线宽，否则 null。 */
function neckWidthAt(pad, rules, net, layer, a, b) {
  for (const e of rules.neckExceptions?.[net] || []) {
    if (e.layer !== Number(layer)) continue;
    const within = (x, y) => Math.hypot(x - pad.x, y - pad.y) <= e.maxDistanceMil;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (within(a[0], a[1]) && within(b[0], b[1]) && len <= e.maxLengthMil + 1e-6) return e.minWidthMil;
  }
  return null;
}

function innerShapes(a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], m = Math.min(Math.abs(dx), Math.abs(dy));
  if (Math.abs(dx) < 0.05 || Math.abs(dy) < 0.05 || Math.abs(Math.abs(dx) - Math.abs(dy)) < 0.05) return [{ k: 'straight', pts: [a, b] }];
  /* 45° 折线优先；另给两种轴向 L 形，在斜向通道被占时换一条走廊（同样逐段准入检查） */
  const shapes = [{ k: 'o1', pts: [a, [a[0] + Math.sign(dx) * m, a[1] + Math.sign(dy) * m], b] },
    { k: 'o2', pts: [a, [b[0] - Math.sign(dx) * m, b[1] - Math.sign(dy) * m], b] },
    { k: 'xy', pts: [a, [b[0], a[1]], b] }, { k: 'yx', pts: [a, [a[0], b[1]], b] }];
  return shapes.flatMap(shape => [shape, ...chamferPolylineVariants(shape.pts)
    .map(variant => ({ k: shape.k + '-' + variant.id, pts: variant.points }))]);
}

/**
 * 一条连接的换层候选：两端在原层短引出，过孔，指定层中段（直线或一次 45° 折），过孔，回到原层接终点。
 * 形态按同一软代价排序后逐个做完整逐步检查，找到 count 个合法即停；有形态和时间双重上限。
 */
export function layerChangeCandidates(board, conn, rules, { count = 4, viaPenaltyMil = DEFAULT_VIA_PENALTY_MIL,
  budget = { maxShapes: 300, maxDurationMs: 1500 }, context = createRouteStyleContext(board), boundedFallback = false } = {}) {
  const started = performance.now(), net = String(conn.net || ''), lc = conn.layerChange || {};
  const empty = (reason, message) => ({ ok: false, reason, message, candidates: [] });
  if (!copperLayerSet(rules, board).includes(Number(lc.layerId))) return empty('LAYER_UNAVAILABLE', '实测铜层不含 ' + lc.layerId);
  if ((rules.planeLayers || []).includes(Number(lc.layerId))) return empty('PLANE_LAYER_RESERVED', lc.layerId + ' 层由工程保留为整层平面');
  const progress = fanoutProgress(board, rules, net);
  if (!progress.ok || progress.missing.length) return empty('OUTWARD_FANOUT_PLAN', '先补齐声明的出口再换层');
  const ends = [padEnd(board, conn.from, net), padEnd(board, conn.to, net)];
  if (ends.some((e) => !e)) return empty('ENDPOINT_UNRESOLVED', '起点或终点不是该网焊盘');
  const defaultLayer = conn.layerId || 1;
  const [Lf, Lt] = ends.map((e) => launch(e, progress, net, defaultLayer, board));
  const w = targetWidth(net, rules).widthMil;
  const dia = lc.viaDiameterMil ?? rules.viaDiameterMil, hole = lc.viaHoleMil ?? rules.viaHoleMil;

  const buildSteps = (a, b, mid) => {
    const steps = [];
    /* 引出段落在工程声明的颈缩例外内时用例外线宽（F407 的 U4 电源脚靠此穿过 20mil 邻盘间隙） */
    const wf = Lf.pad ? (neckWidthAt(Lf.pad, rules, net, Lf.layer, Lf.p, a.v) ?? w) : w;
    const wt = Lt.pad ? (neckWidthAt(Lt.pad, rules, net, Lt.layer, b.v, Lt.p) ?? w) : w;
    if (a.d > 0) steps.push(seg(net, Lf.layer, Lf.p, a.v, wf, 'start'));
    if (!a.noVia) steps.push(via(net, a.v, dia, hole));
    for (let i = 1; i < mid.pts.length; i++) steps.push(seg(net, Number(lc.layerId), mid.pts[i - 1], mid.pts[i], w,
      b.noVia && i === mid.pts.length - 1 ? 'both' : 'start'));
    if (!b.noVia) steps.push(via(net, b.v, dia, hole));
    if (b.d > 0) steps.push(seg(net, Lt.layer, b.v, Lt.p, wt, 'both'));
    return steps;
  };
  const combos = [];
  for (const a of leadOptions(Lf, dia)) for (const b of leadOptions(Lt, dia)) {
    if (Math.hypot(a.v[0] - b.v[0], a.v[1] - b.v[1]) < dia + rules.clearanceMil) continue;
    for (const mid of innerShapes(a.v, b.v)) {
      const steps = buildSteps(a, b, mid);
      const lowerBound = routeStyleScore(steps, { viaPenaltyMil, rightAnglePenaltyMil: 0 }).scoreMil;
      combos.push({ a, b, mid, steps, lowerBound });
    }
  }
  // Exposed-corner penalties are nonnegative; only legal contenders need board-aware scoring.
  combos.sort((x, y) => x.lowerBound - y.lowerBound);

  const candidates = [], failures = {};
  let considered = 0, exhausted = false;
  for (const { a, b, mid, steps, lowerBound } of combos) {
    if (candidates.length >= count && lowerBound >= candidates.at(-1).score) break;
    if (considered >= budget.maxShapes || performance.now() - started >= budget.maxDurationMs) { exhausted = true; break; }
    considered++;
    const r = checkSteps(board, steps, rules);
    if (!r.ok) { for (const f of r.failed) failures[f.rule] = (failures[f.rule] || 0) + 1; continue; }
    const style = routeStyleScore(steps, { board, context, viaPenaltyMil });
    candidates.push({ id: 'via-L' + lc.layerId + '-' + a.k + '-' + b.k + '-' + mid.k, kind: 'layer-change', layerId: Number(lc.layerId),
      steps, lengthMil: round(style.lengthMil), vias: style.vias, style, score: style.scoreMil });
    candidates.sort((a, b) => a.score - b.score);
    if (candidates.length > count) candidates.pop();
  }
  const mazeAttempts=[];
  if(!candidates.length&&boundedFallback){
    const endpointLayers=[Lf,Lt].map(L=>L.through?Number(lc.layerId):L.layer);
    const anchors=[Lf,Lt].flatMap((L,i)=>L.fromStem?(board.lines||[]).filter(s=>s.net===net&&s.layerId===L.layer
      &&pointSegmentDistance(...L.p,s.x1,s.y1,s.x2,s.y2)<.001).map(s=>({kind:'line',id:s.id}))
      :[{kind:'pad',ref:ends[i].comp.ref,padNumber:ends[i].pad.padNumber}]);
    const searchBudget=createRoutingSearchBudget();
    for(const grid of [8,12,16]){
      const m=mazeMultilayer(board,rules,net,Lf.p,Lt.p,w,{grid,maxMs:500,maxNodes:30000,maxVias:2,
        startLayer:endpointLayers[0],endLayer:endpointLayers[1],diameterMil:dia,holeMil:hole,anchors,budget:searchBudget,
        extraFit:(_p,_q,L)=>!(rules.planeLayers||[]).includes(L)});
      if(!m.ok){mazeAttempts.push({grid,reason:m.reason,expanded:m.expanded,elapsedMs:m.elapsedMs});continue;}
      const steps=[],pending=[...m.vias];
      for(const s of m.segments){steps.push(seg(net,s.layerId,[s.x1,s.y1],[s.x2,s.y2],s.widthMil,'start'));
        for(let i=pending.length-1;i>=0;i--)if(Math.hypot(pending[i].x-s.x2,pending[i].y-s.y2)<.001){
          const v=pending.splice(i,1)[0];steps.push(via(net,[v.x,v.y],v.diameterMil,v.holeMil));
        }}
      const checked=pending.length?{ok:false,failed:[{rule:'VIA_ORDER'}]}:checkSteps(board,steps,rules);
      mazeAttempts.push({grid,ok:checked.ok,failedRules:checked.failed?.map(f=>f.rule),expanded:m.expanded,elapsedMs:m.elapsedMs});
      if(!checked.ok)continue;
      const style=routeStyleScore(steps,{board,context,viaPenaltyMil});
      candidates.push({id:'bounded-maze-'+grid,kind:'bounded-maze',layerId:Number(lc.layerId),steps,
        lengthMil:round(style.lengthMil),vias:style.vias,style,score:style.scoreMil});break;
    }
  }
  return { ok: candidates.length > 0, candidates, failures, mazeAttempts, scoring: styleScoring(viaPenaltyMil), search: { ...budget, considered, totalShapes: combos.length, exhausted,
    elapsedMs: round(performance.now() - started), scope: '两过孔换层有限形态；耗尽不代表无解' } };
}

/* ── 同模块预演 ─────────────────────────────────────────────── */

function blockingNets(failed, selfNet, groupNets) {
  const nets = new Set();
  for (const f of failed || []) for (const c of f.conflicts || []) {
    const n = String(c.net ?? '');
    if (n && n !== selfNet && groupNets.has(n)) nets.add(n);
  }
  return [...nets];
}

/**
 * 在同一块虚拟板上为一组连接挑选能共存的候选（分支限界，共用长度、过孔和转角软代价）。
 * 每条连接先各自生成有限候选；组合时后选的连接在已叠加的前序铜箔上重新逐步检查。
 * 同时报告「每条都取自己最短候选」是否会互相阻挡，便于说明为什么需要预演。
 */
export function groupPreview(board, req, rules) {
  return withLayoutKeyCache(() => previewGroup(board, req, rules));
}

function previewGroup(board, req, rules) {
  const started = performance.now();
  const context = createRouteStyleContext(board);
  const budget = { maxCombinations: 2000, maxDurationMs: 3000, ...(req.searchBudget || {}) };
  const viaPenaltyMil = req.viaPenaltyMil ?? DEFAULT_VIA_PENALTY_MIL, k = req.count || 4;
  const conns = req.connections.map((c, i) => ({ ...c, id: c.id || c.net + '#' + (i + 1) }));
  const groupNets = new Set(conns.map((c) => String(c.net)));
  const options = [], individual = [], prerequisites = [];

  for (const c of conns) {
    const single = pathCandidates(board, { net: c.net, from: c.from, to: c.to }, rules, { layerId: c.layerId || 1, count: k });
    if (single.fanout || single.reason === 'OUTWARD_FANOUT_PLAN') {
      prerequisites.push({ connection: c.id, net: c.net, reason: single.reason || 'COMPLETE_REQUIRED_OUTWARD_STEM',
        message: single.message || single.note, stems: (single.candidates || []).map((x) => x.pad) });
      options.push([]); individual.push({ connection: c.id, singleLayer: 0, layerChange: 0 }); continue;
    }
    const list = [];
    for (const x of single.candidates || []) {
      const steps = segmentsToSteps(x.segments);
      const style = routeStyleScore(steps, { board, context, viaPenaltyMil });
      if (checkSteps(board, steps, rules).ok) list.push({ id: x.id, kind: 'single-layer', layerId: x.segments[0].layerId,
        steps, lengthMil: round(style.lengthMil), vias: style.vias, style, score: style.scoreMil });
    }
    const singleCount = list.length;
    let lc = null;
    if (c.layerChange) {
      lc = layerChangeCandidates(board, c, rules, { count: k, viaPenaltyMil, context, boundedFallback:true });
      list.push(...lc.candidates);
    }
    list.sort((a, b) => a.score - b.score);
    options.push(list);
    individual.push({ connection: c.id, singleLayer: singleCount, layerChange: lc ? lc.candidates.length : null,
      ...(singleCount ? {} : { singleLayerRejected: single.rejected || [], singleLayerReason: single.reason || null }),
      ...(lc && !lc.ok ? { layerChangeReason: lc.reason || null, layerChangeFailures: lc.failures || {} } : {}) });
  }

  const elapsed = () => round(performance.now() - started);
  if (prerequisites.length) {
    return { ok: false, complete: false, reason: 'OUTWARD_FANOUT_PREREQUISITE', prerequisites, individual, selections: [],
      nextStep: 'COMPLETE_FANOUT_STEMS_FIRST', note: '先用 suggest path 逐条补齐这些网的工程出口，再做同模块预演',
      search: { ...budget, considered: 0, exhausted: false, elapsedMs: elapsed() } };
  }

  /* 贪心对照：每条连接都取自身最短候选，按给定顺序叠加 */
  let greedy = { complete: true }, gb = board;
  for (const [i, c] of conns.entries()) {
    const o = options[i][0];
    if (!o) { greedy = { complete: false, connection: c.id, reason: 'NO_INDIVIDUAL_CANDIDATE' }; break; }
    const r = checkSteps(gb, o.steps, rules);
    if (!r.ok) { greedy = { complete: false, connection: c.id, reason: 'BLOCKED_BY_EARLIER_CHOICE', blockedBy: blockingNets(r.failed, String(c.net), groupNets) }; break; }
    gb = r.board;
  }

  let best = null, partial = { picked: [], score: 0 }, considered = 0, exhausted = false;
  const blocked = conns.map(() => new Set());
  const dfs = (i, b, picked, score) => {
    if (picked.length > partial.picked.length || (picked.length === partial.picked.length && picked.length && score < partial.score)) partial = { picked: [...picked], score };
    if (i === conns.length) { if (!best || score < best.score) best = { picked: [...picked], score }; return; }
    for (const o of options[i]) {
      if (best && score + o.score >= best.score) break; /* 候选已按代价升序 */
      if (considered >= budget.maxCombinations || performance.now() - started >= budget.maxDurationMs) { exhausted = true; return; }
      considered++;
      const r = checkSteps(b, o.steps, rules, conns[i].id);
      if (!r.ok) { for (const n of blockingNets(r.failed, String(conns[i].net), groupNets)) blocked[i].add(n); continue; }
      picked.push(o); dfs(i + 1, r.board, picked, score + o.score); picked.pop();
      if (exhausted) return;
    }
  };
  dfs(0, board, [], 0);

  const chosen = best || partial;
  const selections = chosen.picked.map((o, i) => ({ connection: conns[i].id, net: conns[i].net, from: conns[i].from, to: conns[i].to,
    candidateId: o.id, kind: o.kind, layerId: o.layerId, lengthMil: o.lengthMil, vias: o.vias, style: o.style, score: o.score, steps: o.steps }));
  const unresolved = best ? [] : conns.slice(chosen.picked.length).map((c, j) => {
    const i = chosen.picked.length + j;
    return { connection: c.id, net: c.net, individualCandidates: options[i].length, blockedByGroupNets: [...blocked[i]] };
  });
  return {
    ok: !!best, complete: !!best, selections, unresolved, totalScore: round(chosen.score),
    totalLengthMil: round(selections.reduce((s, x) => s + x.lengthMil, 0)), totalVias: selections.reduce((s, x) => s + x.vias, 0),
    greedy, individual,
    scoring: styleScoring(viaPenaltyMil),
    search: { ...budget, considered, exhausted, elapsedMs: elapsed(), scope: '各连接的有限候选组合；耗尽不代表无解' },
    nextStep: best ? 'EXECUTE_PLAN_STEP_BY_STEP' : exhausted ? 'ADJUST_BUDGET_OR_SPLIT_GROUP' : 'ADD_LAYER_CHANGE_OR_ADJUST_GROUP',
    note: best ? '整组方案未写入 PCB。逐条执行 nextAction，每步之后用 suggest plan_step 取下一步；执行器每步复查实际几何'
      : '没有找到让整组共存的组合；selections 只是前缀局部结果，不生成可执行计划',
  };
}

/* ── 计划文件与逐步续接 ─────────────────────────────────────── */

const planHashOf = (doc) => sha256(stableStringify({ schema: doc.schema, taskId: doc.taskId, baseRevision: doc.baseRevision,
  baseGeometryHash: doc.baseGeometryHash, selections: doc.selections }));
const plansDir = (taskId) => path.join(taskDirs(taskId).candidatesDir, 'group-plans');

export function writeGroupPlan(taskId, { revision, geometryHash, request, selections }) {
  const doc = { schema: GROUP_PLAN_SCHEMA, taskId, createdAt: new Date().toISOString(), baseRevision: revision,
    baseGeometryHash: geometryHash, request, selections };
  doc.planHash = planHashOf(doc);
  fs.mkdirSync(plansDir(taskId), { recursive: true });
  const file = path.join(plansDir(taskId), 'plan-' + doc.planHash.slice(0, 16) + '.json');
  writeJson(file, doc);
  return { file, doc, planHash: doc.planHash };
}

/** 只读取本任务目录下、哈希自洽的计划文件。 */
export function readGroupPlan(taskId, file) {
  const dir = path.resolve(plansDir(taskId)), f = path.resolve(file);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (!norm(f).startsWith(norm(dir + path.sep)) || !fs.existsSync(f)) throw new Error('计划文件必须是本任务 group 预演生成的文件: ' + f);
  const doc = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
  if (doc.schema !== GROUP_PLAN_SCHEMA || doc.taskId !== taskId || planHashOf(doc) !== doc.planHash) throw new Error('计划文件不完整或已被修改');
  return { file: f, doc };
}

/** 该步对象是否已在实际板上（允许原生在交点拆分导线：按采样点覆盖判断）。 */
export function stepPresent(board, step, tol = 0.6) {
  const P = step.parameters;
  if (step.action === 'create_via') {
    const vias=board.vias||[];
    if(vias.some(v=>typeof v.id!=='string'||!v.id)||new Set(vias.map(v=>v.id)).size!==vias.length)return false;
    return vias.filter(v=>requestedViaMatches(v,P)).length===1;
  }
  const lines = (board.lines || []).filter((l) => String(l.net || '') === P.net && Number(l.layerId) === Number(P.layerId)
    && Number(l.widthMil) + 0.005 >= P.widthMil);
  if (!lines.length) return false;
  const L = Math.hypot(P.x2 - P.x1, P.y2 - P.y1), n = Math.max(2, Math.ceil(L / 5));
  for (let i = 0; i <= n; i++) {
    const x = P.x1 + (P.x2 - P.x1) * i / n, y = P.y1 + (P.y2 - P.y1) * i / n;
    if (!lines.some((l) => pointSegmentDistance(x, y, l.x1, l.y1, l.x2, l.y2) <= tol)) return false;
  }
  return true;
}

/**
 * 按实际板找计划里第一条尚未写入的步骤，并把它及其后全部剩余步骤在当前板上重新逐步检查。
 * 后续步骤先于前序步骤出现、或剩余步骤在当前板上已不合法时，拒绝继续，要求重新预演。
 */
export function nextPlanStep(board, doc, rules) {
  const flat = doc.selections.flatMap((s, si) => s.steps.map((step, ti) => ({ si, ti, step, connection: s.connection, stepCount: s.steps.length })));
  const present = flat.map((x) => stepPresent(board, x.step));
  const first = present.indexOf(false);
  if (first < 0) return { ok: true, done: true, planHash: doc.planHash, totalSteps: flat.length,
    note: '计划内对象都已在实际板上；整网是否连通请用 check 或 observe 核对' };
  const vias = board.vias || [];
  const invalidViaIds = vias.some(v => typeof v.id !== 'string' || !v.id)
    || new Set(vias.map(v => v.id)).size !== vias.length;
  // A mismatched or ambiguous native via is a reconciliation issue, not a missing write.
  const conflictingVia = flat.findIndex((x, i) => i >= first && !present[i] && x.step.action === 'create_via'
    && (invalidViaIds || vias.some(v => Math.hypot(v.x - x.step.parameters.x, v.y - x.step.parameters.y) <= .0002)));
  if (conflictingVia >= 0) return { ok: false, reason: 'PLAN_NO_LONGER_LEGAL', planHash: doc.planHash, firstMissing: first,
    failedStep: conflictingVia, failedRules: ['VIA_GEOMETRY'],
    message: '计划过孔位置已有不匹配或无法唯一识别的对象；先对账，不得重复创建' };
  const ahead = flat.slice(first + 1).filter((_, j) => present[first + 1 + j]);
  if (ahead.length) return { ok: false, reason: 'PLAN_OUT_OF_ORDER', planHash: doc.planHash, firstMissing: first,
    message: '计划后续步骤已出现而前序步骤缺失；先对账，再重新预演', aheadSteps: ahead.map((x) => x.connection + '#' + (x.ti + 1)) };
  const remaining = flat.slice(first).map((x) => x.step);
  const r = checkSteps(board, remaining, rules);
  if (!r.ok) return { ok: false, reason: 'PLAN_NO_LONGER_LEGAL', planHash: doc.planHash, firstMissing: first,
    failedStep: first + r.failedStep, failedRules: [...new Set(r.failed.map((f) => f.rule))],
    message: '实际板已变化，剩余步骤不再全部合法；重新做同模块预演' };
  const x = flat[first];
  return { ok: true, done: false, planHash: doc.planHash, connection: x.connection, selectionIndex: x.si, stepIndex: x.ti,
    stepCount: x.stepCount, position: first + 1, totalSteps: flat.length, step: x.step };
}
