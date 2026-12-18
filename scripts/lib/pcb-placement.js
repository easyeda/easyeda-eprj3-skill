'use strict';

/* Relation/row/module candidate discipline adapted from authorized source
 * workflows; explicit pad-service and incremental checks are rewritten against
 * this repository's geometry. No source CLI, global context or writer is copied.
 * Explicit candidates only: the AI selects a result and authors pcb.place.
 */
const G = require('./geom');
const DRC = require('./drc');
const { review } = require('./layout-review');
const { bundleCandidates } = require('./pcb-routing');
const { need, point, pose, pcbOf, modelOf, ruleOptions, endpoint, envelope, center, baselineAt, fingerprint } = require('./pcb-model');
const angleEqual = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180) < 0.001;
const samePose = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.001 && angleEqual(a[2], b[2]);

function placementChecks(design, geometry, current, placements, pending = []) {
  const proposed = modelOf(design, geometry, placements);
  const changed = Object.keys(placements).filter(ref => !samePose(current.placements[ref], placements[ref]));
  for (const [ref, fixed] of Object.entries(pcbOf(design).review?.fixed || {})) {
    need(pose(fixed) && proposed.placements[ref], 'invalid fixed placement ' + ref);
    need(samePose(fixed, proposed.placements[ref]), 'fixed component cannot move: ' + ref);
  }
  for (const ref of changed) {
    const nets = new Set(current.pads.filter(p => p.ref === ref).map(p => p.net));
    need(!current.tracks.some(t => nets.has(t.net)) && !current.vias.some(v => nets.has(v.net)), 'existing copper requires an explicit rework plan: ' + ref);
  }
  const checks = DRC.checkGeometry(proposed, ruleOptions(design, true));
  const pcbSpec = { ...pcbOf(design), place: proposed.placements };
  if (!current.tracks.length && !current.vias.length) pcbSpec.mode = 'placed-only';
  // Only row alignment may wait for the last member. Never waive copper,
  // clearance, fixed poses, service links or routing reservations in transit.
  if (pending.length && pcbSpec.review?.rows) {
    const rows = pcbSpec.review.rows.filter(row => !pending.includes(row.centerOn) && !row.refs.some(ref => pending.includes(ref)));
    pcbSpec.review = { ...pcbSpec.review, rows };
  }
  const checkedDesign = { ...design, pcbSpec };
  const errors = [...checks.findings, ...review(checkedDesign, geometry).findings].filter(f => f.level === 'error');
  return { model: proposed, errors, ok: errors.length === 0, changed };
}

function metrics(design, model, links = []) {
  const rails = new Set(Object.keys(design.powers || {})), byNet = new Map();
  for (const p of model.pads) {
    if (!p.net || rails.has(p.net) || design.nets?.[p.net]?.power || /^(NC|DNC\d*|N\/C)$/i.test(p.net)) continue;
    if (!byNet.has(p.net)) byNet.set(p.net, []);
    byNet.get(p.net).push(p);
  }
  let hpwlMil = 0;
  for (const ps of byNet.values()) if (ps.length > 1) {
    hpwlMil += Math.max(...ps.map(p => p.x)) - Math.min(...ps.map(p => p.x))
      + Math.max(...ps.map(p => p.y)) - Math.min(...ps.map(p => p.y));
  }
  need(Array.isArray(links) && links.length <= 128, 'at most 128 explicit service links');
  const rays = links.map(link => {
    const a = endpoint(model, link.from), b = endpoint(model, link.to);
    need(a.net && a.net === b.net && link.from !== link.to, 'service links require distinct same-net pads');
    return { net: a.net, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
  });
  let crossings = 0;
  const cross = (s, x, y) => (s.x2 - s.x1) * (y - s.y1) - (s.y2 - s.y1) * (x - s.x1);
  for (let i = 0; i < rays.length; i++) for (let j = i + 1; j < rays.length; j++) {
    const a = rays[i], b = rays[j];
    if (a.net !== b.net && cross(a, b.x1, b.y1) * cross(a, b.x2, b.y2) < -1e-6
      && cross(b, a.x1, a.y1) * cross(b, a.x2, a.y2) < -1e-6) crossings++;
  }
  return { hpwlMil, serviceDistanceMil: rays.reduce((n, r) => n + G.segLen(r), 0), crossings,
    scope: 'Signal HPWL and explicit pad links only; shared rails do not infer ownership or routability.' };
}

function comparePlacements(design, geometry, request) {
  need(request && Array.isArray(request.candidates) && request.candidates.length >= 1 && request.candidates.length <= 128, 'supply 1..128 explicit placement candidates');
  const probe = request.probeBundle;
  if (probe !== undefined) need(probe && typeof probe.corridor === 'string' && request.candidates.length <= 8,
    'probeBundle requires a named corridor and at most 8 placement alternatives');
  const before = modelOf(design, geometry), ids = new Set(), accepted = [], rejected = [];
  for (const candidate of request.candidates) {
    need(candidate && typeof candidate.id === 'string' && candidate.id && !ids.has(candidate.id), 'unique candidate id required'); ids.add(candidate.id);
    need(typeof candidate.reason === 'string' && candidate.reason.trim().length >= 8, 'each candidate needs an engineering reason');
    need(candidate.place && typeof candidate.place === 'object' && !Array.isArray(candidate.place) && Object.keys(candidate.place).length > 0, 'explicit candidate.place required');
    try {
      const result = placementChecks(design, geometry, before, candidate.place);
      if (!result.ok) { rejected.push({ id: candidate.id, findings: result.errors }); continue; }
      const pending = result.changed.slice(), order = [], placed = {};
      while (pending.length) {
        const i = pending.length === 1 ? 0 : pending.findIndex(ref => placementChecks(design, geometry, before,
          { ...placed, [ref]: candidate.place[ref] }, pending.filter(other => other !== ref)).ok);
        if (i < 0) break;
        const ref = pending.splice(i, 1)[0]; placed[ref] = candidate.place[ref]; order.push(ref);
      }
      if (pending.length) { rejected.push({ id: candidate.id, reason: 'NO_SAFE_SERIAL_ORDER', blocked: pending }); continue; }
      const score = metrics(design, result.model, request.links);
      if (probe) {
        const pcbSpec = { ...pcbOf(design), place: result.model.placements };
        const trial = bundleCandidates({ ...design, pcbSpec }, geometry, { ...probe, reason: candidate.reason });
        if (!trial.ok) {
          rejected.push({ id: candidate.id, reason: 'NO_CHECKED_BUNDLE', corridor: probe.corridor, rejected: trial.rejected });
          continue;
        }
        const { bends, totalMil, skewMil } = trial.candidates[0];
        score.bundle = { corridor: probe.corridor, alternatives: trial.candidates.length, bends, totalMil, skewMil };
      }
      accepted.push({ id: candidate.id, reason: candidate.reason, place: structuredClone(candidate.place),
        serialOrder: order, metrics: score, executionStatus: 'NOT_EXECUTED' });
    } catch (error) { rejected.push({ id: candidate.id, reason: error.message }); }
  }
  accepted.sort((a, b) => a.metrics.crossings - b.metrics.crossings
    || (probe && (a.metrics.bundle.bends - b.metrics.bundle.bends || a.metrics.bundle.totalMil - b.metrics.bundle.totalMil))
    || a.metrics.serviceDistanceMil - b.metrics.serviceDistanceMil
    || a.metrics.hpwlMil - b.metrics.hpwlMil || a.id.localeCompare(b.id));
  return { ok: accepted.length > 0, geometryHash: fingerprint(before), candidates: accepted, rejected,
    scope: 'Row alignment is final-group only. Serial moves retain clearance, service and copper checks. No board is written.' };
}

function placementCandidates(design, geometry, request) {
  need(request && typeof request.reason === 'string' && request.reason.trim().length >= 8, 'engineering reason required');
  const current = modelOf(design, geometry), candidates = [];
  let links = request.links;
  const add = place => { need(candidates.length < 128, 'placement candidate budget exceeded'); candidates.push({ id: 'pose-' + (candidates.length + 1), reason: request.reason, place }); };
  if (request.kind === 'near') {
    const fp = geometry.footprints.find(f => f.ref === request.ref), anchor = endpoint(current, request.anchor);
    need(fp && Array.isArray(request.angles) && request.angles.length > 0 && request.angles.length <= 8 && request.angles.every(Number.isFinite), 'explicit target and bounded angles required');
    need(Number.isFinite(request.gridMil) && request.gridMil > 0 && Number.isFinite(request.radiusMil) && request.radiusMil > 0 && request.radiusMil <= 500, 'bounded positive radiusMil/gridMil required');
    const target = endpoint(current, request.ref + '.' + request.pad);
    need(target.net && target.net === anchor.net && target.ref !== anchor.ref, 'near requires a same-net pad on another component');
    links ??= [{ from: request.ref + '.' + request.pad, to: request.anchor }];
    const pad = fp.pads.find(p => String(p.num) === String(request.pad)), n = Math.floor(request.radiusMil / request.gridMil);
    need((2 * n + 1) ** 2 * request.angles.length <= 128, 'near search exceeds 128 candidates; enlarge gridMil');
    for (let x = -n; x <= n; x++) for (let y = -n; y <= n; y++) for (const angle of request.angles) {
      if (Math.hypot(x, y) * request.gridMil > request.radiusMil + 1e-7) continue;
      const r = G.rotate(pad.at[0], pad.at[1], angle);
      add({ [request.ref]: [anchor.x + x * request.gridMil - r.x, anchor.y + y * request.gridMil - r.y, angle] });
    }
  } else if (request.kind === 'row' || request.kind === 'chain') {
    need(Array.isArray(request.refs) && request.refs.length >= 1 && request.refs.length <= 64 && new Set(request.refs).size === request.refs.length, 'explicit unique row/chain refs required');
    need(point(request.start) && ['x', 'y'].includes(request.axis) && [1, -1].includes(request.direction), 'explicit start, axis and direction required');
    const map = {}, axis = request.axis === 'x' ? 0 : 1, along = request.axis, cross = axis ? 'x' : 'y';
    const useBounds = request.baseline !== undefined || request.centerOn !== undefined;
    need(request.baseline === undefined || ['min', 'center', 'max'].includes(request.baseline), 'invalid row baseline');
    let cursor = request.start[axis], min = Infinity, max = -Infinity;
    for (const [i, ref] of request.refs.entries()) {
      const fp = geometry.footprints.find(f => f.ref === ref);
      need(fp && Number.isFinite(request.angles?.[ref]), 'explicit component angle required: ' + ref);
      const local = envelope(fp, [0, 0, request.angles[ref]]);
      const p = request.start.slice();
      if (useBounds) p[1 - axis] -= baselineAt(local, cross, request.baseline);
      if (request.kind === 'row') {
        need(Number.isFinite(request.pitchMil) && request.pitchMil > 0, 'positive row pitchMil required');
        p[axis] += i * request.pitchMil * request.direction;
        if (useBounds) p[axis] -= center(local, along);
      } else {
        need(Number.isFinite(request.gapMil) && request.gapMil >= 0, 'explicit chain gapMil required');
        p[axis] = cursor - local[along + (request.direction === 1 ? '1' : '2')];
        cursor += ((local[along + '2'] - local[along + '1']) + request.gapMil) * request.direction;
      }
      min = Math.min(min, p[axis] + local[along + '1']); max = Math.max(max, p[axis] + local[along + '2']);
      map[ref] = [...p, request.angles[ref]];
    }
    if (request.centerOn !== undefined) {
      const anchor = request.centerOn === 'board' ? current.outline : current.footprints.find(f => f.ref === request.centerOn)?.rect;
      need(anchor && !request.refs.includes(request.centerOn), 'centerOn must be board or a resolved reference outside the row');
      const shift = center(anchor, along) - (min + max) / 2;
      for (const p of Object.values(map)) p[axis] += shift;
    }
    add(map);
  } else if (request.kind === 'module') {
    need(request.template && typeof request.template === 'object' && !Array.isArray(request.template), 'role-to-local-pose template required');
    need(Array.isArray(request.instances) && request.instances.length >= 1 && request.instances.length <= 32, 'bounded explicit module instances required');
    const map = {};
    for (const instance of request.instances) {
      need(point(instance.origin) && Number.isFinite(instance.angle), 'module origin and angle required');
      for (const [role, local] of Object.entries(request.template)) {
        const ref = instance.refs?.[role];
        need(pose(local) && current.placements[ref] && !Object.hasOwn(map, ref), 'unique mapped module role required: ' + role);
        const r = G.rotate(local[0], local[1], instance.angle);
        map[ref] = [instance.origin[0] + r.x, instance.origin[1] + r.y, instance.angle + local[2]];
      }
    }
    add(map);
  } else need(false, 'supported placement kind: near, row, chain or module');
  return comparePlacements(design, geometry, { candidates, links });
}

module.exports = { placementCandidates, comparePlacements, metrics, fingerprint };
