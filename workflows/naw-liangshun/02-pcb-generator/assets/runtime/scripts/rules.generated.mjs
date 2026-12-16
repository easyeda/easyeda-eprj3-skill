/**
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
  rulesSha256: "999ca57182a324c58b3eebc586298e1a4799a7f9223578a4127a428a44c40180",
  principlesJson: '01-workflow-engine/principles.json',
  principlesSha256: "6a6330cc8d8f5fe9e5c22f04e15bf00a80d1fd70c473e837226b6314b154c715",
  mergedRulesSha256: "16847e4c41cf28df17773cfa161b17cc09c5eb060e056ee143af79c5a00aa871",
  generatedAt: "2026-12-16T09:01:49.895Z",
  fab: "JLC",
  units: "mm",
};

/* ── 单位 ── */
export const units = { mmPerMil: 0.0254, milPerMm: 39.3701, schematicU: 10 };

/* ── 物理规则（mil）—— 来自嘉立创实际加载的 clearance-rules.json ── */
export const physical = pcbRules;

/* ── 线宽（mil）── */
export const trace = {
  signalMinMil: 8,
  powerTrunkMinMil: 20,
  maxWidthTiers: 2,
};

/* ── 间距（mm）── */
export const clearance = {"viaToTrace":0.2,"pthToTrace":0.28,"pthToTraceInner":0.3,"npthToTrace":0.2,"npthToCopper":0.2,"padToTrace":0.2,"bgaPadToTrace":0.1,"padToLine":0.1,"edgeRouted":0.2,"edgeRoutedConservative":0.3,"holeToHole":0.3,"solderMaskExpansion":0.0508,"pasteMaskExpansion":0};

/* ── 过孔（mm）── */
export const via = {
  drillMinMm: 0.15,
  drillMaxMm: 6.3,
  holeMinMm: 0.15,
  annularMinMm: 0.15,
  smallViaThresholdMm: 0.3,
  noSurchargeDiameterMm: 0.45,
  blindBuriedAllowed: false,
  specCountMax: 2,
};

/* ── 摆放（mm）── */
export const placement = {
  decouplingPadToPinMaxMm: 3.5,
  capGroundToViaMaxMm: 3.5,
  crystalGapDefaultMm: 2,
  crystalGapMmByTarget: {"esp32":2.7,"esp32s2":2,"esp32s3":2,"esp32c3":2,"esp32c2":2,"esp32c5":2.4,"esp32c6":2.4,"esp32c61":2.4,"esp32h2":1.8,"esp32s31":1.7},
  crystalLoadCapMaxMm: 3.6,
  mainOscViasMax: 0,
  connectorEdgeMm: [2.2,5.5],
  controlsEdgeMinMm: 7,
  decouplingBackSidePreferred: true,
  localPowerPour: true,
};

/* ── 铺铜 ── */
export const copper = {
  gndPourBothSides: true,
  pourType: "SOLID",
  padConnectionGndPower: "DIRECT",
  emptySelectorCountMax: 0,
  coverageMinPct: 60,
  islandCountMax: 0,
  createAfterRouting: true,
gndByPourNotTrace: true,
gndTraceMaxPct: 0,
gndTraceMetricMode: "required",
signalRouteBeforePour: true,
  gndFanoutMode: "disabled-by-default",
  gndFanoutMaxLengthMil: 39.37,
  gndFanoutWidthMil: 10,
  teardropFallback: "filled-polygon",
  gndStitchPerCm2Min: 3,
  gndStitchNearestNeighborMedianMmMax: 2,
  teardropCoverageMinPct: 100,
};

/* ── 布线质量（工程师实践基准）── */
export const routing = {
  /* EDA 把走线端点存到 0.1mil 网格，焊盘中心是原始坐标：正确吸附的端点也会有
     最多 √2×0.05≈0.0707mil 的量化偏差（STM32 板实测 0.065）。阈值必须高于这个下限。 */
  padCenterToleranceMil: 0.08,
  defaultCornerStyle: "DEGREE_45",
  microSegmentMaxPct: 10,
  microStepMaxPct: 1,
  avgSegmentLenMinMm: 1.5,
  corner45MinPct: 80,
  sharp135MaxPct: 1,
  trackToEdgeMinMm: 0.5,
  trackToEdgeRecommendedMm: 1,
  diffPair: {"sameWidth":true,"sameViaCount":true,"skewMaxMm":0.2,"widthUseRuleDefault":true},
  equalLengthGroupMustBeReal: true,
};

/* ── 丝印 ── */
export const silkscreen = {
  textHeightMinMm: 1,
  textThicknessMinMm: 0.15,
  silkToPadMinMm: 0.15,
  mustNotIntersectPads: true,
  mustNotFillCenter: true,
  designatorUniformMm: 1.14,
  designatorStrokeMm: 0.152,
  designatorPadClearanceMinMm: 0.3,
  fontSizeTierMil: {"default":45,"interface":60,"boardName":80},
};

/* ── 铜厚 → 线宽/间距（mm）── */
export const traceByCopperOz = [{"oz":1,"outerWidth":0.1,"outerSpacing":0.1,"innerWidth":0.09,"innerSpacing":0.09},{"oz":2,"outerWidth":0.16,"outerSpacing":0.16,"innerWidth":0.15,"innerSpacing":0.15},{"oz":2.5,"outerWidth":0.2,"outerSpacing":0.2,"innerWidth":null,"innerSpacing":null},{"oz":3.5,"outerWidth":0.25,"outerSpacing":0.25,"innerWidth":null,"innerSpacing":null},{"oz":4.5,"outerWidth":0.3,"outerSpacing":0.3,"innerWidth":null,"innerSpacing":null},{"oz":5,"outerWidth":0.35,"outerSpacing":0.35,"innerWidth":null,"innerSpacing":null},{"oz":6,"outerWidth":0.45,"outerSpacing":0.45,"innerWidth":null,"innerSpacing":null}];

/* ── 原理图 ── */
export const schematic = {
  grid: 5,
  /* 页框实测（2026-10-15）：地阔星 core.esch2 全部对象坐标 X 0~1145 / Y 0~790。
     1145u x 0.254mm = 291mm，790u x 0.254mm = 201mm → A4 横向（297x210mm）。
     原来写 1653x1169（A3）是错的，导致按 A3 排版的元件/标签落到实际 A4 页外，
     DRC 报 OBJECTOUTSIDESHEET。 */
  pageWidthU: 1145,
  pageHeightU: 790,
  wire: {"orthogonalPct":100,"maxLineTotal_u":600,"maxLinePageWidthPct":40,"maxSegment_u":450,"maxSegmentsPerGroup":4,"zeroLengthSegments":0},
  layout: {"gridSnap":"5u","pageMarginMin_u":25,"pageMarginRecommended_u":60,"pageWidthUsagePct":[60,95],"blockClusterMax_u":80,"sameGroupMedianSpacing_u":[40,60],"nearestNeighborMin_u":20},
  netlabel: {"blockInternalMax_u":80,"crossBlockTrigger_u":200,"charset":"^[A-Z0-9_]+$","voltageStyle":"3V3/1V8/0V9","densityMinPerPart":0.5,"namingByPurpose":{"power":"电压值直写（3V3/1V8/5V/VBAT）","ground":"GND；分区地 AGND/PGND","differentialPair":"同前缀 + _P/_N（USB_DP/USB_DM）","bus":"功能前缀 + 位号（SPI1_MOSI/I2C0_SDA/DDR_DQ0）","control":"功能_方向，低有效加 _N（EN_3V3/RESET_N/CS_FLASH_N）","clock":"CLK_ + 源/频率（CLK_26M/MCLK）"},"forbidden":["中文","点号电压写法(3.3V)","同名跨页写法不一致"]},
  topology: {"oneWireOneNet":true,"maxNetsPerWire":1,"maxSegmentsPerWireGroup":8,"emptyPadNetMax":5,"pageWireTotalMax_u":5500,"maxSegment_u":450,"netLabelRatioMin":0.1,"netLabelRatioMax":0.85,"autoNetRatioMax":0.15,"evidence":"ma04 反例：单 wire 249 段 / 承载 12 个网名；导线总长 26840u（上限 5500u 的 4.9 倍）；最长单段 970u（上限 450u）","netLabelRatioEvidence":"2026-10-16 连线纪律改造：下限 0.1 拦「零标签全悬空」（ma04=0 仍被拦）；上限 0.85 拦「每脚一签不画线」（旧 AD834 实测 77 脚 77 签=1.0；新纪律 AD834=0.65、555=0.41；工程师基准板 0.83 仍通过）","maxSegmentsPerWireGroupEvidence":"地阔星真板最长单组 6 段 → 取 8 留余量；ma04 为 249 段仍被拦","emptyPadNetMaxEvidence":"地阔星真板 3 个空网络焊盘（多为机械/测试点）→ 取 5；ma04 为 33 个仍被拦"},
};

/* ── 反模式（ma04 审计固化，每一条都是真实犯过的错）── */
export const antiPatterns = [{"id":"AP1","name":"一根导线串多个网络","severity":"hard","evidence":"ma04 S1.esch2：2 条 WIRE，其中 1 条含 249 段、承载 12 个不同网名","rule":"一根 wire 只承载一个网络，段数 ≤8；跨模块连接改用网络标签"},{"id":"AP2","name":"GND 用实体走线代替铺铜","severity":"hard","evidence":"ma04 PCB：GND 走线 79 段、POUR 0 / POURED 0；地阔星 POUR 4 / POURED 4","rule":"GND 一律用铺铜连通；每铜层建 POUR 并 rebuild 出非空填充"},{"id":"AP3","name":"电源线未加粗","severity":"hard","evidence":"ma04：GND/3V3/P5V 全部 9.78mil，与信号线同宽；地阔星电源 20~30mil","rule":"电源主干 ≥20mil，按域分档；布线器必须从规则表读线宽，不得恒定值"},{"id":"AP4","name":"无泪滴","severity":"hard","evidence":"ma04：TEARDROP 0；地阔星 161","rule":"线-孔、线-盘交界补泪滴，覆盖率 ≥95%"},{"id":"AP5","name":"超微段堆积","severity":"hard","evidence":"ma04：<0.02mm 微段占 14.9%（阈值 <1%，工程师板 0）","rule":"布线输出做共线合并 + 网格吸附；超微段 <1%"},{"id":"AP6","name":"无丝印文字","severity":"hard","evidence":"ma04：STRING 0 条；地阔星 96 条","rule":"接口名 / 电源名 / 板名必须有功能丝印"},{"id":"AP7","name":"规则选择器全空绑定","severity":"hard","evidence":"ma04：RULE_SELECTOR 108 条全部空绑定；地阔星 53 条逐网络真绑定","rule":"空 selector 数 = 0，每条规则必须绑到具体网络"},{"id":"AP8","name":"空网络焊盘","severity":"hard","evidence":"ma04：121 个焊盘中 33 个 padNet=\"\"（地阔星 3 个）→ 触发 Netlist Error","rule":"空网络焊盘 ≤5（工程师板 3 个）；布线前逐个焊盘赋网络"},{"id":"AP9","name":"走线贴板边","severity":"hard","evidence":"ma04：0.32mm（嘉立创下限 0.3mm，只差 0.02mm）；地阔星 0.98mm","rule":"走线到板边净距 ≥0.5mm，推荐 1.0mm"},{"id":"AP10","name":"GND 缝合孔缺失","severity":"hard","evidence":"ma04：0 孔/cm²；地阔星 4.3 孔/cm²","rule":"GND 缝合孔 ≥3 孔/cm²，最近邻中位 ≤2.0mm"}];

/* ── 原则（供 acp_rule 注入，上限 50 条 × 300 字符）── */
export const principles = [{"id":"F01","text":"禁止自己写 EDA 脚本绕过流水线，所有操作走 eda_ 工具。绕过的结果不算完成。"},{"id":"F02","text":"动手前先读状态（eda_status），被压缩过也要先读，不要凭记忆续做。"},{"id":"F03","text":"每步只做工具返回的 next 指定的动作，不要跳步，不要并行做后续步骤。"},{"id":"F04","text":"器件型号、引脚号、封装拿不准就问，不要猜。猜错要整块板重做。"},{"id":"F05","text":"没跑过的检查一律标 NOT_VERIFIED，不得折算成通过；唯一结论来源是原生 DRC 与收据，不是规则文档。"},{"id":"F06","text":"收据是 FAILED 就是没完成，不许报成完成。"},{"id":"S01","text":"逐引脚网表必须与设计意图完全一致，这是第一门禁。单根导线只承载一个网络；每线组段数、每页导线总长按 rules.topology 阈值，超限说明拓扑画错了，不是画得难看。"},{"id":"S02","text":"导线端点必须落在引脚端点上，不能只搭边。"},{"id":"S03","text":"禁止跨网端点压线（T 型误连）。"},{"id":"S04","text":"原理图 DRC 的 error 必须为 0。"},{"id":"S05","text":"跨页跨块网络用 Global Net Name，且逐引脚一致。"},{"id":"S06","text":"按功能分模块摆放：模块内器件靠近，模块之间留空隙，不要全板平铺。跨模块连接用网络标签，禁长线横穿整页。同分区≥2脚的网实线直连成链（主干+T支），小器件不由标签拆散。"},{"id":"S07","text":"网络名只用大写字母、数字、下划线；电源写 3V3/5V，不写 3.3V。"},{"id":"S08","text":"差分对用 _P/_N 后缀；低有效信号加 _N 后缀。"},{"id":"C01","text":"去耦电容靠近它服务的电源管脚放置，距离按 rules 的 decouplingPadToPinMax。"},{"id":"C02","text":"去耦电容的地脚靠近地过孔，保证短返回路径。"},{"id":"C03","text":"晶振靠近芯片时钟管脚，负载电容贴晶振两侧。"},{"id":"C04","text":"晶振下方不走信号线，周围加地孔屏蔽。"},{"id":"C05","text":"连接器靠板边，电源链一线式排列（输入左、输出右）。"},{"id":"C06","text":"芯片、晶振下方要有完整地平面。"},{"id":"C07","text":"模拟与数字分区，敏感模拟远离开关电源和高速时钟。"},{"id":"C08","text":"摆放问题不要指望布线补救。先摆好再布。"},{"id":"P01","text":"每层 PCB 都要铺铜；双层板顶底层都铺 GND。"},{"id":"P02","text":"GND 默认仅铺铜，不生成普通地线或自动短线扇出；最终铜箔及冷开 DRC 必须独立验收。"},{"id":"P03","text":"铺铜连接：GND 与电源用 DIRECT 实心，信号焊盘可短辐条。"},{"id":"P04","text":"铺铜用 SOLID，禁止死铜孤岛。"},{"id":"P05","text":"缝合孔成阵列：密度与最近邻间距按 rules 的 gndStitch 阈值。"},{"id":"P06","text":"四层板优先保留连续参考地层；电源铜区须按实际叠层/电压域规划，未实现铜区创建与验证时不得宣称完成。"},{"id":"P07","text":"分地只在网表真的出现 AGND/DGND/PGND 时做，不要主动分。"},{"id":"P08","text":"铺铜覆盖率不能只是名义上的：每铜层要有实际填充且孤岛为 0。静态 POUR 边框不算铺铜，必须有填充。"},{"id":"R01","text":"电源逐段达到项目目标线宽；默认20mil不是载流证明，收颈须限定焊盘、层、最小宽度、位置和累计长度。"},{"id":"R02","text":"信号线宽按 rules 的 signalWidthMin，全板档位不超过 2 个。"},{"id":"R03","text":"45 度拐角优先，禁 90 度直角与锐角；锯齿角要压到阈值以下。"},{"id":"R04","text":"微段与平均段长按 rules 的阈值，布线输出要做共线合并与网格吸附。反例：超微段（<0.02mm）占比过高 = 布线器在原地抖动，不是真在布线。"},{"id":"R05","text":"走线端点必须落在焊盘中心，偏差按 rules 的阈值。"},{"id":"R06","text":"过孔规格统一，数量不超过 rules 的上限；过孔到走线满足间距。"},{"id":"R07","text":"泪滴覆盖全部适用线-孔、线-盘出口，逐交界验证实际渐缩铜形；净空不足和缺证据不得豁免。"},{"id":"R08","text":"禁止无用途绕行、折返和短桩。"},{"id":"R09","text":"差分对同宽、等距、成对拐弯、同过孔数、同层序。"},{"id":"R10","text":"等长组必须有真实约束，否则删掉，不要留有名无实的组。"},{"id":"R11","text":"走线到板边保持净距，按 rules 的 trackToEdge 阈值。"},{"id":"K01","text":"丝印不得压焊盘，净距按 rules 的 silkToPadMin。"},{"id":"K02","text":"位号字高与笔画全板统一，净距按 rules 的 designator 阈值。"},{"id":"K03","text":"丝印不得填充元器件中心，位号放本体旁边。"},{"id":"K04","text":"接口、电源、板名要有功能丝印标注。零丝印文字是硬缺陷：焊接时无法辨认 GND/SWD 等关键位置。"},{"id":"M01","text":"线宽间距按铜厚取值：1oz 外层最小 0.10mm，内层 0.09mm。"},{"id":"M02","text":"过孔孔径与环宽满足能力表下限；小孔会加价，非必要不用。"},{"id":"M03","text":"三层以上的板，外层铜只能 1oz 或 2oz。"},{"id":"M04","text":"标准工艺不做盲埋孔，只能用通孔。"},{"id":"M05","text":"板尺寸、层数、铜厚必须落在嘉立创能力表范围内。"}];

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
      if (!/^[A-Za-z]+\d+\.\w+$/.test(String(p))) add('PRE-08', 'error', '引脚格式非法: ' + p + '（应为 REF.PIN）');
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
