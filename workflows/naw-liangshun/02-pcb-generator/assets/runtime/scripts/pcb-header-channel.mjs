/**
 * 双排针核心板布局审查（纯函数，输入 nativePcbGeometry() 结果）。
 *
 * 识别两条同脚数（≥8）的单排通孔排针，要求两排平行，其余器件全部落在两排之间：
 * 横跨方向不允许越过排针内侧边；沿排针方向允许在两端外伸 alongToleranceMil
 * （USB 座等板边连接器常见外伸）。识别不到排针对时 pair=null，不做判定。
 */

const padBox = (p) => {
  const t = (p.ang || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
  const x = p.rx ?? p.x, y = p.ry ?? p.y, hw = cs * p.hw + sn * p.hh, hh = sn * p.hw + cs * p.hh;
  return { x0: x - hw, x1: x + hw, y0: y - hh, y1: y + hh };
};

const union = (boxes) => ({ x0: Math.min(...boxes.map((b) => b.x0)), x1: Math.max(...boxes.map((b) => b.x1)),
  y0: Math.min(...boxes.map((b) => b.y0)), y1: Math.max(...boxes.map((b) => b.y1)) });

export function headerChannelAudit(geom, { alongToleranceMil = 100 } = {}) {
  const byRef = new Map();
  for (const p of geom.pads) {
    if (!byRef.has(p.ref)) byRef.set(p.ref, []);
    byRef.get(p.ref).push(p);
  }
  const parts = [...byRef].map(([ref, ps]) => {
    const box = union(ps.map(padBox));
    return { ref, n: ps.length, allTht: ps.every((p) => p.through), box, w: box.x1 - box.x0, h: box.y1 - box.y0 };
  });
  const rows = parts.filter((k) => k.allTht && k.n >= 8 && Math.min(k.w, k.h) < 100);
  const byN = new Map();
  for (const k of rows) byN.set(k.n, [...(byN.get(k.n) || []), k]);
  const pair = [...byN.values()].filter((v) => v.length === 2).sort((a, b) => b[0].n - a[0].n)[0];
  if (!pair) return { pair: null, outside: [] };
  const [a, b] = pair;
  const horizA = a.w > a.h, horizB = b.w > b.h;
  if (horizA !== horizB) return { pair: [a.ref, b.ref], parallel: false, outside: [] };
  /* 横跨轴：水平排针时是 y，竖直排针时是 x */
  const across = (box) => (horizA ? [box.y0, box.y1] : [box.x0, box.x1]);
  const along = (box) => (horizA ? [box.x0, box.x1] : [box.y0, box.y1]);
  const [a0, a1] = across(a.box), [b0, b1] = across(b.box);
  const lo = a1 < b0 ? a1 : b1, hi = a1 < b0 ? b0 : a0;
  const s0 = Math.min(along(a.box)[0], along(b.box)[0]) - alongToleranceMil;
  const s1 = Math.max(along(a.box)[1], along(b.box)[1]) + alongToleranceMil;
  const outside = [];
  for (const k of parts) {
    if (k === a || k === b) continue;
    const [c0, c1] = across(k.box), [d0, d1] = along(k.box);
    if (c0 < lo - 0.5 || c1 > hi + 0.5 || d0 < s0 || d1 > s1) outside.push(k.ref);
  }
  return { pair: [a.ref, b.ref], parallel: true, spacingMil: Math.round(Math.abs((a0 + a1) / 2 - (b0 + b1) / 2)),
    channelMil: [Math.round(lo), Math.round(hi)], outside };
}
