/**
 * spec.js — 板规格 board_spec.json 的读取、默认值、展开与校验（内核）。
 * 字段说明见 references/board-spec-schema.md。所有 "随板而变" 的东西都在这里，脚本里不写死。
 */
'use strict';
const ctx = require('./ctx');
const G = require('./geom');
// TH_SMD_GAP：贴片焊盘（任一面）到其它器件通孔焊盘的最小距离——通孔焊接面要留烙铁/波峰余量（Z1 评估：底层电容距排针/定位孔焊盘 10 mil 被放过）
// FANOUT：细间距 IC 引脚排外侧同层禁放小件的深度（Z1 评估：顶层去耦距引脚尖 24.8 mil 挡住出线）
// DECAP_WARN：IC 电源脚到最近去耦电容的焊盘边距告警值；FAR_NET：小件网络 MST 离群告警值；ROW_GAP_WARN：row 行内间隙告警；PLUG_MARGIN：同边板边件之间留给插头外壳的余量
const DEF_CLEAR = { BODY_MIN: 8, MACRO_GAP: 20, PAD_MIN: 10, EDGE_MIN: 20, EDGE_PAD: 12, FIXPAD_GROW: 20, LABEL_GROW: 8, FAR_WARN: 450, TH_SMD_GAP: 25, FANOUT: 50, DECAP_WARN: 120, FAR_NET: 900, ROW_GAP_WARN: 30, PLUG_MARGIN: 60, LABEL_BODY: 0, AT_SNAP: 60, SUGGEST_R: 250 };   // LABEL_BODY=1：丝印连本体也不许压（旧口径）
function get() { return ctx.spec(); }
/** 定位孔：{refs, keepout_diameter(mil，默认 315 = 8 mm，覆盖 M3 垫片/铜柱), why}——两面圆形禁布；板边余量按圆算 */
function holes() { const h = get().mounting_holes; return h ? { refs: new Set(h.refs || []), r: (h.keepout_diameter || 315) / 2 } : { refs: new Set(), r: 0 }; }
function clearance() { return Object.assign({}, DEF_CLEAR, get().clearance || {}); }
function macros() { return new Set(get().macros || []); }
function edgeParts() { const m = new Map(); for (const e of get().edge_parts || []) m.set(e.ref, e); return m; }
function insideOk() { return get().inside_ok || {}; }
function allowCover() { return get().allow_cover || []; }
/** 底面策略：{enabled, decaps, min_hub_pins, forbid[]}。缺省关闭——不翻面是默认行为；只有板级明确启用时，去耦才会翻到枢纽另一面。 */
function bottomSide() { const b = get().bottom_side; if (!b || !b.enabled) return null; return Object.assign({ decaps: true, min_hub_pins: 20, forbid: [] }, b); }
/** 网络分类：返回 'ground'|'power'|'hs'|'clock'|'switch'|'analog'|'low' */
let _cls = null;
function netClass(net) {
  if (!_cls) { _cls = {}; const nc = get().net_classes || {}; for (const k of Object.keys(nc)) _cls[k] = (nc[k] || []).map(s => new RegExp(s)); }
  if (!net) return 'none';
  for (const k of ['ground', 'power', 'hs', 'clock', 'switch', 'analog']) if ((_cls[k] || []).some(r => r.test(net))) return k;
  if (!_cls.ground && /^(A|D|P)?GND\d*$/i.test(net)) return 'ground';
  return 'low';
}
/** 差分对：spec.diff_pairs 显式给出，或 'auto' 按后缀配对（+/-, P/N, DP/DM, _A/_B） */
function diffPairs() {
  const s = get().diff_pairs; const nets = Object.keys(G.model.nets);
  if (Array.isArray(s)) return s;
  if (s !== 'auto') return [];
  const out = []; const set = new Set(nets);
  const rules = [[/\+$/, '-'], [/_P$/, '_N'], [/P$/, 'N'], [/DP$/, 'DM'], [/_DP$/, '_DM'], [/A$/, 'B']];
  for (const n of nets) for (const [re, rep] of rules) if (re.test(n)) { const m = n.replace(re, rep === '-' ? '-' : rep); if (m !== n && set.has(m) && !out.some(p => p.includes(n))) out.push([n, m]); }
  // 带编号的 P/N 后缀（如 GPIO_112_3P / GPIO_111_3N）：按 '_<编号>P/N' 配对，前缀可以不同（Z1 评估指出漏报）
  const byKey = {}; for (const n of nets) { const mm = n.match(/_(\d+)([PN])$/); if (mm) (byKey[mm[1]] = byKey[mm[1]] || {})[mm[2]] = n; }
  for (const k of Object.keys(byKey)) if (byKey[k].P && byKey[k].N && !out.some(p => p.includes(byKey[k].P))) out.push([byKey[k].P, byKey[k].N]);
  return out;
}
/** 禁区：静态框，或相对某器件的本地框（随该器件位姿变换）。返回已可解析的禁区（依赖器件已放好） */
function keepouts(plc) {
  const out = [];
  for (const k of get().keepouts || []) {
    let box = k.box;
    if (k.of) { if (!plc[k.of]) continue; const loc = k.local || (k.use === 'doc' ? G.comp(k.of).docBox : G.comp(k.of).body); if (!loc) throw new Error('keepout ' + k.name + ': ' + k.of + ' 没有 ' + (k.use || 'body') + ' 框'); box = G.tbox(loc, plc[k.of], G.mir(k.of)); }
    if (k.grow) box = G.grow(box, k.grow);
    out.push({ name: k.name, box, layer: k.layer || 0, except: k.except || [], why: k.why, of: k.of });
  }
  return out;
}
/**
 * 电气邻近规则展开 → [[from, to, max, what]]（两端都是 '位号.焊盘号'）。
 * 写法：['C8.2','U1.4',100,'说明'] 或只写位号 ['C8','U1',100,'说明']——只写位号的一端由引擎按两器件的共用网络（不含地）确定焊盘，
 *   不必查焊盘号；共用多个网络（晶振两脚）则每个网络各一条。某一端在该网络上有多个焊盘号（IC 的多个 VDD 脚）时必须写明焊盘，报错里会列出候选。
 * 也支持模板 {template:[a,b,max,what], vars:[{..}]}。
 */
/** 焊盘号匹配：spec 可以是 '3' 或焊盘组 '1|2'（同网络的等效焊盘，任一即可） */
function padIs(spec, num) { return spec === num || (spec.indexOf('|') >= 0 && spec.split('|').includes(num)); }
let _nr = null, _nrOf = null, _nrErr = [];
function nearRules() {
  if (_nrOf === get() && _nr) return _nr;
  const raw = [], out = [], err = [];
  for (const r of get().near_rules || []) {
    if (Array.isArray(r)) { raw.push(r); continue; }
    if (r.template) for (const v of r.vars || []) raw.push(r.template.map(x => typeof x === 'string' ? x.replace(/\{(\w+)\}/g, (_, k) => v[k] !== undefined ? v[k] : '{' + k + '}') : x));
  }
  const C = ref => { try { return G.comp(ref); } catch (e) { return null; } };
  for (const r of raw) {
    const [a, b, lim, what] = r, [ra, na] = String(a).split('.'), [rb, nb] = String(b).split('.');
    if (na !== undefined && nb !== undefined) { out.push(r); continue; }
    const ca = C(ra), cb = C(rb); if (!ca || !cb) { out.push([ra + '.' + (na || '?'), rb + '.' + (nb || '?'), lim, what]); continue; }   // 位号不存在：交给 check() 报
    const netsA = new Set(ca.pads.filter(p => p.net && (na === undefined || p.num === na)).map(p => p.net)), shared = [...new Set(cb.pads.filter(p => p.net && (nb === undefined || p.num === nb) && netsA.has(p.net)).map(p => p.net))];
    const sig = shared.filter(n => netClass(n) !== 'ground');
    if (!sig.length) { err.push('near_rules ' + JSON.stringify([a, b]) + ': ' + ra + ' 与 ' + rb + (shared.length ? ' 只共用地网络' : ' 没有共用网络') + '，请写明焊盘（' + ra + ': ' + [...new Set(ca.pads.map(p => p.num + '=' + (p.net || '-')))].slice(0, 12).join(' ') + '）'); continue; }
    for (const n of sig) {
      const pa = na !== undefined ? [na] : [...new Set(ca.pads.filter(p => p.net === n).map(p => p.num))], pb = nb !== undefined ? [nb] : [...new Set(cb.pads.filter(p => p.net === n).map(p => p.num))];
      out.push([ra + '.' + pa.join('|'), rb + '.' + pb.join('|'), lim, sig.length > 1 ? (what || '') + '（' + n + '）' : what]);
    }
  }
  _nr = out; _nrOf = get(); _nrErr = err; return out;
}
/** 规格校验：字段、位号、网络是否存在；返回 {errors, warnings} */
function check() {
  const s = get(), M = G.model, refs = new Set(M.comps.map(c => c.ref)), E = [], W = [];
  const hasRef = (r, where) => { if (!refs.has(r)) E.push(where + ': 位号不存在 ' + r); };
  if (!s.target) E.push('target 缺失');
  if (!Array.isArray(s.forbid)) E.push('forbid 必须是数组（没有人工板时写 []）');
  if (!Array.isArray(s.macros) || !s.macros.length) E.push('macros 缺失或为空'); else s.macros.forEach(r => hasRef(r, 'macros'));
  for (const e of s.edge_parts || []) { hasRef(e.ref, 'edge_parts'); if (!G.EDGE_N[e.edge]) E.push('edge_parts ' + e.ref + ': edge 必须是 top/bottom/left/right'); if (!G.FACE_DIR[e.face]) E.push('edge_parts ' + e.ref + ': face 必须是 -Y/+Y/-X/+X'); if (!e.why) E.push('edge_parts ' + e.ref + ': 缺 why（朝向依据）'); }
  for (const k of s.keepouts || []) { if (!k.name) E.push('keepouts: 缺 name'); if (k.of) hasRef(k.of, 'keepouts ' + k.name); else if (!Array.isArray(k.box)) E.push('keepouts ' + k.name + ': 需要 box 或 of'); if (!k.why) W.push('keepouts ' + k.name + ': 建议写 why'); }
  for (const [a, b] of Object.entries(s.inside_ok || {})) { hasRef(a, 'inside_ok'); hasRef(b, 'inside_ok'); }
  if (s.bottom_side) { const b = s.bottom_side; if (!Array.isArray(b.forbid || [])) E.push('bottom_side.forbid 必须是数组'); else for (const r of b.forbid || []) hasRef(r, 'bottom_side.forbid'); if (b.min_hub_pins !== undefined && !(b.min_hub_pins >= 2)) E.push('bottom_side.min_hub_pins 必须是 >=2 的数字'); }
  nearRules(); for (const e of _nrErr) E.push(e);
  for (const r of nearRules()) { for (const t of r.slice(0, 2)) { const [ref, pad] = String(t).split('.'); if (!refs.has(ref)) E.push('near_rules: 位号不存在 ' + t); else if (!String(pad).split('|').every(n => G.comp(ref).pads.some(p => p.num === n))) E.push('near_rules: 焊盘不存在 ' + t); } if (typeof r[2] !== 'number') E.push('near_rules: 上限必须是数字 ' + JSON.stringify(r)); }
  for (const a of s.assembly_rules || []) { for (const r of a.refs || (a.ref ? [a.ref] : [])) hasRef(r, 'assembly_rules'); if (a.of) hasRef(a.of, 'assembly_rules'); }
  // 装配孔按封装几何识别：识别到的必须进 mounting_holes.refs；确实不是的写 not_mounting_holes: { 位号: 理由 }
  { const have = new Set((s.mounting_holes && s.mounting_holes.refs) || []), no = s.not_mounting_holes || {};
    const miss = G.mountingHoleCandidates().filter(h => !have.has(h.ref) && !no[h.ref]);
    if (miss.length) E.push('封装几何显示 ' + miss.map(h => h.ref).join(' ') + ' 是装配孔（' + miss[0].footprint + '：中心孔 ' + miss[0].hole + ' mil，无贴片焊盘），但没有写进 mounting_holes.refs。装配孔是机械基准：写进 refs 并在决策文件最先摆放；确认不是装配孔则写 not_mounting_holes: {"' + miss[0].ref + '": "理由"}');
    for (const r of Object.keys(s.body_from || {})) hasRef(r, 'body_from'); }
  const nc = s.net_classes || {}; for (const k of Object.keys(nc)) for (const re of nc[k]) { try { new RegExp(re); } catch (e) { E.push('net_classes.' + k + ': 正则无效 ' + re); } }
  if (!nc.power) W.push('net_classes.power 未填：电源网络将不参与分类');
  if (!Array.isArray(s.assumptions)) W.push('assumptions 为空：推断出来的字段必须登记假设');
  for (const a of s.assumptions || []) if (!a.text || !a.basis || !a.if_wrong) E.push('assumptions 每条需要 text/basis/if_wrong: ' + JSON.stringify(a).slice(0, 80));
  const cls = {}; for (const n of Object.keys(M.nets)) { const c = netClass(n); cls[c] = (cls[c] || 0) + 1; }
  return { errors: E, warnings: W, netClassCount: cls, diffPairs: diffPairs() };
}
function reset() { _cls = null; _nr = null; _nrOf = null; _nrErr = []; }
module.exports = { reset, get, holes, clearance, macros, edgeParts, insideOk, allowCover, bottomSide, netClass, diffPairs, keepouts, nearRules, padIs, check, DEF_CLEAR };
