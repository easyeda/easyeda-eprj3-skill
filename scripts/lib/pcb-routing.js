'use strict';

// Bounded single-layer candidates. No implicit neck-down, rip-up or vias.
const G = require('./geom');
const DRC = require('./drc');
const { need, modelOf, pcbOf, ruleOptions, endpoint, sameLayer, segmentGap, segmentRectGap, trackSegments,
  pathIssue, point, fingerprint } = require('./pcb-model');
const { review } = require('./layout-review');
const { blocksCorridor, resolveBundle } = require('./pcb-relations');
const seg = (a, b, net, layer, width) => ({ net, layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });

function planner(design, geometry, request) {
  need(typeof request?.reason === 'string' && request.reason.trim().length >= 8, 'engineering reason required');
  const model = modelOf(design, geometry), pcb = pcbOf(design), options = ruleOptions(design, false);
  const rules = { ...DRC.DEFAULTS, ...options.rules };
  need(rules.clearance > 0, 'positive copper clearance required for routing');
  const baseline = [...DRC.checkGeometry(model, options).findings, ...review(design, geometry).findings];
  const malformed = baseline.find(f => f.code === 'R005');
  need(!malformed, malformed?.msg);
  const errors = baseline.filter(f => f.level === 'error');
  const counts = new Map();
  for (const f of baseline) {
    const key = JSON.stringify(f);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  function check(tracks) {
    const updated = { ...model, tracks: [...model.tracks, ...tracks.flatMap(trackSegments)] };
    const pcbSpec = { ...pcb, mode: 'routed', tracks: [...(pcb.tracks || []), ...tracks] };
    const checked = [...DRC.checkGeometry(updated, options).findings, ...review({ ...design, pcbSpec }, geometry).findings];
    const remaining = new Map(counts), selected = new Set(tracks.map(t => t.net));
    const changes = checked.filter(f => {
      // Missing unrelated copper is normal during incremental authoring, even
      // when the previous design was a placement-only draft.
      if ((f.code === 'R101' || (f.code === 'R105' && f.missing)) && !(f.pair || [f.net]).some(n => selected.has(n))) return false;
      if (f.code.startsWith('R') || [f.net, f.a, f.b].some(n => selected.has(n))) return true;
      const key = JSON.stringify(f), n = remaining.get(key) || 0;
      if (n) remaining.set(key, n - 1);
      return !n;
    });
    const findings = changes.filter(f => f.level === 'error');
    if (tracks.length === 1) {
      const issue = pathIssue(tracks[0], rules.clearance);
      if (issue) findings.push({ code: 'PATH_GEOMETRY', net: tracks[0].net, msg: issue });
    }
    return { findings, warnings: changes.filter(f => f.level === 'warn'),
      remainingErrors: checked.filter(f => f.level === 'error' && !findings.includes(f)) };
  }
  function report(ok) {
    return { ok, geometryHash: fingerprint(model), baselineFindings: errors, baselineClean: !errors.length,
      incrementalOnly: errors.length > 0, executionStatus: 'NOT_EXECUTED',
      acceptance: !ok ? 'REJECTED' : errors.length ? 'NO_NEW_ERRORS_ON_LISTED_BASELINE' : 'BASELINE_AND_CANDIDATE_CLEAN' };
  }
  function signal({ net, from, to, layer, width }) {
    const source = endpoint(model, from), target = endpoint(model, to);
    need(typeof net === 'string' && net && source !== target && source.net === net && target.net === net
      && model.pads.filter(p => p.net === net).length === 2, 'route needs exactly two distinct same-net pad endpoints');
    need(!/^(NC|DNC\d*|N\/C)$/i.test(net) && !design.powers?.[net] && !design.nets?.[net]?.power, 'power/ground/NC routing is not handled by this signal planner');
    need(!(design.expect?.pairs || []).some(p => p.includes(net)), 'use a linked differential-pair corridor to route a differential pair');
    need(!pcb.review?.corridors?.some(c => c.links && c.demand.some(d => d.net === net)), 'use bundle() for linked corridor members');
    need(model.copperLayers.includes(layer) && sameLayer(source.layer, layer) && sameLayer(target.layer, layer), 'explicit layer must reach both endpoint pads without a via');
    need(Number.isFinite(width) && width > 0 && width >= Math.max(rules.minTrack, options.netWidths[net] || 0), 'route width is below an existing rule or net floor');
    need(!model.tracks.some(t => t.net === net) && !model.vias.some(v => v.net === net), 'selected net already has copper; do not implicitly rework it');
    return [source, target];
  }
  return { model, pcb, rules, check, report, signal };
}
function compact(points) {
  const out = [];
  for (const p of points) {
    if (out.length && Math.hypot(p[0] - out[out.length - 1][0], p[1] - out[out.length - 1][1]) < 1e-7) continue;
    while (out.length >= 2) {
      const a = out[out.length - 2], b = out[out.length - 1], x = b[0] - a[0], y = b[1] - a[1], u = p[0] - b[0], v = p[1] - b[1];
      if (Math.abs(x * v - y * u) > 1e-7 || x * u + y * v <= 0) break;
      out.pop();
    }
    out.push(p.slice());
  }
  return out;
}
function routeMetrics(points) {
  let lengthMil = 0, bends = 0, rightAngles = 0;
  for (let i = 1; i < points.length; i++) lengthMil += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  for (let i = 1; i + 1 < points.length; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1], x = b[0] - a[0], y = b[1] - a[1], u = c[0] - b[0], v = c[1] - b[1];
    if (Math.abs(x * v - y * u) > 1e-7) { bends++; if (Math.abs(x * u + y * v) < 1e-7) rightAngles++; }
  }
  return { lengthMil, bends, rightAngles };
}
function chamfer(points, trimMil) {
  need(Array.isArray(points) && points.length >= 2 && points.every(point) && Number.isFinite(trimMil) && trimMil > 0, 'explicit points and positive chamfer trim required');
  const out = [points[0]];
  for (let i = 1; i + 1 < points.length; i++) {
    const a = points[i - 1], b = points[i], c = points[i + 1];
    const x = b[0] - a[0], y = b[1] - a[1], u = c[0] - b[0], v = c[1] - b[1], l = Math.hypot(x, y), m = Math.hypot(u, v);
    if (l > 0 && m > 0 && Math.abs(x * u + y * v) < 1e-7) {
      const t = Math.min(trimMil, l * 0.45, m * 0.45);
      out.push([b[0] - x / l * t, b[1] - y / l * t], [b[0] + u / m * t, b[1] + v / m * t]);
    } else out.push(b);
  }
  return compact([...out, points[points.length - 1]]);
}

class Queue {
  constructor() { this.values = []; }
  push(item) {
    const a = this.values; let i = a.length; a.push(item);
    while (i > 0) { const p = (i - 1) >> 1; if (a[p].f <= item.f) break; a[i] = a[p]; i = p; } a[i] = item;
  }
  pop() {
    const a = this.values, first = a[0], last = a.pop();
    if (a.length) { let i = 0; while (2 * i + 1 < a.length) {
      let c = 2 * i + 1; if (c + 1 < a.length && a[c + 1].f < a[c].f) c++;
      if (a[c].f >= last.f) break; a[i] = a[c]; i = c;
    } a[i] = last; } return first;
  }
}

function routeCandidates(design, geometry, request) {
  const { model, pcb, rules, check, report, signal } = planner(design, geometry, request);
  const net = request.net, layer = request.layer, width = request.width;
  const [source, target] = signal(request);
  const grid = request.gridMil, maxNodes = request.maxNodes, bendCost = request.bendPenaltyMil;
  need(Number.isFinite(grid) && grid >= 1 && grid <= 100 && Number.isInteger(maxNodes) && maxNodes >= 1 && maxNodes <= 50000, 'explicit bounded gridMil/maxNodes required');
  need(Number.isFinite(bendCost) && bendCost >= 0 && bendCost <= 1000, 'explicit bounded bendPenaltyMil required');
  const corridors = pcb.review?.corridors || [];
  const nx = Math.ceil(model.outline.x2 / grid), ny = Math.ceil(model.outline.y2 / grid);
  need(nx * ny <= 250000, 'grid cell budget exceeded');
  const start = [source.x, source.y], goal = [target.x, target.y], margin = rules.edge + width / 2;
  const clear = s => {
    if ([s.x1, s.x2].some(x => x < margin || x > model.outline.x2 - margin)
      || [s.y1, s.y2].some(y => y < margin || y > model.outline.y2 - margin)) return false;
    if (corridors.some(c => blocksCorridor(s, c, rules.clearance))) return false;
    if (model.pads.some(p => p.net !== net && sameLayer(p.layer, layer) && segmentRectGap(s, p.rect) < width / 2 + rules.clearance - 1e-6)) return false;
    if (model.tracks.some(t => t.layer === layer && segmentGap(s, t) < (width + t.width) / 2 + rules.clearance - 1e-6)) return false;
    return !model.vias.some(v => G.pointSegDist(v, s) < (width + v.width) / 2 + rules.clearance - 1e-6);
  };
  const legal = ps => ps.slice(1).every((p, i) => clear(seg(ps[i], p, net, layer, width)));
  const tails = (a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.min(Math.abs(dx), Math.abs(dy));
    return [compact([a, [a[0] + Math.sign(dx) * d, a[1] + Math.sign(dy) * d], b]),
      compact([a, [b[0] - Math.sign(dx) * d, b[1] - Math.sign(dy) * d], b])];
  };
  const paths = tails(start, goal).filter(p => p.length >= 2 && legal(p));
  let expanded = 0, exhausted = false;
  if (!paths.length) {
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
    const queue = new Queue(), best = new Map(), key = (x, y, d) => x + ',' + y + ',' + d;
    const first = { x: 0, y: 0, d: -1, g: 0, f: Math.hypot(goal[0] - start[0], goal[1] - start[1]), parent: null };
    queue.push(first); best.set(key(0, 0, -1), 0);
    while (queue.values.length) {
      if (expanded >= maxNodes || queue.values.length > 200000) { exhausted = true; break; }
      const node = queue.pop(), k = key(node.x, node.y, node.d);
      if (node.g !== best.get(k)) continue;
      expanded++;
      const at = [start[0] + node.x * grid, start[1] + node.y * grid];
      const heading = dirs[node.d];
      const forward = (dx, dy) => !heading || heading[0] * dx + heading[1] * dy > 0;
      const finish = tails(at, goal).find(ps => (ps.length === 1 || forward(ps[1][0] - at[0], ps[1][1] - at[1])) && legal(ps));
      if (finish) {
        const before = []; for (let p = node; p; p = p.parent) before.push([start[0] + p.x * grid, start[1] + p.y * grid]);
        paths.push(compact([...before.reverse(), ...finish.slice(1)])); break;
      }
      for (let d = 0; d < dirs.length; d++) {
        if (!forward(...dirs[d])) continue;
        const x = node.x + dirs[d][0], y = node.y + dirs[d][1], next = [start[0] + x * grid, start[1] + y * grid];
        if (!clear(seg(at, next, net, layer, width))) continue;
        const cost = node.g + grid * Math.hypot(...dirs[d]) + (node.d < 0 || node.d === d ? 0 : bendCost), nk = key(x, y, d);
        if (cost >= (best.get(nk) ?? Infinity)) continue;
        best.set(nk, cost); queue.push({ x, y, d, g: cost, f: cost + Math.hypot(goal[0] - next[0], goal[1] - next[1]), parent: node });
      }
    }
  }
  const candidates = [], rejected = [];
  const distinct = new Set();
  for (const ps of paths) {
    const id = JSON.stringify(ps); if (distinct.has(id)) continue; distinct.add(id);
    const tracks = [{ net, layer, width, points: ps }], { findings, warnings, remainingErrors } = check(tracks);
    if (findings.length) { rejected.push({ points: ps, findings }); continue; }
    const measured = routeMetrics(ps);
    candidates.push({ tracks, vias: [], metrics: measured, warnings, remainingErrors,
      scoreMil: measured.lengthMil + measured.bends * bendCost, reason: request.reason,
      pending: ['Native DRC', 'Return path', 'Impedance', 'Manufacturing'], executionStatus: 'NOT_EXECUTED' });
  }
  candidates.sort((a, b) => a.scoreMil - b.scoreMil || a.metrics.rightAngles - b.metrics.rightAngles);
  return { ...report(candidates.length > 0), candidates, rejected,
    search: { expanded, exhausted, maxNodes, gridMil: grid },
    scope: 'Single-layer new two-terminal net; candidate is checked incrementally against every listed baseline error and does not clear it. Baseline findings remain; no copper written.' };
}

// Local coordinates: increasing along the run, signed displacement across it.
function wavesAt(y, extra, side, spacing, spec, lo, hi) {
  const { waves, pitchMil: pitch, bevelMil: b, startMil: start } = spec;
  need([1, -1].includes(side) && Number.isInteger(waves) && waves >= 1 && waves <= 16, 'explicit side and 1..16 waves required');
  const cell = waves === 1 ? pitch : pitch - 2 * b;
  need([pitch, b, start].every(Number.isFinite) && b > 0 && cell >= spacing + 4 * b
    && start > lo && start + waves * pitch < hi, 'invalid meander dimensions or self spacing');
  const amplitude = (extra / waves + b * (8 - 4 * Math.SQRT2)) / 2;
  need(amplitude > 2 * b && 2 * b * Math.SQRT2 >= spacing, 'target length or bevel cannot maintain separated meander legs');
  const points = [];
  for (let i = 0; i < waves; i++) {
    for (const [dx, dy] of [[0, 0], [b, b], [b, amplitude - b], [2 * b, amplitude],
      [cell - 2 * b, amplitude], [cell - b, amplitude - b], [cell - b, b], [cell, 0]]) {
      points.push([start + i * pitch + dx, y + side * dy]);
    }
  }
  return points;
}

function meanderCandidate(design, geometry, request) {
  const { rules, signal, check, report } = planner(design, geometry, request);
  const [a, b] = signal(request);
  const { net, layer, width, targetLengthMil: target, toleranceMil: tolerance } = request;
  need(['x', 'y'].includes(request.axis) && Number.isFinite(target) && target > 0 && Number.isFinite(tolerance) && tolerance >= 0,
    'explicit meander axis, target and tolerance required');
  const bounds = request.bounds;
  need(bounds && ['x1', 'y1', 'x2', 'y2'].every(k => Number.isFinite(bounds[k])) && bounds.x1 < bounds.x2 && bounds.y1 < bounds.y2,
    'explicit meander lane rectangle required');
  const u = p => request.axis === 'x' ? [p.x, p.y] : [p.y, p.x], s = u(a), t = u(b);
  need(Math.abs(s[1] - t[1]) < 1e-7 && t[0] > s[0], 'aligned increasing endpoints required');
  const ps = [s, ...wavesAt(s[1], target - (t[0] - s[0]), request.side, width + rules.clearance, request, s[0], t[0]), t];
  const points = compact(ps.map(p => request.axis === 'x' ? p : [p[1], p[0]]));
  need(points.every(p => p[0] - width / 2 >= bounds.x1 && p[0] + width / 2 <= bounds.x2
    && p[1] - width / 2 >= bounds.y1 && p[1] + width / 2 <= bounds.y2), 'meander copper exceeds its assigned lane');
  const tracks = [{ net, layer, width, points }], { findings, warnings, remainingErrors } = check(tracks);
  const measured = routeMetrics(points);
  if (Math.abs(measured.lengthMil - target) > tolerance + G.EPS) findings.push({ code: 'TARGET_LENGTH', net });
  return { ...report(!findings.length), findings, warnings, remainingErrors, tracks, vias: [], metrics: measured, targetLengthMil: target, toleranceMil: tolerance,
    scope: 'Single-ended geometric compensation only; no pair coupling, impedance, timing or native DRC acceptance.' };
}

function bundleCandidates(design, geometry, request) {
  const { model, pcb, rules, check, report } = planner(design, geometry, request);
  const matches = (pcb.review?.corridors || []).filter(c => c.name === request.corridor);
  need(typeof request.corridor === 'string' && request.corridor.trim() && matches.length === 1, 'name one unique linked corridor');
  const { lanes, pair, i, lo, hi, sign, capacity } = resolveBundle(design, model, matches[0]);
  need(capacity.ok, 'corridor is oversubscribed');
  const tuning = request.tuning;
  if (tuning !== undefined) {
    need(!pair, 'single-ended tuning cannot separate a differential pair');
    need(Number.isFinite(tuning?.targetLengthMil) && tuning.targetLengthMil > 0 && Number.isFinite(tuning.toleranceMil)
      && tuning.toleranceMil >= 0 && Array.isArray(tuning.sides) && tuning.sides.length === lanes.length
      && tuning.sides.every(s => s === 1 || s === -1), 'explicit target, tolerance and one side per lane required');
  }
  const swap = p => i ? [p[1], p[0]] : p;
  // Compare the original pad axes too. Compacting an already parallel bus to
  // minimum pitch adds two unnecessary doglegs per lane.
  const patterns = [lanes.map(lane => lane.at)];
  if (!pair) for (const bank of ['from', 'to']) {
    const positions = lanes.map(lane => lane[bank][1 - i]);
    if (!patterns.some(existing => existing.every((v, n) => v === positions[n]))) patterns.push(positions);
  }
  const runs = lanes.map(({ net, layer, width, from, to }, n) => {
    need(!model.tracks.some(t => t.net === net) && !model.vias.some(v => v.net === net), `${net} already has copper`);
    const [a, b] = (sign > 0 ? [from, to] : [to, from]).map(swap);
    return (at, entry, exit) => {
      const left = Math.abs(at - a[1]), right = Math.abs(at - b[1]);
      need(a[0] + left <= lo + G.EPS && b[0] - right >= hi - G.EPS, `insufficient 45-degree approach space for ${net}`);
      const base = b[0] - a[0] + (left + right) * (Math.SQRT2 - 1);
      const extra = tuning ? tuning.targetLengthMil - base : 0;
      need(!tuning || extra >= -tuning.toleranceMil - G.EPS, `target shorter than the baseline for ${net}`);
      const wave = tuning && extra > tuning.toleranceMil + G.EPS
        ? wavesAt(at, extra, tuning.sides[n], width + rules.clearance, tuning, lo, hi) : [];
      const x = entry ? lo - left : a[0], y = exit ? hi + right : b[0];
      const pts = compact([a, [x, a[1]], [x + left, at], ...wave, [y - right, at], [y, b[1]], b].map(swap));
      return { net, layer, width, points: sign > 0 ? pts : pts.reverse() };
    };
  });
  const seen = new Set(), candidates = [], rejected = [];
  for (const pattern of patterns) for (const entry of [false, true]) for (const exit of [false, true]) {
    let tracks;
    try { tracks = runs.map((run, n) => run(pattern[n], entry, exit)); }
    catch (e) {
      if (!e.message.startsWith('PCB tools:')) throw e;
      if (!seen.has(e.message)) rejected.push({ findings: [{ code: 'LANE_GEOMETRY', msg: e.message }] });
      seen.add(e.message); continue;
    }
    const key = JSON.stringify(tracks);
    if (seen.has(key)) continue;
    seen.add(key);
    const { findings, warnings, remainingErrors } = check(tracks);
    const metrics = tracks.map(t => ({ net: t.net, ...routeMetrics(t.points) }));
    if (tuning) for (const m of metrics) {
      if (Math.abs(m.lengthMil - tuning.targetLengthMil) > tuning.toleranceMil + G.EPS) findings.push({ code: 'TARGET_LENGTH', net: m.net });
    }
    if (findings.length) { rejected.push({ findings, metrics }); continue; }
    const lengths = metrics.map(m => m.lengthMil);
    candidates.push({ tracks, vias: [], metrics, warnings, remainingErrors, skewMil: Math.max(...lengths) - Math.min(...lengths),
      bends: metrics.reduce((sum, m) => sum + m.bends, 0), totalMil: lengths.reduce((sum, l) => sum + l, 0),
      executionStatus: 'NOT_EXECUTED', reason: request.reason });
  }
  candidates.sort((a, b) => a.bends - b.bends || a.totalMil - b.totalMil);
  return { ...report(candidates.length > 0), pair, capacity, candidates, rejected,
    scope: 'One declared single-layer corridor. Pair spacing is controlled on the common run only; no electrical or manufacturing qualification.' };
}
module.exports = { routeCandidates, meanderCandidate, bundleCandidates, routeMetrics, chamfer };
