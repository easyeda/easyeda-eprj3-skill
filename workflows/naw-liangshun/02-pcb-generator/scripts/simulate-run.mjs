#!/usr/bin/env node
/**
 * simulate-run.mjs —— 离线模拟跑（不启动嘉立创 EDA）。
 *
 * 定位：把六阶段工作流里【纯 Node 可跑】的部分真跑一遍，产出一份模拟报告。
 * 目的：在不动 EDA、不建工程的前提下，提前暴露输入契约、自动布局、连线计划、
 *       布线几何与本地 DRC 的问题。
 *
 * 明确边界（报告里逐条标注，绝不冒充真跑）：
 *   · 真实可跑：normalizeCircuit 自动布局、routePlan 连线计划、autoPlace 器件摆放、
 *     pcbRoute 迷宫布线、pcbLocalCheck 本地 DRC、rules 预检/判定。
 *   · 只能模拟：器件库搜索、EPRJ3 落盘、EDA 原生 autoLayout/autoRouting、
 *     原生 DRC、制造资料导出 —— 全部标 NOT_VERIFIED。
 *   · 焊盘几何来自通用封装模型（按位号类别 + 引脚数推导），不是器件库真值，
 *     因此布线结果只作"能不能布通"的趋势判断，不作验收依据。
 *
 * 用法：
 *   node scripts/simulate-run.mjs --input 电路.json [--name 名称] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeCircuit } from '../assets/runtime/workflow/lib/normalize.mjs';
import { routePlan } from '../assets/runtime/workflow/lib/route-plan.mjs';
import { validateNetNames, classifyNet } from '../assets/runtime/workflow/lib/netlabels.mjs';
import { autoPlace, estimateSize } from '../assets/runtime/scripts/pcb-auto-place.mjs';
import { preflight, gate, trace, copper, routing, clearance, physical, via } from '../assets/runtime/scripts/rules.generated.mjs';
import { pcbRoute, pcbLocalCheck } from '../assets/runtime/scripts/p2-pcbmaze.mjs';
import { pcbRouteQuality } from '../assets/runtime/scripts/pcb-route-quality.mjs';
import { projectRoots, exe, dataDir } from '../assets/runtime/workflow/config.mjs';

const MIL = 39.3701;
const mm = (v) => v * MIL;
const HERE = import.meta.dirname;
const GENERATOR = path.resolve(HERE, '..');
const WORKSPACE = path.resolve(GENERATOR, '..');
const runtime = process.env.PCB_WORKFLOW_RUNTIME || path.join(WORKSPACE, 'runtime');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function options(argv) {
  const o = { json: false, name: null, input: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') o.json = true;
    else if (['--input', '--name'].includes(k)) { o[k.slice(2)] = argv[++i]; }
    else if (k === '--help') { o.help = true; }
    else throw new Error('未知参数: ' + k);
  }
  return o;
}

/* ══════════ 通用焊盘模型（按位号类别 + 引脚数推导，不含任何具体工程数据）══════════
   说明：这是"趋势模型"，不是器件库真值。真实封装尺寸要等 EDA 侧搜索到器件后才有。
   目的只是让离线布线器有一个可解的几何输入，用来暴露"布不通/间距不够"这类结构问题。 */
export function padClassOf(ref) {
  if (/^(R|C|L|FB|TVS|Z)\d+/i.test(ref)) return 'chip2';
  if (/^(D|LED)\d+/i.test(ref)) return 'chip2';
  if (/^(X|Y|XTAL)\d+/i.test(ref)) return 'xtal4';
  if (/^(J|P|H|CN|CON|USB|SW)\d+/i.test(ref)) return 'connector';
  if (/^(U|IC)\d+/i.test(ref)) return 'ic';
  return 'generic';
}

/** 某器件的引脚号集合：只从网表推导，不看位号含义。 */
export function pinsOf(ref, nets) {
  const set = new Set();
  for (const n of nets) for (const p of n.pins || []) {
    const s = String(p); const i = s.indexOf('.');
    if (i > 0 && s.slice(0, i) === ref) set.add(s.slice(i + 1));
  }
  return [...set].sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || String(a).localeCompare(String(b)));
}

/** 引脚号 → 该引脚所属网络名（同一脚出现在多个网 = 输入错误，取第一个并记冲突）。 */
export function netOfPins(nets) {
  const map = new Map(); const dup = [];
  for (const n of nets) for (const p of n.pins || []) {
    const s = String(p);
    if (map.has(s)) dup.push({ pin: s, a: map.get(s), b: n.name });
    else map.set(s, n.name);
  }
  return { map, dup };
}

/** 通用封装几何：按位号类别 + 引脚数推导，全部由算法算出，无任何具体工程坐标。 */
export function footprintOf(ref, pins) {
  const n = Math.max(pins.length, 2);
  const cls = padClassOf(ref);
  const P = (num, x, y, hw, hh, opt = {}) => ({ num: String(num), x, y, hw, hh,
    shape: opt.shape || 'RECT', layer: opt.through ? 12 : (opt.layer || 1),
    through: !!opt.through, ang: opt.ang || 0 });
  const ordered = pins.length ? pins.slice() : Array.from({ length: n }, (_, i) => String(i + 1));

  if (cls === 'chip2') {
    return { cls, w: 70, h: 44, pads: [P(ordered[0], -30, 0, 18, 20), P(ordered[1] ?? ordered[0], 30, 0, 18, 20)] };
  }
  if (cls === 'xtal4') {
    const p = ordered;
    return { cls, w: 140, h: 100, pads: [
      P(p[0], -50, 0, 20, 15), P(p[1] ?? p[0], 0, 30, 15, 20),
      P(p[2] ?? p[0], 50, 0, 20, 15), P(p[3] ?? p[2] ?? p[0], 0, -30, 15, 20)] };
  }
  if (cls === 'connector') {
    const pitch = 100, w = (n - 1) * pitch + 60;
    const pads = ordered.map((num, i) => P(num, -(n - 1) * pitch / 2 + i * pitch, 0, 30, 30,
      { shape: 'ELLIPSE', through: true }));
    return { cls, w, h: 60, pads };
  }
  if (cls === 'ic') {
    if (n <= 20) {
      const per = Math.ceil(n / 2), pitch = 100, bw = 150;
      const h = (per - 1) * pitch + 60;
      const pads = [];
      ordered.forEach((num, i) => {
        if (i < per) pads.push(P(num, -bw / 2, (per - 1) * pitch / 2 - i * pitch, 22, 8));
        else pads.push(P(num, bw / 2, -(per - 1) * pitch / 2 + (i - per) * pitch, 22, 8));
      });
      return { cls, w: bw + 60, h, pads };
    }
    const per = Math.ceil(n / 4);
    const pitch = per <= 8 ? 50 : per <= 16 ? 25 : 20;
    const side = (per - 1) * pitch;
    const pads = [];
    ordered.forEach((num, i) => {
      const s = Math.floor(i / per), k = i % per, off = side / 2 - k * pitch;
      if (s === 0) pads.push(P(num, -side / 2, off, 15, 5));
      else if (s === 1) pads.push(P(num, off, -side / 2, 5, 15));
      else if (s === 2) pads.push(P(num, side / 2, -off, 15, 5));
      else pads.push(P(num, -off, side / 2, 5, 15));
    });
    return { cls, w: side + 80, h: side + 80, pads };
  }
  const cols = Math.ceil(Math.sqrt(n)), pitch = 100;
  const pads = ordered.map((num, i) => P(num, (i % cols - (cols - 1) / 2) * pitch,
    (Math.floor(i / cols) - (Math.ceil(n / cols) - 1) / 2) * pitch, 25, 25, { through: true }));
  return { cls, w: (cols - 1) * pitch + 60, h: (Math.ceil(n / cols) - 1) * pitch + 60, pads };
}

/** 由布局结果 + 通用封装模型，展开成板级绝对坐标焊盘。 */
export function buildBoard({ circuit, positions, footprints }) {
  const pads = []; const issues = [];
  const { map: pinNet } = netOfPins(circuit.expectGroups || circuit.nets || []);
  for (const c of circuit.components) {
    const p = positions.get(c.ref);
    if (!p) { issues.push({ ref: c.ref, error: '布局缺坐标' }); continue; }
    const fp = footprints[c.ref];
    const ang = 0;
    for (const pad of fp.pads) {
      const rad = ang * Math.PI / 180;
      const x = p[0] + pad.x * Math.cos(rad) - pad.y * Math.sin(rad);
      const y = p[1] + pad.x * Math.sin(rad) + pad.y * Math.cos(rad);
      const key = `${c.ref}.${pad.num}`;
      const net = pinNet.get(key);
      if (net === undefined) continue;   /* 未连接焊盘不进布线任务，与 EDA 侧一致 */
      pads.push({ k: key, net, x, y, hw: pad.hw, hh: pad.hh, ang: pad.ang + ang,
        shape: pad.shape, layer: pad.layer, through: pad.through,
        multi: true, hole: pad.through ? { width: Math.min(pad.hw, pad.hh) } : undefined });
    }
  }
  return { pads, issues };
}

/** 板框 → 四边线段，供本地 DRC 与布线器做板边净距判定。 */
export function outlineToSegs(outline) {
  const nums = (outline || []).filter((v) => typeof v === 'number');
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
  if (pts.length >= 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
  const segs = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    segs.push({ x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
  }
  return segs;
}

/** 板框包围盒。 */
export function outlineBounds(outline) {
  const nums = (outline || []).filter((v) => typeof v === 'number');
  const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
  if (!xs.length || !ys.length) throw new Error('板框无法解析出包围盒');
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/* ══════════ 主流程 ══════════ */
function main() {
  const o = options(process.argv.slice(2));
  if (o.help || !o.input) {
    console.log('用法: node scripts/simulate-run.mjs --input 电路.json [--name 名称] [--json]');
    console.log('  离线模拟：不启动嘉立创 EDA，只跑纯 Node 的布局/连线计划/布线/本地 DRC。');
    return o.help ? 0 : 2;
  }
  const input = path.resolve(o.input);
  if (!fs.existsSync(input)) throw new Error('电路输入不存在: ' + input);
  const raw = JSON.parse(fs.readFileSync(input, 'utf8'));
  const name = o.name || raw.name || path.basename(input, '.json');
  const t0 = Date.now();
  const report = {
    name, input, inputSha256: sha256(fs.readFileSync(input)),
    mode: 'OFFLINE_SIMULATION', edaStarted: false,
    generatedAt: new Date().toISOString(),
    environment: { node: process.versions.node, platform: process.platform,
      edaExe: exe, edaDataDir: dataDir, edaExeExists: fs.existsSync(exe),
      projectRoots: projectRoots() },
    boundary: {
      real: ['normalizeCircuit 自动布局（原理图/PCB）', 'routePlan 连线与标签计划',
        'autoPlace 器件摆放', 'pcbRoute 纯 Node 迷宫布线', 'pcbLocalCheck 本地 DRC',
        'rules 预检与阈值判定'],
      simulated: ['通用封装焊盘几何（按位号类别推导，非器件库真值）'],
      notVerified: ['器件库搜索与 LCSC 校验', 'EPRJ3 工程落盘', 'EDA 原生 autoLayout/autoRouting',
        '嘉立创原生 DRC', '制造资料导出'],
    },
    stages: {},
    checks: [],
  };
  const check = (name2, ok, detail, tier) => report.checks.push({ name: name2, ok: !!ok, tier: tier || 'authoritative', detail: detail === undefined ? '' : String(detail) });

  /* ── 阶段 1：输入契约 ── */
  const s1 = report.stages['01-input'] = {};
  s1.components = (raw.components || []).length;
  s1.nets = (raw.nets || raw.expectGroups || []).length;
  const missing = [];
  for (const c of raw.components || []) {
    if (!c.ref) missing.push('缺 ref');
    else if (!c.part) missing.push(c.ref + ' 缺 part');
    else if (!c.lcsc) missing.push(c.ref + ' 缺 lcsc');
  }
  s1.missing = missing;
  const names = validateNetNames(raw.nets || raw.expectGroups || []);
  s1.netNameFindings = names;
  check('输入器件数 > 0', s1.components > 0, s1.components);
  check('输入网络数 > 0', s1.nets > 0, s1.nets);
  check('器件字段完整（ref/part/lcsc）', missing.length === 0, missing.slice(0, 6).join('; '));
  check('网络命名合规', !names.some((x) => x.severity === 'error'),
    names.filter((x) => x.severity === 'error').map((x) => x.rule).join(',') || 'ok');

  /* ── 阶段 2：自动布局 ── */
  const norm = normalizeCircuit(raw);
  const circuit = norm.circuit;
  const s2 = report.stages['02-layout'] = {};
  s2.autoFilled = norm.log;
  s2.errors = norm.errors || [];
  s2.schematic = { components: circuit.components.length,
    allHaveCoords: circuit.components.every((c) => Number.isFinite(c.x) && Number.isFinite(c.y)),
    regions: (circuit.regions || []).length };
  const comps = circuit.components.map((c) => ({ ref: c.ref, part: c.part }));
  const nets = (circuit.expectGroups || circuit.nets || []).map((n) => ({ name: n.name, pins: n.pins }));
  const bounds = outlineBounds(circuit.pcb.outline);
  const placed = autoPlace({ comps, nets, outline: bounds });
  check('有界布局搜索成功',placed.ok,JSON.stringify({conflicts:placed.diagnostics.conflicts,outside:placed.diagnostics.outside}));
  const positions = placed.positions;
  s2.pcb = { blocks: placed.diagnostics.blocks, components: placed.diagnostics.components,
    decapAttached: placed.diagnostics.decapAttached + '/' + placed.diagnostics.decapTotal,
    allPlaced: comps.every((c) => positions.has(c.ref)),
    outline: { wMm: +((bounds.maxX - bounds.minX) / MIL).toFixed(2),
      hMm: +((bounds.maxY - bounds.minY) / MIL).toFixed(2) } };
  check('自动布局覆盖全部器件', s2.pcb.allPlaced, s2.pcb.components);
  check('原理图坐标全部生成', s2.schematic.allHaveCoords, s2.schematic.components);
  check('输入契约无阻断错误', s2.errors.length === 0, s2.errors.join('; '));

  /* 布局重叠 / 越框复核（与离线门禁同口径） */
  let overlaps = 0, outside = 0;
  const overlapDetail = [], outsideDetail = [];
  for (let i = 0; i < comps.length; i++) {
    const a = positions.get(comps[i].ref), sa = estimateSize(comps[i].ref);
    if (!a) continue;
    if (a[0] - sa.w / 2 < bounds.minX - 1 || a[0] + sa.w / 2 > bounds.maxX + 1
      || a[1] - sa.h / 2 < bounds.minY - 1 || a[1] + sa.h / 2 > bounds.maxY + 1) {
      outside++;
      outsideDetail.push({ ref: comps[i].ref, at: [Math.round(a[0]), Math.round(a[1])] });
    }
    for (let j = i + 1; j < comps.length; j++) {
      const b = positions.get(comps[j].ref), sb = estimateSize(comps[j].ref);
      if (!b) continue;
      if (Math.abs(a[0] - b[0]) < (sa.w + sb.w) / 2 - 1 && Math.abs(a[1] - b[1]) < (sa.h + sb.h) / 2 - 1) {
        overlaps++;
        overlapDetail.push({ a: comps[i].ref, b: comps[j].ref,
          atA: [Math.round(a[0]), Math.round(a[1])], atB: [Math.round(b[0]), Math.round(b[1])],
          sizeA: [sa.w, sa.h], sizeB: [sb.w, sb.h] });
      }
    }
  }
  s2.pcb.overlaps = overlaps; s2.pcb.outside = outside;
  s2.pcb.overlapDetail = overlapDetail; s2.pcb.outsideDetail = outsideDetail;
  check('PCB 布局无重叠', overlaps === 0, overlaps);
  check('PCB 布局不越框', outside === 0, outside);

  /* ── 阶段 3：连线与标签计划 ── */
  const rp = routePlan({ components: comps, nets, regions: circuit.regions || [] });
  const s3 = report.stages['03-connect-plan'] = { stats: rp.stats, wireGroups: rp.wireGroups.length, labels: rp.labels.length };
  const wiredPins = new Set(rp.wireGroups.flatMap((g) => g.pins));
  const labelled = new Set(rp.labels.map((l) => l.pin));
  const allPins = nets.flatMap((n) => n.pins);
  const orphan = allPins.filter((p) => !wiredPins.has(p) && !labelled.has(p));
  s3.orphanPins = orphan;
  check('每引脚都有连线或标签归属', orphan.length === 0, orphan.slice(0, 8).join(','));
  check('地网不进实线组', !rp.wireGroups.some((g) => classifyNet(g.net) === 'ground'),
    rp.wireGroups.filter((g) => classifyNet(g.net) === 'ground').map((g) => g.net).join(','));

  /* ── 阶段 4：规则预检 ── */
  const pf = preflight(circuit);
  report.stages['04-preflight'] = pf;
  check('规则预检通过', pf.ok, pf.findings.map((x) => x.rule + ':' + x.message).slice(0, 4).join('; '));
  return finish(o, report, circuit, nets, positions, bounds, t0);
}

/* ══════════ 阶段 5：纯 Node 布线 + 本地 DRC ══════════ */
function finish(o, report, circuit, nets, positions, bounds, t0) {
  const check = (n, ok, d, tier) => report.checks.push({ name: n, ok: !!ok, tier: tier || 'authoritative', detail: d === undefined ? '' : String(d) });

  /* 通用封装几何：按位号类别推导，非器件库真值（报告已标注） */
  const footprints = {};
  for (const c of circuit.components) {
    const pins = (() => {
      const s = new Set();
      for (const n of nets) for (const p of n.pins) {
        const t = String(p), i = t.indexOf('.');
        if (i > 0 && t.slice(0, i) === c.ref) s.add(t.slice(i + 1));
      }
      return [...s].sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || String(a).localeCompare(String(b)));
    })();
    footprints[c.ref] = footprintOf(c.ref, pins);
  }
  const { pads, issues } = buildBoard({ circuit, positions, footprints });
  const outlineSegs = outlineToSegs(circuit.pcb.outline);
  const padNets = nets.filter((n) => n.pins.some((p) => pads.some((q) => q.k === p)));

  const s5 = report.stages['05-route'] = {};
  s5.padIssues = issues;
  s5.padCount = pads.length;
  s5.netCount = padNets.length;
  s5.footprints = Object.fromEntries(Object.entries(footprints).map(([r, f]) => [r, f.cls + '/' + f.pads.length + 'pad']));
  check('全部器件都能展开出焊盘', issues.length === 0, issues.map((x) => x.ref + ':' + x.error).join('; '), 'reference');

  let route = null, local = null, quality = null;
  try {
    route = pcbRoute({ pads, nets: padNets, outlineSegs, bounds, dpPairs: circuit.pcb.differentialNets
      ? [circuit.pcb.differentialNets] : [] });
    s5.report = { totalLines: route.report.totalLines, totalVias: route.report.totalVias,
      ms: route.report.ms, failed: route.report.failed.length };
    s5.failed = route.report.failed;
    check('纯 Node 布线无失败网络', route.report.failed.length === 0,
      route.report.failed.map((f) => f.net + '(' + f.err + ')').slice(0, 8).join(', '), 'reference');
    local = pcbLocalCheck({ pads, lines: route.lines, vias: route.vias, outlineSegs, netPairs: [] });
    s5.localDrc = { ok: local.ok, byType: local.byType, unconnected: (local.unconnected || []).length, unconnectedDetail: (local.unconnected || []).slice(0, 12) };

    check('本地 DRC 通过（间距/短路/板边/未连）', local.ok,
      JSON.stringify(local.byType) + ' unconnected=' + (local.unconnected || []).length, 'reference');
    /* 单脚网（如只有一个端子的输入网）在 PCB 上天然连通，不需要走线；
       盘心端点门禁只对"需要布线的网"（板上有 ≥2 个焊盘）成立。 */
    const padCountOfNet = new Map();
    for (const p of pads) padCountOfNet.set(p.net, (padCountOfNet.get(p.net) || 0) + 1);
    const routablePads = pads.filter((p) => (padCountOfNet.get(p.net) || 0) >= 2);
    s5.singlePadNets = [...padCountOfNet.entries()].filter(([, c2]) => c2 === 1).map(([n2]) => n2);
    quality = pcbRouteQuality({ pads: routablePads, lines: route.lines, vias: route.vias });
    s5.quality = { ok: quality.ok, missingCenters: quality.missingCenters.length,
      non45Lines: quality.non45Lines.length, acuteCorners: quality.acuteCorners.length,
      badWidths: quality.badWidths.length, badVias: quality.badVias.length };
    check('布线质量（盘心端点/45度/锐角/线宽/过孔）', quality.ok, JSON.stringify(s5.quality), 'reference');
  } catch (e) {
    s5.error = String(e.message || e);
    check('纯 Node 布线可执行', false, s5.error, 'reference');
  }

  /* 规则判定：只对有数据的度量下判，缺数据一律 NOT_VERIFIED */
  const metrics = {
    tracks: route ? {
      microPct: null, avgSegLenMm: route.lines.length
        ? +(route.lines.reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0) / route.lines.length * 0.0254).toFixed(3) : null,
      corner45Pct: route.lines.length ? +((route.lines.filter((l) => {
        const dx = Math.abs(l.x2 - l.x1), dy = Math.abs(l.y2 - l.y1);
        return dx <= 0.05 || dy <= 0.05 || Math.abs(dx - dy) <= 0.05;
      }).length / route.lines.length) * 100).toFixed(1) : null,
      sharp135Pct: null, signalWidthMil: null, powerWidthMil: null,
    } : {},
    vias: route ? { specCount: new Set(route.vias.map((v) => (v.diameter ?? 0) + '/' + (v.holeDiameter ?? 0))).size,
      gndStitchPerCm2: null, nearestNeighborMm: null } : {},
    copper: {}, silkscreen: {},
  };
  const g = route ? gate(metrics) : null;
  report.stages['05-route'].ruleGate = g;
  report.metrics = metrics;

  /* 分级判定：
     authoritative —— 纯 Node 数据链路的事实，真跑时必然同样成立（输入契约、布局、连线计划、规则预检）。
     reference     —— 用【代理布线器 + 合成封装几何】得到的结果，只作趋势参考，不构成验收结论。 */
  const auth = report.checks.filter((c) => c.tier !== 'reference');
  const ref = report.checks.filter((c) => c.tier === 'reference');
  const authFail = auth.filter((c) => !c.ok);
  const refFail = ref.filter((c) => !c.ok);
  report.summary = {
    checks: report.checks.length,
    passed: report.checks.length - authFail.length - refFail.length,
    failed: authFail.length + refFail.length,
    authoritative: { checks: auth.length, passed: auth.length - authFail.length, failed: authFail.length },
    reference: { checks: ref.length, passed: ref.length - refFail.length, failed: refFail.length },
    verdict: authFail.length ? 'SIMULATION_FOUND_ISSUES' : 'SIMULATION_PASSED',
    note: authFail.length
      ? '离线模拟在【数据链路】上发现问题；这类问题与 EDA 无关，真跑必然复现，建议先修再跑。'
      : (refFail.length
        ? '数据链路全部通过；代理布线器报了参考性问题，但它的焊盘几何是推导值、布线器也不是生产用的 EDA 原生布线，需要真跑复核。'
        : '离线模拟全部通过；但器件库真值、EDA 原生布局/布线/DRC、制造资料仍未验证。'),
    notVerified: report.boundary.notVerified,
  };
  report.totalMs = Date.now() - t0;

  const outDir = path.join(runtime, 'simulation');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const file = path.join(outDir, `${report.name}-${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
  report.reportFile = file;

  /* --json 必须是「可被机器解析的单份 JSON」：布线器自己会往 stdout 打进度行
     （[net ...] ok=...），会把 JSON 冲散。所以结构化输出走文件 + 显式标记，
     调用方按标记取最后一段即可；纯 JSON 场景由 --quiet 抑制进度输出。 */
  if (o.json) {
    process.stdout.write('<<<SIMULATION_JSON_BEGIN>>>\n' + JSON.stringify(report, null, 2) + '\n<<<SIMULATION_JSON_END>>>\n');
  } else printHuman(report);
  return authFail.length ? 1 : 0;
}

function printHuman(r) {
  const L = [];
  L.push('═'.repeat(64));
  L.push(`离线模拟 · ${r.name} · 不启动嘉立创 EDA`);
  L.push('═'.repeat(64));
  L.push(`输入: ${r.input}`);
  L.push(`器件 ${r.stages['01-input'].components} · 网络 ${r.stages['01-input'].nets}`);
  L.push(`PCB: ${r.stages['02-layout'].pcb.components} 器件 / ${r.stages['02-layout'].pcb.blocks} 块 / ` +
    `${r.stages['02-layout'].pcb.outline.wMm}×${r.stages['02-layout'].pcb.outline.hMm}mm`);
  L.push(`连线计划: 实线组 ${r.stages['03-connect-plan'].wireGroups} · 标签 ${r.stages['03-connect-plan'].labels}`);
  const rt = r.stages['05-route'];
  if (rt.report) L.push(`布线: ${rt.report.totalLines} 段 / ${rt.report.totalVias} 过孔 / ${rt.report.ms}ms · 失败 ${rt.report.failed}`);
  L.push('');
  L.push('【权威检查】纯 Node 数据链路，真跑必然同样成立');
  for (const c of r.checks.filter((x) => x.tier !== 'reference')) {
    L.push('  ' + (c.ok ? 'OK  ' : 'FAIL') + '  ' + c.name + (c.detail ? '  (' + c.detail + ')' : ''));
  }
  L.push('');
  L.push('【参考检查】代理布线器 + 推导焊盘几何，仅作趋势判断，不作验收');
  for (const c of r.checks.filter((x) => x.tier === 'reference')) {
    L.push('  ' + (c.ok ? 'OK  ' : 'FAIL') + '  ' + c.name + (c.detail ? '  (' + c.detail + ')' : ''));
  }
  L.push('');
  const A = r.summary.authoritative, R2 = r.summary.reference;
  L.push(`权威 ${A.passed}/${A.checks} · 参考 ${R2.passed}/${R2.checks} · ${r.summary.verdict}`);
  L.push(r.summary.note);
  L.push('');
  L.push('未验证（离线模拟覆盖不到，必须真跑 EDA 才能确认）:');
  for (const n of r.summary.notVerified) L.push('  · ' + n);
  L.push('');
  L.push('报告: ' + r.reportFile);
  console.log(L.join('\n'));
}

export { main };
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try { process.exitCode = main(); } catch (e) { console.error(String(e.message || e)); process.exitCode = 1; }
}
