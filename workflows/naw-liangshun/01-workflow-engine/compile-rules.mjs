#!/usr/bin/env node
/**
 * compile-rules.mjs —— 把设计规则编译成生成器能直接 import 的模块。
 *
 * 为什么需要它：
 *   规则原来是给人读的 .md 和 .json，生成阶段对规则表**零引用** ——
 *   即"规则没有执行者"，谁都可以不遵守。这个编译器把阈值变成代码里的常量与校验器，
 *   改规则只需改 JSON 再重编译，生成器与门禁都从同一处取值。
 *
 * 输入：references/design-rules/06-machine-readable-rules.json
 *      01-workflow-engine/principles.json（给模型的 ≤50 条原则）
 * 输出：assets/runtime/scripts/rules.generated.mjs
 *
 * 用法：node 01-workflow-engine/compile-rules.mjs [--check]
 *       --check 只校验生成物是否与源一致，不写文件（门禁用）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WORKSPACE = path.resolve(import.meta.dirname, '..');
const GENERATOR = path.join(WORKSPACE, '02-pcb-generator');
const RULES_JSON = path.join(GENERATOR, 'references', 'design-rules', '06-machine-readable-rules.json');
const PRINCIPLES_JSON = path.join(import.meta.dirname, 'principles.json');
const OUT = path.join(GENERATOR, 'assets', 'runtime', 'scripts', 'rules.generated.mjs');
const MERGED_RULES_JSON = path.join(GENERATOR, 'assets', 'runtime', 'design-rules-json', 'merged-rules.json');
const MERGED_RULES_BUF = fs.existsSync(MERGED_RULES_JSON) ? fs.readFileSync(MERGED_RULES_JSON) : null;

const CHECK_ONLY = process.argv.includes('--check');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const rulesBuf = fs.readFileSync(RULES_JSON);
const prinBuf = fs.readFileSync(PRINCIPLES_JSON);
const R = JSON.parse(rulesBuf.toString('utf8'));
const P = JSON.parse(prinBuf.toString('utf8'));

/* 原则条数与长度必须在 acp_rule 容量内 */
if (P.principles.length > P.limits.maxRules) {
  console.error('✖ 原则条数超限: ' + P.principles.length + ' > ' + P.limits.maxRules);
  process.exit(2);
}
const tooLong = P.principles.filter((x) => x.text.length > P.limits.maxCharsPerRule);
if (tooLong.length) {
  console.error('✖ 原则超长: ' + tooLong.map((x) => x.id).join(', '));
  process.exit(2);
}

const ep = R.pcb.engineerPractice;
const j = (v) => JSON.stringify(v);

/** 铜厚 → 线宽/间距 表（mm） */
const traceByOz = R.pcb.traceWidthSpacingByCopperOz.map((r) => ({
  oz: r.copperOz,
  outerWidth: r.outerWidth,
  outerSpacing: r.outerSpacing,
  innerWidth: r.innerWidthMultilayer ?? null,
  innerSpacing: r.innerSpacingMultilayer ?? null,
}));

const body = `/**
 * rules.generated.mjs —— 自动生成，请勿手改。
 *
 * 重新生成：node 01-workflow-engine/compile-rules.mjs
 * 源 1：references/design-rules/06-machine-readable-rules.json
 * 源 2：01-workflow-engine/principles.json
 *
 * 设计意图：规则必须由代码执行，不能靠模型记忆。
 * 生成器布线/布局时读这里的常量；门禁用 gate() 判定。改规则改 JSON 再重编译。
 */
import { pcbRules } from './pcb-rules.mjs';

export const SOURCE = {
  rulesJson: 'references/design-rules/06-machine-readable-rules.json',
  rulesSha256: ${j(sha256(rulesBuf))},
  principlesJson: '01-workflow-engine/principles.json',
  principlesSha256: ${j(sha256(prinBuf))},
  mergedRulesSha256: ${j(MERGED_RULES_BUF ? sha256(MERGED_RULES_BUF) : null)},
  generatedAt: ${j(new Date().toISOString())},
  fab: ${j(R.fab)},
  units: ${j(R.units)},
};

/* ── 单位 ── */
export const units = { mmPerMil: 0.0254, milPerMm: 39.3701, schematicU: 10 };

/* ── 物理规则（mil）—— 来自嘉立创实际加载的 clearance-rules.json ── */
export const physical = pcbRules;

/* ── 线宽（mil）── */
export const trace = {
  signalMinMil: ${ep.routing.signalWidthMinMil},
  powerTrunkMinMil: ${ep.routing.powerTrunkWidthMinMil},
  maxWidthTiers: 2,
};

/* ── 间距（mm）── */
export const clearance = ${j(R.pcb.clearances)};

/* ── 过孔（mm）── */
export const via = {
  drillMinMm: ${R.pcb.holes.drillMin},
  drillMaxMm: ${R.pcb.holes.drillMax},
  holeMinMm: ${R.pcb.holes.viaHole},
  annularMinMm: ${R.pcb.holes.pthAnnularMin},
  smallViaThresholdMm: ${R.pcb.holes.smallViaThreshold},
  noSurchargeDiameterMm: ${R.pcb.holes.smallViaDiameterForNoSurcharge},
  blindBuriedAllowed: ${R.pcb.holes.blindBuriedAllowed},
  specCountMax: ${ep.routing.viaSpecCountMax},
};

/* ── 摆放（mm）── */
export const placement = {
  decouplingPadToPinMaxMm: ${ep.placement.decouplingPadToPinMaxMm},
  capGroundToViaMaxMm: ${ep.placement.capGroundToViaMaxMm},
  crystalGapDefaultMm: ${R.pcb.placement.crystal[0].defaultMm},
  crystalGapMmByTarget: ${j(R.pcb.placement.crystal[0].gapMmByTarget)},
  crystalLoadCapMaxMm: ${ep.placement.crystalLoadCapMaxMm},
  mainOscViasMax: ${ep.placement.mainOscViasMax},
  connectorEdgeMm: ${j(ep.placement.connectorEdgeMm)},
  controlsEdgeMinMm: ${ep.placement.controlsEdgeMmMin},
  decouplingBackSidePreferred: ${ep.placement.decouplingBackSidePreferred},
  localPowerPour: ${ep.placement.localPowerPour},
};

/* ── 铺铜 ── */
export const copper = {
  gndPourBothSides: ${ep.copper.gndPourBothSides},
  pourType: ${j(ep.copper.pourType)},
  padConnectionGndPower: ${j(ep.copper.padConnectionGndPower)},
  emptySelectorCountMax: ${ep.copper.emptySelectorCountMax},
  coverageMinPct: ${ep.copper.coverageMinPct},
  islandCountMax: ${ep.copper.islandCountMax},
  createAfterRouting: ${ep.copper.createAfterRouting},
gndByPourNotTrace: ${ep.copper.gndByPourNotTrace},
gndTraceMaxPct: ${ep.copper.gndTraceMaxPct},
gndTraceMetricMode: ${j(ep.copper.gndTraceMetricMode || 'advisory')},
signalRouteBeforePour: ${ep.copper.signalRouteBeforePour},
  gndFanoutMode: ${j(ep.copper.gndFanoutMode)},
  gndFanoutMaxLengthMil: ${ep.copper.gndFanoutMaxLengthMil},
  gndFanoutWidthMil: ${ep.copper.gndFanoutWidthMil},
  teardropFallback: ${j(ep.copper.teardropFallback)},
  gndStitchPerCm2Min: ${ep.routing.gndStitchPerCm2Min},
  gndStitchNearestNeighborMedianMmMax: ${ep.routing.gndStitchNearestNeighborMedianMmMax},
  teardropCoverageMinPct: ${ep.routing.teardropCoveragePctMin},
};

/* ── 布线质量（工程师实践基准）── */
export const routing = {
  /* EDA 把走线端点存到 0.1mil 网格，焊盘中心是原始坐标：正确吸附的端点也会有
     最多 √2×0.05≈0.0707mil 的量化偏差（STM32 板实测 0.065）。阈值必须高于这个下限。 */
  padCenterToleranceMil: 0.08,
  defaultCornerStyle: ${j(ep.copper.defaultCornerStyle)},
  microSegmentMaxPct: ${ep.routing.microSegmentUnder0p1mmMaxPct},
  microStepMaxPct: ${ep.routing.microStepUnder0p02mmMaxPct},
  avgSegmentLenMinMm: ${ep.routing.avgSegmentLenMinMm},
  corner45MinPct: ${ep.routing.corner45MinPct},
  sharp135MaxPct: ${ep.routing.sharpZigzagDeg135MaxPct},
  trackToEdgeMinMm: 0.5,
  trackToEdgeRecommendedMm: ${ep.routing.trackToEdgeRecommendedMm},
  diffPair: ${j(ep.routing.diffPair)},
  equalLengthGroupMustBeReal: ${ep.routing.equalLengthGroupMustBeRealOrDeleted},
};

/* ── 丝印 ── */
export const silkscreen = {
  textHeightMinMm: ${R.pcb.silkscreen.textHeightMin},
  textThicknessMinMm: ${R.pcb.silkscreen.textThicknessMin},
  silkToPadMinMm: ${R.pcb.silkscreen.silkToPadMin},
  mustNotIntersectPads: ${R.pcb.silkscreen.mustNotIntersectPads},
  mustNotFillCenter: ${R.pcb.silkscreen.mustNotFillComponentCenter},
  designatorUniformMm: ${ep.silkscreen.designatorUniformMm},
  designatorStrokeMm: ${ep.silkscreen.designatorStrokeMm},
  designatorPadClearanceMinMm: ${ep.silkscreen.designatorPadClearanceMmMin},
  fontSizeTierMil: ${j(ep.silkscreen.fontSizeTierMil)},
};

/* ── 铜厚 → 线宽/间距（mm）── */
export const traceByCopperOz = ${j(traceByOz)};

/* ── 原理图 ── */
export const schematic = {
  grid: ${R.schematic.units.grid ? Number(String(R.schematic.units.grid).replace(/[^0-9.]/g, '')) || 5 : 5},
  /* 页框实测（2026-10-15）：地阔星 core.esch2 全部对象坐标 X 0~1145 / Y 0~790。
     1145u x 0.254mm = 291mm，790u x 0.254mm = 201mm → A4 横向（297x210mm）。
     原来写 1653x1169（A3）是错的，导致按 A3 排版的元件/标签落到实际 A4 页外，
     DRC 报 OBJECTOUTSIDESHEET。 */
  pageWidthU: 1145,
  pageHeightU: 790,
  wire: ${j(R.schematic.wire)},
  layout: ${j(R.schematic.layout)},
  netlabel: ${j(R.schematic.netlabel)},
  topology: ${j(R.schematic.topology)},
};

/* ── 反模式（ma04 审计固化，每一条都是真实犯过的错）── */
export const antiPatterns = ${j(R.pcb.antiPatterns)};

/* ── 原则（供 acp_rule 注入，上限 ${P.limits.maxRules} 条 × ${P.limits.maxCharsPerRule} 字符）── */
export const principles = ${j(P.principles)};

/**
 * 按铜厚取线宽/间距下限（mm）。铜厚不在表里时取最接近的较大档（保守）。
 * @returns {{outerWidth:number, outerSpacing:number, innerWidth:number|null, innerSpacing:number|null}}
 */
export function limitsFor(copperOz) {
  const oz = Number(copperOz);
  const hit = traceByCopperOz.find((r) => r.oz === oz);
  if (hit) return hit;
  const sorted = [...traceByCopperOz].sort((a, b) => a.oz - b.oz);
  const up = sorted.find((r) => r.oz >= oz);
  return up || sorted[sorted.length - 1];
}

/**
 * 生成前检查：设计意图能不能做。不碰 EDA，纯数据校验。
 * @returns {{ok:boolean, findings:Array<{rule:string,severity:string,message:string}>}}
 */
export function preflight(design) {
  const findings = [];
  const add = (rule, severity, message) => findings.push({ rule, severity, message });
  const comps = (design && design.components) || [];
  const nets = (design && (design.nets || design.expectGroups)) || [];

  if (!comps.length) add('PRE-01', 'error', '器件清单为空');
  if (!nets.length) add('PRE-02', 'error', '网表为空（nets 或 expectGroups）');

  const refs = comps.map((c) => c.ref).filter(Boolean);
  if (new Set(refs).size !== refs.length) add('PRE-03', 'error', '位号有重复');
  for (const c of comps) {
    if (!c.ref) add('PRE-04', 'error', '有器件缺 ref');
    else if (!c.part) add('PRE-05', 'error', c.ref + ' 缺 part（器件型号）');
    if (c.ref && !c.lcsc) add('PRE-06', 'warn', c.ref + ' 缺 lcsc 采购号，制造资料会缺料');
  }
  for (const n of nets) {
    if (!n.name) add('PRE-07', 'error', '有网络缺 name');
    for (const p of n.pins || []) {
      if (!/^[A-Za-z]+\\d+\\.\\w+$/.test(String(p))) add('PRE-08', 'error', '引脚格式非法: ' + p + '（应为 REF.PIN）');
    }
  }

  const pcb = (design && design.pcb) || {};
  const layers = pcb.layers ?? design.layers;
  if (layers != null) {
    const allowed = [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24];
    if (!allowed.includes(Number(layers))) add('M05', 'error', '层数 ' + layers + ' 不在能力表内');
    const oz = Number(pcb.copperOz ?? 1);
    if (Number(layers) >= 3 && ![1, 2].includes(oz)) {
      add('M03', 'error', layers + ' 层板外层铜只能 1oz 或 2oz，收到 ' + oz + 'oz');
    }
    if (!traceByCopperOz.some((r) => r.oz === oz)) add('M01', 'warn', '铜厚 ' + oz + 'oz 无对应能力表档位，将按较大档保守取值');
  }
  return { ok: !findings.some((x) => x.severity === 'error'), findings };
}

/**
 * 生成后判定：拿度量对阈值。度量由 pcb-engineer-quality 之类的提取器提供。
 * 只做阈值判定，不做几何提取 —— 阈值全部来自本模块。
 * @param {object} m 度量
 */
export function gate(m) {
  const v = [];
  const T = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL', NA: 'NOT_VERIFIED' };
  const judge = (id, actual, expected, cmp, opts = {}) => {
    if (actual == null) { v.push({ id, verdict: T.NA, actual: null, expected, note: opts.note || '无数据，不得折算通过' }); return; }
    let verdict = cmp(actual) ? T.PASS : (opts.warnIf ? (opts.warnIf(actual) ? T.WARN : T.FAIL) : T.FAIL);
    v.push({ id, verdict, actual, expected });
  };

  const tr = (m && m.tracks) || {};
  const vi = (m && m.vias) || {};
  const co = (m && m.copper) || {};
  const sk = (m && m.silkscreen) || {};

  judge('R-微段', tr.microPct, '<' + routing.microSegmentMaxPct + '%', (x) => x < routing.microSegmentMaxPct, { warnIf: (x) => x < 30 });
  judge('R-平均段长', tr.avgSegLenMm, '>=' + routing.avgSegmentLenMinMm + 'mm', (x) => x >= routing.avgSegmentLenMinMm, { warnIf: (x) => x >= 0.8 });
  judge('R-45度占比', tr.corner45Pct, '>=' + routing.corner45MinPct + '%', (x) => x >= routing.corner45MinPct, { warnIf: (x) => x >= 60 });
  judge('R-135度锯齿', tr.sharp135Pct, '<' + routing.sharp135MaxPct + '%', (x) => x < routing.sharp135MaxPct, { warnIf: (x) => x < 5 });
  judge('R-信号线宽', tr.signalWidthMil, '>=' + trace.signalMinMil + 'mil', (x) => x >= trace.signalMinMil, { warnIf: (x) => x >= 6 });
  judge('R-电源线宽', tr.powerWidthMil, '>=' + trace.powerTrunkMinMil + 'mil', (x) => x >= trace.powerTrunkMinMil, { warnIf: (x) => x >= 15 });
  judge('R-过孔规格数', vi.specCount, '<=' + via.specCountMax, (x) => x <= via.specCountMax, { warnIf: (x) => x <= 4 });
  judge('P-GND缝合密度', vi.gndStitchPerCm2, '>=' + copper.gndStitchPerCm2Min + '孔/cm2', (x) => x >= copper.gndStitchPerCm2Min, { warnIf: (x) => x >= 1 });
  judge('P-缝合最近邻', vi.nearestNeighborMm, '<=' + copper.gndStitchNearestNeighborMedianMmMax + 'mm', (x) => x <= copper.gndStitchNearestNeighborMedianMmMax);
  judge('P-铺铜填充', co.filledLayers, '每层都有非空填充', (x) => Array.isArray(x) && x.length > 0 && x.every((y) => y > 0), { note: '按层列出填充块数' });
  judge('P-孤岛数', co.islandCount, '<=' + copper.islandCountMax, (x) => x <= copper.islandCountMax);
  /* 默认 pour-only；此度量仅补充诊断，交付还须逐原生 LINE 验收。 */
  judge('P-GND走线占比', co.gndTracePct, '<=' + copper.gndTraceMaxPct + '%', (x) => x <= copper.gndTraceMaxPct);
  judge('P-GND扇出失败', co.gndFanoutFailCount, '=0', (x) => x === 0, { warnIf: (x) => x <= 2 });
  judge('R-盘心端点', tr.offCenterMaxMil, '<=' + routing.padCenterToleranceMil + 'mil', (x) => x <= routing.padCenterToleranceMil, { warnIf: (x) => x <= 0.1 });
  judge('P-铺铜覆盖率', co.coveragePct, '>=' + copper.coverageMinPct + '%', (x) => x >= copper.coverageMinPct, { warnIf: (x) => x >= 30 });
  judge('P-规则空绑定', co.emptySelectorCount, '=' + copper.emptySelectorCountMax, (x) => x === copper.emptySelectorCountMax, { note: '每条规则必须绑到具体网络' });
  judge('S-单线单网', m.schematic && m.schematic.maxNetsPerWire, '<=' + schematic.topology.maxNetsPerWire, (x) => x <= schematic.topology.maxNetsPerWire);
  judge('S-单组段数', m.schematic && m.schematic.maxSegmentsPerWireGroup, '<=' + schematic.topology.maxSegmentsPerWireGroup, (x) => x <= schematic.topology.maxSegmentsPerWireGroup);
  judge('S-网络标签占比', m.schematic && m.schematic.netLabelRatio,
    schematic.topology.netLabelRatioMin + '~' + schematic.topology.netLabelRatioMax,
    (x) => x >= schematic.topology.netLabelRatioMin && x <= schematic.topology.netLabelRatioMax,
    { warnIf: (x) => x >= 0.5, note: '下限拦零标签全悬空，上限拦每脚一签不画线（2026-10-16 连线纪律）' });
  judge('S-空网络焊盘', m.pads && m.pads.emptyNetCount, '<=' + schematic.topology.emptyPadNetMax, (x) => x <= schematic.topology.emptyPadNetMax);
  judge('P-泪滴覆盖', co.teardropsPct, '>=' + copper.teardropCoverageMinPct + '%', (x) => x >= copper.teardropCoverageMinPct);
  judge('K-丝印数量', sk.count, '>=20', (x) => x >= 20, { warnIf: (x) => x >= 5 });
  judge('K-位号净距', sk.designatorPadClearanceMm, '>=' + silkscreen.designatorPadClearanceMinMm + 'mm', (x) => x >= silkscreen.designatorPadClearanceMinMm, { warnIf: (x) => x >= 0.15 });

  const scored = v.filter((x) => x.verdict !== T.NA);
  const pass = scored.filter((x) => x.verdict === T.PASS).length;
  const warn = scored.filter((x) => x.verdict === T.WARN).length;
  const fail = scored.filter((x) => x.verdict === T.FAIL).length;
  const score = scored.length ? Math.round(((pass + warn * 0.5) / scored.length) * 100) : null;
  return { ok: fail === 0 && score !== null, score, pass, warn, fail, notVerified: v.length - scored.length,
    antiPatternHits: v.filter((x) => x.verdict === T.FAIL).map((x) => x.id), verdicts: v, thresholds: { signalMinMil: trace.signalMinMil, powerTrunkMinMil: trace.powerTrunkMinMil, avgSegmentLenMinMm: routing.avgSegmentLenMinMm } };
}
`;

const outText = body.replace(/\r\n/g, '\n');
const prev = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : null;

if (CHECK_ONLY) {
  // generatedAt 每次都不同，比对时剔除时间戳
  const strip = (s) => (s == null ? null : s.replace(/generatedAt: "[^"]*"/, 'generatedAt: "X"'));
  if (strip(prev) === strip(outText)) { console.log('✅ 生成物与源一致'); process.exit(0); }
  console.error('✖ 生成物与源不一致，请运行: node 01-workflow-engine/compile-rules.mjs');
  process.exit(2);
}

fs.writeFileSync(OUT, outText, { encoding: 'utf8' });
console.log('✅ 已生成 ' + path.relative(WORKSPACE, OUT));
console.log('   规则源 sha256: ' + sha256(rulesBuf).slice(0, 16));
console.log('   原则 ' + P.principles.length + ' 条（上限 ' + P.limits.maxRules + '）· 共 ' + P.principles.reduce((a, x) => a + x.text.length, 0) + ' 字符');
console.log('   铜厚档位: ' + traceByOz.map((r) => r.oz).join('/') + ' oz');
