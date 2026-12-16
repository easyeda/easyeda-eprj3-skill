import { pcbRouteQuality } from '../scripts/pcb-route-quality.mjs';
import { routingData } from './routing-quality.mjs';

const EPS = 1e-6;
export const DEFAULT_RIGHT_ANGLE_PENALTY_MIL = 24;
export const DEFAULT_BEND_PENALTY_MIL = 1;

const segmentOf = (step) => step?.action === 'create_segment' ? step.parameters : step;

export function routeStyleMetrics(input = []) {
  const segments = input.map(segmentOf).map((s) => s &&
    [s.x1, s.y1, s.x2, s.y2].every(Number.isFinite) && Number.isFinite(s.layerId) ? s : null);
  let bends = 0, rightAngleBends = 0, lengthMil = 0;
  for (const s of segments) if (s) lengthMil += Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  for (let i = 1; i < segments.length; i++) {
    const a = segments[i - 1], b = segments[i];
    if (!a || !b || a.layerId !== b.layerId || a.net !== b.net || Math.hypot(a.x2 - b.x1, a.y2 - b.y1) > 0.001) continue;
    const ax = a.x2 - a.x1, ay = a.y2 - a.y1, bx = b.x2 - b.x1, by = b.y2 - b.y1;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < EPS || lb < EPS) continue;
    const cosine = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    const angle = Math.acos(cosine) * 180 / Math.PI;
    if (angle <= 1 || angle >= 179) continue;
    bends++;
    if (Math.abs(angle - 90) <= 1) rightAngleBends++;
  }
  return { lengthMil, bends, rightAngleBends };
}

/** Reuse the same original board and net-local baseline during synchronous candidate scoring. */
export function createRouteStyleContext(board) {
  return { board, data: routingData(board), nets: new Map() };
}

const cornerKey = (c) => JSON.stringify([c.net, c.layer, c.x.toFixed(4), c.y.toFixed(4), c.angle.toFixed(3)]);

function exposedBendDelta(input, board, context) {
  const cache = context?.board === board ? context : createRouteStyleContext(board);
  const additions = input.map(segmentOf).filter((s) => s &&
    [s.x1, s.y1, s.x2, s.y2, s.layerId].every(Number.isFinite));
  const addedVias = input.filter((s) => s?.action === 'create_via').map((s) => s.parameters);
  const nets = new Set([...additions, ...addedVias].map((s) => s.net));
  const exposed = [], protectedJunctions = [];
  for (const net of nets) {
    let baseline = cache.nets.get(net);
    if (!baseline) {
      const data = { pads: cache.data.pads.filter((p) => p.net === net),
        lines: cache.data.lines.filter((l) => l.net === net), vias: cache.data.vias.filter((v) => v.net === net) };
      const quality = pcbRouteQuality(data);
      baseline = { data, exposed: new Set(quality.rightAngleBends.map(cornerKey)),
        protected: new Set(quality.protectedRightAngleJunctions.map(cornerKey)) };
      cache.nets.set(net, baseline);
    }
    const after = pcbRouteQuality({ ...baseline.data,
      lines: [...baseline.data.lines, ...additions.filter((s) => s.net === net).map((s) => ({ ...s, layer: s.layerId, w: s.widthMil }))],
      vias: [...baseline.data.vias, ...addedVias.filter((v) => v.net === net).map((v) => ({ ...v, diameter: v.diameterMil, holeDiameter: v.holeMil }))] });
    exposed.push(...after.rightAngleBends.filter((c) => !baseline.exposed.has(cornerKey(c))));
    protectedJunctions.push(...after.protectedRightAngleJunctions.filter((c) => !baseline.protected.has(cornerKey(c))));
  }
  return { exposed, protectedJunctions };
}

export function routeStyleScore(input, { viaPenaltyMil = 100,
  rightAnglePenaltyMil = DEFAULT_RIGHT_ANGLE_PENALTY_MIL,
  bendPenaltyMil = DEFAULT_BEND_PENALTY_MIL, board = null, context = null } = {}) {
  const metrics = routeStyleMetrics(input);
  const vias = input.filter((s) => s?.action === 'create_via').length;
  const delta = board ? exposedBendDelta(input, board, context) : null;
  const rightAngleBends = delta ? delta.exposed.length : metrics.rightAngleBends;
  return { ...metrics, rightAngleBends, vias, pathMetrics: metrics,
    metricsScope: delta ? 'New exposed degree-two right-angle bends relative to the original board; internal path length and bend count.' : 'Internal ordered path geometry only; existing copper joins are not inspected.',
    ...(delta ? { newExposedRightAngleBends: delta.exposed, protectedRightAngleJunctions: delta.protectedJunctions } : {}),
    penaltyMil: vias * viaPenaltyMil
    + rightAngleBends * rightAnglePenaltyMil + metrics.bends * bendPenaltyMil,
  scoreMil: metrics.lengthMil + vias * viaPenaltyMil
    + rightAngleBends * rightAnglePenaltyMil + metrics.bends * bendPenaltyMil };
}

/** Create a small, bounded set of checked-later 45-degree bevel alternatives. */
export function chamferPolylineVariants(points, distances = [8, 16, 24]) {
  if (!Array.isArray(points) || points.length < 3) return [];
  const corners = [];
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1], v = points[i], b = points[i + 1];
    const ax = v[0] - a[0], ay = v[1] - a[1], bx = b[0] - v[0], by = b[1] - v[1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 0.01 || lb < 0.01 || Math.abs((ax * bx + ay * by) / (la * lb)) > 0.01745) continue;
    corners.push({ index: i, a, v, b, u: [ax / la, ay / la], w: [bx / lb, by / lb], max: Math.min(la, lb) * 0.45 });
  }
  if (!corners.length) return [];
  const variants = new Map();
  const make = (selected, suffix) => {
    const byIndex = new Map(selected.map((x) => [x.corner.index, x.trim]));
    const out = [points[0]];
    for (let i = 1; i < points.length - 1; i++) {
      const trim = byIndex.get(i), v = points[i];
      if (!trim) { out.push(v); continue; }
      const corner = corners.find((x) => x.index === i);
      out.push([v[0] - corner.u[0] * trim, v[1] - corner.u[1] * trim]);
      out.push([v[0] + corner.w[0] * trim, v[1] + corner.w[1] * trim]);
    }
    out.push(points.at(-1));
    const key = out.map((p) => p.map((n) => Math.round(n * 10000) / 10000).join(',')).join(';');
    if (key !== points.map((p) => p.join(',')).join(';')) variants.set(key, { id: 'chamfer-' + suffix, points: out });
  };
  for (const requested of distances) {
    const selected = corners.map((corner) => ({ corner, trim: Math.min(requested, corner.max) }))
      .filter((x) => x.trim >= 0.5);
    if (selected.length) make(selected, 'all-' + requested);
  }
  if (corners.length > 1) for (const corner of corners) {
    const trim = Math.min(16, corner.max);
    if (trim >= 0.5) make([{ corner, trim }], 'corner-' + corner.index + '-16');
  }
  return [...variants.values()];
}

