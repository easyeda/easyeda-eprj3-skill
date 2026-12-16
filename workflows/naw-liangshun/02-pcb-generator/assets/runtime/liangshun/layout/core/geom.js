/**
 * geom.js — 几何公共库（内核）。所有布局、检查、渲染脚本共用同一套坐标与包络定义。
 *
 * 约定（三块板 + 每块新板布局前都由 EDA 回读验证，见 cli `convention`）
 *   - 世界坐标 mil，+Y 向上，角度逆时针，只用 0/90/180/270。
 *   - 世界坐标：顶层 = 原点 + R(a)·(x, y)；底层 = 原点 + R(a)·(x, −y)（底层镜像 y）。前两块板的底层只有对称两脚件，
 *     验证不出镜像；Z1 板的 SOT-23/TSSOP/晶振在底层，EDA 回读确认了镜像。每块新板仍由 cli convention 复验。
 *   - "本体框" = 焊盘 ∪ 外形层(48) ∪ 丝印(3/4) 的包络——比纯焊盘保守，与 EDA DRC 口径对齐。
 *   - 封装里的 SMD 焊盘恒标层 1；器件在底层时换算成层 2。通孔焊盘层 12（两面都占）。
 * 板相关的东西一律不写在这里：禁区、板边件、白名单来自 board_spec.json，由引擎/检查器读取。
 */
'use strict';
const ctx = require('./ctx');
let _ = null;
function reset() { _ = null; _fixed = null; _sd.clear(); }
function S() {
  if (_) return _;
  const model = ctx.model(); const C = {}; for (const c of model.comps) C[c.ref] = c;
  const LAYER = {}; for (const c of model.comps) LAYER[c.ref] = c.layer;
  // board_spec.body_from = { 位号: 'shape' }：本体包络取 焊盘 ∪ 元件外形层(48)，不含丝印（丝印画的是对插模块/排线外形的连接器）
  const bf = (ctx.spec() || {}).body_from || {};
  for (const [r, how] of Object.entries(bf)) { const c = C[r]; if (!c || how !== 'shape' || !c.shapeBox || !c.padBox) continue; C[r] = Object.assign({}, c, { body: [Math.min(c.padBox[0], c.shapeBox[0]), Math.min(c.padBox[1], c.shapeBox[1]), Math.max(c.padBox[2], c.shapeBox[2]), Math.max(c.padBox[3], c.shapeBox[3])], bodyFull: c.body }); }
  _ = { model, C, LAYER, RING: model.outline.ring, BB: model.outline.bbox };
  return _;
}
const na = a => ((Math.round(a) % 360) + 360) % 360;
function rp(x, y, a) { a = na(a); if (a === 0) return [x, y]; if (a === 90) return [-y, x]; if (a === 180) return [-x, -y]; if (a === 270) return [y, -x]; const r = a * Math.PI / 180; return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)]; }   // 非 90° 倍数只用于读取人工板（报告阶段对比）；布局引擎/检查器仍要求 90° 倍数（check E1）
function tbox(b, P, m) { if (m) b = [b[0], -b[3], b[2], -b[1]]; if (na(P.a) % 90) { const c = [rp(b[0], b[1], P.a), rp(b[2], b[1], P.a), rp(b[2], b[3], P.a), rp(b[0], b[3], P.a)]; return [Math.min(...c.map(v => v[0])) + P.x, Math.min(...c.map(v => v[1])) + P.y, Math.max(...c.map(v => v[0])) + P.x, Math.max(...c.map(v => v[1])) + P.y]; } const p = rp(b[0], b[1], P.a), q = rp(b[2], b[3], P.a); return [Math.min(p[0], q[0]) + P.x, Math.min(p[1], q[1]) + P.y, Math.max(p[0], q[0]) + P.x, Math.max(p[1], q[1]) + P.y]; }
function tpt(x, y, P, m) { const p = rp(x, m ? -y : y, P.a); return [p[0] + P.x, p[1] + P.y]; }
/**
 * 装配孔（定位孔/螺丝孔）识别——只看封装几何，不看网络、位号、器件名：
 *   ① 没有贴片焊盘；② 有一个位于封装中心的大孔（孔径 >= 75 mil ≈ 1.9 mm，含 M2），它是最大的焊盘；
 *   ③ 其余焊盘（如有）都是落在大焊盘范围内的小过孔（孔径 <= 大孔的一半）——接地缝合孔环；
 *   或：没有任何焊盘、只有一个 >= 80 mil 的非金属化孔。
 * 返回 null 或 { hole: 孔径, pad: 焊盘直径, vias: 小过孔数 }
 */
function isMountingHole(c) {
  const pads = c.pads || [], np = c.npth || [];
  if (!pads.length) { if (np.length !== 1) return null; const d = Math.min(np[0].box[2] - np[0].box[0], np[0].box[3] - np[0].box[1]); return d >= 75 ? { hole: Math.round(d), pad: 0, vias: 0 } : null; }
  if (pads.some(p => !p.hole)) return null;
  const hd = p => Math.min(p.hole[0], p.hole[1]); const main = pads.slice().sort((a, b) => hd(b) - hd(a))[0];
  if (hd(main) < 75 || !c.body) return null;   // 75 mil：M2 螺丝过孔 2.0 mm = 78.7 mil（ESP 板）
  const cx = (c.body[0] + c.body[2]) / 2, cy = (c.body[1] + c.body[3]) / 2, R = Math.max(main.w, main.h) / 2;
  if (Math.hypot(main.x - cx, main.y - cy) > 10) return null;
  for (const p of pads) { if (p === main) continue; if (hd(p) > hd(main) / 2 || Math.hypot(p.x - main.x, p.y - main.y) > R + 5) return null; }
  return { hole: Math.round(hd(main)), pad: Math.round(Math.max(main.w, main.h)), vias: pads.length - 1 };
}
function mountingHoleCandidates() { return S().model.comps.filter(c => isMountingHole(c)).map(c => Object.assign({ ref: c.ref, footprint: c.footprint }, isMountingHole(c))); }
/** 从板上尺寸标注推装配孔位：一条水平标注 + 一条竖直标注，都不等于板框外形尺寸、端点都在板内 → 四个交点 */
function holePositionsFromDims() {
  const s = S(), BB = s.BB, W = BB[2] - BB[0], H = BB[3] - BB[1]; const dims = (s.model.fixed || []).filter(f => f.kind === 'DIM' && f.a && f.b);
  const hz = dims.filter(d => Math.abs(d.a[1] - d.b[1]) < 1 && Math.abs(d.mil - W) > 30 && Math.min(d.a[0], d.b[0]) > BB[0] + 20 && Math.max(d.a[0], d.b[0]) < BB[2] - 20);
  const vt = dims.filter(d => Math.abs(d.a[0] - d.b[0]) < 1 && Math.abs(d.mil - H) > 30 && Math.min(d.a[1], d.b[1]) > BB[1] + 20 && Math.max(d.a[1], d.b[1]) < BB[3] - 20);
  if (hz.length !== 1 || vt.length !== 1) return null;
  const xs = [hz[0].a[0], hz[0].b[0]].sort((a, b) => a - b), ys = [vt[0].a[1], vt[0].b[1]].sort((a, b) => a - b);
  return { pitch: [hz[0].mm, vt[0].mm], points: [[xs[0], ys[0]], [xs[1], ys[0]], [xs[0], ys[1]], [xs[1], ys[1]]].map(p => p.map(v => +v.toFixed(2))) };
}
/**
 * 装配孔位置（机械基准）。依据优先级：板上尺寸标注推出的孔心 → 板角对称内缩。
 * 板角：孔心距两条板边各 inset = max(禁布圆半径, 焊盘半径 + EDGE_MIN)；圆角/异形板沿对角线向板心收，直到焊盘圆离板边 >= EDGE_MIN。
 * n=4 四角；n=3 默认 左下/右下/右上（缺哪个角无从得知——登记假设）；n=2 对角；n=5/6 再加长边中点。corners 可显式指定 ['bl','br','tl','tr','bm','tm','lm','rm']。
 */
function holePlan(n, padR, keepR, edgeMin, corners) {
  const BB = S().BB, cx = (BB[0] + BB[2]) / 2, cy = (BB[1] + BB[3]) / 2;
  const dims = holePositionsFromDims();
  if (!corners && dims && n <= 4 && n >= 2) return { basis: '板上尺寸标注（孔距 ' + dims.pitch.join(' × ') + ' mm）', points: (n === 2 ? [dims.points[0], dims.points[3]] : dims.points.slice(0, n)), assumed: n === 3 };
  const d = Math.max(keepR || 0, padR + edgeMin);
  const pull = (x, y) => { for (let k = 0; k < 400 && circleEdgeMargin(x, y, padR) < edgeMin; k++) { const vx = cx - x, vy = cy - y, l = Math.hypot(vx, vy) || 1; x += vx / l * 5; y += vy / l * 5; } return [+x.toFixed(2), +y.toFixed(2)]; };
  const P = { bl: [BB[0] + d, BB[1] + d], br: [BB[2] - d, BB[1] + d], tl: [BB[0] + d, BB[3] - d], tr: [BB[2] - d, BB[3] - d], bm: [cx, BB[1] + d], tm: [cx, BB[3] - d], lm: [BB[0] + d, cy], rm: [BB[2] - d, cy] };
  const wide = BB[2] - BB[0] >= BB[3] - BB[1];
  const def = { 2: ['bl', 'tr'], 3: ['bl', 'br', 'tr'], 4: ['bl', 'br', 'tl', 'tr'], 5: ['bl', 'br', 'tl', 'tr', wide ? 'bm' : 'lm'], 6: ['bl', 'br', 'tl', 'tr'].concat(wide ? ['bm', 'tm'] : ['lm', 'rm']) };
  const use = corners || def[n]; if (!use || use.length !== n) throw new Error('装配孔 ' + n + ' 个：无法自动推位置，请在 board_spec.mounting_holes.corners 里写 ' + n + ' 个位置（bl/br/tl/tr/bm/tm/lm/rm）或用 L.at 按机械图逐个给出并写 mechanical:true');
  for (const k of use) if (!P[k]) throw new Error('mounting_holes.corners: 不认识 ' + k);
  return { basis: '板角对称内缩 ' + Math.round(d) + ' mil（无尺寸标注/机械图）', points: use.map(k => pull(P[k][0], P[k][1])), names: use, assumed: true };
}
function comp(ref) { const c = S().C[ref]; if (!c) throw new Error('没有这个位号: ' + ref); return c; }
function padsW(ref, P, layer) { const c = comp(ref); const bot = (layer === undefined ? c.layer : layer) === 2; return c.pads.map(p => { const [x, y] = tpt(p.x, p.y, P, bot); return { ref, num: p.num, net: p.net, x, y, box: tbox(p.box, P, bot), hole: p.hole, layer: bot && p.layer === 1 ? 2 : p.layer }; }).concat((c.npth || []).map((h, i) => { const box = tbox(h.box, P, bot); return { ref, num: 'NPTH' + (i + 1), net: '', x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2, box, hole: true, npth: true, layer: 12 }; })); }   // 非金属化孔当贯穿焊盘参与间距检查
function bodyW(ref, P, layer) { const c = comp(ref); if (!c.body) throw new Error(ref + ' 没有封装几何'); return tbox(c.body, P, (layer === undefined ? c.layer : layer) === 2); }
function docW(ref, P, layer) { const c = comp(ref); return c.docBox ? tbox(c.docBox, P, (layer === undefined ? c.layer : layer) === 2) : null; }
const mir = (ref, layer) => (layer === undefined ? comp(ref).layer : layer) === 2;
/** 按 placement 的 layer 覆盖模型层（翻面件）。check/designators/render/metrics/verify 在读 placement 后调用，之后所有 G.LAYER/comp() 口径一致。 */
function applyLayers(map) {
  const s = S();
  for (const [r, layer] of Object.entries(map || {})) { if (!s.C[r] || (layer !== 1 && layer !== 2) || s.C[r].layer === layer) continue; s.C[r] = Object.assign({}, s.C[r], { layer }); s.LAYER[r] = layer; }
}
/** 本地方向 → 世界方向（底层先镜像 y） */
function dirW(ref, d, a) { return rp(d[0], mir(ref) ? -d[1] : d[1], a); }
function padPos(ref, num, P, near) { const ps = padsW(ref, P).filter(p => p.num === String(num)); if (!ps.length) throw new Error('没有焊盘 ' + ref + '.' + num); if (!near) return ps[0]; return ps.sort((a, b) => (Math.abs(a.x - near[0]) + Math.abs(a.y - near[1])) - (Math.abs(b.x - near[0]) + Math.abs(b.y - near[1])))[0]; }
/** 两个轴对齐框的间距：>0 分离距离；<0 重叠深度 */
function gap(a, b) { const dx = Math.max(a[0] - b[2], b[0] - a[2]), dy = Math.max(a[1] - b[3], b[1] - a[3]); if (dx < 0 && dy < 0) return Math.max(dx, dy); return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)); }
const grow = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
const contains = (o, i) => o[0] <= i[0] && o[1] <= i[1] && o[2] >= i[2] && o[3] >= i[3];
function inside(x, y) { const R = S().RING; let c = false; for (let i = 0, j = R.length - 1; i < R.length; j = i++) { const [xi, yi] = R[i], [xj, yj] = R[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; }
function edgeDist(x, y) { const R = S().RING; let d = Infinity; for (let i = 0, j = R.length - 1; i < R.length; j = i++) { const [x1, y1] = R[j], [x2, y2] = R[i]; const vx = x2 - x1, vy = y2 - y1; let t = ((x - x1) * vx + (y - y1) * vy) / (vx * vx + vy * vy || 1); t = Math.max(0, Math.min(1, t)); d = Math.min(d, Math.hypot(x - x1 - t * vx, y - y1 - t * vy)); } return d; }
/** 框到板边的有符号余量：周界采样点全在板内时为最小边距，否则为负 */
const _sd = new Map();
/** boxEdgeMargin(b) >= need 的等价快速判定：框内任一点的有符号边距 >= 框心所在栅格中心的边距 − 栅格半对角 − 框半对角 */
function edgeMarginAtLeast(b, need) {
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, gx = Math.round(cx / 25), gy = Math.round(cy / 25), k = gx * 100003 + gy;
  let d = _sd.get(k); if (d === undefined) { const x = gx * 25, y = gy * 25; d = edgeDist(x, y); if (!inside(x, y)) d = -d; _sd.set(k, d); }
  if (d - 17.7 - Math.hypot(b[2] - b[0], b[3] - b[1]) / 2 >= need) return true;
  return boxEdgeMargin(b) >= need;
}
function boxEdgeMargin(b) {
  let m = Infinity; const pts = [];
  const nx = Math.max(1, Math.ceil((b[2] - b[0]) / 20)), ny = Math.max(1, Math.ceil((b[3] - b[1]) / 20));
  for (let i = 0; i <= nx; i++) { const x = b[0] + (b[2] - b[0]) * i / nx; pts.push([x, b[1]], [x, b[3]]); }
  for (let i = 0; i <= ny; i++) { const y = b[1] + (b[3] - b[1]) * i / ny; pts.push([b[0], y], [b[2], y]); }
  for (const [x, y] of pts) { const d = edgeDist(x, y); m = Math.min(m, inside(x, y) ? d : -d); }
  return m;
}
/** 封装本地 "面" 的坐标：'-Y' → 本体下沿等。可被 board_spec.edge_parts[].face_offset 覆盖 */
function faceLocal(ref, face) { const b = comp(ref).body; return { '-Y': b[1], '+Y': b[3], '-X': b[0], '+X': b[2] }[face]; }
const FACE_DIR = { '-Y': [0, -1], '+Y': [0, 1], '-X': [-1, 0], '+X': [1, 0] };
const EDGE_N = { top: [0, 1], bottom: [0, -1], left: [-1, 0], right: [1, 0] };

let _fixed = null;
/** 板级固定对象的避让框：通孔焊盘(layer 12，两面)、丝印文字/图形(仅同面)。文字框优先用 EDA 回读的真实包络 */
function fixedBoxes() {
  if (_fixed) return _fixed;
  const out = []; const rb = ctx.rbPre(); const polys = { 3: [], 4: [] };
  for (const f of S().model.fixed) {
    // 残留走线残段（不属于任何器件、仍在活动层上）：自动作为障碍，本体不能压上去（以前要代理手工写 keepout）
    if (f.kind === 'LINE' && f.pts && f.pts.length >= 2) { const xs = f.pts.map(p => p[0]), ys = f.pts.map(p => p[1]), margin = Math.max(6, (Number(f.width) || 0) / 2 + (Number(f.clearanceMil) || 0)); const b = [Math.min(...xs) - margin, Math.min(...ys) - margin, Math.max(...xs) + margin, Math.max(...ys) + margin]; if ((b[2] - b[0]) + (b[3] - b[1]) > 12) out.push({ kind: 'LINE', layer: f.layer, name: 'residual-route@' + Math.round((b[0] + b[2]) / 2) + ',' + Math.round((b[1] + b[3]) / 2), id: f.id, net: f.net, box: b }); }
    if (f.kind === 'PAD') out.push({ kind: 'PAD', layer: f.layer === 12 || f.hole ? 12 : f.layer, name: 'PAD@' + Math.round(f.x) + ',' + Math.round(f.y), id: f.id, net: f.net, box: [f.x - f.w / 2, f.y - f.h / 2, f.x + f.w / 2, f.y + f.h / 2] });
    if (f.kind === 'STRING' && (f.layer === 3 || f.layer === 4)) {
      const e = rb && rb.strings && rb.strings.find(s => s.id === f.id); const name = String(f.text).split('\n')[0];
      if (e && e.bbox && e.bbox.minX !== undefined) out.push({ kind: 'LABEL', layer: f.layer, name, id: f.id, box: [e.bbox.minX, e.bbox.minY, e.bbox.maxX, e.bbox.maxY] });
      else { const w = String(f.text).split('\n').reduce((m, l) => Math.max(m, l.length), 0) * 0.65 * f.size, h = String(f.text).split('\n').length * 1.3 * f.size; out.push({ kind: 'LABEL', layer: f.layer, name, id: f.id, estimated: true, box: [f.x - h, f.y - h, f.x + w + h, f.y + w + h] }); }
    }
    if (f.kind === 'POLY' && (f.layer === 3 || f.layer === 4) && f.pts.length) polys[f.layer].push(f);
  }
  // 板级丝印图形：按 150 mil 邻近聚成若干块（LOGO 等）
  for (const L of [3, 4]) {
    const boxes = polys[L].map(f => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const [x, y] of f.pts) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); } return b; });
    const merged = [];
    for (const b of boxes) { let m = merged.find(q => gap(q, b) < 150); if (m) { m[0] = Math.min(m[0], b[0]); m[1] = Math.min(m[1], b[1]); m[2] = Math.max(m[2], b[2]); m[3] = Math.max(m[3], b[3]); } else merged.push(b.slice()); }
    merged.forEach((b, i) => out.push({ kind: 'LABEL', layer: L, name: 'SILKGFX' + (i + 1) + (L === 4 ? 'b' : ''), box: b }));
  }
  return (_fixed = out);
}
/** 点到框的距离（点在框内为 0） */
function ptBox(x, y, b) { return Math.hypot(Math.max(b[0] - x, 0, x - b[2]), Math.max(b[1] - y, 0, y - b[3])); }
/** 圆形件（定位孔等）到板边的余量：圆心到板边距离 − 半径（不按外接方框算，否则圆角处会被多推开） */
function circleEdgeMargin(cx, cy, r) { return (inside(cx, cy) ? edgeDist(cx, cy) : -edgeDist(cx, cy)) - r; }
/** 细间距多引脚 IC 的扇出带：每条引脚边外侧 depth mil 的条带（同层不放小件，留给出线） */
function fineIC(ref) { const c = comp(ref); if (c.pads.length < 32) return false; const xs = c.pads.map(p => Math.min(p.w, p.h)); const pitch = (() => { let m = Infinity; for (let i = 0; i < c.pads.length; i++) for (let j = i + 1; j < c.pads.length; j++) { const d = Math.hypot(c.pads[i].x - c.pads[j].x, c.pads[i].y - c.pads[j].y); if (d > 1 && d < m) m = d; } return m; })(); return pitch <= 26 && Math.min(...xs) <= 16; }
function fanoutStrips(ref, P, depth) {
  const pads = padsW(ref, P).filter(p => p.layer !== 12); const b = bodyW(ref, P); const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2; const sides = { L: [], R: [], T: [], B: [] };
  for (const p of pads) { const dx = p.x - cx, dy = p.y - cy; if (Math.abs(dx) >= Math.abs(dy)) (dx < 0 ? sides.L : sides.R).push(p); else (dy < 0 ? sides.B : sides.T).push(p); }
  const out = []; const ext = ps => [Math.min(...ps.map(p => p.box[0])), Math.min(...ps.map(p => p.box[1])), Math.max(...ps.map(p => p.box[2])), Math.max(...ps.map(p => p.box[3]))];
  for (const [k, ps] of Object.entries(sides)) { if (ps.length < 4) continue; const e = ext(ps);
    out.push({ side: k, box: k === 'L' ? [e[0] - depth, e[1], e[0], e[3]] : k === 'R' ? [e[2], e[1], e[2] + depth, e[3]] : k === 'B' ? [e[0], e[1] - depth, e[2], e[1]] : [e[0], e[3], e[2], e[3] + depth] }); }
  return out;
}
function netPads(plc, net) { const out = []; for (const e of S().model.nets[net] || []) { const P = plc[e.ref]; if (!P) continue; const c = comp(e.ref).pads.find(p => p.eid === e.eid); const lay = (P && (P.layer === 1 || P.layer === 2)) ? P.layer : comp(e.ref).layer; const [x, y] = tpt(c.x, c.y, P, lay === 2); out.push({ ref: e.ref, num: e.num, x, y }); } return out; }
function hpwl(pts) { if (pts.length < 2) return 0; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const p of pts) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); } return (x1 - x0) + (y1 - y0); }
function mst(pts) { const n = pts.length, edges = []; if (n < 2) return { len: 0, edges }; const inT = new Array(n).fill(false), d = new Array(n).fill(Infinity), from = new Array(n).fill(-1); d[0] = 0; let len = 0; for (let k = 0; k < n; k++) { let u = -1; for (let i = 0; i < n; i++) if (!inT[i] && (u < 0 || d[i] < d[u])) u = i; inT[u] = true; if (from[u] >= 0) { edges.push([pts[from[u]], pts[u]]); len += d[u]; } for (let v = 0; v < n; v++) if (!inT[v]) { const w = Math.abs(pts[u].x - pts[v].x) + Math.abs(pts[u].y - pts[v].y); if (w < d[v]) { d[v] = w; from[v] = u; } } } return { len, edges }; }


/** 按实际板框轮廓求某条边在 along 处的板边坐标（不规则板形：缺口/圆弧时 bbox 侧边不是真实板边）。
 *  top/bottom：沿 x=along 的竖线与轮廓求交，取最高/最低；left/right：沿 y=along 的横线求交，取最左/最右。 */
function edgeAt(edge, along) {
  const R = S().RING, BB = S().BB; let best = null; const vert = edge === 'top' || edge === 'bottom';
  for (let i = 0, j = R.length - 1; i < R.length; j = i++) {
    const x1 = R[j][0], y1 = R[j][1], x2 = R[i][0], y2 = R[i][1];
    if (vert) { if (x1 === x2 || (x1 - along) * (x2 - along) > 0) continue; const y = y1 + (along - x1) / (x2 - x1) * (y2 - y1); best = best === null ? y : (edge === 'top' ? Math.max(best, y) : Math.min(best, y)); }
    else { if (y1 === y2 || (y1 - along) * (y2 - along) > 0) continue; const x = x1 + (along - y1) / (y2 - y1) * (x2 - x1); best = best === null ? x : (edge === 'left' ? Math.min(best, x) : Math.max(best, x)); }
  }
  return best === null ? ({ top: BB[3], bottom: BB[1], left: BB[0], right: BB[2] })[edge] : best;
}
module.exports = { reset, edgeAt,
  get model() { return S().model; }, get C() { return S().C; }, get LAYER() { return S().LAYER; }, get RING() { return S().RING; }, get BB() { return S().BB; },
  isMountingHole, mountingHoleCandidates, holePositionsFromDims, holePlan, edgeMarginAtLeast, na, rp, tbox, tpt, comp, mir, applyLayers, dirW, ptBox, circleEdgeMargin, fineIC, fanoutStrips, padsW, bodyW, docW, padPos, gap, grow, contains, inside, edgeDist, boxEdgeMargin, faceLocal, FACE_DIR, EDGE_N, fixedBoxes, netPads, hpwl, mst,
};
