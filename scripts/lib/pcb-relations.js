'use strict';

// Explicit service endpoints, capacity and ordering declarations rewritten from
// authorized source workflows against this repository's resolved geometry.
const G = require('./geom');
const DRC = require('./drc');
const { need, endpoint, pcbOf, modelOf, sameLayer, ruleOptions, segmentRectGap, segmentGap, polygonGap, trackSegments, pathIssue } = require('./pcb-model');
const distance = (a, b) => polygonGap(a.polygon, b.polygon);
function blocksCorridor(track, corridor, clearance) {
  return track.layer === corridor.layer && !corridor.demand.some(d => d.net === track.net)
    && segmentRectGap(track, corridor.bounds) < track.width / 2 + clearance - G.EPS;
}
function corridorCapacity(input) {
  need(input && Number.isFinite(input.availableMil) && input.availableMil >= 0, 'explicit corridor width required');
  need([input.wallClearanceMil, input.betweenClearanceMil].every(v => Number.isFinite(v) && v >= 0), 'explicit corridor clearances required');
  need(Array.isArray(input.demand) && input.demand.length > 0 && input.demand.length <= 128, 'bounded nonempty corridor demand required');
  const nets = new Set();
  for (const d of input.demand) {
    need(typeof d.net === 'string' && d.net && !nets.has(d.net) && Number.isFinite(d.widthMil) && d.widthMil > 0, 'unique net and positive width required'); nets.add(d.net);
    need(d.clearanceMil === undefined || Number.isFinite(d.clearanceMil) && d.clearanceMil >= 0, 'invalid per-net clearance');
  }
  const ds = input.demand, wall = d => Math.max(input.wallClearanceMil, d.clearanceMil || 0);
  const gaps = ds.slice(1).map((d, i) => Math.max(input.betweenClearanceMil, d.clearanceMil || 0, ds[i].clearanceMil || 0));
  const requiredMil = ds.reduce((n, d) => n + d.widthMil, 0) + gaps.reduce((a, b) => a + b, 0) + wall(ds[0]) + wall(ds[ds.length - 1]);
  let cursor = (input.availableMil - requiredMil) / 2 + wall(ds[0]);
  const offsetsMil = ds.map((d, i) => {
    const offset = cursor + d.widthMil / 2;
    cursor += d.widthMil + (gaps[i] || 0);
    return offset;
  });
  return { ok: requiredMil <= input.availableMil + 1e-7, requiredMil, availableMil: input.availableMil,
    remainingMil: input.availableMil - requiredMil, offsetsMil, scope: 'Declared cross-section only; not a routability or escape proof.' };
}

// Adding links turns a capacity estimate into an ordered, single-layer contract.
// Directions are measured in the board frame; neither names nor pin numbers imply polarity.
function resolveBundle(design, model, c) {
  const i = c.axis === 'x' ? 0 : 1, cross = i ? 'x' : 'y', lo = c.bounds[c.axis + '1'], hi = c.bounds[c.axis + '2'];
  const min = c.bounds[cross + '1'], max = c.bounds[cross + '2'];
  const capacity = corridorCapacity({ ...c, availableMil: max - min });
  need(Array.isArray(c.links) && c.links.length === c.demand.length && c.links.length >= 2 && c.links.length <= 8,
    'a linked corridor needs 2..8 ordered links, one per demand');
  const refs = new Set(), nets = c.demand.map(d => d.net);
  const pairs = (design.expect?.pairs || []).filter(p => p.some(net => nets.includes(net)));
  const pair = pairs.length > 0;
  if (pair) {
    need(nets.length === 2 && pairs.length === 1 && pairs[0].length === 2 && nets.every(net => pairs[0].includes(net)),
      'a differential pair must occupy its own linked corridor');
    const skew = pcbOf(design).review.pairMaxSkewMil;
    need(Number.isFinite(skew) && skew >= 0 && c.demand[0].widthMil === c.demand[1].widthMil,
      'a linked pair requires equal widths and explicit pairMaxSkewMil');
  }
  const lanes = c.links.map((link, n) => {
    const a = endpoint(model, link.from), b = endpoint(model, link.to), d = c.demand[n];
    need(a !== b && a.net === d.net && b.net === d.net && model.pads.filter(p => p.net === d.net).length === 2,
      'corridor link must cover the two actual pads of ' + d.net);
    need(sameLayer(a.layer, c.layer) && sameLayer(b.layer, c.layer), 'corridor layer cannot reach ' + d.net);
    need(!/^(NC|DNC\d*|N\/C)$/i.test(d.net) && !design.powers?.[d.net] && !design.nets?.[d.net]?.power, 'signal lanes cannot carry power or NC');
    refs.add(a.ref); refs.add(b.ref);
    return { net: d.net, layer: c.layer, width: d.widthMil, clearance: Math.max(c.betweenClearanceMil, d.clearanceMil || 0),
      wall: Math.max(c.wallClearanceMil, d.clearanceMil || 0), at: min + capacity.offsetsMil[n],
      from: [a.x, a.y], to: [b.x, b.y] };
  });
  need(refs.size === c.endpointRefs.length && c.endpointRefs.every(ref => refs.has(ref)), 'endpointRefs must match the linked components');
  const sign = lanes[0].from[i] <= lo ? 1 : -1;
  for (const [n, lane] of lanes.entries()) {
    need(sign === 1 ? lane.from[i] <= lo && lane.to[i] >= hi : lane.from[i] >= hi && lane.to[i] <= lo,
      'the common corridor must lie between the two pad banks');
    if (n) need(['from', 'to'].every(k => lane[k][1 - i] > lanes[n - 1][k][1 - i] + G.EPS),
      'corridor links must follow increasing pad order on both banks');
  }
  return { lanes, pair, i, lo, hi, min, max, sign, capacity };
}

function reviewBundle(pcb, bundle, clearance, add, skipped) {
  const { lanes, pair, i, lo, hi, min, max, sign } = bundle;
  const copper = [];
  for (const lane of lanes) {
    const net = lane.net, tracks = (pcb.tracks || []).filter(t => t.net === net);
    const via = (pcb.vias || []).some(v => v.net === net);
    if (pcb.mode === 'placed-only' && !via && !tracks.length) {
      skipped.push({ rule: 'R105', net, reason: `${net}: placement only; linked copper and spacing NOT_VERIFIED` });
      continue;
    }
    const t = tracks[0], pts = t?.points;
    const same = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= G.EPS;
    const reverse = pts && same(pts[0], lane.to);
    if (via || tracks.length !== 1 || t.layer !== lane.layer || t.width !== lane.width || pts.length > 129
      || !same(pts[0], reverse ? lane.to : lane.from) || !same(pts.at(-1), reverse ? lane.from : lane.to)) {
      add('R105', `${net} needs one continuous same-layer polyline at the declared width between its pad centers`, { net, missing: !via && !tracks.length });
      continue;
    }
    const issue = pathIssue(t, clearance);
    if (issue) add('R106', `${net}: ${issue}`, { net });
    const segments = trackSegments(t), dir = reverse ? -sign : sign;
    const invalid = pts.slice(1).some((p, n) => {
      const q = pts[n], dx = p[i] - q[i], dy = p[1 - i] - q[1 - i];
      if (dx * dir < -G.EPS) return true;
      if (Math.max(p[i], q[i]) < lo || Math.min(p[i], q[i]) > hi) return false;
      // Clip diagonal approaches before checking the full span, not just vertices inside it.
      const values = dx ? [q, p].map(v => q[1 - i] + dy * (Math.max(lo, Math.min(hi, v[i])) - q[i]) / dx) : [p[1 - i], q[1 - i]];
      return values.some(y => y < min + lane.wall + t.width / 2 - G.EPS || y > max - lane.wall - t.width / 2 + G.EPS
        || (pair && Math.abs(y - lane.at) > G.EPS));
    });
    if (invalid) add('R106', `${net} violates corridor bounds, direction or paired lane spacing`, { net });
    for (const prev of copper) {
      const requiredMil = Math.max(lane.clearance, prev.lane.clearance);
      let gapMil = Infinity;
      for (const a of segments) for (const b of prev.segments) gapMil = Math.min(gapMil, segmentGap(a, b) - (a.width + b.width) / 2);
      if (gapMil < requiredMil - G.EPS) {
        add('R106', `${net} to ${prev.lane.net}: ${gapMil.toFixed(3)} mil gap, minimum ${requiredMil} mil`,
          { net, other: prev.lane.net, gapMil, requiredMil });
      }
    }
    copper.push({ lane, segments });
  }
}

function reviewRelations(design, geometry, overrides) {
  const declared = pcbOf(design).review || {}, findings = [], skipped = [];
  if (['serviceLinks', 'series', 'corridors', 'padOrders'].every(k => declared[k] === undefined)) return { findings, skipped };
  const add = (code, msg, extra) => findings.push({ code, level: 'error', msg, fix: 'correct the explicit pcb.review relation or authored geometry', ...extra });
  let model;
  try { model = modelOf(design, geometry, overrides); }
  catch (e) { add('R005', e.message); return { findings, skipped }; }
  for (const key of ['serviceLinks', 'series', 'corridors', 'padOrders']) {
    if (declared[key] !== undefined && (!Array.isArray(declared[key]) || declared[key].length > 128)) {
      add('R005', key + ' must be an array of at most 128 items'); return { findings, skipped };
    }
  }
  for (const link of declared.serviceLinks || []) {
    try {
      const a = endpoint(model, link.from), b = endpoint(model, link.to);
      need(link.from !== link.to && a.net && a.net === b.net, 'service link needs distinct same-net pads');
      need(Number.isFinite(link.maxDistanceMil) && link.maxDistanceMil >= 0, 'explicit service maxDistanceMil required');
      const d = distance(a, b);
      if (d > link.maxDistanceMil + 1e-7) add('R007', 'service pad edge gap exceeds the declared maximum', { from: link.from, to: link.to, distanceMil: d });
    } catch (e) { add('R005', e.message); }
  }
  for (const s of declared.series || []) {
    try {
      const near = endpoint(model, s.near), far = endpoint(model, s.far), source = endpoint(model, s.source), target = endpoint(model, s.target);
      need(near.ref === far.ref && near.num !== far.num && near.ref !== source.ref && far.ref !== target.ref
        && near.net && far.net && near.net !== far.net && near.net === source.net && far.net === target.net, 'series pins must preserve actual source/target nets');
      need(Number.isFinite(s.maxSourceDistanceMil) && s.maxSourceDistanceMil >= 0, 'explicit series distance required');
      const a = (far.x - near.x) * (near.x - source.x) + (far.y - near.y) * (near.y - source.y);
      const b = (far.x - near.x) * (target.x - far.x) + (far.y - near.y) * (target.y - far.y);
      if (a < -1e-7 || b < -1e-7 || distance(near, source) > s.maxSourceDistanceMil + 1e-7) add('R008', 'series component faces away from its declared endpoints', { near: s.near, far: s.far });
    } catch (e) { add('R005', e.message); }
  }
  for (const order of declared.padOrders || []) {
    try {
      need(Array.isArray(order.links) && order.links.length >= 2 && order.links.length <= 32 && ['x', 'y'].includes(order.axis), 'pad order requires explicit links and axis');
      const pairs = order.links.map(l => ({ a: endpoint(model, l.from), b: endpoint(model, l.to) }));
      need(new Set(order.links.map(l => l.from)).size === pairs.length && new Set(order.links.map(l => l.to)).size === pairs.length, 'pad order endpoints must be unique');
      need(pairs.every(p => p.a.net && p.a.net === p.b.net), 'pad order links must preserve actual nets');
      const k = order.axis;
      for (let i = 0; i < pairs.length; i++) for (let j = i + 1; j < pairs.length; j++) {
        if ((pairs[j].a[k] - pairs[i].a[k]) * (pairs[j].b[k] - pairs[i].b[k]) <= 0) {
          add('R009', 'declared bus pad order reverses or collapses along the selected axis', { name: order.name }); i = pairs.length; break;
        }
      }
    } catch (e) { add('R005', e.message); }
  }
  const nets = new Set(model.pads.map(p => p.net).filter(Boolean));
  for (const c of declared.corridors || []) {
    try {
      need(c && c.bounds && ['x1', 'y1', 'x2', 'y2'].every(k => Number.isFinite(c.bounds[k]))
        && c.bounds.x2 > c.bounds.x1 && c.bounds.y2 > c.bounds.y1 && ['x', 'y'].includes(c.axis), 'corridor needs positive explicit bounds and axis');
      need(model.copperLayers.includes(c.layer) && c.bounds.x1 >= 0 && c.bounds.y1 >= 0
        && c.bounds.x2 <= model.outline.x2 && c.bounds.y2 <= model.outline.y2, 'corridor layer or board bounds invalid');
      const width = c.axis === 'x' ? c.bounds.y2 - c.bounds.y1 : c.bounds.x2 - c.bounds.x1;
      const { rules, netWidths: widths } = ruleOptions(design, true), rule = { ...DRC.DEFAULTS, ...rules };
      need(c.wallClearanceMil >= rule.clearance && c.betweenClearanceMil >= rule.clearance, 'corridor clearance cannot undercut current PCB rules');
      const capacity = corridorCapacity({ ...c, availableMil: width });
      need(c.demand.every(d => nets.has(d.net) && d.widthMil >= Math.max(rule.minTrack, widths[d.net] || 0)), 'unknown corridor net or width below current PCB rules');
      if (!capacity.ok) add('R010', 'corridor cross-section is oversubscribed', { name: c.name, ...capacity });
      const excluded = c.endpointRefs;
      need(Array.isArray(excluded) && excluded.length <= 64 && new Set(excluded).size === excluded.length
        && excluded.every(ref => model.footprints.some(f => f.ref === ref)), 'corridor needs an explicit bounded list of existing endpoint refs');
      const blockers = model.footprints.filter(f => !excluded.includes(f.ref) && G.rectsOverlap(f.rect, c.bounds)
        && (f.layer === c.layer || model.pads.some(p => p.ref === f.ref && sameLayer(p.layer, c.layer))));
      const selectedNets = new Set(c.demand.map(d => d.net));
      const copper = model.tracks.some(t => blocksCorridor(t, c, rule.clearance))
        || model.vias.some(v => !selectedNets.has(v.net) && v.x + v.width / 2 + rule.clearance >= c.bounds.x1
          && v.x - v.width / 2 - rule.clearance <= c.bounds.x2 && v.y + v.width / 2 + rule.clearance >= c.bounds.y1
          && v.y - v.width / 2 - rule.clearance <= c.bounds.y2);
      if (blockers.length || copper) add('R011', 'component envelopes or foreign copper block the declared routing corridor', { name: c.name, refs: blockers.map(f => f.ref), copper });
      if (c.links !== undefined && capacity.ok) {
        need(rule.clearance > 0, 'linked corridors require positive copper clearance');
        need(typeof c.name === 'string' && c.name.trim() && declared.corridors.filter(other => other?.name === c.name).length === 1,
          'a linked corridor needs a unique name');
        reviewBundle(pcbOf(design), resolveBundle(design, model, c), rule.clearance, add, skipped);
      }
    } catch (e) { add('R005', e.message); }
  }
  return { findings, skipped };
}

function routingOrder(design, geometry, declarations) {
  const model = modelOf(design, geometry), nets = new Set(model.pads.map(p => p.net).filter(Boolean));
  need(Array.isArray(declarations) && declarations.length <= 256, 'explicit bounded routing priorities required');
  const seen = new Set();
  const routes = declarations.map(d => {
    need(nets.has(d.net) && !seen.has(d.net) && Number.isInteger(d.priority) && d.priority >= 0
      && typeof d.reason === 'string' && d.reason.trim().length >= 8, 'priority requires an actual unique net, nonnegative integer and evidence reason'); seen.add(d.net);
    return { ...d, padCount: model.pads.filter(p => p.net === d.net).length };
  }).sort((a, b) => a.priority - b.priority || a.net.localeCompare(b.net));
  return { routes, unassigned: [...nets].filter(n => !seen.has(n)).sort(), scope: 'Explicit priority inventory; no class guessing from a net name.' };
}
module.exports = { corridorCapacity, reviewRelations, routingOrder, blocksCorridor, resolveBundle };
