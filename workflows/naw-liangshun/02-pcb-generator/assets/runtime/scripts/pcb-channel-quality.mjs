/** pcb-channel-quality.mjs —— R9/R10/R11 可测验证口径（t37 F6；2026-10-13 门禁收紧）
    R9  差分主通道：同宽、平行段边缘间距【全量样本】≥ minEdgeGapMil（取机读规则 R9.minEdgeGapMil=8，
        取消旧「7.5–8.5mil 带内 80% 样本」放宽）、成对转弯对应（40mil 近邻）；主通道不足判 NOT_VERIFIED。
        sameViaCount / sameLayerSequence 无自动检查器 → 子项 NOT_VERIFIED，gate 上限 NOT_VERIFIED（不得 PASS）。
    R10 用途性：悬空短截、180° 折返可数，零违规；同网回环（unnecessaryLoops）无自动检查器 → 子项 NOT_VERIFIED，
        gate 上限 NOT_VERIFIED（零违例也不再 PASS）。
    R11 平行通道有序：差分组/SDIO 组内异网同层交越计数；channelOrderSwaps 无自动检查器 → 子项 NOT_VERIFIED，
        gate 上限 NOT_VERIFIED。
    原则：只做几何可测项；已实现子项违例 → FAIL；已实现子项全过但存在无检查器子项 → 如实 NOT_VERIFIED，不折算通过。 */
import { qualityRulesConfig } from './pcb-rules.mjs';

const r9Requirement = qualityRulesConfig.rules.find(r => r.id === 'R9').requirement;
const minEdgeGapMil = r9Requirement.minEdgeGapMil;
const band = [r9Requirement.edgeGapTargetMil - r9Requirement.maxDeviationMil,
  r9Requirement.edgeGapTargetMil + r9Requirement.maxDeviationMil];

const distPtSeg = (x, y, l) => {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
  const t = den ? Math.max(0, Math.min(1, ((x - l.x1) * dx + (y - l.y1) * dy) / den)) : 0;
  return Math.hypot(x - l.x1 - t * dx, y - l.y1 - t * dy);
};
const segLen = (l) => Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
const key = (x, y) => `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}`;

function pairChannel(a, b, lines) {
  const la = lines.filter(l => l.net === a), lb = lines.filter(l => l.net === b);
  const widths = [...new Set([...la, ...lb].map(l => Math.round(l.w * 100) / 100))];
  let parallelOverlap = 0;
  const gaps = [];
  for (const sa of la) {
    const laLen = segLen(sa);
    if (laLen < 5) continue;
    for (const sb of lb) {
      if (sb.layer !== sa.layer) continue;
      const lbLen = segLen(sb);
      if (lbLen < 5) continue;
      const ux = (sa.x2 - sa.x1) / laLen, uy = (sa.y2 - sa.y1) / laLen;
      const vx = (sb.x2 - sb.x1) / lbLen, vy = (sb.y2 - sb.y1) / lbLen;
      const cross = Math.abs(ux * vy - uy * vx);
      if (cross > 0.02) continue;                      // 非平行
      const d = distPtSeg(sb.x1, sb.y1, sa);
      const d2 = distPtSeg(sb.x2, sb.y2, sa);
      const axisGap = (d + d2) / 2 - sa.w / 2 - sb.w / 2;
      if (axisGap < 0 || axisGap > 40) continue;
      // 投影重叠长度
      const p1 = (sb.x1 - sa.x1) * ux + (sb.y1 - sa.y1) * uy;
      const p2 = (sb.x2 - sa.x1) * ux + (sb.y2 - sa.y1) * uy;
      const lo = Math.max(0, Math.min(p1, p2)), hi = Math.min(laLen, Math.max(p1, p2));
      const ov = hi - lo;
      if (ov <= 2) continue;
      parallelOverlap += ov;
      gaps.push(+axisGap.toFixed(2));
    }
  }
  // 成对转弯对应：折点近邻配对（≤40mil）
  const turnsOf = (net) => {
    const out = [];
    const segs = lines.filter(l => l.net === net && segLen(l) > 2);
    for (const s of segs) for (const [x1, y1, x2, y2] of [[s.x1, s.y1, s.x2, s.y2], [s.x2, s.y2, s.x1, s.y1]]) {
      const nxt = segs.find(t => t !== s && Math.abs(t.x1 - x1) < 0.6 && Math.abs(t.y1 - y1) < 0.6)
        || segs.find(t => t !== s && Math.abs(t.x2 - x1) < 0.6 && Math.abs(t.y2 - y1) < 0.6);
      if (!nxt) continue;
      const ax = x1 === s.x1 ? s.x2 - s.x1 : s.x1 - s.x1, ay = x1 === s.x1 ? s.y2 - s.y1 : s.y1 - s.y1;
      const bx = (Math.abs(nxt.x1 - x1) < 0.6 ? nxt.x2 : nxt.x1) - x1;
      const by = (Math.abs(nxt.y1 - y1) < 0.6 ? nxt.y2 : nxt.y1) - y1;
      const dot = (ax * bx + ay * by) / ((Math.hypot(ax, ay) || 1) * (Math.hypot(bx, by) || 1));
      if (dot < 0.98) out.push({ x: x1, y: y1 });       // 有拐角
    }
    return out;
  };
  const ta = turnsOf(a), tb = turnsOf(b);
  let paired = 0;
  for (const t of ta) if (tb.some(u => Math.hypot(u.x - t.x, u.y - t.y) <= 40)) paired++;
  const gapsSorted = gaps.slice().sort((x, y) => x - y);
  const belowMin = gaps.filter(g => g < minEdgeGapMil).length;
  return { a, b, widths, parallelOverlapMil: +parallelOverlap.toFixed(1),
    gapSamples: gaps.length, gapMinMil: gapsSorted[0] ?? null, gapMaxMil: gapsSorted.at(-1) ?? null,
    gapMedianMil: gapsSorted[Math.floor(gapsSorted.length / 2)] ?? null,
    gapRuleMil: minEdgeGapMil,
    gapBelowMinCount: belowMin,
    gapOk: gaps.length > 0 && belowMin === 0,
    gapInTargetBandPct: gaps.length
      ? +(gaps.filter(g => g >= band[0] && g <= band[1]).length / gaps.length * 100).toFixed(1) : null,
    turnsA: ta.length, turnsB: tb.length, pairedTurns: paired,
    measurable: parallelOverlap >= 100 };
}

export function channelQuality(data) {
  const diffNets = [...new Set([...(qualityRulesConfig.rules.find(r => r.id === 'R1').scope.nets || []), ...(data.differentialNets || [])])];
  const pairs = Array.from({ length: diffNets.length / 2 }, (_, i) => diffNets.slice(i * 2, i * 2 + 2));
  /* R9：已实现子项 = 同宽 / 边缘间距全量≥minEdgeGapMil / 成对转弯；sameViaCount、sameLayerSequence 无检查器 */
  const r9pairs = pairs.map(([a, b]) => pairChannel(a, b, data.lines));
  const measurable = r9pairs.filter(p => p.measurable);
  const r9WidthOk = measurable.length > 0 && measurable.every(p => p.widths.length === 1);
  const r9GapOk = measurable.length > 0 && measurable.every(p => p.gapOk);
  const r9TurnsOk = measurable.length > 0 && measurable.every(p => p.pairedTurns >= Math.min(p.turnsA, p.turnsB) * 0.8);
  const r9ImplementedOk = r9WidthOk && r9GapOk && r9TurnsOk;
  const r9SubChecks = [
    { name: 'sameWidth（同宽）', autoChecked: true,
      status: measurable.length ? (r9WidthOk ? 'PASS' : 'FAIL') : 'NOT_VERIFIED' },
    { name: `edgeGap≥${minEdgeGapMil}mil（全量样本；带内放宽已取消）`, autoChecked: true,
      status: measurable.length ? (r9GapOk ? 'PASS' : 'FAIL') : 'NOT_VERIFIED' },
    { name: 'pairedTurns（成对转弯，40mil 近邻对应）', autoChecked: true,
      status: measurable.length ? (r9TurnsOk ? 'PASS' : 'FAIL') : 'NOT_VERIFIED' },
    { name: 'sameViaCount', autoChecked: false, status: 'NOT_VERIFIED',
      reason: '该子项无自动检查器（逐对过孔数读回未接入），gate 不得 PASS' },
    { name: 'sameLayerSequence', autoChecked: false, status: 'NOT_VERIFIED',
      reason: '该子项无自动检查器（层序读回未接入），gate 不得 PASS' },
  ];
  const r9 = measurable.length
    ? { status: r9ImplementedOk ? 'NOT_VERIFIED' : 'FAIL',
        scope: '可测差分主通道（平行重叠≥100mil）', measurable: measurable.length, pairs: r9pairs,
        subChecks: r9SubChecks,
        reason: r9ImplementedOk
          ? `已实现子项（同宽/边缘间距≥${minEdgeGapMil}mil 全量/成对转弯）全部通过，但 sameViaCount/sameLayerSequence 无自动检查器 → gate 上限 NOT_VERIFIED，不折算 PASS`
          : '已实现子项存在违例（同宽/边缘间距/成对转弯），详见 pairs 与 subChecks',
        note: `边缘间距按机读规则 R9.minEdgeGapMil=${minEdgeGapMil}mil 逐对全量判定；目标带 ${band[0]}–${band[1]}mil 仅作观测统计；不可测对不折算通过` }
    : { status: 'NOT_VERIFIED', scope: '无平行重叠≥100mil 的可测主通道', pairs: r9pairs,
        subChecks: r9SubChecks, reason: '通道级成对等距证明不可得，如实 NOT_VERIFIED', note: '不可测时不折算通过' };
  /* R10：悬空短截 / 180° 折返可测；同网回环无检查器 */
  const dangling = [], backtracks = [];
  const byNet = new Map();
  for (const l of data.lines) { if (!byNet.has(l.net)) byNet.set(l.net, []); byNet.get(l.net).push(l); }
  for (const [net, segs] of byNet) {
    const ends = new Map();
    for (const s of segs) for (const [x, y] of [[s.x1, s.y1], [s.x2, s.y2]]) {
      const k = key(x, y); if (!ends.has(k)) ends.set(k, { x, y, n: 0, vias: 0, pads: 0 }); ends.get(k).n++;
    }
    for (const v of data.vias.filter(v => v.net === net)) {
      const k = key(v.x, v.y); if (!ends.has(k)) ends.set(k, { x: v.x, y: v.y, n: 0, vias: 0, pads: 0 }); ends.get(k).vias++;
    }
    for (const p of data.pads.filter(p => p.net === net)) {
      for (const e of ends.values()) {
        if (Math.hypot(e.x - p.x, e.y - p.y) <= 0.05) e.pads++;
      }
    }
    for (const e of ends.values()) {
      if (e.n === 1 && e.vias === 0 && e.pads === 0) dangling.push({ net, x: e.x, y: e.y });
    }
    for (const s of segs) {
      const mid = segs.find(t => t !== s && Math.abs(t.x1 - s.x2) < 0.6 && Math.abs(t.y1 - s.y2) < 0.6);
      if (!mid) continue;
      const ax = s.x1 - s.x2, ay = s.y1 - s.y2, bx = mid.x2 - mid.x1, by = mid.y2 - mid.y1;
      const dot = (ax * bx + ay * by) / ((Math.hypot(ax, ay) || 1) * (Math.hypot(bx, by) || 1));
      if (dot > 0.999 && Math.hypot(mid.x2 - s.x1, mid.y2 - s.y1) < Math.hypot(ax, ay)) {
        backtracks.push({ net, at: [s.x2, s.y2] });
      }
    }
  }
  const r10Clean = dangling.length === 0 && backtracks.length === 0;
  const r10 = { status: r10Clean ? 'NOT_VERIFIED' : 'FAIL',
    danglingStubs: dangling.length, backtracks: backtracks.length,
    subChecks: [
      { name: 'unnecessaryStubs（悬空短截=0）', autoChecked: true, status: dangling.length === 0 ? 'PASS' : 'FAIL' },
      { name: 'unnecessaryBacktracks（180° 折返=0）', autoChecked: true, status: backtracks.length === 0 ? 'PASS' : 'FAIL' },
      { name: 'unnecessaryLoops（同网回环=0）', autoChecked: false, status: 'NOT_VERIFIED',
        reason: '该子项无自动检查器（同网回环检测未接入），gate 不得 PASS' },
    ],
    samples: [...dangling.slice(0, 4), ...backtracks.slice(0, 4)],
    reason: r10Clean
      ? '悬空短截/180° 折返为 0，但同网回环无自动检查器 → gate 上限 NOT_VERIFIED，不折算 PASS'
      : '悬空短截或 180° 折返违例，详见 samples' };
  /* R11：组内异网同层交越可测；channelOrderSwaps 无检查器 */
  const groups = pairs.map(([a, b]) => [a, b]);
  const r7 = qualityRulesConfig.rules.find(r => r.id === 'R7').requirement;
  const equalGroups = data.equalLengthGroups || r7.groups || [];
  const sdioNets = [...new Set(equalGroups.flatMap(p => p.segments.map(s => s.net)))];
  if (sdioNets.length >= 2) groups.push(sdioNets);
  let crossings = 0;
  const crossSamples = [];
  for (const g of groups) {
    const segs = data.lines.filter(l => g.includes(l.net));
    for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i], b = segs[j];
      if (a.net === b.net || a.layer !== b.layer) continue;
      const d1 = (b.x2 - b.x1) * (a.y1 - b.y1) - (b.y2 - b.y1) * (a.x1 - b.x1);
      const d2 = (b.x2 - b.x1) * (a.y2 - b.y1) - (b.y2 - b.y1) * (a.x2 - b.x1);
      const d3 = (a.x2 - a.x1) * (b.y1 - a.y1) - (a.y2 - a.y1) * (b.x1 - a.x1);
      const d4 = (a.x2 - a.x1) * (b.y2 - a.y1) - (a.y2 - a.y1) * (b.x2 - a.x1);
      if (((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0))) {
        crossings++;
        if (crossSamples.length < 6) crossSamples.push({ a: a.net, b: b.net, layer: a.layer });
      }
    }
  }
  const r11 = { status: crossings === 0 ? 'NOT_VERIFIED' : 'FAIL', groupCrossings: crossings,
    groups: groups.map(g => g.join('/')), samples: crossSamples,
    subChecks: [
      { name: 'avoidableCrossings（组内异网同层交越=0）', autoChecked: true, status: crossings === 0 ? 'PASS' : 'FAIL' },
      { name: 'channelOrderSwaps（通道顺序交换=0）', autoChecked: false, status: 'NOT_VERIFIED',
        reason: '该子项无自动检查器（通道顺序交换检测未接入），gate 不得 PASS' },
    ],
    reason: crossings === 0
      ? '同层交越为 0，但 channelOrderSwaps 无自动检查器 → gate 上限 NOT_VERIFIED，不折算 PASS'
      : '组内存在异网同层交越，详见 samples',
    note: '同层交越=组内异网线段相交；channelOrderSwaps 未接入，通道有序性证明只能人工评审' };
  return { r9, r10, r11 };
}
