/** Preserve source fields; unsupported source/API hole mappings stay unverified. */
import {mechanicalGeometrySha256,mechanicalTransform,outlineGeometrySha256} from './edge-mount-allowances.mjs';
import {parseSimpleOutline} from '../../scripts/pcb-simple-outline.mjs';
import {nativeCopperOutline} from '../../scripts/pcb-copper-boundary.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from '../../scripts/pcb-footprint-origin.mjs';

const finite=values=>values.every(Number.isFinite);
const unknown=(id,reason,raw)=>({id,status:'NOT_VERIFIED',reason,raw});
export function nativeFootprintFor(data,component){
  const attrs=component.body?.attrs||{},devices=data.docs?.filter(d=>d.docType==='DEVICE'&&d.meta?.uuid===attrs.Device)||[];
  const uuid=attrs.Footprint??(devices.length===1?devices[0].recs.find(r=>r.type==='META')?.body?.attributes?.Footprint:undefined);
  const footprints=data.docs?.filter(d=>d.docType==='FOOTPRINT'&&d.meta?.uuid===uuid)||[];
  return {uuid,footprint:footprints.length===1?footprints[0]:null};
}
export function footprintGeometrySha256(footprint){
  if(!footprint)return null;
  const records=footprint.recs.map(r=>({type:r.type,id:r.id,body:r.body})).sort((a,b)=>(a.type+JSON.stringify(a.id)).localeCompare(b.type+JSON.stringify(b.id)));
  return mechanicalGeometrySha256(records);
}
function nativePadShape(record,origin){
  const p=record.body,s=p.defaultPad,id=record.id;
  if(!s||p.specialPad!=null&&(!Array.isArray(p.specialPad)||p.specialPad.length))return unknown(id,'Missing or unsupported special pad',p);
  if(s.padType==='POLYGON'){
    const parsed=parseSimpleOutline(s.path);
    return parsed.ok?{id,kind:'polygon',points:parsed.points.map(point=>footprintLocalPoint(point,origin))}:unknown(id,'Unsupported pad polygon: '+parsed.reason,p);
  }
  if(!finite([p.centerX,p.centerY,p.padAngle??0,s.width,s.height])||s.width<=0||s.height<=0||!['RECT','ELLIPSE','OVAL'].includes(s.padType))return unknown(id,'Unsupported pad dimensions or shape',p);
  const [x,y]=footprintLocalPoint([p.centerX,p.centerY],origin);
  if(s.padType==='ELLIPSE'&&Math.abs(s.width-s.height)<1e-9)return {id,kind:'circle',center:[x,y],radiusMil:s.width/2};
  const pose={x,y,rotation:p.padAngle??0,layer:1};
  return {id,kind:'polygon',points:[[-s.width/2,-s.height/2],[s.width/2,-s.height/2],[s.width/2,s.height/2],[-s.width/2,s.height/2]].map(q=>mechanicalTransform(q,pose)),
    source:s.padType==='RECT'?'native-rectangle':'conservative-native-pad-envelope'};
}
export function nativePadHoleGeometry(p,{id=null,origin=[0,0]}={}){
  const h=p.hole;
  if(h===undefined)return unknown(id,'Native hole declaration is missing',p);
  if(h===null)return null;
  if(h.width===0&&h.height===0)return null;
  if(!finite([p.centerX,p.centerY,p.padOffsetX,p.padOffsetY,h.width,h.height])||typeof p.plated!=='boolean')return unknown(id,'Incomplete source hole offset/dimensions/plating fields',p);
  if((p.padOffsetX!==0||p.padOffsetY!==0)&&(!Number.isFinite(p.padAngle)||Math.abs(((p.padAngle%360)+540)%360-180)>1e-8))return unknown(id,'Combined nonzero padAngle and hole offset frame has not been verified',p);
  const center=footprintLocalPoint([p.centerX+p.padOffsetX,p.centerY+p.padOffsetY],origin),base={id,plated:p.plated,raw:p};
  if(h.width<=0||h.height<=0)return unknown(id,'Invalid native hole dimensions',p);
  if(h.holeType==='ROUND'&&Math.abs(h.width-h.height)<1e-8)return {...base,kind:'circle',center,radiusMil:h.height/2};
  if(h.holeType==='SLOT'&&h.width>h.height&&finite([p.padAngle,p.relativeAngle])){
    const angle=(p.padAngle+p.relativeAngle)*Math.PI/180,half=(h.width-h.height)/2,dx=half*Math.cos(angle),dy=half*Math.sin(angle);
    return {...base,kind:'capsule',start:[center[0]-dx,center[1]-dy],end:[center[0]+dx,center[1]+dy],radiusMil:h.height/2};
  }
  return unknown(id,'Unsupported native hole shape',p);
}
export function transformMechanicalShape(shape,pose){
  if(!shape||shape.status==='NOT_VERIFIED')return shape;
  if(shape.kind==='circle')return {...shape,center:mechanicalTransform(shape.center,pose)};
  if(shape.kind==='capsule')return {...shape,start:mechanicalTransform(shape.start,pose),end:mechanicalTransform(shape.end,pose)};
  if(shape.kind==='polygon')return {...shape,points:shape.points.map(p=>mechanicalTransform(p,pose))};
  return unknown(shape.id,'Unsupported mechanical shape',shape);
}
export function nativeMechanicalGeometry(data,component){
  const ref=component.body?.attrs?.Designator,{uuid,footprint}=nativeFootprintFor(data,component);
  const base={ref,footprintUuid:uuid,footprintGeometrySha256:footprintGeometrySha256(footprint),
    actualOutlineSha256:outlineGeometrySha256(nativeCopperOutline(data)),
    uniqueRef:data.docs?.filter(d=>d.docType==='PCB').flatMap(d=>d.recs.filter(r=>r.type==='COMPONENT'&&r.body?.attrs?.Designator===ref)).length===1,
    nativeStackup:data.nativeStackup??null,pads:[],holes:[]};
  if(!footprint)return {...base,complete:false,reason:'Unique native footprint unavailable'};
  const origin=nativeFootprintOrigin(footprint);
  const records=footprint.recs.filter(r=>r.type==='PAD');
  const unsupported=footprint.recs.filter(r=>r.type==='HOLE'||r.type!=='PAD'&&[1,2,12,15,16,47].includes(r.body?.layerId)&&['FILL','REGION','POLY','LINE','ARC','VIA'].includes(r.type));
  return {...base,pads:records.map(r=>nativePadShape(r,origin)),holes:records.map(r=>nativePadHoleGeometry(r.body,{id:r.id,origin})).filter(Boolean),
    nativePadRecords:records.map(r=>({id:r.id,...r.body})),complete:records.length>0&&!unsupported.length,
    ...(unsupported.length?{reason:'Footprint contains unsupported mechanical/copper primitives',unsupported:unsupported.map(r=>({id:r.id,type:r.type}))}:{})};
}
