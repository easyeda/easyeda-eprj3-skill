/**
 * exits.mjs —— 引脚出口能力与遮挡评估（UR-19）
 *
 * 需求原文：
 *   「对适用周边引脚评估外法线、出口、有限宽度走廊和可用连接方向。
 *     候选应考虑连线距离和后续拥堵；软评分与硬禁区分开，
 *     不能把同一个 400mil 距离推广到所有封装。」
 *   「放得下不等于布得通。关键布局候选可进行有预算的局部试布，
 *     报告通道和出口是否真实可用。」
 *
 * 本模块只回答两个可核实的问题，不做超出证据的承诺：
 *   ① 出口：把器件放到某个位置后，它有网络的引脚朝外还通不通、被谁挡、挡多远。
 *   ② 试探：从某个引脚出发到最近同网伙伴，有没有一条几何上未被异网阻挡的到达方式。
 *
 * 明确不声称：布通保证、载流、阻抗、回流、去耦有效性。这些仍需原生 DRC 与专项验证。
 */
import { padsBBox, rectSegmentDistance, padLayerCompatible } from './geometry.mjs';
import { moveApiPads } from '../workflow/lib/placement-geometry.mjs';
import { probePlacementReachability } from './placement-probe.mjs';

const round = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

/** 器件中心：优先真实外框中心；无焊盘时回退器件原点。 */
export function centerOf(pads, fallback = {}) {
  const box = padsBBox(pads);
  if (box) return { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2, box, source: 'pad-bbox' };
  if (Number.isFinite(fallback.x) && Number.isFinite(fallback.y)) return { x: fallback.x, y: fallback.y, box: null, source: 'origin' };
  return null;
}

/**
 * 引脚的外法线方向：由器件中心指向该引脚并归一化。
 * 周边引脚封装（LQFP/QFP/SOP）上这与真实引脚朝向一致；
 * 对中心散热盘这类无法判定方向的引脚，返回 null 并记录原因，不硬猜。
 */
export function exitDirection(pad, center) {
  if (!center) return null;
  const dx = pad.x - center.x;
  const dy = pad.y - center.y;
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-6)) return null;
  return { dx: dx / len, dy: dy / len, len };
}

/** 焊盘外缘沿法线方向的起点：把轴对齐半宽投影到该方向上。 */
function edgeOffset(pad, dir) {
  const hw = Math.abs(dir.dx) * (pad.hw ?? 0);
  const hh = Math.abs(dir.dy) * (pad.hh ?? 0);
  return Math.max(hw, hh);
}

/** 该焊盘是否属于「有连接意图」的引脚：有网络名即算，虚拟/无网引脚不评估。 */
const hasNet = (p) => p && String(p.net || '').trim().length > 0;

/**
 * 沿法线探测某引脚出口是否被异网铜/焊盘挡住。
 *
 * @returns {{clear:boolean, blocker:(null|object), distanceMil:(null|number), probedMil:number}}
 */
export function probeExit(board, target, pad, dir, { lengthMil = 120, ignoreRef = null } = {}) {
  const ox = pad.x + dir.dx * edgeOffset(pad, dir);
  const oy = pad.y + dir.dy * edgeOffset(pad, dir);
  const tx = ox + dir.dx * lengthMil;
  const ty = oy + dir.dy * lengthMil;
  const corridor = {
    x0: Math.min(ox, tx), x1: Math.max(ox, tx),
    y0: Math.min(oy, ty), y1: Math.max(oy, ty),
  };
  /* 走廊按零宽处理会漏判斜向遮挡，这里按走线半宽适度加宽（不假装是净空检查）。 */
  const w = Math.max(1, (pad.hw ?? 0) > 0 ? Math.min(pad.hw ?? 1, pad.hh ?? 1) : 1);

  let best = null;
  for (const c of board.components || []) {
    if (c.componentId === target.componentId) continue;
    if (ignoreRef && c.ref === ignoreRef) continue;
    if(c.nativeEnvelope&&(![1,2].includes(c.layerId)||c.layerId===pad.layerId||c.pads?.some(q=>q.through))){
      const d=rectSegmentDistanceSafe(c.nativeEnvelope,{x1:ox,y1:oy,x2:tx,y2:ty});
      if(d<=w){const b=c.nativeEnvelope,along=Math.max(0,Math.min(lengthMil,((b.x0+b.x1)/2-ox)*dir.dx+((b.y0+b.y1)/2-oy)*dir.dy));
        const hit={ref:c.ref,kind:'PACKAGE_ENVELOPE',distanceMil:round(along),clearanceMil:round(d)};
        if(!best||hit.distanceMil<best.distanceMil)best=hit;}
    }
    for (const q of c.pads || []) {
      if([1,2].includes(pad.layerId)&&!pad.through&&[1,2,12].includes(q.layerId)&&!padLayerCompatible(q,pad.layerId))continue;
      if (!hasNet(q)) continue;
      /* 同网铜是可以接的目标，不算阻挡 */
      if (String(q.net) === String(pad.net)) continue;
      const padBox = { x0: q.x - (q.hw ?? 0), x1: q.x + (q.hw ?? 0), y0: q.y - (q.hh ?? 0), y1: q.y + (q.hh ?? 0) };
      /* 走廊与焊盘框是否相交：把走廊当作零厚线段，用矩形-线段距离判定 */
      const seg = { x1: ox, y1: oy, x2: tx, y2: ty };
      const d = rectSegmentDistanceSafe(padBox, seg);
      if (d > w) continue;
      const along = Math.hypot(Math.max(0, Math.min(1, ((q.x - ox) * dir.dx + (q.y - oy) * dir.dy) / lengthMil)) * lengthMil, 0);
      const hit = { ref: c.ref, padNumber: q.padNumber, net: q.net, distanceMil: round(along), clearanceMil: round(d) };
      if (!best || (hit.distanceMil ?? Infinity) < (best.distanceMil ?? Infinity)) best = hit;
    }
  }
  return { clear: !best, blocker: best, distanceMil: best?.distanceMil ?? null, probedMil: lengthMil };
}

/** rect-segment 距离：geometry.mjs 的 rectSegmentDistance 需要段为 {x1,y1,x2,y2}。 */
function rectSegmentDistanceSafe(rect, seg) {
  /* 故意不 catch：几何计算抛错说明输入有问题，静默返回 Infinity 会让出口
     永远显示"通畅"，那是假通过。让错误暴露出来比掩盖它安全。 */
  return rectSegmentDistance(rect, seg);
}

/**
 * 评估一个器件放在指定位置时的出口能力。
 *
 * @param board  当前板事实（含其它已放置器件）
 * @param target 被评估器件
 * @param pos    {x, y, rotationDeg?} 候选位置（器件原点平移）
 * @param opts   {lengthMil, minClear}
 */
export function evaluateExits(board, target, pos = {}, { lengthMil = 120, minClear = 0.55 } = {}) {
  const pose={...pos,x:pos.x??target.x,y:pos.y??target.y};
  const pads = moveApiPads(target,pose);
  const center = centerOf(pads, pose);
  if (!center) {
    return { ok: false, reason: 'NO_GEOMETRY', message: '该器件没有可解析焊盘几何，无法评估出口' };
  }

  const perPad = [];
  for (const p of pads) {
    if (!hasNet(p)) continue;
    const dir = exitDirection(p, center);
    if (!dir) {
      perPad.push({ padNumber: p.padNumber, net: p.net, status: 'NO_DIRECTION', reason: '引脚位于器件中心，外法线不可判定' });
      continue;
    }
    const probe = probeExit(board, target, p, dir, { lengthMil });
    perPad.push({
      padNumber: p.padNumber ?? p.k,
      net: p.net,
      status: probe.clear ? 'CLEAR' : 'BLOCKED',
      direction: { dx: round(dir.dx), dy: round(dir.dy) },
      blockedBy: probe.blocker,
      probedMil: probe.probedMil,
    });
  }

  const judged = perPad.filter((p) => p.status === 'CLEAR' || p.status === 'BLOCKED');
  const clear = judged.filter((p) => p.status === 'CLEAR').length;
  const blocked = judged.length - clear;
  const ratio = judged.length ? clear / judged.length : null;
  const blockersOf = (limit = 6) => {
    const seen = new Map();
    for (const p of perPad) {
      if (p.status !== 'BLOCKED' || !p.blockedBy) continue;
      const k = p.blockedBy.ref;
      if (!seen.has(k)) seen.set(k, { ref: k, count: 0, nearestMil: Infinity });
      const e = seen.get(k);
      e.count++;
      if (Number.isFinite(p.blockedBy.distanceMil)) e.nearestMil = Math.min(e.nearestMil, p.blockedBy.distanceMil);
    }
    return [...seen.values()].sort((a, b) => b.count - a.count || a.nearestMil - b.nearestMil)
      .slice(0, limit).map((e) => ({ ...e, nearestMil: Number.isFinite(e.nearestMil) ? round(e.nearestMil) : null }));
  };

  return {
    ok: true,
    total: judged.length,
    clear,
    blocked,
    clearRatio: ratio === null ? null : round(ratio),
    /* 出口过少不是硬违规，而是「布得通风险高」的软指标，交给调用方与模型判断 */
    congestion: ratio === null ? null : round(1 - ratio),
    risky: ratio !== null && ratio < minClear,
    blockers: blockersOf(),
    perPad,
    probedMil: lengthMil,
    scope: '仅评估引脚外法线方向上的异网遮挡；不证明可布通、不替代净空检查与原生 DRC',
  };
}

/**
 * 有预算的局部试布探针：从引脚出发到最近同网伙伴，是否存在几何上未被阻挡的到达方式。
 *
 * 形态集合刻意保持有限且可解释（直连 / 单折 L / 两段绕行），
 * 只作为「这个位置看起来布得通吗」的证据，不写入任何铜箔。
 */
export function probeReachability(board,target,pos={},options={}) {
  return probePlacementReachability(board,target,pos,options);
}
