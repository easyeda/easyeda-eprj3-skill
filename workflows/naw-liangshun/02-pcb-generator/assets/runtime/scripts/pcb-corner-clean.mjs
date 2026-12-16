/** 删除形成裸露锐角的冗余短铜段，必须保持同网实体连通和中心锚点。 */
import { pcbRouteQuality } from './pcb-route-quality.mjs';
import { pcbLocalCheck } from './p2-pcbmaze.mjs';

export function trimRedundantCorners(data) {
  let lines = [...data.lines];
  const removed = [];
  for (;;) {
    const before = pcbRouteQuality({ ...data, lines });
    let changed = false;
    search: for (const c of before.acuteCorners) {
      const candidates = lines.filter(l => l.net === c.net && l.layer === c.layer
        && Math.hypot(l.x2 - l.x1, l.y2 - l.y1) <= l.w / 2
        && [[l.x1, l.y1], [l.x2, l.y2]].some(([x, y]) => Math.hypot(x - c.x, y - c.y) < .01));
      for (const l of candidates) {
        const next = lines.filter(q => q !== l), quality = pcbRouteQuality({ ...data, lines: next });
        if (quality.acuteCorners.length >= before.acuteCorners.length
          || quality.missingCenters.length > before.missingCenters.length
          || quality.diffCorners.length > before.diffCorners.length) continue;
        const check = pcbLocalCheck({ pads: data.pads.filter(p => p.net === c.net),
          lines: next.filter(q => q.net === c.net), vias: data.vias.filter(v => v.net === c.net), outlineSegs: [] });
        if (check.unconnected.length) continue;
        lines = next; removed.push(l); changed = true; break search;
      }
    }
    if (!changed) return { lines, removed, quality: pcbRouteQuality({ ...data, lines }) };
  }
}
