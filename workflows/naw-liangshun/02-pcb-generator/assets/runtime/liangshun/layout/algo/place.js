/**
 * place.js — 布局引擎与约束原语（内核）。决策文件只调用这里的原语，不直接写循环。
 *
 * 用法（决策文件 layout_decisions.js）：
 *   module.exports = (L, G) => {  L.edge('USB1', { along: 4850, why: '…' }); …  L.near('C1', {...}); };
 * 由 `cli.js place` 调用；结束时 cli 自动调用 L.finish() 写 work/placement.json。
 *
 * 原语（详见 references/constraint-primitives.md）
 *   at(ref,x,y,a,why,o)         直接定位：坐标是意图，小器件自动吸附到最近合法位置；a 可写 'auto'
 *   edge(ref,{along,why,nextTo})板边件：朝向与外伸量取自 board_spec.edge_parts，自动算角度和法向坐标
 *   edgeArray(refs,{start,pitch,why})  同一条边上的一排板边件
 *   near(ref,{why,t?,region?})  贪心卫星摆放：栅格穷举 (x,y,角度)，取 Σw·曼哈顿距离 最小的合法位置；t 省略时由网表与 near_rules 自动推出
 *                                region 是偏好（显式写的放到区域外会告警）；让位重放尊重被挪器件自己写的 region；贴不进规则上限且板级允许时翻面
 *   under(host,{cap:pin},o)     去耦放在宿主指定引脚附近（器件在底层即为正下方）
 *   chain(refs,{start,dir,gap,angles,whys})  按功率流向排成一列/一行（本体首尾相接，留 gap）
 *   row(refs,{start,pitch,dir,angles,why})   等距一排（原点等距）
 *   module(name,{poses}) / instance(name,[x,y],{role:ref},why)   重复子电路模板
 *   reserve(name,box,layer,why) 预留区（缺件占位等）   channel(name,box,why)  走线通道（不放器件）
 * 合法性（与 check.js 同口径，check.js 独立复核）
 *   同层：本体间距 >= BODY_MIN；大小器件之间 >= MACRO_GAP。异层：本体互不干涉，但通孔焊盘两面都比。
 *   焊盘：同层或任一为通孔时间距 >= PAD_MIN。板边：本体 >= EDGE_MIN；板边件只查焊盘 >= EDGE_PAD。
 *   固定对象：通孔焊盘两面外扩 FIXPAD_GROW；丝印仅同面外扩 LABEL_GROW（allow_cover 白名单除外）。
 *   禁区：board_spec.keepouts + reserve/channel。inside_ok 白名单允许放在指定大器件外形内。
 * 一轮报全（create({collect:true})，cli place 使用）：任何原语失败都记入 L.issues 并继续；at 失败仍按请求位姿暂放，near 的目标未放则顺延，
 *   region 内放不下则放到区域外并告警；near_rules 在摆放时就参与择优并当场复核。默认（macro、工具脚本）仍是遇错即抛。
 * 确定性：无随机数；同分取离目标质心近者，再按 (角度,x,y) 顺序。
 */
'use strict';
const G = require('../core/geom');
const SP = require('../core/spec');

function create(opts) {
  opts = opts || {};
  const K = SP.clearance(); const MACRO = SP.macros(); const EDGE = SP.edgeParts();
  const INSIDE = SP.insideOk(); const inOk = (a, b) => { const v = INSIDE[a]; return Array.isArray(v) ? v.includes(b) : v === b; }; const COVER = SP.allowCover();
  const plc = {}, cache = {}, extraKO = [], warnings = [], modules = {}, reserved = [], channels = [];
  const COLLECT = !!opts.collect;                 // cli place 用：失败不抛错，记入 issues 后继续，让一轮暴露全部问题
  const issues = [], notes = [], deferred = [], netIdx = {}, specOf = {}, grids = {};   // grids：大网络最近焊盘查询的分桶缓存   // specOf：near 放下的器件的原始 spec（让位重放用）
  const STAT = { n: 0, ms: 0, cands: 0 };   // search 次数 / 总耗时 / 细候选总数（cli place 打印，性能回退时一眼看出）
  const issue = (ref, level, kind, msg, data) => { issues.push(Object.assign({ ref, level, kind, msg }, data || {})); };
  const fail = (ref, kind, msg, data) => { if (!COLLECT) { const e = new Error(msg); e.ref = ref; Object.assign(e, data || {}); throw e; } issue(ref, 'error', kind, msg, data); return null; };
  const fixedObs = G.fixedBoxes();
  const silkOf = lay => lay === 2 ? 4 : 3;
  const geom = (ref, P) => { const lay = (P && (P.layer === 1 || P.layer === 2)) ? P.layer : G.LAYER[ref]; return { body: G.bodyW(ref, P, lay), pads: G.padsW(ref, P, lay), layer: lay }; };
  const covered = (ref, f) => COVER.some(c => c.by.includes(ref) && (c.label === '*' || c.label === f.name || c.id === f.id));   // label '*' = 该器件可盖任何板上丝印（位置由机械图/尺寸标注钉死的件）
  let kosC = null; const kos = () => kosC || (kosC = SP.keepouts(plc).concat(extraKO));   // 放置/预留变化时失效
  const HOLES = SP.holes(); const FINE = new Set(G.model.comps.filter(c => G.fineIC(c.ref)).map(c => c.ref)); const strips = {};
  const center = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];

  /* 空间栅格：illegal() 每个候选位置原本要遍历全板已放器件，件数一多摆放时间按平方增长（STM32/NAS 板 15 分钟以上）。
     现在只检查候选附近（栅格 120 mil）的器件；查询余量覆盖插头余量、焊盘间距、孔禁布圆与扇出带。 */
  const SGC = 120, SG = new Map();
  const sgSpan = (b, m) => [Math.floor((b[0] - m) / SGC), Math.floor((b[2] + m) / SGC), Math.floor((b[1] - m) / SGC), Math.floor((b[3] + m) / SGC)];
  function sgAdd(ref, b) { const [i0, i1, j0, j1] = sgSpan(b, 0); for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const k = i + ',' + j; let s = SG.get(k); if (!s) SG.set(k, s = new Set()); s.add(ref); } }
  function sgDel(ref, b) { const [i0, i1, j0, j1] = sgSpan(b, 0); for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const s = SG.get(i + ',' + j); if (s) s.delete(ref); } }
  function nearRefs(b, m) { const out = new Set(); const [i0, i1, j0, j1] = sgSpan(b, m || 0); for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const s = SG.get(i + ',' + j); if (s) for (const r of s) out.add(r); } return out; }
  const SGQ = () => Math.max(200, (HOLES.r || 0) + 20, K.PLUG_MARGIN + 30, (K.FANOUT || 0) + 60);
  const EDGE_REFS = [...EDGE.keys()], HOLE_REFS = [...HOLES.refs], FINE_REFS = [...FINE];

  function illegal(ref, P, o) {
    o = o || {};
    const g = geom(ref, P);
    if (HOLES.refs.has(ref)) { const [cx, cy] = center(g.body); if (G.circleEdgeMargin(cx, cy, Math.max(g.body[2] - g.body[0], g.body[3] - g.body[1]) / 2) < K.EDGE_MIN) return 'edge'; }
    else if (!EDGE.has(ref)) { if (!G.edgeMarginAtLeast(g.body, o.edge !== undefined ? o.edge : K.EDGE_MIN)) return 'edge'; }
    else for (const p of g.pads) if (!G.edgeMarginAtLeast(p.box, K.EDGE_PAD)) return 'edge(pad)';
    if (EDGE.has(ref)) for (const q of EDGE_REFS) if (q !== ref && plc[q] && EDGE.get(q).edge === EDGE.get(ref).edge && cache[q].layer === g.layer) { const m = Math.max(EDGE.get(q).plug_margin !== undefined ? EDGE.get(q).plug_margin : K.PLUG_MARGIN, EDGE.get(ref).plug_margin !== undefined ? EDGE.get(ref).plug_margin : K.PLUG_MARGIN); if (G.gap(g.body, cache[q].body) < m) return 'plug:' + q; }   // 同边插座之间给插头外壳留余量
    if (o.region && o.regionHard && !o.region.some(r => G.contains(r, g.body))) return 'region';
    if (o.avoid) for (const r of o.avoid) if (G.gap(g.body, r) < 0) return 'avoid';
    for (const k of kos()) if ((k.layer === 0 || k.layer === g.layer) && k.of !== ref && !k.except.includes(ref) && G.gap(g.body, k.box) < 0) return 'keepout:' + k.name;
    for (const f of fixedObs) {
      if (o.ignoreFixed && o.ignoreFixed.includes(f.name)) continue;
      if (f.kind === 'PAD') { if (f.layer === 12 || f.layer === g.layer) { if (G.gap(g.body, f.box) < K.FIXPAD_GROW) return 'fixed:' + f.name; } }
      else if (f.kind === 'LINE') { if (f.layer === g.layer || g.pads.some(p => p.layer === 12)) { if (G.gap(g.body, f.box) < 0) return 'fixed:' + f.name; } }
      else if (f.layer === silkOf(g.layer) && !covered(ref, f)) { for (const p of g.pads) if ((p.layer === g.layer || p.layer === 12) && G.gap(p.box, f.box) < K.LABEL_GROW) return 'fixed:' + f.name; if (K.LABEL_BODY && G.gap(g.body, f.box) < 0) return 'fixed:' + f.name; }
    }
    // 定位孔两面圆形禁布（垫片/铜柱/螺丝头）
    if (HOLES.r) for (const q of HOLE_REFS) {
      if (q === ref || !plc[q]) continue; const qh = HOLES.refs.has(q), rh = HOLES.refs.has(ref); if (!qh && !rh) continue;
      const [hx, hy] = center(qh ? cache[q].body : g.body); const other = qh ? g.body : cache[q].body;
      if (!(qh && rh) && G.ptBox(hx, hy, other) < HOLES.r) return 'hole:' + (qh ? q : ref + '（禁布圆内已有 ' + q + '：装配孔是机械基准，应在决策文件最前面摆放，让 ' + q + ' 让位）');
    }
    // 细间距 IC 的扇出带：同层不放其它器件
    if (K.FANOUT > 0) {
      for (const q of FINE_REFS) if (FINE.has(q) && q !== ref && plc[q] && cache[q].layer === g.layer) { for (const s of strips[q]) if (G.gap(g.body, s.box) < 0) return 'fanout:' + q; }
      if (FINE.has(ref)) { const ss = G.fanoutStrips(ref, P, K.FANOUT); for (const q of nearRefs(g.body, SGQ())) if (plc[q] && cache[q].layer === g.layer && !MACRO.has(q)) for (const s of ss) if (G.gap(cache[q].body, s.box) < 0) return 'fanout:' + ref; }
    }
    for (const q of nearRefs(g.body, SGQ())) {
      if (q === ref) continue; const h = cache[q]; if (!h) continue;
      const bg = G.gap(g.body, h.body);
      if (h.layer === g.layer && !inOk(ref, q) && !inOk(q, ref) && !HOLES.refs.has(q) && !HOLES.refs.has(ref)) {   // 孔：由禁布圆判定
        const need = (MACRO.has(q) !== MACRO.has(ref)) ? (o.gapMacro !== undefined ? o.gapMacro : K.MACRO_GAP) : (MACRO.has(q) ? K.MACRO_GAP : Math.max(K.BODY_MIN, o.bodyPref || 0));
        if (bg < need) return 'body:' + q;
      }
      if (bg < 80 && !inOk(ref, q) && !inOk(q, ref)) for (const a of g.pads) for (const b of h.pads) {
        const ta = a.layer === 12, tb = b.layer === 12; if (!(ta || tb || a.layer === b.layer)) continue;
        const need = (a.hole || b.hole) ? (K.HOLE_GAP !== undefined ? K.HOLE_GAP : 11.811) : ((ta !== tb) ? K.TH_SMD_GAP : K.PAD_MIN);          // 贴片焊盘对别人的通孔焊盘：留焊接余量
        if (G.gap(a.box, b.box) < need) return 'pad:' + q;
      }
    }
    return null;
  }
  function commit(ref, P, src, why, cost) {
    if (!why) throw new Error(ref + ': 每个器件都必须写 why');
    if (plc[ref]) throw new Error(ref + ' 已经放过了（' + plc[ref].src + '）');
    plc[ref] = { x: +P.x.toFixed(3), y: +P.y.toFixed(3), a: G.na(P.a), src, why, cost: cost === undefined ? null : Math.round(cost) };
    if ((P.layer === 1 || P.layer === 2) && P.layer !== G.LAYER[ref]) plc[ref].layer = P.layer;   // 翻面件：placement 记录目标层，写回时改 COMPONENT.layerId
    cache[ref] = geom(ref, plc[ref]); kosC = null; sgAdd(ref, cache[ref].body);
    const big = G.comp(ref).pads.length >= 5; for (const p of cache[ref].pads) if (p.net) { p.big = big; (netIdx[p.net] = netIdx[p.net] || []).push(p); }   // 网络→已放焊盘索引（顺序 = 放置顺序）
    if (FINE.has(ref)) strips[ref] = G.fanoutStrips(ref, plc[ref], K.FANOUT);
    return plc[ref];
  }
  /** 冲突细节：给出对方是谁、差多少 */
  function detail(ref, P, bad) {
    const [k, q] = String(bad).split(':'); if (!q || !cache[q]) return '';
    const g = geom(ref, P);
    if (k === 'body' || k === 'plug') return '（与 ' + q + ' 本体间隙 ' + G.gap(g.body, cache[q].body).toFixed(1) + ' mil）';
    if (k === 'pad') { let m = Infinity, w = ''; for (const a of g.pads) for (const b of cache[q].pads) { const d = G.gap(a.box, b.box); if (d < m) { m = d; w = ref + '.' + a.num + ' ↔ ' + q + '.' + b.num; } } return '（' + w + ' 焊盘间隙 ' + m.toFixed(1) + ' mil）'; }
    return '';
  }
  /** 同角度下离请求位置最近的合法位置（方环由内向外，步长 2.5 mil） */
  function nearestLegal(ref, P, o, R) {
    const step = 2.5;
    for (let r = step; r <= R; r += step) {
      let best = null;
      for (let i = -r; i <= r; i += step) for (const [dx, dy] of [[i, -r], [i, r], [-r, i], [r, i]]) {
        const d = Math.hypot(dx, dy); if (best && d >= best.d) continue;
        const Q = { x: P.x + dx, y: P.y + dy, a: P.a }; if (P.layer === 1 || P.layer === 2) Q.layer = P.layer; if (!illegal(ref, Q, o)) best = { P: Q, d, dx, dy };
      }
      if (best) return best;
    }
    return null;
  }
  /**
   * 直接定位。坐标是"意图"：小器件不合法时自动吸附到 AT_SNAP 内最近的合法位置（记入 notes）；
   * 宏器件、板边件、定位孔、以及 row/chain/module/centerOn 内部调用按精确位姿处理（exact）。
   * a 可写 'auto'：按网表/near_rules 取代价最小的角度。opt：exact、snap、gapMacro、ignoreFixed、edge
   */
  function uncommit(ref) { if (cache[ref]) sgDel(ref, cache[ref].body); delete plc[ref]; delete cache[ref]; delete strips[ref]; delete specOf[ref]; for (const n of Object.keys(netIdx)) if (netIdx[n].some(p => p.ref === ref)) { netIdx[n] = netIdx[n].filter(p => p.ref !== ref); if (!netIdx[n].length) delete netIdx[n]; } kosC = null; }   // 撤空的网络要删键：留下空数组会让 targets() 以为该网络上还有已放焊盘
  const snapshot = () => ({ o: [plc, cache, strips, specOf].map(x => Object.entries(x)), n: Object.entries(netIdx).map(([k, v]) => [k, v.slice()]), len: [issues.length, warnings.length, notes.length] });
  function restore(s) { [plc, cache, strips, specOf].forEach((x, i) => { for (const k of Object.keys(x)) delete x[k]; for (const [k, v] of s.o[i]) x[k] = v; }); SG.clear(); for (const k of Object.keys(cache)) sgAdd(k, cache[k].body); for (const k of Object.keys(netIdx)) delete netIdx[k]; for (const [k, v] of s.n) netIdx[k] = v; issues.length = s.len[0]; warnings.length = s.len[1]; notes.length = s.len[2]; kosC = null; }
  function at(ref, x, y, a, why, o) {
    o = o || {}; const src = o.src || 'fix';
    const exact = o.exact !== undefined ? o.exact : (MACRO.has(ref) || EDGE.has(ref) || HOLES.refs.has(ref) || src !== 'fix');
    if (a === 'auto') a = autoAngle(ref, x, y, o);
    const P = { x, y, a }; if (o.layer === 1 || o.layer === 2) P.layer = o.layer; const bad = illegal(ref, P, o);
    if (!bad) { const r = commit(ref, P, src, why); ruleCheck(ref); return r; }
    const tag = 'at(' + ref + ', ' + x + ', ' + y + ', ' + a + ')';
    const snapR = exact ? 0 : (o.snap !== undefined ? o.snap : K.AT_SNAP);
    const nl = nearestLegal(ref, P, o, Math.max(snapR, K.SUGGEST_R));
    if (nl && nl.d <= snapR) {
      const r = commit(ref, nl.P, src, why); r.snap = { from: [x, y], d: +nl.d.toFixed(1), reason: bad };
      notes.push({ ref, kind: 'snap', msg: tag + ' 不合法(' + bad + detail(ref, P, bad) + ') → 已就近吸附到 (' + r.x + ', ' + r.y + ')，偏移 ' + nl.d.toFixed(1) + ' mil' });
      ruleCheck(ref); return r;
    }
    const sug = nl ? '；最近合法位置 (' + (+nl.P.x.toFixed(2)) + ', ' + (+nl.P.y.toFixed(2)) + ')，偏移 (' + nl.dx + ', ' + nl.dy + ') 共 ' + nl.d.toFixed(1) + ' mil' : '；' + Math.max(snapR, K.SUGGEST_R) + ' mil 内没有合法位置';
    const msg = tag + ' 不合法: ' + bad + detail(ref, P, bad) + sug + '  ' + hint(bad);
    if (!COLLECT) throw new Error(msg);
    issue(ref, 'error', 'at', msg, { bad, suggest: nl ? [+nl.P.x.toFixed(2), +nl.P.y.toFixed(2), a] : null });
    const r = commit(ref, P, src, why); r.illegal = bad; return r;   // 仍按请求位姿暂放：后面的器件照常摆，问题一次暴露完
  }

  /** 板边件位姿：角度使本地 face 朝向板边外法线；法向坐标使 face 落在 "板边 + overhang"；along = 原点沿边坐标 */
  function edgePose(ref, along, over) {
    const e = EDGE.get(ref); if (!e) throw new Error(ref + ' 不在 board_spec.edge_parts 里');
    const n = G.EDGE_N[e.edge], d = G.FACE_DIR[e.face];
    const a = [0, 90, 180, 270].find(a => { const r = G.dirW(ref, d, a); return Math.abs(r[0] - n[0]) < 1e-9 && Math.abs(r[1] - n[1]) < 1e-9; });
    const f = e.face_offset !== undefined ? e.face_offset : G.faceLocal(ref, e.face);
    const loc = e.face.endsWith('Y') ? [0, f] : [f, 0]; const r = G.tpt(loc[0], loc[1], { x: 0, y: 0, a }, G.mir(ref));
    const BB = G.BB, ov = over !== undefined ? over : (e.overhang || 0);
    const base = G.edgeAt(e.edge, along); const target = base + ((e.edge === 'top' || e.edge === 'right') ? ov : -ov);   // 按实际轮廓求板边（不规则板形）
    const vert = e.edge === 'top' || e.edge === 'bottom';
    return vert ? { x: along, y: target - r[1], a } : { x: target - r[0], y: along, a };
  }
  function edge(ref, o) {
    const e = EDGE.get(ref); let along = o.along;
    if (o.nextTo) {           // 紧邻某条板上丝印：{label, side:'left'|'right'|'above'|'below', gap}
      const lab = fixedObs.find(f => f.kind === 'LABEL' && f.name === o.nextTo.label); if (!lab) throw new Error('找不到丝印 ' + o.nextTo.label);
      const P0 = edgePose(ref, 0), b0 = G.bodyW(ref, P0), g = o.nextTo.gap !== undefined ? o.nextTo.gap : K.LABEL_GROW + 2, vert = e.edge === 'top' || e.edge === 'bottom';
      along = vert ? (o.nextTo.side === 'left' ? lab.box[0] - g - b0[2] : lab.box[2] + g - b0[0]) : (o.nextTo.side === 'below' ? lab.box[1] - g - b0[3] : lab.box[3] + g - b0[1]);
    }
    const P = edgePose(ref, along, o.overhang);
    return at(ref, +P.x.toFixed(3), +P.y.toFixed(3), P.a, o.why, Object.assign({ src: 'edge' }, o));
  }
  function edgeArray(refs, o) { refs.forEach((r, k) => edge(r, Object.assign({}, o, { along: o.start + k * o.pitch, why: (o.whys && o.whys[k]) || o.why }))); }

  function resolveCore(target, from) {
    if (Array.isArray(target)) return { x: target[0], y: target[1] };
    if (target.startsWith('net:') || target.startsWith('pwr:')) {       // 'pwr:' = 该网络上优先取 IC/连接器（>=5 脚）的焊盘
      const all = netIdx[target.slice(4)] || []; let gr = grids[target];
      if (!gr || gr.src !== all || gr.n !== all.length) { const list = target[0] === 'p' && all.some(p => p.big) ? all.filter(p => p.big) : all; gr = grids[target] = { src: all, n: all.length, list, map: null }; if (list.length > 16) { gr.map = new Map(); list.forEach((p, i) => { const k = Math.floor(p.x / 150) * 100003 + Math.floor(p.y / 150); let a = gr.map.get(k); if (!a) gr.map.set(k, a = []); a.push([p, i]); }); } }
      if (!from) return gr.list[0] || null;
      let best = null, bd = Infinity, bi = Infinity;
      if (!gr.map) { for (const p of gr.list) { const d = Math.abs(p.x - from.x) + Math.abs(p.y - from.y); if (d < bd) { bd = d; best = p; } } return best; }
      const cx = Math.floor(from.x / 150), cy = Math.floor(from.y / 150);
      for (let r = 0; r < 400; r++) {
        if (bd < (r - 1) * 150) break;                    // 第 r 环上的焊盘曼哈顿距离 >= (r-1)*150
        for (let dx = -r; dx <= r; dx++) { const edge = dx === -r || dx === r, gx = cx + dx;      // 只走第 r 环（不分配临时数组）
          for (let dy = -r; dy <= r; dy += (edge || r === 0 ? 1 : 2 * r)) {
            const a = gr.map.get(gx * 100003 + cy + dy); if (!a) continue;
            for (let k = 0; k < a.length; k++) { const p = a[k][0], d = Math.abs(p.x - from.x) + Math.abs(p.y - from.y); if (d < bd || (d === bd && a[k][1] < bi)) { bd = d; best = p; bi = a[k][1]; } }
          }
        }
      }
      return best;
    }
    const [r, n] = target.split('.'); if (!plc[r]) { G.comp(r); const e = new Error('目标器件还没放: ' + target); e.unplaced = r; throw e; }
    const ps = cache[r].pads.filter(p => SP.padIs(n, p.num)); if (!ps.length) throw new Error('没有焊盘: ' + target);
    if (!from || ps.length === 1) return ps[0];
    return ps.slice().sort((a, b) => (Math.abs(a.x - from.x) + Math.abs(a.y - from.y)) - (Math.abs(b.x - from.x) + Math.abs(b.y - from.y)))[0];
  }
  const PROF = !!process.env.PLACE_PROF;   // 仅在性能分析时安装计时包装，正常运行的 resolve/costOf 是裸函数
  const resolve = PROF ? (target, from) => { const t0 = Date.now(); const r = resolveCore(target, from); STAT.rN = (STAT.rN || 0) + 1; STAT.rMs = (STAT.rMs || 0) + Date.now() - t0; return r; } : resolveCore;
  /** 本器件参与、且另一端已放置的 near_rules：[{num, tg, lim, what}] */
  function rulesOf(ref) {
    const out = [];
    for (const [a, b, lim, what] of SP.nearRules()) { const [ra, na] = a.split('.'), [rb, nb] = b.split('.'); let num, tg; if (ra === ref) { num = na; tg = b; } else if (rb === ref) { num = nb; tg = a; } else continue; if (plc[tg.split('.')[0]]) out.push({ num, tg, lim, what }); }
    return out;
  }
  /**
   * 摆放目标。显式 t 优先；省略 t 时由网表自动推出：信号脚 → 同网络最近的已放焊盘（权重 1），
   * 电源脚 → 同网络最近的 IC/连接器焊盘（0.6），地脚（0.1）。near_rules 总是并入（权重 6，且上限参与择优）。
   */
  function targets(ref, spec, final) {
    const T = [], dropped = [];
    for (const [num, tg, w] of (spec.t || [])) { if (!(w > 0)) continue; if (typeof tg === 'string' && !/^(net|pwr):/.test(tg) && !plc[tg.split('.')[0]]) { G.comp(tg.split('.')[0]); if (final) { dropped.push(tg); continue; } const e = new Error('目标器件还没放: ' + tg); e.unplaced = tg.split('.')[0]; throw e; } T.push([String(num), tg, w]); }
    const auto = !(spec.t && spec.t.length);
    if (auto) { const seen = new Set(); for (const p of G.comp(ref).pads) { if (!p.net || seen.has(p.num + '|' + p.net) || !netIdx[p.net]) continue; seen.add(p.num + '|' + p.net); const c = SP.netClass(p.net); T.push([p.num, (c === 'power' ? 'pwr:' : 'net:') + p.net, c === 'ground' ? 0.1 : c === 'power' ? 0.6 : 1]); } }
    const rules = rulesOf(ref);
    for (const r of rules) if (!T.some(x => x[0] === r.num && x[1] === r.tg)) T.push([r.num, r.tg, 6]);
    if (!T.length || (auto && !final && !T.some(x => x[2] >= 0.5))) { const e = new Error(dropped.length ? '目标 ' + dropped.join(' ') + ' 始终没有放置，且没有其它可用目标' : '没有已放置的同网络器件可作目标（它连接的器件都还没放）'); if (!final) e.unplaced = dropped[0] || '(同网络器件)'; throw e; }
    return { T, rules, auto, dropped };
  }
  function costOfCore(pads, T, rules) {
    let cost = 0;
    for (const [num, tg, w] of T) { let m = Infinity; for (const p of pads) { if (!SP.padIs(num, p.num)) continue; const q = resolve(tg, p); if (q) m = Math.min(m, Math.abs(p.x - q.x) + Math.abs(p.y - q.y)); } if (m < Infinity) cost += w * m; }
    for (const r of rules) { const d = ruleGap(pads, r); if (d > r.lim) cost += 1e7 + 10 * d; }     // 超上限的候选排在所有满足上限的候选之后
    return cost;
  }
  const costOf = PROF ? (pads, T, rules) => { const t0 = Date.now(); const r = costOfCore(pads, T, rules); STAT.cN = (STAT.cN || 0) + 1; STAT.cMs = (STAT.cMs || 0) + Date.now() - t0; return r; } : costOfCore;
  function ruleGap(pads, r) { let m = Infinity; for (const p of pads) { if (!SP.padIs(r.num, p.num)) continue; for (const q of [].concat(resolveAll(r.tg, p))) if (q && q.box) m = Math.min(m, Math.max(0, G.gap(p.box, q.box))); } return m; }
  function resolveAll(target, from) { if (Array.isArray(target) || /^(net|pwr):/.test(target)) return [resolve(target, from)]; const [r, n] = target.split('.'); return plc[r] ? cache[r].pads.filter(p => SP.padIs(n, p.num)) : []; }
  /** 放下之后复核它参与的 near_rules；超限则给出谁占着位置 */
  const ruleBad = ref => rulesOf(ref).filter(r => ruleGap(cache[ref].pads, r) > r.lim);
  /** 目标焊盘周围 lim 内、由 near 放下的同层小器件（可以让位） */
  function movers(ref, r) { const q = resolve(r.tg, cache[ref].pads.find(p => SP.padIs(r.num, p.num))); const tr = r.tg.split('.')[0]; return Object.keys(plc).filter(x => x !== ref && x !== tr && specOf[x] && !MACRO.has(x) && cache[x].layer === cache[ref].layer && G.gap(cache[x].body, q.box) < r.lim); }
  function ruleCheck(ref) {
    for (const r of rulesOf(ref)) {
      const d = ruleGap(cache[ref].pads, r); if (!(d > r.lim)) continue;
      const q = resolve(r.tg, cache[ref].pads.find(p => SP.padIs(r.num, p.num))); const tr = r.tg.split('.')[0];
      const occ = Object.keys(plc).filter(x => x !== ref && x !== tr && cache[x].layer === cache[ref].layer).map(x => [x, G.gap(cache[x].body, q.box)]).filter(v => v[1] < r.lim).sort((a, b) => a[1] - b[1]).slice(0, 6).map(v => v[0] + '(' + Math.round(v[1]) + ')');
      issue(ref, 'error', 'rule', (r.what || 'near_rule') + '：' + ref + '.' + r.num + ' → ' + r.tg + ' = ' + Math.round(d) + ' mil > 上限 ' + r.lim + '；' + r.tg + ' 周围 ' + r.lim + ' mil 内的占位者: ' + (occ.join(' ') || '无（被禁区/扇出带/板边挡住）') + '。让位顺序靠后的器件，或把本器件提前', { rule: r.what, dist: Math.round(d), limit: r.lim, occupants: occ });
    }
  }
  function autoAngle(ref, x, y, o) {
    let T; try { T = targets(ref, {}, true); } catch (e) { return 0; }
    let best = null; for (const a of [0, 90, 180, 270]) { const P = { x, y, a }; if (o && (o.layer === 1 || o.layer === 2)) P.layer = o.layer; const c = costOf(G.padsW(ref, P, o && o.layer), T.T, T.rules) + (illegal(ref, P, o) ? 1e9 : 0); if (!best || c < best.c) best = { a, c }; }
    return best.a;
  }
  /**
   * 两级候选搜索：先按粗网格（coarse，默认 max(20, 4×step)）算完整代价并按代价升序，
   * 再按次序取前 K 个**自身合法**的粗点作种子，在种子 ±coarse 窗口内按细步长（默认 5 mil）细化，取全局最优合法位姿。
   * 代价奖励“离目标近”，最便宜的粗点往往整片落在目标本体/禁区内——非法粗点只花一次 illegal() 就跳过，不开窗。
   * 粗格与细格同一对齐（粗格点落在细格上），窗口 ±coarse 覆盖相邻粗点的全部细位置；细网格最优位姿不会漏。
   * 找不到合法种子时才退回整片细网格（旧行为，只在大件/禁区把目标围死时发生）。
   */
  function search(ref, T, rules, spec, region) {
    const t0 = Date.now();
    const step = spec.step || 5, maxR = spec.maxR || 300, angles = spec.angles || [0, 90, 180, 270];
    let sx = 0, sy = 0, sw = 0;
    for (const [, tg, w] of T) { const p = resolve(tg, null); if (!p) continue; sx += p.x * w; sy += p.y * w; sw += w; }
    if (!sw) throw new Error('near(' + ref + '): 目标都无法解析');
    const cx = Math.round(sx / sw / step) * step, cy = Math.round(sy / sw / step) * step;
    let x0 = cx - maxR, x1 = cx + maxR, y0 = cy - maxR, y1 = cy + maxR;
    // region 默认只是“偏好”：作为代价项（区域外 +REGW），只有 strict:true 才当硬边界。
    // 这样规则/上限（1e7 量级）永远优先，小件仍留在本簇板面附近；也避免按整片区域枚举导致大板不收敛。
    const strict = !!(region && spec.strict);
    if (strict) { const sn = (v, f) => f(v / step) * step; x0 = sn(Math.min(...region.map(r => r[0])), Math.ceil); x1 = sn(Math.max(...region.map(r => r[2])), Math.floor); y0 = sn(Math.min(...region.map(r => r[1])), Math.ceil); y1 = sn(Math.max(...region.map(r => r[3])), Math.floor); }
    const o = Object.assign({}, spec, { region: strict ? (region || undefined) : undefined });
    const claims = spec._claims && spec._claims.length ? spec._claims : null;   // 别的器件显式认领的区域（让位重放时传入）：本器件压进去 +REGW，规则仍优先
    const REGW = 3000;   // 区域外代价：远低于规则违规（1e7），高于线长（通常 <3000）——规则与上限永远优先
    const need = new Set(T.map(v => v[0]).concat(rules.map(r => r.num)).flatMap(v => String(v).split('|')));
    const p0s = {}, b0s = {};
    for (const a of angles) { p0s[a] = G.padsW(ref, { x: 0, y: 0, a }, spec.layer).filter(p => need.has(p.num)); b0s[a] = (region || claims) ? G.bodyW(ref, { x: 0, y: 0, a }, spec.layer) : null; }
    const inReg = (b, x, y) => region.some(r => x + b[0] >= r[0] && y + b[1] >= r[1] && x + b[2] <= r[2] && y + b[3] <= r[3]);
    const costAt = (a, x, y) => {
      const p0 = p0s[a], pads = p0.map(p => ({ num: p.num, x: p.x + x, y: p.y + y, box: [p.box[0] + x, p.box[1] + y, p.box[2] + x, p.box[3] + y] }));
      let cost = costOf(pads, T, rules) + 0.002 * (Math.abs(x - cx) + Math.abs(y - cy));
      if (b0s[a] && region && !strict && !inReg(b0s[a], x, y)) cost += REGW;
      if (claims) { const b = b0s[a]; for (const c of claims) if (x + b[0] < c[2] && x + b[2] > c[0] && y + b[1] < c[3] && y + b[3] > c[1]) { cost += REGW; break; } }
      return cost;
    };
    let why = {}, who = {}, best = null;
    const note = bad => { const k = bad.split(':')[0]; why[k] = (why[k] || 0) + 1; const q = bad.split(':')[1]; if (q && (k === 'body' || k === 'pad')) who[q] = (who[q] || 0) + 1; };
    // 一轮“粗网格按代价排序 → 合法粗点作种子 → 种子窗口 5 mil 细化”。返回是否找到合法位姿。
    // 代价奖励“离目标近”，最便宜的粗点往往整片落在目标本体/禁区内：非法粗点只花一次 illegal() 就跳过，不开窗。
    // 窗口 ±cw（不是 ±cw/2）保证相邻粗点的窗口互相重叠：细网格上的最优位姿离它最近的粗点不会超过 ±cw/2。
    const cw = Math.max(step, spec.coarse || Math.max(20, step * 4)), K = Math.max(1, spec.K || 12);
    const seedPass = cwTry => {
      const tA = PROF ? Date.now() : 0;
      const nw = Math.max(1, Math.round(cwTry / step)), coarse = [];
      for (const a of angles) for (let x = x0; x <= x1 + 1e-6; x += cwTry) for (let y = y0; y <= y1 + 1e-6; y += cwTry) coarse.push({ x, y, a, layer: spec.layer, cost: costAt(a, x, y) });
      coarse.sort((p, q) => p.cost - q.cost);
      STAT.cands += coarse.length;
      if (PROF) STAT.coarseMs = (STAT.coarseMs || 0) + Date.now() - tA;
      const tB = PROF ? Date.now() : 0;
      let seeds = 0;
      for (const c of coarse) {
        if (best && c.cost >= best.cost) break;      // 粗网格已排序：比当前最优更贵的粗点不用再看
        if (seeds >= K) break;
        STAT.winIl = (STAT.winIl || 0) + 1;
        const cb = illegal(ref, { x: c.x, y: c.y, a: c.a, layer: spec.layer }, o);
        if (cb) { note(cb); continue; }
        // 合法种子的 ±cw 窗口内按代价升序找第一个合法点：即该窗口最便宜的合法位姿
        const ws = [];
        for (let dx = -nw * step; dx <= nw * step; dx += step) for (let dy = -nw * step; dy <= nw * step; dy += step) {
          const x = c.x + dx, y = c.y + dy; if (x < x0 - 1e-6 || x > x1 + 1e-6 || y < y0 - 1e-6 || y > y1 + 1e-6) continue;
          const cost = costAt(c.a, x, y); if (best && cost >= best.cost) continue;
          ws.push({ x, y, cost, layer: spec.layer });
        }
        ws.sort((p, q) => p.cost - q.cost || p.x - q.x || p.y - q.y);   // 稳定确定性：代价相同按坐标
        STAT.winPts = (STAT.winPts || 0) + ws.length;
        for (const w of ws) {
          STAT.winIl = (STAT.winIl || 0) + 1;
          const b = illegal(ref, { x: w.x, y: w.y, a: c.a, layer: spec.layer }, o);
          if (!b) { const Q = { x: w.x, y: w.y, a: c.a }; if (w.layer === 1 || w.layer === 2) Q.layer = w.layer; best = { P: Q, cost: w.cost }; break; } else note(b);
        }
        seeds++;
      }
      if (PROF) STAT.winMs = (STAT.winMs || 0) + Date.now() - tB;
      return !!best;
    };
    // 20 mil 粗格在密集板上可能整列跨过 10–15 mil 的窄缝：先按 20 mil，找不到合法种子再降到半格（10 mil），
    // 整片 5 mil 细网格只作最后兜底（每走一次兜底 ≈ 58k 点代价 + 深扫非法点，密集板上是秒级开销）。
    if (!seedPass(cw) && cw > step * 2 + 1e-9) seedPass(Math.max(step * 2, Math.round(cw / 2 / step) * step));
    // 兜底：整片细网格（区域被大件/禁区围死时才会走这里）
    if (!best) {
      STAT.fbN = (STAT.fbN || 0) + 1;
      const all = [];
      for (const a of angles) for (let x = x0; x <= x1 + 1e-6; x += step) for (let y = y0; y <= y1 + 1e-6; y += step) all.push({ x, y, a, layer: spec.layer, cost: costAt(a, x, y) });
      all.sort((p, q) => p.cost - q.cost);
      for (const w of all) { const b = illegal(ref, w, o); if (!b) { const Q = { x: w.x, y: w.y, a: w.a }; if (w.layer === 1 || w.layer === 2) Q.layer = w.layer; best = { P: Q, cost: w.cost }; break; } note(b); }
    }
    STAT.n++; STAT.ms += Date.now() - t0;
    return { best, why, who, cx, cy };
  }
  /**
   * 贪心卫星摆放。spec = { why, t?, region?, strict?, angles?, maxR?, step?, avoid?, gapMacro? }
   *   t 可省略（自动目标，见 targets）。region 是"偏好区域"：区域内放不下时放到区域外最近处并告警（strict:true 则报错）。
   *   目标器件还没放：自动顺延到决策文件末尾再放（不必为顺序重跑）。
   */
  function near(ref, spec, final) {
    spec = spec || {}; G.comp(ref);
    if (spec.region && typeof spec.region[0] === 'number') spec = Object.assign({}, spec, { region: [spec.region] });   // 单个框 [x0,y0,x1,y1] 也接受（原来会被当成“区域列表”逐个数字去比，region 悄悄失效）
    if (plc[ref]) return fail(ref, 'dup', ref + ' 已经放过了（' + plc[ref].src + '）');
    if (!spec.why) return fail(ref, 'why', ref + ': 每个器件都必须写 why');
    let tg;
    try { tg = targets(ref, spec, final); }
    catch (e) { if (e.unplaced && COLLECT && !final) { deferred.push({ ref, spec, wait: e.unplaced }); return null; } return fail(ref, 'unplaced', 'near(' + ref + '): ' + e.message, { blockedBy: e.unplaced }); }
    if (tg.dropped.length) issue(ref, 'warn', 'target', 'near(' + ref + '): 目标 ' + tg.dropped.join(' ') + ' 始终没有放置，已按其余目标摆放');
    // 首选间距：板面利用率低时，小件之间先按更宽的间距找位置（留过孔与走线空间，避免贴着目标脚堆成一团）；规则超限或放不下才退回硬下限
    const pref = spec.gap !== undefined ? spec.gap : prefGap(spec.layer || G.LAYER[ref]);
    let res = null, out = null;
    if (pref > K.BODY_MIN && !MACRO.has(ref)) { const r0 = search(ref, tg.T, tg.rules, Object.assign({}, spec, { bodyPref: pref }), spec.region); if (r0.best && r0.best.cost < 1e7) res = r0; }
    if (!res) res = search(ref, tg.T, tg.rules, spec, spec.region);
    if (!res.best && spec.region) {
      const b0 = G.bodyW(ref, { x: 0, y: 0, a: 0 }), bw = Math.min(b0[2] - b0[0], b0[3] - b0[1]), bh = Math.max(b0[2] - b0[0], b0[3] - b0[1]);
      const small = !spec.region.some(r => { const w = r[2] - r[0], h = r[3] - r[1]; return Math.min(w, h) >= bw && Math.max(w, h) >= bh; });
      const top = Object.keys(res.who).sort((a, b) => res.who[b] - res.who[a]).slice(0, 5);
      const reason = small ? 'region 比器件本体（' + Math.round(bw) + '×' + Math.round(bh) + '）还小' : 'region 内没有合法位置，拒绝原因=' + JSON.stringify(res.why) + (top.length ? '，占位者: ' + top.join(' ') : '');
      if (spec.strict) return fail(ref, 'unplaced', 'near(' + ref + '): ' + reason + '  ' + hint(Object.keys(res.why).sort((a, b) => res.why[b] - res.why[a])[0]), { rejects: res.why });
      const r2 = search(ref, tg.T, tg.rules, spec, null);
      if (r2.best) { const g = G.bodyW(ref, r2.best.P); out = Math.round(Math.min(...spec.region.map(r => Math.max(0, G.gap(g, r), r[0] - g[0], g[2] - r[2], r[1] - g[1], g[3] - r[3])))); issue(ref, 'warn', 'region', 'near(' + ref + '): ' + reason + ' → 已放到区域外 (' + r2.best.P.x + ', ' + r2.best.P.y + ', ' + r2.best.P.a + '°)，超出 region ' + out + ' mil。可接受就不用改；否则扩大 region 或让占位者靠后', { rejects: res.why }); }
      res = r2;
    }
    // 自动扩圈：默认半径内没有合法位置（目标落在大器件/禁区中间）时，逐级放大搜索范围，不让代理为半径重跑
    if (!res.best && !spec.strict) for (const k of [2, 4]) { const r3 = search(ref, tg.T, tg.rules, Object.assign({}, spec, { maxR: (spec.maxR || 300) * k, step: (spec.step || 5) * 2 }), null); if (r3.best) { res = r3; issue(ref, 'warn', 'far', 'near(' + ref + '): 目标点 (' + r3.cx + ',' + r3.cy + ') 周围 ' + (spec.maxR || 300) + ' mil 内没有合法位置（被 ' + (Object.keys(r3.who).sort((a, b) => r3.who[b] - r3.who[a]).slice(0, 3).join(' ') || '禁区/板边') + ' 占住）→ 已放到 ' + Math.round(Math.abs(r3.best.P.x - r3.cx) + Math.abs(r3.best.P.y - r3.cy)) + ' mil 外的最近合法位置'); break; } }
    // 翻面兜底：目标层（底面/顶面）确实没有合法位置时放回原面，不让整轮布局失败；报告里显式告警（底面策略不是硬约束）
    if (!res.best && (spec.layer === 1 || spec.layer === 2) && !spec.strict) { const r4 = search(ref, tg.T, tg.rules, Object.assign({}, spec, { layer: undefined }), spec.region); if (r4.best) { res = r4; issue(ref, 'warn', 'side', 'near(' + ref + '): ' + (spec.layer === 2 ? '底面' : '顶面') + ' 没有合法位置 → 已放回原面'); } }
    if (!res.best) { const top = Object.keys(res.who).sort((a, b) => res.who[b] - res.who[a]).slice(0, 5); return fail(ref, 'unplaced', 'near(' + ref + '): 在 (' + res.cx + ',' + res.cy + ') 周围 ' + (spec.maxR || 300) + ' mil 内找不到合法位置  拒绝原因=' + JSON.stringify(res.why) + (top.length ? '  占位者: ' + top.join(' ') : '') + '  ' + hint(Object.keys(res.why).sort((a, b) => res.why[b] - res.why[a])[0]), { rejects: res.why }); }
    let r = commit(ref, res.best.P, 'near', spec.why, res.best.cost % 1e7); if (tg.auto) r.auto = true; if (out !== null) r.outOfRegion = out;
    specOf[ref] = spec;
    if (spec.region && !spec._soft && out === null && !spec.region.some(q => G.contains(q, cache[ref].body))) {
      const g = cache[ref].body; out = Math.round(Math.min(...spec.region.map(q => Math.max(0, q[0] - g[0], g[2] - q[2], q[1] - g[1], g[3] - q[3])))); r.outOfRegion = out;
      const occ = Object.keys(plc).filter(x => x !== ref && cache[x].layer === cache[ref].layer && spec.region.some(q => G.gap(cache[x].body, q) < 0)).slice(0, 8);
      issue(ref, "warn", "region", "near(" + ref + "): region 内没有比区域外更好的合法位置 → 已放到区域外 (" + r.x + ", " + r.y + ", " + r.a + "°)，超出 region " + out + " mil" + (occ.length ? "；区域内已有: " + occ.join(" ") : "") + "。可接受就不用改；必须在区域内就写 strict:true，或扩大 region / 让占位者靠后");
    }
    // 规则超限：把目标脚旁边由 near 放下的小器件撤掉，先放本器件，再把它们按原 spec 重放；全部规则都不变差才接受，否则回滚并报告
    const bad0 = ruleBad(ref);
    if (bad0.length && !spec._noYield) {
      const mv = [...new Set(bad0.flatMap(q => movers(ref, q)))].slice(0, 6);
      if (mv.length) {
        const s = snapshot(), before = mv.filter(x => ruleBad(x).length).length;
        uncommit(ref); for (const x of mv) uncommit(x);
        const order = s.o[0].map(e => e[0]).filter(x => mv.includes(x)); const sp = Object.fromEntries(s.o[3]);
        // 被挪的器件里有决策文件显式写了 region 的（rest() 自动给的簇区域不算）：那片区域是它们认领的。本器件重放时压进去要加代价——
        // 规则上限内还有别处可放就不占那片区域，占位者重放后仍回到自己的 region；只有规则非占不可时才占（规则优先于区域），并对被挤出去的器件告警
        const mine = spec.region && !spec._soft ? spec.region : [], claims = order.filter(x => sp[x] && sp[x].region && !sp[x]._soft).flatMap(x => sp[x].region).filter(c => !mine.some(m => m.join() === c.join()));
        near(ref, Object.assign({}, spec, { _noYield: true, _claims: claims }), final);
        for (const x of order) near(x, Object.assign({}, sp[x], { _noYield: true }), true);
        const okAll = plc[ref] && !ruleBad(ref).length && order.every(x => plc[x]) && order.filter(x => ruleBad(x).length).length <= before && issues.slice(s.len[0]).every(q => q.level !== 'error');
        if (okAll) { for (const x of [ref].concat(order)) specOf[x] = x === ref ? spec : sp[x]; notes.push({ ref, kind: 'yield', msg: '为满足 ' + bad0.map(q => q.what || q.tg).join('、') + '：' + order.join(' ') + ' 已让位重放，' + ref + ' 贴到目标脚' }); if (!spec._noYield) flushDeferred(ref); return plc[ref]; }
        restore(s); r = plc[ref];
      }
    }
    // 翻面兜底：本面让位也贴不进规则上限，而板级已允许小件翻面（board_spec.bottom_side）——另一面目标脚正下方通常是空的
    if (!spec._noYield && !spec.strict && spec.layer === undefined && !MACRO.has(ref) && G.comp(ref).pads.length <= 2 && ruleBad(ref).length) {
      const BS = SP.bottomSide();
      if (BS && !(BS.forbid || []).includes(ref)) {
        const opp = cache[ref].layer === 2 ? 1 : 2, r5 = search(ref, tg.T, tg.rules, Object.assign({}, spec, { layer: opp }), spec.region);
        if (r5.best && r5.best.cost < 1e7) { const badW = ruleBad(ref).map(q => q.what || q.tg).join("、"); uncommit(ref); r = commit(ref, r5.best.P, "near", spec.why + "；本面贴不进邻近规则上限（" + badW + "），翻到" + (opp === 2 ? "背" : "正") + "面（board_spec.bottom_side 允许翻面）", r5.best.cost % 1e7); if (tg.auto) r.auto = true; specOf[ref] = spec; notes.push({ ref, kind: "flip", msg: ref + " 本面贴不进邻近规则上限（" + badW + "）→ 已翻到" + (opp === 2 ? "背" : "正") + "面" }); }
      }
    }
    ruleCheck(ref);
    // 远离告警：主目标（权重最大的那条）距离超过 FAR_WARN
    const main = tg.T.slice().sort((a, b) => b[2] - a[2])[0]; const pp = cache[ref].pads.filter(p => SP.padIs(main[0], p.num));
    const dm = Math.min(...pp.map(p => { const q = resolve(main[1], p); return q ? Math.abs(p.x - q.x) + Math.abs(p.y - q.y) : 0; }));
    if (dm > K.FAR_WARN) warnings.push({ ref, kind: 'far', msg: ref + '.' + main[0] + ' 距 ' + main[1] + ' ' + Math.round(dm) + ' mil > ' + K.FAR_WARN + '：目标周围已被占满；把本器件提前，或给占位者让路' });
    if (!spec._noYield) flushDeferred(ref);
    return r;
  }
  /* ---------------- 板面利用率 → 首选间距 ---------------- */
  let _util = null;
  function prefGap(layer) {
    if (K.BODY_PREF !== undefined) return K.BODY_PREF;
    if (!_util) { const BB = G.BB, A = (BB[2] - BB[0]) * (BB[3] - BB[1]) || 1, s = { 1: 0, 2: 0 }; for (const c of G.model.comps) if (c.body && !HOLES.refs.has(c.ref)) s[c.layer === 2 ? 2 : 1] += (c.body[2] - c.body[0]) * (c.body[3] - c.body[1]); _util = { 1: s[1] / A, 2: s[2] / A }; }
    const u = _util[layer === 2 ? 2 : 1]; return u < 0.12 ? 30 : u < 0.25 ? 22 : u < 0.40 ? 15 : K.BODY_MIN;
  }
  /* ---------------- 装配孔：位置由引擎推 ---------------- */
  /** 把 mounting_holes.refs 里还没放的孔全部放好。依据：尺寸标注 → 板角对称内缩（见 geom.holePlan）。必须是决策文件的第一句。 */
  function holes(o) {
    o = o || {}; const refs = [...HOLES.refs].filter(r => !plc[r]).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })); if (!refs.length) return [];
    const mh = SP.get().mounting_holes || {}; const b0 = G.bodyW(refs[0], { x: 0, y: 0, a: 0 }), padR = Math.max(b0[2] - b0[0], b0[3] - b0[1]) / 2;
    const hp = G.holePlan(refs.length, padR, HOLES.r, K.EDGE_MIN, o.corners || mh.corners);
    refs.forEach((r, i) => { const b = G.bodyW(r, { x: 0, y: 0, a: 0 }); at(r, +(hp.points[i][0] - (b[0] + b[2]) / 2).toFixed(3), +(hp.points[i][1] - (b[1] + b[3]) / 2).toFixed(3), 0, (o.why || '装配孔（机械基准）') + '：' + hp.basis + (hp.names ? '，' + hp.names[i] : ''), { src: 'holes' }); });
    notes.push({ ref: refs.join(','), kind: 'holes', msg: '装配孔 ' + refs.join(' ') + ' 位置依据：' + hp.basis + (hp.assumed ? '——属假设，请在 assumptions 登记并让用户确认' : '') });
    return hp;
  }
  /* ---------------- 功能簇 + 板面分配 ---------------- */
  let PLAN = null;
  /**
   * 先分地、再摆件。在装配孔、板边件和你确有依据的锚点之后调用：
   *   按功能簇把空闲板面按面积需求比例分给每个枢纽器件（IC/连接器），没放的枢纽放进各自区域（区域内取线长最小的合法位姿）。
   * 之后用 L.rest() 摆其余小件。结果写 work/floorplan.json，cli place 会画进 layout_floorplan 图。
   */
  function floorplan(o) {
    o = o || {}; const FP = require('./floorplan');
    PLAN = FP.plan({ plc, cache, MACRO, EDGE, HOLES, K, keepouts: kos });
    const todo = PLAN.order.filter(h => !plc[h]);
    /* 枢纽定位看的连接：
       直连网络之外，再沿“还没放的非枢纽小件”（串阻、隔直电容、巴伦、滤波器）追到已放器件的焊盘——信号链上相邻的两颗 IC 之间
       通常隔着这些件、没有任何直连网络，只看直连时它们之间只剩电源/地，枢纽在区域里的位置和朝向就与信号流无关
       （ADC 板：PGA 离 ADC 940 mil、PLL 的时钟输出背对 ADC）。每多隔一个件权重 ×VIA_DECAY，最多 VIA_HOPS 个。 */
    const hubSet = new Set(Object.keys(PLAN.clusters)), VIA_HOPS = 3, VIA_DECAY = 0.6;
    const NP = {}; for (const c of G.model.comps) for (const p of c.pads) if (p.net) (NP[p.net] = NP[p.net] || []).push({ ref: c.ref, num: p.num });
    const isSig = n => { if (!n || !NP[n]) return false; const k = SP.netClass(n); return k !== 'ground' && k !== 'power' && NP[n].length >= 2 && NP[n].length <= 12; };
    function viaTargets(h) {
      const out = [];
      for (const p of G.comp(h).pads) {
        if (!isSig(p.net)) continue;
        const found = {}, seenN = new Set([p.net]), seenC = new Set([h]); let fr = [[p.net, 0]];
        while (fr.length) { const nx = [];
          for (const [n, d] of fr) for (const q of NP[n]) {
            if (q.ref === h) continue;
            if (plc[q.ref]) { if (d > 0) { const f = found[q.ref] || (found[q.ref] = { w: 0, nums: [] }); const w = Math.pow(VIA_DECAY, d); if (w > f.w + 1e-9) { f.w = w; f.nums = [q.num]; } else if (Math.abs(w - f.w) < 1e-9 && !f.nums.includes(q.num)) f.nums.push(q.num); } continue; }
            if (hubSet.has(q.ref) || HOLES.refs.has(q.ref) || d >= VIA_HOPS || seenC.has(q.ref)) continue;   // 未放的枢纽：等它放好后由“复位一轮”补上
            seenC.add(q.ref);
            for (const q2 of G.comp(q.ref).pads) if (q2.num !== q.num && isSig(q2.net) && !seenN.has(q2.net)) { seenN.add(q2.net); nx.push([q2.net, d + 1]); }
          }
          fr = nx; }
        const keys = Object.keys(found).sort(), tot = keys.reduce((s, k) => s + found[k].w, 0);
        for (const k of keys) out.push([p.num, k + '.' + found[k].nums.sort().join('|'), +(found[k].w / Math.max(1, tot)).toFixed(4), k]);   // 一只脚的间接目标合计不超过 1
      }
      return out;
    }
    const outside = (b, R) => Math.max(0, R[0] - b[0], b[2] - R[2], R[1] - b[1], b[3] - R[3]);
    /* 规则链：还没放的小件 X 同时有 “X 贴本枢纽某脚 ≤ a” 和 “X 贴某已放器件某脚 ≤ b” 两条 near_rules 时，
       本枢纽那只脚到对方那只脚的距离不可能超过 a + b + X 的本体长——超过了 X 无论怎么摆都会违规。
       枢纽定位时就按这个上限择优（与 near_rules 同一档代价），不等到摆 X 时才报错、再回头挪枢纽。 */
    const byX = {}; for (const [a, b, lim, what] of SP.nearRules()) { const [ra, na] = a.split('.'), [rb, nb] = b.split('.'); (byX[ra] = byX[ra] || []).push({ o: rb, on: nb, lim, what }); (byX[rb] = byX[rb] || []).push({ o: ra, on: na, lim, what }); }
    function chainRules(h) {
      const out = [];
      for (const x of Object.keys(byX).sort()) { if (x === h || plc[x] || hubSet.has(x)) continue; const mine = byX[x].filter(r => r.o === h), oth = byX[x].filter(r => r.o !== h && plc[r.o]); if (!mine.length || !oth.length) continue;
        const b = G.comp(x).body, span = b ? Math.max(b[2] - b[0], b[3] - b[1]) : 0;
        for (const m of mine) for (const t of oth) out.push({ num: m.on, tg: t.o + '.' + t.on, lim: Math.round(m.lim + t.lim + span), what: '经 ' + x + '（' + (m.what || 'near_rule') + ' + ' + (t.what || 'near_rule') + '）', via: x }); }
      return out;
    }
    const put = (h, first) => {
      const c = PLAN.clusters[h], R = c.region, b0 = G.bodyW(h, { x: 0, y: 0, a: 0 }), hw = (b0[2] - b0[0]) / 2, hh = (b0[3] - b0[1]) / 2, m = Math.max(hw, hh);
      const mx = Math.min(Math.max(m, 0.25 * (R[2] - R[0])), (R[2] - R[0]) / 2 - 1), my = Math.min(Math.max(m, 0.25 * (R[3] - R[1])), (R[3] - R[1]) / 2 - 1), box = [R[0] + mx, R[1] + my, R[2] - mx, R[3] - my];   // 区域中部：四周留给簇内小件
      let T = null; try { T = targets(h, {}, true); } catch (e) { /* 还没有同网络的已放器件 */ }
      const chain = chainRules(h);
      const via = viaTargets(h), TT = (T ? T.T : []).concat(via.map(v => v.slice(0, 3))), rules = (T ? T.rules : rulesOf(h)).concat(chain);
      // 区域是面积预算，不是硬边界：信号连接（直连 + 间接）一致指向区域外时，枢纽可以出区域；电源/地连接不能把它拉出去。
      // 出区域每 mil 的代价 = 电源/地权重合计 + 信号权重合计的一半（过半信号指向同一侧才会出去）。
      // 靠多近由簇环宽决定：与同层已放枢纽的本体间距小于两者环宽之和时，每差 1 mil 的代价高于全部连接的拉力。
      let wSig = 0, wOth = 0; for (const [, tg, w] of TT) { const dir = typeof tg === 'string' && /^(net|pwr):/.test(tg); if (dir && (tg[0] === 'p' || SP.netClass(tg.slice(4)) === 'ground')) wOth += w; else wSig += w; }
      const regW = wOth + 0.5 * wSig + 0.05, ringW = Math.max(0.3, wOth), lay = G.LAYER[h];   // 簇环宽间距的代价与电源/地拉力同量级：贴太近与远离信号等价，平局时略偏前者；不能压过信号线长（Moji 小板：过强会把枢纽推到板角）
      const peers = Object.keys(PLAN.clusters).filter(q => q !== h && plc[q] && cache[q].layer === lay).map(q => ({ q, body: cache[q].body, need: c.ring + PLAN.clusters[q].ring }));
      const anchors = rules.map(r => { const q = resolve(r.tg, null); return q && q.box ? [(q.box[0] + q.box[2]) / 2, (q.box[1] + q.box[3]) / 2] : null; }).filter(Boolean);   // near_rule 目标焊盘（第二遍扫描的窗口中心）
      // 还没放的规则件的合法落点，是“已放目标焊盘周围 lim 一圈”。枢纽停进这一圈可能把规则件唯一的位置占掉——
      // 枢纽之后不再挪，规则件再让位也贴不进来（ECG 板：复位开关 SW2 也是“枢纽”，离开自己的列 980 mil 落到 U17 北缘，
      // 把 32.768k 晶振 X1 的 150 mil 圈占掉，X1 只能超限到 219）。按侵入深度计价：软压力，不变成硬边界。
      const zones = [];
      for (const [a, b, lim] of SP.nearRules()) for (const [selfStr, othStr] of [[a, b], [b, a]]) {
        const self = String(selfStr).split('.')[0], oth = String(othStr), or = oth.split('.')[0];
        if (self === h || plc[self] || HOLES.refs.has(self) || or === h || !plc[or]) continue;
        const on = oth.slice(or.length + 1);   // 焊盘（可能是 5|6 这样的组：任一满足即可）
        for (const q of cache[or].pads) if (SP.padIs(on, q.num)) zones.push({ box: q.box, lim });
      }
      const zoneW = 2;
      const step = Math.max(20, Math.round(Math.max(box[2] - box[0], box[3] - box[1]) / 14 / 5) * 5), cands = [], op = { gapMacro: K.MACRO_GAP, bodyPref: K.MACRO_GAP };   // 枢纽之间按宏器件间距（给扇出与走线留空间）
      const BB = G.BB, gs = Math.max(25, Math.round(Math.max(BB[2] - BB[0], BB[3] - BB[1]) / 48 / 5) * 5);
      // mode='box'：只扫区域内（常规情形）；'anchors'：再加每条 near_rule 目标焊盘周围一圈；'full'：全板粗网格。
      // 规则必须可满足（区域只是面积预算），但全板网格每颗枢纽要多算几万个候选点（NAS 板 500 件会慢到分钟级），
      // 所以常规位姿违反规则时先只扫规则目标周围，仍不满足才扫全板
      const scan = mode => {
        cands.length = 0;
        for (const a of (o.angles || [0, 90, 180, 270])) { const p0 = G.padsW(h, { x: 0, y: 0, a }), ba = G.bodyW(h, { x: 0, y: 0, a });
          const add = (x, y) => {
            const pads = (TT.length || rules.length) ? p0.map(p => ({ num: p.num, x: p.x + x, y: p.y + y, box: [p.box[0] + x, p.box[1] + y, p.box[2] + x, p.box[3] + y] })) : null, b = [ba[0] + x, ba[1] + y, ba[2] + x, ba[3] + y];
            let cost = (pads ? costOf(pads, TT, rules) : 0) + 0.05 * (Math.abs(x - c.center[0]) + Math.abs(y - c.center[1])); const out = outside(b, R); cost += regW * out;
            // 簇环宽：与同层已放枢纽的本体间距不足两者环宽之和时计短欠。权重与电源/地拉力同量级——贴太近与远离信号等价，
            // 平局时略偏前者；不能压过信号线长（过强会把枢纽推去板角换一块不存在的空地，Moji 小板）。
            for (const pr of peers) { const g = G.gap(b, pr.body); if (g < pr.need) cost += ringW * (pr.need - g); }
            for (const z of zones) { const g = G.gap(b, z.box); if (g < z.lim) cost += zoneW * (z.lim - g); }   // 别占还没放的规则件的落点圈
            cands.push({ x: +x.toFixed(1), y: +y.toFixed(1), a, cost, out });
          };
          for (let x = box[0]; x <= box[2] + 1e-6; x += step) for (let y = box[1]; y <= box[3] + 1e-6; y += step) add(x, y);
          if (mode === 'full') for (let x = BB[0] + gs; x < BB[2]; x += gs) for (let y = BB[1] + gs; y < BB[3]; y += gs) add(x, y);
          if (mode === 'anchors') for (const [qx, qy] of anchors) { const ar = Math.max(300, m * 1.6 + 120), g2 = 25; for (let x = qx - ar; x <= qx + ar; x += g2) for (let y = qy - ar; y <= qy + ar; y += g2) add(x, y); }
        }
        cands.sort((p, q) => p.cost - q.cost);
        for (const cd of cands) if (!illegal(h, cd, op)) return cd;
        return null;
      };
      const wide0 = wSig > 0 || chain.length;   // 有信号连接可依的枢纽：全板粗网格一并参选（它可能被拉出区域）
      let P = scan(wide0 ? 'full' : 'box');
      if (rules.length && (!P || P.cost >= 1e7)) {   // 常规位置违反规则：先只扫规则目标周围，仍不行再扫全板
        const P2 = scan('anchors'); if (P2 && (!P || P2.cost < P.cost)) P = P2;
        if ((!P || P.cost >= 1e7) && !wide0) P = scan('full') || P;
      }
      if (process.env.FP_DEBUG === h) {   // 排查枢纽定位用：FP_DEBUG=U17 node tools/… 打印该枢纽的连接、环宽与候选代价
        console.error('[fp] ' + h + ' first=' + first + ' ring=' + c.ring + ' R=' + R + ' wSig=' + wSig.toFixed(2) + ' wOth=' + wOth.toFixed(2) + ' peers=' + peers.map(p => p.q + ':' + p.need).join(' '));
        console.error('  via ' + JSON.stringify(via)); console.error('  TT ' + JSON.stringify(TT.filter(t => !/GND/.test(t[1]))));
        for (const cd of cands.slice(0, 400)) { const bad = illegal(h, cd, op); if (!bad || cands.indexOf(cd) < 6) console.error('  ', cd.x - G.BB[0], cd.y - G.BB[1], cd.a, Math.round(cd.cost), 'out', Math.round(cd.out), bad || 'LEGAL'); if (!bad) break; }
      }
      if (!P) { const nl = nearestLegal(h, { x: c.center[0], y: c.center[1], a: 0 }, op, Math.max(R[2] - R[0], R[3] - R[1])); if (nl) { P = nl.P; if (first) issue(h, 'warn', 'region', 'floorplan: ' + h + ' 在分给它的区域 [' + R.join(',') + '] 内没有合法位姿 → 已放到最近合法位置（偏移 ' + Math.round(nl.d) + ' mil）'); } }
      if (!P) return fail(h, 'unplaced', 'floorplan: ' + h + ' 在区域 [' + R.join(',') + '] 及其周围都放不下（本体 ' + Math.round(2 * hw) + '×' + Math.round(2 * hh) + '）。先用 L.at 给它定位，或检查禁区/板边件是否占满了板面');
      if (first && chain.length && P.cost >= 1e7) { const pw = G.padsW(h, P); for (const r of chain) { const d = ruleGap(pw, r); if (d > r.lim) issue(h, "warn", "chain", "floorplan: " + h + "." + r.num + " 到 " + r.tg + " = " + Math.round(d) + " mil，超过 " + r.what + " 两条规则合起来允许的 " + r.lim + " mil：" + r.via + " 无论放哪都会违规。挪近这两颗器件，或放宽其中一条规则"); } }
      const pull = [...new Set(via.map(v => v[3]))];
      return commit(h, { x: P.x, y: P.y, a: P.a }, 'floorplan', (o.why || '功能簇枢纽') + '：板面分配区域 [' + R.join(',') + ']（簇内 ' + c.members.length + ' 件，面积需求占比决定区域大小）' + (pull.length ? '；经串联小件与 ' + pull.slice(0, 4).join('/') + ' 相连，按这些连接取位置与朝向' : '') + (P.out > 1 ? '；信号连接指向区域外，出区域 ' + Math.round(P.out) + ' mil（与相邻枢纽保持簇环宽 ' + c.ring + ' mil 的间距给卫星件）' : '，区域内取线长最小的合法位姿'));
    };
    for (const h of todo) put(h, true);
    // 复位一轮：全部枢纽都有位置后，每个枢纽在自己区域内按完整连接关系重选一次位姿（第一轮时它的邻居可能还没放）
    for (const h of todo) { if (!plc[h] || plc[h].src !== 'floorplan') continue; const s = snapshot(); uncommit(h); if (!put(h, false)) restore(s); }
    for (const h of todo) if (plc[h]) ruleCheck(h);
    try { require('../core/ctx').writeJSON(require('../core/ctx').work('floorplan.json'), { util: PLAN.util, clusters: Object.fromEntries(Object.entries(PLAN.clusters).map(([h, c]) => [h, { region: c.region, demand: Math.round(c.demand), free: c.free, members: c.members, decaps: c.decaps, placedBy: plc[h] ? plc[h].src : null }])), decap: PLAN.decap }); } catch (e) { /* 无 run 目录（单元调用） */ }
    return PLAN;
  }
  /**
   * 摆完其余全部器件（没有被前面的原语放下的）。按簇进行；簇内顺序：有 near_rules 的 → 去耦/储能（目标 = 分给它的那只电源脚）→ 其余先大后小。
   * why 自动生成（簇、原理图分组、角色）；想单独指定某个件，在 L.rest() 之前用 L.near/L.at 写它。
   * 枢纽被信号连接拉出分地区域的簇，其规则件排到所有簇之前先摆：落点在枢纽周围那一圈，分地时属于别的簇，晚摆会被别簇小件占满。
   */
  function rest(o) {
    o = o || {}; if (!PLAN) floorplan({ why: o.why });
    const BS = SP.bottomSide();   // 底面策略；缺省 null（不翻面）
    const sch = (require('../core/ctx').sch() || {}).comp || {}, ruled = new Set(SP.nearRules().flatMap(r => [r[0].split('.')[0], r[1].split('.')[0]]));
    const A = r => { const b = G.comp(r).body; return b ? (b[2] - b[0]) * (b[3] - b[1]) : 0; };
    let items = [];   // 先按簇序号收集；下面会让“枢纽出区域的簇”里的规则件提前，故用可重排的数组
    for (const h of PLAN.order) { const c = PLAN.clusters[h]; const rank = r => ruled.has(r) ? 0 : G.comp(r).pads.length >= 3 ? 1 : PLAN.decap[r] ? 2 : 3;   // 规则件 → 卫星 IC → 去耦 → 其余
      for (const r of c.members.filter(x => !plc[x] && !deferred.some(d => d.ref === x)).sort((a, b) => rank(a) - rank(b) || A(b) - A(a) || a.localeCompare(b, 'en', { numeric: true }))) {   // 顺延队列里的器件已由显式 near 认领，rest 不能再放一次（否则 finish 报“重复放置”）
        const d = PLAN.decap[r], s = sch[r] || {}; const role = ruled.has(r) ? '邻近规则件' : d ? '去耦/储能 → ' + d.hub + '.' + d.pin + '（' + d.net + '）' : '自动目标（网表）';
        // region 是“区域列表”：让卫星件留在本簇的板面里，不飞到别的簇去抢位置。枢纽本体不在分给它的区域里时（被信号连接拉出去，或由 L.at 钉在别处），
        // 再加上“枢纽本体外扩簇环宽”这一块——否则卫星件会被区域偏好拉回一片没有枢纽的板面
        const hb = cache[h] && cache[h].body, regs = hb && !G.contains(c.region, hb) ? [c.region, G.grow(hb, Math.max(c.ring || 0, 60)).map(Math.round)] : [c.region];
        const spec = { why: (o.why ? o.why + '；' : '') + '簇 ' + h + (s.frame ? '（原理图「' + s.frame + '」）' : '') + (G.LAYER[r] === 2 ? '，底面' : '') + '：' + role, region: regs, _soft: true };   // _soft：引擎自动给的簇区域——不算显式认领，放到区域外也不逐个告警
        if (d) spec.t = [[d.pad, d.hub + '.' + d.pin, 3]];
        // 底面策略（board_spec.bottom_side，缺省关闭）：大 IC 的去耦翻到其另一面正下方——电源环路经一个过孔回到电源脚，环路面积最小
        if (d && BS && BS.decaps !== false) {
          const hub = G.comp(d.hub), opp = G.LAYER[d.hub] === 2 ? 1 : 2, forbid = (BS.forbid || []).includes(r);
          if (!forbid && hub.pads.length >= BS.min_hub_pins && G.comp(r).pads.length <= 2) { spec.layer = opp; spec.why += '；去耦翻到' + (opp === 2 ? '背' : '正') + '面：贴 ' + d.hub + '.' + d.pin + '（' + d.net + '）正下方，电源环路经过孔最短（board_spec.bottom_side）'; }
        }
        items.push({ ref: r, spec }); } }
    // 枢纽被信号连接拉出它分到的区域时（floorplan：区域是面积预算），它簇内规则件的合法落点就在枢纽周围那一圈，
    // 而那块板面在分地时属于别的簇——别的簇的小件会先摆，把规则上限内的位置占满，规则件最后只能超限。
    // 这些规则件提前摆（其余顺序不变），枢纽周围的空位先还给它们。
    const outHub = r => { const h = PLAN.of[r]; return h && h !== r && plc[h] && plc[h].src === 'floorplan' && cache[h] && !G.contains(PLAN.clusters[h].region, cache[h].body) ? h : null; };
    const prio = items.filter(it => ruled.has(it.ref) && outHub(it.ref));
    if (prio.length) items = prio.concat(items.filter(it => prio.indexOf(it) < 0));
    // 规则件按依赖顺序：它的规则伙伴里至少有一个已放才摆（C2 贴 SMA → 巴伦贴 C2 → 隔直贴巴伦），否则先摆的一方会把后摆的甩在上限之外
    const partners = {}; for (const r of SP.nearRules()) { const a = r[0].split('.')[0], b = r[1].split('.')[0]; (partners[a] = partners[a] || []).push(b); (partners[b] = partners[b] || []).push(a); }
    const waiting = it => partners[it.ref] && !partners[it.ref].some(p => plc[p]) && partners[it.ref].some(p => pendSet.has(p));
    let pend = items, prog = true, pendSet = new Set(items.map(i => i.ref)), relax = false;
    // 死锁解除（规则件与它的伙伴互相等待，如 0402 串阻 ↔ 3 脚驱动管）：先摆大的，小件再贴上去。
    // 按原顺序（规则件优先）会先把小件放到它的另一个目标旁，后摆的大件被甩到上限之外——PowerPico 的 R19/R20↔Q7 即此。
    while (pend.length && (prog || !relax)) { if (!prog) { relax = true; pend = pend.slice().sort((a, b) => A(b.ref) - A(a.ref) || a.ref.localeCompare(b.ref, 'en', { numeric: true })); } prog = false; const next = []; for (const it of pend) { if (plc[it.ref]) { pendSet.delete(it.ref); continue; } if (!relax && waiting(it)) { next.push(it); continue; } try { targets(it.ref, it.spec, false); } catch (e) { if (e.unplaced) { next.push(it); continue; } } near(it.ref, it.spec, true); pendSet.delete(it.ref); prog = true; } pend = next; }
    for (const it of pend) if (!plc[it.ref]) near(it.ref, it.spec, true);
    return items.length;
  }
  /** 顺延队列：目标器件刚放好就立刻把等它的 near 放下去（“顺延到其后摆放”），而不是拖到决策文件末尾——那时目标脚周围已被占满 */
  function flushDeferred(waitRef) {
    for (const d of deferred.filter(x => x.wait === waitRef)) {
      deferred.splice(deferred.indexOf(d), 1);
      near(d.ref, d.spec);
      if (plc[d.ref]) notes.push({ ref: d.ref, kind: 'defer', msg: 'near(' + d.ref + ') 的目标 ' + d.wait + ' 当时还没放 → 已顺延到其后摆放' });
    }
  }
  /** 决策文件执行完后调用：把因目标未放而顺延的 near 放完（多轮，直到没有进展） */
  function finish() {
    let prog = true;
    while (deferred.length && prog) { prog = false; for (const d of deferred.splice(0)) { near(d.ref, d.spec); if (plc[d.ref]) { prog = true; notes.push({ ref: d.ref, kind: 'defer', msg: 'near(' + d.ref + ') 的目标 ' + d.wait + ' 当时还没放 → 已顺延到其后摆放' }); } } }
    for (const d of deferred.splice(0)) near(d.ref, d.spec, true);
  }
  /** 去耦：caps = {C1: '21', C2: ['3','13']}；电容的同网络焊盘贴宿主引脚，地焊盘朝宿主地 */
  function under(host, caps, o) {
    o = o || {};
    for (const [cap, pins] of Object.entries(caps)) {
      const pl = [].concat(pins); const hp = G.comp(host).pads; const cp = G.comp(cap).pads;
      const t = [];
      for (const pin of pl) { const hpad = hp.find(p => p.num === String(pin)); if (!hpad) throw new Error('under: ' + host + ' 没有引脚 ' + pin); const mine = cp.find(p => p.net === hpad.net); if (!mine) throw new Error('under: ' + cap + ' 与 ' + host + '.' + pin + '(' + hpad.net + ') 不同网络'); t.push([mine.num, host + '.' + pin, 3 / pl.length]); }
      const gnd = cp.find(p => SP.netClass(p.net) === 'ground'); if (gnd) t.push([gnd.num, 'net:' + gnd.net, 0.3]);
      const region = o.region || [G.grow(cache[host].body, o.grow || 200)];
      near(cap, Object.assign({ t, region, _soft: !o.region, why: (o.why || '去耦') + '：贴 ' + host + ' 的 ' + pl.join('/') + ' 脚' + ((o.layer === 1 || o.layer === 2) ? ((o.layer === 2) !== (G.LAYER[host] === 2) ? '（背面正下方）' : '') : (G.LAYER[cap] !== G.LAYER[host] ? '（背面正下方）' : '')), layer: o.layer }, o.opts || {}));
    }
  }
  /** 本体首尾相接排一列：dir ∈ up/down/left/right；start = 第一个器件本体的起始边中点 [x,y] */
  function chain(refs, o) {
    const dir = { up: [0, 1], down: [0, -1], right: [1, 0], left: [-1, 0] }[o.dir]; if (!dir) throw new Error('chain: dir 必须是 up/down/left/right');
    let cur = o.start.slice(); const gp = o.gap !== undefined ? o.gap : K.BODY_MIN + 2;
    refs.forEach((ref, k) => {
      const a = (o.angles && o.angles[ref] !== undefined) ? o.angles[ref] : (o.angle || 0);
      const b = G.bodyW(ref, { x: 0, y: 0, a }); let x, y;
      if (dir[1]) { x = cur[0] - (b[0] + b[2]) / 2; y = dir[1] > 0 ? cur[1] - b[1] : cur[1] - b[3]; }
      else { y = cur[1] - (b[1] + b[3]) / 2; x = dir[0] > 0 ? cur[0] - b[0] : cur[0] - b[2]; }
      if (o.offset && o.offset[ref]) { x += o.offset[ref][0]; y += o.offset[ref][1]; }
      at(ref, +x.toFixed(2), +y.toFixed(2), a, (o.whys && o.whys[ref]) || o.why, Object.assign({ src: 'chain' }, o.opts || {}));
      const nb = cache[ref].body;
      cur = dir[1] ? [cur[0], (dir[1] > 0 ? nb[3] : nb[1]) + dir[1] * gp] : [(dir[0] > 0 ? nb[2] : nb[0]) + dir[0] * gp, cur[1]];
    });
  }
  /** 原点等距一排 */
  function row(refs, o) {
    const d = { right: [1, 0], left: [-1, 0], up: [0, 1], down: [0, -1] }[o.dir || 'right'];
    refs.forEach((ref, k) => at(ref, o.start[0] + d[0] * o.pitch * k, o.start[1] + d[1] * o.pitch * k, (o.angles && o.angles[ref] !== undefined) ? o.angles[ref] : (o.angle || 0), (o.whys && o.whys[ref]) || o.why, Object.assign({ src: 'row' }, o.opts || {})));
    // 行内间隙：顶层件间隙小于 ROW_GAP_WARN 时只能穿 1 根线，告警（Z1 评估：LED 行间隙 20.6 mil）
    for (let k = 0; k + 1 < refs.length; k++) { const gp = G.gap(cache[refs[k]].body, cache[refs[k + 1]].body); if (gp < K.ROW_GAP_WARN && G.LAYER[refs[k]] === 1) { warnings.push({ ref: refs[k], kind: 'rowgap', msg: refs[k] + '–' + refs[k + 1] + ' 行内间隙 ' + gp.toFixed(1) + ' mil < ' + K.ROW_GAP_WARN + '：只够穿 1 根线；若有线要从行间穿过，加大 pitch' }); break; } }
  }
  /** 把器件中心对准板上某个丝印图形/文字的中心（定位孔对准孔位标记等） */
  function centerOn(ref, label, a, why, o) {
    const lab = fixedObs.find(f => f.kind === 'LABEL' && f.name === label); if (!lab) throw new Error('找不到丝印 ' + label);
    const b0 = G.bodyW(ref, { x: 0, y: 0, a: a || 0 }); const x = (lab.box[0] + lab.box[2]) / 2 - (b0[0] + b0[2]) / 2, y = (lab.box[1] + lab.box[3]) / 2 - (b0[1] + b0[3]) / 2;
    return at(ref, +x.toFixed(3), +y.toFixed(3), a || 0, why, Object.assign({ src: 'centerOn' }, o || {}));
  }
  function module(name, def) { modules[name] = def; }
  function instance(name, origin, map, why) {
    const m = modules[name]; if (!m) throw new Error('没有模块 ' + name);
    for (const [role, pose] of Object.entries(m.poses)) { const ref = map[role]; if (!ref) throw new Error('instance ' + name + ': 角色 ' + role + ' 未映射'); at(ref, origin[0] + pose[0], origin[1] + pose[1], pose[2] || 0, (why ? why + '：' : '') + (m.whys && m.whys[role] ? m.whys[role] : name + ' 模块 ' + role), { src: 'module:' + name, gapMacro: m.gapMacro }); }
  }
  function reserve(name, box, layer, why) { kosC = null; reserved.push({ name, box, layer, why }); extraKO.push({ name, box, layer: layer || 0, except: [], why }); }
  function channel(name, box, why, layer) { kosC = null; channels.push({ name, box, why, layer: layer || 0 }); extraKO.push({ name, box, layer: layer || 0, except: [], why }); }
  /** collect 模式：原语内部任何错误（位号写错、缺 why、焊盘不存在…）都记为问题并继续 */
  const guard = (name, fn) => !COLLECT ? fn : (...a) => { try { return fn(...a); } catch (e) { issue(e.ref || (typeof a[0] === 'string' ? a[0] : Array.isArray(a[0]) ? a[0].join(',') : name), 'error', name, name + ': ' + e.message); return null; } };
  function hint(k) { return ({ hole: '提示：进入定位孔禁布圆（垫片/铜柱）', fanout: '提示：压到细间距 IC 的扇出带（引脚外侧 FANOUT mil）；电容改到背面或外移', plug: '提示：同边插座之间要给插头外壳留余量（PLUG_MARGIN / plug_margin）', region: '提示：region 写错或太小', body: '提示：位置已被先放的器件占住', pad: '提示：焊盘与邻件过近', edge: '提示：太靠板边；板边件要写进 edge_parts', keepout: '提示：压到禁区', fixed: '提示：压到板上固定对象（丝印/固定焊盘）；确需覆盖写 allow_cover', avoid: '提示：落在 avoid/通道里', 'edge(pad)': '提示：板边件焊盘太靠板边' })[String(k).split(':')[0]] || ''; }
  return { plc, cache, warnings, issues, notes, issue, finish, reserved, channels, K, MACRO, EDGE, illegal, nearestLegal, edgePose, keepouts: kos, place: commit, stats: STAT,
    at: guard('at', at), edge: guard('edge', edge), edgeArray: guard('edgeArray', edgeArray), near: guard('near', (ref, spec) => near(ref, spec)), under: guard('under', under), chain: guard('chain', chain), row: guard('row', row),
    centerOn: guard('centerOn', centerOn), holes: guard('holes', holes), floorplan: guard('floorplan', floorplan), rest: guard('rest', rest), plan: () => PLAN, module: guard('module', module), instance: guard('instance', instance), reserve: guard('reserve', reserve), channel: guard('channel', channel) };
}
module.exports = { create };
