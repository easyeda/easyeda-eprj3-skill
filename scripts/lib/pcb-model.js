'use strict';

// Shared adapter for the upstream build --geometry format. Deliberately keeps
// its top-side/rectangular-pad envelope limitations instead of inventing data.
const crypto = require('node:crypto');
const G = require('./geom');
const fingerprint = model => crypto.createHash('sha256').update(JSON.stringify([
  model.outline, model.copperLayers, model.footprints, model.pads, model.tracks, model.vias, model.placements
])).digest('hex');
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
function segmentRectGap(s, r) {
  if (G.segIntersectsRect(s, r)) return 0;
  const pts = corners(r).map(([x, y]) => ({ x, y }));
  return Math.min(...pts.map((p, i) => segmentGap(s, segment(p, pts[(i + 1) % 4]))));
}
function trackSegments(t) {
  return t.points.slice(1).map((p, i) => ({ net: t.net, layer: t.layer, width: t.width,
    x1: t.points[i][0], y1: t.points[i][1], x2: p[0], y2: p[1] }));
}
// The ordered path must not use a fold or shortcut to inflate its length.
function pathIssue(t, clearance) {
  const runs = [];
  for (const s of trackSegments(t)) {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    if (Math.min(Math.abs(dx), Math.abs(dy), Math.abs(Math.abs(dx) - Math.abs(dy))) > G.EPS) return 'non-octilinear segment';
    const prev = runs.at(-1);
    if (prev) {
      const x = prev.x2 - prev.x1, y = prev.y2 - prev.y1;
      const cosine = (x * dx + y * dy) / (G.segLen(prev) * G.segLen(s));
      if (!Number.isFinite(cosine) || cosine < Math.SQRT1_2 - G.EPS) return 'turn exceeds 45 degrees';
      if (cosine > 1 - G.EPS) { prev.x2 = s.x2; prev.y2 = s.y2; continue; }
    }
    runs.push(s);
  }
  for (let i = 0; i < runs.length; i++) for (let j = i + 2; j < runs.length; j++) {
    const a = runs[i], b = runs[j], gap = segmentGap(a, b);
    const dx = a.x2 - a.x1, dy = a.y2 - a.y1;
    if (gap < t.width - G.EPS && j > i + 2) return 'self contact';
    if (Math.abs(dx * (b.y2 - b.y1) - dy * (b.x2 - b.x1)) > G.EPS) continue;
    const projection = (x, y) => (x - a.x1) * dx + (y - a.y1) * dy;
    const p = projection(b.x1, b.y1), q = projection(b.x2, b.y2);
    if (Math.max(p, q) > 0 && Math.min(p, q) < dx * dx + dy * dy
      && gap < t.width + clearance - G.EPS) return 'parallel self clearance';
  }
  return null;
}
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
  need(design.boardDeclared !== false && [design.board?.width, design.board?.height].every(n => Number.isFinite(n) && n > 0), 'explicit rectangular board dimensions required');
  const layers = design.board.layers ?? 2;
  need(Number.isInteger(layers) && layers >= 2 && layers <= 32 && layers % 2 === 0, 'invalid copper layer count');
  const copperLayers = [1, 2, ...Array.from({ length: layers - 2 }, (_, i) => i + 15)];
  const pcb = pcbOf(design), placements = { ...pcb.place, ...overrides }, refs = new Set();
  need(pcb.pours === undefined && pcb.fills === undefined && pcb.regions === undefined, 'pour/fill geometry requires client verification and is not supported by these tools');
  const expected = new Map();
  for (const part of design.parts || []) {
    const id = part.multiUnitBase || part.id;
    const pins = expected.get(id) || new Map();
    for (const [num, net] of Object.entries(part.pins || {})) {
      if (net != null && net !== '') pins.set(num, String(net));
    }
    expected.set(id, pins);
  }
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
      const net = expected.get(fp.ref)?.get(String(pad.num));
      need(net === undefined || net === pad.net, `stale pad net for ${fp.ref}.${pad.num}; resolve geometry again`);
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
    return trackSegments(t);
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
  center, baselineAt, polygonGap, segmentGap, segmentRectGap, trackSegments, pathIssue, sameLayer, fingerprint };
