import {placementPolicy,apiPlacementNode,moveApiPads,evaluatePlacement} from '../workflow/lib/placement-geometry.mjs';
import {placementIntentPolicy,evaluatePlacementIntent,validatePlacementIntentRefs} from '../workflow/lib/placement-intent.mjs';
import {layoutRegularityPolicy,createLayoutRegularityContext,assessRegularityPlacement} from '../workflow/lib/layout-regularity.mjs';
/**
 * guard.mjs —— 统一的动作准入检查（M2 / UR-09 / 设计文档 8.1）
 *
 * 唯一目的：让「选算法候选」和「AI 自定义坐标/路径」走**同一套**判断，
 * 不允许候选绕过规则，也不允许自定义动作附带 skipChecks 之类参数。
 *
 * 检查分三类，返回结果互不替代：
 *   HARD   必须全通过，否则动作被拒绝
 *   SOFT   只影响候选排序，不阻断执行
 *   PENDING 当前动作未执行或尚未实现的整板要求（泪滴、Diff/等长……），
 *           显式标 pending，不能删除、不能假装通过
 *
 * 单位：mil。规则来源标注在 rules.source，缺省值一律标为 default-conservative，
 * 不得被当成「经工程验证的电气依据」。
 */
import {
  segmentSegmentDistance, rectSegmentDistance, circleRectDistance,
  padPolygon, pointInPolygon, padSegmentDistance, circlePadDistance,padLayerCompatible,pointSegmentDistance,
} from './geometry.mjs';
import {fanoutChecks,boundNativeHoleGeometry,needsNativeHoleBinding} from './fanout.mjs';
import {placementImpact} from './impact.mjs';
import {copperBoundaryCheck} from '../scripts/pcb-copper-boundary.mjs';
import {segmentStyleChecks} from './routing-quality.mjs';
import {routingStylePolicy} from '../workflow/lib/routing-style-policy.mjs';
import { COORD_SOURCES,ProtocolError } from './protocol.mjs';
import {postViaNeckAllowance,postViaNeckBudgetTotals} from '../scripts/pcb-post-via-neck.mjs';

/* ── 规则装配 ─────────────────────────────────────────────────── */

/**
 * 从项目约束构造检查规则。
 * 约束来自任务绑定的 constraints 文件（与旧入口同一份 JSON），
 * 字段口径沿用 WORKFLOW.md：signalWidthMil / netWidths / powerNets[].widthMil /
 * clearance / groundNets / gndByPour。未给出的项用保守缺省并明确标注来源。
 */
export function buildRules(constraints = {}) {
  const pcb = constraints.pcb || constraints;
  const placement=placementPolicy(pcb);
  layoutRegularityPolicy(pcb);
  const netWidths = {};
  if (pcb.netWidths && typeof pcb.netWidths === 'object') {
    for (const [k, v] of Object.entries(pcb.netWidths)) if (Number.isFinite(Number(v))) netWidths[k] = Number(v);
  }
  const powerNets = {};
  for (const p of pcb.powerNets || []) {
    if (p && typeof p.name === 'string' && Number.isFinite(Number(p.widthMil))) powerNets[p.name] = Number(p.widthMil);
  }
  /* 已声明的电源局部颈缩例外（WORKFLOW.md powerNets[].neckExceptions）：
     仅限指定焊盘、指定层、不低于 minWidthMil、端点均在 maxDistanceMil 内、
     累计窄线长度不超过 maxLengthMil。字段不全的条目不生效（不猜测）。 */
  const neckExceptions = {};
  for (const p of pcb.powerNets || []) {
    if (!p || typeof p.name !== 'string' || !Array.isArray(p.neckExceptions)) continue;
    const list = p.neckExceptions.filter((e) => e && typeof e.pad === 'string' && e.pad.includes('.')
      && [e.minWidthMil, e.maxDistanceMil, e.maxLengthMil, e.layer].every((v) => Number.isFinite(Number(v))));
    if (list.length) neckExceptions[p.name] = list.map((e) => ({ pad: e.pad, layer: Number(e.layer),
      minWidthMil: Number(e.minWidthMil), maxDistanceMil: Number(e.maxDistanceMil), maxLengthMil: Number(e.maxLengthMil), reason: e.reason || null,
      ...(e.postVia?{postVia:structuredClone(e.postVia)}:{}) }));
  }
  for(const item of [...(pcb.signalNeckExceptions||[]),...(pcb.groundNeckExceptions||[])])if(item&&typeof item.net==='string'&&Array.isArray(item.exceptions))
    neckExceptions[item.net]=item.exceptions.map(e=>({...e}));
  const groundNets = new Set([...(pcb.groundNets || []), ...(pcb.gndByPour === false ? [] : pcb.groundNets || [])].map(String));
  const declared = [
    Number.isFinite(Number(pcb.signalWidthMil)),
    Object.keys(netWidths).length > 0,
    Object.keys(powerNets).length > 0,
    Number.isFinite(Number(pcb.clearanceMil)),
    Number.isFinite(Number(pcb.edgeClearanceMil)),
    Number.isFinite(Number(pcb.componentGapMil)),
  ];
  const anyDeclared = declared.some(Boolean);

  return {
    source: anyDeclared ? 'project-constraints' : 'default-conservative',
    connectorRefs: (pcb.connectors || []).map(x=>x.ref),
    roleContext: {groundNets:pcb.groundNets||[],powerNets:pcb.powerNets||[],netRoles:pcb.netRoles||{}},
    regularityCircuit:{pcb,components:constraints.components,nets:constraints.nets},
    placementIntent:placementIntentPolicy(pcb),
    ...(placement.edgeMountPolicy?{edgeMountPolicy:placement.edgeMountPolicy}:{}),
    ...(placement.preferredConnectorPolicy?{preferredConnectorPolicy:placement.preferredConnectorPolicy}:{}),
    signalFanout:pcb.signalFanout||false,
    routingStyle:routingStylePolicy(pcb),
    /* Ground access reservations are layout-stage facts even when no signal escape plan is declared. */
    groundAccess:pcb.groundAccess??(pcb.groundPour?{widthMil:pcb.groundPour.accessWidthMil,minExtensionMil:pcb.groundPour.minExtensionMil,maxExtensionMil:pcb.groundPour.maxExtensionMil,stepMil:pcb.groundPour.stepMil,...(pcb.groundPour.inPadVias?{inPadVias:pcb.groundPour.inPadVias}:{})}:false),
    groundPour:pcb.groundPour||null,
    projectPlacementRequired:!!(pcb.layoutServices?.length||pcb.headerChannel||pcb.peripheralRows?.length||pcb.escapeBandHardMil||pcb.escapeBandMil||pcb.escapeCorridors||pcb.signalFanout||pcb.groundAccess||placement.edgeMountPolicy),
    /** 信号目标线宽（未声明时用 8mil 的保守缺省，属项目选择而非电气结论） */
    signalWidthMil: Number(pcb.signalWidthMil) || 8,
    netWidths,
    powerNets,
    neckExceptions,
    groundNets,
    gndByPour: pcb.gndByPour !== false,
    /** 铜—铜净空（导线与异网铜/焊盘/过孔） */
    clearanceMil: Number(pcb.clearanceMil) || 6,
    /** 铜到板边最小内缩 */
    edgeClearanceMil: placement.edgeClearanceMil,
    /** 器件外框之间的最小间距 */
    componentGapMil: placement.componentGapMil,
    /** 过孔缺省尺寸（可与工程物理约束对齐） */
    viaDiameterMil: Number(pcb.viaDiameterMil) || 24,
    viaHoleMil: Number(pcb.viaHoleMil) || 12,
    /** 允许写入的铜层 */
    copperLayers: pcb.layers === 2 ? [1, 2] : pcb.layers === 4 ? [1, 2, 15, 16] : null,
    /** 工程显式保留为整层平面的铜层：不接受新的走线（过孔贯穿不受限，铺铜另由地铜计划处理） */
    planeLayers: Array.isArray(pcb.planeLayers) ? [...new Set(pcb.planeLayers.map(Number).filter((n) => [1, 2, 15, 16].includes(n)))] : [],
    notes: anyDeclared
      ? []
      : ['约束文件未声明线宽/净空，本次使用 default-conservative 缺省值；该值不是本工程的电气设计依据'],
  };
}

/** 某网络的目标线宽 */
export function targetWidth(net, rules) {
  const n = String(net || '');
  if(rules.requiredRouting){
    const width=rules.requiredRouting.routeWidths?.[n];
    if(!Object.prototype.hasOwnProperty.call(rules.requiredRouting.routeWidths||{},n)||!Number.isFinite(width)||width<=0)
      throw new ProtocolError('CONSTRAINT_VIOLATION','网络未绑定有效必需目标线宽：'+n);
    return {widthMil:width,source:'required-contract',role:rules.requiredRouting.roles[n]?.role};
  }
  if (rules.netWidths[n] !== undefined) return { widthMil: rules.netWidths[n], source: 'netWidths' };
  if (rules.powerNets[n] !== undefined) return { widthMil: rules.powerNets[n], source: 'powerNets' };
  return { widthMil: rules.signalWidthMil, source: 'signalWidthMil' };
}

/** 按 "位号.焊盘号" 在板上找到该网络的焊盘；找不到返回 null */
export function findNetPad(board, net, padRef) {
  const i = String(padRef).lastIndexOf('.');
  if (i <= 0) return null;
  const ref = padRef.slice(0, i), num = padRef.slice(i + 1);
  const c = (board.components || []).find((x) => x.ref === ref);
  const p = c?.pads?.find((q) => String(q.padNumber) === num && String(q.net || '') === String(net));
  return p ? { ref, padNumber: num, x: p.x, y: p.y } : null;
}

/** 某焊盘（anchor）是否为该网声明的颈缩例外焊盘；返回例外条目或 null */
export function neckExceptionAt(rules, net, anchor) {
  if (!anchor || anchor.kind !== 'pad') return null;
  return (rules.neckExceptions?.[net] || []).find((e) => e.pad === anchor.ref + '.' + anchor.padNumber) || null;
}

/**
 * 低于目标线宽的线段是否落在已声明颈缩例外内。
 * 累计长度统计同网同层、低于目标宽度、两端都在该焊盘 maxDistanceMil 内的既有导线。
 */
export function neckAllowance(board, seg, rules, net, w, targetMil) {
  const len = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
  const exceptions=rules.neckExceptions?.[net]||[],sharedPads=new Set(exceptions.filter(e=>e.postVia).map(e=>e.pad));
  if(sharedPads.size){
    const data={layers:copperLayerSet(rules,board),planeLayers:rules.planeLayers??[],
      pads:(board.components||[]).flatMap(c=>(c.pads||[]).map(p=>({...p,ref:c.ref,num:String(p.padNumber),layer:p.layerId,
        hw:(p.w??p.hw*2)/2,hh:(p.h??p.hh*2)/2,ang:p.rotationDeg??0}))),
      lines:(board.lines||[]).map(l=>({...l,layer:l.layerId,w:l.widthMil})),
      vias:(board.vias||[]).map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}))};
    const bounded=postViaNeckAllowance(data,{...seg,layer:seg.layerId,w},{net,widthMil:targetMil,exceptions});
    if(bounded)return bounded;
  }
  for (const e of rules.neckExceptions?.[net] || []) {
    if(sharedPads.has(e.pad))continue;
    if (e.layer !== Number(seg.layerId) || w + 1e-6 < e.minWidthMil) continue;
    const pad = findNetPad(board, net, e.pad);
    if (!pad) continue;
    const within = (x, y) => Math.hypot(x - pad.x, y - pad.y) <= e.maxDistanceMil + 1e-6;
    if (!within(seg.x1, seg.y1) || !within(seg.x2, seg.y2)) continue;
    const used = (board.lines || []).filter((l) => String(l.net || '') === net && Number(l.layerId) === e.layer
      && Number(l.widthMil) + 1e-6 < targetMil && within(l.x1, l.y1) && within(l.x2, l.y2))
      .reduce((s, l) => s + Math.hypot(l.x2 - l.x1, l.y2 - l.y1), 0);
    if (used + len <= e.maxLengthMil + 1e-6) {
      return { pad: e.pad, layer: e.layer, minWidthMil: e.minWidthMil, usedMil: round(used), segmentMil: round(len),
        maxLengthMil: e.maxLengthMil, maxDistanceMil: e.maxDistanceMil, reason: e.reason };
    }
  }
  return null;
}

export function postViaNeckBudgetChecks(board,rules,nets){
  const checks=[];
  for(const net of new Set(nets)){
    const exceptions=rules.neckExceptions?.[net]??[];if(!exceptions.length)continue;
    const widthMil=targetWidth(net,rules).widthMil,violations=[];
    for(const line of (board.lines||[]).filter(l=>l.net===net&&l.widthMil<widthMil-1e-6)){
      if(!neckAllowance({...board,lines:board.lines.filter(l=>l!==line)},line,rules,net,line.widthMil,widthMil))
        violations.push({id:line.id,layerId:line.layerId,widthMil:line.widthMil,x1:line.x1,y1:line.y1,x2:line.x2,y2:line.y2});
    }
    if(violations.length)checks.push({rule:'NECK_FINAL_WIDTH',status:'FAIL',net,violations,
      message:'Final copper invalidates an existing bounded neck width or cumulative length'});
    if(!exceptions.some(e=>e.postVia))continue;
    const data={layers:copperLayerSet(rules,board),planeLayers:rules.planeLayers??[],
      pads:(board.components||[]).flatMap(c=>(c.pads||[]).map(p=>({...p,ref:c.ref,num:String(p.padNumber),
        layer:p.layerId,hw:(p.w??p.hw*2)/2,hh:(p.h??p.hh*2)/2,ang:p.rotationDeg??0}))),
      lines:(board.lines||[]).map(l=>({...l,layer:l.layerId,w:l.widthMil}))};
    const total=postViaNeckBudgetTotals(data,{net,widthMil,exceptions});
    checks.push({rule:'POST_VIA_NECK_TOTAL',status:total.ok?'PASS':'FAIL',net,pads:total.checks,
      message:total.ok?undefined:'New copper exceeds an existing shared all-layer power neck budget'});
  }
  return checks;
}

export function isGroundNet(net, rules) {
  return rules.groundNets.has(String(net || ''));
}

/**
 * 实际可用铜层：以板子**实测**的铜层数为权威，约束里声明的 layers 只作为交叉核对。
 * 早期版本只看 constraints.layers，未声明时默认 [1,2,15,16]——在实测 2 层板上
 * 会放过内层导线（15/16），这是会写坏板的漏洞。
 */
export function copperLayerSet(rules, board) {
  const measured = Number(board?.copperLayers);
  if (Number.isFinite(measured) && measured > 0) {
    if (measured === 2) return [1, 2];
    if (measured >= 4) return [1, 2, 15, 16];
    return [1, 2]; /* 单层板按双面处理更保守，后续能力扩展再细分 */
  }
  /* 读不到实测层数时才退回约束，并明确这是降级判断 */
  return rules.copperLayers || [1, 2];
}

/* ── 检查结果容器 ─────────────────────────────────────────────── */

function checks() {
  const list = [];
  const add = (rule, status, detail) => list.push({ rule, status, ...detail });
  return {
    list,
    hard: (rule, ok, detail) => add(rule, ok ? 'PASS' : 'FAIL', detail || {}),
    soft: (rule, detail) => add(rule, 'INFO', detail || {}),
    pending: (rule, reason) => add(rule, 'PENDING', { reason }),
    failed: () => list.filter((c) => c.status === 'FAIL'),
    pendingList: () => list.filter((c) => c.status === 'PENDING'),
  };
}

/* ── 器件放置/移动检查 ────────────────────────────────────────── */

/**
 * 检查把一个器件放到 (x, y, rotationDeg, layerId) 是否可接受。
 *
 * board: 观察得到的板状态（含所有器件焊盘几何）
 * target: 目标器件（board.components 中的一项）
 * param: { x, y, rotationDeg, layerId }
 * 返回 { ok, checks, box, conflicts, softScore }
 */
export function checkPlacement(board, target, param, rules, { coordSourceOf = () => null } = {}) {
  const C = checks();
  const outline = board.outline || null;
  const impact=placementImpact(board,target),moving=Math.hypot(param.x-target.x,param.y-target.y)>.0002
    ||param.rotationDeg!==undefined&&Math.abs((((param.rotationDeg-target.rotationDeg)%360)+540)%360-180)>.0002
    ||param.layerId!==undefined&&param.layerId!==target.layerId;
  C.hard('WIRED_COMPONENT',!moving||impact.canMoveDirectly,{impact,message:impact.canMoveDirectly?undefined:'原位置仍有连接铜箔，不能直接移动器件；先按影响范围返工'});

  /* ① 锁定对象：任何来源都不得移动 */
  const src = coordSourceOf(target.ref) || COORD_SOURCES.GENERATED_SEED;
  const isLocked = target.locked === true || src === COORD_SOURCES.MECHANICAL_FIXED;
  C.hard('LOCKED_OBJECT', !isLocked, {
    ref: target.ref, locked: target.locked === true, coordSource: src,
    message: isLocked ? '机械锁定对象的坐标不得由动作修改' : undefined,
  });

  const node=apiPlacementNode(target),pose={x:param.x,y:param.y,rotation:param.rotationDeg??target.rotationDeg??0,layer:param.layerId??target.layerId??1};
  const result=evaluatePlacement((board.components||[]).map(apiPlacementNode),node,pose,outline,rules);
  const movedPads=moveApiPads(target,param),movedBox=result.box;
  const regularityContext=rules.layoutRegularityContext||createLayoutRegularityContext(board,rules.regularityCircuit||{pcb:rules.roleContext||{}},rules);
  C.soft('FUNCTIONAL_ROW_AND_SPACING',assessRegularityPlacement(regularityContext,target,param));
  if(rules.placementProjectCheck){
    const project=rules.placementProjectCheck(target.ref,pose);
    C.hard('PROJECT_PLACEMENT',project.ok,{geometry:project.geometry,project:project.project,incremental:project.incremental,incrementalProject:project.incrementalProject,reason:project.reason});
    if(project.project?.diagnostics?.length)C.soft('PROJECT_PLACEMENT_DIAGNOSTICS',{diagnostics:project.project.diagnostics});
    for(const pending of project.pending||[])C.list.push({...pending,status:'PENDING'});
  }else if(rules.projectPlacementRequired)C.hard('PROJECT_PLACEMENT',false,{message:'缺少绑定原生几何的完整工程布局检查'});
  const dTheta=pose.rotation-(target.rotationDeg??0);
  C.hard('PAD_GEOMETRY',!!movedBox,{padCount:movedPads.length,box:movedBox,rotatedBy:dTheta,
    message:movedBox?undefined:'目标器件读不到可信焊盘或外廓，禁止估算放行'});
  C.hard('BOARD_EDGE',result.boundary.ok,{
    insetMil:result.insetMil,requiredMil:rules.edgeClearanceMil,...(result.boundary.edgeMount?{edgeMount:result.boundary.edgeMount}:{}),message:result.insetMil===null?'缺少可信板框，不能确认板内放置':undefined});
  const hardConflicts=result.conflicts;
  C.hard('COMPONENT_COLLISION',!hardConflicts.length&&!result.unknown.length,{conflicts:hardConflicts,unknown:result.unknown});
  if(!movedBox)return {ok:false,checks:C.list,conflicts:hardConflicts,pending:C.pendingList(),box:null};

  const policy=rules.placementIntent||placementIntentPolicy(),references=validatePlacementIntentRefs(policy,(board.components||[]).map(c=>c.ref));
  if(policy.configured){
    C.hard('PLACEMENT_INTENT_INPUT',references.ok,references);
    const intent=evaluatePlacementIntent(policy,{...node,...pose,box:movedBox});
    C.hard('PLACEMENT_REGION',!intent.violations.some(v=>v.rule==='PLACEMENT_REGION'),{violations:intent.violations.filter(v=>v.rule==='PLACEMENT_REGION')});
    C.hard('PLACEMENT_KEEPOUT',!intent.violations.some(v=>v.rule==='PLACEMENT_KEEPOUT'),{violations:intent.violations.filter(v=>v.rule==='PLACEMENT_KEEPOUT')});
    C.soft('PLACEMENT_REGION_PREFERENCE',{preferences:intent.preferences,costMil:intent.costMil});
  }

  /* ⑤ 已有铜箔：器件移到已有导线/过孔上 = 破坏性改动，初版拒绝 */
  const copperHits = [];
  for (const l of board.lines || []) {
    const d = rectSegmentDistance(movedBox, l);
    if (d < 0.01) copperHits.push({ kind: 'line', net: l.net, id: l.id });
  }
  for (const v of board.vias || []) {
    if(impact.footprintViaIds.includes(v.id))continue;
    const d = circleRectDistance(v.x, v.y, (v.diameterMil || rules.viaDiameterMil) / 2, movedBox);
    if (d < rules.clearanceMil) copperHits.push({ kind: 'via', net: v.net, id: v.id, distanceMil: round(d) });
  }
  C.hard('EXISTING_COPPER', copperHits.length === 0, {
    hits: copperHits.slice(0, 20),
    message: copperHits.length ? '目标位置与已有铜箔重叠/过近；初版不做「移动已布线器件并自动重布」' : undefined,
  });

  /* ⑥ 装配面合法性 */
  if (param.layerId !== undefined) {
    const okLayer = [1, 2].includes(param.layerId);
    C.hard('COMPONENT_LAYER', okLayer, { layerId: param.layerId });
  }

  /* ⑦ 整板要求：本轮未实现的项显式 pending */
  C.pending('TEARDROP_AT_JOINT', '泪滴在最终收尾检查，本动作不做');
  C.pending('THERMAL_RELIEF', '热焊盘/回流路径未实现验证器');

  const failed = C.failed();
  return {
    ok: failed.length === 0,
    checks: C.list,
    pending: C.pendingList(),
    conflicts: hardConflicts,
    box: movedBox,
    movedPads,
    insetMil: result.insetMil===null?null:round(result.insetMil),
  };
}

/* ── 路径 / 导线检查 ──────────────────────────────────────────── */

/**
 * 检查一段导线是否可写入。
 * 判据：网络真实存在、线宽达标、不与异网铜/焊盘冲突、端点有意义。
 *
 * anchor 参数说明（折线路径的必要区分）：
 *   'both'（缺省）：两端都要接触同网铜 —— 对独立单段是正确要求
 *   'start' / 'end'：只检查一端 —— 折线的首段/末段
 *   'none'：都不检查 —— 折线的中间段（它们靠相邻段几何相连，本身不接任何铜）
 * 漏掉这个区分会把每个合法折线都误判成「孤立铜」。
 */
export function checkSegment(board, seg, rules, { requireNetMembership = true, anchor = 'both', allowGroundAccess = false, fanoutBoard = board } = {}) {
  const C = checks();
  C.list.push(...nativePrimitiveChecks(board,seg,rules));
  C.hard('NATIVE_SEGMENT_LENGTH', Math.hypot(seg.x2-seg.x1,seg.y2-seg.y1)>=0.6,
    {message:'Native write segments must be at least 0.6 mil; reshape the endpoint instead of adding a droppable stub'});
  const net = String(seg.net || '');
  const style=allowGroundAccess?[]:segmentStyleChecks(board,seg,rules);
  C.list.push(...style);
  if(style.find(c=>c.rule==='TRACE_GEOMETRY')?.status==='FAIL')return {ok:false,checks:C.list,pending:[],conflicts:[],padConflicts:[]};

  /* ① 网络归属：网络必须在板上真实存在（有焊盘） */
  const netPads = [];
  for (const c of board.components || []) {
    for (const p of c.pads || []) if (String(p.net || '') === net) netPads.push({ ref: c.ref, padNumber: p.padNumber, x: p.x, y: p.y, layerId: p.layerId, through: !!p.through });
  }
  if (requireNetMembership) {
    C.hard('NET_MEMBERSHIP', netPads.length > 0, {
      net, padCount: netPads.length,
      message: netPads.length ? undefined : '网络上没有任何焊盘；不接受凭空创建网络',
    });
  }

  /* ② 地网策略：默认不生成普通 GND LINE（沿用项目既有策略） */
  if (isGroundNet(net, rules) && rules.gndByPour && !allowGroundAccess) {
    C.hard('GROUND_STRATEGY', false, {
      net,
      message: '当前工程策略为 GND 走铺铜；普通地网 LINE 被拒绝。需要地连接请走 plan_ground/apply_pours',
    });
  }

  /* ③ 层合法性：按板子实测铜层判断，2 层板上不接受内层号 */
  const layers = copperLayerSet(rules, board);
  C.hard('SEGMENT_LAYER', layers.includes(Number(seg.layerId)), {
    layerId: seg.layerId, allowed: layers, copperLayersMeasured: board?.copperLayers ?? null,
  });
  if ((rules.planeLayers || []).length) {
    const reserved = rules.planeLayers.includes(Number(seg.layerId));
    C.hard('PLANE_LAYER_RESERVED', !reserved, { layerId: seg.layerId, planeLayers: rules.planeLayers,
      message: reserved ? '该层由工程声明为整层平面，不接受新走线；改用其他信号层' : undefined });
  }

  /* ④ 线宽达标 */
  const t = targetWidth(net, rules);
  const w = Number(seg.widthMil);
  const gpio=rules.gpio, fine=gpio?.fine.has(net);
  if(gpio&&gpio.paths.has(net))C.hard('GPIO_TOP_ONLY',seg.layerId===1&&w===gpio.paths.get(net).widthMil,{net});
  const fullWidth = Number.isFinite(w) && w + 1e-6 >= t.widthMil;
  /* 只有工程显式声明的颈缩例外才允许窄于目标；范围、层、最小宽度、累计长度逐项核对 */
  const neck = !fullWidth && Number.isFinite(w) ? neckAllowance(board, seg, rules, net, w, t.widthMil) : null;
  C.hard('TRACE_WIDTH', fullWidth || !!neck, {
    widthMil: w, requiredMil: t.widthMil, widthSource: neck ? 'neckException' : t.source,
    ...(neck ? { neckException: neck } : {}),
    message: !fullWidth && !neck && Number.isFinite(w)
      ? '线宽 ' + w + 'mil 低于该网目标 ' + t.widthMil + 'mil（' + t.source + '），且不在已声明颈缩例外范围内；不允许为布通偷偷缩线'
      : undefined,
  });

  /* ⑤ 与异网铜箔净空 */
  const conflicts = [];
  for (const l of board.lines || []) {
    if (String(l.net || '') === net && Number(l.layerId) === Number(seg.layerId)) continue;
    if (Number(l.layerId) !== Number(seg.layerId)) continue;
    const d = segmentSegmentDistance(seg, l) - (Number(l.widthMil) || 0) / 2 - w / 2;
    const requiredMil=fine&&gpio.fine.has(l.net)?gpio.trackGapMil:rules.clearanceMil;
    if (d < requiredMil) {
      conflicts.push({ kind: 'line', net: l.net, id: l.id, gapMil: round(d), requiredMil });
    }
  }
  for (const v of board.vias || []) {
    if (String(v.net || '') === net) continue;
    const d = pointSegmentDistanceToVia(v, seg) - (Number(v.diameterMil) || rules.viaDiameterMil) / 2 - w / 2;
    if (d < rules.clearanceMil) {
      conflicts.push({ kind: 'via', net: v.net, id: v.id, gapMil: round(d), requiredMil: rules.clearanceMil });
    }
  }
  C.hard('COPPER_CLEARANCE', conflicts.length === 0, { conflicts: conflicts.slice(0, 20) });

  /* ⑤b 原生合并风险：同网同层、近似平行且铜宽重叠的既有导线会被 EDA 合并或吸附，
     读回无法证明请求几何（F407 实测 READBACK_MISMATCH：共线重叠 58mil 后旧线被删）。
     这类段写前拒绝，候选应改为接到既有铜的端点或换路径；只是拒绝，不放宽任何规则。 */
  const mergeRisk = [];
  if(!allowGroundAccess) for (const l of board.lines || []) {
    if (String(l.net || '') !== net || Number(l.layerId) !== Number(seg.layerId)) continue;
    const r = parallelOverlap(seg, l);
    if (r && r.offsetMil < (w + (Number(l.widthMil) || 0)) / 2 && r.overlapMil > 0.5) {
      mergeRisk.push({ id: l.id, kind: 'OVERLAP', overlapMil: round(r.overlapMil), offsetMil: round(r.offsetMil) });
      continue;
    }
    /* 首尾相接且共线：任务 e op-16a23cc525842fc0e0ba9953 实测原生会把两段合并成一条并删除旧线，
       读回同样不可证。因此首尾共线延伸也拒绝；候选侧已先做共线化简避免自行产生此类段。 */
    if (collinearJoin(seg, l)) mergeRisk.push({ id: l.id, kind: 'COLLINEAR_JOIN' });
  }
  C.hard('NATIVE_MERGE_RISK', mergeRisk.length === 0, {
    conflicts: mergeRisk.slice(0, 10),
    message: mergeRisk.length ? '与同网同层既有导线平行重叠，原生会合并/吸附导致读回不可证；改接既有铜端点或换路径' : undefined,
  });

  /* ⑥ 与异网焊盘净空 */
  const padConflicts = [];
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      if (String(p.net || '') === net) continue;
      if(!padLayerCompatible(p,seg.layerId)) {
        if(!p.through&&![1,2,12,15,16].includes(Number(p.layerId)))
          padConflicts.push({ref:c.ref,padNumber:p.padNumber,reason:'UNKNOWN_PAD_LAYER',layerId:p.layerId});
        continue;
      }
      /* 按真实铜形（原生多边形）计算；旋转焊盘的轴对齐外接框会把相邻引脚误判为冲突 */
      const d = padSegmentDistance(p, seg) - w / 2;
      const requiredMil=fine&&gpio.fine.has(p.net)&&c.ref===gpio.ballRef&&p.layerId===1&&!p.through&&p.shape==='ELLIPSE'&&p.w===p.h
        ?gpio.ballGapMil:rules.clearanceMil;
      if (d < requiredMil) {
        padConflicts.push({ ref: c.ref, padNumber: p.padNumber, net: p.net, gapMil: round(d), requiredMil });
      }
    }
  }
  C.hard('PAD_CLEARANCE', padConflicts.length === 0, { conflicts: padConflicts.slice(0, 20) });

  /* ⑦ 端点有效性：按 anchor 策略检查是否接触同网铜（避免无用途的孤立铜） */
  if (anchor !== 'none') {
    const startOk = anchor === 'end' ? null : endpointAnchored(seg.x1, seg.y1, net, board, seg.layerId);
    const endOk = anchor === 'start' ? null : endpointAnchored(seg.x2, seg.y2, net, board, seg.layerId);
    const ok = anchor === 'both' ? (!!startOk && !!endOk) : anchor === 'start' ? !!startOk : !!endOk;
    C.hard('SEGMENT_ANCHOR', ok, {
      anchor, start: startOk || false, end: endOk || false,
      message: ok ? undefined
        : (anchor === 'both' ? '两端都必须接触同网焊盘或同网铜箔；孤立铜不计为进度'
          : anchor === 'start' ? '首段起点必须接触同网焊盘或同网铜箔'
            : '末段终点必须接触同网焊盘或同网铜箔'),
    });
  }

  /* ⑧ 铜到板边 */
  C.list.push(copperBoundaryCheck(board.outline,seg,rules.edgeClearanceMil,board.footprintBoundaries));

  C.pending('TEARDROP_AT_JOINT', '泪滴在最终收尾检查，本动作不做');
  C.pending('IMPEDANCE', '阻抗需要匹配实际叠层的验证器，未实现');
  if(!allowGroundAccess)C.list.push(...fanoutChecks(fanoutBoard,seg,rules));

  return { ok: C.failed().length === 0, checks: C.list, pending: C.pendingList(), conflicts, padConflicts };
}

/**
 * 两条线段近似平行（夹角 < 1°）时，返回沿方向的投影重叠长度与法向偏移；否则 null。
 * 只在端点相接（重叠≈0）时不算风险：首尾相连的共线导线允许，执行器另验覆盖。
 */
export function parallelOverlap(a, b) {
  const ax = a.x2 - a.x1, ay = a.y2 - a.y1, La = Math.hypot(ax, ay);
  const bx = b.x2 - b.x1, by = b.y2 - b.y1, Lb = Math.hypot(bx, by);
  if (La < 1e-6 || Lb < 1e-6) return null;
  const ux = ax / La, uy = ay / La;
  if (Math.abs(ux * by - uy * bx) / Lb > Math.sin(Math.PI / 180)) return null;
  const t1 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy, t2 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
  const overlapMil = Math.min(La, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2));
  if (overlapMil <= 0) return null;
  const offsetMil = Math.abs(-(b.x1 - a.x1) * uy + (b.y1 - a.y1) * ux);
  return { overlapMil, offsetMil };
}

/** 两段是否首尾相接（端点重合 ≤0.6mil）且方向共线（夹角 <1°，含同向与反向） */
export function collinearJoin(a, b, tol = 0.6) {
  const ends = [[a.x1, a.y1], [a.x2, a.y2]], other = [[b.x1, b.y1], [b.x2, b.y2]];
  const touch = ends.some(([x, y]) => other.some(([u, v]) => Math.hypot(x - u, y - v) <= tol));
  if (!touch) return false;
  const ax = a.x2 - a.x1, ay = a.y2 - a.y1, bx = b.x2 - b.x1, by = b.y2 - b.y1;
  const La = Math.hypot(ax, ay), Lb = Math.hypot(bx, by);
  if (La < 1e-6 || Lb < 1e-6) return false;
  return Math.abs(ax * by - ay * bx) / (La * Lb) < Math.sin(Math.PI / 180);
}

function pointSegmentDistanceToVia(v, seg) {
  const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(v.x - seg.x1, v.y - seg.y1);
  let t = ((v.x - seg.x1) * dx + (v.y - seg.y1) * dy) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(v.x - (seg.x1 + t * dx), v.y - (seg.y1 + t * dy));
}

/** 端点是否锚定在同网焊盘或同网铜箔上（含容差） */
export function endpointAnchored(x, y, net, board, layerId, tol = 0.6) {
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      if (String(p.net || '') !== net) continue;
      if(!padLayerCompatible(p,layerId))continue;
      /* 锚点须落在真实铜形内（含容差），不能只落在旋转外接框的空角里 */
      if (pointInPolygon(x, y, padPolygon(p), tol)) return { kind: 'pad', ref: c.ref, padNumber: p.padNumber };
    }
  }
  for (const l of board.lines || []) {
    if (String(l.net || '') !== net) continue;
    if (Number(l.layerId) !== Number(layerId)) continue;
    if (pointSegmentDistanceToVia({ x, y }, l) <= tol) return { kind: 'line', id: l.id };
  }
  for (const v of board.vias || []) {
    if (String(v.net || '') !== net) continue;
    if (Math.hypot(v.x - x, v.y - y) <= Math.max(tol, (v.diameterMil || 20) / 2)) return { kind: 'via', id: v.id };
  }
  return null;
}

/** 过孔检查 */
export function checkVia(board, via, rules, { allowGroundAccess = false, fanoutBoard = board } = {}) {
  const C = checks();
  if(rules.gpio?.paths.has(via.net))C.hard('GPIO_NO_VIAS',false,{net:via.net});
  C.list.push(...nativePrimitiveChecks(board,via,rules));
  const net = String(via.net || '');
  const netPads = [];
  for (const c of board.components || []) for (const p of c.pads || []) if (String(p.net || '') === net) netPads.push(p);
  C.hard('NET_MEMBERSHIP', netPads.length > 0, { net, padCount: netPads.length });
  if (isGroundNet(net, rules) && rules.gndByPour && !allowGroundAccess) {
    C.hard('GROUND_STRATEGY', false, { net, message: '当前工程策略为 GND 走铺铜；独立地网过孔需走 plan_ground' });
  }
  C.hard('VIA_GEOMETRY', Number.isFinite(via.diameterMil) && Number.isFinite(via.holeMil)
    && via.holeMil > 0 && via.diameterMil > via.holeMil, {
    diameterMil: via.diameterMil, holeMil: via.holeMil,
    message: '过孔外径必须大于孔径且孔为正值',
  });
  const nativeViaRule=board.nativeViaRules;
  if(nativeViaRule===undefined)C.pending('NATIVE_VIA_SIZE','Current native via dimensions are not available in this geometry input');
  else {
    const supported=nativeViaRule?.supported===true
      && ['diameterMinMil','diameterMaxMil','holeMinMil','holeMaxMil'].every(k=>Number.isFinite(nativeViaRule[k])&&nativeViaRule[k]>0)
      && nativeViaRule.diameterMinMil<=nativeViaRule.diameterMaxMil&&nativeViaRule.holeMinMil<=nativeViaRule.holeMaxMil;
    C.hard('NATIVE_VIA_RULE',supported,{reason:supported?undefined:nativeViaRule?.error||'Invalid native via size ranges'});
    if(supported)C.hard('NATIVE_VIA_SIZE',via.diameterMil>=nativeViaRule.diameterMinMil-1e-7
      &&via.diameterMil<=nativeViaRule.diameterMaxMil+1e-7&&via.holeMil>=nativeViaRule.holeMinMil-1e-7
      &&via.holeMil<=nativeViaRule.holeMaxMil+1e-7,{diameterMil:via.diameterMil,holeMil:via.holeMil,limits:nativeViaRule});
  }
  const nativeHoleRule=board.nativeHoleRules;
  const nativeHoleRequired=!!(rules.requiredRouting||board.readIntegrity||nativeHoleRule);
  if(!nativeHoleRequired) {
    C.pending('HOLE_CLEARANCE','纯几何输入没有当前原生孔距规则，孔距未验证');
  } else {
    const supported=nativeHoleRule?.supported===true&&Number.isFinite(nativeHoleRule.holeClearanceMil)&&nativeHoleRule.holeClearanceMil>=0;
    C.hard('NATIVE_HOLE_RULE',supported,{reason:supported?undefined:nativeHoleRule?.error||'Missing current native hole spacing',source:'native Other Spacing'});
    const holeConflicts=[],unknown=[];
    if(supported) {
      const required=nativeHoleRule.holeClearanceMil,holeRadius=via.holeMil/2;
      for(const existing of board.vias||[]) {
        if(![existing.x,existing.y,existing.holeMil].every(Number.isFinite)||existing.holeMil<=0) { unknown.push({kind:'via',id:existing.id,reason:'Missing native drill geometry'});continue; }
        const gap=Math.hypot(existing.x-via.x,existing.y-via.y)-holeRadius-existing.holeMil/2;
        if(gap+1e-7<required)holeConflicts.push({kind:'via',id:existing.id,net:existing.net,gapMil:round(gap),requiredMil:required});
      }
      const throughPads=(board.components||[]).flatMap(component=>(component.pads||[]).filter(pad=>pad.through===true||pad.layerId===12).map(pad=>({component,pad})));
      const bound=boundNativeHoleGeometry(board,rules);
      if(needsNativeHoleBinding(board)||rules.requiredRouting||throughPads.length) {
        if(bound?.supported!==true)unknown.push({kind:'source-drills',reason:bound?.reason||'Missing current layout-bound native source holes'});
        else {
          for(const {component,pad} of throughPads) {
            const id=pad.nativeMechanical?.fields?.primitiveId;
            if(!id||!bound.holes.some(hole=>hole.id===id&&hole.ref===component.ref&&hole.padNumber===String(pad.padNumber)))unknown.push({kind:'through-pad',ref:component.ref,padNumber:pad.padNumber,reason:'Source hole is not bound to actual pad identity'});
          }
          for(const hole of bound.holes) {
            const radius=hole.radiusMil;
            let distance;
            if(hole.kind==='circle'&&Array.isArray(hole.center)&&hole.center.length===2&&hole.center.every(Number.isFinite))distance=Math.hypot(via.x-hole.center[0],via.y-hole.center[1]);
            else if(hole.kind==='capsule'&&Array.isArray(hole.start)&&Array.isArray(hole.end)&&[...hole.start,...hole.end].every(Number.isFinite))distance=pointSegmentDistance(via.x,via.y,...hole.start,...hole.end);
            if(!Number.isFinite(distance)||!Number.isFinite(radius)||radius<=0){unknown.push({kind:'through-pad',id:hole.id,reason:'Unsupported bound source hole geometry'});continue;}
            const gap=distance-holeRadius-radius;
            if(gap+1e-7<required)holeConflicts.push({kind:'through-pad',id:hole.id,ref:hole.ref,gapMil:round(gap),requiredMil:required,
              source:hole.source,scope:hole.scope});
          }
        }
      }
      const source='native round via drills and source-mil conservative ROUND/SLOT circumscribed circles';
      C.hard('HOLE_GEOMETRY',unknown.length===0,{unknown:unknown.slice(0,20),source,scope:'source holes use conservative envelopes; exact slot geometry not verified'});
      C.hard('HOLE_CLEARANCE',holeConflicts.length===0,{conflicts:holeConflicts.slice(0,20),requiredMil:required,source,
        scope:'all drills regardless of net; clearance outside conservative source-hole envelopes'});
    }
  }
  const conflicts = [];
  const r = (via.diameterMil || 0) / 2;
  for (const c of board.components || []) {
    for (const p of c.pads || []) {
      if (String(p.net || '') === net) continue;
      const d = circlePadDistance(via.x, via.y, r, p);
      if (d < rules.clearanceMil) conflicts.push({ kind: 'pad', ref: c.ref, padNumber: p.padNumber, net: p.net, gapMil: round(d) });
    }
  }
  for (const v of board.vias || []) {
    if (String(v.net || '') === net) continue;
    const d = Math.hypot(v.x - via.x, v.y - via.y) - r - (v.diameterMil || 0) / 2;
    if (d < rules.clearanceMil) conflicts.push({ kind: 'via', net: v.net, id: v.id, gapMil: round(d) });
  }
  /* 通孔贯穿全部铜层：与任一层异网导线都须保持净空（原检查遗漏此项，属收紧而非放宽） */
  for (const l of board.lines || []) {
    if (String(l.net || '') === net) continue;
    const d = pointSegmentDistanceToVia(via, l) - r - (Number(l.widthMil) || 0) / 2;
    if (d < rules.clearanceMil) conflicts.push({ kind: 'line', net: l.net, id: l.id, layerId: l.layerId, gapMil: round(d) });
  }
  C.hard('VIA_CLEARANCE', conflicts.length === 0, { conflicts: conflicts.slice(0, 20) });
  C.list.push(copperBoundaryCheck(board.outline,via,rules.edgeClearanceMil,board.footprintBoundaries));
  C.pending('ANNULAR_RING', '环宽按制造能力计算，未实现验证器');
  if(!allowGroundAccess)C.list.push(...fanoutChecks(fanoutBoard,via,rules,{via:true}));
  return { ok: C.failed().length === 0, checks: C.list, pending: C.pendingList(), conflicts };
}

function nativePrimitiveChecks(board,object,rules) {
  const bound=boundNativeHoleGeometry(board,rules);
  if(bound?.supported!==true||!bound.obstacles?.length)return [];
  const via=object.x!==undefined,radius=via?object.diameterMil/2:object.widthMil/2,conflicts=[];
  for(const disk of bound.obstacles) {
    const [x,y]=disk.center;
    const distance=via?Math.hypot(object.x-x,object.y-y):pointSegmentDistance(x,y,object.x1,object.y1,object.x2,object.y2);
    const gap=distance-radius-disk.radiusMil,required=Math.max(rules.edgeClearanceMil,rules.clearanceMil);
    if(!Number.isFinite(gap)||gap+1e-7<required)conflicts.push({id:disk.id,ref:disk.ref,gapMil:gap,requiredMil:required,source:disk.source});
  }
  return [{rule:'NATIVE_PRIMITIVE_EXCLUSION',status:conflicts.length?'FAIL':'PASS',conflicts,
    scope:'Full unnetted MULTI fill disks excluded on every layer; drill/plating semantics not verified'}];
}

function round(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}
