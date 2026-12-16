/**
 * 双排针通道布局（纯函数，输入 nativePcbGeometry() 结果）。
 *
 * 适用形态：两条同脚数单排通孔排针夹出一条窄通道，其余器件必须落在通道内
 * （立创·地阔星 STM32F103 这类 DIP 核心板）。原生 autoLayout 不认识这个约束，
 * 只能靠多次随机尝试碰运气；这里用确定性算法直接摆：
 *
 *   1. 连接器（USB/调试排针/按键排针）保持原位置——它们要贴板边，属于机械约束；
 *   2. 主控（焊盘最多的 SMD 器件）放在通道中段的若干采样位置，生成多个候选；
 *   3. 其余器件按“占地大的先放”，在通道网格上贪心选点：
 *        代价 = 0.25 × 到最近同网焊盘的距离 + 该器件接入后所属网络 MST 的长度增量
 *      这样去耦/晶振/电阻会贴着对应引脚，而不是摊在板边；
 *   4. 局部微调若干轮，消除贪心留下的次优位置；
 *   5. 全程禁重叠、禁越界（通道内缩 15mil）。
 *
 * 输出的是“候选摆位”（板子坐标），布通与否由阶段 05 用真实布线器试布后决定。
 * 器件只平移、不改旋转：旋转会绕封装原点重算焊盘，风险大于收益。
 */

const GND_RE = /^(GND|AGND|DGND|PGND|GNDA|GNDD|VSS|VSSA|GROUND|EARTH)$/i;

const padBox = (p) => {
  const t = (p.ang || 0) * Math.PI / 180, cs = Math.abs(Math.cos(t)), sn = Math.abs(Math.sin(t));
  const hw = cs * p.hw + sn * p.hh, hh = sn * p.hw + cs * p.hh;
  return { x0: p.x - hw, x1: p.x + hw, y0: p.y - hh, y1: p.y + hh };
};

function partsOf(geom) {
  const by = new Map();
  for (const p of geom.pads) { if (!by.has(p.ref)) by.set(p.ref, []); by.get(p.ref).push(p); }
  const out = [];
  for (const [ref, ps] of by) {
    const cx = ps.reduce((s, p) => s + p.x, 0) / ps.length;
    const cy = ps.reduce((s, p) => s + p.y, 0) / ps.length;
    const pads = ps.map((p) => ({ ...p, ox: p.x - cx, oy: p.y - cy }));
    const boxes = pads.map(padBox);
    const box = { x0: Math.min(...boxes.map((b) => b.x0)) - cx, x1: Math.max(...boxes.map((b) => b.x1)) - cx,
      y0: Math.min(...boxes.map((b) => b.y0)) - cy, y1: Math.max(...boxes.map((b) => b.y1)) - cy };
    out.push({ ref, pads, n: ps.length, cx, cy, box, abs: { x0: box.x0 + cx, x1: box.x1 + cx, y0: box.y0 + cy, y1: box.y1 + cy },
      w: box.x1 - box.x0, h: box.y1 - box.y0,
      allTht: ps.every((p) => p.through), hasTht: ps.some((p) => p.through) });
  }
  return out;
}

function detectHeaders(parts) {
  const rows = parts.filter((k) => k.allTht && k.n >= 8 && Math.min(k.w, k.h) < 100);
  const byN = new Map();
  for (const k of rows) byN.set(k.n, [...(byN.get(k.n) || []), k]);
  return [...byN.values()].filter((v) => v.length === 2).sort((a, b) => b[0].n - a[0].n)[0] || null;
}

const overlaps = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/* 点集最小生成树长度（布线长度的廉价代理） */
function mstLen(pts) {
  const n = pts.length;
  if (n < 2) return 0;
  const inT = new Array(n).fill(false), d = new Array(n).fill(Infinity);
  d[0] = 0;
  let total = 0;
  for (let k = 0; k < n; k++) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!inT[i] && (u < 0 || d[i] < d[u])) u = i;
    inT[u] = true;
    total += d[u];
    for (let i = 0; i < n; i++) {
      if (inT[i]) continue;
      const dd = Math.hypot(pts[i][0] - pts[u][0], pts[i][1] - pts[u][1]);
      if (dd < d[i]) d[i] = dd;
    }
  }
  return total;
}

export function channelCandidates(geom, { variants = 4, step = 40, margin = 15, spacing = 8 } = {}) {
  const parts = partsOf(geom);
  const pair = detectHeaders(parts);
  if (!pair) return { ok: false, reason: 'no header pair' };
  const [a, b] = pair;
  if (!(a.w > a.h && b.w > b.h)) return { ok: false, reason: 'headers not horizontal' };
  const top = a.abs.y1 < b.abs.y0 ? a : b, bot = top === a ? b : a;
  if (!(top.abs.y1 < bot.abs.y0)) return { ok: false, reason: 'channel collapsed' };
  const rect = { x0: Math.min(a.abs.x0, b.abs.x0) + margin, x1: Math.max(a.abs.x1, b.abs.x1) - margin,
    y0: top.abs.y1 + margin, y1: bot.abs.y0 - margin };
  if (rect.x1 - rect.x0 < 400 || rect.y1 - rect.y0 < 200) return { ok: false, reason: 'channel too small' };

  /* 带通孔的器件（USB 座、调试/按键排针）要贴板边，属机械约束：保持原位、只当障碍 */
  const core = parts.filter((k) => !k.hasTht).sort((x, y) => y.n - x.n)[0];
  if (!core) return { ok: false, reason: 'no SMD core' };
  const movable = parts.filter((k) => !k.hasTht && k !== core);
  /* 大件先放，避免最后没地方；同面积按网络多寡（约束更强）排 */
  movable.sort((x, y) => (y.w * y.h) - (x.w * x.h) || y.n - x.n);
  const fixed = parts.filter((k) => k.hasTht && !pair.includes(k));

  /* 网络 → 焊盘成员（GND 走铺铜，不参与） */
  const netMap = new Map();
  const partOf = new Map(parts.map((k) => [k.ref, k]));
  for (const k of parts) k.pads.forEach((p, i) => {
    if (!p.net || GND_RE.test(String(p.net))) return;
    if (!netMap.has(p.net)) netMap.set(p.net, []);
    netMap.get(p.net).push({ ref: k.ref, idx: i });
  });
  for (const k of parts) k.signalNets = [...new Set(k.pads.map((p) => p.net).filter((n) => n && !GND_RE.test(String(n))))];

  const padPos = (ref, idx, pos) => {
    const P = pos.get(ref);
    if (!P) return null;
    const o = partOf.get(ref).pads[idx];
    return [P[0] + o.ox, P[1] + o.oy];
  };
  const netPts = (net, pos) => netMap.get(net).map((m) => padPos(m.ref, m.idx, pos)).filter(Boolean);
  const netLen = (net, pos) => mstLen(netPts(net, pos));
  /* occupied 里存 { ref, box }，微调时才能准确换掉自己的占位 */
  const fits = (k, P, occupied) => {
    const box = { x0: P[0] + k.box.x0 - spacing / 2, x1: P[0] + k.box.x1 + spacing / 2,
      y0: P[1] + k.box.y0 - spacing / 2, y1: P[1] + k.box.y1 + spacing / 2 };
    if (box.x0 < rect.x0 || box.x1 > rect.x1 || box.y0 < rect.y0 || box.y1 > rect.y1) return null;
    for (const o of occupied) if (overlaps(box, o.box)) return null;
    return box;
  };
  const placeCost = (k, P, pos) => {
    /* 试放时临时写入，算完必须恢复原值——否则微调阶段会把这个器件从位置表里删掉 */
    const prev = pos.get(k.ref);
    let cost = 0;
    for (const net of k.signalNets) {
      const before = netLen(net, pos);
      pos.set(k.ref, P);
      const after = netLen(net, pos);
      if (prev) pos.set(k.ref, prev); else pos.delete(k.ref);
      cost += after - before;
    }
    /* 单网器件（去耦/上拉）没有 MST 收益可言，用“离最近同网焊盘多远”把它拉到伙伴旁边 */
    let near = Infinity;
    for (const net of k.signalNets) {
      for (const m of netMap.get(net)) {
        if (m.ref === k.ref) continue;
        const q = padPos(m.ref, m.idx, pos);
        if (q) near = Math.min(near, Math.hypot(q[0] - (P[0] + (k.box.x0 + k.box.x1) / 2), q[1] - (P[1] + (k.box.y0 + k.box.y1) / 2)));
      }
    }
    if (Number.isFinite(near)) cost += near * 0.25;
    return cost;
  };

  const xs = [];
  for (let x = rect.x0; x <= rect.x1; x += step) xs.push(x);
  const ys = [];
  for (let y = rect.y0; y <= rect.y1; y += step) ys.push(y);

  const candidates = [];
  /* 固定连接器：按原来的左右顺序贴到通道两端（板边），中间整段留给主控。
     只夹回通道内不够——4 个连接器散在中间会把主控的位置全占掉（实测 no feasible candidate）。
     只平移，不动朝向。 */
  const clampY = (k) => Math.min(Math.max(k.cy, rect.y0 - k.box.y0), rect.y1 - k.box.y1);
  const mid = (rect.x0 + rect.x1) / 2;
  const byX = [...fixed].sort((x, y) => x.cx - y.cx);
  const packFixedInto = (pos, occupied) => {
    let cursor = rect.x0;
    for (const k of byX.filter((k2) => k2.cx < mid)) {
      const Y = clampY(k), X = cursor - k.box.x0;
      occupied.push({ ref: k.ref, box: { x0: X + k.box.x0 - spacing, x1: X + k.box.x1 + spacing,
        y0: Y + k.box.y0 - spacing, y1: Y + k.box.y1 + spacing } });
      pos.set(k.ref, [X, Y]);
      if (Math.abs(X - k.cx) > 0.01 || Math.abs(Y - k.cy) > 0.01) k.clamped = [X, Y];
      cursor = X + k.box.x1 + spacing * 2;
    }
    const freeX0 = cursor;
    cursor = rect.x1;
    for (const k of byX.filter((k2) => k2.cx >= mid).reverse()) {
      const Y = clampY(k), X = cursor - k.box.x1;
      occupied.push({ ref: k.ref, box: { x0: X + k.box.x0 - spacing, x1: X + k.box.x1 + spacing,
        y0: Y + k.box.y0 - spacing, y1: Y + k.box.y1 + spacing } });
      pos.set(k.ref, [X, Y]);
      if (Math.abs(X - k.cx) > 0.01 || Math.abs(Y - k.cy) > 0.01) k.clamped = [X, Y];
      cursor = X + k.box.x0 - spacing * 2;
    }
    return { freeX0, freeX1: cursor };
  };
  const { freeX0, freeX1 } = packFixedInto(new Map(), []);
  /* 主控位置候选：只在两端连接器之间剩下的自由段里采样。上下各留 60mil 逃逸带
     （见 coreObstacle），这一段不能放小件，否则 QFP 两排引脚没有出线通道（参考板也是这么摆的）。 */
  const coreHalfW = (core.box.x1 - core.box.x0) / 2;
  const coreObstacle = (P) => ({ x0: P[0] + core.box.x0 - spacing, x1: P[0] + core.box.x1 + spacing,
    y0: P[1] + core.box.y0 - 60, y1: P[1] + core.box.y1 + 60 });
  const corePts = [];
  for (const f of [0.5, 0.4, 0.6, 0.32, 0.68, 0.45, 0.55]) {
    const x = (freeX0 + coreHalfW) + ((freeX1 - coreHalfW) - (freeX0 + coreHalfW)) * f;
    if (freeX1 - freeX0 < coreHalfW * 2) break;
    for (const dy of [0, -60, 60]) corePts.push([x, (rect.y0 + rect.y1) / 2 + dy]);
  }
  let tried = 0;
  for (const coreP of corePts) {
    if (candidates.length >= variants || tried >= corePts.length) break;
    tried++;
    const pos = new Map();
    const occupied = [];
    packFixedInto(pos, occupied);
    const coreBox = fits(core, coreP, occupied);
    if (!coreBox) continue;
    occupied.push({ ref: core.ref, box: coreObstacle(coreP) });
    pos.set(core.ref, coreP);
    let placed = 0;
    for (const k of movable) {
      let best = null;
      for (const x of xs) for (const y of ys) {
        const P = [x, y];
        const box = fits(k, P, occupied);
        if (!box) continue;
        const cost = placeCost(k, P, pos);
        if (!best || cost < best.cost) best = { P, box, cost };
      }
      if (!best) continue;
      occupied.push({ ref: k.ref, box: best.box });
      pos.set(k.ref, best.P);
      placed++;
    }
    /* 局部微调：整格挪动，接受严格变好的位置 */
    for (let pass = 0; pass < 2; pass++) {
      let improved = false;
      for (const k of movable) {
        if (!pos.has(k.ref)) continue;
        const cur = pos.get(k.ref);
        const own = occupied.find((o) => o.ref === k.ref);
        const keep = occupied.filter((o) => o !== own);
        const curCost = placeCost(k, cur, pos);
        let best = null;
        for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
          const P = [cur[0] + dx, cur[1] + dy];
          const box = fits(k, P, keep);
          if (!box) continue;
          const cost = placeCost(k, P, pos);
          if (cost < curCost - 1 && (!best || cost < best.cost)) best = { P, box, cost };
        }
        if (best) {
          if (own) own.box = best.box;
          pos.set(k.ref, best.P);
          improved = true;
        }
      }
      if (!improved) break;
    }
    /* 统计：总 MST、越界、重叠 */
    let total = 0;
    for (const net of netMap.keys()) total += netLen(net, pos);
    const boxes = [...pos].filter(([ref]) => !fixed.some((o) => o.ref === ref)).map(([ref, P]) => ({ ref,
      b: { x0: P[0] + partOf.get(ref).box.x0, x1: P[0] + partOf.get(ref).box.x1,
        y0: P[1] + partOf.get(ref).box.y0, y1: P[1] + partOf.get(ref).box.y1 } }));
    let bad = 0;
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (overlaps(boxes[i].b, boxes[j].b)) bad++;
    const outside = boxes.filter(({ b }) => b.x0 < rect.x0 - margin || b.x1 > rect.x1 + margin || b.y0 < rect.y0 - margin || b.y1 > rect.y1 + margin).length;
    const positions = {};
    for (const k of [...fixed.filter((k) => k.clamped), core, ...movable]) {
      const P = pos.get(k.ref);
      if (!P) continue;
      const pad = k.pads[0];
      positions[k.ref] = { pad: String(pad.num), x: Math.round((P[0] + pad.ox) * 100) / 100, y: Math.round((P[1] + pad.oy) * 100) / 100 };
    }
    candidates.push({ name: `c${candidates.length}@${Math.round((coreP[0] - rect.x0) / (rect.x1 - rect.x0) * 100)}%/${Math.round(coreP[1])}`,
      coreX: Math.round(coreP[0]), positions,
      stats: { lengthMil: Math.round(total), overlaps: bad, outside, placed, movable: movable.length } });
  }
  if (!candidates.length) return { ok: false, reason: 'no feasible candidate' };
  return { ok: true, channel: { pair: [a.ref, b.ref], rect: { x0: Math.round(rect.x0), x1: Math.round(rect.x1),
    y0: Math.round(rect.y0), y1: Math.round(rect.y1) } }, candidates };
}

/* 按候选摆位平移几何（只平移，不改旋转）。positions[ref] = {pad, x, y}，x/y 是该焊盘的目标位置 */
export function translateGeom(geom, positions) {
  const pads = geom.pads.map((p) => ({ ...p }));
  const byRef = new Map();
  for (const p of pads) { if (!byRef.has(p.ref)) byRef.set(p.ref, []); byRef.get(p.ref).push(p); }
  for (const [ref, t] of Object.entries(positions || {})) {
    const ps = byRef.get(ref);
    if (!ps || !ps.length) continue;
    const anchor = ps.find((p) => String(p.num) === String(t.pad)) || ps[0];
    const dx = t.x - anchor.x, dy = t.y - anchor.y;
    for (const p of ps) {
      p.x += dx; p.y += dy;
      if (p.rx !== undefined) { p.rx += dx; p.ry += dy; }
    }
  }
  return { ...geom, pads };
}
