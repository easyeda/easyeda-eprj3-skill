/** Version-bound ground access planning. Native poured connectivity is verified at cold finalization. */
import fs from 'node:fs';
import path from 'node:path';
import { ProtocolError, sha256, stableStringify } from './protocol.mjs';
import { assertNoPendingWrites, assertRevision, geometryHash, physicalHash, requireState,
  taskDirs, writeJson, appendOperation } from './task.mjs';
import { readBoard } from './observe.mjs';
import { buildRules, checkVia, checkSegment } from './guard.mjs';
import { padPolygon, netConnectivity, circlePolygonDistance } from './geometry.mjs';
import { planGroundAccess, groundAccessOptions, groundAccessSignature, verifyGroundAccess, groundPadBindings,groundLandingHaloFits } from '../scripts/pcb-ground-access.mjs';
import { fanoutProgress,needsNativeHoleBinding,fanoutChecks } from './fanout.mjs';
import { prepareFanoutRules, readCachedFanoutRules } from './fanout-cache.mjs';
import { projectCircuit } from './layout.mjs';
import { parseSimpleOutline, outlinePointInset, outlinePolygonInset, sameSimpleOutline } from '../scripts/pcb-simple-outline.mjs';
import { insetOrthogonalOutline } from '../scripts/pcb-orthogonal-inset.mjs';
import {excludeFootprintBoundaries} from '../scripts/pcb-pour-footprint-inset.mjs';
import {refreshGroundReservations} from './ground-refresh.mjs';
import {buildGroundBridgePlan,isGroundBridgePlan,verifyGroundBridgeRepair} from './ground-bridges.mjs';
import {readBoundNative,saveForFinishing} from './finishing.mjs';
import {tearPolygon} from '../scripts/pcb-junctions.mjs';

const fail = (message) => { throw new ProtocolError('CONSTRAINT_VIOLATION', message); };
const equal = (a, b) => stableStringify(a) === stableStringify(b);
const ACCESS_MODE = 'reservation-only';

function preservedFootprintGroundVias(board,net){
  const existing=board.vias.filter(v=>v.net===net);
  if(!existing.length)return [];
  const tagged=board.vias.filter(v=>v.footprintVia);
  if(!board.footprintVias?.ok||board.footprintVias.count!==tagged.length)fail('既有地孔缺少原生封装绑定');
  for(const v of existing){
    const f=v.footprintVia,parents=board.components.filter(c=>c.componentId===f?.componentId&&c.ref===f?.ref);
    if(f?.schema!=='native-footprint-via/v1'||parents.length!==1||v.id!==f.componentId+f.localId
      ||![f.localX,f.localY].every(Number.isFinite)||!f.footprintUuid||v.viaType!==0
      ||typeof v.locked!=='boolean'||!parents[0].pads.some(p=>p.net===net))fail('当前地接入计划不接管既有地孔');
    const c=parents[0],a=(c.rotationDeg??0)*Math.PI/180,y=c.layerId===2?-f.localY:f.localY;
    if(Math.hypot(v.x-(c.x+f.localX*Math.cos(a)-y*Math.sin(a)),v.y-(c.y+f.localX*Math.sin(a)+y*Math.cos(a)))>.0002)fail('既有封装地孔姿态绑定变化');
  }
  return structuredClone(existing);
}

const boardGroundPads=(board,net)=>groundPadBindings(board.components.flatMap(c=>(c.pads||[])
  .filter(p=>p.net===net).map(p=>({...p,k:c.ref+':'+p.padNumber,ref:c.ref,
    id:p.nativeMechanical?.fields?.primitiveId??p.id}))));
const planPad=({pad:p,key})=>({ref:p.ref,padNumber:p.padNumber,padKey:key,x:p.x,y:p.y,layerId:p.layerId,through:!!p.through});

function matchAddedGroundVias(before, after, plan) {
  const priorIds = new Set(before.vias.map(v => v.id));
  const added = after.vias.filter(v => !priorIds.has(v.id));
  const matches = plan.vias.map(v => {
    const candidates = added.filter(a => a.net === v.net && Math.hypot(a.x - v.x, a.y - v.y) < 0.6
      && Math.abs(a.diameterMil - v.diameterMil) < 0.6 && Math.abs(a.holeMil - v.holeMil) < 0.6);
    return candidates.length === 1 ? candidates[0] : null;
  });
  return { matches, ok: added.length === plan.vias.length && matches.every(Boolean)
    && new Set(matches).size === matches.length && priorIds.size === before.vias.length
    && after.vias.every(v => v.id != null) && new Set(after.vias.map(v => v.id)).size === after.vias.length };
}

/** Explicit conversion at the API/algorithm boundary; all lengths remain mil. */
export function groundPlannerGeometry(board,constraints,net){
  const pcb=constraints.pcb||constraints,g=pcb.groundPour,o=board.outline,outline=parseSimpleOutline(o);
  if(board.readIntegrity?.complete===false||!Array.isArray(o?.path)||!outline.ok)fail('地接入修复需要完整闭合简单直线板框：'+(outline.reason||''));
  const pads=board.components.flatMap(c=>(c.pads||[]).map(p=>{
    const polygonPoints=padPolygon(p),id=p.nativeMechanical?.fields?.primitiveId??p.id;
    if(!polygonPoints||![p.x,p.y,p.hw,p.hh].every(Number.isFinite)||p.hw<=0||p.hh<=0||![1,2,12,15,16].includes(p.layerId))fail('地接入焊盘实际几何不完整：'+c.ref+'.'+p.padNumber);
    return {...p,...(id!=null?{id}:{}),k:c.ref+':'+p.padNumber,ref:c.ref,num:String(p.padNumber),layer:p.layerId,ang:p.rotationDeg??0,
      hw:(p.w??p.hw*2)/2,hh:(p.h??p.hh*2)/2,through:!!p.through||p.layerId===12,shape:'POLYGON',polygonPoints};
  }));
  const lines=(board.lines||[]).map(l=>({...l,layer:l.layerId,w:l.widthMil}));
  const vias=(board.vias||[]).map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}));
  if(lines.some(l=>![l.x1,l.y1,l.x2,l.y2,l.layer,l.w].every(Number.isFinite))||vias.some(v=>![v.x,v.y,v.diameter,v.holeDiameter].every(Number.isFinite)))fail('地接入既有铜箔几何不完整');
  const outlineSegs=outline.segments.map(edge=>({...edge}));
  return {pads,nets:[{name:net,pins:[]}],groundNet:net,groundLayer:g?.layers?.includes(15)?15:g?.layers?.[0],
    ...(board.footprintBoundaries!==undefined?{footprintBoundaries:board.footprintBoundaries}:{}),
    copperLayers:Array.isArray(board.copperLayers)?board.copperLayers.length:board.copperLayers,gridMil:pcb.routeGridMil??1,
    bounds:{minX:outline.bbox.x0,maxX:outline.bbox.x1,minY:outline.bbox.y0,maxY:outline.bbox.y1},outline,outlineSegs,slots:[],
    groundAccess:pcb.groundAccess??(g?{widthMil:g.accessWidthMil,minExtensionMil:g.minExtensionMil,maxExtensionMil:g.maxExtensionMil,stepMil:g.stepMil,...(g.inPadVias?{inPadVias:g.inPadVias}:{})}:false),
    groundViaDiameterMil:g?.viaDiameterMil,groundViaHoleMil:g?.viaHoleMil,lines,vias};
}
export function buildGroundRepairPlan(board,constraints,{taskId,revision,net,padKeys,rules:boundRules=null}){
  const pcb=constraints.pcb||constraints,g=pcb.groundPour,rules={...buildRules(constraints),
    ...(boundRules?.fanoutBinding?{fanoutBinding:boundRules.fanoutBinding}:{})};
  const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:null;
  if(board.solidFills?.length||!layers||pcb.gndByPour!==true||rules.groundNets.size!==1||!rules.groundNets.has(net)
    ||g?.net!==net||!equal([...(g.layers||[])].sort((a,b)=>a-b),layers)||!board.nativeGroundRules?.defaultsOnly
    ||board.nativeGroundRules.copperClearanceMil<rules.clearanceMil)fail('地接入修复需要明确单地网、全铜层铺铜和当前原生规则');
  if(!g||![g.viaDiameterMil,g.viaHoleMil].every(n=>Number.isFinite(n)&&n>0)||g.viaDiameterMil<=g.viaHoleMil)fail('地接入修复过孔尺寸无效');
  if(board.lines.some(l=>rules.groundNets.has(l.net)))fail('pour-only 工程已有普通地线，须先明确处理');
  if((board.pours||[]).length!==layers.length||!layers.every(l=>board.pours.filter(p=>p.net===net&&p.layerId===l&&p.fillCount>0&&p.polygon).length===1))fail('地接入修复需要当前各层唯一且已填充的地铜边界');
  if(!Array.isArray(padKeys)||!padKeys.length||new Set(padKeys).size!==padKeys.length)fail('地接入修复需要非空唯一 padKeys');
  const args=groundPlannerGeometry(board,constraints,net);
  for(const pour of board.pours){
    const boundary=parseSimpleOutline(pour.polygon),required=Math.max(rules.edgeClearanceMil,Number.isFinite(g.insetMil)?g.insetMil:0);
    const inset=boundary.ok?outlinePolygonInset(args.outline,boundary.points):null;
    if(inset===null||inset<required-1e-7)fail('既有铺铜边界越出真实板框或内缩不足，不能仅按外接框接续修复');
  }
  const groundPads=groundPadBindings(args.pads.filter(p=>p.net===net));
  if(padKeys.some(k=>groundPads.filter(({pad,key})=>key===k&&!pad.through).length!==1))fail('地接入修复焊盘范围不唯一或不是该地网贴片盘');
  const access=planGroundAccess(args,{lines:args.lines,vias:args.vias,padKeys:[...padKeys].sort()});
  if(!access.enabled||access.unplanned.length||access.access.length!==padKeys.length)fail('增量地接入没有完整合法方案：'+stableStringify(access.unplanned));
  let virtual=board;const groundRules={...rules,gndByPour:false};
  const vias=access.vias.map(v=>({net:v.net,x:v.x,y:v.y,diameterMil:v.diameter,holeMil:v.holeDiameter}));
  const accessLines=access.lines.map(l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w}));
  for(const v of vias){if(!checkVia(virtual,v,groundRules,{allowGroundAccess:true}).ok)fail('地接入孔未通过统一规则');virtual={...virtual,vias:[...virtual.vias,v]};}
  for(const l of accessLines){if(!checkSegment(virtual,l,groundRules,{anchor:'none',allowGroundAccess:true}).ok)fail('地接入预留通道未通过统一规则');virtual={...virtual,lines:[...virtual.lines,l]};}
  const body={schema:'pcb-ground-plan/v1',taskId,revision,net,layers,padKeys:[...padKeys].sort(),repairOnly:true,
    geometryHash:geometryHash(board),physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),nativeRules:board.nativeGroundRules,
    pads:boardGroundPads(board,net).map(planPad),
    protectedPours:board.pours.map(({fillCount,...p})=>p),vias,accessLines,accessMode:ACCESS_MODE,status:'PLANNED_NOT_CONNECTED',scope:'Incremental ground vias and reserved corridors for explicitly scoped pads; no ground LINE; native rebuild and cold DRC required'};
  return {...body,planHash:sha256(stableStringify(body))};
}

/** Explicit finite via/FILL additions do not enable automatic ground reservations. */
export function buildGroundViaFillPlan(board,constraints,{taskId,revision,net,viaAccess,bridges=[],rules:boundRules,sourceSha256}){
  const pcb=constraints.pcb||constraints,g=pcb.groundPour,rules={...buildRules(constraints),
    ...(boundRules?.fanoutBinding?{fanoutBinding:boundRules.fanoutBinding}:{})};
  if(!/^[a-f0-9]{64}$/.test(sourceSha256||'')||!Array.isArray(viaAccess)||!viaAccess.length||viaAccess.length>8
    ||!Array.isArray(bridges)||bridges.length+viaAccess.length>16)fail('Explicit ground access requires a source binding and 1..8 finite via sites, at most 16 fills');
  if(board.readIntegrity?.complete!==true||board.nativeViaRules?.supported!==true||board.nativeHoleRules?.supported!==true
    ||!g||![g.viaDiameterMil,g.viaHoleMil].every(n=>Number.isFinite(n)&&n>0))fail('Explicit ground access requires complete current native via and drill rules');
  const allIds=new Set([...board.vias,...board.components.flatMap(c=>c.pads||[])].map(p=>p.nativeMechanical?.fields?.primitiveId??p.id));
  const seen=new Set(),vias=[],accessBridges=[],endpoints=[];let virtual=board;
  for(const access of viaAccess){
    if(!access||Object.keys(access).some(k=>!['key','fromId','x','y','layerId','widthMil','path','diameterMil','holeMil','continuous'].includes(k))
      ||typeof access.key!=='string'||!/^[-a-zA-Z0-9_]{1,48}$/.test(access.key)||seen.has(access.key)
      ||typeof access.fromId!=='string'||!access.fromId
      ||![access.x,access.y,access.widthMil].every(Number.isFinite))fail('Invalid or duplicate explicit ground via site');
    seen.add(access.key);const id='planned-ground-via:'+access.key;
    if(allIds.has(id))fail('Planned ground via identity collides with existing copper');
    const pads=board.components.flatMap(c=>(c.pads||[]).filter(p=>(p.nativeMechanical?.fields?.primitiveId??p.id)===access.fromId)
      .map(p=>({...p,ref:c.ref})));
    if(pads.length!==1||pads[0].net!==net||pads[0].through||pads[0].layerId===12||pads[0].layerId!==access.layerId)fail('Explicit ground via requires one actual same-layer SMD ground pad');
    const diameterMil=access.diameterMil??g.viaDiameterMil,holeMil=access.holeMil??g.viaHoleMil;
    if(![diameterMil,holeMil].every(n=>Number.isFinite(n)&&n>0)||diameterMil>g.viaDiameterMil||holeMil!==g.viaHoleMil
      ||diameterMil-holeMil<6)fail('Explicit ground via diameter must retain the declared drill and at least 3mil annulus within its maximum diameter');
    const pad=pads[0],via={id,net,x:access.x,y:access.y,diameterMil,holeMil};
    if(circlePolygonDistance(via.x,via.y,via.holeMil/2,padPolygon(pad))<rules.clearanceMil)fail('Explicit ground via may not drill inside or too close to its source pad');
    const checks=checkVia(virtual,via,rules,{allowGroundAccess:true}),exits=fanoutChecks(virtual,via,rules,{via:true});
    if(!checks.ok||exits.some(c=>c.status==='FAIL'))fail('Explicit ground via failed native size, hole, copper or exit checks');
    for(const f of virtual.solidFills||[]){
      if(f.net===net)continue;const points=tearPolygon(Array.isArray(f.polygon?.[0])?f.polygon[0]:f.polygon);
      if(!points||circlePolygonDistance(via.x,via.y,via.diameterMil/2,points.map(p=>[p.x,p.y]))<rules.clearanceMil)fail('Explicit ground via conflicts with existing FILL copper');
    }
    const geometry=groundPlannerGeometry(virtual,constraints,net);
    if(!groundLandingHaloFits({...via,diameter:via.diameterMil},access.widthMil,geometry))fail('Explicit ground via has no verified pour landing');
    vias.push(via);accessBridges.push({fromId:access.fromId,toId:id,layerId:access.layerId,widthMil:access.widthMil,
      ...(access.path!==undefined?{path:access.path}:{}),...(access.continuous!==undefined?{continuous:access.continuous}:{})});
    endpoints.push({key:access.key,fromId:access.fromId,ref:pad.ref,padNumber:pad.padNumber});
    virtual={...virtual,vias:[...virtual.vias,via]};
  }
  const bridgePlan=buildGroundBridgePlan(virtual,constraints,{taskId,revision,net,bridges:[...bridges,...accessBridges],rules,sourceSha256});
  for(const fill of bridgePlan.fills){const a=[...virtual.vias,...virtual.components.flatMap(c=>c.pads||[])].find(p=>(p.nativeMechanical?.fields?.primitiveId??p.id)===fill.fromId);
    const z=[...virtual.vias,...virtual.components.flatMap(c=>c.pads||[])].find(p=>(p.nativeMechanical?.fields?.primitiveId??p.id)===fill.toId);
    if((fill.segments??[fill.segment??{x1:a.x,y1:a.y,x2:z.x,y2:z.y}]).some(s=>
      fanoutChecks(virtual,{net,layerId:fill.layerId,widthMil:fill.widthMil,...s},rules).some(c=>c.status==='FAIL')))fail('Explicit ground FILL blocks a declared chip exit');
  }
  const body={schema:'pcb-ground-plan/v1',taskId,revision,net,layers:bridgePlan.layers,repairOnly:true,accessMode:'anchored-ground-via-fill',
    geometryHash:geometryHash(board),physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),sourceSha256,
    nativeRules:{via:board.nativeViaRules,hole:board.nativeHoleRules,ground:board.nativeGroundRules},
    viaAccess:structuredClone(viaAccess),bridges:structuredClone(bridges),endpoints,vias,fills:bridgePlan.fills,accessLines:[],
    status:'PLANNED_NOT_CONNECTED',scope:'Explicit bounded ground vias and anchored FILLs; automatic reservations unchanged; native rebuild and cold DRC required'};
  return {...body,planHash:sha256(stableStringify(body))};
}

export function buildGroundPlan(board, constraints, { taskId, revision, net, unconnectedPads = null, viasOnly = false, rules: boundRules = null, reservationRefresh = null, reviewId = null }) {
  const pcb = constraints.pcb || constraints, g = pcb.groundPour, rules = buildRules(constraints);
  if (g && g.accessVias !== undefined && !['auto','none'].includes(g.accessVias)) fail('groundPour.accessVias 只接受 auto/none');
  if (board.solidFills?.length) fail('首版地铜计划仅在泪滴收尾之前执行');
  if (!g || pcb.gndByPour !== true || rules.groundNets.size !== 1 || !rules.groundNets.has(net) || g.net !== net) {
    fail('地铜首版要求显式声明一个独立地网及 groundPour，禁止合并多个地网');
  }
  const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:null;
  if (!layers || !equal([...g.layers || []].sort((a,b)=>a-b), layers)) fail('地铜层必须明确覆盖实际 2/4 层的全部铜层；不能静默遗漏参考层');
  for (const k of ['insetMil', 'viaDiameterMil', 'viaHoleMil', 'accessWidthMil', 'minExtensionMil', 'maxExtensionMil', 'stepMil']) {
    if (!Number.isFinite(g[k]) || g[k] <= 0) fail('groundPour 必须显式提供正数 ' + k);
  }
  if (g.insetMil < rules.edgeClearanceMil || g.accessWidthMil < rules.signalWidthMil
    || g.viaDiameterMil <= g.viaHoleMil || g.maxExtensionMil < g.minExtensionMil
    || g.maxExtensionMil / g.stepMil > 100) fail('地接入几何或搜索预算不合法');
  if ((board.pours || []).length && !viasOnly) fail('当前仅开放无既有 POUR 的新增计划，不替换或删除既有地铜');
  if (viasOnly && !(board.pours || []).length) fail('viasOnly 需要当前工程已有 POUR');
  const preservedGroundVias=preservedFootprintGroundVias(board,net);
  if (board.lines.some((l) => rules.groundNets.has(l.net))) fail('pour-only 工程已有普通地线，须先明确处理');
  const o=board.outline;
  if(!Array.isArray(o?.path))fail('铺铜需要实际闭合板框，不能使用外接框代替');
  const inset=excludeFootprintBoundaries(insetOrthogonalOutline(o,g.insetMil),board.footprintBoundaries,Math.max(g.insetMil,rules.edgeClearanceMil)+.001);
  if(!inset.ok)fail('铺铜内缩尚未验证；仅支持轴向正交板框，斜边、退化或分裂须停止：'+inset.reason);
  if (!board.nativeGroundRules?.defaultsOnly || board.nativeGroundRules.copperClearanceMil < rules.clearanceMil) {
    fail('原生铺铜间距不足或存在未支持的网络/区域覆盖规则；不能凭 DRC 零错误放行项目间距');
  }
  const bbox=inset.bbox, wanted=unconnectedPads?new Set(unconnectedPads.map(String)):null;
  const pads=boardGroundPads(board,net).filter(({key})=>!wanted||wanted.has(key)).map(planPad);
  if(wanted&&[...wanted].some(k=>!pads.some(p=>p.padKey===k)))fail('地接入焊盘范围不唯一或不是当前地网物理焊盘');
  if(pads.some(p=>![p.x,p.y].every(Number.isFinite)))fail('地盘几何读取不完整');
  let vias=[],accessLines=[],reservationBinding=null;
  let refreshBinding=null;
  if(reservationRefresh&&(g.accessVias==='none'||viasOnly||wanted||typeof reviewId!=='string'||!reviewId))fail('地预留刷新需要当前审阅及完整首版地铜范围');
  if(g.accessVias!=='none'){
    const binding=boundRules?.fanoutBinding;let access=binding?.groundAccessPlan;
    const progress=boundRules&&fanoutProgress(board,boundRules,net);
    if(!progress?.ok||!binding?.ok||!access?.enabled)fail('缺少与当前布局绑定的地接入预留计划；须先完成原生预留规划');
    let boundOptions;
    try{boundOptions=JSON.parse(binding.projectOptionsKey);}catch{fail('地接入预留缺少完整工程参数绑定');}
    if(!boundOptions||typeof boundOptions!=='object'||Array.isArray(boundOptions))fail('地接入预留完整工程参数绑定无效');
    const expectedOptions={...pcb};delete expectedOptions.layoutOnly;delete boundOptions.layoutOnly;
    if(!equal(boundOptions,expectedOptions)||binding.optionsKey!==stableStringify({signalFanout:rules.signalFanout,groundAccess:rules.groundAccess,groundPour:rules.groundPour})
      ||access.net!==net||access.signature!==groundAccessSignature(access)||!equal(access.options,groundAccessOptions(rules.groundAccess)))
      fail('地接入预留的工程参数或几何签名绑定不符');
    if(!Array.isArray(access.access)||!Array.isArray(access.vias)||!Array.isArray(access.lines)||!equal(access.lines,access.access.flatMap(a=>a.parts||[]))
      ||access.vias.some(v=>v.net!==net||v.diameter!==g.viaDiameterMil||v.holeDiameter!==g.viaHoleMil))
      fail('地接入预留孔尺寸、通道或计划字段不一致');
    const args=groundPlannerGeometry(board,constraints,net);
    if(!Array.isArray(binding.nativePads)||binding.nativePads.length!==args.pads.length
      ||binding.nativePads.some(p=>!args.pads.some(a=>a.k===p.k&&a.net===p.net&&a.layer===p.layer
        &&Math.abs(a.x-(p.rx??p.x))<=(a.polygonPoints?.length ? .11 : .050001)
        &&Math.abs(a.y-(p.ry??p.y))<=(a.polygonPoints?.length ? .11 : .050001))))
      fail('地接入预留缺少与当前实际读回匹配的原生焊盘几何');
    const nativeGround=groundPadBindings(binding.nativePads.filter(p=>p.net===net)),apiGround=groundPadBindings(args.pads.filter(p=>p.net===net));
    if(nativeGround.length!==apiGround.length||nativeGround.some(({pad:p,key})=>!apiGround.some(({pad:a,key:actualKey})=>actualKey===key
      &&a.layer===p.layer&&!!a.through===!!p.through&&Math.abs(a.x-(p.rx??p.x))<=(a.polygonPoints?.length ? .11 : .050001)
      &&Math.abs(a.y-(p.ry??p.y))<=(a.polygonPoints?.length ? .11 : .050001))))fail('地接入原生物理焊盘身份与当前实际读回不一致');
    // API pad centers can be rounded to 0.1 mil; the native-bound path uses exact copper geometry.
    args.pads=binding.nativePads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y}));
    if(reservationRefresh){
      const refreshed=refreshGroundReservations(access,args,reservationRefresh);
      access=refreshed.plan;refreshBinding={...refreshed.scope,reviewId};
    }
    const proof=verifyGroundAccess(access,{lines:args.lines,vias:[...args.vias,...access.vias]},args);
    if(!proof.ok)fail('已绑定地接入预留被当前铜箔阻挡或几何不符，禁止重规划替换：'+stableStringify(proof.violations));
    const selected=access.access.filter(a=>!wanted||wanted.has(a.pad));
    const groundRules={...rules,fanoutBinding:binding,gndByPour:false};
    let virtual=board;
    for(const a of selected){
      const p=pads.find(p=>p.padKey===a.pad),v={net,x:a.via.x,y:a.via.y,diameterMil:a.via.diameter,holeMil:a.via.holeDiameter};
      if(!p)fail('地接入预留焊盘身份不符');
      // Multiple reserved pad corridors can terminate at one already-checked physical via.
      const shared=vias.find(q=>q.net===v.net&&q.x===v.x&&q.y===v.y
        &&q.diameterMil===v.diameterMil&&q.holeMil===v.holeMil);
      const viaInset=outlinePointInset(inset.outline,v.x,v.y);
      if(viaInset===null||viaInset<v.diameterMil/2-1e-7||(!shared&&!checkVia(virtual,v,groundRules,{allowGroundAccess:true}).ok))
        fail('已绑定地接入孔未通过当前铜箔及铺铜边界检查，禁止重规划替换：'+a.pad);
      const parts=a.parts.map(l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w}));
      for(const l of parts){
        if(!checkSegment(virtual,l,groundRules,{anchor:'none',allowGroundAccess:true}).ok)
          fail('已绑定地接入通道未通过当前铜箔统一规则，禁止重规划替换：'+a.pad);
        virtual={...virtual,lines:[...virtual.lines,l]};
      }
      const channel=parts.length===1?{...parts[0]}:{net,layerId:a.layer,segments:parts.map(({net,layerId,...l})=>l)};
      if(!shared){
        vias.push({...v,access:{ref:p.ref,padNumber:p.padNumber,padKey:p.padKey,channel,status:'RESERVED_NOT_CONNECTED'}});
        virtual={...virtual,vias:[...virtual.vias,v]};
      }
      accessLines.push(...parts);
    }
    reservationBinding={layoutKey:binding.layoutKey,projectOptionsKey:binding.projectOptionsKey,signature:access.signature};
  }
  if (!pads.length) fail('实际 PCB 中没有计划地网的焊盘');
  const plan = { schema: 'pcb-ground-plan/v1', taskId, revision, net, layers, repairOnly: !!viasOnly,
    geometryHash: geometryHash(board), physicalHash: physicalHash(board),
    constraintsHash: sha256(stableStringify(constraints)), nativeRules: board.nativeGroundRules,
    bbox, pads, vias, accessLines, accessMode: ACCESS_MODE, reservationBinding, rejectedCandidates: 0,
    ...(preservedGroundVias.length?{preservedGroundVias}:{}),
    ...(refreshBinding?{reservationRefresh:refreshBinding}:{}),
    polygon:inset.path,outlineOffsetMethod:inset.method,
    status: 'PLANNED_NOT_CONNECTED', scope: board.copperLayers===2 ? 'two-layer single-ground orthogonal board; no ground LINE'
      : 'four-layer single-ground orthogonal board; all active copper layers; no ground LINE' };
  return { ...plan, planHash: sha256(stableStringify(plan)) };
}

export async function planGround(taskId, request, constraints) {
  const state = requireState(taskId); assertNoPendingWrites(taskId); assertRevision(state, request.observedRevision);
  const actual = await readBoard(taskId); if (!actual.ok) return actual;
  if(state.geometryHash!==geometryHash(actual.board)||(request.expectedGeometryHash!==undefined&&request.expectedGeometryHash!==state.geometryHash)
    ||(request.parameters?.reservationRefresh&&request.expectedGeometryHash!==state.geometryHash))throw new ProtocolError('STALE_STATE','地铜规划需要当前实际几何绑定');
  const repair = request.parameters?.repairOnly === true;
  const refresh=request.parameters?.reservationRefresh;
  if((repair&&refresh)||(!repair&&request.parameters?.padKeys!==undefined))fail('地铜增孔与首版预留刷新范围不能混用');
  const reviewId=state.workflow?.currentReview?.reviewId;
  if(refresh&&(state.workflow?.stage!=='ROUTING'||state.workflow?.routingApproval?.approved!==true
    ||state.workflow.routingApproval.reviewId!==reviewId))fail('地预留刷新需要当前已批准审阅');
  let plan;
  if(request.parameters?.viaAccess!==undefined){
    if(state.reconstruction)fail('Explicit ground via/FILL repair requires an ordinary task with its initial pour history');
    if(!repair||refresh||request.parameters.padKeys!==undefined)fail('Explicit ground via repair cannot mix reservation scopes');
    const rules=(await prepareFanoutRules(taskId,actual.board,buildRules(constraints),constraints)).rules;
    await saveForFinishing(taskId);const raw=readBoundNative(taskId,actual.board).raw;
    plan=buildGroundViaFillPlan(actual.board,constraints,{taskId,revision:state.revision,net:request.parameters.net,
      viaAccess:request.parameters.viaAccess,bridges:request.parameters.bridges||[],rules,sourceSha256:sha256(stableStringify(raw))});
  } else if(request.parameters?.bridges!==undefined){
    if(!repair||refresh||request.parameters.padKeys!==undefined)fail('Ground bridge repair cannot mix reservation scopes');
    let binding={};
    if(Array.isArray(request.parameters.bridges)&&request.parameters.bridges.some(b=>b?.continuous)){
      if(state.reconstruction)fail('Continuous ground FILL repair requires an ordinary source-bound task');
      const rules=(await prepareFanoutRules(taskId,actual.board,buildRules(constraints),constraints)).rules;
      await saveForFinishing(taskId);const raw=readBoundNative(taskId,actual.board).raw;
      binding={rules,sourceSha256:sha256(stableStringify(raw))};
    }
    plan=buildGroundBridgePlan(actual.board,constraints,{taskId,revision:state.revision,net:request.parameters.net,bridges:request.parameters.bridges,...binding});
  } else if (repair) {
    const rules=(await prepareFanoutRules(taskId,actual.board,buildRules(constraints),constraints,{sourceOnly:true})).rules;
    plan=buildGroundRepairPlan(actual.board,constraints,{taskId,revision:state.revision,net:request.parameters.net,padKeys:request.parameters.padKeys,rules});
  } else {
    const pcb=constraints.pcb||constraints;
    const rules=pcb.groundPour?.accessVias==='none'?buildRules(constraints)
      :(await prepareFanoutRules(taskId,actual.board,buildRules(constraints),constraints)).rules;
    plan = buildGroundPlan(actual.board, constraints, { taskId, revision: state.revision, net: request.parameters.net, rules, reservationRefresh:refresh,reviewId });
  }
  const file = path.join(taskDirs(taskId).candidatesDir, 'ground-' + plan.planHash + '.json');
  if (!fs.existsSync(file)) writeJson(file, plan);
  appendOperation(taskId, { kind: 'ground-plan', at: new Date().toISOString(), operationId: request.operationId, planHash: plan.planHash, revision: state.revision });
  return { ok: true, status: 'PLANNED', revision: state.revision, planHash: plan.planHash, plan,
    note: '只规划和保留空间，未写入过孔或铺铜，也未证明连通' };
}

export function loadGroundPlan(taskId, hash, board, constraints) {
  if (!/^[a-f0-9]{64}$/.test(hash)) fail('非法 ground planHash');
  const plan = JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir, 'ground-' + hash + '.json'), 'utf8'));
  const { planHash, ...body } = plan;
  if (sha256(stableStringify(body)) !== planHash || planHash !== hash || plan.taskId !== taskId) fail('地铜计划内容或任务绑定不符');
  if (plan.accessMode !== ACCESS_MODE&&!isGroundBridgePlan(plan)) fail('地铜计划缺少预留通道语义，须重新 plan_ground');
  if (plan.physicalHash !== physicalHash(board) || plan.constraintsHash !== sha256(stableStringify(constraints))
    || plan.revision !== requireState(taskId).revision) throw new ProtocolError('STALE_STATE', '地铜计划已过期；重新 plan_ground');
  if(isGroundBridgePlan(plan)){
    let recomputed;
    if(plan.accessMode==='anchored-ground-via-fill'||plan.bridges?.some(b=>b.continuous)){
      if(requireState(taskId).reconstruction)fail('Explicit ground via/FILL repair lacks supported reconstruction replay');
      const circuit=projectCircuit(taskId,constraints),rules=readCachedFanoutRules({taskId,board,rules:buildRules(constraints),circuit,
        file:path.join(taskDirs(taskId).candidatesDir,'native-fanout-cache.json')});
      if(!rules)fail('Explicit ground via repair needs current native source and exit binding');
      const raw=readBoundNative(taskId,board).raw;
      recomputed=(plan.accessMode==='anchored-ground-via-fill'?buildGroundViaFillPlan:buildGroundBridgePlan)(board,constraints,
        {taskId,revision:plan.revision,net:plan.net,viaAccess:plan.viaAccess,bridges:plan.bridges,rules,sourceSha256:sha256(stableStringify(raw))});
    } else recomputed=buildGroundBridgePlan(board,constraints,{taskId,revision:plan.revision,net:plan.net,bridges:plan.bridges});
    if(!equal(recomputed,plan))fail('Ground FILL plan cannot be reproduced from current geometry');
  } else if (!plan.repairOnly) {
    let rules=buildRules(constraints);
    if((constraints.pcb||constraints).groundPour?.accessVias!=='none'){
      rules=readCachedFanoutRules({taskId,board,rules,circuit:projectCircuit(taskId,constraints),
        file:path.join(taskDirs(taskId).candidatesDir,'native-fanout-cache.json')});
      if(!rules)fail('地铜计划缺少当前原生预留绑定；须重新 plan_ground');
    }
    let refresh=null,reviewId=null;
    if(plan.reservationRefresh){
      const state=requireState(taskId);reviewId=state.workflow?.currentReview?.reviewId;
      if(state.workflow?.stage!=='ROUTING'||!state.workflow?.routingApproval?.approved
        ||state.workflow.routingApproval.reviewId!==reviewId||plan.reservationRefresh.reviewId!==reviewId)fail('地预留刷新当前审阅绑定失效');
      refresh={originalSignature:plan.reservationRefresh.originalSignature,padKeys:plan.reservationRefresh.padKeys};
    }
    const recomputed = buildGroundPlan(board, constraints, { taskId, revision: plan.revision, net: plan.net, rules, reservationRefresh:refresh,reviewId });
    if (recomputed.planHash !== hash) fail('地铜计划不能从当前事实重算，拒绝执行');
  } else {
    let rules=buildRules(constraints);
    if(needsNativeHoleBinding(board)){
      rules=readCachedFanoutRules({taskId,board,rules,circuit:projectCircuit(taskId,constraints),
        file:path.join(taskDirs(taskId).candidatesDir,'native-hole-cache.json')});
      if(!rules)fail('地接入修复缺少当前原生孔绑定；须重新 plan_ground');
    }
    const recomputed=buildGroundRepairPlan(board,constraints,{taskId,revision:plan.revision,net:plan.net,padKeys:plan.padKeys,rules});
    if(recomputed.planHash!==hash)fail('地接入修复计划不能从当前事实重算，拒绝执行');
  }
  return plan;
}

export function verifyGroundAccessRepair(before, after, plan) {
  if(isGroundBridgePlan(plan))return verifyGroundBridgeRepair(before,after,plan);
  if(!plan?.repairOnly||plan.accessMode!==ACCESS_MODE)return {ok:false,reconcile:true,message:'缺少受控预留通道地接入修复计划'};
  const beforeIds=new Set((before.pours||[]).map(p=>p.id));
  const poursPreserved=(after.pours||[]).length===beforeIds.size&&new Set((after.pours||[]).map(p=>p.id)).size===beforeIds.size
    &&(after.pours||[]).every(p=>beforeIds.has(p.id)&&p.fillCount>0
    &&before.pours.some(({fillCount,...b})=>equal(b,(({fillCount,...a})=>a)(p))));
  const addedVias=matchAddedGroundVias(before,after,plan),vias=addedVias.matches;
  const noGroundLines=after.lines.every(l=>l.net!==plan.net);
  const priorVias=before.vias.every(v=>after.vias.some(a=>equal(a,v)));
  const priorLines=before.lines.every(v=>after.lines.some(a=>equal(a,v)));
  const protectedBoard={...after,vias:after.vias.filter(v=>!vias.includes(v)),pours:before.pours};
  const protectedUnchanged=physicalHash(before,{nativePrecision:true,canonicalAngles:true})===physicalHash(protectedBoard,{nativePrecision:true,canonicalAngles:true});
  const ok=poursPreserved&&addedVias.ok&&noGroundLines&&priorVias&&priorLines
    &&protectedUnchanged&&after.readIntegrity?.complete!==false
    &&after.vias.length===before.vias.length+plan.vias.length&&after.lines.length===before.lines.length;
  return {ok,reconcile:true,message:ok?null:'地接入修复读回不全或既有对象变化，须对账',
    checks:{poursPreserved,addedVias:addedVias.ok,noGroundLines,priorVias,priorLines,protectedUnchanged,
      emptyPourLayers:(after.pours||[]).filter(p=>!(p.fillCount>0)).map(p=>p.layerId)},
    affectedNets:[plan.net],diff:{planHash:plan.planHash,createdViaIds:vias.filter(Boolean).map(v=>v.id),createdLineIds:[],status:'GROUND_ACCESS_ADDED_COLD_DRC_PENDING'}};
}
export function verifyGroundApplication(before, after, plan) {
  if (!plan || plan.accessMode !== ACCESS_MODE) return { ok: false, reconcile: true, message: '缺少绑定的预留通道地铜计划' };
  const pours = after.pours.filter((p) => p.net === plan.net);
  // Native readback may reverse the ring and remove floating-point noise.
  const matchesPolygon = (p) => sameSimpleOutline(p.polygon, plan.polygon, 1e-7);
  const matched = plan.layers.every((l) => pours.filter((p) => p.layerId === l && p.fillCount > 0
    && p.preserveSilos === false && p.fillMethod === 'solid' && matchesPolygon(p)).length === 1);
  const addedVias = matchAddedGroundVias(before, after, plan), vias = addedVias.matches;
  const noGroundLines = after.lines.every(l => l.net !== plan.net);
  const unchanged = equal(before.components, after.components)
    && before.lines.every((l) => after.lines.some((a) => equal(l, a)))
    && before.vias.every((v) => after.vias.some((a) => equal(v, a)));
  const protectedBoard={...after,vias:after.vias.filter(v=>!vias.includes(v)),pours:before.pours};
  const protectedUnchanged=physicalHash(before,{nativePrecision:true,canonicalAngles:true})===physicalHash(protectedBoard,{nativePrecision:true,canonicalAngles:true});
  const ok = unchanged && protectedUnchanged && after.readIntegrity?.complete!==false && matched && addedVias.ok && noGroundLines
    && after.vias.length === before.vias.length + plan.vias.length
    && after.lines.length === before.lines.length
    && after.pours.length === plan.layers.length;
  return { ok, reconcile: true, message: ok ? null : '地铜/地孔读回不全、出现普通地线或既有对象变化，须对账',
    checks:{matchedPours:matched,addedVias:addedVias.ok,noGroundLines,protectedUnchanged,
      componentsAndPriorCopperUnchanged:unchanged,emptyPourLayers:pours.filter(p=>!(p.fillCount>0)).map(p=>p.layerId)},
    affectedNets: [plan.net], diff: { planHash: plan.planHash, createdViaIds: vias.filter(Boolean).map((v) => v.id),
      createdLineIds: [], createdPourIds: pours.map((p) => p.id), status: 'POURS_REBUILT_CONNECTIVITY_PENDING_COLD_DRC' } };
}
export function verifyGroundCold(board, plan, drc, coldConsistent) {
  if (!plan) return { status: 'NOT_RUN', reason: '没有已执行的地铜计划' };
  const preserved=plan.preservedGroundVias||[];
  if(preserved.some(v=>!board.vias.some(a=>equal(a,v))))return {status:'NOT_VERIFIED',reason:'既有封装地孔读回变化'};
  const fakeBefore = { ...board, pours: [], vias: board.vias.filter((v) => v.net !== plan.net||preserved.some(p=>equal(p,v))) };
  const readback = verifyGroundApplication(fakeBefore, board, plan);
  let actualBindings;
  try{actualBindings=boardGroundPads(board,plan.net);}catch(e){return {status:'NOT_VERIFIED',reason:e.message};}
  const actualPads=actualBindings.map(p=>p.key).sort(),padMatch=equal(actualPads,plan.pads.map(p=>p.padKey??p.ref+':'+p.padNumber).sort());
  const padGeometryMatch=plan.pads.every(p=>actualBindings.some(({pad:a,key})=>key===(p.padKey??p.ref+':'+p.padNumber)
    &&Math.hypot(a.x-p.x,a.y-p.y)<.6&&a.layerId===p.layerId));
  const pass = readback.ok && padMatch && padGeometryMatch && drc.checked === true && drc.total === 0 && coldConsistent === true
    && board.nativeGroundRules?.defaultsOnly === true
    && board.nativeGroundRules.copperClearanceMil >= plan.nativeRules.copperClearanceMil;
  return { status: pass ? 'PASS' : 'NOT_VERIFIED', net: plan.net, padCount: actualPads.length,
    readback: readback.ok, padMatch, padGeometryMatch, nativeDrcClean: drc.checked === true && drc.total === 0,
    coldConsistent, scope: '原生 POUR/POURED + 全部计划地盘 + 冷开原生 DRC；无独立铺铜连通求解器' };
}

export function combineGroundPlans(initial,repairs=[]){
  if(!initial)return null;
  const valid=p=>{const {planHash,...body}=p;return planHash===sha256(stableStringify(body));};
  if(!valid(initial)||initial.repairOnly||initial.accessMode!==ACCESS_MODE)fail('铺铜冷开证据缺少有效预留通道初始计划');
  let previous=initial.revision;
  for(const p of repairs){
    if(!valid(p)||!p.repairOnly||p.accessMode!==ACCESS_MODE||p.taskId!==initial.taskId||p.net!==initial.net||p.constraintsHash!==initial.constraintsHash
      ||!equal(p.layers,initial.layers)||p.revision<=previous||!p.padKeys?.length)fail('地接入冷开计划链不完整或绑定不符');
    if(!p.protectedPours?.every(q=>q.net===initial.net&&sameSimpleOutline(q.polygon,initial.polygon,1e-7)))fail('地接入冷开计划改变了铺铜边界');
    previous=p.revision;
  }
  return {...initial,vias:[initial,...repairs].flatMap(p=>p.vias),accessLines:[initial,...repairs].flatMap(p=>p.accessLines||[]),
    appliedPlanHashes:[initial,...repairs].map(p=>p.planHash)};
}
export function groundResultCounts(board,net,drc,proof){
  const model=netConnectivity(board,net);
  return {net,totalPads:model.padCount,modelUnprovenPads:model.status!=='NOT_VERIFIED'&&!model.requiresCopperIslandProof&&(proof?.status==='PASS'||model.connected)?0:model.padCount,
    ...(model.status==='NOT_VERIFIED'?{modelStatus:'NOT_VERIFIED',unverifiedPads:model.unverifiedPads}:{}),
    ...(model.requiresCopperIslandProof?{requiresCopperIslandProof:true,splitPads:model.splitPads}:{}),
    modelGroupCount:model.groupCount,nativeDrcUnconnectedObjects:drc?.checked===true?(drc.unconnectedObjectsByNet?.[net]??(drc.total===0?0:null)):null,
    note:'模型未证明连通的焊盘数与原生未连对象数分别统计；铺铜连通由冷开原生证据证明'};
}

export function applyGroundConnectivityProof(conn, proof) {
  if (proof.status !== 'PASS') return conn;
  const nets = conn.nets.map((n) => n.net === proof.net&&n.status!=='NOT_VERIFIED'&&!n.requiresCopperIslandProof ? { ...n, status: 'CONNECTED', connected: true,
    groupCount: 1, groups: undefined, proofSource: 'cold-native-DRC-with-POURED' } : n);
  return { nets, totals: { nets: nets.length,
    connected: nets.filter((n) => n.status === 'CONNECTED').length,
    singlePin: nets.filter((n) => n.status === 'SINGLE_PIN').length,
    unconnected: nets.filter((n) => n.status === 'UNCONNECTED').length,
    unconnectedPads: nets.filter((n) => n.status === 'UNCONNECTED').reduce((s, n) => s + n.padCount, 0),
    ...(nets.some(n=>n.status==='NOT_VERIFIED')?{notVerified:nets.filter(n=>n.status==='NOT_VERIFIED').length,notVerifiedPads:nets.filter(n=>n.status==='NOT_VERIFIED').reduce((s,n)=>s+n.padCount,0)}:{}) } };
}
