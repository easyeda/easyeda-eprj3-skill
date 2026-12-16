/** Straight inward offsets before any collapse or split; no topology repair or bbox substitute. */
import { parseSimpleOutline, outlinePolygonInset } from './pcb-simple-outline.mjs';

const EPS = 1e-7;
const rejected = reason => ({ ok: false, status: 'NOT_VERIFIED', reason });
const pathFor = points => [...points[0], 'L', ...points.slice(1).flat(), ...points[0]];

export function insetOrthogonalOutline(input, insetMil) {
  const original = parseSimpleOutline(input);
  if (!original.ok) return rejected(original.reason);
  if (!Number.isFinite(insetMil) || insetMil < 0) return rejected('Invalid inward offset');
  if (original.segments.some(edge => edge.x1 !== edge.x2 && edge.y1 !== edge.y2))
    return rejected('Only axis-aligned orthogonal outlines support pour offset; slanted edges are unverified');
  const points = original.points.filter((point, index, all) => {
    const previous = all[(index + all.length - 1) % all.length], next = all[(index + 1) % all.length];
    return !(previous[0] === point[0] && point[0] === next[0]
      || previous[1] === point[1] && point[1] === next[1]);
  });
  if (points.length < 4) return rejected('Orthogonal outline has no area');
  const shiftedEdges = points.map((point, index) => {
    const next = points[(index + 1) % points.length], dx = next[0] - point[0], dy = next[1] - point[1];
    const nx = -Math.sign(dy) * original.orientation, ny = Math.sign(dx) * original.orientation;
    return { x: point[0] + nx * insetMil, y: point[1] + ny * insetMil, dx, dy };
  });
  const insetPoints = shiftedEdges.map((edge, index, all) => {
    const previous = all[(index + all.length - 1) % all.length];
    return edge.dx === 0 ? [edge.x, previous.y] : [previous.x, edge.y];
  });
  for (let i = 0; i < insetPoints.length; i++) {
    const point = insetPoints[i], next = insetPoints[(i + 1) % insetPoints.length], edge = shiftedEdges[i];
    const direction = (next[0] - point[0]) * Math.sign(edge.dx) + (next[1] - point[1]) * Math.sign(edge.dy);
    if (!Number.isFinite(direction) || direction <= EPS)
      return rejected('Inward offset collapses or reverses an edge; split or vanished regions are unverified');
  }
  const inset = parseSimpleOutline(pathFor(insetPoints));
  if (!inset.ok || inset.orientation !== original.orientation)
    return rejected('Inward offset self-intersects, touches, splits, or degenerates: ' + (inset.reason || 'orientation'));
  const clearance = outlinePolygonInset(original, inset.points);
  if (clearance === null || clearance < insetMil - EPS)
    return rejected('Inward offset is not fully inside the real boundary at the required margin');
  return { ok: true, method: 'orthogonal-straight-offset-before-topology-change', insetMil,
    path: [...inset.path], bbox: { ...inset.bbox }, outline: inset, minimumInsetMil: clearance };
}
