/** 泪滴实际多边形净空，不用整段最大宽胶囊误拒绝渐缩端。 */
import { padDist, segmentPadDistance, distSegSeg } from './p2-pcbmaze.mjs';
import { pcbRules, clearanceMm, mmToMil } from './pcb-rules.mjs';
import { polygonEdges, polygonContains, tearPolygon } from './pcb-junctions.mjs';
import { parseSimpleOutline, outlinePolygonInset } from './pcb-simple-outline.mjs';
import { routingCopperOutline, copperPolygonClearsKeepouts } from './pcb-copper-boundary.mjs';
const distance = (a, b) => distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);

export function teardropClearanceContext(data, { minimumClearanceMil = 0, edgeClearanceMil = pcbRules.trackEdge } = {}) {
  const outline=data.outline!==undefined||data.bounds||data.outlineSegs?.length
    ?parseSimpleOutline(routingCopperOutline(data)):null;
  if(outline&&!outline.ok)throw new Error('Teardrop outline is not verified: '+outline.reason);
  const bins = new Map();
  const put = (kind, item, layer, minX, minY, maxX, maxY) => {
    for (let y = Math.floor(minY / 64); y <= Math.floor(maxY / 64); y++) for (let x = Math.floor(minX / 64); x <= Math.floor(maxX / 64); x++) {
      const key = `${layer}/${x}/${y}`;
      if (!bins.has(key)) bins.set(key, []);
      bins.get(key).push({ kind, item });
    }
  };
  for (const l of data.lines) put('lines', l, l.layer, Math.min(l.x1, l.x2) - l.w / 2, Math.min(l.y1, l.y2) - l.w / 2,
    Math.max(l.x1, l.x2) + l.w / 2, Math.max(l.y1, l.y2) + l.w / 2);
  for (const p of data.pads) {
    const r = Math.hypot(p.hw, p.hh);
    for (const layer of p.through ? [1, 2, 15, 16] : [p.layer]) put('pads', p, layer, p.x - r, p.y - r, p.x + r, p.y + r);
  }
  for (const v of data.vias) {
    const r = (v.diameter ?? pcbRules.viaDiameter) / 2;
    for (const layer of [1, 2, 15, 16]) put('vias', v, layer, v.x - r, v.y - r, v.x + r, v.y + r);
  }
  const context={ data, bins, put, minimumClearanceMil, edgeClearanceMil,outline,
    mates: new Map((data.netPairs ?? []).flatMap(([a, b]) => [[a, b], [b, a]])) };
  for(const t of [...(data.solidFills||[]),...(data.tears||[])]){
    const path=Array.isArray(t.path?.[0]) && t.path.length===1?t.path[0]:t.path;
    const ps=tearPolygon(path);
    if(!ps)throw new Error('已有铜区路径尚无法证明净空: '+t.id);
    rememberTeardrop(context,ps,t);
  }
  return context;
}

export function teardropClearanceFits(ps, tear, context) {
  const edges = polygonEdges(ps), { data } = context;
  if(data.footprintBoundaries&&!copperPolygonClearsKeepouts(ps.map(p=>[p.x,p.y]),tear.layer,data.footprintBoundaries,context.edgeClearanceMil))return false;
  if(context.outline){
    const inset=outlinePolygonInset(context.outline,ps);
    if(inset===null||inset<Math.max(pcbRules.trackEdge,context.edgeClearanceMil)-.005)return false;
  }
  const minX = Math.min(...ps.map(p => p.x)), maxX = Math.max(...ps.map(p => p.x));
  const minY = Math.min(...ps.map(p => p.y)), maxY = Math.max(...ps.map(p => p.y));
  const margin = Math.max(pcbRules.padTrack, pcbRules.dpGap, context.minimumClearanceMil), nearby = new Map();
  for (let y = Math.floor((minY - margin) / 64); y <= Math.floor((maxY + margin) / 64); y++)
    for (let x = Math.floor((minX - margin) / 64); x <= Math.floor((maxX + margin) / 64); x++)
      for (const entry of context.bins.get(`${tear.layer}/${x}/${y}`) ?? []) nearby.set(entry.item, entry.kind);
  for (const [q, kind] of nearby) {
    if (q.net === tear.net) continue;
    let d, required;
    if (kind === 'lines') {
      d = polygonContains(ps, { x: q.x1, y: q.y1 }) || polygonContains(ps, { x: q.x2, y: q.y2 }) ? 0 : Math.min(...edges.map(e => distance(e, q)));
      d -= q.w / 2;
      required = Math.max(mmToMil(clearanceMm('Fill Region/Teardrop', 'Track')), context.mates.get(tear.net) === q.net ? pcbRules.dpGap : 0);
    } else if (kind === 'pads') {
      d = polygonContains(ps, q) || ps.some(p => padDist(p.x, p.y, q) <= 0) ? 0 : Math.min(...edges.map(e => segmentPadDistance(e, q)));
      required = mmToMil(clearanceMm('Fill Region/Teardrop', q.through ? 'TH Pad' : 'SMD Pad'));
    } else if (kind === 'vias') {
      d = polygonContains(ps, q) ? 0 : Math.min(...edges.map(e => distSegSeg(q.x, q.y, q.x, q.y, e.x1, e.y1, e.x2, e.y2)));
      d -= (q.diameter ?? pcbRules.viaDiameter) / 2;
      required = mmToMil(clearanceMm('Fill Region/Teardrop', 'Via'));
    } else {
      d = polygonContains(ps, q.points[0]) || polygonContains(q.points, ps[0]) ? 0
        : Math.min(...edges.flatMap(e => polygonEdges(q.points).map(f => distance(e, f))));
      required = mmToMil(clearanceMm('Fill Region/Teardrop', 'Fill Region/Teardrop'));
    }
    if (d < Math.max(required, context.minimumClearanceMil) - .005) return false;
  }
  if (data.bounds && ps.some(p => p.x < data.bounds.minX || p.x > data.bounds.maxX || p.y < data.bounds.minY || p.y > data.bounds.maxY)) return false;
  for (const outline of data.outlineSegs ?? []) {
    const segment=Array.isArray(outline)?{x1:outline[0],y1:outline[1],x2:outline[2],y2:outline[3]}:outline;
    if(Math.min(...edges.map(e=>distance(e,segment)))<Math.max(pcbRules.trackEdge,context.edgeClearanceMil)-.005)return false;
  }
  for (const s of data.slots ?? []) if (polygonContains(ps, s) || Math.min(...edges.map(e => distSegSeg(s.x, s.y, s.x, s.y, e.x1, e.y1, e.x2, e.y2)))
    - s.radius < pcbRules.slotTrack - .005) return false;
  return true;
}

export function rememberTeardrop(context, ps, tear) {
  const item = { net: tear.net, points: ps };
  context.put('tears', item, tear.layer, Math.min(...ps.map(p => p.x)), Math.min(...ps.map(p => p.y)),
    Math.max(...ps.map(p => p.x)), Math.max(...ps.map(p => p.y)));
}
