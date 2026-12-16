/** 偏移平行铜合为单条实际路径；盘心、分支、间距和真实连通均须验证。 */
import { segmentPadDistance, padDist, distSegSeg, pcbLocalCheck } from './p2-pcbmaze.mjs';
import { detailedCopperQuality } from './pcb-detail-quality.mjs';
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { powerWidths } from './pcb-power-widths.mjs';
import { cleanCopper } from './pcb-copper-style.mjs';
const ends = l => [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];

export function repairOffsetOverlaps(data, accepts) {
  let lines = [...data.lines];
  const changes = [];
  let skipped = [];
  for (;;) {
    let changed = false;
    skipped = [];
    for (const overlap of detailedCopperQuality({ ...data, lines }).r8.overlaps) {
      const { a, b } = overlap;
      if (a.w !== b.w) continue;
      const sub = { pads: data.pads.filter(p => p.net === a.net), vias: data.vias.filter(v => v.net === a.net), lines: lines.filter(l => l.net === a.net) };
      const dx = a.x2 - a.x1, dy = a.y2 - a.y1, length = Math.hypot(dx, dy);
      const project = p => ((p.x - a.x1) * dx + (p.y - a.y1) * dy) / length;
      const cluster = new Set([a, b]);
      for (;;) {
        const span = [...cluster].flatMap(ends).map(project), lo = Math.min(...span), hi = Math.max(...span);
        const next = sub.lines.filter(l => !cluster.has(l) && l.layer === a.layer && l.w === a.w
          && Math.abs(dx * (l.y2 - l.y1) - dy * (l.x2 - l.x1)) < .001
          && Math.abs((l.x1 - a.x1) * dy - (l.y1 - a.y1) * dx) / length <= 1.01
          && Math.min(...ends(l).map(project)) <= hi + 1 && Math.max(...ends(l).map(project)) >= lo - 1);
        if (!next.length) break;
        for (const l of next) cluster.add(l);
      }
      const touchingPads = sub.pads.filter(p => p.multi && (p.through || p.layer === a.layer)
        && [...cluster].some(l => segmentPadDistance(l, p) <= l.w / 2));
      const rest = lines.filter(l => !cluster.has(l));
      // 铜宽内自搭接的自由端不是真实出口，不能合并后把它保留成盘外悬空短桩。
      const ports = [...cluster].flatMap(l => ends(l).filter(q => touchingPads.some(p => padDist(q.x, q.y, p) <= .01)
        || sub.vias.some(v => Math.hypot(v.x - q.x, v.y - q.y) <= (v.diameter ?? 24) / 2 + l.w / 2)
        || rest.some(r => r.net === l.net && r.layer === l.layer
          && distSegSeg(q.x, q.y, q.x, q.y, r.x1, r.y1, r.x2, r.y2) < (r.w + l.w) / 2 - .01)));
      const points = [...ports.map(q => touchingPads.find(p => padDist(q.x, q.y, p) <= .01) ?? q), ...touchingPads];
      if (points.length < 2) continue;
      points.sort((p, q) => (p.x - q.x) * dx + (p.y - q.y) * dy);
      const start = points[0], end = points.at(-1), deltaX = end.x - start.x, deltaY = end.y - start.y;
      const d = Math.min(Math.abs(deltaX), Math.abs(deltaY));
      const options = [[start, { x: start.x + Math.sign(deltaX) * d, y: start.y + Math.sign(deltaY) * d }, end],
        [start, { x: end.x - Math.sign(deltaX) * d, y: end.y - Math.sign(deltaY) * d }, end]];
      const anchors = points.filter((p, i) => !i || Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y) > .05);
      // 不能合并时吞掉中间盘心。细微对角偏差在盘外用两处135度折线补齐，避免≤0.1mil失效微段。
      for (const mode of ['first', 'last', .25, 1 / 3, .5]) {
        const ps = [anchors[0]];
        for (const z of anchors.slice(1)) {
          const p = ps.at(-1), dx = z.x - p.x, dy = z.y - p.y, sx = Math.sign(dx), sy = Math.sign(dy);
          const dd = Math.min(Math.abs(dx), Math.abs(dy));
          if (mode === 'first') ps.push({ x: p.x + sx * dd, y: p.y + sy * dd }, z);
          else if (mode === 'last') ps.push({ x: z.x - sx * dd, y: z.y - sy * dd }, z);
          else if (dd > 2 && Math.abs(Math.abs(dx) - Math.abs(dy)) > .001) {
            const bigX = Math.abs(dx) > Math.abs(dy), base = dd - .5;
            const q = { x: p.x + sx * base * mode, y: p.y + sy * base * mode };
            const extra = Math.abs(Math.abs(dx) - Math.abs(dy)) + .5;
            const r = { x: q.x + (bigX ? sx * extra : 0), y: q.y + (bigX ? 0 : sy * extra) };
            const s = { x: r.x + sx * base * (1 - mode) / 2, y: r.y + sy * base * (1 - mode) / 2 };
            const t = { x: s.x + (bigX ? 0 : sx * .5), y: s.y + (bigX ? sy * .5 : 0) };
            ps.push(q, r, s, t, z);
          } else ps.push({ x: p.x + sx * dd, y: p.y + sy * dd }, z);
        }
        options.push(ps);
      }
      const priorGeometry = pcbRouteQuality(sub), priorDetail = detailedCopperQuality(sub);
      const failures = [];
      for (const ps of options) {
        const parts = ps.slice(1).map((p, i) => ({ net: a.net, layer: a.layer, w: a.w,
          x1: ps[i].x, y1: ps[i].y, x2: p.x, y2: p.y })).filter(l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) > .01);
        if (!accepts(parts, rest)) { failures.push({ stage: 'clearance', parts }); continue; }
        const next = { ...sub, lines: [...rest.filter(l => l.net === a.net), ...parts] };
        next.lines = cleanCopper(next);
        const geometry = pcbRouteQuality(next), detail = detailedCopperQuality(next);
        const check = pcbLocalCheck({ ...next, outlineSegs: [] });
        if (detail.r8.overlaps.length >= priorDetail.r8.overlaps.length || !detail.r4.ok
          || detail.r8.dangling.length > priorDetail.r8.dangling.length
          || geometry.missingCenters.length > priorGeometry.missingCenters.length
          || geometry.diffCorners.length > priorGeometry.diffCorners.length || geometry.acuteCorners.length > priorGeometry.acuteCorners.length
          || !powerWidths(next).ok || check.unconnected.length) {
          failures.push({ stage: 'quality', parts, overlaps: detail.r8.overlaps.length, r4: detail.r4,
            dangling: detail.r8.dangling, missingCenters: geometry.missingCenters, acute: geometry.acuteCorners,
            differential: geometry.diffCorners, unconnected: check.unconnected });
          continue;
        }
        lines = [...rest.filter(l => l.net !== a.net), ...next.lines];
        changes.push({ net: a.net, removed: [...cluster], added: parts, overlapMil: overlap.lengthMil });
        changed = true; break;
      }
      if (!changed) skipped.push({ a, b, failures });
      if (changed) break;
    }
    if (!changed) return { lines, changes, skipped, quality: detailedCopperQuality({ ...data, lines }) };
  }
}
