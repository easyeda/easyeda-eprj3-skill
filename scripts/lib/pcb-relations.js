'use strict';

// Explicit service endpoints, capacity and ordering declarations rewritten from
// authorized source workflows against this repository's resolved geometry.
const G = require('./geom');
const DRC = require('./drc');
const { need, endpoint, pcbOf, modelOf, sameLayer, ruleOptions, segmentGap, polygonGap } = require('./pcb-model');
const distance = (a, b) => polygonGap(a.polygon, b.polygon);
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
  return { ok: requiredMil <= input.availableMil + 1e-7, requiredMil, availableMil: input.availableMil,
    remainingMil: input.availableMil - requiredMil, scope: 'Declared cross-section only; not a routability or escape proof.' };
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
      const rule = { ...DRC.DEFAULTS, ...ruleOptions(design, true).rules }, widths = ruleOptions(design, true).netWidths;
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
      const corners = [[c.bounds.x1,c.bounds.y1],[c.bounds.x2,c.bounds.y1],[c.bounds.x2,c.bounds.y2],[c.bounds.x1,c.bounds.y2]];
      const edges = corners.map((p,i)=>({x1:p[0],y1:p[1],x2:corners[(i+1)%4][0],y2:corners[(i+1)%4][1]}));
      const copper = model.tracks.some(t => t.layer === c.layer && !selectedNets.has(t.net)
        && (G.segIntersectsRect(t, c.bounds) || Math.min(...edges.map(e=>segmentGap(t,e))) < t.width / 2 + rule.clearance))
        || model.vias.some(v => !selectedNets.has(v.net) && v.x + v.width / 2 + rule.clearance >= c.bounds.x1
          && v.x - v.width / 2 - rule.clearance <= c.bounds.x2 && v.y + v.width / 2 + rule.clearance >= c.bounds.y1
          && v.y - v.width / 2 - rule.clearance <= c.bounds.y2);
      if (blockers.length || copper) add('R011', 'component envelopes or foreign copper block the declared routing corridor', { name: c.name, refs: blockers.map(f => f.ref), copper });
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
module.exports = { corridorCapacity, reviewRelations, routingOrder };
