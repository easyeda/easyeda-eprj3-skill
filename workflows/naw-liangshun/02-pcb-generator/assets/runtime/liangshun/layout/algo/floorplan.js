/**
 * floorplan.js — 功能簇划分 + 板面分配（内核）
 *
 * 解决的问题：贪心 near 只看“离目标脚最近”，不看板面。代理手定几个锚点后，其余器件全部贴着这几个锚点堆，
 *            结果是一片挤、一片空（心电板空置率高、NAS 板小件围着 SoC 堆）。成因是流程里缺“先分地、再摆件”这一步。
 * 做法：
 *   1. 功能簇：每个枢纽器件（≥5 脚的 IC/连接器、宏器件、板边件）一个簇；小件按信号网络归到联系最强的枢纽，
 *      只接电源/地的件（去耦、储能）按“原理图位置 + 电源脚数配额”分给同电源轨上的枢纽，并指定服务哪只电源脚。
 *   2. 面积需求：簇内器件本体面积 × 装填系数（顶/底层分别算，取大者）。
 *   3. 期望位置：已放的枢纽取实际位置；未放的按簇间信号连接做加权质心迭代（只用来排序）。
 *   4. 板面分配：对“空闲板面”（扣掉已放器件、禁区、孔位）做面积比例的递归二分——每个簇得到一块与其面积需求成比例的区域，
 *      整块板的空闲面积全部分完，不会留下没人用的一片。
 * 输入：env = { plc, cache, MACRO, EDGE, HOLES, K, keepouts() }（摆放引擎的内部状态）
 * 输出：{ clusters: {hub: {members, decaps, demand, region, pos, placed}}, of: {ref: hub}, decap: {cap: {hub, pin, pad, net}}, order: [hub…], util: {top, bottom} }
 * 假设：电源/地网络由 board_spec.net_classes 给出；原理图位置来自 work/sch.json（没有时退化为纯网表）。
 */
'use strict';
const G = require('../core/geom'); const SP = require('../core/spec'); const ctx = require('../core/ctx');
const area = b => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const CELL = 50, PACK = 2.2, HUB_RING = 30, HUB_PADS = 9, HUB_AREA = 90000;

function clusters(env) {
  const M = G.model, sch = (ctx.sch() || {}).comp || {}, holes = env.HOLES.refs;
  const isHub = c => !holes.has(c.ref) && (c.pads.length >= HUB_PADS || env.EDGE.has(c.ref) || !!env.plc[c.ref] && c.pads.length >= 3 || c.body && area(c.body) >= HUB_AREA);
  const owners = M.comps.filter(c => !holes.has(c.ref) && c.pads.length >= 3).map(c => c.ref);
  const hubs = M.comps.filter(isHub).map(c => c.ref), hubSet = new Set(hubs), C = Object.fromEntries(M.comps.map(c => [c.ref, c]));
  const cls = n => SP.netClass(n), size = n => (M.nets[n] || []).length;
  const sig = n => n && cls(n) !== 'ground' && cls(n) !== 'power' && size(n) >= 2 && size(n) <= 12;
  const onNet = {}; for (const c of M.comps) for (const p of c.pads) if (p.net) (onNet[p.net] = onNet[p.net] || new Set()).add(c.ref);
  const of = {}; for (const h of hubs) of[h] = h;
  const rest = M.comps.filter(c => !hubSet.has(c.ref) && !holes.has(c.ref));
  const schRank = (ref, hub) => { const s = sch[ref]; if (!s) return 50; const i = (s.nearestIC || []).findIndex(v => v[0] === hub); if (i >= 0) return i; const h = sch[hub]; return h && h.page === s.page ? (h.frame === s.frame ? 5 : 10) : 50; };
  // 1) 去耦/储能：只接电源与地的两端件 → 按电源轨分给枢纽的电源脚
  const decap = {}, byNet = {};
  // 去耦的定义是“一端电源轨、另一端地”。两端都在电源轨上的两端件（磁珠/电感/0Ω/保险丝）是串在两条轨之间的通路件，
  // 不服务某只电源脚：当成去耦会被贴到其中一条轨的某只引脚旁，另一条轨被甩远（ADC 板 L9：D1V8↔O1V8 被写成“去耦 → U14.1”）。
  // 它们留给后面的网表归簇与自动目标（两只脚各自贴向所在电源轨最近的 IC 焊盘）。
  for (const c of rest) { if (c.pads.length > 2) continue; const nets = [...new Set(c.pads.map(p => p.net).filter(Boolean))]; const pw = nets.filter(n => cls(n) === 'power'); if (pw.length !== 1 || !nets.some(n => cls(n) === 'ground') || nets.some(n => cls(n) !== 'power' && cls(n) !== 'ground')) continue; (byNet[pw[0]] = byNet[pw[0]] || []).push(c.ref); }
  for (const net of Object.keys(byNet).sort()) {
    const pins = {}; for (const h of owners) { const ps = C[h].pads.filter(p => p.net === net); if (ps.length) pins[h] = ps; }
    const hs = Object.keys(pins); if (!hs.length) continue;
    const caps = byNet[net], total = hs.reduce((s, h) => s + pins[h].length, 0), quota = {}; for (const h of hs) quota[h] = Math.max(1, Math.round(caps.length * pins[h].length / total));
    // 归属排序：原理图就近 → 枢纽（IC/连接器）优先 → 该电源轨上的引脚数多的优先 → 位号。
    // 只按原理图分组 + 位号排时，同组的 4 脚滤波器/电感会排在 IC 前面把去耦抢走（OUT 轨 2 只电容全被 L5/L6 领走，U8 的输出脚没有电容）。
    const pick = {}; const best = cap => hs.slice().sort((a, b) => schRank(cap, a) - schRank(cap, b) || (hubSet.has(b) ? 1 : 0) - (hubSet.has(a) ? 1 : 0) || pins[b].length - pins[a].length || a.localeCompare(b));
    for (const cap of caps.slice().sort((a, b) => schRank(a, best(a)[0]) - schRank(b, best(b)[0]) || a.localeCompare(b, 'en', { numeric: true }))) {
      const ord = best(cap); const h = ord.find(x => quota[x] > 0) || ord[0]; quota[h]--; (pick[h] = pick[h] || []).push(cap);
    }
    for (const h of Object.keys(pick)) {   // 同一枢纽的多只电容：沿电源脚的环绕顺序均匀分开，不扎在同一只脚上
      const b = C[h].body, cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2; const ps = pins[h].slice().sort((p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx));
      pick[h].forEach((cap, k) => { const pin = ps[Math.floor(k * ps.length / pick[h].length)]; decap[cap] = { hub: h, pin: pin.num, pad: C[cap].pads.find(p => p.net === net).num, net }; });
    }
  }
  // 2) 信号联系：归到联系最强的簇（隔一个小件的链路逐轮传递）
  let prog = true;
  while (prog) { prog = false; for (const c of rest) { if (of[c.ref]) continue; const sc = {}; for (const p of c.pads) if (sig(p.net)) for (const r of onNet[p.net]) { if (r === c.ref || !of[r]) continue; sc[of[r]] = (sc[of[r]] || 0) + (hubSet.has(r) ? 1 : 0.5) / (size(p.net) - 1); }
    const b = Object.keys(sc).sort((x, y) => sc[y] - sc[x] || schRank(c.ref, x) - schRank(c.ref, y) || x.localeCompare(y))[0]; if (b) { of[c.ref] = b; prog = true; } } }
  // 3) 兜底：原理图上最近的枢纽 → 同电源轨上的枢纽 → 第一个枢纽
  //    没有信号连接可依、但写了 near_rules 的件跟规则伙伴所在的簇（上限最小的那条）：规则件在簇内最先摆，
  //    归到别的簇会排到伙伴周围被占满之后才摆（ZYNQ7020 板 R83：USB_5V↔+5V 串联电阻，规则要求贴 USB1，却按原理图归到 U9 簇）
  { const partner = {}; for (const [a, b, lim] of SP.nearRules()) { const ra = a.split('.')[0], rb = b.split('.')[0]; (partner[ra] = partner[ra] || []).push([rb, lim]); (partner[rb] = partner[rb] || []).push([ra, lim]); }
    for (const c of rest) { if (of[c.ref] || !partner[c.ref]) continue; const p = partner[c.ref].filter(v => of[v[0]]).sort((x, y) => x[1] - y[1] || x[0].localeCompare(y[0]))[0]; if (p) of[c.ref] = of[p[0]]; } }
  //    串在两条电源轨之间的两端件只在“这两条轨上有器件的簇”里选：原理图就近优先，其次轨上引脚多的（源/负载），不落到与两条轨都无关的簇
  for (const c of rest) { if (of[c.ref] || c.pads.length !== 2) continue; const nets = [...new Set(c.pads.map(p => p.net).filter(Boolean))]; if (nets.length !== 2 || !nets.every(n => cls(n) === 'power')) continue;
    const cnt = {}; for (const n of nets) for (const r of onNet[n] || []) { if (r === c.ref || !of[r]) continue; cnt[of[r]] = (cnt[of[r]] || 0) + C[r].pads.filter(p => p.net === n).length; }
    const b = Object.keys(cnt).sort((x, y) => schRank(c.ref, x) - schRank(c.ref, y) || cnt[y] - cnt[x] || x.localeCompare(y))[0]; if (b) of[c.ref] = b; }
  for (const c of rest) { if (of[c.ref]) continue; const s = hubs.slice().sort((a, b) => schRank(c.ref, a) - schRank(c.ref, b) || a.localeCompare(b))[0]; const nets = new Set(c.pads.map(p => p.net).filter(n => n && cls(n) !== 'ground')); const pwr = hubs.find(h => C[h].pads.some(p => nets.has(p.net))); of[c.ref] = (s && schRank(c.ref, s) < 50 ? s : pwr || s) || hubs[0]; }
  for (const cap of Object.keys(decap)) of[cap] = of[decap[cap].hub] || of[cap];   // 去耦随主人所在的簇
  if (!hubs.length) throw new Error('floorplan: 没有枢纽器件（≥' + HUB_PADS + ' 脚的 IC/连接器、宏器件、板边件）');
  const cl = {}; for (const h of hubs) cl[h] = { hub: h, members: [], decaps: [], top: 0, bottom: 0 };
  for (const c of M.comps) { const h = of[c.ref]; if (!h || !cl[h] || !c.body) continue; const a = c.ref === h ? area(G.grow(c.body, HUB_RING)) : area(c.body) * PACK; cl[h][c.layer === 2 ? 'bottom' : 'top'] += a; if (c.ref !== h) { cl[h].members.push(c.ref); if (decap[c.ref]) cl[h].decaps.push(c.ref); } }
  for (const h of hubs) { cl[h].layer = C[h].layer === 2 ? 2 : 1; cl[h].demand = Math.max(cl[h].layer === 2 ? cl[h].bottom : cl[h].top, 0.35 * (cl[h].layer === 2 ? cl[h].top : cl[h].bottom), 1); }
  // 簇环宽：把本层的簇面积（枢纽 + 簇内小件 × 装填系数）摊成围绕枢纽本体的一圈，圈宽 r 满足 (w+2r)(h+2r) = 面积。
  // 两个枢纽的本体间距 ≥ 两者环宽之和时，各自的卫星件都放得下——枢纽被信号连接拉近时用它决定“近到多少为止”。
  for (const h of hubs) { const b = C[h].body; if (!b) { cl[h].ring = 0; continue; } const w = b[2] - b[0], hh = b[3] - b[1], side = Math.max(cl[h].layer === 2 ? cl[h].bottom : cl[h].top, w * hh); cl[h].ring = Math.round((-(w + hh) + Math.sqrt((w - hh) * (w - hh) + 4 * side)) / 4); }
  return { cl, of, decap, hubs, onNet, sig, cls, size };
}

/** 空闲板面栅格（顶层为主；通孔件、禁区、孔位两面都占）+ 前缀和 */
function freeGrid(env, layer) {
  const BB = G.BB, nx = Math.max(1, Math.ceil((BB[2] - BB[0]) / CELL)), ny = Math.max(1, Math.ceil((BB[3] - BB[1]) / CELL));
  const obs = []; for (const r of Object.keys(env.plc)) { const c = env.cache[r]; if (c.layer !== layer && !c.pads.some(p => p.layer === 12)) continue; obs.push(env.HOLES.refs.has(r) ? G.grow(c.body, Math.max(0, env.HOLES.r - (c.body[2] - c.body[0]) / 2)) : G.grow(c.body, 15)); }
  for (const k of env.keepouts()) if (k.layer === 0 || k.layer === layer) obs.push(k.box);
  for (const f of G.fixedBoxes()) if (f.kind === 'PAD') obs.push(G.grow(f.box, env.K.FIXPAD_GROW));
  const pre = []; for (let j = 0; j <= ny; j++) pre.push(new Int32Array(nx + 1));
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const x = BB[0] + (i + 0.5) * CELL, y = BB[1] + (j + 0.5) * CELL; let f = G.inside(x, y) && G.edgeDist(x, y) >= env.K.EDGE_MIN; if (f) for (const b of obs) if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]) { f = false; break; } pre[j + 1][i + 1] = (f ? 1 : 0) + pre[j][i + 1] + pre[j + 1][i] - pre[j][i]; }
  const count = (i0, j0, i1, j1) => pre[j1][i1] - pre[j0][i1] - pre[j1][i0] + pre[j0][i0];
  const isFree = (i, j) => count(i, j, i + 1, j + 1) === 1;
  return { nx, ny, count, isFree, box: (i0, j0, i1, j1) => [BB[0] + i0 * CELL, BB[1] + j0 * CELL, Math.min(BB[2], BB[0] + i1 * CELL), Math.min(BB[3], BB[1] + j1 * CELL)] };
}

function plan(env) {
  const K = clusters(env), BB = G.BB, ctr = [(BB[0] + BB[2]) / 2, (BB[1] + BB[3]) / 2], list = K.hubs.map(h => K.cl[h]);
  // 期望位置：已放 = 实际；未放 = 簇间信号连接的加权质心（Jacobi 迭代，只用于排序）
  const W = {}; const link = (a, b, w) => { if (a === b) return; (W[a] = W[a] || {})[b] = (W[a][b] || 0) + w; (W[b] = W[b] || {})[a] = (W[b][a] || 0) + w; };
  for (const n of Object.keys(K.onNet)) { const pw = K.cls(n) === 'power'; if (!K.sig(n) && !(pw && K.size(n) <= 40)) continue; const cs = [...new Set([...K.onNet[n]].map(r => K.of[r]).filter(Boolean))]; if (cs.length < 2) continue; const w = (pw ? 0.15 : 1) / (cs.length - 1); for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) link(cs[i], cs[j], w); }
  const posOf = h => { const b = env.cache[h].body; return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; };
  for (const c of list) { c.placed = !!env.plc[c.hub]; c.pos = c.placed ? posOf(c.hub) : ctr.slice(); }
  // 面积比例递归二分；每一层在当前矩形内按连接关系重解沿切分轴的一维位置（矩形外的簇/已放枢纽作固定端子，坐标夹到矩形边上）
  const grids = { 1: freeGrid(env, 1), 2: freeGrid(env, 2) }, mil = (F, i, ax) => BB[ax] + i * CELL;
  for (const layer of [1, 2]) {
    const F = grids[layer], mine = list.filter(c => c.layer === layer); if (!mine.length) continue;
    (function split(i0, j0, i1, j1, L) {
      for (const c of L) if (!c.placed) c.pos = [(mil(F, i0, 0) + mil(F, i1, 0)) / 2, (mil(F, j0, 1) + mil(F, j1, 1)) / 2];
      if (L.length === 1 || i1 - i0 < 2 && j1 - j0 < 2) { for (const c of L) c.cells = [i0, j0, i1, j1]; return; }
      const horiz = (i1 - i0) >= (j1 - j0) && i1 - i0 >= 2 || j1 - j0 < 2, ax = horiz ? 0 : 1, lo = mil(F, horiz ? i0 : j0, ax), hi = mil(F, horiz ? i1 : j1, ax), inL = new Set(L.map(c => c.hub));
      const x = {}; for (const c of L) x[c.hub] = c.placed ? Math.max(lo, Math.min(hi, c.pos[ax])) : (lo + hi) / 2;
      for (let it = 0; it < 40; it++) { const nx = {}; for (const c of L) { if (c.placed) continue; let s = 0, sw = 0; for (const [o, w] of Object.entries(W[c.hub] || {})) { const v = inL.has(o) ? x[o] : Math.max(lo, Math.min(hi, K.cl[o].pos[ax])); s += v * w; sw += w; } nx[c.hub] = sw ? s / sw : x[c.hub]; } Object.assign(x, nx); }
      L = L.slice().sort((p, q) => x[p.hub] - x[q.hub] || p.hub.localeCompare(q.hub));
      const tot = L.reduce((s, c) => s + c.demand, 0); let cum = 0, bestK = 1, bd = Infinity, bc = L[0].demand;
      for (let k = 1; k < L.length; k++) { cum += L[k - 1].demand; const d = Math.abs(cum - tot / 2); if (d < bd) { bd = d; bestK = k; bc = cum; } }
      const want = F.count(i0, j0, i1, j1) * bc / tot; let cut = (horiz ? i0 : j0) + 1, be = Infinity;
      for (let c = (horiz ? i0 : j0) + 1; c < (horiz ? i1 : j1); c++) { const got = horiz ? F.count(i0, j0, c, j1) : F.count(i0, j0, i1, c); const e = Math.abs(got - want); if (e < be) { be = e; cut = c; } }
      if (horiz) { split(i0, j0, cut, j1, L.slice(0, bestK)); split(cut, j0, i1, j1, L.slice(bestK)); } else { split(i0, j0, i1, cut, L.slice(0, bestK)); split(i0, cut, i1, j1, L.slice(bestK)); }
    })(0, 0, F.nx, F.ny, mine);
  }
  const F = grids[1];
  for (const c of list) { const [i0, j0, i1, j1] = c.cells; c.region = F.box(i0, j0, i1, j1).map(Math.round); let sx = 0, sy = 0, n = 0; const Fl = grids[c.layer]; for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) if (Fl.isFree(i, j)) { sx += i + 0.5; sy += j + 0.5; n++; } c.free = n * CELL * CELL; c.center = n ? [Math.round(BB[0] + sx / n * CELL), Math.round(BB[1] + sy / n * CELL)] : [(c.region[0] + c.region[2]) / 2, (c.region[1] + c.region[3]) / 2]; delete c.cells; }
  const bodyA = r => { const b = G.comp(r).body; return b ? area(b) : 0; };
  const order = list.slice().sort((a, b) => bodyA(b.hub) - bodyA(a.hub) || a.hub.localeCompare(b.hub)).map(c => c.hub);
  const boardA = F.count(0, 0, F.nx, F.ny) * CELL * CELL || 1, sum = L => G.model.comps.filter(c => c.layer === L && c.body && !env.HOLES.refs.has(c.ref)).reduce((s, c) => s + area(c.body), 0);
  return { clusters: K.cl, of: K.of, decap: K.decap, order, util: { top: +(sum(1) / boardA).toFixed(3), bottom: +(sum(2) / boardA).toFixed(3) } };
}
module.exports = { plan, clusters };
