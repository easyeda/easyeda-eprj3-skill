/** Footprint board-outline strokes are clearance obstacles, including open strokes. Units are PCB mil. */
import {nativeRecords} from './pcb-native-geometry.mjs';
import {readManufacturingZip} from '../interactive/manufacturing-files.mjs';
import {nativeFootprintOrigin,footprintLocalPoint} from './pcb-footprint-origin.mjs';
import {footprintBoundaryRegions} from './pcb-footprint-regions.mjs';

const need=(condition,message)=>{if(!condition)throw Error(message);};
const finite=values=>values.every(Number.isFinite);
const canonical=value=>JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const bindingTypes=new Set(['COMPONENT','PAD','PAD_NET','LINE','VIA','POLY','POUR','FILL','SOLIDREGION','REGION','SOLID_FILL','COPPER_AREA']);
const bindingBody=r=>{
  const body={...r.body};
  // Native export may omit an unset display color on any bound primitive.
  if(body.specialColor==null) delete body.specialColor;
  // Native export may wrap a component angle by a whole turn after a pose edit.
  if(r.type==='COMPONENT') {
    if(Number.isFinite(body.angle)) body.angle=((body.angle%360)+360)%360;
    return body;
  }
  if(r.type==='FILL'&&Array.isArray(body.refs)&&body.refs.length===1&&body.refs[0]===null) body.refs=null;
  return body;
};
export const pcbBinding=doc=>canonical(doc.recs.filter(r=>bindingTypes.has(r.type))
  .map(r=>({type:r.type,id:r.id,body:bindingBody(r)})).sort((a,b)=>(a.type+JSON.stringify(a.id)).localeCompare(b.type+JSON.stringify(b.id))));
const regionLayers=[1,2,15,16];

/** Only the native rectangular TRACK/COPPER/PLANE prohibition is understood. */
export function nativeRectangularCopperKeepout(record,component,transform) {
  const b=record.body,p=Array.isArray(b.path?.[0])&&b.path.length===1?b.path[0]:b.path;
  const [type,x,y,w,h,angle,corner]=Array.isArray(p)?p:[];
  need(record.type==='REGION'&&b.regionType==='PROHIBIT'&&regionLayers.includes(b.layerId)
    &&Array.isArray(b.prohibitType)&&[...b.prohibitType].sort().join(',')==='COPPER,PLANE,TRACK'
    &&p?.length===7&&type==='R'&&finite([x,y,w,h,angle,corner,b.width])&&w>0&&h>0
    &&angle===0&&corner===0&&b.width>=0,'Unsupported footprint copper keepout '+record.id);
  const m=b.width/2,ps=[[x-m,y+m],[x+w+m,y+m],[x+w+m,y-h-m],[x-m,y-h-m]].map(transform);
  need(ps.every(finite),'Invalid transformed footprint copper keepout '+record.id);
  const xs=ps.map(q=>q[0]),ys=ps.map(q=>q[1]);
  // An unproved bottom-face layer remapping must not open any copper layer.
  const layers=component.body.layerId===2?regionLayers:[b.layerId];
  return {id:String(component.id)+String(record.id),ref:component.body.attrs?.Designator??null,
    layers:[...layers],bounds:{x0:Math.min(...xs),y0:Math.min(...ys),x1:Math.max(...xs),y1:Math.max(...ys)}};
}
function documentSourceText(source){
  const plain=Object.hasOwn(source,'documentSource'),encoded=Object.hasOwn(source,'documentSourceBase64');
  need(plain||encoded,'Document source is unavailable');
  if(plain)need(typeof source.documentSource==='string','Invalid document source text');
  if(!encoded)return source.documentSource;
  const data=source.documentSourceBase64;
  need(typeof data==='string'&&data.length>0&&data.length<=24*1024*1024&&data.length%4===0
    &&/^[A-Za-z0-9+/]*={0,2}$/.test(data),'Invalid document source base64 encoding');
  const bytes=Buffer.from(data,'base64');
  need(bytes.length<=16*1024*1024&&bytes.toString('base64')===data,'Noncanonical document source base64 encoding');
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  need(Buffer.from(text,'utf8').equals(bytes),'Document source UTF-8 bytes differ');
  need(!plain||source.documentSource===text,'Document source text and base64 differ');
  return text;
}
function exportedFootprintDocs(file,main,pcbUuid){
  need(file?.format==='epro2'&&file.encoding==='base64'&&typeof file.data==='string'
    &&file.data.length<=24*1024*1024&&file.data.length%4===0&&/^[A-Za-z0-9+/]*={0,2}$/.test(file.data),'Invalid live footprint export encoding');
  const bytes=Buffer.from(file.data,'base64');need(bytes.toString('base64')===file.data,'Noncanonical live footprint export encoding');
  const entries=readManufacturingZip(bytes),sources=[...entries].filter(([name])=>name.toLowerCase().endsWith('.epru'));
  need(sources.length===1,'Expected one native document in live footprint export');
  const raw=nativeRecords(sources[0][1].toString('utf8'));need(raw.ok,'Malformed live footprint export source');
  const pcbs=raw.docs.filter(d=>d.docType==='PCB');
  need(pcbs.length===1&&pcbs[0].meta.uuid===pcbUuid,'Live footprint export PCB identity differs');
  need(!pcbs[0].recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete),'Live footprint export PCB is deleted');
  need(pcbBinding(pcbs[0])===pcbBinding(main),'Live footprint export geometry differs from current source');
  const seen=new Set();
  for(const doc of raw.docs){
    const key=doc.docType+':'+doc.meta.uuid;need(!seen.has(key),'Ambiguous live footprint export document');seen.add(key);
    need(!doc.recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete),'Live footprint export contains a deleted document');
  }
  return raw.docs;
}
function straightSegments(path){
  if(Array.isArray(path?.[0])&&path.length===1)path=path[0];
  need(Array.isArray(path)&&path.length>=5&&path.length<=4096,'Missing or oversized footprint boundary path');
  const numbers=[];let command=false;
  for(const value of path){
    if(value==='L'){need(numbers.length>=2&&numbers.length%2===0&&!command,'Misplaced footprint boundary command');command=true;}
    else {need(typeof value==='number'&&Number.isFinite(value),'Unsupported curved or compound footprint boundary');numbers.push(value);command=false;}
  }
  need(!command&&numbers.length>=4&&numbers.length%2===0,'Incomplete footprint boundary coordinates');
  const points=Array.from({length:numbers.length/2},(_,i)=>[numbers[2*i],numbers[2*i+1]]);
  need(points.slice(1).every((p,i)=>Math.hypot(p[0]-points[i][0],p[1]-points[i][1])>1e-7),'Zero length footprint boundary stroke');
  return points;
}

export function nativeFootprintBoundaries(raw){
  try{
    const pcbs=raw.docs?.filter(d=>d.docType==='PCB')||[];need(pcbs.length===1,'Expected one PCB for footprint boundaries');
    const items=[],ids=new Set(),copperKeepouts=[];
    for(const component of pcbs[0].recs.filter(r=>r.type==='COMPONENT')){
      const body=component.body,attrs=body?.attrs||{},devices=raw.docs.filter(d=>d.docType==='DEVICE'&&d.meta?.uuid===attrs.Device);
      const uuid=attrs.Footprint??(devices.length===1?devices[0].recs.find(r=>r.type==='META')?.body?.attributes?.Footprint:undefined);
      need(typeof uuid==='string'&&uuid.length,'Cannot bind footprint for component '+component.id);
      const footprints=raw.docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta?.uuid===uuid);
      need(footprints.length===1,'Missing or ambiguous footprint '+uuid);
      need(finite([body.x,body.y,body.angle??0])&&[1,2].includes(body.layerId),'Invalid footprint boundary pose');
      const t=(body.angle??0)*Math.PI/180,co=Math.cos(t),si=Math.sin(t);
      const origin=nativeFootprintOrigin(footprints[0]);
      const transform=point=>{let [x,y]=footprintLocalPoint(point,origin);if(body.layerId===2)y=-y;return [body.x+x*co-y*si,body.y+x*si+y*co];};
      for(const record of footprints[0].recs.filter(r=>r.type==='REGION'&&[1,2,12,15,16,47].includes(r.body?.layerId))){
        const keepout=nativeRectangularCopperKeepout(record,component,transform);
        need(!ids.has(keepout.id),'Ambiguous footprint copper keepout '+keepout.id);ids.add(keepout.id);
        copperKeepouts.push(keepout);
      }
      // LAYER declares display/settings metadata; only its primitives have geometry.
      for(const record of footprints[0].recs.filter(r=>r.type!=='LAYER'&&(r.body?.layerId===11||r.type==='FILL'&&r.body?.layerId===12))){
        if(record.body.layerId===12){
          const b=record.body,p=Array.isArray(b.path)&&Array.isArray(b.path[0])&&b.path.length===1?b.path[0]:b.path;
          need(b.fillStyle==='SOLID'&&b.netName===''&&b.isBridgingCopper===false
            &&Array.isArray(b.networkList)&&b.networkList.length===0&&Array.isArray(b.refs)&&b.refs.length===0
            &&Number.isFinite(b.width)&&b.width>=0&&Array.isArray(p)&&p.length===4&&p[0]==='CIRCLE'
            &&finite(p.slice(1))&&p[3]>0,'Unsupported footprint MULTI fill cutout');
          const center=transform(p.slice(1,3)),radiusMil=p[3]+b.width/2,id=String(component.id)+String(record.id);
          need(!ids.has(id),'Ambiguous footprint cutout identity '+id);ids.add(id);
          const [x,y]=center,points=[[x-radiusMil,y-radiusMil],[x+radiusMil,y-radiusMil],[x+radiusMil,y+radiusMil],[x-radiusMil,y+radiusMil],[x-radiusMil,y-radiusMil]];
          const segments=points.slice(1).map((q,i)=>({x1:points[i][0],y1:points[i][1],x2:q[0],y2:q[1]}));
          items.push({id,componentId:component.id,ref:attrs.Designator??null,footprintUuid:uuid,localId:record.id,segments,
            conservativeCircularCutout:{center,radiusMil,source:'native-MULTI-FILL-CIRCLE-circumscribed-square',scope:'Conservative exclusion only; pad copper subtraction is not proved'}});
          continue;
        }
        need(['POLY','LINE'].includes(record.type),'Unsupported footprint board-outline primitive '+record.type);
        const b=record.body,points=record.type==='LINE'?[[b.startX,b.startY],[b.endX,b.endY]]:straightSegments(b.path);
        need(points.every(p=>finite(p)),'Invalid footprint board-outline coordinates');
        const world=points.map(transform),id=String(component.id)+String(record.id);
        need(!ids.has(id),'Ambiguous footprint board-outline identity '+id);ids.add(id);
        const segments=world.slice(1).map((q,i)=>({x1:world[i][0],y1:world[i][1],x2:q[0],y2:q[1]}));
        need(segments.every(s=>Math.hypot(s.x2-s.x1,s.y2-s.y1)>1e-7),'Degenerate footprint board-outline stroke');
        items.push({id,componentId:component.id,ref:attrs.Designator??null,footprintUuid:uuid,localId:record.id,segments});
      }
    }
    items.sort((a,b)=>a.id.localeCompare(b.id));
    const regions=footprintBoundaryRegions(items);
    return {ok:true,unit:'mil',reader:'native-footprint-source',items,regions,
      ...(copperKeepouts.length?{copperKeepouts:copperKeepouts.sort((a,b)=>a.id.localeCompare(b.id))}:{})};
  }catch(error){return {ok:false,unit:'mil',reader:'native-footprint-source',reason:error.message,items:[]};}
}

/** Bind public sources, with a current-document export fallback when embedded footprints are omitted. */
export function resolveSourceFootprintDocuments(source,{pcbUuid,components}={}){
  try{
    need(source&&typeof source==='object'&&Array.isArray(source.footprints),'Document and footprint sources are unavailable');
    const parse=text=>{const value=nativeRecords(text);need(value.ok,'Malformed document source');return value;};
    const main=parse(documentSourceText(source)),pcbs=main.docs.filter(d=>d.docType==='PCB');
    need(pcbs.length===1&&pcbs[0].meta.uuid===pcbUuid,'Footprint boundary source PCB identity differs');
    need(!pcbs[0].recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete),'Footprint boundary source PCB is deleted');
    const docs=[...main.docs],seen=new Set();
    for(const item of source.footprints){
      need(typeof item?.footprintUuid==='string'&&!seen.has(item.footprintUuid),'Duplicate or missing footprint source UUID');seen.add(item.footprintUuid);
      const parsed=parse(documentSourceText(item)),matches=parsed.docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===item.footprintUuid);
      need(matches.length===1&&parsed.docs.length===1,'Footprint source identity differs');
      const existing=docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===item.footprintUuid);
      need(existing.length===0,'Ambiguous embedded footprint source');docs.push(matches[0]);
    }
    const documentIds=new Set();
    for(const doc of docs){
      const key=doc.docType+':'+doc.meta.uuid;need(!documentIds.has(key),'Ambiguous footprint source document');documentIds.add(key);
    }
    const actual=pcbs[0].recs.filter(r=>r.type==='COMPONENT');
    need(Array.isArray(components)&&actual.length===components.length,'API/source component count differs');
    for(const record of actual){
      const matches=components.filter(c=>c.componentId===record.id),b=record.body,c=matches[0];
      need(matches.length===1&&c.ref===b.attrs?.Designator&&[c.x,c.y,c.rotationDeg].every(Number.isFinite)
        &&Math.abs(c.x-b.x)<=.00011&&Math.abs(c.y-b.y)<=.00011
        &&Math.abs((((c.rotationDeg-(b.angle??0))%360)+540)%360-180)<=.00011&&c.layerId===b.layerId,'API/source footprint pose or identity differs');
    }
    // Only absent embedded sources permit fallback; malformed or ambiguous sources stay rejected.
    const missing=actual.some(r=>{
      const attrs=r.body.attrs||{},device=docs.filter(d=>d.docType==='DEVICE'&&d.meta.uuid===attrs.Device);
      const uuid=attrs.Footprint??(device.length===1?device[0].recs.find(p=>p.type==='META')?.body?.attributes?.Footprint:undefined);
      return (typeof uuid==='string'&&!docs.some(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===uuid))
        ||(typeof attrs.Device==='string'&&device.length===0&&uuid===undefined);
    });
    if(!missing)return {ok:true,docs,reader:'native-footprint-source'};
    need(source.documentFile,'Embedded footprint source is unavailable');
    const exported=exportedFootprintDocs(source.documentFile,pcbs[0],pcbUuid);
    for(const doc of docs.filter(d=>['FOOTPRINT','DEVICE'].includes(d.docType))){
      const match=exported.filter(d=>d.docType===doc.docType&&d.meta.uuid===doc.meta.uuid);
      need(match.length===1&&canonical(match[0].recs.map(r=>({type:r.type,id:r.id,body:r.body})))
        ===canonical(doc.recs.map(r=>({type:r.type,id:r.id,body:r.body}))),'Getter/export footprint content differs');
    }
    return {ok:true,docs:exported,reader:'native-footprint-export'};
  }catch(error){return {ok:false,unit:'mil',reader:'native-footprint-source',reason:error.message,items:[]};}
}

export function sourceFootprintBoundaries(source,context){
  const resolved=resolveSourceFootprintDocuments(source,context);
  return resolved.ok?{...nativeFootprintBoundaries(resolved),reader:resolved.reader}:resolved;
}
