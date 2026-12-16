/** 指定两颗芯片引脚之间的走线路径长度；分支不累加，串阻两段显式相加。 */
import { cleanCopper } from './pcb-copper-style.mjs';
import { qualityRulesConfig, pcbRules } from './pcb-rules.mjs';
import { padDist } from './p2-pcbmaze.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const key = (layer, x, y) => `${layer}/${x.toFixed(4)}/${y.toFixed(4)}`;

export function netPath(data, net, source, target) {
  const pads = data.pads.filter(p => p.net === net), vias = data.vias.filter(v => v.net === net);
  if (pads.some(p => ![p.x, p.y, p.hw, p.hh, p.ang].every(Number.isFinite)
    || p.hw <= 0 || p.hh <= 0 || !p.shape)) {
    return { ok: false, net, source, target, error: '焊盘外形或世界旋转角缺失，不能复算路径' };
  }
  const lines = cleanCopper({ pads, vias, lines: data.lines.filter(l => l.net === net) });
  const nodes = new Map();
  const node = (layer, x, y) => {
    const k = key(layer, x, y);
    if (!nodes.has(k)) nodes.set(k, { x, y, layer, edges: [] });
    return k;
  };
  const edge = (a, b, length, line = null) => {
    nodes.get(a).edges.push({ to: b, length, line }); nodes.get(b).edges.push({ to: a, length, line });
  };
  const taps = lines.map(l => [{ x: l.x1, y: l.y1, t: 0 }, { x: l.x2, y: l.y2, t: 1 }]);
  // 铜焊盘与过孔可以连接不同落点。桥接边按真实金属内的距离计入，保留证据。
  const bridges = [];
  for (const p of pads) for (const v of vias) {
    if (padDist(v.x, v.y, p) > (v.diameter ?? pcbRules.viaDiameter) / 2) continue;
    for (const layer of p.through ? [1, 2, 15, 16] : [p.layer]) {
      const distance = Math.hypot(v.x - p.x, v.y - p.y);
      edge(node(layer, p.x, p.y), node(layer, v.x, v.y), distance);
      bridges.push({ joint: 'pad-via', pad: p.k, layer, lengthMil: distance });
    }
  }
  for (const joint of [...pads.map(p => ({ ...p, pad: true })), ...vias]) {
    const layers = joint.through || !joint.pad ? [1, 2, 15, 16] : [joint.layer];
    const centres = layers.map(layer => node(layer, joint.x, joint.y));
    for (const k of centres.slice(1)) edge(centres[0], k, 0);
    lines.forEach((l, i) => {
      if (!layers.includes(l.layer)) return;
      const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
      const t = den ? Math.max(0, Math.min(1, ((joint.x - l.x1) * dx + (joint.y - l.y1) * dy) / den)) : 0;
      const q = { x: l.x1 + dx * t, y: l.y1 + dy * t, t };
      const distance = Math.hypot(q.x - joint.x, q.y - joint.y);
      if (joint.pad ? padDist(q.x, q.y, joint) > l.w / 2 - .01
        : distance > (joint.diameter ?? pcbRules.viaDiameter) / 2 + l.w / 2 - .01) return;
      taps[i].push(q);
      if (distance > .0001) {
        edge(node(l.layer, joint.x, joint.y), node(l.layer, q.x, q.y), distance);
        bridges.push({ joint: joint.k || `${joint.x}/${joint.y}`, layer: l.layer, lengthMil: distance });
      }
    });
  }
  // 端点与另一段同网铜箔搭接时，中线可能相差1mil；按真实铜宽建立T接。
  const ends = new Map();
  lines.forEach((l, i) => {
    for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]]) {
      const k = key(l.layer, x, y);
      if (!ends.has(k)) ends.set(k, []);
      ends.get(k).push({ x, y, layer: l.layer, w: l.w, index: i });
    }
  });
  for (const entries of ends.values()) {
    for (const p of entries) {
    lines.forEach((l, i) => {
      if (i === p.index || p.layer !== l.layer) return;
      const own = lines[p.index];
      if ([[own.x1, own.y1], [own.x2, own.y2]].some(([x, y]) =>
        key(l.layer, x, y) === key(l.layer, l.x1, l.y1) || key(l.layer, x, y) === key(l.layer, l.x2, l.y2))) return;
      const dx = l.x2 - l.x1, dy = l.y2 - l.y1, den = dx * dx + dy * dy;
      const t = den ? Math.max(0, Math.min(1, ((p.x - l.x1) * dx + (p.y - l.y1) * dy) / den)) : 0;
      const q = { x: l.x1 + dx * t, y: l.y1 + dy * t, t };
      const distance = Math.hypot(q.x - p.x, q.y - p.y);
      if (distance > (p.w + l.w) / 2 - .01) return;
      taps[i].push(q);
      if (distance > .0001) {
        edge(node(l.layer, p.x, p.y), node(l.layer, q.x, q.y), distance);
        bridges.push({ joint: 'track-contact', layer: l.layer, lengthMil: distance });
      }
    });
    }
  }
  lines.forEach((l, i) => {
    const points = [...new Map(taps[i].map(p => [key(l.layer, p.x, p.y), p])).values()].sort((a, b) => a.t - b.t);
    for (let j = 1; j < points.length; j++) {
      const a = points[j - 1], b = points[j];
      edge(node(l.layer, a.x, a.y), node(l.layer, b.x, b.y), Math.hypot(b.x - a.x, b.y - a.y), l);
    }
  });
  for (const v of vias) {
    const keys = [1, 2, 15, 16].map(layer => node(layer, v.x, v.y));
    for (const k of keys.slice(1)) edge(keys[0], k, 0);
  }
  const endpoints = [source, target].map(k => pads.find(p => p.k === k));
  if (endpoints.some(p => !p)) return { ok: false, net, source, target, error: '指定引脚不属于该网络' };
  const [a, b] = endpoints.map(p => node(p.layer, p.x, p.y));
  const distances = new Map([[a, 0]]), parent = new Map(), waiting = new Set([a]);
  while (waiting.size) {
    const at = [...waiting].reduce((a, b) => distances.get(a) < distances.get(b) ? a : b);
    waiting.delete(at);
    if (at === b) break;
    for (const e of nodes.get(at).edges) {
      const distance = distances.get(at) + e.length;
      if (distance < (distances.get(e.to) ?? Infinity) - .00001) {
        distances.set(e.to, distance); parent.set(e.to, { from: at, ...e }); waiting.add(e.to);
      }
    }
  }
  if (!distances.has(b)) {
    const gaps = [];
    for (const [a, pa] of nodes) if (distances.has(a)) for (const [b, pb] of nodes) {
      if (distances.has(b) || pa.layer !== pb.layer) continue;
      const distance = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      if (distance < 10) gaps.push({ layer: pa.layer, a: [pa.x, pa.y], b: [pb.x, pb.y], distance });
    }
    gaps.sort((a, b) => a.distance - b.distance);
    return { ok: false, net, source, target, error: '中心线图不连通，不能用全网铜长代替路径长度', nearestGaps: gaps.slice(0, 3),
      diagnostic: { sourceKey: a, targetKey: b, sourceDegree: nodes.get(a).edges.length, targetDegree: nodes.get(b).edges.length,
        nodeCount: nodes.size, reachableNodes: distances.size,
        unreachable: [...nodes].filter(([k]) => !distances.has(k)).slice(0, 8).map(([k, p]) => ({ k,
          edges: p.edges.map(e => ({ to: e.to, length: e.length })) })) } };
  }
  const route = [];
  for (let at = b; at !== a;) { const e = parent.get(at); if (e.line) route.unshift(e.line); at = e.from; }
  return { ok: true, net, source, target, lengthMil: distances.get(b), lines: [...new Set(route)], bridges };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = path.resolve(process.argv[2]);
  const raw = JSON.parse(fs.readFileSync(input));
  const data = raw.pcb?.geometry ?? raw.value?.pcb?.geometry ?? raw;
  const result = sdioLengths(data, raw.equalLengthGroups || raw.pcb?.equalLengthGroups || null);
  const output = process.argv[3] && path.resolve(process.argv[3]);
  if (output) fs.writeFileSync(output, JSON.stringify({ input, ...result }, null, 2));
  console.log(JSON.stringify({ input, ok: result.ok, spreadMil: result.spreadMil,
    paths: result.paths.map(p => ({ name: p.name, lengthMil: p.lengthMil, ok: p.ok,
      errors: p.segments.filter(s => !s.ok).map(s => s.error) })) }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}

export function sdioLengths(data, groups = null, toleranceMil = null) {
  const rule = qualityRulesConfig.rules.find(r => r.id === 'R7').requirement;
  const configured = groups || rule.groups || [];
  const tolerance = toleranceMil ?? rule.toleranceMil;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('等长容差必须为非负数');
  if (!configured.length) return { ok: null, status: 'NOT_APPLICABLE', spreadMil: null, toleranceMil: rule.toleranceMil, paths: [], reason: '未提供 equalLengthGroups' };
  const paths = configured.map(p => {
    const segments = p.segments.map(s => netPath(data, s.net, s.source, s.target));
    return { name: p.name, ok: segments.every(s => s.ok), segments,
      lengthMil: segments.every(s => s.ok) ? segments.reduce((v, s) => v + s.lengthMil, 0) : null };
  });
  const complete = paths.every(p => p.ok);
  const spreadMil = complete ? Math.max(...paths.map(p => p.lengthMil)) - Math.min(...paths.map(p => p.lengthMil)) : null;
  return { ok: complete && spreadMil <= tolerance, status: complete ? (spreadMil <= tolerance ? 'PASS' : 'FAIL') : 'FAIL', spreadMil, toleranceMil: tolerance, paths };
}
