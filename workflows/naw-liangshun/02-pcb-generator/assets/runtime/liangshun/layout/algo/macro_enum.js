/**
 * macro_enum.js — 宏布局穷举（内核，声明式配置驱动）
 *
 * 解决的问题：几个大器件的位置/朝向、一排板边连接器的顺序/间距互相牵制，"谁放哪" 不能凭感觉。
 * 做法：枚举 { 可变器件的候选位姿 } × { 板边阵列的起点/间距/排列 }，过滤硬约束，按 Σ权重×引脚对曼哈顿距离 + 交叉惩罚 打分，
 *       按 "类别"（角度+顺序）分组输出每类最优与全局前 N。
 * 配置（写在 <run>/macro.config.js，导出 (L) => cfg；L 是已放好锚点的引擎，锚点即固定件）：
 *   vary:   { REF: { region:[x0,y0,x1,y1], grid:20, angles:[0,90,180,270], poses:[[x,y,a],…], opts:{…传给 L.illegal} } }
 *   arrays: [{ name, refs:[…板边件], start:[from,to,step], pitch:[from,to,step], permute:true }]
 *   hard:   [{ a, b, min }]           本体间距下限（a/b 为位号或 '@阵列名'）。可变件之间默认 >= MACRO_GAP（同层）
 *   score:  [{ label, a, b, w, nets:'正则', via2pin:true }]   a↔b 之间同网络引脚对；via2pin 允许中间隔一个 2 脚器件（如 AC 电容）
 *   crossing: { around: REF, array: 名, w }   阵列从左到右的顺序与其引脚组绕 REF 的角度顺序相反时，每处罚 w
 *   classify: (combo) => 字符串     可选
 * 评分盲区：只量端点距离，看不出绕行/穿越——必须对前两名各看一次飞线图（cli macro 会自动出图）。
 */
'use strict';
const G = require('../core/geom'); const SP = require('../core/spec');

function pinPairs(a, b, re, via) {
  const ca = G.comp(a), cb = G.comp(b), out = []; const rx = re ? new RegExp(re) : null;
  const ok = n => n && !['ground', 'power'].includes(SP.netClass(n)) && (G.model.nets[n] || []).length <= 8 && (!rx || rx.test(n));
  ca.pads.forEach((p, i) => cb.pads.forEach((q, j) => { if (p.net && p.net === q.net && ok(p.net)) out.push([i, j]); }));
  if (via) for (const c of G.model.comps) { if (c.pads.length !== 2 || c.ref === a || c.ref === b) continue; const [n1, n2] = [c.pads[0].net, c.pads[1].net];
    for (const [x, y] of [[n1, n2], [n2, n1]]) { if (!ok(x) || !ok(y)) continue; ca.pads.forEach((p, i) => { if (p.net === x) cb.pads.forEach((q, j) => { if (q.net === y) out.push([i, j]); }); }); } }
  return out;
}
const rng = r => { if (!Array.isArray(r)) return [r]; const o = []; for (let v = r[0]; v <= r[1] + 1e-9; v += r[2]) o.push(+v.toFixed(3)); return o; };
function perms(a) { if (a.length <= 1) return [a]; const o = []; a.forEach((x, i) => perms(a.filter((_, j) => j !== i)).forEach(p => o.push([x].concat(p)))); return o; }

function run(L, cfg, override) {
  override = override || {}; const K = L.K; const t0 = Date.now();
  const W = s => (override.weights && override.weights[s.label] !== undefined) ? override.weights[s.label] : s.w;
  const XW = override.crossing !== undefined ? override.crossing : (cfg.crossing ? cfg.crossing.w : 0);
  const V = Object.keys(cfg.vary || {}), arrays = cfg.arrays || [];
  const arrOf = {}; for (const A of arrays) for (const r of A.refs) arrOf[r] = A.name;
  const expand = x => Array.isArray(x) ? x.flatMap(expand) : x.startsWith('@') ? arrays.find(A => A.name === x.slice(1)).refs : [x];
  // 候选（网格从区域起点起算：区域以板中心对称时能取到中心；按绝对 g 倍数起算会取不到——Z1 第二版因此 0 个合法组合）
  const cand = {};
  for (const r of V) {
    const c = cfg.vary[r]; let poses = c.poses || [];
    if (!c.poses) { const g = c.grid || 20, reg = c.region || G.BB; for (const a of c.angles || [0, 90, 180, 270]) for (let x = reg[0]; x <= reg[2] + 1e-9; x += g) for (let y = reg[1]; y <= reg[3] + 1e-9; y += g) poses.push([+x.toFixed(3), +y.toFixed(3), a]); }
    cand[r] = poses.map(([x, y, a]) => ({ x, y, a })).filter(P => !L.illegal(r, P, Object.assign({ gapMacro: K.MACRO_GAP }, c.opts || {}))).map(P => ({ P, body: G.bodyW(r, P), pads: G.padsW(r, P), layer: G.LAYER[r] }));
    if (!cand[r].length) throw new Error('macro: ' + r + ' 没有合法候选（区域/角度/已放锚点冲突）');
  }
  // 阵列槽位
  const slotsOf = {};
  for (const A of arrays) {
    const S = []; for (const st of rng(A.start)) for (const pi of rng(A.pitch)) S.push(A.refs.map((_, k) => +(st + k * pi).toFixed(3)));
    const memo = {}; const pose = (r, s) => { const k = r + '@' + s; if (!(k in memo)) { const P = L.edgePose(r, s); memo[k] = L.illegal(r, P, { gapMacro: K.MACRO_GAP }) ? null : { P, body: G.bodyW(r, P), pads: G.padsW(r, P), layer: G.LAYER[r] }; } return memo[k]; };
    slotsOf[A.name] = { S, pose, P: A.permute ? perms(A.refs) : [A.refs] };
  }
  // 评分项展开为 (refA, refB, pairs, w, label)
  const terms = []; for (const s of cfg.score || []) for (const a of expand(s.a)) for (const b of expand(s.b)) { const pp = pinPairs(a, b, s.nets, s.via2pin); if (pp.length) terms.push({ a, b, pp, w: W(s), label: s.label || (s.a + '-' + s.b) }); }
  const hard = (cfg.hard || []).flatMap(h => expand(h.a).flatMap(a => expand(h.b).map(b => ({ a, b, min: h.min }))));
  let total = 1; for (const r of V) total *= cand[r].length; for (const A of arrays) total *= slotsOf[A.name].S.length * slotsOf[A.name].P.length;
  if (total > 4e7) throw new Error('macro: 组合数 ' + total.toExponential(2) + ' 过大，加大 grid 或缩小 region/范围');
  const fixedPose = r => { const p = L.plc[r]; return p ? { P: p, body: L.cache[r].body, pads: L.cache[r].pads, layer: G.LAYER[r] } : null; };
  const dist = (A, B, pp) => { let s = 0; for (const [i, j] of pp) s += Math.abs(A.pads[i].x - B.pads[j].x) + Math.abs(A.pads[i].y - B.pads[j].y); return s; };
  const best = {}, top = []; let nEval = 0, nLegal = 0; const keep = cfg.top || 10;
  const cur = {};
  const getPose = r => cur[r] || fixedPose(r);
  const gapOK = (x, y) => { if (x.layer !== y.layer) return true; return G.gap(x.body, y.body) >= K.MACRO_GAP; };
  function hardOK(r) { for (const h of hard) { if (h.a !== r && h.b !== r) continue; const o = h.a === r ? h.b : h.a; const q = getPose(o); if (q && G.gap(cur[r].body, q.body) < h.min) return false; } return true; }
  function scoreParts() { const parts = {}; let s = 0; for (const t of terms) { const A = getPose(t.a), B = getPose(t.b); if (!A || !B) continue; const d = t.w * dist(A, B, t.pp); parts[t.label] = (parts[t.label] || 0) + d; s += d; } return { s, parts }; }
  function crossings() {
    if (!cfg.crossing || !XW) return 0; const A = arrays.find(x => x.name === cfg.crossing.array); const R = getPose(cfg.crossing.around); if (!A || !R) return 0;
    const e = SP.edgeParts().get(A.refs[0]).edge; const cx = R.P.x, cy = R.P.y;
    const ang = r => { const t = terms.filter(t => (t.a === cfg.crossing.around && t.b === r) || (t.b === cfg.crossing.around && t.a === r)); let sx = 0, sy = 0, n = 0; for (const x of t) for (const [i, j] of x.pp) { const p = x.a === cfg.crossing.around ? R.pads[i] : R.pads[j]; sx += p.x; sy += p.y; n++; } if (!n) return 0; const dx = sx / n - cx, dy = sy / n - cy; return { bottom: Math.atan2(dx, -dy), top: Math.atan2(dx, dy), left: Math.atan2(dy, -dx), right: Math.atan2(dy, dx) }[e]; };
    const ord = A.refs.slice().sort((p, q) => { const a = getPose(p), b = getPose(q); return (e === 'left' || e === 'right') ? a.P.y - b.P.y : a.P.x - b.P.x; });
    let c = 0; for (let k = 0; k + 1 < ord.length; k++) if (ang(ord[k]) > ang(ord[k + 1]) + 1e-6) c++; return c;
  }
  function record() {
    nLegal++; const { s, parts } = scoreParts(); const cr = crossings(); const tot = s + XW * cr;
    const combo = {}; for (const r of V) combo[r] = [cur[r].P.x, cur[r].P.y, cur[r].P.a]; for (const A of arrays) combo['@' + A.name] = A.refs.slice().sort((p, q) => { const a = cur[p].P, b = cur[q].P; return (a.x - b.x) || (a.y - b.y); }).map(r => r + ':' + [cur[r].P.x, cur[r].P.y].map(v => Math.round(v)).join(','));
    const cls = cfg.classify ? cfg.classify(combo) : V.map(r => r + '@' + cur[r].P.a).concat(arrays.map(A => combo['@' + A.name].map(x => x.split(':')[0]).join('-'))).join(' | ');
    const rec = { total: Math.round(tot), cross: cr, cls, combo, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v)])) };
    if (!best[cls] || tot < best[cls].total) best[cls] = rec;
    if (top.length < keep || tot < top[top.length - 1].total) { top.push(rec); top.sort((p, q) => p.total - q.total); if (top.length > keep) top.pop(); }
  }
  function arraysRec(k) {
    if (k === arrays.length) { record(); return; }
    const A = arrays[k], so = slotsOf[A.name];
    for (const slot of so.S) for (const pm of so.P) {
      nEval++; let ok = true; const placed = [];
      for (let i = 0; i < pm.length && ok; i++) { const q = so.pose(pm[i], slot[i]); if (!q) { ok = false; break; } for (const r of Object.keys(cur)) if (!gapOK(q, cur[r])) { ok = false; break; } if (!ok) break; cur[pm[i]] = q; placed.push(pm[i]); if (!hardOK(pm[i])) ok = false; }
      if (ok) arraysRec(k + 1);
      for (const r of pm) delete cur[r];
    }
  }
  function varyRec(k) {
    if (k === V.length) { if (arrays.length) arraysRec(0); else { nEval++; record(); } return; }
    const r = V[k];
    for (const c of cand[r]) { let ok = true; for (const q of V.slice(0, k)) if (!gapOK(c, cur[q])) { ok = false; break; } if (!ok) continue; cur[r] = c; if (hardOK(r)) varyRec(k + 1); delete cur[r]; }
  }
  varyRec(0);
  const rows = Object.values(best).sort((a, b) => a.total - b.total);
  return { counts: Object.assign({ evaluated: nEval, legal: nLegal, ms: Date.now() - t0 }, Object.fromEntries(V.map(r => ['cand_' + r, cand[r].length])), Object.fromEntries(arrays.map(A => ['slots_' + A.name, slotsOf[A.name].S.length * slotsOf[A.name].P.length]))), bestPerClass: rows, top, terms: terms.map(t => ({ label: t.label, a: t.a, b: t.b, pairs: t.pp.length, w: t.w })) };
}
module.exports = { run, pinPairs };
