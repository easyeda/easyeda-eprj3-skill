/** Connector mating direction in footprint coordinates, independent of pin-1 and screen orientation. */
import { linearPadPolygon } from '../../scripts/pcb-native-geometry.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from '../../scripts/pcb-footprint-origin.mjs';

const NORMALS = { left: [-1,0], right: [1,0], top: [0,-1], bottom: [0,1] };
export const canonicalEdge = edge => ({'min-x':'left','max-x':'right','min-y':'top','max-y':'bottom'}[edge] || edge);
const angleDelta = (a,b) => Math.abs(((a-b)%360+540)%360-180);
const normalizeAngle = a => (a%360+360)%360;
const bounds = ps => ({x0:Math.min(...ps.map(p=>p[0])),x1:Math.max(...ps.map(p=>p[0])),y0:Math.min(...ps.map(p=>p[1])),y1:Math.max(...ps.map(p=>p[1]))});
const clusters = values => {
  const result=[];
  for(const v of [...values].sort((a,b)=>a-b)){
    const last=result.at(-1);
    if(last && Math.abs(v-last[0])<=.2)last.push(v);else result.push([v]);
  }
  return result.map(v=>v.reduce((a,b)=>a+b,0)/v.length);
};

function componentFootprint(data,ref){
  const component=data.docs?.find(d=>d.docType==='PCB')?.recs.find(r=>r.type==='COMPONENT'&&r.body.attrs?.Designator===ref)?.body;
  if(!component)throw new Error('接口在PCB中缺失: '+ref);
  const device=data.docs.find(d=>d.docType==='DEVICE'&&d.meta?.uuid===component.attrs.Device);
  const uuid=component.attrs.Footprint||device?.recs.find(r=>r.type==='META')?.body.attributes?.Footprint;
  const footprint=data.docs.find(d=>d.docType==='FOOTPRINT'&&d.meta?.uuid===uuid);
  if(!footprint)throw new Error('缺原生接口封装: '+ref);
  return {component,footprint,uuid};
}

function terminalPads(footprint){
  const origin=nativeFootprintOrigin(footprint);
  return footprint.recs.filter(r=>r.type==='PAD').map(r=>{
    const p=r.body,s=p.defaultPad;
    if(!s||p.specialPad?.length)return null;
    let width=s.width,height=s.height;
    if(s.padType==='POLYGON'){
      const b=bounds(linearPadPolygon(s.path));width=b.x1-b.x0;height=b.y1-b.y0;
    }
    const [x,y]=footprintLocalPoint([p.centerX,p.centerY],origin);
    return {num:String(p.num),x,y,width,height,layer:p.layerId};
  }).filter(p=>p&&[p.x,p.y,p.width,p.height].every(Number.isFinite));
}

function terminalBank(pads,selected){
  if(selected){
    const bank=pads.filter(p=>selected.includes(p.num));
    if(bank.length!==selected.length)throw new Error('指定的 signalPads 不完整或重复');
    return regularBank(bank);
  }
  // Size/layer groups separate fine signal contacts from shell tabs and locating holes.
  // Never assume that the lowest pad numbers or ground pins identify the mating face.
  const groups=[];
  for(const p of pads){
    let g=groups.find(g=>g[0].layer===p.layer&&Math.abs(p.width/g[0].width-1)<.12&&Math.abs(p.height/g[0].height-1)<.12);
    if(!g)groups.push(g=[]);g.push(p);
  }
  const candidates=groups.map(regularBank).filter(Boolean).sort((a,b)=>b.pads.length-a.pads.length);
  if(!candidates.length)throw new Error('没有明确的规则焊接端子排，需 signalPads 或显式 matingDirection');
  if(candidates[1]?.pads.length===candidates[0].pads.length)throw new Error('多个等价端子排，不能唯一判定接口朝向');
  return candidates[0];
}

function regularBank(pads){
  if(pads.length<3)return null;
  const xs=clusters(pads.map(p=>p.x)),ys=clusters(pads.map(p=>p.y));
  const major=xs.length>=ys.length?'x':'y',along=major==='x'?xs:ys,across=major==='x'?ys:xs;
  if(along.length<3||across.length>2||along.length*across.length!==pads.length)return null;
  const pitch=(along.at(-1)-along[0])/(along.length-1);
  if(pitch<=0||along.slice(1).some((v,i)=>Math.abs(v-along[i]-pitch)>Math.max(.3,pitch*.1)))return null;
  if(across.length===2&&across[1]-across[0]>(along.at(-1)-along[0])/3)return null;
  return {pads,major,pitch,rows:across.length,center:[pads.reduce((s,p)=>s+p.x,0)/pads.length,pads.reduce((s,p)=>s+p.y,0)/pads.length]};
}

export function inferMatingDirection(footprint,item={}){
  const origin=nativeFootprintOrigin(footprint);
  const ps=terminalPads(footprint),bank=terminalBank(ps,item.signalPads);
  if(!bank)throw new Error('指定端子不是一/两排规则焊接端');
  const outlines=footprint.recs.filter(r=>r.type==='POLY'&&[3,4,9,10,48].includes(r.body.layerId));
  const points=[];
  for(const r of outlines){const p=r.body.path;if(!Array.isArray(p)||p.some(v=>typeof v!=='number'&&v!=='L'))continue;const n=p.filter(v=>typeof v==='number');for(let i=0;i+1<n.length;i+=2)points.push(footprintLocalPoint([n[i],n[i+1]],origin));}
  if(points.length<4)throw new Error('缺可用壳体/装配外形，焊盘本身不能确定开口');
  const b=bounds(points),center=[(b.x0+b.x1)/2,(b.y0+b.y1)/2],axis=bank.major==='x'?1:0;
  const offset=center[axis]-bank.center[axis],span=axis?b.y1-b.y0:b.x1-b.x0;
  if(Math.abs(offset)<Math.max(10,span*.15))throw new Error('端子与壳体近似对称，不能推断侧插/直插或开口方向');
  const localDirection=axis?[0,Math.sign(offset)]:[Math.sign(offset),0];
  return {localDirection,method:'terminal-bank-to-body',confidence:'geometry-inference',signalPads:bank.pads.map(p=>p.num).sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})),terminalCenter:bank.center,bodyCenter:center,bodyBounds:b,offsetMil:offset,pitchMil:bank.pitch,rows:bank.rows,
    scope:'适用于焊接端与插接端分居壳体两侧的侧插接口；反向入卡/特殊壳体需器件资料或显式方向'};
}

function cardinal(v){
  return Array.isArray(v)&&v.length===2&&v.every(Number.isFinite)&&((v[0]===0&&v[1]!==0)||(v[1]===0&&v[0]!==0));
}
function nearestEdge(component,localCenter,circuit){
  const ns=circuit.pcb?.outline?.filter(v=>typeof v==='number');
  if(!ns?.length)throw new Error('自动选择板边缺少实际板框');
  const a=(component.angle||0)*Math.PI/180,x=localCenter[0],y=component.layerId===2?-localCenter[1]:localCenter[1];
  const px=component.x+x*Math.cos(a)-y*Math.sin(a),py=component.y+x*Math.sin(a)+y*Math.cos(a);
  const xs=ns.filter((_,i)=>i%2===0),ys=ns.filter((_,i)=>i%2===1);
  return [['left',Math.abs(px-Math.min(...xs))],['right',Math.abs(px-Math.max(...xs))],['top',Math.abs(py-Math.min(...ys))],['bottom',Math.abs(py-Math.max(...ys))]].sort((a,b)=>a[1]-b[1])[0][0];
}
export function worldMatingDirection(local,rotation,layer=1){
  const [x,y]=[local[0],layer===2?-local[1]:local[1]],a=rotation*Math.PI/180;
  return [x*Math.cos(a)-y*Math.sin(a),x*Math.sin(a)+y*Math.cos(a)];
}

export function resolveConnectorOrientations(data,circuit){
  const checks=[],connectors=[],policy=circuit.pcb?.connectorOrientation||'outward';
  for(const raw of circuit.pcb?.connectors||[]){
    const item={...raw,edge:canonicalEdge(raw.edge)};
    if(policy==='position-only'&&!item.matingAxis&&!item.matingDirection){connectors.push(item);continue;}
    try{
      const {component,footprint,uuid}=componentFootprint(data,item.ref);
      if(item.expectedFootprint && item.expectedFootprint!==uuid)throw new Error('接口封装与朝向依据不匹配');
      if(item.matingAxis==='z'){
        if(item.matingDirection)throw new Error('Z向插接接口不能同时声明平面开口方向');
        connectors.push({...item,rotation:item.rotation??component.angle??0});
        checks.push({rule:'CONNECTOR_ORIENTATION:'+item.ref,status:'PASS',axis:'z',footprintUuid:uuid,scope:'项目声明为垂直板面插接，不按板边法线旋转；键位另按器件要求'});continue;
      }
      let evidence;
      if(Array.isArray(item.matingDirection)){
        if(!cardinal(item.matingDirection)||!item.orientationEvidence?.trim())throw new Error('显式 matingDirection 需轴向向量及 orientationEvidence');
        evidence={localDirection:item.matingDirection.map(Math.sign),method:'explicit',source:item.orientationEvidence};
      }else{
        if(item.matingDirection!=null&&item.matingDirection!=='auto')throw new Error('matingDirection 只能为 auto 或轴向向量');
        evidence=inferMatingDirection(footprint,item);
      }
      if(!item.edge||item.edge==='auto')item.edge=nearestEdge(component,evidence.bodyCenter||[0,0],circuit);
      const normal=NORMALS[item.edge];if(!normal)throw new Error('需明确板边（left/right/top/bottom 或 min/max-x/y）后才能判断朝外');
      const mirrored=[evidence.localDirection[0],component.layerId===2?-evidence.localDirection[1]:evidence.localDirection[1]];
      const rotation=normalizeAngle((Math.atan2(normal[1],normal[0])-Math.atan2(mirrored[1],mirrored[0]))*180/Math.PI);
      const explicit=item.rotation??circuit.pcb?.rotations?.[item.ref];
      if(explicit!=null&&angleDelta(explicit,rotation)>.11)throw new Error('显式旋转角与接口朝外要求冲突，需修正约束');
      const world=worldMatingDirection(evidence.localDirection,component.angle||0,component.layerId);
      const dot=world[0]*normal[0]+world[1]*normal[1];
      connectors.push({...item,rotation});
      checks.push({rule:'CONNECTOR_ORIENTATION:'+item.ref,status:dot>.999?'PASS':'FAIL',axis:'in-plane',edge:item.edge,normal,localDirection:evidence.localDirection,actualDirection:world,actualRotation:component.angle||0,expectedRotation:rotation,alignment:dot,footprintUuid:uuid,evidence});
    }catch(e){checks.push({rule:'CONNECTOR_ORIENTATION:'+item.ref,status:'NOT_VERIFIED',reason:e.message});}
  }
  return {ok:!checks.some(c=>c.status==='NOT_VERIFIED'),aligned:checks.every(c=>c.status==='PASS'),connectors,checks};
}

export function verifyConnectorOrientations(data,circuit){
  const r=resolveConnectorOrientations(data,circuit);
  return {ok:r.ok&&r.aligned,checks:r.checks,scope:'按原生封装局部方向、底层镜像、实际角度与板边外法线读回检查；不以1脚、封装原点或网络重心代替插接方向'};
}
