/** 局部铜箔修复：保留未拆铜箔，按实际线宽搜索，禁止信号占用GND层。 */
import { Board, LAYERS, bfs, pathToSegs, copperChangeFits, distSegSeg, padDist, segmentPadDistance } from './p2-pcbmaze.mjs';
import { pcbRules } from './pcb-rules.mjs';

export function routeLocal(data, net, width, sources, targets, region, { avoidPadInterior = [], allowedLayers = LAYERS } = {}) {
  sources = sources.map(p => ({ ...p })); targets = targets.map(p => ({ ...p }));
  const ids = new Map([...new Set(data.pads.map(p => p.net).filter(Boolean))].map((n, i) => [n, i + 1]));
  if (!ids.has(net)) throw new Error(`未知网络 ${net}`);
  if (!allowedLayers.length || allowedLayers.some(layer => !LAYERS.includes(layer))) throw new Error('局部路由层必须来自实际铜层');
  const netPairs = data.netPairs ?? [], mates = new Map(netPairs.flatMap(([a, b]) => [[a, b], [b, a]]));
  const b = new Board(region.minX, region.minY, region.maxX, region.maxY, [], width);
  b.octilinear = true; b.groundLayer = LAYERS.indexOf(15); b.groundNetId = ids.get('GND');
  b.paintEdge(region);
  for (const p of data.pads) b.paint(p, p.through ? [0, 1, 2, 3] : [LAYERS.indexOf(p.layer)],
    width / 2 + pcbRules.padTrack + .6, pcbRules.viaDiameter / 2 + 6.6, ids.get(p.net));
  for (const s of data.slots || []) b.paint({ x: s.x, y: s.y, hw: s.radius, hh: s.radius, ang: 0, shape: 'ELLIPSE' },
    [0, 1, 2, 3], width / 2 + pcbRules.holeHole + .6, pcbRules.viaDiameter / 2 + pcbRules.holeHole + .6, null);
  for (const l of data.lines) b.paintSeg(l.x1, l.y1, l.x2, l.y2, LAYERS.indexOf(l.layer), ids.get(l.net),
    l.w + (mates.get(net) === l.net ? 2 * (pcbRules.dpGap - pcbRules.trackTrack) : 0));
  for (const v of data.vias) b.paintVia(v.x, v.y, ids.get(v.net));
  const avoidPads = data.pads.filter(p => avoidPadInterior.includes(p.k));
  for (const p of avoidPads) b.paint(p, p.through ? [0, 1, 2, 3] : [LAYERS.indexOf(p.layer)], 0, 0, null);
  b.existingViaNets = new Map([...data.vias, ...data.pads.filter(p => p.through)]
    .map(p => [b.gy(p.y) * b.W + b.gx(p.x), ids.get(p.net)]));
  // 狭窄45°出口中，相邻两个正交网格点可能越界；实际斜线必须另做几何净空检查。
  const bins = new Map();
  const put = (item, kind, layers, minX, minY, maxX, maxY) => {
    if (item.net === net) return;
    for (const layer of layers) for (let y = Math.floor(minY / 64); y <= Math.floor(maxY / 64); y++)
      for (let x = Math.floor(minX / 64); x <= Math.floor(maxX / 64); x++) {
        const key = `${layer}/${x}/${y}`;
        if (!bins.has(key)) bins.set(key, { lines: [], pads: [], vias: [] });
        bins.get(key)[kind].push(item);
      }
  };
  for (const l of data.lines) {
    const r = l.w / 2 + Math.max(width / 2 + pcbRules.trackTrack, pcbRules.viaDiameter / 2 + pcbRules.viaTrack) + 2;
    put(l, 'lines', [l.layer], Math.min(l.x1, l.x2) - r, Math.min(l.y1, l.y2) - r,
      Math.max(l.x1, l.x2) + r, Math.max(l.y1, l.y2) + r);
  }
  for (const p of data.pads) {
    const r = Math.hypot(p.hw, p.hh) + Math.max(width / 2, pcbRules.viaDiameter / 2) + pcbRules.padTrack + 2;
    put(p, 'pads', p.through ? LAYERS : [p.layer], p.x - r, p.y - r, p.x + r, p.y + r);
  }
  for (const v of data.vias) {
    const r = (v.diameter ?? pcbRules.viaDiameter) / 2 + Math.max(width / 2, pcbRules.viaDiameter / 2) + pcbRules.viaTrack + 2;
    put(v, 'vias', LAYERS, v.x - r, v.y - r, v.x + r, v.y + r);
  }
  b.diagonalFits = (from, to) => {
    const point = k => { const li = Math.floor(k / b.plane), rem = k % b.plane;
      return { layer: LAYERS[li], x: b.wx(rem % b.W), y: b.wy(Math.floor(rem / b.W)) }; };
    const a = point(from), z = point(to);
    if (avoidPads.some(p => (p.through || p.layer === a.layer)
      && segmentPadDistance({ x1: a.x, y1: a.y, x2: z.x, y2: z.y }, p) <= 0)) return false;
    const nearby = bins.get(`${a.layer}/${Math.floor(a.x / 64)}/${Math.floor(a.y / 64)}`)
      ?? { lines: [], pads: [], vias: [] };
    return copperChangeFits([{ net, layer: a.layer, x1: a.x, y1: a.y, x2: z.x, y2: z.y, w: width }],
      nearby.lines, { pads: nearby.pads, vias: nearby.vias, outlineSegs: [], slots: data.slots || [], netPairs });
  };
  const viaCache = new Map();
  const ownLines = data.lines.filter(l => l.net === net);
  b.newViaFits = rem => {
    if (viaCache.has(rem)) return viaCache.get(rem);
    const x = b.wx(rem % b.W), y = b.wy(Math.floor(rem / b.W));
    // 仅补充“可在已有同网走线上落孔”；空白位置仍用原光栅四层检查。
    if (!ownLines.some(l => Math.min(l.x1, l.x2) - l.w / 2 <= x && Math.max(l.x1, l.x2) + l.w / 2 >= x
      && Math.min(l.y1, l.y2) - l.w / 2 <= y && Math.max(l.y1, l.y2) + l.w / 2 >= y
      && distSegSeg(x, y, x, y, l.x1, l.y1, l.x2, l.y2) <= l.w / 2)) return false;
    const nearby = { lines: new Set(), pads: new Set(), vias: new Set() };
    for (const layer of LAYERS) {
      const bin = bins.get(`${layer}/${Math.floor(x / 64)}/${Math.floor(y / 64)}`);
      if (bin) for (const kind of ['lines', 'pads', 'vias']) for (const c of bin[kind]) nearby[kind].add(c);
    }
    const ok = viaFits({ ...data, lines: [...nearby.lines],
      pads: [...nearby.pads, ...data.pads.filter(p => p.net === net)],
      vias: [...nearby.vias, ...data.vias.filter(v => v.net === net)] }, { net, x, y }, region);
    viaCache.set(rem, ok); return ok;
  };
  const own = ids.get(net);
  const allow = k => allowedLayers.includes(LAYERS[Math.floor(k / b.plane)]) && b.canRoute(k, own) && !b.blkT[k]
    && (!b.zLineOwn[k] || b.zLineOwn[k] === own)
    && b.ownersAt(k, true).every(owner => owner === own)
    && (!b.zPown[k] || b.zPown[k] === own);
  const cells = points => new Set(points.map(p => LAYERS.indexOf(p.layer) * b.plane + b.gy(p.y) * b.W + b.gx(p.x)));
  const route = bfs(b, cells(sources), cells(targets), allow, own);
  if (!route) return { ok: false, error: '局部区域内无合法路径', net, width, sources, targets, region,
    seeds: [...cells(sources)].map(k => ({ allowed: allow(k), padOwner: b.zPown[k],
      lineOwners: b.ownersAt(k, true), own })) };
  const lines = [], vias = [];
  for (const s of pathToSegs(route, b)) {
    if (s.type === 'via') {
      const v = { net, x: b.wx(s.i), y: b.wy(s.j) };
      if (![...data.vias, ...data.pads.filter(p => p.through)].some(p => p.net === net && Math.hypot(p.x - v.x, p.y - v.y) < 1)) vias.push(v);
    }
    else lines.push({ net, layer: LAYERS[s.li], x1: b.wx(s.i1), y1: b.wy(s.j1), x2: b.wx(s.i2), y2: b.wy(s.j2), w: width });
  }
  const exact = copperChangeFits(lines, data.lines, { pads: data.pads, vias: [...data.vias, ...vias],
    outlineSegs: [], slots: data.slots || [], netPairs });
  if (!exact) return { ok: false, error: '光栅路径未通过实际铜箔净空复算', net, width, lines, vias };
  return { ok: true, net, width, lines, vias };
}

export function viaFits(data, v, region) {
  const r = (v.diameter ?? pcbRules.viaDiameter) / 2, hr = (v.hole ?? pcbRules.viaHole) / 2;
  if (v.x < region.minX + r + pcbRules.trackEdge || v.x > region.maxX - r - pcbRules.trackEdge
    || v.y < region.minY + r + pcbRules.trackEdge || v.y > region.maxY - r - pcbRules.trackEdge) return false;
  if (data.lines.some(l => l.net !== v.net && distSegSeg(v.x, v.y, v.x, v.y, l.x1, l.y1, l.x2, l.y2)
    < r + l.w / 2 + pcbRules.viaTrack + .1)) return false;
  for (const p of data.pads) {
    if (p.net !== v.net && padDist(v.x, v.y, p) < r + pcbRules.padTrack + .1) return false;
    if (p.hole?.width && Math.hypot(v.x - p.x, v.y - p.y) < hr + p.hole.width / 2 + pcbRules.holeHole + .1) return false;
    if (p.net === v.net && !p.through && padDist(v.x, v.y, p) < hr) return false; // 本轮不用盘中孔。
  }
  for (const q of data.vias) {
    const distance = Math.hypot(v.x - q.x, v.y - q.y);
    if (q.net !== v.net && distance < r + (q.diameter ?? pcbRules.viaDiameter) / 2 + pcbRules.viaTrack + .1) return false;
    if (distance < hr + (q.hole ?? pcbRules.viaHole) / 2 + pcbRules.holeHole + .1) return false;
  }
  return !(data.slots || []).some(s => Math.hypot(v.x - s.x, v.y - s.y) < r + s.radius + pcbRules.slotTrack + .1);
}
