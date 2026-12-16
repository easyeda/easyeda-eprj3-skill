/** 对齐短段及圆头搭接的实际中线交点；删除经逐盘连接证明的孤立信号铜岛。 */
import { cleanCopper } from './pcb-copper-style.mjs';
import { pcbLocalCheck } from './p2-pcbmaze.mjs';
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { detailedCopperQuality } from './pcb-detail-quality.mjs';
import { repairBareCorners } from './pcb-corner-repair.mjs';
import { powerWidths } from './pcb-power-widths.mjs';
const ends = l => [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
const near = (a, b, e = .0001) => Math.hypot(a.x - b.x, a.y - b.y) <= e;
const size = l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1);
const replaceEnd = (l, old, p) => near(ends(l)[0], old) ? { ...l, x1: p.x, y1: p.y } : { ...l, x2: p.x, y2: p.y };
const cross = (a, b) => {
  const ux = a.x2 - a.x1, uy = a.y2 - a.y1, vx = b.x2 - b.x1, vy = b.y2 - b.y1;
  const det = ux * vy - uy * vx;
  if (Math.abs(det) < 1e-9) return null;
  const t = ((b.x1 - a.x1) * vy - (b.y1 - a.y1) * vx) / det;
  return { x: a.x1 + t * ux, y: a.y1 + t * uy };
};

export function repairCopperContacts(data, accepts, progress = () => {}) {
  let current = { ...data, lines: [...data.lines], vias: [...data.vias] };
  const changes = [], islands = pcbLocalCheck({ ...current, outlineSegs: [] }).orphanCopper;
  const removedIndices = new Set(islands.flatMap(c => c.lineIndices));
  current.lines = current.lines.filter((l, i) => !removedIndices.has(i));
  current.vias = current.vias.filter(v => !islands.some(c => c.net === v.net && c.vias.some(p => near(p, v))));
  if (pcbLocalCheck({ ...current, outlineSegs: [] }).unconnected.length) throw new Error('删除孤岛损害了引脚连接');
  const accept = (proposed, removed, added, reason) => {
    const rest = current.lines.filter(l => !removed.includes(l));
    if (!accepts(added, rest, proposed.vias)) return false;
    const net = added[0].net, foreign = proposed.lines.filter(l => l.net !== net);
    const subset = d => ({ ...d, pads: d.pads.filter(p => p.net === net), vias: d.vias.filter(v => v.net === net), lines: d.lines.filter(l => l.net === net) });
    const prior = subset(current), next = subset(proposed);
    const corners = repairBareCorners(next, (parts, others) => accepts(parts, [...foreign, ...others], proposed.vias));
    next.lines = cleanCopper({ ...next, lines: corners.lines });
    const qa = pcbRouteQuality(prior), qb = pcbRouteQuality(next);
    const da = detailedCopperQuality(prior), db = detailedCopperQuality(next);
    if (qb.non45Lines.length > qa.non45Lines.length || qb.missingCenters.length > qa.missingCenters.length || qb.diffCorners.length > qa.diffCorners.length
      || qb.acuteCorners.length > qa.acuteCorners.length || !db.r4.ok
      || db.r8.dangling.length > da.r8.dangling.length || db.r8.overlaps.length > da.r8.overlaps.length
      || db.r8.duplicates.length > da.r8.duplicates.length || db.r8.zeroLength.length > da.r8.zeroLength.length
      || !powerWidths(next).ok || !pcbLocalCheck({ ...next, outlineSegs: [], netPairs: [] }).ok) return false;
    proposed.lines = [...foreign, ...next.lines];
    current = proposed; changes.push({ reason, removed, added, corners: corners.changes });
    progress({ net, reason, changes: changes.length }); return true;
  };
  // 编辑器getAll会省略≤0.1mil的微段。把两侧长线延到真实交点，不能只在报表中删除微段。
  for (const s of [...current.lines].filter(l => size(l) <= .100001)) {
    if (!current.lines.includes(s)) continue;
    const [a, b] = ends(s);
    const at = p => current.lines.filter(l => l !== s && l.net === s.net && l.layer === s.layer && l.w === s.w && ends(l).some(e => near(e, p)));
    const aa = at(a), bb = at(b);
    if (aa.length !== 1 || bb.length !== 1 || aa[0] === bb[0]) continue;
    const p = cross(aa[0], bb[0]);
    if (!p || !near(p, a, .3) || !near(p, b, .3)) continue;
    const removed = [s, aa[0], bb[0]], added = [replaceEnd(aa[0], a, p), replaceEnd(bb[0], b, p)];
    accept({ ...current, lines: [...current.lines.filter(l => !removed.includes(l)), ...added] }, removed, added, 'micro-segment-to-intersection');
  }
  for (let round = 0; round < 256; round++) {
    let changed = false;
    const degrees = new Map();
    const key = (l, p) => `${l.net}/${l.layer}/${p.x.toFixed(4)}/${p.y.toFixed(4)}`;
    for (const l of current.lines) for (const p of ends(l)) { const k = key(l, p); degrees.set(k, (degrees.get(k) ?? 0) + 1); }
    search: for (const a of current.lines) for (const p of ends(a)) {
      if (degrees.get(key(a, p)) !== 1) continue;
      if (current.pads.some(q => q.net === a.net && (q.through || q.layer === a.layer) && near(q, p, .05))
        || current.vias.some(v => v.net === a.net && near(v, p, .05))) continue;
      for (const b of current.lines.filter(l => l.net === a.net && l.layer === a.layer)) {
        if (b === a || b.net !== a.net || b.layer !== a.layer || b.w !== a.w || size(b) <= .25) continue;
        const q = cross(a, b);
        if (!q || !near(q, p, 1.5)) continue;
        const e = ends(b).find(e => near(q, e, 1.5));
        if (!e || current.pads.some(j => j.net === b.net && near(j, e, .05)) || current.vias.some(v => v.net === b.net && near(v, e, .05))) continue;
        const micro = current.lines.filter(l => l !== a && l !== b && l.net === a.net && l.layer === a.layer
          && size(l) <= .25 && ends(l).some(z => near(z, e)));
        if (current.lines.some(l => l !== b && !micro.includes(l) && l.net === b.net && l.layer === b.layer && ends(l).some(z => near(z, e)))) continue;
        const removed = [a, b, ...micro], added = [replaceEnd(a, p, q), replaceEnd(b, e, q)];
        if (accept({ ...current, lines: [...current.lines.filter(l => !removed.includes(l)), ...added] }, removed, added, 'endcap-gap-to-intersection')) {
          changed = true; break search;
        }
      }
    }
    if (!changed) break;
  }
  return { lines: current.lines, vias: current.vias, islands, changes };
}
