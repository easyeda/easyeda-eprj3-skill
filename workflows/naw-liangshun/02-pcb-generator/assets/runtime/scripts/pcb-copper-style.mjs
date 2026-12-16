/** 合并重复铜箔、保留电气分支与盘心，再在净空许可范围内简化和切角。 */
import { padDist, distSegSeg, segmentPadDistance } from './p2-pcbmaze.mjs';
import { pcbRules } from './pcb-rules.mjs';
const EPS = .0001;
const key = (l, x, y) => `${l.net}/${l.layer}/${x.toFixed(4)}/${y.toFixed(4)}`;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const point = (l, end) => ({ x: l[`x${end}`], y: l[`y${end}`] });
const segments = (points, l) => points.slice(1).map((p, i) => ({ net: l.net, layer: l.layer,
  x1: points[i].x, y1: points[i].y, x2: p.x, y2: p.y, w: l.w })).filter(s => distance(point(s, 1), point(s, 2)) > EPS);
const onSegment = (p, l) => {
  const dx = l.x2 - l.x1, dy = l.y2 - l.y1, length = Math.hypot(dx, dy);
  return length > EPS && Math.abs((p.x - l.x1) * dy - (p.y - l.y1) * dx) / length <= EPS
    && (p.x - l.x1) * (p.x - l.x2) + (p.y - l.y1) * (p.y - l.y2) <= EPS;
};

export function cleanCopper({ lines, pads, vias }) {
  const groups = new Map(), passthrough = [];
  for (const l of lines) {
    const dx = l.x2 - l.x1, dy = l.y2 - l.y1;
    if (Math.hypot(dx, dy) <= EPS) continue;
    const axis = Math.abs(dx) <= EPS ? 'V' : Math.abs(dy) <= EPS ? 'H'
      : Math.abs(Math.abs(dx) - Math.abs(dy)) <= EPS ? (dx * dy > 0 ? 'D+' : 'D-') : null;
    if (!axis) { passthrough.push(l); continue; }
    const offset = axis === 'V' ? l.x1 : axis === 'H' ? l.y1 : axis === 'D+' ? l.y1 - l.x1 : l.y1 + l.x1;
    const k = `${l.net}/${l.layer}/${l.w}/${axis}/${offset.toFixed(4)}`;
    if (!groups.has(k)) groups.set(k, { l, axis, offset, spans: [] });
    const t1 = axis === 'V' ? l.y1 : l.x1, t2 = axis === 'V' ? l.y2 : l.x2;
    groups.get(k).spans.push([Math.min(t1, t2), Math.max(t1, t2)]);
  }
  const merged = [...passthrough];
  for (const { l, axis, offset, spans } of groups.values()) {
    spans.sort((a, b) => a[0] - b[0]);
    const union = [];
    for (const s of spans) {
      const last = union.at(-1);
      if (last && s[0] <= last[1] + EPS) last[1] = Math.max(last[1], s[1]);
      else union.push([...s]);
    }
    const xy = t => axis === 'V' ? { x: offset, y: t } : { x: t,
      y: axis === 'H' ? offset : axis === 'D+' ? t + offset : offset - t };
    for (const [a, b] of union) merged.push(...segments([xy(a), xy(b)], l));
  }
  // 盘心、换层孔和T分支是电气节点，不能在共线合并时被吞掉。
  const byNetLayer = new Map();
  const add = (l, p) => {
    const k = `${l.net}/${l.layer}`;
    if (!byNetLayer.has(k)) byNetLayer.set(k, new Map());
    byNetLayer.get(k).set(`${p.x.toFixed(4)}/${p.y.toFixed(4)}`, p);
  };
  for (const l of merged) { add(l, point(l, 1)); add(l, point(l, 2)); }
  for (const p of pads.filter(p => p.net && p.multi)) {
    for (const layer of p.through ? [1, 2, 15, 16] : [p.layer]) add({ net: p.net, layer }, p);
  }
  for (const v of vias) for (const layer of [1, 2, 15, 16]) add({ net: v.net, layer }, v);
  return merged.flatMap(l => {
    const points = [...byNetLayer.get(`${l.net}/${l.layer}`).values()].filter(p => onSegment(p, l))
      .sort((a, b) => distance(a, point(l, 1)) - distance(b, point(l, 1)));
    return segments(points, l);
  });
}

function graph(lines) {
  const nodes = new Map();
  lines.forEach((l, index) => {
    for (const end of [1, 2]) {
      const p = point(l, end), k = key(l, p.x, p.y);
      if (!nodes.has(k)) nodes.set(k, { ...p, edges: [] });
      nodes.get(k).edges.push(index);
    }
  });
  return nodes;
}

export function smoothCopper({ pads, vias, lines, accepts, nets = null }) {
  let current = cleanCopper({ pads, vias, lines });
  const changes = [], rejected = [];
  const nodes = graph(current), anchors = new Set();
  for (const p of [...pads.filter(p => p.net && p.multi), ...vias]) {
    for (const layer of p.through || p.layer == null ? [1, 2, 15, 16] : [p.layer]) anchors.add(key({ net: p.net, layer }, p.x, p.y));
  }
  for (const [k, node] of nodes) if (node.edges.length !== 2) anchors.add(k);
  // 坐标不同的铜宽搭接也是电气节点；接收段两端固定，防止简化/切角移走接触面。
  const protect = l => { anchors.add(key(l, l.x1, l.y1)); anchors.add(key(l, l.x2, l.y2)); };
  const grouped = new Map();
  for (const l of current) {
    const k = `${l.net}/${l.layer}`;
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(l);
    if (pads.some(p => p.net === l.net && (p.through || p.layer === l.layer)
      && !onSegment(p, l) && segmentPadDistance(l, p) < l.w / 2 - EPS)
      || vias.some(v => v.net === l.net && !onSegment(v, l)
        && distSegSeg(v.x, v.y, v.x, v.y, l.x1, l.y1, l.x2, l.y2)
          < l.w / 2 + (v.diameter ?? pcbRules.viaDiameter) / 2 - EPS)) protect(l);
  }
  for (const list of grouped.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j], r = (a.w + b.w) / 2;
    if (Math.max(a.x1, a.x2) + r < Math.min(b.x1, b.x2) || Math.max(b.x1, b.x2) + r < Math.min(a.x1, a.x2)
      || Math.max(a.y1, a.y2) + r < Math.min(b.y1, b.y2) || Math.max(b.y1, b.y2) + r < Math.min(a.y1, a.y2)) continue;
    if ([point(a, 1), point(a, 2)].some(p => [point(b, 1), point(b, 2)].some(q => distance(p, q) < EPS))) continue;
    if (distSegSeg(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2) < r - EPS) { protect(a); protect(b); }
  }
  const seen = new Set(), replacements = new Map();
  const noPadBend = (points, l) => points.slice(1, -1).every(p => !pads.some(q => q.net === l.net
    && (q.through || q.layer === l.layer) && padDist(p.x, p.y, q) < -EPS));
  for (const start of anchors) for (const edge of nodes.get(start)?.edges || []) {
    if (seen.has(edge)) continue;
    let at = start, next = edge;
    const chain = [], points = [nodes.get(start)];
    while (!seen.has(next)) {
      seen.add(next); chain.push(next);
      const l = current[next], a = key(l, l.x1, l.y1), b = key(l, l.x2, l.y2);
      at = a === at ? b : a; points.push(nodes.get(at));
      if (anchors.has(at)) break;
      next = nodes.get(at).edges.find(i => i !== next);
    }
    const l = current[edge];
    if (chain.length < 2 || nets && !nets.has(l.net)) continue;
    const a = points[0], b = points.at(-1), dx = b.x - a.x, dy = b.y - a.y;
    const d = Math.min(Math.abs(dx), Math.abs(dy));
    const options = [
      [a, { x: a.x + Math.sign(dx) * d, y: a.y + Math.sign(dy) * d }, b],
      [a, { x: b.x - Math.sign(dx) * d, y: b.y - Math.sign(dy) * d }, b],
    ].map(ps => ps.filter((p, i) => i === 0 || distance(ps[i - 1], p) > EPS));
    const others = current.flatMap((l, i) => chain.includes(i) ? [] : replacements.get(i) ?? [l]);
    const candidate = options.find(ps => noPadBend(ps, l) && accepts(segments(ps, l), others));
    if (candidate) {
      replacements.set(edge, segments(candidate, l));
      for (const index of chain.slice(1)) replacements.set(index, []);
      changes.push({ type: 'simplify', net: l.net, before: chain.length, after: candidate.length - 1 });
    }
  }
  current = current.flatMap((l, i) => replacements.get(i) ?? [l]);
  // 切角只改两段连续线，分支、盘心和过孔保留为电气锚点。
  const chamfer = () => {
  for (let round = 0; round < 4; round++) {
    const nodes = graph(current), patches = new Map();
    let accepted = 0;
    for (const [k, n] of nodes) {
      if (anchors.has(k) || n.edges.length !== 2 || n.edges.some(i => patches.has(i))) continue;
      const [ia, ib] = n.edges, a = current[ia], b = current[ib];
      if (nets && !nets.has(a.net) || a.w !== b.w) continue;
      const endA = distance(point(a, 1), n) > EPS ? point(a, 1) : point(a, 2);
      const endB = distance(point(b, 1), n) > EPS ? point(b, 1) : point(b, 2);
      const va = { x: endA.x - n.x, y: endA.y - n.y }, vb = { x: endB.x - n.x, y: endB.y - n.y };
      const la = distance(n, endA), lb = distance(n, endB);
      const cosine = (va.x * vb.x + va.y * vb.y) / (la * lb);
      if (Math.abs(cosine) > EPS && cosine < Math.cos(88 * Math.PI / 180)) continue;
      const others = current.flatMap((l, i) => i === ia || i === ib ? [] : patches.get(i) ?? [l]);
      let chosen = null;
      if (cosine >= Math.cos(88 * Math.PI / 180)) {
        const dx = endB.x - endA.x, dy = endB.y - endA.y, d = Math.min(Math.abs(dx), Math.abs(dy));
        const options = [[endA, { x: endA.x + Math.sign(dx) * d, y: endA.y + Math.sign(dy) * d }, endB],
          [endA, { x: endB.x - Math.sign(dx) * d, y: endB.y - Math.sign(dy) * d }, endB]]
          .map(ps => ps.filter((p, i) => !i || distance(ps[i - 1], p) > EPS));
        const ps = options.find(ps => noPadBend(ps, a) && accepts(segments(ps, a), others));
        if (ps) chosen = segments(ps, a);
      }
      for (const size of chosen || cosine >= Math.cos(88 * Math.PI / 180) ? []
        : [...new Set([Math.min(8, la / 3, lb / 3), Math.min(1, la / 3, lb / 3), .1])]) {
        if (size < .1 || size >= Math.min(la, lb)) continue;
        const ps = [endA, { x: n.x + va.x / la * size, y: n.y + va.y / la * size },
          { x: n.x + vb.x / lb * size, y: n.y + vb.y / lb * size }, endB];
        const parts = segments(ps, a);
        if (noPadBend(ps, a) && accepts(parts, others)) { chosen = parts; break; }
      }
      if (chosen) {
        patches.set(ia, chosen); patches.set(ib, []); accepted++;
        changes.push({ type: 'chamfer', net: a.net, x: n.x, y: n.y });
      } else rejected.push({ type: 'chamfer', net: a.net, x: n.x, y: n.y });
    }
    current = current.flatMap((l, i) => patches.get(i) ?? [l]);
    if (!accepted) break;
  }
  };
  chamfer();
  // 同层两线在过孔处转90度时，保留孔心，改一侧为135度入口与出口。
  const viaAnchors = new Set(vias.flatMap(v => [1, 2, 15, 16].map(layer => key({ net: v.net, layer }, v.x, v.y))));
  const viaPatches = new Map();
  for (const [k, n] of graph(current)) {
    if (!viaAnchors.has(k) || n.edges.length !== 2 || n.edges.some(i => viaPatches.has(i))) continue;
    const [ia, ib] = n.edges, a = current[ia], b = current[ib];
    if (nets && !nets.has(a.net)) continue;
    const ea = distance(point(a, 1), n) > EPS ? point(a, 1) : point(a, 2);
    const eb = distance(point(b, 1), n) > EPS ? point(b, 1) : point(b, 2);
    const la = distance(ea, n), lb = distance(eb, n);
    const ua = { x: (ea.x - n.x) / la, y: (ea.y - n.y) / la }, ub = { x: (eb.x - n.x) / lb, y: (eb.y - n.y) / lb };
    if (Math.abs(ua.x * ub.x + ua.y * ub.y) > EPS) continue;
    for (const d of [Math.min(8, lb / 3), 1, .1]) {
      if (2 * d >= lb) continue;
      const points = [n, { x: n.x + (ub.x - ua.x) * d, y: n.y + (ub.y - ua.y) * d },
        { x: eb.x - (ub.x + ua.x) * d, y: eb.y - (ub.y + ua.y) * d }, eb];
      const parts = segments(points, b), others = current.flatMap((l, i) => i === ib ? [] : viaPatches.get(i) ?? [l]);
      if (!noPadBend(points, b) || !accepts(parts, others)) continue;
      viaPatches.set(ib, parts); changes.push({ type: 'via-funnel', net: b.net, x: n.x, y: n.y });
      break;
    }
  }
  current = current.flatMap((l, i) => viaPatches.get(i) ?? [l]);
  // 孔心入口修形可能改变远端切线，必须在最终几何上再检查和切角。
  chamfer();
  return { lines: cleanCopper({ pads, vias, lines: current }), changes, rejected };
}
