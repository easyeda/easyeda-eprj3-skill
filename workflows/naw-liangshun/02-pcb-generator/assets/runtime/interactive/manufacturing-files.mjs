/** Bounded content checks for LCEDA manufacturing exports; unsupported formats fail closed. */
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { sha256 } from './protocol.mjs';
import { padPolygon } from './geometry.mjs';
import { parseSimpleOutline } from '../scripts/pcb-simple-outline.mjs';
import { nativePadHoleGeometry, transformMechanicalShape } from '../workflow/lib/native-mechanical-geometry.mjs';
import { gerberHeader, verifyGerberOutline, drillFromExcellon } from './manufacturing-geometry.mjs';
import { nativeFootprintOrigin, footprintLocalPoint } from '../scripts/pcb-footprint-origin.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
const near = (a,b,tolerance=.002) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=tolerance;
const milToMm = value => value*.0254;
const angle = value => ((value%360)+360)%360;
const checked = fn => { try { return {status:'PASS',...fn()}; } catch(error) { return {status:'NOT_VERIFIED',reason:String(error.message||error)}; } };

function crc32(buffer) {
  let crc=0xffffffff;
  for(const byte of buffer){crc^=byte;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
  return (crc^0xffffffff)>>>0;
}

export function readManufacturingZip(buffer) {
  need(Buffer.isBuffer(buffer)&&buffer.length>=22&&buffer.length<=256*1024*1024,'Invalid or oversized Gerber ZIP');
  const end=buffer.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
  need(end>=0&&end+22<=buffer.length,'Missing ZIP directory');
  const count=buffer.readUInt16LE(end+10),offset=buffer.readUInt32LE(end+16),length=buffer.readUInt32LE(end+12);
  need(buffer.readUInt16LE(end+4)===0&&buffer.readUInt16LE(end+6)===0&&buffer.readUInt16LE(end+8)===count
    &&count>0&&count<=500&&offset+length===end&&end+22+buffer.readUInt16LE(end+20)===buffer.length,'Unsupported ZIP layout');
  const entries=new Map();let pos=offset,total=0;
  for(let i=0;i<count;i++){
    need(pos+46<=end&&buffer.readUInt32LE(pos)===0x02014b50,'Incomplete ZIP directory');
    const flags=buffer.readUInt16LE(pos+8),method=buffer.readUInt16LE(pos+10),crc=buffer.readUInt32LE(pos+16);
    const compressed=buffer.readUInt32LE(pos+20),size=buffer.readUInt32LE(pos+24),nameLen=buffer.readUInt16LE(pos+28);
    const extraLen=buffer.readUInt16LE(pos+30),commentLen=buffer.readUInt16LE(pos+32),local=buffer.readUInt32LE(pos+42);
    need(!(flags&1)&&[0,8].includes(method)&&size<=64*1024*1024&&(total+=size)<=256*1024*1024,'Unsupported ZIP compression or size');
    need(pos+46+nameLen+extraLen+commentLen<=end,'Truncated ZIP name');
    const name=buffer.subarray(pos+46,pos+46+nameLen).toString('utf8').replaceAll('\\','/');
    need(name&&!name.startsWith('/')&&!name.includes(':')&&!name.split('/').includes('..')&&!entries.has(name),'Invalid or duplicate ZIP entry');
    need(local+30<=offset&&buffer.readUInt32LE(local)===0x04034b50,'Missing ZIP local header');
    const localNameLen=buffer.readUInt16LE(local+26),localExtraLen=buffer.readUInt16LE(local+28),start=local+30+localNameLen+localExtraLen;
    need(buffer.subarray(local+30,local+30+localNameLen).toString('utf8').replaceAll('\\','/')===name
      &&buffer.readUInt16LE(local+8)===method&&start+compressed<=offset,'ZIP local metadata mismatch');
    const bytes=buffer.subarray(start,start+compressed),data=method===0?bytes:inflateRawSync(bytes,{maxOutputLength:64*1024*1024});
    need(data.length===size&&crc32(data)===crc,'ZIP content length/checksum mismatch: '+name);
    if(!name.endsWith('/'))entries.set(name,data);
    pos+=46+nameLen+extraLen+commentLen;
  }
  need(pos===end,'ZIP directory length mismatch');
  return entries;
}

export function parseManufacturingTable(text) {
  text=text.replace(/^\uFEFF/,'');
  const first=text.split(/\r?\n/,1)[0],delimiter=first.includes('\t')?'\t':',';
  const rows=[];let row=[],field='',quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){
      if(quoted&&text[i+1]==='"'){field+='"';i++;}
      else if(quoted)quoted=false;
      else {need(!field,'Unexpected quote in table');quoted=true;}
    }else if(!quoted&&(c===delimiter||c==='\n'||c==='\r')){
      row.push(field.trim());field='';
      if(c!==delimiter){if(row.some(Boolean))rows.push(row);row=[];if(c==='\r'&&text[i+1]==='\n')i++;}
    }else field+=c;
  }
  need(!quoted,'Truncated quoted table');
  if(field||row.length){row.push(field.trim());if(row.some(Boolean))rows.push(row);}
  need(rows.length>1,'Manufacturing table has no component rows');
  const headers=rows.shift();need(headers.every(Boolean)&&new Set(headers).size===headers.length,'Invalid table headers');
  return rows.map(values=>{need(values.length===headers.length,'Table column count mismatch');return Object.fromEntries(headers.map((h,i)=>[h,values[i]]));});
}

function parseName(value){if(!value)return null;try{return JSON.parse(value).name||null;}catch{return null;}}
export function manufacturingModel(raw,board) {
  const main=raw.docs.filter(d=>d.docType==='PCB');need(main.length===1,'Expected one native PCB');
  const devices=new Map(raw.docs.filter(d=>d.docType==='DEVICE').map(d=>[d.meta.uuid,d.recs.find(r=>r.type==='META')?.body]));
  const footprints=new Map(raw.docs.filter(d=>d.docType==='FOOTPRINT').map(d=>[d.meta.uuid,d]));
  need(devices.size===raw.docs.filter(d=>d.docType==='DEVICE').length&&footprints.size===raw.docs.filter(d=>d.docType==='FOOTPRINT').length,'Repeated native device/footprint documents');
  const holes=raw.vias.map(v=>{
    need([v.x,v.y,v.holeDiameter].every(Number.isFinite)&&v.holeDiameter>0,'Invalid native via drill');
    return {shape:'round',x:milToMm(v.x),y:milToMm(v.y),diameter:milToMm(v.holeDiameter),plated:true,kind:'via',sourceId:v.id};
  });
  const boundDrills=new Set();
  const components=main[0].recs.filter(r=>r.type==='COMPONENT').map(record=>{
    const b=record.body,device=devices.get(b.attrs?.Device),attrs={...device?.attributes,...b.attrs},footprint=footprints.get(attrs.Footprint);
    const matches=board.components.filter(c=>c.componentId===record.id&&c.ref===attrs.Designator);
    need(matches.length===1&&footprint,'PCB component/footprint identity is not uniquely bound');const c=matches[0];
    need(near(b.x,c.x,.05)&&near(b.y,c.y,.05)&&near(angle(b.angle),angle(c.rotationDeg),.02)&&b.layerId===c.layerId&&[1,2].includes(b.layerId),'Native component pose differs from readback: '+c.ref);
    const pose={x:b.x,y:b.y,rotation:b.angle,layer:b.layerId};
    const origin=nativeFootprintOrigin(footprint);
    for(const padRecord of footprint.recs.filter(r=>r.type==='PAD'&&r.body.hole)){
      const pad=padRecord.body,id=`${b.id||record.id}${padRecord.id}`;
      const rawPads=raw.pads.filter(p=>p.id===id);
      need(rawPads.length===1&&!boundDrills.has(id),'Native drilled pad identity is missing or repeated: '+c.ref);boundDrills.add(id);
      const rawPad=rawPads[0],center=transformMechanicalShape({kind:'circle',center:footprintLocalPoint([pad.centerX,pad.centerY],origin),radiusMil:0},pose).center;
      need(pad.defaultPad?.padType!=='POLYGON','Polygon pad drills require an independent hole-center model: '+c.ref);
      need(rawPad.ref===c.ref&&String(rawPad.num)===String(pad.num)&&near(rawPad.rx??rawPad.x,center[0],.001)&&near(rawPad.ry??rawPad.y,center[1],.001)
        &&rawPad.hole?.holeType===pad.hole.holeType&&rawPad.hole?.width===pad.hole.width&&rawPad.hole?.height===pad.hole.height,'Native drilled pad differs from bound source: '+c.ref);
      const local=nativePadHoleGeometry(pad,{id:padRecord.id,origin});
      need(local?.status!=='NOT_VERIFIED','Unsupported pad drill geometry: '+c.ref+':'+pad.num+'; '+local?.reason);
      if(!local)continue;
      need(pad.layerId===12&&rawPad.through===true,'Only native through-pad drills are supported: '+c.ref);
      const geometry=transformMechanicalShape(local,pose),base={kind:'pad',sourceId:id,ref:c.ref,padNumber:String(pad.num),plated:geometry.plated};
      if(geometry.kind==='circle')holes.push({...base,shape:'round',x:milToMm(geometry.center[0]),y:milToMm(geometry.center[1]),diameter:milToMm(geometry.radiusMil*2)});
      else{
        need(geometry.kind==='capsule','Unsupported pad drill geometry: '+c.ref);
        const [x1,y1]=geometry.start.map(milToMm),[x2,y2]=geometry.end.map(milToMm),width=milToMm(geometry.radiusMil*2);
        holes.push({...base,shape:'slot',x:(x1+x2)/2,y:(y1+y2)/2,x1,y1,x2,y2,width,length:Math.hypot(x2-x1,y2-y1)+width,
          angleDeg:angle(Math.atan2(y2-y1,x2-x1)*180/Math.PI)%180});
      }
    }
    const polygons=c.pads.flatMap(p=>{const points=padPolygon(p);need(points,'Unsupported component pad shape');return points;});
    need(polygons.length,'No pad envelope for '+c.ref);
    const xs=polygons.map(p=>p[0]),ys=polygons.map(p=>p[1]);
    const midX=(Math.min(...xs)+Math.max(...xs))/2,midY=(Math.min(...ys)+Math.max(...ys))/2;
    const footprintName=parseName(attrs.FootprintName)||footprint?.recs.find(r=>r.type==='META')?.body?.title;
    need(typeof footprintName==='string'&&footprintName,'Native footprint name unavailable: '+c.ref);
    return {ref:c.ref,footprint:footprintName,value:String(attrs.Value??''),manufacturerPart:String(attrs['Manufacturer Part']??''),
      supplierPart:String(attrs['Supplier Part']??''),x:milToMm(c.x),y:milToMm(c.y),rotation:angle(c.rotationDeg),layer:c.layerId,
      midX:milToMm(midX),midY:milToMm(midY),centerSupported:near(midX,c.x,.05)&&near(midY,c.y,.05),
      inBom:String(attrs['Add into BOM']??'yes').toLowerCase()!=='no',
      inPnp:String(attrs['Add into Pick and Place']??'yes').toLowerCase()!=='no'};
  });
  need(components.length===board.components.length&&new Set(components.map(c=>c.ref)).size===components.length,'Native manufacturing component set is incomplete');
  need(!main[0].recs.some(r=>['HOLE','SLOT'].includes(r.type)),'Standalone holes/slots require a dedicated drill validator');
  need(raw.pads.filter(p=>p.hole).length===boundDrills.size,'Native drilled pad set is incomplete');
  need(Array.isArray(board.outline?.path),'Native manufacturing outline path is missing');
  const outline=parseSimpleOutline(board.outline);need(outline.ok,'Unsupported manufacturing outline: '+outline.reason);
  const outlineSegments=outline.segments.map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,milToMm(v)])));
  const copperOccupied=Object.fromEntries(raw.copperLayers.map(layer=>[layer,
    raw.pads.some(p=>p.through||p.layer===layer)||(raw.lines||[]).some(l=>l.layer===layer)
      ||(raw.vias||[]).length>0||(raw.pours||[]).some(p=>p.layerId===layer)||(raw.solidFills||[]).some(f=>f.layer===layer)]));
  return {components,holes,outlineSegments,copperLayers:[...raw.copperLayers],copperOccupied,pcbUuid:main[0].meta.uuid};
}

export function verifyBom(text,model) {
  return checked(()=>{
    const rows=parseManufacturingTable(text),expected=new Map(model.components.filter(c=>c.inBom).map(c=>[c.ref,c])),seen=new Set();
    for(const row of rows){
      const refs=String(row.Designator??'').split(',').map(s=>s.trim()).filter(Boolean);
      need(refs.length&&Number(row.Quantity)===refs.length&&Number.isInteger(Number(row.Quantity)),'BOM quantity/designators disagree');
      for(const ref of refs){const c=expected.get(ref);need(c&&!seen.has(ref),'Unexpected or repeated BOM designator: '+ref);seen.add(ref);
        for(const [column,key] of [['Footprint','footprint'],['Value','value'],['Manufacturer Part','manufacturerPart'],['Supplier Part','supplierPart']]){
          need(Object.hasOwn(row,column)&&row[column]===c[key],'BOM '+column+' differs: '+ref);
        }
      }
    }
    need(seen.size===expected.size,'BOM omits components');return {components:seen.size,rows:rows.length};
  });
}
function tableMm(value,units){
  const match=typeof value==='string'&&value.match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(mm|mil)$/);
  need(match&&Number.isFinite(Number(match[1])),'PnP coordinate lacks explicit mm/mil unit');units.add(match[2]);
  return Number(match[1])*(match[2]==='mm'?1:.0254);
}
export function verifyPnp(text,model) {
  return checked(()=>{
    const rows=parseManufacturingTable(text),expected=new Map(model.components.filter(c=>c.inPnp).map(c=>[c.ref,c])),seen=new Set(),units=new Set();
    for(const row of rows){const ref=row.Designator,c=expected.get(ref);need(c&&!seen.has(ref),'Unexpected or repeated PnP designator: '+ref);seen.add(ref);
      need(c.centerSupported,'Offset footprint assembly centroid is not independently supported: '+ref);
      need(row.Footprint===c.footprint&&row.Value===c.value,'PnP component/footprint differs: '+ref);
      need(near(tableMm(row['Ref X'],units),c.x)&&near(tableMm(row['Ref Y'],units),c.y)
        &&near(tableMm(row['Mid X'],units),c.midX)&&near(tableMm(row['Mid Y'],units),c.midY),'PnP pose/centroid differs: '+ref);
      need(row.Rotation!==''&&Number.isFinite(Number(row.Rotation))&&near(angle(Number(row.Rotation)),c.rotation,.001)
        &&row.Layer===({1:'T',2:'B'})[c.layer],'PnP layer/rotation differs: '+ref);
    }
    need(seen.size===expected.size,'PnP omits components');need(units.size===1,'Mixed PnP coordinate units are unsupported');
    return {components:seen.size,unit:'mm',sourceUnit:[...units][0],coordinateFrame:'native-pcb-absolute',
      scope:'Reference pose and symmetric pad-envelope centers; no inferred origin shift, bottom export mirror, or offset assembly centroid'};
  });
}

export function verifyGerber(entries,model) {
  const files=[...entries].map(([name,data])=>({name:path.basename(name),text:data.toString('utf8')}));
  const layerNames=new Map([[1,/^(?:Gerber_)?TopLayer\.GTL$/i],[2,/^(?:Gerber_)?BottomLayer\.GBL$/i],
    [15,/^(?:Gerber_)?InnerLayer1\.G1$/i],[16,/^(?:Gerber_)?InnerLayer2\.G2$/i]]);
  const copper=checked(()=>{
    const seen=[];
    for(const [layer,pattern] of layerNames){const hits=files.filter(f=>pattern.test(f.name));
      need(hits.length===(model.copperLayers.includes(layer)?1:0),'Gerber copper layer missing/duplicate/unexpected: '+layer);
      if(hits.length){gerberHeader(hits[0].text);
        const expectedName=({1:'TopLayer',2:'BottomLayer',15:'InnerLayer1',16:'InnerLayer2'})[layer];
        need(hits[0].text.includes('G04 Layer: '+expectedName+'*'),'Gerber filename/content layer identity differs: '+layer);
        const drawn=/(?:X|Y)[+-]?\d+[^*]*D0?[13]\*/.test(hits[0].text);
        need(model.copperOccupied?.[layer]===false?!drawn:drawn,'Copper layer occupancy differs from native geometry: '+layer);seen.push(layer);}
    }
    const unknown=files.filter(f=>/\.(?:gtl|gbl|g\d+|gbr)$/i.test(f.name)&&![...layerNames.values()].some(p=>p.test(f.name)));
    need(!unknown.length,'Unrecognized Gerber copper layers: '+unknown.map(f=>f.name).join(','));return {layers:seen,scope:'Explicit copper layers, format, and drawn copper; not an independent full Gerber copper equivalence solver'};
  });
  const outline=checked(()=>{
    const filesForOutline=files.filter(f=>/^(?:Gerber_)?BoardOutlineLayer\.GKO$/i.test(f.name));need(filesForOutline.length===1,'Expected one board outline Gerber');
    need(filesForOutline[0].text.includes('G04 Layer: BoardOutlineLayer*'),'Outline layer identity differs');
    return verifyGerberOutline(filesForOutline[0].text,model.outlineSegments);
  });
  const drill=checked(()=>{
    const drillFiles=files.filter(f=>/\.(drl|xln)$/i.test(f.name));
    const suspicious=files.filter(f=>/drill|pth|npth/i.test(f.name)&&!/\.(drl|xln|gdd)$/i.test(f.name));need(!suspicious.length,'Unknown drill export files');
    const actual=drillFiles.flatMap(f=>drillFromExcellon(f.text));need(actual.length===model.holes.length,'Drill count differs from native pads/vias');
    const unused=new Set(actual);
    for(const h of model.holes){
      need(typeof h.plated==='boolean','Native drill plating is unavailable');
      const shape=h.shape??'round';need(['round','slot'].includes(shape),'Unknown native drill shape');
      const hits=[...unused].filter(a=>a.shape===shape&&a.plated===h.plated&&near(a.x,h.x)&&near(a.y,h.y)
        &&(shape==='round'?near(a.diameter,h.diameter):near(a.width,h.width)&&near(a.length,h.length)
          &&(near(a.x1,h.x1)&&near(a.y1,h.y1)&&near(a.x2,h.x2)&&near(a.y2,h.y2)
            ||near(a.x1,h.x2)&&near(a.y1,h.y2)&&near(a.x2,h.x1)&&near(a.y2,h.y1))));
      need(hits.length===1,'Drill shape, position, dimensions, direction or plating is missing or ambiguous');
      need(!hits[0].layerSpan||hits[0].layerSpan[0]===1&&hits[0].layerSpan[1]===model.copperLayers.length,'Drill span differs from native through-hole layer count');
      unused.delete(hits[0]);
    }
    return {holes:actual.length,roundHoles:actual.filter(h=>h.shape==='round').length,slots:actual.filter(h=>h.shape==='slot').length,
      files:drillFiles.map(f=>f.name),scope:'Round holes and straight round-ended slots, with native/export plating declarations; finished plating, machining compensation and stackup require separate review'};
  });
  return {GERBER_COPPER_LAYERS:copper,GERBER_BOARD_OUTLINE:outline,DRILL_GEOMETRY:drill};
}

export function verifyManufacturingFiles(directory,model) {
  const manifest=[],checks={};
  for(const name of ['gerber.zip','bom.csv','pnp.csv','pcb-netlist.net']){
    const file=path.join(directory,name);
    checks['FILE:'+name]=checked(()=>{const bytes=fs.readFileSync(file);need(bytes.length>0,'Empty export: '+name);manifest.push({name,bytes:bytes.length,sha256:sha256(bytes)});return {bytes:bytes.length};});
  }
  checks.BOM=checked(()=>verifyBom(fs.readFileSync(path.join(directory,'bom.csv'),'utf8'),model));
  checks.PNP=checked(()=>verifyPnp(fs.readFileSync(path.join(directory,'pnp.csv'),'utf8'),model));
  try{Object.assign(checks,verifyGerber(readManufacturingZip(fs.readFileSync(path.join(directory,'gerber.zip'))),model));}
  catch(error){checks.GERBER_ARCHIVE={status:'NOT_VERIFIED',reason:String(error.message||error)};}
  return {ok:Object.values(checks).every(c=>c.status==='PASS'),checks,manifest};
}
