/**
 * normalize.mjs —— 把「只有选型 + 网表」的新契约补全成下游阶段能直接吃的电路 JSON。
 *
 * 背景：原来的电路 JSON 要求 components[].x/y 与 pcb.positions 逐个手填，
 *       换一块板就全部作废。这里在流水线入口把缺的坐标用算法补上：
 *         · PCB   —— autoPlace()（固定件先占位 + 偏好检查 + 有界合法搜索）
 *         · 原理图 —— 按功能块分行摆放，块内等距铺开（保守留间距，避免压线）
 *
 * 已经带齐坐标也重新检查；生成初值与显式偏好分开，固定件禁止末尾覆盖。
 */
import { autoPlace, estimateOutline, estimateSize } from '../../scripts/pcb-auto-place.mjs';
import { layoutRegions } from './sch-regions.mjs';
import { validateNetNames, PAGE_W, PAGE_H } from './netlabels.mjs';
import { routePlan } from './route-plan.mjs';
import { projectPlan } from './project-plan.mjs';

/** 是否需要补原理图坐标。 */
export function needsSchCoords(circuit) {
  return (circuit.components || []).some((c) => !Number.isFinite(c.x) || !Number.isFinite(c.y));
}

/** 是否需要补 PCB 坐标。 */
export function needsPcbCoords(circuit) {
  const p = circuit.pcb || {};
  return !p.positions || (circuit.components || []).some((c) => !p.positions[c.ref]);
}

/** 是否需要补板框。 */
export function needsOutline(circuit) {
  const o = circuit.pcb && circuit.pcb.outline;
  return !Array.isArray(o) || o.length < 8;
}

/** 把 {minX,minY,maxX,maxY} 转成嘉立创多边形点序列：x0,y0,'L',x1,y1,...,x0,y0 */
export function outlineToPolygon({ minX, minY, maxX, maxY }) {
  return [minX, minY, 'L', maxX, minY, maxX, maxY, minX, maxY, minX, minY];
}

/**
 * 原理图坐标：分级 + 中心扩散 + 功能分区（2026-10-15 改版）。
 *  · 先判主控（连网最多）放页中心，其余功能模块按 tier 由内向外扩散；
 *  · 模块内器件 60u 栅格成组，不再从左上角行优先平铺；
 *  · 同时产出 regions（功能框 + 区域标题），交给 03-place.js 落到 EDA。
 * 单位 10mil（与 schema 一致）。
 */
export function layoutSchematicCoords({ components, nets, options = {}, groups = null }) {
  const r = layoutRegions({ components, nets, pageW: PAGE_W, pageH: PAGE_H, groups, options });
  return { pos: r.pos, blocks: r.blocks, regions: r.regions };
}

/**
 * 主入口：补全电路。返回新对象，不修改入参。
 * @param {object} circuit 新契约或老契约
 * @param {object} opts    { footprints, outline, placeOptions }
 */
export function normalizeCircuit(circuit, opts = {}) {
  const out = JSON.parse(JSON.stringify(circuit));
  const comps = out.components || [];
  const nets = (out.nets || out.expectGroups || []).map((n) => ({ name: n.name, pins: n.pins }));
  const log = [];
  const placementErrors=[];
  const initialPlan = projectPlan(out);
  if (initialPlan.errors.length) return { circuit: out, log, errors: initialPlan.errors };

  if (needsSchCoords(out)) {
    /* 分区语义（可选）：电路描述里声明 regionGroups 时用声明的功能电路，
       否则走按 tier 锚点自动分块。几何仍由算法算，工作流不含任何工程的写死坐标。 */
    const groups = Array.isArray(out.regionGroups) ? out.regionGroups : null;
    const { pos, blocks, regions } = layoutSchematicCoords({ components: comps, nets, options: opts.schOptions, groups });
    for (const c of comps) { const p = pos.get(c.ref); if (p) { c.x = p[0]; c.y = p[1]; } }
    out.regions = regions;
    log.push('原理图坐标自动布局（分级+中心扩散' + (groups ? '+声明分区' : '') + '）：' + blocks.length + ' 块 / ' + comps.length
      + ' 器件 / ' + regions.length + ' 个功能框');
  }

  /* 页面尺寸写进电路参数：03-place.js 在 EDA 侧 eval 执行、拿不到 rules 模块，
     只能从 args 里读，所以这里显式带上（换 A3 纸时随之变化）。 */
  out.page = out.page || { w: PAGE_W, h: PAGE_H };

  out.pcb = out.pcb || {};
  const locked=new Set(out.pcb.lockedRefs||[]);
  const priorSources=out.pcb.positionSources||{},inputPositions=out.pcb.positionPreferences||out.pcb.positions||{};
  const preferences=Object.fromEntries(Object.entries(inputPositions).filter(([ref])=>locked.has(ref)||priorSources[ref]!=='generated_seed'));
  // A new mechanical lock takes precedence over an older seed marker.
  for(const ref of locked)if(out.pcb.positions?.[ref])preferences[ref]=[...out.pcb.positions[ref]];
  out.pcb.positionPreferences=JSON.parse(JSON.stringify(preferences));
  out.pcb.positionSources=Object.fromEntries(comps.map(c=>[c.ref,locked.has(c.ref)?'mechanical_fixed':preferences[c.ref]?'user_preferred':'generated_seed']));
  let outline = null;
  const estimatedOutline=needsOutline(out);
  // A frame supplied in this call is fixed; cached flags cannot expand it.
  out.pcb.outlineEstimated=estimatedOutline;
  if (needsOutline(out)) {
    /* 必须把 nets 一起传进去：estimateOutline 靠功能分块算实际铺开尺寸，
       不传 nets 只能退回面积开方，板框会估成正方形、把布线通道挤没。 */
    outline = estimateOutline({ comps, nets, footprints: opts.footprints || {} });
    out.pcb.outline = outlineToPolygon(outline);
    /* 标记“板框是估算的”：EDA 侧可按排针等机械结构重定板框；调用方给的板框不会被改 */
    out.pcb.outlineEstimated = true;
    log.push('板框自动估算：' + ((outline.maxX - outline.minX) / 39.3701).toFixed(1)
      + '×' + ((outline.maxY - outline.minY) / 39.3701).toFixed(1) + ' mm');
  }

  if (comps.length) {
    if (!outline) {
      /* 老契约自带板框、但没带 pcb.positions 时，要从板框真实解析包围盒。
         修复：此前 maxY 写死 0 —— 只要板框 y 全为负（老 JSON 常见写法），
         就会算出高度为 0 甚至反向的板，autoPlace 把每个器件都挤到一条线上。 */
      const o = out.pcb.outline.filter((v) => typeof v === 'number');
      const xs = o.filter((_, i) => i % 2 === 0), ys = o.filter((_, i) => i % 2 === 1);
      if (!xs.length || !ys.length) throw new Error('PCB 板框无法解析出包围盒');
      outline = { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
    }
    /* 板框是本函数估算的（不是调用方指定的机械尺寸）→ 允许布局在放不下时自动放大板框，
       避免器件被边界卡住留下重叠；调用方显式给了 pcb.outline 时不会走到这个分支。 */
    const r = autoPlace({ comps, nets, footprints: opts.footprints || {}, outline,pcb:out.pcb,
      fixedPositions:Object.fromEntries(Object.entries(preferences).filter(([ref])=>locked.has(ref))),
      preferredPositions:Object.fromEntries(Object.entries(preferences).filter(([ref])=>!locked.has(ref))),
      rotations:out.pcb.rotations||{},componentLayers:out.pcb.componentLayers||{},
      options: { ...(opts.placeOptions || {}), allowOutlineGrow: estimatedOutline } });
    out.pcb.positions = {};
    // Do not round again or overwrite fixed points after collision checking.
    for (const [ref, p] of r.positions) out.pcb.positions[ref] = [...p];
    out.pcb.seedLayout={ok:r.ok,scope:r.diagnostics.geometryScope,diagnostics:r.diagnostics};
    if(!r.ok){
      const reason='布局有界搜索未找到完整合法位置: '+JSON.stringify({conflicts:r.diagnostics.conflicts,outside:r.diagnostics.outside,unplacedRefs:r.diagnostics.unplacedRefs});
      if(out._provenance?.source==='existing-schematic-netlist'&&r.diagnostics.estimatedRefs.length){
        out.pcb.positions=JSON.parse(JSON.stringify(preferences));
        out.pcb.seedLayout.status='DEFERRED_NATIVE_GEOMETRY';log.push(reason+'；尺寸仅为估算，导入后须按真实封装重新规划');
      }else placementErrors.push(reason);
    }
    /* 板框必须按【布局实际用的】边界写回：布局可能为了消除重叠而放大板框，
       旧写法 `if (!out.pcb.outline)` 在"先估算板框、后自动布局"的路径上恒为假，
       会把放大后的板框丢掉 → 器件被放到估算框之外。 */
    if (out.pcb.outlineEstimated === true) out.pcb.outline = outlineToPolygon(r.outline);
    log.push('PCB 初始规划：'+(r.ok?'规划完成':'未完成')+' / '+r.diagnostics.geometryScope+' / 固定件先占位 / 偏好调整 '+r.diagnostics.adjustments.length);
  }

  /* ── 连线/标签计划（2026-10-16 连线与标签纪律改造 W1/L1）──
     routePlan 纯离线、电路无关：同分区 ≥2 脚的网（GND 除外）计划实线组（主干+T 支线），
     标签只给白名单（跨区链头/孤立脚/电源与地）。03-place.js 消费 routePlan 画实线；
     不再"每引脚一签"（旧行为实测 76 个标签才换 1 条实线，是"51R 被两头拆开"的根因）。 */
  const rp = routePlan({ components: comps, nets, regions: out.regions || [] });
  out.routePlan = rp;
  /* expectGroups 必须在任何提前返回之前就位：下游 05-pcb 直接读它算引脚总数，
     旧写法把它放在名称校验之后，一旦网络名有问题就会返回一个缺 expectGroups 的
     半成品电路，下游拿到 undefined.reduce 崩在无关的位置。 */
  if (!out.expectGroups && out.nets) out.expectGroups = out.nets;
  const nameFindings = validateNetNames(nets);
  const nameErrors = nameFindings.filter((x) => x.severity === 'error');
  if (nameErrors.length) {
    return { circuit: out, log, errors: nameErrors.map((x) => x.rule + ' ' + x.message) };
  }
  /* 电源/地：**不再生成 flag**（2026-10-15 三次真跑的最终定论）
     · 只放 1 个 flag → 引脚悬空，DRC CHECKFLOATPIN ×27
     · 每引脚 1 个 flag → 悬空归零，但电源网仍不进网表
     · 加 flag 且同时有 netLabel → DRC FLAGTONET ×2（两者冲突）
     工程师板（地阔星 core.esch2）68 个 COMPONENT 里 0 个 netflag，
     133 个 NET 标注全部挂在 WIRE 上 —— 纯靠 netLabel。
     故 flags 一律为空数组；保留字段是为了兼容老契约里已有的 flags。 */
  const existingFlags = Array.isArray(out.flags) ? out.flags : [];
  out.flags = existingFlags;
  /* 网络标签：以 wires 形式交给 03-place.js —— 只注入 routePlan 白名单里的引脚
     （单点 path = 只放同名标签不画线；实线组引脚不在其中）。 */
  if (!Array.isArray(out.wires) || !out.wires.length) {
    out.wires = rp.labels.map((l, i) => ({
      id: 'nl-' + i + '-' + l.net,
      netLabel: l.net,
      path: [l.pin],
      /* 单点路径 = 该引脚放一个同名标签，不画线；03-place 按 netLabel 分支处理 */
    }));
  }
  log.push('连线计划（W1/L1 纪律）：实线组 ' + rp.stats.groups + ' 个（' + rp.stats.wiredPins + ' 脚）· 标签 '
    + rp.stats.labels + ' 个（白名单：跨区链头/孤立脚/地）· 标签占比 ' + rp.stats.ratio);

  /* expectGroups 与 nets 统一：下游 stage04 用 expectGroups 做逐引脚验收 */
  if (!out.expectGroups && out.nets) out.expectGroups = out.nets;

  const plan = projectPlan(out);
  out.pcb.layers = plan.layerPlan.selected;
  out.pcb.boardProfile = plan.boardProfile;
  out.pcb.groundNets = plan.groundNets;
  out.pcb.connectors = plan.connectors;
  out.projectPlan = plan;
  log.push('项目策略：' + plan.layerPlan.selected + ' 层 / ' + plan.boardProfile + ' / ' + plan.groundStrategy);
  const errors=[...placementErrors,...plan.errors];
  return { circuit: out, log, ...(errors.length ? { errors } : {}) };
}
