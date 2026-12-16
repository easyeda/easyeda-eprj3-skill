/** Checks declared project intent against saved copper; no result is inferred from a route plan. */
import { projectPlan } from './project-plan.mjs';
import { pcbRouteQuality } from '../../scripts/pcb-route-quality.mjs';
import { netPath, sdioLengths } from '../../scripts/pcb-path-length.mjs';
import { layoutEnvelopes, verifyEscapeBands, verifyEscapeCorridors, verifyPlacementIntent } from './layout-only.mjs';
import { canonicalEdge, verifyConnectorOrientations } from './connector-orientation.mjs';
import { bindRequiredNetRoles, verifyPowerTargetWidth } from '../../scripts/pcb-required-quality.mjs';
import {planPlacementEscapes} from '../../scripts/pcb-placement-escapes.mjs';
import {signalFanoutOptions,verifyFanoutLines} from '../../scripts/pcb-outward-fanout.mjs';
import {groundAccessOptions,verifyGroundAccess} from '../../scripts/pcb-ground-access.mjs';
import {sameSimpleOutline,parseSimpleOutline} from '../../scripts/pcb-simple-outline.mjs';
import {placementPolicy,nativePlacementNodes,placementBoundary,preferredConnectorDefault,boxInset,PLACEMENT_EPS} from './placement-geometry.mjs';
import {nativeCopperOutline} from '../../scripts/pcb-copper-boundary.mjs';
import {verifyBoardThickness} from './board-thickness.mjs';
import {auditLayoutServices} from './layout-services.mjs';
import {auditNativeRegularity,layoutRegularityPolicy} from './layout-regularity.mjs';

const points = polygon => {
  const parsed=parseSimpleOutline(polygon);
  return parsed.ok?parsed.points:[];
};
export function sameOutline(a, b) {
  return sameSimpleOutline(a,b,.11);
}

export function verifyProjectConstraints(data, circuit, {groundAccessPlan,includeArrangementDiagnostics=true}={}) {
  const plan = projectPlan(circuit), checks = [], diagnostics=[], pcb = circuit.pcb || {};
  const add = (rule, ok, details = {}) => checks.push({ rule, status: ok === null ? 'NOT_VERIFIED' : ok ? 'PASS' : 'FAIL', ...details });
  if(pcb.connectors===null)add('CONNECTOR_INPUT',false,{reason:'Explicit null connectors are not an undeclared connector policy'});
  checks.push(...verifyBoardThickness(pcb,data).checks);
  if (!data?.pads || !data.lines || !data.vias) return { ok: false, checks: [...checks,{ rule: 'GEOMETRY', status: 'NOT_VERIFIED', reason: '缺实际几何' }] };
  for (const error of plan.errors) add('PROJECT_INPUT', false, { reason: error });
  if(pcb.routingStyle?.forbidExposedRightAngles===true){
    const quality=pcbRouteQuality(data);
    add('TRACE_RIGHT_ANGLE',!quality.rightAngleBends.length,{violations:quality.rightAngleBends,
      protectedJunctions:quality.protectedRightAngleJunctions});
  }
  if(pcb.layoutServices!==undefined){
    try{checks.push(...auditLayoutServices(nativePlacementNodes(data,circuit),circuit).checks);}
    catch(e){add('LAYOUT_SERVICES',null,{reason:e.message});}
  }
  try{
    const policy=layoutRegularityPolicy(pcb),refs=new Set(circuit.components.map(c=>c.ref));
    if(policy.groups.some(g=>g.refs.some(ref=>!refs.has(ref))))throw Error('Unknown functional row ref');
  }catch(e){add('LAYOUT_REGULARITY_INPUT',null,{reason:e.message});}
  if(pcb.edgeMountAllowances!==undefined){
    try{
      const policy=placementPolicy(pcb),outline=nativeCopperOutline(data);
      if(policy.edgeMountPolicy)for(const node of nativePlacementNodes(data,circuit)){
        const proof=placementBoundary(node,node,outline,policy);
        if(proof.edgeMount)checks.push(...proof.edgeMount.checks);
      }
    }catch(e){add('EDGE_MOUNT_ALLOWANCES',null,{reason:e.message});}
  }
  if(pcb.groundAccess){
    try{if(groundAccessOptions(pcb.groundAccess).enabled){
      const declared=groundAccessOptions(pcb.groundAccess);
      if(groundAccessPlan){
        const roles=bindRequiredNetRoles(data,circuit),ground=plan.groundNets[0],actualGround=roles.mapping[ground]||ground;
        if(groundAccessPlan.enabled!==true||groundAccessPlan.net!==actualGround||JSON.stringify(groundAccessPlan.options)!==JSON.stringify(declared))throw Error('绑定地接入计划与项目选项或实际地网不一致');
      }
      // A trusted executor may supply its preserved generation plan. Replanning
      // with a newer search order must not silently change required via IDs/positions.
      const prepared=groundAccessPlan?{ok:true,report:{groundAccess:groundAccessPlan}}:planPlacementEscapes(data,circuit);
      if(!prepared.ok)add('GROUND_ACCESS',null,{reason:'实际几何不能重建地接入计划',detail:prepared});
      else if(pcb.layoutOnly)add('GROUND_ACCESS_READINESS',true,{signature:prepared.report.groundAccess.signature,statusDetail:'RESERVED_NOT_CONNECTED'});
      else{const numbers=pcb.outline.filter(n=>typeof n==='number'),outlineSegs=[];for(let i=0;i+3<numbers.length;i+=2)outlineSegs.push({x1:numbers[i],y1:numbers[i+1],x2:numbers[i+2],y2:numbers[i+3]});
        const {status:statusDetail,...proof}=verifyGroundAccess(prepared.report.groundAccess,data,{pads:data.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})),outlineSegs,slots:[],dpPairs:[]});add('GROUND_ACCESS',proof.ok,{...proof,statusDetail});}
    }}catch(e){add('GROUND_ACCESS',null,{reason:e.message});}
  }
  if(pcb.signalFanout){
    try{if(signalFanoutOptions(pcb.signalFanout).enabled){
      const prepared=planPlacementEscapes(data,circuit);
      if(!prepared.ok)add('OUTWARD_FANOUT',null,{reason:'实际几何无法重建出口计划',detail:prepared});
      else if(pcb.layoutOnly)add('OUTWARD_FANOUT_READINESS',true,{signature:prepared.report.outwardFanout.signature,statusDetail:'PLANNED_NOT_ROUTED'});
      else{const proof=verifyFanoutLines(prepared.report.outwardFanout,data.lines,data.vias);add('OUTWARD_FANOUT',proof.ok,proof);}
    }}catch(e){add('OUTWARD_FANOUT',null,{reason:e.message});}
  }
  if(pcb.escapeCorridors){
    try{const proof=verifyEscapeCorridors(data,circuit);
      if(proof.mode==='hard')add('ESCAPE_CORRIDORS',proof.status==='NOT_VERIFIED'?null:proof.ok,proof);
      else diagnostics.push({rule:'ESCAPE_CORRIDORS',...proof});
    }catch(e){add('ESCAPE_CORRIDORS',null,{reason:e.message});}
  }
  if(pcb.headerChannel||(pcb.peripheralRows||[]).length||pcb.placementRegions!==undefined||pcb.placementKeepouts!==undefined){
    try{const proof=verifyPlacementIntent(data,circuit);add('PLACEMENT_INTENT',proof.ok,proof);}
    catch(e){add('PLACEMENT_INTENT',null,{reason:e.message});}
  }
  if((pcb.escapeBandHardMil??0)>0||(pcb.escapeBandMil??0)>0){
    try{const proof=verifyEscapeBands(data,circuit);add('ESCAPE_BANDS',proof.ok,proof);}
    catch(e){add('ESCAPE_BANDS',null,{reason:e.message});}
  }
  if (pcb.outline && pcb.outlineEstimated !== true) {
    const polys = data.docs?.find(d => d.docType === 'PCB')?.recs?.filter(r => r.type === 'POLY' && r.body.layerId === 11) || [];
    const actual = data.outline || (polys.length === 1 ? polys[0].body.path : null);
    add('FIXED_OUTLINE', actual ? sameOutline(pcb.outline, actual) : null, { reason: actual ? '比较实际闭合多边形，允许起点/方向不同' : '未取得唯一原生板框', actual });
  }
  const diffNets = plan.differentialPairs.flatMap(p => [p.positive, p.negative]);
  if (diffNets.length && !pcb.layoutOnly) {
    const geometry = pcbRouteQuality({ ...data, differentialNets: diffNets });
    add('DIFF_CORNERS', !geometry.diffCorners.length, { violations: geometry.diffCorners });
    for (const pair of plan.differentialPairs) {
      const lines = data.lines.filter(l => l.net === pair.positive || l.net === pair.negative);
      const widths = [...new Set(lines.map(l => Number(l.w.toFixed(3))))];
      add('DIFF_WIDTH:' + pair.name, lines.length > 0 && widths.length === 1 && (pair.widthMil == null || Math.abs(widths[0] - pair.widthMil) < .05), { widths });
      const counts = [pair.positive, pair.negative].map(n => data.vias.filter(v => v.net === n).length);
      add('DIFF_VIA_COUNT:' + pair.name, counts[0] === counts[1], { counts });
      const lengths = [pair.positive, pair.negative].map((net, i) => {
        const ps = data.pads.filter(p => p.net === net);
        const ends = i ? pair.negativePath : pair.positivePath;
        const resolve = key => ps.find(p => p.k === key || `${p.ref}.${p.num}` === key)?.k;
        if (!ends && ps.length !== 2) return { ok: false, error: '多端网络需要声明source/target路径' };
        const source = ends ? resolve(ends.source) : ps[0]?.k, target = ends ? resolve(ends.target) : ps[1]?.k;
        return source && target ? netPath(data, net, source, target) : { ok: false, error: '端点不存在' };
      });
      const skewMil = lengths.every(p => p.ok) ? Math.abs(lengths[0].lengthMil - lengths[1].lengthMil) : null;
      add('DIFF_SKEW:' + pair.name, pair.maxSkewMil == null ? null : skewMil !== null && skewMil <= pair.maxSkewMil,
        { skewMil, maxSkewMil: pair.maxSkewMil ?? null, reason: pair.maxSkewMil == null ? '缺项目长度差容差，禁止用固定旧工程值冒充验收' : undefined,
          paths: lengths.map(p => ({ ok: p.ok, lengthMil: p.lengthMil, error: p.error })) });
      /* 实际间距/阻抗没有已校准的项目检查器，声明它们时必须如实阻断。 */
      if (pair.gapMil != null || pair.impedanceOhm != null) add('DIFF_IMPEDANCE_GAP:' + pair.name, null,
        { reason: '须接入与项目叠层匹配的间距/阻抗验证器；创建差分对象或两线等长不能替代此验证' });
    }
  }
  const groups = pcb.equalLengthGroups || [];
  const list = groups.length && groups[0].paths ? groups : groups.length ? [{ name: 'EQUAL_LENGTH', paths: groups, toleranceMil: pcb.equalLengthToleranceMil }] : [];
  for (const group of pcb.layoutOnly?[]:list) {
    const tolerance = group.toleranceMil ?? pcb.equalLengthToleranceMil;
    if (tolerance == null) { add('EQUAL_LENGTH:' + group.name, null, { reason: '缺当前项目的等长容差，禁止套用旧工程默认值' }); continue; }
    const measured = sdioLengths(data, group.paths, tolerance);
    add('EQUAL_LENGTH:' + group.name, measured.ok, measured);
  }
  const roleBinding=bindRequiredNetRoles(data,circuit);
  for (const item of pcb.layoutOnly?[]:plan.powerNets) {
    if (typeof item === 'string' || item.widthMil == null) continue;
    const {status,...details}=verifyPowerTargetWidth(data,{...item,name:roleBinding.mapping[item.name]||item.name,targetSource:'project'});
    add('POWER_WIDTH:' + item.name,status==='NOT_VERIFIED'?null:status==='PASS',details);
  }
  const components = data.docs?.find(d => d.docType === 'PCB')?.recs?.filter(r => r.type === 'COMPONENT') || [];
  for(const [ref,layer]of Object.entries(pcb.componentLayers||{})){const actual=components.find(r=>r.body.attrs?.Designator===ref)?.body;add('COMPONENT_LAYER:'+ref,actual?actual.layerId===layer:null,{actual:actual?.layerId,expected:layer});}
  for (const ref of pcb.lockedRefs || []) {
    const actual = components.find(r => r.body.attrs?.Designator === ref)?.body, expected = pcb.positions?.[ref];
    add('LOCKED_POSITION:' + ref, actual && expected ? Math.hypot(actual.x - expected[0], actual.y - expected[1]) <= .11 : null,
      { actual: actual && [actual.x, actual.y], expected: expected || null });
    if(pcb.rotations?.[ref]!=null){const delta=actual?Math.abs((((actual.angle-pcb.rotations[ref])%360)+540)%360-180):null;
      add('LOCKED_ROTATION:'+ref,delta===null?null:delta<=.11,{actual:actual?.angle,expected:pcb.rotations[ref]});}
  }
  const outlines = data.docs?.find(d => d.docType === 'PCB')?.recs?.filter(r => r.type === 'POLY' && r.body.layerId === 11) || [];
  const actualOutline = data.outline || (outlines.length === 1 ? outlines[0].body.path : null);
  const poly = points(actualOutline);
  let connectorPolicy,connectorNodes;
  if(plan.connectors.length&&data.docs?.some(doc=>doc.docType==='PCB'))try{connectorPolicy=placementPolicy(pcb);connectorNodes=nativePlacementNodes(data,circuit);}catch(e){add('CONNECTOR_GEOMETRY',null,{reason:e.message});}
  for (const item of plan.connectors.filter(c => c && !(pcb.lockedRefs || []).includes(c.ref))) {
    if(Array.isArray(pcb.edgeMountAllowances)&&pcb.edgeMountAllowances.some(a=>a.ref===item.ref))continue;
    const pads = data.pads.filter(p => p.ref === item.ref);
    if (!poly.length || !pads.length) { add('CONNECTOR_EDGE:' + item.ref, null, { reason: '缺实际板框/接口焊盘' }); continue; }
    // Placement uses the full native footprint envelope. Routing must measure
    // the same mating/body edge instead of switching back to the pad bank.
    const envelope=data.docs?.some(d=>d.docType==='PCB')?layoutEnvelopes(data,circuit).find(n=>n.ref===item.ref)?.box:null;
    const corners = envelope?[[envelope.x0,envelope.y0],[envelope.x0,envelope.y1],[envelope.x1,envelope.y0],[envelope.x1,envelope.y1]]:pads.flatMap(p => {
      const cs = Math.cos((p.ang || 0) * Math.PI / 180), sn = Math.sin((p.ang || 0) * Math.PI / 180);
      return [[-1,-1],[-1,1],[1,-1],[1,1]].map(([sx,sy]) => [p.x + sx*p.hw*cs - sy*p.hh*sn, p.y + sx*p.hw*sn + sy*p.hh*cs]);
    });
    const box = { x0: Math.min(...corners.map(p=>p[0])), x1: Math.max(...corners.map(p=>p[0])), y0: Math.min(...corners.map(p=>p[1])), y1: Math.max(...corners.map(p=>p[1])) };
    const distances = { left: box.x0 - Math.min(...poly.map(p=>p[0])), right: Math.max(...poly.map(p=>p[0])) - box.x1,
      top: box.y0 - Math.min(...poly.map(p=>p[1])), bottom: Math.max(...poly.map(p=>p[1])) - box.y1 };
    const distance = item.edge && item.edge !== 'auto' ? distances[canonicalEdge(item.edge)] : Math.min(...Object.values(distances));
    const inset=boxInset(box,actualOutline),node=connectorNodes?.find(node=>node.ref===item.ref);
    const preferred=node&&connectorPolicy&&!connectorPolicy.preferredConnectorPolicy?.connectorInsetDeclared?preferredConnectorDefault(node,node,actualOutline,connectorPolicy,box):null;
    if(preferred){
      const boundary=placementBoundary(node,node,actualOutline,connectorPolicy,box);
      add('CONNECTOR_CONTAINMENT:'+item.ref,preferred.ok&&boundary.ok,{...preferred,placementBoundary:boundary});
      diagnostics.push({rule:'CONNECTOR_EDGE:'+item.ref,status:'NOT_VERIFIED',defaultMil:20,...preferred,
        reason:'The project declares this complete unchanged native connector pose; its undeclared 20mil placement target is not an engineering requirement'});
      continue;
    }
    add('CONNECTOR_EDGE:' + item.ref, inset!==null&&inset+PLACEMENT_EPS>=0 && Number.isFinite(pcb.connectorInsetMil===undefined?20:pcb.connectorInsetMil) && Math.abs(distance - (pcb.connectorInsetMil===undefined?20:pcb.connectorInsetMil)) <= .2,
      { edge: item.edge || 'auto', distanceMil: distance, scope: envelope?'实际焊盘与可用原生丝印/装配图外廓；完整壳体及插拔空间未验收':'仅实际焊盘包围盒；壳体、配合方向和插拔空间未验收' });
  }
  try{const orientation=verifyConnectorOrientations(data,circuit);checks.push(...orientation.checks);}
  catch(e){add('CONNECTOR_ORIENTATION',null,{reason:e.message});}
  const deferred=pcb.layoutOnly?[
    ...plan.powerNets.map(p=>({rule:'POWER_WIDTH:'+(p.name??p),status:'NOT_VERIFIED',reason:'仅布局阶段没有铜线，留待布线后独立验收'})),
    ...plan.differentialPairs.map(p=>({rule:'DIFFERENTIAL:'+p.name,status:'NOT_VERIFIED',reason:'仅布局阶段不验收差分铜箔'})),
    ...list.map(p=>({rule:'EQUAL_LENGTH:'+p.name,status:'NOT_VERIFIED',reason:'仅布局阶段不验收走线长度'}))]:[];
  if(includeArrangementDiagnostics)try{
    diagnostics.push({rule:'FUNCTIONAL_ROW_AND_SPACING',...auditNativeRegularity(nativePlacementNodes(data,circuit),circuit)});
  }catch(e){diagnostics.push({rule:'FUNCTIONAL_ROW_AND_SPACING',status:'NOT_VERIFIED',reason:e.message});}
  return { ok: checks.every(c => c.status === 'PASS'), checks, diagnostics, pending: [...plan.pending,...deferred],
    scope: '仅验收已实现的项目约束；阻抗、回流连续性、天线与制造验证不由几何检查推定通过' };
}
