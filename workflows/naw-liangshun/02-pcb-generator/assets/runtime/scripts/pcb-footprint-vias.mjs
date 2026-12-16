import {nativeFootprintOrigin,footprintLocalPoint} from './pcb-footprint-origin.mjs';

const need=(value,message)=>{if(!value)throw Error(message);};
const near=(a,b,t=.00011)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=t;
const identity=v=>({schema:'native-footprint-via/v1',componentId:v.componentId,ref:v.ref,footprintUuid:v.footprintUuid,
  localId:v.localId,localX:v.localX,localY:v.localY});

/** Expand only uniquely bound native footprint VIA records, never an ID-prefix guess. */
export function nativeFootprintVias(raw){
  const pcbs=raw.docs?.filter(d=>d.docType==='PCB')||[];need(pcbs.length===1,'Expected one PCB for footprint vias');
  if(!raw.docs.some(d=>d.docType==='FOOTPRINT'&&d.recs.some(r=>r.type==='VIA')))return [];
  const pcb=pcbs[0],items=[],ids=new Set(pcb.recs.filter(r=>r.type==='VIA').map(r=>r.id)),components=new Set();
  for(const component of pcb.recs.filter(r=>r.type==='COMPONENT')){
    need(typeof component.id==='string'&&!components.has(component.id),'Ambiguous footprint via parent');components.add(component.id);
    const b=component.body,attrs=b.attrs||{},devices=raw.docs.filter(d=>d.docType==='DEVICE'&&d.meta.uuid===attrs.Device);
    const uuid=attrs.Footprint??(devices.length===1?devices[0].recs.find(r=>r.type==='META')?.body.attributes?.Footprint:undefined);
    const fps=raw.docs.filter(d=>d.docType==='FOOTPRINT'&&d.meta.uuid===uuid);need(fps.length===1,'Missing or ambiguous footprint via source');
    const fp=fps[0],vias=fp.recs.filter(r=>r.type==='VIA');if(!vias.length)continue;
    need(b.footprintPrimitives===true&&typeof attrs.Designator==='string'&&[b.x,b.y,b.angle??0].every(Number.isFinite)&&[1,2].includes(b.layerId),'Invalid footprint via parent pose');
    const origin=nativeFootprintOrigin(fp),a=(b.angle??0)*Math.PI/180,co=Math.cos(a),si=Math.sin(a);
    for(const record of vias){
      const v=record.body,id=component.id+record.id;
      need(typeof record.id==='string'&&record.id.length&&!ids.has(id),'Ambiguous footprint via identity');ids.add(id);
      need(v.viaType==='NORMAL'&&typeof v.locked==='boolean'&&[v.centerX,v.centerY,v.viaDiameter,v.holeDiameter].every(Number.isFinite)
        &&v.viaDiameter>v.holeDiameter&&v.holeDiameter>0,'Unsupported footprint via geometry or type');
      const mappings=pcb.recs.filter(r=>{if(r.type!=='PAD_NET')return false;const p=r.idParsed??(typeof r.id==='string'&&r.id.startsWith('[')?JSON.parse(r.id):null);
        return Array.isArray(p)&&p[0]==='PAD_NET'&&p[1]===component.id&&p[2]===record.id&&p[3]===record.id;});
      need(mappings.length<=1,'Ambiguous footprint via net override');
      const net=mappings.length?mappings[0].body.padNet:v.netName;need(typeof net==='string'&&net.length,'Unassigned footprint via net');
      let [x,y]=footprintLocalPoint([v.centerX,v.centerY],origin);const localX=x,localY=y;if(b.layerId===2)y=-y;
      items.push({id,net,x:b.x+x*co-y*si,y:b.y+x*si+y*co,diameter:v.viaDiameter,holeDiameter:v.holeDiameter,
        viaType:v.viaType,locked:v.locked,componentId:component.id,ref:attrs.Designator,footprintUuid:uuid,localId:record.id,localX,localY});
    }
  }
  return items.sort((a,b)=>a.id.localeCompare(b.id));
}

export function bindFootprintVias(raw,board,{requireCompleteInventory=false}={}){
  const expected=nativeFootprintVias(raw),byId=new Map();
  for(const v of board.vias||[]){need(!byId.has(v.id),'Duplicate API via identity');byId.set(v.id,v);}
  const proven=new Map();
  for(const v of expected){
    const api=byId.get(v.id),parents=(board.components||[]).filter(c=>c.componentId===v.componentId&&c.ref===v.ref);
    need(parents.length===1&&(parents[0].pads||[]).some(p=>p.net===v.net),'Footprint via net is not served by parent pads');
    need(api&&api.net===v.net&&near(api.x,v.x)&&near(api.y,v.y)&&near(api.diameterMil,Number(v.diameter.toFixed(1)),1e-7)
      &&near(api.holeMil,Number(v.holeDiameter.toFixed(1)),1e-7)&&api.viaType===0&&api.locked===v.locked,'API footprint via identity, net, geometry or type differs: '+v.id);
    proven.set(v.id,identity(v));
  }
  if(requireCompleteInventory){
    const pcbs=raw.docs?.filter(d=>d.docType==='PCB')||[];
    need(pcbs.length===1,'Expected one current PCB for via inventory');
    const standalone=pcbs[0].recs.filter(r=>r.type==='VIA').map(r=>r.id),ids=[...standalone,...proven.keys()];
    need(ids.every(id=>typeof id==='string'&&id)&&new Set(ids).size===ids.length,'Ambiguous source via inventory');
    need(ids.length===byId.size&&ids.every(id=>byId.has(id)),'Source/API via inventory differs');
  }
  return {items:expected,vias:(board.vias||[]).map(v=>{const {footprintVia,viaType,locked,...rest}=v;
    return proven.has(v.id)?{...rest,viaType,locked,footprintVia:proven.get(v.id)}:rest;})};
}

export const ownedFootprintVia=(via,target)=>via.footprintVia?.schema==='native-footprint-via/v1'
  &&via.footprintVia.componentId===target.componentId&&via.footprintVia.ref===target.ref;

export function nativeStandaloneVias(raw){
  if(!raw.footprintVias?.length)return raw.vias||[];
  const expected=nativeFootprintVias(raw),ids=new Set(expected.map(v=>v.id));
  need(expected.every(v=>(raw.vias||[]).some(x=>x.id===v.id&&JSON.stringify(x)===JSON.stringify(v))),'Native footprint via expansion differs');
  return (raw.vias||[]).filter(v=>!ids.has(v.id));
}
