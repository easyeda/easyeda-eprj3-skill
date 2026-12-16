/** Deterministic placement from actual imported pads. No copper generation. */
import {placementPolicy,boundedPlacementStep,nativePlacementNodes,placementConflict,placementBoundary,rectangularKeepoutConflict,boxInside,rotateNativePads as rotatePads,moveNativePads,placementPreference} from './placement-geometry.mjs';
import {classifyBoard,netRole} from './component-roles.mjs';
import { parseSimpleOutline } from '../../scripts/pcb-simple-outline.mjs';
import { canonicalEdge, resolveConnectorOrientations } from './connector-orientation.mjs';
import {nativeFootprintVias,nativeStandaloneVias} from '../../scripts/pcb-footprint-vias.mjs';
import { planPlacementEscapes, placementPreservesEscapes } from '../../scripts/pcb-placement-escapes.mjs';
import { validatePlacementOptions, peripheralGroups, headerChannelFor, channelContains, planPeripheralRows, verifyPeripheralRows } from './peripheral-placement.mjs';
import { escapeCorridorPolicy } from './escape-corridors.mjs';
import {placementIntentPolicy,evaluatePlacementIntent,auditPlacementIntent,regionPlacementSamples} from './placement-intent.mjs';
const gapOf = pcb => placementPolicy(pcb).componentGapMil;
const componentRows = data => data.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT');
const shift=(b,x,y)=>({x0:b.x0+x,x1:b.x1+x,y0:b.y0+y,y1:b.y1+y});
const collision=placementConflict;
const boardOutline=pcb=>{const outline=parseSimpleOutline(pcb.outline);if(!outline.ok)throw new Error('布局板框须为单一闭合简单直线多边形: '+outline.reason);return outline;};
const boardBounds=pcb=>boardOutline(pcb).bbox;
const contains=boxInside;
const nodesFor=nativePlacementNodes;
// Whole-package bands are explicit project intent. Automatic hard reservations
// use actual stems/vias instead of banning nearby bypass parts by a fixed ring.
function escapeBandPolicy(nodes,circuit){
  const pcb=circuit.pcb,hard=pcb.escapeBandHardMil??0,band=pcb.escapeBandMil??hard;
  if(![hard,band].every(v=>Number.isFinite(v)&&v>=0)||band<hard)throw Error('escapeBand 需要非负有限 mil 数值，band 不得小于 hard');
  const cores=nodes.filter(n=>new Set(n.pads.filter(p=>!p.through).map(p=>String(p.num??p.k))).size>=16);
  const roles=classifyBoard({components:nodes.map(n=>({ref:n.ref,pads:n.pads.map(p=>({...p,padNumber:p.num}))}))},circuit);
  const bypass=(node,core)=>{
    const role=roles.byRef.get(node.ref);
    return role?.role==='decoupling'&&(role.servedBy?.ref===core.ref||role.serviceCandidates?.some(c=>c.ref===core.ref));
  };
  const conflict=(core,coreBox,node,nodeBox)=>{
    if(core.ref===node.ref||!(core.through||node.through||core.layer===node.layer))return null;
    const overlap=margin=>margin>0&&coreBox.x0-margin<nodeBox.x1&&coreBox.x1+margin>nodeBox.x0
      &&coreBox.y0-margin<nodeBox.y1&&coreBox.y1+margin>nodeBox.y0;
    if(overlap(hard))return {core:core.ref,component:node.ref,kind:'hard',marginMil:hard};
    if(!bypass(node,core)&&overlap(band))return {core:core.ref,component:node.ref,kind:'band',marginMil:band};
    return null;
  };
  return {hard,band,cores,conflict,configured:hard>0||band>0};
}
export function planLayout(data,circuit,{reserveEscapes=true}={}) {
  validatePlacementOptions(circuit);
  const orientation=resolveConnectorOrientations(data,circuit);
  if(!orientation.ok)throw new Error('接口朝向缺少依据: '+JSON.stringify(orientation.checks.filter(c=>c.status==='NOT_VERIFIED')));
  const rotations={...(circuit.pcb.rotations||{}),...Object.fromEntries(orientation.connectors.filter(c=>c.rotation!=null).map(c=>[c.ref,c.rotation]))};
  const policy=placementPolicy(circuit.pcb);
  for(const item of policy.edgeMountPolicy?.items||[])rotations[item.ref]=item.expectedPose.rotationDeg;
  for(const ref of circuit.pcb.lockedRefs||[]){const body=componentRows(data).find(r=>r.body.attrs.Designator===ref)?.body;if(body)rotations[ref]=circuit.pcb.rotations?.[ref]??body.angle??0;}
  const pcb=circuit.pcb,edge=placementPolicy(pcb).edgeClearanceMil,outline=boardOutline(pcb),bb=outline.bbox,nodes=nodesFor(data,circuit,rotations),byRef=new Map(nodes.map(n=>[n.ref,n])),placed=new Map(),gap=gapOf(pcb);
  const intentPolicy=placementIntentPolicy(circuit,nodes.map(n=>n.ref));
  const sharesFace=(a,b)=>a.through||b.through||a.layer===b.layer;
  const box=(n,x,y)=>shift(n.local,x,y);
  const boundary=(n,x,y)=>placementBoundary(n,{x,y,rotation:n.rotation,layer:n.layer},outline,policy,box(n,x,y));
  const bands=escapeBandPolicy(nodes,circuit),coreRefs=new Set(bands.cores.map(n=>n.ref));
  const corridors=escapeCorridorPolicy(nodes,circuit);
  if(corridors.options.mode==='hard'&&corridors.unsupported.length)throw Error('escapeCorridors 无法验证硬约束: '+JSON.stringify(corridors.unsupported));
  const escapeBlocked=(n,x,y)=>bands.configured&&[...placed.values()].some(p=>{
    const other=byRef.get(p.ref),candidate=box(n,x,y);
    return coreRefs.has(p.ref)&&bands.conflict(other,p.box,n,candidate)
      ||coreRefs.has(n.ref)&&bands.conflict(n,candidate,other,p.box);
  });
  let reservation={lines:[],vias:[]};const reservationHistory=[],blockedByEscapes=new Map();
  // Resolve explicit channels only after their mechanical anchors are placed.
  let headerChannel=null,peripheralReservations=[];
  const peripheralRows=peripheralGroups(circuit),peripheralRefs=new Set(peripheralRows.flatMap(r=>r.refs));
  const refreshReservations=after=>{
    const predicted=predictPlacementGeometry(data,Object.fromEntries(placed));
    const next=planPlacementEscapes(predicted,circuit,{includeRefs:[...placed.keys()]});
    reservationHistory.push({after,ok:next.ok,reason:next.reason,error:next.error,...next.report});
    if(next.ok)reservation=next;
  };
  const movedPads=(n,x,y)=>n.pads.map(p=>({...p,x:(p.rx??p.x)+x-n.x,y:(p.ry??p.y)+y-n.y,rx:(p.rx??p.x)+x-n.x,ry:(p.ry??p.y)+y-n.y,
    ...(p.polygonPoints?{polygonPoints:p.polygonPoints.map(([px,py])=>[px+x-n.x,py+y-n.y])}:{})}));
  const free=(n,x,y)=>{
    if(!evaluatePlacementIntent(intentPolicy,{...n,box:box(n,x,y)}).ok)return false;
    if(!boundary(n,x,y).ok||![...placed.values()].every(p=>!sharesFace(n,p)||!collision(box(n,x,y),p.box,gap)))return false;
    if(escapeBlocked(n,x,y)){blockedByEscapes.set(n.ref,(blockedByEscapes.get(n.ref)||0)+1);return false;}
    if(corridors.options.mode==='hard'&&corridors.impact(n,x,y,placed.values()).hits)return false;
    if(!channelContains(n,box(n,x,y),headerChannel,pcb))return false;
    if(peripheralReservations.some(r=>!r.refs.includes(n.ref)&&rectangularKeepoutConflict(box(n,x,y),r.box,r.reserveMarginMil)))return false;
    if(!placementPreservesEscapes(movedPads(n,x,y),reservation)){blockedByEscapes.set(n.ref,(blockedByEscapes.get(n.ref)||0)+1);return false;}
    return true;
  };
  const put=(n,x,y,locked,reason)=>{if(!free(n,x,y))throw new Error('布局锚点越界/相撞/违反显式区域: '+n.ref+' '+JSON.stringify({box:box(n,x,y),intent:evaluatePlacementIntent(intentPolicy,{...n,box:box(n,x,y)}).violations,outside:!contains(outline,box(n,x,y),edge),collides:[...placed.values()].filter(p=>sharesFace(n,p)&&collision(box(n,x,y),p.box,gap)).map(p=>({ref:p.ref,box:p.box}))}));placed.set(n.ref,{ref:n.ref,x,y,rotation:n.rotation,layer:n.layer,through:n.through,locked,reason,box:box(n,x,y)});};
  for(const ref of pcb.lockedRefs||[]){const n=byRef.get(ref),p=pcb.positions[ref];if(!n||!p)throw new Error('固定器件缺失: '+ref);put(n,p[0],p[1],true,'user-mechanical');}
  for(const item of policy.edgeMountPolicy?.items||[]){
    if(placed.has(item.ref))continue;
    const n=byRef.get(item.ref),p=item.expectedPose;
    if(!n)throw Error('Missing edge-mounted component: '+item.ref);
    put(n,p.xMil,p.yMil,true,'project-edge-mount-binding');
  }
  const edgeGroups=new Map();
  for(const item of orientation.connectors){if(placed.has(item.ref))continue;const edge=item.edge&&item.edge!=='auto'?canonicalEdge(item.edge):'top';if(!edgeGroups.has(edge))edgeGroups.set(edge,[]);edgeGroups.get(edge).push(byRef.get(item.ref));}
  for(const [edge,items]of edgeGroups){if(items.some(n=>!n))throw new Error('接口在实际PCB中缺失');const vertical=['left','right'].includes(edge),inset=pcb.connectorInsetMil??20,cgap=pcb.connectorGapMil??60;
    if(![inset,cgap].every(v=>Number.isFinite(v)&&v>=0))throw Error('接口内缩/间距须为非负有限 mil');
    const total=items.reduce((s,n)=>s+(vertical?n.local.y1-n.local.y0:n.local.x1-n.local.x0),0)+(items.length-1)*cgap;
    let cursor=(vertical?bb.y0:bb.x0)+((vertical?bb.y1-bb.y0:bb.x1-bb.x0)-total)/2;
    for(const n of items){const x=vertical?(edge==='left'?bb.x0+inset-n.local.x0:bb.x1-inset-n.local.x1):cursor-n.local.x0;
      const y=vertical?cursor-n.local.y0:(edge==='top'?bb.y0+inset-n.local.y0:bb.y1-inset-n.local.y1);
      // A centred edge group is only a target. Existing fixed connectors/holes
      // must participate in bounded along-edge search before anything is placed.
      const axis=vertical?'y':'x',other=vertical?'x':'y',localLo=n.local[axis+'0'],localHi=n.local[axis+'1'];
      const lo=bb[axis+'0']+placementPolicy(pcb).edgeClearanceMil-localLo,hi=bb[axis+'1']-placementPolicy(pcb).edgeClearanceMil-localHi;
      const preferred=placementPreference(pcb,n.ref),target=preferred?.[vertical?1:0]??(vertical?y:x),candidates=[target,vertical?y:x,lo,hi];
      for(const p of placed.values())if(sharesFace(n,p))candidates.push(p.box[axis+'0']-gap-localHi,p.box[axis+'1']+gap-localLo);
      const step=boundedPlacementStep(pcb.placementGridMil??40,bb.x1-bb.x0,bb.y1-bb.y0);
      for(let value=Math.ceil(lo/step)*step;value<=hi;value+=step)candidates.push(value);
      const position=value=>({...{[axis]:value,[other]:vertical?x:y}});
      // Native storage has four decimal places. Test the representable points
      // on either side of an exact boundary instead of promising a fractional
      // gap that rounds into a collision when written to the real document.
      const representable=candidates.flatMap(v=>[Math.floor(v*1e4)/1e4,Math.ceil(v*1e4)/1e4]);
      const selected=[...new Set(representable)].filter(v=>v>=lo-1e-8&&v<=hi+1e-8).sort((a,b)=>Math.abs(a-target)-Math.abs(b-target)||a-b)
        .map(position).find(p=>free(n,p.x,p.y));
      if(!selected)throw Error('接口沿固定板边有界搜索未找到位置（放不下，非数学无解证明）: '+n.ref);
      put(n,selected.x,selected.y,true,'connector-edge:'+edge);cursor+=(vertical?n.local.y1-n.local.y0:n.local.x1-n.local.x0)+cgap;}}
  headerChannel=headerChannelFor(nodes.filter(n=>placed.has(n.ref)).map(n=>({...n,x:placed.get(n.ref).x,y:placed.get(n.ref).y})),pcb);
  for(const p of placed.values())if(!channelContains(byRef.get(p.ref),p.box,headerChannel,pcb))throw Error('固定功能器件越出显式排针通道: '+p.ref);
  if(reserveEscapes && [...placed.keys()].some(ref=>byRef.get(ref).pads.filter(p=>!p.through).length>=6))refreshReservations('locked-and-connectors');
  const roles=classifyBoard({components:nodes.map(n=>({ref:n.ref,pads:n.pads.map(p=>({...p,padNumber:p.num}))}))},circuit);
  const center=[(bb.x0+bb.x1)/2,(bb.y0+bb.y1)/2],step=boundedPlacementStep(pcb.placementGridMil??40,bb.x1-bb.x0,bb.y1-bb.y0);
  const links=new Map(nodes.map(n=>[n.ref,[]])),nets=circuit.nets||circuit.expectGroups||[],decouplingUse=new Map();
  const refOf=key=>key.slice(0,key.indexOf('.'));
  const pointOf=key=>{const ref=refOf(key),p=placed.get(ref),n=byRef.get(ref),pad=n?.pads.find(p=>String(p.num)===key.slice(key.indexOf('.')+1));return p&&pad?{x:p.x+pad.x-n.x,y:p.y+pad.y-n.y}:p;};
  for(const net of nets)if(net.pins.length<=8&&['signal','clock'].includes(netRole(net.name,pcb)))for(const pin of net.pins){const ref=refOf(pin);for(const other of net.pins)if(other!==pin)links.get(ref)?.push(other);}
  peripheralReservations=planPeripheralRows(peripheralRows,nodes,bb,{gap,step,free,channel:headerChannel});
  const rest=nodes.filter(n=>!placed.has(n.ref)&&!peripheralRefs.has(n.ref)).sort((a,b)=>((b.local.x1-b.local.x0)*(b.local.y1-b.local.y0)-(a.local.x1-a.local.x0)*(a.local.y1-a.local.y0))||b.pads.length-a.pads.length||a.ref.localeCompare(b.ref));
  for(const n of rest){let target=center;const neighbors=(links.get(n.ref)||[]).map(pointOf).filter(Boolean);
    if(neighbors.length)target=[neighbors.reduce((s,p)=>s+p.x,0)/neighbors.length,neighbors.reduce((s,p)=>s+p.y,0)/neighbors.length];
    const service=roles.byRef.get(n.ref)?.servedBy;
    if(service&&placed.has(service.ref)){
      const pins=nets.filter(net=>net.name===service.rail).flatMap(net=>net.pins.filter(k=>refOf(k)===service.ref));
      pins.sort((a,b)=>(decouplingUse.get(a)||0)-(decouplingUse.get(b)||0)||a.localeCompare(b,undefined,{numeric:true}));
      const pin=pins[0],pt=pin&&pointOf(pin);if(pt){target=[pt.x,pt.y];decouplingUse.set(pin,(decouplingUse.get(pin)||0)+1);}
    }
    // Unlocked positions are project preferences, distinct from mechanical
    // anchors. They must still pass every collision/channel/escape constraint.
    const preferred=placementPreference(pcb,n.ref);if(preferred)target=preferred;
    const candidates=preferred?[{x:preferred[0],y:preferred[1],d:0}]:[];
    for(const p of regionPlacementSamples(intentPolicy,n.ref,n.local)){const x=Math.round(p.x*1e4)/1e4,y=Math.round(p.y*1e4)/1e4;candidates.push({x,y,d:(x-target[0])**2+(y-target[1])**2});}
    for(let x=Math.ceil((bb.x0+edge-n.local.x0)/step)*step;x<=bb.x1-edge-n.local.x1;x+=step)for(let y=Math.ceil((bb.y0+edge-n.local.y0)/step)*step;y<=bb.y1-edge-n.local.y1;y+=step)candidates.push({x,y,d:(x-target[0])**2+(y-target[1])**2});
    candidates.sort((a,b)=>a.d-b.d||a.x-b.x||a.y-b.y);let best,bestScore=Infinity;
    for(const p of candidates){
      if(p.d>bestScore)break;
      if(!free(n,p.x,p.y))continue;
      const penalty=corridors.options.mode==='prefer'?corridors.impact(n,p.x,p.y,placed.values()).cost:0,score=p.d+penalty+evaluatePlacementIntent(intentPolicy,{...n,box:box(n,p.x,p.y)}).costMil2;
      if(score<bestScore){best=p;bestScore=score;}
      if((!corridors.options.enabled||corridors.options.mode==='hard')&&!intentPolicy.regions.some(r=>r.mode==='prefer'&&r.refs.includes(n.ref)&&r.weight>0))break;
    }
    if(!best)throw new Error('有界布局搜索未找到合法位置（本轮放不下，非数学无解证明），需检查板框/接口分配: '+n.ref);put(n,best.x,best.y,false,preferred?'project-preference':'functional-neighborhood');
    if(reserveEscapes && n.pads.filter(p=>!p.through).length>=6){
      refreshReservations(n.ref);
    }
  }
  // The space is reserved before core placement; complete user-facing modules last.
  for(const row of peripheralReservations)for(const e of row.entries)put(e.node,e.x,e.y,false,'peripheral-row:'+row.edge);
  const corridorAudit=escapeCorridorPolicy(nodes.map(n=>{const p=placed.get(n.ref);return {...n,x:p.x,y:p.y,pads:movedPads(n,p.x,p.y)};}),circuit).audit();
  const positions=Object.fromEntries([...placed].map(([ref,{x,y,rotation,layer,locked}])=>[ref,{x,y,rotation,layer,locked}]));
  const audit=verifyLayout(predictPlacementGeometry(data,positions),circuit);
  if(!audit.ok)throw Error('布局最终检查失败: '+JSON.stringify(audit));
  return {positions,placements:[...placed.values()],audit,orientationBefore:orientation.checks,
    escapeCorridors:corridorAudit,
    placementIntent:{headerChannel,peripheralRows:peripheralReservations.map(({entries,...r})=>r),sequence:'RESERVE_PERIPHERALS_PLACE_CORE_THEN_PERIPHERAL_MODULES'},
    escapeBands:{configured:bands.configured,hardMil:bands.hard,bandMil:bands.band,cores:bands.cores.map(n=>n.ref),source:'EXPLICIT_PROJECT_CONSTRAINT',scope:'同面/穿孔占位；额外整圈禁区不代替实际出口、过孔或去耦回路验证'},
    routingReservations:{enabled:reserveEscapes,history:reservationHistory,lines:reservation.lines.length,vias:reservation.vias.length,blockedCandidates:Object.fromEntries(blockedByEscapes),status:'PLANNED_NOT_ROUTED'},
    scope:'顶底面分别检查实际焊盘、可用丝印/装配图外廓与声明机械预留；预留逃线不代表全局布通、去耦回路或地铜已验证'};
}
/** Offline prediction only. Actual placement still uses CLI and native readback. */
export function predictPlacementGeometry(data,positions){
  const originals=new Map(componentRows(data).map(r=>[r.body.attrs.Designator,r.body]));
  const pads=data.pads.map(p=>{
    const pos=positions[p.ref],c=originals.get(p.ref);if(!pos)return {...p};
    return moveNativePads([p],c,pos)[0];
  });
  const docs=data.docs.map(d=>d.docType!=='PCB'?d:{...d,recs:d.recs.map(r=>{
    const pos=r.type==='COMPONENT'&&positions[r.body.attrs.Designator];return !pos?r:{...r,body:{...r.body,x:pos.x,y:pos.y,angle:pos.rotation??r.body.angle,layerId:pos.layer??r.body.layerId}};
  })});
  if(data.footprintVias?.length){
    const footprintVias=nativeFootprintVias({docs}),priorIds=new Set(data.footprintVias.map(v=>v.id));
    return {...data,pads,docs,footprintVias,vias:[...data.vias.filter(v=>!priorIds.has(v.id)),...footprintVias]};
  }
  return {...data,pads,docs};
}
export function verifyLayout(data,circuit) {
  const nodes=nodesFor(data,circuit),outline=boardOutline(circuit.pcb),gap=gapOf(circuit.pcb),policy=placementPolicy(circuit.pcb),overlaps=[],outside=[],fixedViolations=[],edgeMountChecks=[],diagnostics=[];
  for(const ref of circuit.pcb.lockedRefs||[]){
    const n=nodes.find(n=>n.ref===ref),p=circuit.pcb.positions?.[ref],angle=circuit.pcb.rotations?.[ref],layer=circuit.pcb.componentLayers?.[ref];
    if(!n||!p||Math.hypot(n.x-p[0],n.y-p[1])>.000051||angle!=null&&Math.abs(((n.rotation-angle)%360+540)%360-180)>.000001||layer!=null&&n.layer!==layer)fixedViolations.push(ref);
  }
  const bands=escapeBandPolicy(nodes,circuit),escapeBandViolations=[];
  if(bands.configured)for(const core of bands.cores)for(const node of nodes){const issue=bands.conflict(core,shift(core.local,core.x,core.y),node,shift(node.local,node.x,node.y));if(issue)escapeBandViolations.push(issue);}
  for(let i=0;i<nodes.length;i++){
    const node=nodes[i],a=shift(node.local,node.x,node.y),boundary=placementBoundary(node,node,outline,policy,a);
    if(!boundary.ok)outside.push(node.ref);
    if(boundary.edgeMount)edgeMountChecks.push(...boundary.edgeMount.checks);
    if(boundary.defaultConnector)diagnostics.push(boundary.defaultConnector);
    for(let j=i+1;j<nodes.length;j++)if((node.through||nodes[j].through||node.layer===nodes[j].layer)&&collision(a,shift(nodes[j].local,nodes[j].x,nodes[j].y),gap))overlaps.push([node.ref,nodes[j].ref]);
  }
  const expected=circuit.components.map(c=>c.ref).sort(),actual=nodes.map(c=>c.ref).sort();
  const placementIntent=verifyPlacementIntent(data,circuit);
  const escapeCorridors=escapeCorridorPolicy(nodes,circuit).audit();
  const standaloneVias=nativeStandaloneVias(data);
  return {ok:JSON.stringify(expected)===JSON.stringify(actual)&&!overlaps.length&&!outside.length&&!fixedViolations.length&&!escapeBandViolations.length&&placementIntent.ok&&escapeCorridors.ok&&!data.lines.length&&!standaloneVias.length&&!data.pours.length&&!data.solidFills?.length,
    fixedViolations,diagnostics,...(edgeMountChecks.length?{edgeMountChecks}:{}),
    escapeCorridors,
    components:actual.length,topComponents:nodes.filter(n=>n.layer===1).length,bottomComponents:nodes.filter(n=>n.layer===2).length,overlaps,outside,escapeBandViolations,placementIntent,trackCount:data.lines.length,viaCount:standaloneVias.length,footprintViaCount:data.footprintVias?.length||0,pourCount:data.pours.length,status:'LAYOUT_ONLY_NOT_ROUTED',scope:'顶底面分别检查焊盘与可用原生外廓、穿孔跨面避让；不代表已完成电气、完整壳体或制造验收'};
}
export function layoutEnvelopes(data,circuit){return nodesFor(data,circuit).map(n=>({ref:n.ref,box:shift(n.local,n.x,n.y)}));}
export function verifyEscapeCorridors(data,circuit){return escapeCorridorPolicy(nodesFor(data,circuit),circuit).audit();}
export function verifyPlacementIntent(data,circuit){
  validatePlacementOptions(circuit);
  const policy=placementIntentPolicy(circuit,circuit.components?.map(c=>c.ref));
  if(!circuit.pcb.headerChannel&&!(circuit.pcb.peripheralRows||[]).length&&!policy.configured)return {ok:true,configured:false,violations:[]};
  const nodes=nodesFor(data,circuit),channel=headerChannelFor(nodes,circuit.pcb),violations=[];
  const areas=auditPlacementIntent(policy,nodes.map(n=>({...n,box:shift(n.local,n.x,n.y)})));violations.push(...areas.violations);
  for(const n of nodes)if(!channelContains(n,shift(n.local,n.x,n.y),channel,circuit.pcb))violations.push({rule:'HEADER_CHANNEL',component:n.ref,box:shift(n.local,n.x,n.y)});
  const rows=verifyPeripheralRows(nodes,circuit,boardBounds(circuit.pcb));violations.push(...rows.violations);
  return {ok:!violations.length,configured:true,headerChannel:channel,peripheralRows:rows.rows,areas,violations,scope:'显式区域/禁区、通道完整外廓、外围主件成排顺序及配套无源器件朝内；不证明人机/壳体或电气性能'};
}
/** Placement intent remains checkable after copper is present and on cold-open. */
export function verifyEscapeBands(data,circuit){
  if((circuit.pcb.escapeBandHardMil??0)===0&&(circuit.pcb.escapeBandMil??0)===0)return {ok:true,configured:false,violations:[]};
  const nodes=nodesFor(data,circuit),bands=escapeBandPolicy(nodes,circuit),violations=[];
  for(const core of bands.cores)for(const node of nodes){const issue=bands.conflict(core,shift(core.local,core.x,core.y),node,shift(node.local,node.x,node.y));if(issue)violations.push(issue);}
  return {ok:!violations.length,configured:bands.configured,hardMil:bands.hard,bandMil:bands.band,violations,
    scope:'原生元件、实际焊盘与可用外廓；整圈占位不代替去耦回路或实际出口证明'};
}
