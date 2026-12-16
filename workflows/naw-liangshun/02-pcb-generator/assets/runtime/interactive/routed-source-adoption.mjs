/** Read-only admission of isolated existing copper; this never grants routing or acceptance. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {verifyReconstructionCopy} from './reconstruction.mjs';
import {sourceDigest} from './source-digest.mjs';
import {resolveProjectSource,compareNetlists,readExternalNetlist} from '../../../scripts/from-project.mjs';
import {nativePcbGeometry} from '../scripts/pcb-native-geometry.mjs';
import {nativeMatchesBoard,selectNativeFile} from './finishing.mjs';
import {confirmedSessionClose} from './cold-audit.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {checkFinalNetlists} from './final-netlist.mjs';
import {parseJlcNetlist} from '../workflow/lib/jlc-netlist.mjs';

const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION',message);};
const hash=file=>sha256(fs.readFileSync(file));
const same=(a,b)=>stableStringify(a)===stableStringify(b);
function bound(ref,label){
  need(ref&&typeof ref.path==='string'&&path.isAbsolute(ref.path)&&/^[a-f0-9]{64}$/.test(ref.sha256||'')
    &&fs.existsSync(ref.path)&&hash(ref.path)===ref.sha256,label+' file/hash binding changed');
  return {path:path.resolve(ref.path),sha256:ref.sha256};
}
function read(ref,label){return JSON.parse(fs.readFileSync(bound(ref,label).path,'utf8').replace(/^\uFEFF/,''));}
const groups=pins=>[...new Set([...pins.values()].filter(Boolean))].map(name=>({name,pins:[...pins].filter(([,net])=>net===name).map(([pin])=>pin).sort()}));
function compare(a,b,label){const r=compareNetlists(a,b);need(r.ok,label+' topology differs: '+JSON.stringify(r.differences.slice(0,8)));return r;}
function index(components,label){
  need(Array.isArray(components)&&components.length,label+' missing components');
  const m=new Map();for(const c of components){need(c?.ref&&!m.has(c.ref),label+' duplicate/missing designator');m.set(c.ref,c);}return m;
}
const refs=(a,b,label)=>need(a.size===b.size&&[...a.keys()].every(k=>b.has(k)),label+' designators differ');

/** Copper arcs do not invalidate independently bound logical pin inventory, but do block strict acceptance. */
function adoptedPinChecks(board,raw,source,exported,external){
  need(exported?.ok===true&&exported.project?.pcbUuid===board.project?.pcbUuid
    &&exported.project?.schematicUuid===board.project?.schematicUuid,'Adoption cold netlist target differs');
  const data=typeof exported.jlcNetlist==='string'?JSON.parse(exported.jlcNetlist.replace(/^\uFEFF/,'')):exported.jlcNetlist;
  const fresh=parseJlcNetlist(data),expected=index(source.components,'Source'),sch=index(fresh.components,'Schematic'),actual=index(board.components,'PCB');
  refs(expected,sch,'Source/SCH');refs(expected,actual,'Source/PCB');
  const pcbDoc=raw.docs.filter(d=>d.docType==='PCB');
  need(pcbDoc.length===1&&pcbDoc[0].meta.uuid===board.project.pcbUuid,'Adoption native PCB identity differs');
  const devices=new Map(raw.docs.filter(d=>d.docType==='DEVICE').map(d=>[d.meta.uuid,d.recs.find(r=>r.type==='META')?.body?.attributes||{}]));
  const native=index(pcbDoc[0].recs.filter(r=>r.type==='COMPONENT').map(r=>({ref:r.body.attrs?.Designator,id:r.id,
    footprintUuid:r.body.attrs?.Footprint??devices.get(r.body.attrs?.Device)?.Footprint,deviceUuid:r.body.attrs?.Device,uniqueId:r.body.attrs?.['Unique ID']})),'Native PCB');
  refs(expected,native,'Source/native PCB');
  const ids=new Set(),pins=new Map();let physicalPads=0;
  for(const [ref,c] of actual){
    need(typeof c.componentId==='string'&&c.componentId&&!ids.has(c.componentId)&&native.get(ref).id===c.componentId,'Adoption component primitive identity differs');ids.add(c.componentId);
    need(Array.isArray(c.pads)&&c.pads.length,'Adoption component pad inventory missing');
    for(const p of c.pads){const key=ref+'.'+String(p.padNumber??'');need(p.padNumber!==undefined&&String(p.padNumber)&&typeof p.net==='string','Adoption pad is unreadable');
      need(!pins.has(key)||pins.get(key)===p.net,'Adoption repeated physical pad networks disagree');pins.set(key,p.net);physicalPads++;}
    for(const field of ['footprintUuid','deviceUuid','uniqueId'])need(typeof expected.get(ref)[field]==='string'&&expected.get(ref)[field]
      &&expected.get(ref)[field]===sch.get(ref)[field]&&expected.get(ref)[field]===native.get(ref)[field],'Adoption source/SCH/PCB identity differs: '+ref+'.'+field);
  }
  for(const r of Object.values(data.components)){if(r.props?.['Convert to PCB']==='no')continue;for(const p of Object.values(r.pinInfoMap)){
    const key=r.props.Designator+'.'+String(p.number??p.props?.['Pin Number']??''),net=p.net??'';
    need(pins.has(key)&&(net||pins.get(key)===''),'Adoption missing NC pin or NC gained a network');
  }}
  compare(groups(pins),fresh.nets,'Native pads/SCH');compare(fresh.nets,source.nets,'SCH/source');compare(fresh.nets,external.nets,'SCH/independent');
  need(typeof exported.pcbNetlist==='string'&&exported.pcbNetlist.trim(),'Adoption PCB export missing');
  const tokens=new Map([...pins.keys()].map(k=>{const dot=k.indexOf('.');return [k.slice(0,dot)+'-'+k.slice(dot+1),k];}));
  const exportedPins=new Map(),exportedRefs=new Map(),lines=exported.pcbNetlist.split(/\r?\n/).map(s=>s.trim());let inside=false,net=null;
  for(let i=0;i<lines.length;i++){const l=lines[i];if(!inside&&l==='DESIGNATOR'&&lines[i+2]==='FOOTPRINT'){need(lines[i+1]&&!exportedRefs.has(lines[i+1]),'Adoption duplicate exported designator');exportedRefs.set(lines[i+1],true);}
    if(l==='('){need(!inside,'Adoption malformed PCB export');inside=true;net=null;continue;}if(l===')'){need(inside&&net,'Adoption malformed PCB export');inside=false;continue;}
    if(!inside||!l)continue;if(net===null){net=l;continue;}const pin=tokens.get(l.split(/\s+/)[0]);need(pin&&(!exportedPins.has(pin)||exportedPins.get(pin)===net),'Adoption unknown or conflicting exported pin');exportedPins.set(pin,net);}
  need(!inside,'Adoption truncated PCB export');refs(actual,exportedRefs,'PCB export');
  for(const n of fresh.nets.filter(n=>n.pins.length===1)){const pin=n.pins[0];if(!exportedPins.has(pin)){need(pins.get(pin),'Adoption singleton pad missing');exportedPins.set(pin,pins.get(pin));}}
  compare(groups(exportedPins),groups(pins),'PCB export/native pads');compare(groups(exportedPins),external.nets,'PCB export/independent');
  return {status:'PASS',components:actual.size,physicalPads,connectedPins:[...pins.values()].filter(Boolean).length,
    scope:'Logical identity and pin membership only; copper connectivity and routing remain unverified'};
}

export function verifyRoutedSourceAdoption({taskId,sourceProject,targetProject,expectedSourceFiles,expectedSourceDigest,
  coldAudit,sourceContract,netlistExports,independentNetlist,authorization,baselineDefects}){
  need(typeof taskId==='string'&&/^[a-zA-Z0-9_-]+$/.test(taskId),'Adoption task identity missing');
  const source=resolveProjectSource(sourceProject),target=resolveProjectSource(targetProject);
  need(/^[a-f0-9]{64}$/.test(expectedSourceDigest||'')&&sourceDigest(source.dir)===expectedSourceDigest,'Adoption source digest changed');
  const copy=verifyReconstructionCopy({sourceProject,targetProject,childTaskId:taskId,expectedSourceFiles});
  const pcbs=Object.values(target.manifest.profile.pcbs||{});need(pcbs.length===1,'Adoption requires one active PCB');
  const file=selectNativeFile(path.join(target.dir,'pcb'),pcbs[0].uuid),raw=nativePcbGeometry(file),nativeSha256=hash(file);
  const cold=read(coldAudit,'Cold audit'),board=cold.board;
  need(cold.ok===true&&cold.taskId===taskId&&path.resolve(cold.projectPath||'')===path.resolve(target.index)
    &&cold.pcbSha256===nativeSha256&&geometryHash(board)===cold.geometryHash,'Adoption cold audit identity/geometry differs');
  need(confirmedSessionClose(cold.coldSessionClose,cold.coldSessionClose?.sessionId),'Adoption cold close is unconfirmed');
  for(const p of [file,target.index])need(cold.deliveryFiles?.some(r=>path.resolve(r.path)===path.resolve(p)&&r.sha256===hash(p)),'Adoption post-close file binding differs');
  const integrity=board.readIntegrity;
  need(integrity&&['lines','vias'].every(k=>integrity[k]?.failed===0&&integrity[k]?.total===board[k]?.length&&integrity[k]?.read===board[k]?.length)
    &&integrity.vias.inventoryComplete===true&&(raw.unsupportedCopper.length?integrity.complete===false:integrity.complete===true),
  'Adoption object read integrity is incomplete');
  need(nativeMatchesBoard(raw,board,{inventoryArcsOnly:!!raw.unsupportedCopper.length}),'Adoption native object readback differs or unsupported inventory is incomplete');
  need(!raw.pours.length&&!raw.solidFills.length&&!raw.footprintVias.length,'Adoption currently supports standalone LINE/VIA and inventoried ARC only');
  const decision=read(authorization,'Authorization');
  need(decision.approved===true&&decision.approvedBy==='agent-under-user-delegation'&&typeof decision.source==='string'&&decision.source.trim()
    &&decision.taskId===taskId&&decision.sourceDigest===expectedSourceDigest&&decision.targetNativeSha256===nativeSha256,'Adoption explicit delegated authorization differs');
  const sourceData=read(sourceContract,'Source contract'),exported=read(netlistExports,'Netlist exports');
  const independentBinding=bound(independentNetlist,'Independent netlist'),external={status:'BOUND',path:independentBinding.path,...readExternalNetlist(independentBinding.path)};
  const pinChecks=adoptedPinChecks(board,raw,sourceData,exported,external);
  const defects=read(baselineDefects,'Baseline defects');
  need(defects.schema==='pcb-routed-source-defects/v1'&&defects.geometryHash===cold.geometryHash&&Array.isArray(defects.defects),'Adoption baseline defect geometry differs');
  const defectIds=new Set();for(const d of defects.defects){need(typeof d.id==='string'&&d.id&&!defectIds.has(d.id)&&typeof d.rule==='string'&&d.rule
    &&Array.isArray(d.objects)&&d.objects.length&&d.objects.every(x=>typeof x==='string'&&x),'Adoption baseline defect identity is invalid');defectIds.add(d.id);}
  const records=raw.docs.find(d=>d.docType==='PCB').recs;
  const owned=records.filter(r=>['LINE','VIA','ARC'].includes(r.type)&&([1,2,15,16].includes(r.body.layerId)||r.type==='VIA'))
    .map(r=>({id:r.id,type:r.type,body:structuredClone(r.body),bodySha256:sha256(stableStringify(r.body))}));
  need(owned.length===raw.lines.length+raw.vias.length+raw.unsupportedCopper.length&&new Set(owned.map(r=>r.type+':'+r.id)).size===owned.length,'Adoption copper ownership inventory differs');
  return {schema:'pcb-routed-source-adoption/v1',taskId,stage:'ADOPTED_REWORK',revision:0,
    pcbVerified:false,routingAllowed:false,manufacturingAllowed:false,productionReady:false,inheritUndoHistory:false,
    sourceDigest:expectedSourceDigest,projectPath:target.index,nativeFile:file,nativeSha256,geometryHash:cold.geometryHash,
    physicalHash:physicalHash(board,{nativePrecision:true,canonicalAngles:true}),copy,pinChecks,
    strictFinalNetlistChecks:checkFinalNetlists({board,exports:exported,source:sourceData,external,native:raw}),
    bindings:{coldAudit:bound(coldAudit,'Cold audit'),sourceContract:bound(sourceContract,'Source contract'),
      netlistExports:bound(netlistExports,'Netlist exports'),independentNetlist:independentBinding,authorization:bound(authorization,'Authorization'),baselineDefects:bound(baselineDefects,'Baseline defects')},
    copperOwnership:{kind:'source-adoption',nativeSha256,objects:owned},
    pending:{defects:structuredClone(defects.defects),unsupportedCopper:structuredClone(board.unsupportedCopper||[]),nativeDrc:structuredClone(board.drc||[]),
      strictReviewRequired:true,copperConnectivity:'NOT_VERIFIED'},
    note:'No prepare/commit history is synthesized. All original defects and strict gate results remain pending.'};
}
