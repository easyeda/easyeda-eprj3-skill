/** Pure placement geometry shared by planning, incremental actions and audit.
 * Native pads and available silk/assembly graphics form conservative 2D
 * envelopes. These are not complete 3D bodies or manufacturing approval.
 */
import { parseSimpleOutline, outlineBoxInset } from '../../scripts/pcb-simple-outline.mjs';
import {edgeMountPolicy,checkEdgeMountAllowance} from './edge-mount-allowances.mjs';
import {nativeMechanicalGeometry,nativeFootprintFor} from './native-mechanical-geometry.mjs';
import {canonicalEdge} from './connector-orientation.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from '../../scripts/pcb-footprint-origin.mjs';

export const PLACEMENT_DEFAULTS = Object.freeze({componentGapMil:40,edgeClearanceMil:12});
export const PLACEMENT_EPS = 1e-8; // below the native 0.0001 mil coordinate precision
/** Bound grid enumeration independently of a project's requested resolution. */
export function boundedPlacementStep(requested,width,height){
  if(!Number.isFinite(requested)||requested<=0)throw Error('布局网格必须为正数有限 mil');
  const minimum=Math.max(width,height)/220,factor=Math.max(1,Math.ceil(minimum/requested)),step=requested*factor;
  return Number.isFinite(step)?step:minimum;
}
export function placementPreference(pcb,ref){return pcb.positionSources?.[ref]==='generated_seed'?undefined:pcb.positionPreferences?.[ref]??pcb.positions?.[ref];}
const rad=a=>a*Math.PI/180;
const finite=xs=>xs.every(Number.isFinite);
const nativePoseTolerance=.000051;
function preferredConnectorPolicy(pcb){
  if(pcb.connectorInsetMil!==undefined&&(!Number.isFinite(pcb.connectorInsetMil)||pcb.connectorInsetMil<0))throw Error('connectorInsetMil must be a finite nonnegative mil value');
  if(pcb.connectors===undefined)return null;
  if(pcb.connectors===null)return {invalid:'connectors must be an array',items:[]};
  if(!Array.isArray(pcb.connectors))throw Error('connectors must be an array');
  const seen=new Set(),items=[];
  for(const connector of pcb.connectors){
    if(!connector||typeof connector!=='object'||Array.isArray(connector)||typeof connector.ref!=='string'||!connector.ref||seen.has(connector.ref))throw Error('connectors require unique component refs');
    seen.add(connector.ref);
    const edge=connector.edge===undefined?'auto':canonicalEdge(connector.edge);
    if(!['auto','left','right','top','bottom'].includes(edge))throw Error('connector edge is invalid: '+connector.ref);
    if(connector.rotation!==undefined&&!Number.isFinite(connector.rotation))throw Error('connector rotation must be finite: '+connector.ref);
    const ref=connector.ref,source=pcb.positionSources?.[ref];
    if(!['user_preferred','mechanical_fixed'].includes(source))continue;
    const position=pcb.positionPreferences?.[ref]===undefined?pcb.positions?.[ref]:pcb.positionPreferences[ref];
    const rotation=pcb.rotations?.[ref],layer=pcb.componentLayers?.[ref];
    if(!Array.isArray(position)||position.length!==2||!finite(position)||!Number.isFinite(rotation)||![1,2].includes(layer))continue;
    if(connector.rotation!==undefined&&(!Number.isFinite(connector.rotation)||!sameComponentAngle(connector.rotation,rotation,nativePoseTolerance)))continue;
    items.push({ref,edge,source,pose:{x:position[0],y:position[1],rotation,layer}});
  }
  return items.length?{edgeClearanceDeclared:pcb.edgeClearanceMil!==undefined,connectorInsetDeclared:pcb.connectorInsetMil!==undefined,items}:null;
}
export function placementPolicy(input={}){
  const pcb=input.pcb||input,result={};
  for(const [key,value] of Object.entries(PLACEMENT_DEFAULTS)){
    const n=pcb[key]===undefined?value:pcb[key];
    if(!Number.isFinite(n)||n<0)throw Error(key+' 必须为非负有限 mil 数值');
    result[key]=n;
  }
  const edgeMount=edgeMountPolicy(pcb);
  const preferred=preferredConnectorPolicy(pcb);
  return {...result,...(edgeMount.configured?{edgeMountPolicy:edgeMount}:{}),...(preferred?{preferredConnectorPolicy:preferred}:{}),source:Object.keys(PLACEMENT_DEFAULTS).every(k=>pcb[k]!==undefined)?'project-constraints':'project-with-conservative-defaults'};
}
export function validBox(b){return !!b&&finite([b.x0,b.x1,b.y0,b.y1])&&b.x1>b.x0&&b.y1>b.y0;}
export function boxPoints(b){return [[b.x0,b.y0],[b.x0,b.y1],[b.x1,b.y0],[b.x1,b.y1]];}
export function pointsBox(points){
  if(!points?.length||points.some(p=>!Array.isArray(p)||p.length!==2||!finite(p)))return null;
  const b={x0:Math.min(...points.map(p=>p[0])),x1:Math.max(...points.map(p=>p[0])),y0:Math.min(...points.map(p=>p[1])),y1:Math.max(...points.map(p=>p[1]))};
  return validBox(b)?b:null;
}
export function aabbDistance(a,b){return Math.hypot(Math.max(0,a.x0-b.x1,b.x0-a.x1),Math.max(0,a.y0-b.y1,b.y0-a.y1));}
export function placementConflict(a,b,gap){
  if(!validBox(a)||!validBox(b))throw Error('缺少可信器件外廓');
  const overlap=a.x0<b.x1-PLACEMENT_EPS&&a.x1>b.x0+PLACEMENT_EPS&&a.y0<b.y1-PLACEMENT_EPS&&a.y1>b.y0+PLACEMENT_EPS;
  return overlap||aabbDistance(a,b)+PLACEMENT_EPS<gap;
}
/** Explicit rectangular reservations include their rectangular margin. */
export function rectangularKeepoutConflict(box,zone,margin=0){
  if(!validBox(box)||!validBox(zone)||!Number.isFinite(margin)||margin<0)throw Error('矩形禁区或预留距离无效');
  return box.x0<zone.x1+margin-PLACEMENT_EPS&&box.x1>zone.x0-margin+PLACEMENT_EPS
    &&box.y0<zone.y1+margin-PLACEMENT_EPS&&box.y1>zone.y0-margin+PLACEMENT_EPS;
}
export const sharesPlacementFace=(a,b)=>a.through===true||b.through===true||a.layer===b.layer;
export function boxInset(b,outline){
  if(!validBox(b))return null;
  // Bare rectangles remain an explicit offline geometry input, not a fallback
  // for a native path that is missing or unsupported.
  if(validBox(outline)&&Object.keys(outline).every(key=>['x0','x1','y0','y1'].includes(key)))return Math.min(b.x0-outline.x0,outline.x1-b.x1,b.y0-outline.y0,outline.y1-b.y1);
  const parsed=parseSimpleOutline(outline);
  if(!parsed.ok)return null;
  if(parsed.rectangular){const bounds=parsed.bbox;return Math.min(b.x0-bounds.x0,bounds.x1-b.x1,b.y0-bounds.y0,bounds.y1-b.y1);}
  return outlineBoxInset(parsed,b);
}
export function boxInside(outline,b,inset=0){const actual=boxInset(b,outline);return Number.isFinite(inset)&&inset>=0&&actual!==null&&actual+PLACEMENT_EPS>=inset;}
const forward=([u,v],pose)=>{if(pose.layer===2)v=-v;const c=Math.cos(rad(pose.rotation)),s=Math.sin(rad(pose.rotation));return [pose.x+u*c-v*s,pose.y+u*s+v*c];};
const inverse=([x,y],pose)=>{const c=Math.cos(rad(pose.rotation)),s=Math.sin(rad(pose.rotation)),u=x-pose.x,v=y-pose.y;return [u*c+v*s,(pose.layer===2?-1:1)*(-u*s+v*c)];};
export function geometryBox(geometry,pose){
  if(!geometry||geometry.source==='estimated'||!finite([pose.x,pose.y,pose.rotation])||![1,2].includes(pose.layer))return null;
  const b=pointsBox(geometry.points.map(p=>forward(p,pose))),m=geometry.marginMil??0;
  if(!b||!Number.isFinite(m)||m<0)return null;
  return {x0:b.x0-m,x1:b.x1+m,y0:b.y0-m,y1:b.y1+m};
}
function padPoints(p,{native=false}={}){
  if(p.polygonPoints)return pointsBox(p.polygonPoints)?p.polygonPoints:null;
  const x=native?(p.rx??p.x):p.x,y=native?(p.ry??p.y):p.y;
  if(!finite([x,y]))return null;
  if(native||p.w>0&&p.h>0){
    const w=native?p.hw*2:p.w,h=native?p.hh*2:p.h,a=native?(p.ang??0):(p.rotationDeg??0);
    if(!finite([w,h,a])||w<=0||h<=0)return null;
    const c=Math.cos(rad(a)),s=Math.sin(rad(a));
    return [[-w/2,-h/2],[-w/2,h/2],[w/2,h/2],[w/2,-h/2]].map(([u,v])=>[x+u*c-v*s,y+u*s+v*c]);
  }
  return p.hw>0&&p.hh>0&&finite([p.hw,p.hh])?boxPoints({x0:x-p.hw,x1:x+p.hw,y0:y-p.hh,y1:y+p.hh}):null;
}
export function apiPlacementNode(c){
  const pose={x:c.x,y:c.y,rotation:c.rotationDeg??0,layer:c.layerId??1};
  let geometry=c.nativePlacementGeometry;
  if(geometry&&!['native-pads-and-available-graphics','native-envelope','measured-pads'].includes(geometry.source))return {ref:c.ref,id:c.componentId,layer:pose.layer,through:true,box:null};
  if(!geometry){
    const pts=[];
    for(const p of c.pads||[]){const ps=padPoints(p);if(!ps)return {ref:c.ref,id:c.componentId,layer:pose.layer,through:true,box:null};pts.push(...ps);}
    if(validBox(c.nativeEnvelope))pts.push(...boxPoints(c.nativeEnvelope));
    geometry=pointsBox(pts)?{points:pts.map(p=>inverse(p,pose)),source:c.nativeEnvelope?'native-envelope':'measured-pads',marginMil:0}:null;
  }
  return {ref:c.ref,id:c.componentId,...pose,geometry,...(c.nativeMechanicalGeometry?{mechanical:c.nativeMechanicalGeometry}:{}),through:(c.pads||[]).some(p=>p.through||p.layerId===12),box:geometryBox(geometry,pose)};
}
/** Transform actual API pads; preserve polygons instead of rotating an AABB twice. */
/** Same-angle test in degrees, with wrap-around and mandatory absolute delta.
 * Keeping this here prevents candidate and executor from drifting again. */
export function sameComponentAngle(a,b,tolerance=0.02){
  if(!Number.isFinite(a)||!Number.isFinite(b))return false;
  const delta=((((a-b)%360)+540)%360)-180;
  return Math.abs(delta)<=tolerance;
}
export function moveApiPads(c,param){
  const before={x:c.x,y:c.y,rotation:c.rotationDeg??0,layer:c.layerId??1},after={x:param.x,y:param.y,rotation:param.rotationDeg??before.rotation,layer:param.layerId??before.layer};
  return (c.pads||[]).map(p=>{
    const ps=padPoints(p);if(!ps)return {...p};
    const [x,y]=forward(inverse([p.x,p.y],before),after),points=ps.map(q=>forward(inverse(q,before),after));
    const rel=(p.rotationDeg??0)-before.rotation,rotationDeg=after.rotation+(before.layer===after.layer?rel:-rel);
    return {...p,x,y,rotationDeg,layerId:p.through||p.layerId===12?p.layerId:after.layer,
      hw:Math.max(...points.map(q=>Math.abs(q[0]-x))),hh:Math.max(...points.map(q=>Math.abs(q[1]-y))),
      ...(p.polygonPoints?{polygonPoints:points}:{})};
  });
}
export function moveNativePads(pads,component,pose){
  const c={x:component.x,y:component.y,rotationDeg:component.angle??0,layerId:component.layerId??1,
    pads:pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y,w:p.hw*2,h:p.hh*2,rotationDeg:p.ang??0,layerId:p.layer}))};
  return moveApiPads(c,{x:pose.x,y:pose.y,rotationDeg:pose.rotation??c.rotationDeg,layerId:pose.layer??c.layerId})
    .map((p,i)=>({...pads[i],x:p.x,y:p.y,rx:p.x,ry:p.y,ang:p.rotationDeg,layer:p.layerId,
      ...(p.polygonPoints?{polygonPoints:p.polygonPoints}:{})}));
}
export function evaluatePlacement(nodes,target,pose,outline,policy){
  const box=geometryBox(target.geometry,pose),conflicts=[],unknown=[];
  const placed={...target,...pose};
  if(box)for(const other of nodes){
    if(other.ref===target.ref)continue;
    if(!other.box){unknown.push(other.ref);continue;}
    if(!sharesPlacementFace(placed,other))continue;
    if(placementConflict(box,other.box,policy.componentGapMil))conflicts.push({ref:other.ref,reason:aabbDistance(box,other.box)<=PLACEMENT_EPS?'OVERLAP':'GAP_TOO_SMALL',distanceMil:aabbDistance(box,other.box),requiredMil:policy.componentGapMil,severity:'HARD'});
  }
  const boundary=placementBoundary(target,pose,outline,policy,box);
  return {ok:!!box&&boundary.ok&&!conflicts.length&&!unknown.length,box,insetMil:boundary.insetMil,boundary,conflicts,unknown};
}
export function placementBoundary(node,pose,outline,policy,box=geometryBox(node.geometry,pose)){
  const inset=box?boxInset(box,outline):null;
  const edgeMount=checkEdgeMountAllowance({policy:policy.edgeMountPolicy,ref:node.ref,pose,outline,mechanical:node.mechanical,edgeClearanceMil:policy.edgeClearanceMil});
  const preferred=!edgeMount.configured&&!policy.preferredConnectorPolicy?.edgeClearanceDeclared&&!policy.preferredConnectorPolicy?.connectorInsetDeclared?preferredConnectorDefault(node,pose,outline,policy,box):null;
  return {ok:!!box&&(edgeMount.configured?edgeMount.ok:preferred?preferred.ok:inset!==null&&inset+PLACEMENT_EPS>=policy.edgeClearanceMil),insetMil:inset,
    ...(edgeMount.configured?{edgeMount}:{}),...(preferred?{defaultConnector:{...preferred,rule:'DEFAULT_PLACEMENT_EDGE:'+node.ref,status:'NOT_VERIFIED',defaultMil:policy.edgeClearanceMil,
      reason:'An unchanged explicit connector pose retains its native envelope; an undeclared default margin is not a verified engineering requirement'}}:{})};
}
/** Only a complete unchanged project pose can replace an undeclared default target. */
export function preferredConnectorDefault(node,pose,outline,policy,box=geometryBox(node.geometry,pose)){
  const item=policy.preferredConnectorPolicy?.items.find(item=>item.ref===node.ref);
  if(!item||!finite([pose?.x,pose?.y,pose?.rotation])||Math.abs(pose.x-item.pose.x)>nativePoseTolerance||Math.abs(pose.y-item.pose.y)>nativePoseTolerance
    ||!sameComponentAngle(pose.rotation,item.pose.rotation,nativePoseTolerance)||pose.layer!==item.pose.layer
    ||!['native-pads-and-available-graphics','native-envelope'].includes(node.geometry?.source))return null;
  const parsed=parseSimpleOutline(validBox(outline)&&!outline.path?{bbox:outline}:outline),inset=box?boxInset(box,parsed):null;
  if(!parsed.ok||!validBox(box))return {ok:false,ref:node.ref,reason:'Missing actual native envelope or supported board outline'};
  const b=parsed.bbox,distances={left:box.x0-b.x0,right:b.x1-box.x1,top:box.y0-b.y0,bottom:b.y1-box.y1};
  const nearestMil=Math.min(...Object.values(distances)),edge=item.edge==='auto'?Object.keys(distances).find(edge=>distances[edge]<=nearestMil+PLACEMENT_EPS):item.edge;
  const nearest=distances[edge]<=nearestMil+PLACEMENT_EPS;
  return {ok:inset!==null&&inset+PLACEMENT_EPS>=0&&nearest,ref:node.ref,edge,distanceMil:distances[edge],insetMil:inset,nearest,pose:{x:pose.x,y:pose.y,rotation:pose.rotation,layer:pose.layer},source:item.source,
    scope:'Complete actual native 2D envelope containment and nearest declared side; enclosure and mating space remain unverified'};
}
/** Conservative envelopes of supported native graphic paths. */
export function graphicEnvelope(path,width=0){
  if(!Array.isArray(path)||!Number.isFinite(width)||width<0)return [];
  let ps=[];
  if(path[0]==='CIRCLE'&&path.length===4){const [,x,y,r]=path;if(!finite([x,y,r])||r<=0)return [];ps=[[x-r,y-r],[x+r,y+r]];}
  else if(path[0]==='R'){
    const [,x,y,w,h,rotation,round]=path;
    if(path.length!==7||!finite([x,y,w,h,rotation,round])||w<=0||h<=0||rotation!==0||round!==0)return [];
    // Native record rectangles use the upper-left anchor in PCB coordinates.
    ps=[[x,y],[x+w,y],[x+w,y-h],[x,y-h]];
  }
  else {
    if(path.length<4||!finite(path.slice(0,2)))return [];
    let [x,y]=path;ps.push([x,y]);
    for(let i=2;i<path.length;){
      if(path[i]==='L'){i++;if(i>=path.length)return [];}
      if(path[i]==='ARC'){
        const [angle,u,v]=path.slice(i+1,i+4);if(!finite([angle,u,v])||Math.abs(angle)>=360||!angle)return [];
        const dx=u-x,dy=v-y,chord=Math.hypot(dx,dy),s=Math.abs(Math.sin(rad(angle/2)));if(!chord||s<1e-8)return [];
        const radius=chord/(2*s),h=Math.sqrt(Math.max(0,radius*radius-chord*chord/4));
        // Both possible centers are included: no guessed sweep orientation.
        for(const sign of [-1,1]){const cx=(x+u)/2-sign*dy*h/chord,cy=(y+v)/2+sign*dx*h/chord;ps.push([cx-radius,cy-radius],[cx+radius,cy+radius]);}
        x=u;y=v;i+=4;
      }else{
        const [u,v]=path.slice(i,i+2);if(!finite([u,v]))return [];x=u;y=v;ps.push([x,y]);i+=2;
      }
    }
  }
  const r=width/2;return ps.flatMap(([x,y])=>[[x-r,y-r],[x+r,y+r]]);
}
export function rotateNativePads(pads,component,rotation){
  const delta=rotation-(component.angle??0);if(Math.abs(delta)<1e-9)return pads;
  const c=Math.cos(rad(delta)),s=Math.sin(rad(delta)),point=([x,y])=>{const u=x-component.x,v=y-component.y;return [component.x+u*c-v*s,component.y+u*s+v*c];};
  return pads.map(p=>{const [x,y]=point([p.rx??p.x,p.ry??p.y]);return {...p,x,y,rx:x,ry:y,ang:(p.ang??0)+delta,...(p.polygonPoints?{polygonPoints:p.polygonPoints.map(point)}:{})};});
}
export function nativePlacementNodes(data,circuit,rotations={}){
  const pcb=circuit.pcb||circuit,doc=data.docs.find(d=>d.docType==='PCB');if(!doc)throw Error('缺少有效PCB文档');
  const edgeMount=edgeMountPolicy(pcb,{refs:doc.recs.filter(r=>r.type==='COMPONENT').map(r=>r.body.attrs?.Designator)});
  return doc.recs.filter(r=>r.type==='COMPONENT').map(r=>{
    // Canonical angles avoid both full-turn differences and trigonometric jitter
    // in the derived placement view; original source records remain protected.
    const wrapped=a=>Number.isFinite(a)?((a%360)+360)%360:a;
    const body=r.body,ref=body.attrs.Designator,base={x:body.x,y:body.y,rotation:wrapped(body.angle??0),layer:body.layerId??1},
      pads=data.pads.filter(p=>p.ref===ref).map(p=>({...p,ang:wrapped(p.ang)})),points=[];
    for(const p of pads){const ps=padPoints(p,{native:true});if(!ps)throw Error('缺可测焊盘边界: '+ref);points.push(...ps.map(q=>inverse(q,base)));}
    const fp=nativeFootprintFor(data,r).footprint;
    const footprintVias=(data.footprintVias||[]).filter(v=>v.componentId===r.id);
    for(const v of footprintVias){const h=v.diameter/2;for(const p of [[v.x-h,v.y-h],[v.x-h,v.y+h],[v.x+h,v.y-h],[v.x+h,v.y+h]])points.push(inverse(p,base));}
    const origin=fp?nativeFootprintOrigin(fp):[0,0];
    for(const g of fp?.recs||[]){if(g.type!=='POLY'||![3,4,48].includes(g.body.layerId))continue;const ps=graphicEnvelope(g.body.path,g.body.width??0);if(!ps.length)throw Error('不支持的原生器件外廓: '+ref);points.push(...ps.map(p=>footprintLocalPoint(p,origin)));}
    const allowance=edgeMount.items.find(a=>a.ref===ref),mechanical=allowance?nativeMechanicalGeometry(data,r):null;
    if(allowance)points.push(...allowance.bodyGeometry.polygon);
    if(!pointsBox(points))throw Error('缺可测焊盘或外廓边界: '+ref);
    const margin=pcb.mechanicalClearanceMil?.[ref]??0;if(!Number.isFinite(margin)||margin<0)throw Error('mechanicalClearanceMil 无效: '+ref);
    const geometry={points,marginMil:margin,source:'native-pads-and-available-graphics'},rotation=wrapped(rotations[ref]??base.rotation);
    const box=geometryBox(geometry,{...base,rotation});if(!box)throw Error('器件位置/面别/角度无效: '+ref);
    return {ref,id:r.id,x:base.x,y:base.y,rotation,layer:base.layer,through:footprintVias.length>0||pads.some(p=>p.through||p.layer===12)||!!mechanical?.holes?.length,geometry,...(mechanical?{mechanical}:{}),
      local:{x0:box.x0-base.x,x1:box.x1-base.x,y0:box.y0-base.y,y1:box.y1-base.y},pads:rotateNativePads(pads,{...body,angle:base.rotation},rotation)};
  });
}
