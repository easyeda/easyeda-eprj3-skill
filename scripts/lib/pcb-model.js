'use strict';

// Shared adapter for the upstream build --geometry format. Deliberately keeps
// its top-side/rectangular-pad envelope limitations instead of inventing data.
const G = require('./geom');
const need = (ok, message) => { if (!ok) throw new Error('PCB tools: ' + message); };
const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const pose = p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
const pcbOf = design => design.pcbSpec || design.pcb || {};
const finiteBox = b => b && ['x1', 'y1', 'x2', 'y2'].every(k => Number.isFinite(b[k])) && b.x1 <= b.x2 && b.y1 <= b.y2;
const corners = b => [[b.x1, b.y1], [b.x2, b.y1], [b.x2, b.y2], [b.x1, b.y2]];
const world = (p, placement) => { const r = G.rotate(p[0], p[1], placement[2]); return { x: r.x + placement[0], y: r.y + placement[1] }; };
const boxAt = (b, placement) => G.bboxOfPoints(corners(b).map(p => world(p, placement)));
function padPolygon(pad, placement) {
  const c = world(pad.at, placement), w = pad.width / 2, h = pad.height / 2;
  return [[-w, -h], [w, -h], [w, h], [-w, h]].map(q => world(q, [c.x, c.y, placement[2] + (pad.angle ?? 0)]));
}
function envelope(fp, placement, polygons = fp.pads.map(p => padPolygon(p, placement))) {
  return G.bboxOfPoints([...corners(fp.bbox).map(p => world(p, placement)), ...polygons.flat()]);
}
const center = (box, axis) => (box[axis + '1'] + box[axis + '2']) / 2;
const baselineAt = (box, axis, baseline) => baseline === 'min' ? box[axis + '1']
  : baseline === 'max' ? box[axis + '2'] : center(box, axis);
const segment = (a, b) => ({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
const segmentGap = (a, b) => G.segsIntersect(a, b, true) ? 0 : Math.min(
  G.pointSegDist({ x: a.x1, y: a.y1 }, b), G.pointSegDist({ x: a.x2, y: a.y2 }, b),
  G.pointSegDist({ x: b.x1, y: b.y1 }, a), G.pointSegDist({ x: b.x2, y: b.y2 }, a));
function polygonGap(a, b) {
  const ea = a.map((p, i) => segment(p, a[(i + 1) % a.length]));
  const eb = b.map((p, i) => segment(p, b[(i + 1) % b.length]));
  const inside = (p, poly) => {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const u = poly[i], v = poly[j];
      if ((u.y > p.y) !== (v.y > p.y) && p.x < (v.x - u.x) * (p.y - u.y) / (v.y - u.y) + u.x) hit = !hit;
    }
    return hit;
  };
  if (inside(a[0], b) || inside(b[0], a)) return 0;
  return Math.min(...ea.flatMap(x => eb.map(y => segmentGap(x, y))));
}
function ruleOptions(design, placedOnly) {
  const r = pcbOf(design).rules || {}, rules = {};
  for (const [key, target] of Object.entries({ clearance: 'clearance', trackWidth: 'minTrack', edgeClearance: 'edge', minDrill: 'minDrill', minRing: 'minRing', minAngle: 'minAngle' })) {
    if (r[key] !== undefined) { need(Number.isFinite(r[key]) && r[key] >= 0, 'invalid rule ' + key); rules[target] = r[key]; }
  }
  const netWidths = { ...(design.netWidths || {}) };
  for (const [net, spec] of Object.entries(design.nets || {})) {
    const width = spec?.width ?? design.netClasses?.[spec?.class]?.width;
    if (width !== undefined) { need(Number.isFinite(width) && width > 0, 'invalid width for ' + net); netWidths[net] = width; }
  }
  return { rules, netWidths, placedOnly };
}
function modelOf(design, geometry, overrides = {}) {
  need(!design.skipPcb && design.pcb !== false, 'no PCB in this design');
  need(geometry?.units?.pcb === 'mil', 'resolved geometry must declare PCB mil');
  need(geometry.project?.boardThickness === undefined, 'board-thickness constrained placement is not supported by this candidate model');
  need(Array.isArray(geometry.footprints) && geometry.footprints.length, 'resolved footprints required');
  need([design.board?.width, design.board?.height].every(n => Number.isFinite(n) && n > 0), 'explicit rectangular board dimensions required');
  const layers = design.board.layers ?? 2;
  need(Number.isInteger(layers) && layers >= 2 && layers <= 32 && layers % 2 === 0, 'invalid copper layer count');
  const copperLayers = [1, 2, ...Array.from({ length: layers - 2 }, (_, i) => i + 15)];
  const pcb = pcbOf(design), placements = { ...pcb.place, ...overrides }, refs = new Set();
  need(pcb.pours === undefined && pcb.fills === undefined && pcb.regions === undefined, 'pour/fill geometry requires client verification and is not supported by these tools');
  const expected = new Set((design.parts || []).filter(p => p.footprint || p.libraryRef || p.libraryEntry).map(p => p.multiUnitBase || p.id));
  if (expected.size) need(geometry.footprints.length === expected.size && geometry.footprints.every(f => expected.has(f.ref)), 'resolved footprint inventory differs from the design');
  for (const ref of Object.keys(overrides)) need(geometry.footprints.some(f => f.ref === ref), 'unknown placement ref ' + ref);
  const pads = [], footprints = [];
  for (const fp of geometry.footprints) {
    need(typeof fp.ref === 'string' && !refs.has(fp.ref) && !fp.missing, 'missing or duplicate footprint ' + fp.ref); refs.add(fp.ref);
    const p = placements[fp.ref];
    need(pose(p), 'finite [x,y,angle] placement required for ' + fp.ref);
    need(fp.layer === undefined || fp.layer === 1, 'bottom-side layout is not supported by the upstream writer');
    need(Array.isArray(fp.pads) && fp.pads.length && finiteBox(fp.bbox), 'complete footprint geometry required for ' + fp.ref);
    const mine = [];
    for (const pad of fp.pads) {
      need(pad.num !== undefined && String(pad.num).length > 0, 'pad identity required');
      need(point(pad.at) && [pad.width, pad.height].every(n => Number.isFinite(n) && n > 0), 'missing pad dimensions: ' + fp.ref + '.' + pad.num);
      need(['RECT', 'ELLIPSE', 'OVAL', 'OBLONG'].includes(pad.shape), 'unsupported or unreported pad shape: ' + pad.shape);
      const layer = pad.layer;
      const roundHole = typeof pad.hole === 'number' && Number.isFinite(pad.hole) && pad.hole > 0
        ? pad.hole : pad.hole && pad.hole.holeType === 'ROUND' && Number.isFinite(pad.hole.width) && pad.hole.width > 0 ? pad.hole.width : null;
      need(!pad.hole || roundHole, 'slot or unknown hole geometry is not supported');
      need(!pad.hole || layer === 12, 'drilled pad must use the upstream through-hole layer');
      need(layer === 12 || copperLayers.includes(layer), 'unknown pad layer: ' + fp.ref + '.' + pad.num);
      need(pad.angle === undefined || Number.isFinite(pad.angle), 'invalid local pad angle');
      const c = world(pad.at, p), polygon = padPolygon(pad, p);
      const rect = G.bboxOfPoints(polygon);
      const item = { ref: fp.ref, num: String(pad.num), net: pad.net || '', x: c.x, y: c.y,
        w: rect.x2 - rect.x1, h: rect.y2 - rect.y1, layer, polygon, rect,
        hole: roundHole };
      mine.push(item); pads.push(item);
    }
    const rect = envelope(fp, p, mine.map(pad => pad.polygon));
    footprints.push({ ref: fp.ref, layer: 1, rect, place: p.slice() });
  }
  const tracks = (pcb.tracks || []).flatMap(t => {
    need(typeof t.net === 'string' && copperLayers.includes(t.layer) && Number.isFinite(t.width) && t.width > 0, 'invalid authored track');
    need(Array.isArray(t.points) && t.points.length >= 2 && t.points.every(point), 'invalid track points');
    need(t.points.slice(1).every((p, i) => Math.hypot(p[0] - t.points[i][0], p[1] - t.points[i][1]) > 1e-7), 'zero-length authored track');
    return t.points.slice(1).map((p, i) => ({ net: t.net, layer: t.layer, width: t.width, x1: t.points[i][0], y1: t.points[i][1], x2: p[0], y2: p[1] }));
  });
  const vias = (pcb.vias || []).map(v => {
    need(point(v.at) && [v.diameter, v.drill].every(n => Number.isFinite(n) && n > 0) && v.diameter > v.drill, 'invalid authored via');
    return { net: v.net, x: v.at[0], y: v.at[1], width: v.diameter, hole: v.drill };
  });
  const outline = { x1: 0, y1: 0, x2: design.board.width, y2: design.board.height };
  return { pads, footprints, tracks, vias, pours: [], regions: [], strings: [], outline,
    outlinePts: corners(outline).map(([x, y]) => ({ x, y })), copperLayers, placements };
}
function endpoint(model, token) {
  need(typeof token === 'string' && token.lastIndexOf('.') > 0, 'endpoint must be REF.PAD');
  const i = token.lastIndexOf('.'), hits = model.pads.filter(p => p.ref === token.slice(0, i) && p.num === token.slice(i + 1));
  need(hits.length === 1, 'missing or ambiguous endpoint ' + token);
  return hits[0];
}
const sameLayer = (a, b) => a === b || a === 12 || b === 12;
module.exports = { need, point, pose, pcbOf, modelOf, ruleOptions, endpoint, world, boxAt, padPolygon, envelope,
  center, baselineAt, polygonGap, segmentGap, sameLayer };
