/** 通用功能分块：从网表自动聚类，不依赖任何具体工程的位号表。
 *
 * 本模块只保留电路无关的部分：
 *   · autoSections()  并查集分块（共享信号网的器件归一块，电源/地网不参与合并）
 *   · symbolBounds()  符号包围盒（含引脚），供分块与几何判定使用
 *   · rotateSymbol()  符号按 90/180/270 旋转
 * 任何工程专用的分块/坐标表都已从工作流移除。
 */
const clean = n => Math.abs(n - Math.round(n)) < 1e-8 ? Math.round(n) : n;
export function symbolBounds(si) {
  if (Array.isArray(si.bbox) && si.bbox.length >= 4) {
    const [x1, y1, x2, y2] = si.bbox;
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
  }
  const xs = si.pins.map(p => clean(p.x)), ys = si.pins.map(p => clean(p.y));
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
export function rotateSymbol(si, angle) {
  const turn = ([x, y]) => angle === 270 ? [y, -x] : angle === 90 ? [-y, x] : [x, y];
  const b = symbolBounds(si), corners = [[b[0], b[1]], [b[0], b[3]], [b[2], b[1]], [b[2], b[3]]].map(turn);
  return { ...si, bbox: [Math.min(...corners.map(p => p[0])), Math.min(...corners.map(p => p[1])),
    Math.max(...corners.map(p => p[0])), Math.max(...corners.map(p => p[1]))],
  pins: si.pins.map(p => { const [x, y] = turn([clean(p.x), clean(p.y)]);
    return { ...p, x, y, rotation: ((p.rotation || 0) + angle) % 360 }; }) };
}
const power = name => /^(GND|[+]?[0-9]+V[0-9]*|VCC_|VBUS|AVCC|HPVCC|VRA|LDO|CH347F_VIO)/.test(name);

/* ═══════════ 自动功能分块（通用路径） ═══════════
   把「共享信号网络」的器件并查集起来 = 一个功能块。
   电源/地网不参与合并（它们连接全板，会把一切并成一块）；
   连了过多器件的网（总线）也跳过，避免超大块。
   块按主器件（连接引脚最多）降序排列，块名用主器件位号。 */
export function autoSections({ comps, nets, maxJoinRefs = 8, maxBlockRefs = 14 }) {
  const refs = comps.map(c => c.ref);
  const parent = new Map(refs.map(r => [r, r]));
  const find = (x) => { let r = x; while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; } return r; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  for (const n of nets || []) {
    if (power(n.name)) continue;
    const group = [...new Set((n.pins || []).map(p => String(p).split('.')[0]))].filter(r => parent.has(r));
    if (group.length < 2 || group.length > maxJoinRefs) continue;
    for (let i = 1; i < group.length; i++) union(group[0], group[i]);
  }
  const pinCount = new Map();
  for (const n of nets || []) for (const p of n.pins || []) {
    const r = String(p).split('.')[0]; pinCount.set(r, (pinCount.get(r) || 0) + 1);
  }
  const buckets = new Map();
  for (const r of refs) { const k = find(r); if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(r); }
  const blocks = [];
  for (const members of buckets.values()) {
    if (members.length <= maxBlockRefs) { blocks.push(members); continue; }
    for (let i = 0; i < members.length; i += maxBlockRefs) blocks.push(members.slice(i, i + maxBlockRefs));
  }
  /* 只连电源网的孤立器件（去耦/滤波电容等）不各自成块，合并成一个「辅助块」，
     免得原理图被拆成一堆单器件碎片。 */
  const singles = blocks.filter(m => m.length === 1);
  const merged = blocks.filter(m => m.length > 1);
  if (singles.length >= 2) merged.push(singles.flat());
  merged.sort((a, b) => Math.max(...b.map(r => pinCount.get(r) || 0)) - Math.max(...a.map(r => pinCount.get(r) || 0)));
  return merged.map((members, i) => {
    const anchor = members.slice().sort((a, b) => (pinCount.get(b) || 0) - (pinCount.get(a) || 0))[0];
    return { title: 'BLOCK' + (i + 1) + ' ' + anchor, refs: members };
  });
}
