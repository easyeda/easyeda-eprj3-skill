/** 局部改接裸露折角；候选必须保持盘心、实体连通、电源宽度及原有分支。 */
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { detailedCopperQuality } from './pcb-detail-quality.mjs';
import { pcbLocalCheck } from './p2-pcbmaze.mjs';
import { powerWidths } from './pcb-power-widths.mjs';
import { cleanCopper } from './pcb-copper-style.mjs';
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const endpoints = l => [{ x: l.x1, y: l.y1 }, { x: l.x2, y: l.y2 }];
const segments = (ps, l) => ps.slice(1).map((p, i) => ({ net: l.net, layer: l.layer, w: l.w,
  x1: ps[i].x, y1: ps[i].y, x2: p.x, y2: p.y })).filter(l => Math.hypot(l.x2 - l.x1, l.y2 - l.y1) > .01);
const doglegs = (a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.min(Math.abs(dx), Math.abs(dy));
  return [[a, { x: a.x + Math.sign(dx) * d, y: a.y + Math.sign(dy) * d }, b],
    [a, { x: b.x - Math.sign(dx) * d, y: b.y - Math.sign(dy) * d }, b]];
};

export function repairBareCorners(data, accepts, routeFallback) {
  let lines = [...data.lines];
  const changes = [], skipped = [];
  const q = pcbRouteQuality(data);
  const bad = [...new Map([...q.diffCorners, ...q.acuteCorners].map(c => [`${c.net}/${c.layer}/${c.x}/${c.y}`, c])).values()];
  for (const c of bad) {
    const incident = lines.filter(l => l.net === c.net && l.layer === c.layer && endpoints(l).some(p => distance(p, c) < .01));
    const choices = [];
    if (incident.length === 2 && incident[0].w === incident[1].w) {
      const [a, b] = incident.map(l => endpoints(l).find(p => distance(p, c) >= .01));
      choices.push(...doglegs(a, b).map(ps => ({ removed: incident, parts: segments(ps, incident[0]) })));
      const la = distance(a, c), lb = distance(b, c);
      for (const size of [Math.min(8, la / 3, lb / 3), 4, 2, 1, .5]) {
        if (size >= Math.min(la, lb)) continue;
        const pa = { x: c.x + (a.x - c.x) * size / la, y: c.y + (a.y - c.y) * size / la };
        const pb = { x: c.x + (b.x - c.x) * size / lb, y: c.y + (b.y - c.y) * size / lb };
        choices.push({ removed: incident, parts: segments([a, pa, pb, b], incident[0]) });
      }
    } else if (incident.length >= 3 && q.acuteCorners.some(n => n.net === c.net && n.layer === c.layer && distance(n, c) < .01)) {
      for (const l of incident) {
        const b = endpoints(l).find(p => distance(p, c) >= .01);
        if (Math.abs(b.x - c.x) < .01 || Math.abs(b.y - c.y) < .01) continue;
        for (const p of [{ x: c.x, y: b.y }, { x: b.x, y: c.y }])
          choices.push({ removed: [l], parts: segments([c, p, b], l) });
      }
    } else if (incident.length === 3) {
      // 重复接口引脚仍须实际连接；把裸露T支路串接到已有孔，逐网验证后才接受。
      for (const l of incident) {
        const a = endpoints(l).find(p => distance(p, c) >= .01);
        if (!data.vias.some(v => v.net === c.net && distance(v, a) < .01)) continue;
        const targets = data.vias.filter(v => v.net === c.net && distance(v, a) > .01)
          .sort((b, v) => distance(a, b) - distance(a, v));
        // 已有通孔可以直接接其他信号层，不新增孔、不占Inner1主地层。
        for (const layer of [...new Set([c.layer, 1, 2, 16])]) for (const b of targets) {
          if (lines.filter(line => line.net === c.net && line.layer === layer
            && endpoints(line).some(p => distance(p, b) < .01)).length > 1) continue;
          const options = doglegs(a, b).map(ps => ({ removed: [l], parts: segments(ps, { ...l, layer }) }));
          choices.push(...options);
          const rest = lines.filter(line => line !== l);
          if (layer === 16 && routeFallback && !options.some(option => accepts(option.parts, rest))) {
            const parts = routeFallback({ net: l.net, layer, w: l.w, a, b }, rest);
            if (parts?.length) choices.push({ removed: [l], parts });
          }
        }
      }
    }
    let accepted = false;
    const failures = { clearance: 0, angles: 0, geometry: 0, connectivity: 0 };
    for (const candidate of choices) {
      const rest = lines.filter(l => !candidate.removed.includes(l));
      if (!accepts(candidate.parts, rest)) { failures.clearance++; continue; }
      const prior = { ...data, lines: lines.filter(l => l.net === c.net), pads: data.pads.filter(p => p.net === c.net), vias: data.vias.filter(v => v.net === c.net) };
      const next = { ...prior, lines: [...rest.filter(l => l.net === c.net), ...candidate.parts] };
      next.lines = cleanCopper(next);
      const qa = pcbRouteQuality(prior), qb = pcbRouteQuality(next), da = detailedCopperQuality(prior), db = detailedCopperQuality(next);
      if (qb.diffCorners.length > qa.diffCorners.length || qb.acuteCorners.length > qa.acuteCorners.length
        || qb.diffCorners.length + qb.acuteCorners.length >= qa.diffCorners.length + qa.acuteCorners.length) { failures.angles++; continue; }
      if (qb.non45Lines.length > qa.non45Lines.length || qb.missingCenters.length > qa.missingCenters.length || !db.r4.ok
        || db.r8.dangling.length > da.r8.dangling.length || db.r8.overlaps.length > da.r8.overlaps.length
        || !powerWidths(next).ok) { failures.geometry++; continue; }
      if (pcbLocalCheck({ ...next, outlineSegs: [] }).unconnected.length) { failures.connectivity++; continue; }
      lines = [...rest.filter(l => l.net !== c.net), ...next.lines];
      changes.push({ node: c, removed: candidate.removed, added: candidate.parts });
      accepted = true; break;
    }
    if (!accepted) skipped.push({ node: c, degree: incident.length, candidates: choices.length, failures });
  }
  return { lines, changes, skipped };
}
