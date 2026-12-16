/** Per-project intent. Inferred geometry/stack-up is a recommendation, never electrical proof. */
import fs from 'node:fs';
import { buildRequiredPcbPolicy } from '../../scripts/pcb-required-quality.mjs';
import { validatePlacementOptions } from './peripheral-placement.mjs';
import { escapeCorridorOptions } from './escape-corridors.mjs';
import {signalFanoutOptions,fanoutPadKey} from '../../scripts/pcb-outward-fanout.mjs';
import {groundAccessOptions} from '../../scripts/pcb-ground-access.mjs';
import {placementPolicy} from './placement-geometry.mjs';
import {isConnectorComponent} from './component-roles.mjs';
import {boardThicknessDeclaration} from './board-thickness.mjs';
import {layoutServiceOptions} from './layout-services.mjs';
import {routingStylePolicy} from './routing-style-policy.mjs';

export const policy = JSON.parse(fs.readFileSync(new URL('../../../../references/design-rules/project-policy.json', import.meta.url), 'utf8'));
export const GROUND_ALIASES = ['GND', 'AGND', 'DGND', 'PGND', 'GNDA', 'GNDD', 'VSS', 'VSSA', 'GROUND', 'EARTH'];

/** Measure spacing within each footprint; nearby parts are not a fine-pitch package. */
export function footprintPitchEvidence(pads = []) {
  const byRef = new Map();
  for (const p of pads) {
    const x = p.rx ?? p.x, y = p.ry ?? p.y;
    if (!p.ref || ![x, y].every(Number.isFinite)) continue;
    if (!byRef.has(p.ref)) byRef.set(p.ref, []);
    byRef.get(p.ref).push({ x, y, num: String(p.num ?? p.k) });
  }
  const measured = [];
  for (const [ref, ps] of byRef) {
    let minMil = Infinity;
    for (let i = 0; i < ps.length; i++) for (let j = i + 1; j < ps.length; j++) {
      if (ps[i].num === ps[j].num) continue;
      const d = Math.hypot(ps[i].x - ps[j].x, ps[i].y - ps[j].y);
      if (d > 1e-6) minMil = Math.min(minMil, d);
    }
    if (Number.isFinite(minMil)) measured.push({ ref, minCenterSpacingMil: minMil });
  }
  return measured.sort((a, b) => a.minCenterSpacingMil - b.minCenterSpacingMil);
}

export function differentialPairs(pcb = {}) {
  const input = pcb.differentialPairs ?? pcb.differentialNets ?? [];
  if (!Array.isArray(input)) throw new Error('差分配置必须为数组');
  const entries = input.length === 2 && input.every(x => typeof x === 'string') ? [input] : input;
  return entries.map((p, i) => {
    if (!p || typeof p !== 'object') throw new Error('差分对必须为对象或两个网络组成的数组');
    const positive = Array.isArray(p) ? p[0] : p.positive ?? p.positiveNet;
    const negative = Array.isArray(p) ? p[1] : p.negative ?? p.negativeNet;
    if (typeof positive !== 'string' || typeof negative !== 'string' || positive === negative || (Array.isArray(p) && p.length !== 2)) {
      throw new Error('差分对必须有两个不同网络: ' + JSON.stringify(p));
    }
    return { ...(Array.isArray(p) ? {} : p), name: p.name || `DIFF_${i + 1}`, positive, negative };
  });
}

export function projectPlan(circuit, { geometry } = {}) {
  const errors = [], assumptions = [], pending = [];
  const pcb = circuit.pcb || {};
  let boardThickness;
  try { boardThickness = boardThicknessDeclaration(pcb); } catch (error) { errors.push(error.message); }
  if (boardThickness) pending.push({rule:'FINISHED_BOARD_THICKNESS',status:'NOT_VERIFIED',
    reason:'Native nominal physical thickness does not verify finished-board thickness, fabrication tolerance or manufacturing stackup'});
  const array = (value, field) => {
    if (value == null) return [];
    if (!Array.isArray(value)) { errors.push(field + ' 必须为数组'); return []; }
    return value;
  };
  const components = array(circuit.components, 'components').filter(c => {
    if (!c || typeof c.ref !== 'string' || !c.ref) { errors.push('器件缺少有效 ref'); return false; } return true;
  });
  const nets = array(circuit.nets || circuit.expectGroups, 'nets').filter(n => {
    if (!n || typeof n.name !== 'string' || !n.name) { errors.push('网络缺少有效 name'); return false; } return true;
  });
  // Count logical source pins, not physical pad copies. Single-pin nets may
  // be intentional; expose every identity without guessing a connection.
  const singlePinNets = nets.filter(n=>Array.isArray(n.pins)&&new Set(n.pins).size===1)
    .map(n=>({name:n.name,pins:[...new Set(n.pins)]}));
  const diagnostics=singlePinNets.map(n=>({code:'SINGLE_PIN_NET',severity:'warning',...n,
    status:'INTENT_REVIEW_PENDING',routing:'NO_CONNECTION_TASK',reason:'仅有一个逻辑引脚；可能为预留，也可能漏连。不得自动并网'}));
  if(singlePinNets.length)assumptions.push(`单引脚网络 ${singlePinNets.length} 个（需要核对意图，不自动合并）: `+singlePinNets.slice(0,10).map(n=>n.name).join(', ')+(singlePinNets.length>10?'；完整成员见 diagnostics':''));
  if (pcb.outline != null) {
    const ns = Array.isArray(pcb.outline) ? pcb.outline.filter(v => typeof v === 'number') : [];
    if (!Array.isArray(pcb.outline) || pcb.outline.some(v => typeof v !== 'number' && v !== 'L') || !ns.every(Number.isFinite)
      || ns.length < 8 || ns.length % 2 || ns[0] !== ns.at(-2) || ns[1] !== ns.at(-1)) errors.push('outline 需要闭合直线多边形（mil）；弧形/无效板框须先转换，禁止静默重估');
  }
  const names = new Set(nets.map(n => n.name));
  const refs = new Set(components.map(c => c.ref)), pins = new Set();
  if (refs.size !== components.length) errors.push('器件位号重复');
  if (names.size !== nets.length) errors.push('网络名称重复');
  for (const net of nets) {
    if (!Array.isArray(net.pins) || !net.pins.length) { errors.push('网络引脚为空或不是数组: ' + net.name); continue; }
    for (const pin of net.pins) {
      if (typeof pin !== 'string' || !refs.has(pin.slice(0, pin.indexOf('.')))) errors.push('网络引用未知器件引脚: ' + pin);
      if (pins.has(pin)) errors.push('引脚重复归属网络: ' + pin);
      pins.add(pin);
    }
  }
  let pairs = [];
  try { pairs = differentialPairs(pcb); } catch (e) { errors.push(e.message); }
  const used = new Set();
  for (const pair of pairs) {
    for (const net of [pair.positive, pair.negative]) {
      if (!names.has(net)) errors.push('差分网络不存在: ' + net);
      if (used.has(net)) errors.push('网络重复归属差分对: ' + net);
      used.add(net);
    }
    for (const key of ['widthMil', 'gapMil', 'impedanceOhm']) if (pair[key] != null && (!Number.isFinite(pair[key]) || pair[key] <= 0)) errors.push(pair.name + '.' + key + ' 必须为正数');
    if (pair.maxSkewMil != null && (!Number.isFinite(pair.maxSkewMil) || pair.maxSkewMil < 0)) errors.push(pair.name + '.maxSkewMil 必须为非负数');
    if (pair.maxSkewMil == null) pending.push({ rule: 'DIFF_SKEW', net: pair.name, status: 'NOT_VERIFIED', reason: '未提供接口允许的长度差' });
    if (!pcb.stackup || pair.impedanceOhm == null) pending.push({ rule: 'IMPEDANCE', net: pair.name, status: 'NOT_VERIFIED', reason: '阻抗需项目叠层和接口规范，几何布通不等于阻抗验证' });
  }
  const profile = pcb.boardProfile || 'general';
  try{placementPolicy(pcb);}catch(e){errors.push(e.message);}
  try{routingStylePolicy(pcb);}catch(e){errors.push(e.message);}
  for(const item of Array.isArray(pcb.edgeMountAllowances)?pcb.edgeMountAllowances:[])if(!refs.has(item?.ref))errors.push('edgeMountAllowances references unknown component: '+item?.ref);
  try{validatePlacementOptions(circuit);}catch(e){errors.push(e.message);}
  if (!['general', 'dual-header-core'].includes(profile)) errors.push('不支持的 boardProfile: ' + profile);
  const requested = pcb.layers ?? 'auto';
  // NC, mounting pads, repeated physical pads and singleton reserved nets do
  // not inflate the connected logical pin count from the source net contract.
  const connectedPins = new Set(nets.filter(n => Array.isArray(n.pins) && n.pins.length >= 2).flatMap(n => n.pins));
  const pinCount = connectedPins.size;
  const pitchEvidence = footprintPitchEvidence(geometry?.pads);
  const finePitch = pitchEvidence.some(p => p.minCenterSpacingMil < 25)
    || geometry?.pads?.some(p => p.pitchMil > 0 && p.pitchMil < 25)
    || components.some(c => Number(c.pitchMm) > 0 && Number(c.pitchMm) < .65);
  const reasons = [];
  const congestionReview = pinCount >= policy.layerPlanning.connectedPinThreshold;
  if (congestionReview) assumptions.push('连接引脚较多，须评估实际拥塞；引脚总数不证明双层不可布通');
  let layers;
  if (requested === 'auto') {
    if (pairs.length || pcb.highSpeed === true) reasons.push('存在差分/显式高速约束，优先保留连续参考地');
    if (finePitch) reasons.push('细间距逃线需要额外评估');
    layers = reasons.length ? 4 : 2;
    assumptions.push('层数是规划建议；实际拥塞、阻抗、散热与制造验证另行记录');
  } else {
    layers = Number(requested);
    reasons.push('遵守输入指定层数');
  }
  if (!policy.layerPlanning.enabledLayers.includes(layers)) errors.push('当前执行器仅验证了 2/4 层；不能把叠层资料库的层数范围当成已支持能力: ' + requested);
  const required = buildRequiredPcbPolicy(circuit);
  errors.push(...required.errors);
  const repair=pcb.routeRepair;
  try{escapeCorridorOptions(pcb,circuit.components.map(c=>c.ref));}catch(e){errors.push(e.message);}
  try{layoutServiceOptions(pcb,circuit.components.map(c=>c.ref));}catch(e){errors.push(e.message);}
  try{signalFanoutOptions(pcb.signalFanout,{refs:components.map(c=>c.ref),pins:[...pins].map(fanoutPadKey)});}catch(e){errors.push(e.message);}
  try{const options=groundAccessOptions(pcb.groundAccess);if(options.enabled&&(required.ground.mode!=='pour-only'||required.ground.nets.length!==1))errors.push('groundAccess需要单一铺铜地网');}catch(e){errors.push(e.message);}
  if(pcb.routeGridMil!=null&&![1,2].includes(pcb.routeGridMil))errors.push('routeGridMil仅支持1/2mil，最终几何规则不变');
  for(const key of ['escapeBandHardMil','escapeBandMil'])if(pcb[key]!=null&&(!Number.isFinite(pcb[key])||pcb[key]<0))errors.push(key+' 需要非负有限 mil 数值');
  if(pcb.escapeBandMil!=null&&pcb.escapeBandMil<(pcb.escapeBandHardMil??0))errors.push('escapeBandMil 不得小于 escapeBandHardMil');
  if(repair!=null){
    if(!repair || typeof repair!=='object'||Array.isArray(repair))errors.push('routeRepair须为预算对象');
    else for(const [key,value] of Object.entries(repair)){
      const bounds={maxAttempts:[1,6],timeBudgetMs:[1,900000],maxRipNets:[1,8],innerRescueRounds:[0,12]}[key];
      if(!bounds||!Number.isInteger(value)||value<bounds[0]||value>bounds[1])errors.push('routeRepair预算字段无效: '+key);
    }
  }
  const groundNets = required.ground.nets;
  if (!Array.isArray(groundNets) || groundNets.some(n => typeof n !== 'string' || !names.has(n))) errors.push('groundNets 必须引用当前工程中的网络');
  if (Array.isArray(groundNets) && groundNets.length > 1 && pcb.gndByPour !== false) errors.push('多个独立地网需要显式铜区规划；当前不能自动铺满同一板框，以免短接不同地网');
  const powerNets = array(pcb.powerNets, 'powerNets').filter(item => {
    if (item == null || (typeof item !== 'string' && typeof item !== 'object')) { errors.push('powerNets 项无效'); return false; } return true;
  });
  for (const item of powerNets) {
    const net = typeof item === 'string' ? item : item.name;
    if (!names.has(net)) errors.push('电源网络不存在: ' + net);
    if (item.widthMil != null && (!Number.isFinite(item.widthMil) || item.widthMil <= 0)) errors.push('电源线宽必须为正数: ' + net);
    if (item.neckMaxMil != null && (!Number.isFinite(item.neckMaxMil) || item.neckMaxMil < 0)) errors.push('颈缩长度必须为非负数: ' + net);
    if (item.currentA != null && (!Number.isFinite(item.currentA) || item.currentA <= 0)) errors.push('电流必须为正数: ' + net);
    pending.push({ rule: 'CURRENT_CAPACITY', net, status: 'NOT_VERIFIED', reason: '加粗/输入电流不等于载流验证；需铜厚、温升、层别及计算证据' });
  }
  const equalLengthGroups = array(pcb.equalLengthGroups, 'equalLengthGroups');
  const nestedGroups = equalLengthGroups.some(g => g && g.paths);
  for (const group of equalLengthGroups) {
    if (!group || typeof group !== 'object') { errors.push('等长组必须为对象'); continue; }
    if (nestedGroups && (!group.paths || typeof group.name !== 'string' || !group.name)) errors.push('使用分组格式时每个等长组都必须有 name 和 paths，不能混用路径格式');
    const paths = group.paths || [group];
    if (!Array.isArray(paths) || !paths.length || paths.some(p => !p || !Array.isArray(p.segments) || !p.segments.length)) errors.push('等长路径必须包含非空 segments');
    else for (const path of paths) for (const seg of path.segments) {
      if (!seg || !names.has(seg.net) || typeof seg.source !== 'string' || typeof seg.target !== 'string') errors.push('等长路径须指定已有网络及 source/target 端点');
    }
    if (group.toleranceMil != null && (!Number.isFinite(group.toleranceMil) || group.toleranceMil < 0)) errors.push('等长容差必须为非负数');
  }
  if (pcb.equalLengthToleranceMil != null && (!Number.isFinite(pcb.equalLengthToleranceMil) || pcb.equalLengthToleranceMil < 0)) errors.push('equalLengthToleranceMil 必须为非负数');
  const lockedRefs = array(pcb.lockedRefs, 'lockedRefs');
  for(const [ref,role] of Object.entries(pcb.netRoles||{}))if(!names.has(ref)||!['ground','power','clock','signal'].includes(role))errors.push('netRoles 需要当前网络及 ground/power/clock/signal: '+ref);
  for(const [ref,source] of Object.entries(pcb.positionSources||{}))if(!refs.has(ref)||!['mechanical_fixed','user_preferred','generated_seed'].includes(source))errors.push('positionSources 需要当前位号及有效来源: '+ref);
  for(const [ref,p] of Object.entries(pcb.positionPreferences||{}))if(!refs.has(ref)||!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite))errors.push('positionPreferences 需要已有位号及 [x,y] 数值: '+ref);
  for (const [ref, p] of Object.entries(pcb.positions || {})) {
    if (!refs.has(ref) || !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)) errors.push('positions 需要已有位号及 [x,y] 数值: ' + ref);
  }
  for(const [ref,angle]of Object.entries(pcb.rotations||{}))if(!refs.has(ref)||!Number.isFinite(angle))errors.push('rotations 需要已有位号及数值角度: '+ref);
  if(pcb.componentLayers!=null&&(typeof pcb.componentLayers!=='object'||Array.isArray(pcb.componentLayers)))errors.push('componentLayers 需要位号到顶/底层编号的对象');
  for(const [ref,layer]of Object.entries(pcb.componentLayers||{}))if(!refs.has(ref)||![1,2].includes(layer))errors.push('componentLayers 需要已有位号及 1(顶层)/2(底层): '+ref);
  for (const ref of lockedRefs) {
    if (!components.some(c => c.ref === ref)) errors.push('锁定位号不存在: ' + ref);
    if (!pcb.positions?.[ref]) errors.push('锁定位置需要明确 pcb.positions: ' + ref);
  }
  const connectors = pcb.connectors != null ? array(pcb.connectors, 'connectors') : components.filter(isConnectorComponent)
    .map(c => ({ ref: c.ref, edge: 'auto', inferred: true }));
  for (const item of connectors) {
    if (!item || typeof item !== 'object') { errors.push('接口定义必须为对象'); continue; }
    if (!components.some(c => c.ref === item.ref)) errors.push('接口位号不存在: ' + item.ref);
    if (item.edge && !['auto', 'left', 'right', 'top', 'bottom','min-x','max-x','min-y','max-y'].includes(item.edge)) errors.push('接口 edge 无效: ' + item.ref);
    if (item.rotation != null && !Number.isFinite(item.rotation)) errors.push('接口 rotation 需要数值: ' + item.ref);
    if(item.matingAxis!=null&&!['in-plane','z'].includes(item.matingAxis))errors.push('matingAxis 只能为 in-plane 或 z: '+item.ref);
    if(item.matingDirection!=null&&item.matingDirection!=='auto'&&(!Array.isArray(item.matingDirection)||item.matingDirection.length!==2||!item.matingDirection.every(Number.isFinite)||!((item.matingDirection[0]===0&&item.matingDirection[1]!==0)||(item.matingDirection[1]===0&&item.matingDirection[0]!==0))))errors.push('matingDirection 需 auto 或轴向向量: '+item.ref);
    if(item.signalPads!=null&&(!Array.isArray(item.signalPads)||!item.signalPads.length||item.signalPads.some(p=>typeof p!=='string'||!p)||new Set(item.signalPads).size!==item.signalPads.length))errors.push('signalPads 需要不重复的焊盘编号字符串数组: '+item.ref);
  }
  if(pcb.connectorOrientation!=null&&!['outward','position-only'].includes(pcb.connectorOrientation))errors.push('connectorOrientation 只能为 outward 或 position-only');
  if(pcb.connectorOrientation==='position-only'&&connectors.length)pending.push({rule:'CONNECTOR_ORIENTATION',status:'NOT_VERIFIED',reason:'项目明确只检查靠边位置，未确认插接朝向'});
  for (const key of ['connectorInsetMil', 'connectorGapMil']) if (pcb[key] != null && (!Number.isFinite(pcb[key]) || pcb[key] < 0)) errors.push(key + ' 必须为非负数');
  for (const key of ['keepouts', 'mountingHoles', 'antennas', 'powerPours']) if (pcb[key] != null && (!Array.isArray(pcb[key]) || pcb[key].length)) {
    errors.push(key + ' 已声明，但当前执行器尚无完整创建和验收链路；停止以免静默丢弃机械/电气约束');
  }
  return { schema: 'pcb-project-plan/v1', ok: !errors.length, errors, policyVersion: policy.version,
    boardProfile: profile, units: { pcb: 'mil', constraints: '以字段后缀为准' },
    outline: { mode: pcb.outlineEstimated || !pcb.outline ? 'estimated' : 'fixed', polygon: pcb.outline || null },
    layerPlan: { requested, selected: layers, reasons: reasons.length ? reasons : ['低复杂度初始候选，需真实试布及验收'], supported: policy.layerPlanning.enabledLayers,
      metrics: { connectedPinCount: pinCount, assignedPinCount: pins.size, physicalPadCount: geometry?.pads?.length ?? null, finePitch: !!finePitch, pitchEvidence },
      congestionReview, necessityVerified: false, routingTrial: 'NOT_RUN',
      status: 'PLANNED_REQUIRES_ROUTING_VALIDATION' },
    groundNets: Array.isArray(groundNets) ? [...new Set(groundNets)] : [],
    groundStrategy: required.ground.mode,
    differentialPairs: pairs, equalLengthGroups, powerNets,
    connectorPolicy: '板边优先，接口机械前缘/插拔空间以具体封装为准',
    connectors, lockedRefs,
    ...(boardThickness ? {boardThickness:{...boardThickness,status:'PLANNED_NATIVE_READBACK_REQUIRED',manufacturing:'NOT_VERIFIED'}} : {}),
    pending, assumptions, diagnostics, evidence: { geometry: geometry ? 'native-readback' : 'input-estimate', manufacturing: 'NOT_VERIFIED' } };
}
