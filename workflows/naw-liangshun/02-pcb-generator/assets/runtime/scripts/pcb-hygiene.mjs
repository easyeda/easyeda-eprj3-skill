/** 删除真实冗余铜时保留盘心、铜宽T接与逐网物理连接；不能按投影重叠盲删。 */
import { detailedCopperQuality } from './pcb-detail-quality.mjs';
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { pcbLocalCheck } from './p2-pcbmaze.mjs';
import { powerWidths } from './pcb-power-widths.mjs';

export function cleanCopperHygiene(data, progress = () => {}) {
  let lines = [...data.lines];
  const changes = [];
  const subset = (net, ls) => ({ pads: data.pads.filter(p => p.net === net),
    lines: ls.filter(l => l.net === net), vias: data.vias.filter(v => v.net === net), outlineSegs: [] });
  const remove = (line, reason) => {
    const rest = lines.filter(l => l !== line), a = subset(line.net, lines), b = subset(line.net, rest);
    const qa = pcbRouteQuality(a), qb = pcbRouteQuality(b), da = detailedCopperQuality(a), db = detailedCopperQuality(b);
    if (qb.missingCenters.length > qa.missingCenters.length || qb.diffCorners.length > qa.diffCorners.length
      || qb.acuteCorners.length > qa.acuteCorners.length || db.r4.bendsInPad.length > da.r4.bendsInPad.length
      || db.r4.offCenterTerminations.length > da.r4.offCenterTerminations.length
      || db.r4.endpointsOutsidePadShape.length > da.r4.endpointsOutsidePadShape.length
      || db.r8.dangling.length > da.r8.dangling.length
      || powerWidths(b).violations.length > powerWidths(a).violations.length
      || pcbLocalCheck(b).unconnected.length) return false;
    lines = rest;
    changes.push({ reason, removed: line });
    progress({ changed: changes.length, reason, net: line.net });
    return true;
  };
  while (true) {
    const detail = detailedCopperQuality({ ...data, lines }), q = detail.r8;
    if ([...q.zeroLength, ...q.duplicates].some(l => remove(l, 'zero-or-duplicate'))) continue;
    if (q.dangling.some(d => remove(d.line, 'unconnected-stub'))) continue;
    const nearPadStubs = detail.r4.endpointsOutsidePadShape.flatMap(p => lines.filter(l => l.net === p.net
      && l.layer === p.layer && [[l.x1, l.y1], [l.x2, l.y2]].some(([x, y]) => Math.hypot(x - p.x, y - p.y) < .01)));
    if (nearPadStubs.some(l => remove(l, 'unconnected-near-pad-stub'))) continue;
    const geometry = pcbRouteQuality({ ...data, lines });
    let junctionRemoved = false;
    for (const c of [...geometry.diffCorners, ...geometry.acuteCorners]) {
      const subsetData = subset(c.net, lines), before = pcbRouteQuality(subsetData);
      const candidates = subsetData.lines.filter(l => l.layer === c.layer
        && [[l.x1, l.y1], [l.x2, l.y2]].some(([x, y]) => Math.hypot(x - c.x, y - c.y) < .01))
        .sort((a, b) => Math.hypot(a.x2 - a.x1, a.y2 - a.y1) - Math.hypot(b.x2 - b.x1, b.y2 - b.y1));
      for (const l of candidates) {
        const after = pcbRouteQuality({ ...subsetData, lines: subsetData.lines.filter(q => q !== l) });
        if (after.diffCorners.length + after.acuteCorners.length >= before.diffCorners.length + before.acuteCorners.length) continue;
        if (remove(l, 'redundant-junction-branch')) { junctionRemoved = true; break; }
      }
      if (junctionRemoved) break;
    }
    if (junctionRemoved) continue;
    let changed = false;
    for (const o of q.overlaps) {
      const pair = [o.a, o.b].sort((a, b) => Math.hypot(a.x2 - a.x1, a.y2 - a.y1) - Math.hypot(b.x2 - b.x1, b.y2 - b.y1));
      if (pair.some(l => remove(l, 'redundant-physical-overlap'))) { changed = true; break; }
    }
    if (!changed) break;
  }
  return { lines, changes, quality: detailedCopperQuality({ ...data, lines }) };
}
