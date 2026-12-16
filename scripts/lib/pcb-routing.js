'use strict';

// Bounded 45-degree search reimplemented in JS from the authorized pcb-fable
// grid-routing method. Naw contributes full-candidate rechecks and bend costs.
// One new two-terminal signal at a time; no implicit neck-down, rip-up or vias.
const G = require('./geom');
const DRC = require('./drc');
const M = require('./pcb-model');
const { need, modelOf, ruleOptions, endpoint, sameLayer, segmentGap, point } = M;
const { fingerprint } = require('./pcb-placement');
const seg = (a, b, net, layer, width) => ({ net, layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
function segmentRectGap(s, r) {
  if (G.segIntersectsRect(s, r)) return 0;
  const edges = [seg([r.x1, r.y1], [r.x2, r.y1]), seg([r.x2, r.y1], [r.x2, r.y2]),
    seg([r.x2, r.y2], [r.x1, r.y2]), seg([r.x1, r.y2], [r.x1, r.y1])];
  return Math.min(...edges.map(e => segmentGap(s, e)));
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
  need(request && typeof request.net === 'string' && typeof request.reason === 'string' && request.reason.trim().length >= 8, 'explicit net and engineering reason required');
  const model = modelOf(design, geometry), options = ruleOptions(design, false), rules = { ...DRC.DEFAULTS, ...options.rules };
  const net = request.net, layer = request.layer, width = request.width;
  const source = endpoint(model, request.from), target = endpoint(model, request.to);
  need(request.from !== request.to && source.net === net && target.net === net
    && model.pads.filter(p => p.net === net).length === 2, 'route needs exactly two distinct same-net pad endpoints');
  need(!/^(NC|DNC\d*|N\/C)$/i.test(net) && design.powers?.[net] !== 'down', 'ground/NC routing is not handled by this signal planner');
  need(!(design.expect?.pairs || []).some(p => p.includes(net)), 'single-net search cannot route an explicitly declared differential pair');
  need(model.copperLayers.includes(layer) && sameLayer(source.layer, layer) && sameLayer(target.layer, layer), 'explicit layer must reach both endpoint pads without a via');
  need(Number.isFinite(width) && width >= Math.max(rules.minTrack, options.netWidths[net] || 0), 'route width is below an existing rule or net floor');
  need(!model.tracks.some(t => t.net === net) && !model.vias.some(v => v.net === net), 'selected net already has copper; do not implicitly rework it');
  const grid = request.gridMil, maxNodes = request.maxNodes, bendCost = request.bendPenaltyMil;
  need(Number.isFinite(grid) && grid >= 1 && grid <= 100 && Number.isInteger(maxNodes) && maxNodes >= 1 && maxNodes <= 50000, 'explicit bounded gridMil/maxNodes required');
  need(Number.isFinite(bendCost) && bendCost >= 0 && bendCost <= 1000, 'explicit bounded bendPenaltyMil required');
  const baseline = DRC.checkGeometry(model, options);
  const baselineErrors = baseline.findings.filter(f => f.level === 'error');
  const nx = Math.ceil(model.outline.x2 / grid), ny = Math.ceil(model.outline.y2 / grid);
  need(nx * ny <= 250000, 'grid cell budget exceeded');
  const start = [source.x, source.y], goal = [target.x, target.y], margin = rules.edge + width / 2;
  const clear = s => {
    if ([s.x1, s.x2].some(x => x < margin || x > model.outline.x2 - margin)
      || [s.y1, s.y2].some(y => y < margin || y > model.outline.y2 - margin)) return false;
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
      const finish = tails(at, goal).find(ps => legal(ps));
      if (finish) {
        const before = []; for (let p = node; p; p = p.parent) before.push([start[0] + p.x * grid, start[1] + p.y * grid]);
        paths.push(compact([...before.reverse(), ...finish.slice(1)])); break;
      }
      for (let d = 0; d < dirs.length; d++) {
        const x = node.x + dirs[d][0], y = node.y + dirs[d][1], next = [start[0] + x * grid, start[1] + y * grid];
        if (!clear(seg(at, next, net, layer, width))) continue;
        const cost = node.g + grid * Math.hypot(...dirs[d]) + (node.d < 0 || node.d === d ? 0 : bendCost), nk = key(x, y, d);
        if (cost >= (best.get(nk) ?? Infinity)) continue;
        best.set(nk, cost); queue.push({ x, y, d, g: cost, f: cost + Math.hypot(goal[0] - next[0], goal[1] - next[1]), parent: node });
      }
    }
  }
  const signature = f => JSON.stringify(f);
  const old = new Set(baselineErrors.map(signature)), candidates = [], rejected = [];
  const distinct = new Set();
  for (const ps of paths) {
    const id = JSON.stringify(ps); if (distinct.has(id)) continue; distinct.add(id);
    const tracks = ps.slice(1).map((p, i) => seg(ps[i], p, net, layer, width));
    const checked = DRC.checkGeometry({ ...model, tracks: [...model.tracks, ...tracks] }, options);
    const failures = checked.findings.filter(f => f.level === 'error' && (!old.has(signature(f)) || f.code === 'D004' && f.net === net));
    if (failures.length) { rejected.push({ points: ps, findings: failures }); continue; }
    const measured = routeMetrics(ps);
    candidates.push({ tracks: [{ net, layer, width, points: ps }], vias: [], metrics: measured,
      scoreMil: measured.lengthMil + measured.bends * bendCost, reason: request.reason,
      warnings: checked.findings.filter(f => f.level === 'warn' && !baseline.findings.some(oldFinding => JSON.stringify(oldFinding) === JSON.stringify(f))),
      pending: ['Native DRC', 'Return path', 'Impedance', 'Manufacturing'], executionStatus: 'NOT_EXECUTED' });
  }
  candidates.sort((a, b) => a.scoreMil - b.scoreMil || a.metrics.rightAngles - b.metrics.rightAngles);
  return { ok: candidates.length > 0, geometryHash: fingerprint(model), candidates, rejected,
    baselineFindings: baselineErrors, baselineClean: baselineErrors.length === 0,
    incrementalOnly: baselineErrors.length > 0, acceptance: baselineErrors.length ? 'NO_NEW_ERRORS_ON_LISTED_BASELINE' : 'BASELINE_AND_CANDIDATE_CLEAN',
    search: { expanded, exhausted, maxNodes, gridMil: grid },
    scope: 'Single-layer new two-terminal net; candidate is checked incrementally against every listed baseline error and does not clear it. Baseline findings remain; no copper written.' };
}

/** Single-ended length compensation in an explicitly assigned lane, not a differential-pair solver. */
function meanderCandidate(design, geometry, request) {
  const model = modelOf(design, geometry), opt = ruleOptions(design, false), rules = { ...DRC.DEFAULTS, ...opt.rules };
  const a = endpoint(model, request.from), b = endpoint(model, request.to), net = request.net;
  need(a.net === net && b.net === net && request.from !== request.to && model.pads.filter(p => p.net === net).length === 2, 'meander needs a two-terminal net');
  need(!(design.expect?.pairs || []).some(p => p.includes(net)), 'single-ended meander cannot claim differential-pair routing');
  need(!model.tracks.some(t => t.net === net) && !model.vias.some(v => v.net === net), 'meander only plans a new net, not old copper rework');
  need(design.powers?.[net] !== 'down' && !/^(NC|DNC\d*|N\/C)$/i.test(net), 'ground/NC meander is unsupported');
  need(typeof request.reason === 'string' && request.reason.trim().length >= 8, 'meander engineering reason required');
  const { layer, width, waves, pitchMil: pitch, bevelMil: bevel, startMil: start, targetLengthMil: target, toleranceMil: tolerance } = request;
  need(model.copperLayers.includes(layer) && sameLayer(a.layer, layer) && sameLayer(b.layer, layer), 'meander layer must reach both pads');
  need(Number.isFinite(width) && width >= Math.max(rules.minTrack, opt.netWidths[net] || 0), 'meander width below rule');
  need(['x', 'y'].includes(request.axis) && [1, -1].includes(request.side) && Number.isInteger(waves) && waves >= 1 && waves <= 16,
    'explicit meander axis, side and 1..16 waves required');
  need([pitch, bevel, start, target, tolerance].every(Number.isFinite) && bevel > 0 && pitch > 4 * bevel
    && tolerance >= 0 && target > 0 && pitch >= width + rules.clearance + 4 * bevel, 'invalid meander dimensions or self spacing');
  const bounds = request.bounds;
  need(bounds && ['x1', 'y1', 'x2', 'y2'].every(k => Number.isFinite(bounds[k])) && bounds.x1 < bounds.x2 && bounds.y1 < bounds.y2,
    'explicit meander lane rectangle required');
  const u = p => request.axis === 'x' ? [p.x, p.y] : [p.y, p.x], s = u(a), t = u(b);
  need(Math.abs(s[1] - t[1]) < 1e-7 && t[0] > s[0] && start > s[0] && start + waves * pitch < t[0], 'aligned increasing endpoints and interior wave region required');
  const straight = t[0] - s[0], amplitude = ((target - straight) / waves + bevel * (8 - 4 * Math.SQRT2)) / 2;
  need(amplitude >= 2 * bevel && 2 * bevel * Math.SQRT2 >= width + rules.clearance, 'target length or bevel cannot maintain separated meander legs');
  const ps = [s, [start, s[1]]];
  for (let i = 0; i < waves; i++) {
    const x = start + i * pitch, y = s[1], sign = request.side;
    for (const [dx, dy] of [[bevel, bevel], [bevel, amplitude - bevel], [2 * bevel, amplitude],
      [pitch - 2 * bevel, amplitude], [pitch - bevel, amplitude - bevel], [pitch - bevel, bevel], [pitch, 0]]) ps.push([x + dx, y + sign * dy]);
  }
  ps.push(t);
  const points = compact(ps.map(p => request.axis === 'x' ? p : [p[1], p[0]]));
  need(points.every(p => p[0] - width / 2 >= bounds.x1 && p[0] + width / 2 <= bounds.x2
    && p[1] - width / 2 >= bounds.y1 && p[1] + width / 2 <= bounds.y2), 'meander copper exceeds its assigned lane');
  const tracks = points.slice(1).map((p, i) => seg(points[i], p, net, layer, width));
  const selfFailures = [];
  const touches = (a, b) => [[a.x1, a.y1], [a.x2, a.y2]].some(([x, y]) =>
    [[b.x1, b.y1], [b.x2, b.y2]].some(([u, v]) => Math.hypot(x - u, y - v) < 1e-6));
  for (let i = 0; i < tracks.length; i++) for (let j = i + 1; j < tracks.length; j++)
    if (!touches(tracks[i], tracks[j]) && segmentGap(tracks[i], tracks[j]) < width + rules.clearance - 1e-7)
      selfFailures.push({ code: 'SELF_CLEARANCE', segments: [i, j] });
  const existing = DRC.checkGeometry(model, opt);
  const baselineErrors = existing.findings.filter(f => f.level === 'error');
  const old = new Set(baselineErrors.map(f => JSON.stringify(f)));
  const checked = DRC.checkGeometry({ ...model, tracks: [...model.tracks, ...tracks] }, opt);
  const failures = checked.findings.filter(f => f.level === 'error' && (!old.has(JSON.stringify(f)) || f.code === 'D004' && f.net === net));
  const measured = routeMetrics(points);
  return { ok: !failures.length && !selfFailures.length && Math.abs(measured.lengthMil - target) <= tolerance,
    geometryHash: fingerprint(model), findings: [...failures, ...selfFailures], baselineFindings: baselineErrors,
    baselineClean: baselineErrors.length === 0, incrementalOnly: baselineErrors.length > 0,
    acceptance: baselineErrors.length ? 'NO_NEW_ERRORS_ON_LISTED_BASELINE' : 'BASELINE_AND_CANDIDATE_CLEAN',
    warnings: checked.findings.filter(f => f.level === 'warn' && !existing.findings.some(oldFinding => JSON.stringify(oldFinding) === JSON.stringify(f))),
    tracks: [{ net, layer, width, points }], vias: [], metrics: measured, targetLengthMil: target, toleranceMil: tolerance,
    executionStatus: 'NOT_EXECUTED', scope: 'Single-ended geometric compensation only; incrementally checked against listed baseline errors that remain unresolved; no pair coupling, impedance, timing or native DRC acceptance.' };
}
module.exports = { routeCandidates, meanderCandidate, routeMetrics, chamfer };
