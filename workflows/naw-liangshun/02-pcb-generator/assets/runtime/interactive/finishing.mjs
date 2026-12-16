/** Actual solid-FILL teardrops. Coverage is recomputed from disk copper, never from creation counts. */
import fs from 'node:fs';
import path from 'node:path';
import { nativePcbGeometry, nativeRecords } from '../scripts/pcb-native-geometry.mjs';
import { planRequiredTeardrops, verifyRequiredPcbQuality } from '../scripts/pcb-required-quality.mjs';
import { invokeFile } from '../workflow/lib/lceda.mjs';
import { requireWriterSession } from './session.mjs';
import { ProtocolError, sha256, stableStringify } from './protocol.mjs';
import { physicalHash, requireState, taskDirs, writeJson } from './task.mjs';
import { resolveProjectSource } from '../../../scripts/from-project.mjs';
import { parseSimpleOutline } from '../scripts/pcb-simple-outline.mjs';
import { placementPolicy } from '../workflow/lib/placement-geometry.mjs';
import {finishScope} from './finish-authorization.mjs';
import {bindFootprintVias} from '../scripts/pcb-footprint-vias.mjs';
import {verifyGroundRepairHistory} from './ground-replay.mjs';
import {nativeFootprintBoundaries} from '../scripts/pcb-footprint-boundary.mjs';

const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
const one=p=>Array.isArray(p?.[0]) && p.length===1?p[0]:p;
const samePath=(a,b)=>{
  const x=one(a),y=one(b);
  return Array.isArray(x)&&Array.isArray(y)&&x.length===y.length&&x.every((v,i)=>typeof v==='number'
    ? Number.isFinite(y[i])&&Math.abs(v-y[i])<=.000051 : v===y[i]);
};
const near=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=.050001;
const padMatches=(p,x)=>{
  if(x.polygonPoints) {
    const a=(p.ang||0)*Math.PI/180,cs=Math.cos(a),sn=Math.sin(a),cx=p.rx??p.x,cy=p.ry??p.y;
    const expected=p.polygonPoints || [[-p.hw,-p.hh],[-p.hw,p.hh],[p.hw,p.hh],[p.hw,-p.hh]]
      .map(([u,v])=>[cx+u*cs-v*sn,cy+u*sn+v*cs]);
    return x.polygonPoints.length===expected.length && x.polygonPoints.every(q=>expected.some(e=>Math.hypot(q[0]-e[0],q[1]-e[1])<.0002));
  }
  const delta=Math.abs((((x.rotationDeg-p.ang)%180)+270)%180-90);
  return near(x.w,p.hw*2)&&near(x.h,p.hh*2)&&delta<.05;
};

export function nativeFile(taskId) {
  const state=requireState(taskId),source=resolveProjectSource(state.bindings.projectPath);
  const active=Object.values(source.manifest.profile.pcbs||{});
  if(active.length!==1)fail('需要索引中一个明确的有效 PCB 文档');
  return selectNativeFile(path.join(state.bindings.targetDir,'pcb'),active[0].uuid);
}
export function selectNativeFile(directory, activeUuid) {
  if(typeof activeUuid!=='string'||!activeUuid)fail('缺少索引中的有效 PCB UUID');
  const hits=[];
  for(const file of fs.readdirSync(directory).filter(f=>f.endsWith('.epcb2'))) {
    const full=path.join(directory,file);
    const raw=nativeRecords(fs.readFileSync(full,'utf8')),pcb=raw.docs.find(d=>d.docType==='PCB'&&d.meta?.uuid===activeUuid);
    if(pcb) {
      if(!raw.ok||pcb.recs.some(r=>r.type==='DELETE_DOC'&&r.body?.isDelete))fail('索引指向损坏或已删除的 PCB 文档');
      hits.push(full);
    }
  }
  if(hits.length!==1)fail('有效 PCB UUID 不能唯一定位原生文件');
  return hits[0];
}

/** Bind the native parser to the currently observed board, including identities and copper geometry. */
export function nativeMatchesBoard(raw,board,{inventoryArcsOnly=false}={}) {
  if(!raw.ok || raw.invalid?.length || raw.tears?.length)return false;
  if(inventoryArcsOnly){
    const i=board.readIntegrity;
    const unsupported=raw.unsupportedCopper||[], observed=board.unsupportedCopper||[];
    const records=raw.docs?.find(d=>d.docType==='PCB')?.recs||[];
    if(!i||i.lines?.failed!==0||i.vias?.failed!==0||i.vias.inventoryComplete!==true||i.pads?.failed
      ||board.pourError||board.fillError||board.footprintVias?.ok===false
      ||!unsupported.length||i.complete!==false||i.unsupportedCopper?.count!==unsupported.length||observed.length!==unsupported.length
      ||!unsupported.every(a=>a.type==='ARC'&&observed.some(x=>stableStringify(x)===stableStringify({...records.find(r=>r.type==='ARC'&&r.id===a.id)?.body,id:a.id,type:'ARC'}))))return false;
  }else if(raw.unsupportedCopper?.length || board.readIntegrity?.complete===false)return false;
  const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:[];
  if(!layers.length || stableStringify([...(raw.copperLayers||[])].sort((a,b)=>a-b))!==stableStringify(layers)
    || [...raw.lines,...raw.solidFills].some(x=>!layers.includes(x.layer))
    || raw.pours.some(x=>!layers.includes(x.layerId)))return false;
  const lines=board.lines||[], vias=board.vias||[], pads=board.components.flatMap(c=>(c.pads||[]).map(p=>({...p,ref:c.ref})));
  const allVias=raw.vias;
  if(raw.footprintVias?.length)try{bindFootprintVias(raw,board);}catch{return false;}
  if(raw.lines.length!==lines.length || allVias.length!==vias.length || raw.pads.length!==pads.length
    || raw.solidFills.length!==(board.solidFills||[]).length || raw.pours.length!==(board.pours||[]).length)return false;
  if(!raw.lines.every(l=>lines.some(x=>x.id===l.id && x.net===l.net && x.layerId===l.layer
    &&(near(x.x1,l.x1)&&near(x.y1,l.y1)&&near(x.x2,l.x2)&&near(x.y2,l.y2)
      ||near(x.x1,l.x2)&&near(x.y1,l.y2)&&near(x.x2,l.x1)&&near(x.y2,l.y1))&&near(x.widthMil,l.w))))return false;
  if(!allVias.every(v=>vias.some(x=>x.id===v.id&&x.net===v.net&&near(x.x,v.x)&&near(x.y,v.y)
    &&near(x.diameterMil,v.diameter)&&near(x.holeMil,v.holeDiameter))))return false;
  if(!raw.pads.every(p=>pads.some(x=>x.ref===p.ref&&String(x.padNumber)===String(p.num)&&x.net===p.net
    &&Math.abs(x.x-(p.rx??p.x)) <= (x.polygonPoints?.length ? 0.11 : 0.050001)
    &&Math.abs(x.y-(p.ry??p.y)) <= (x.polygonPoints?.length ? 0.11 : 0.050001)&&padMatches(p,x)&&x.through===p.through
    && (p.through || x.layerId===p.layer))))return false;
  if(!raw.solidFills.every(f=>(board.solidFills||[]).some(x=>x.id===f.id&&x.net===f.net&&x.layerId===f.layer
    &&samePath(x.polygon,f.path)&&x.fillMode===0&&Math.abs(x.widthMil-.2)<1e-7&&f.fillStyle==='SOLID')))return false;
  return raw.pours.every(p=>(board.pours||[]).some(x=>x.id===p.id&&x.net===p.netName&&x.layerId===p.layerId));
}

function circuitFor(raw,constraints) {
  const names=[...new Set(raw.pads.map(p=>p.net).filter(Boolean))];
  return {pcb:constraints.pcb||constraints,nets:names.map(name=>({name,pins:raw.pads.filter(p=>p.net===name).map(p=>p.ref+'.'+p.num)}))};
}
export function finishClearanceOptions(constraints,{requireExplicitClearance=true}={}) {
  const p=constraints.pcb||constraints;
  const declaredClearance=p.clearanceMil!==undefined,declaredEdge=p.edgeClearanceMil!==undefined;
  if((requireExplicitClearance||declaredClearance)&&(!Number.isFinite(p.clearanceMil)||p.clearanceMil<=0))fail('收尾必须显式声明正数有限净空');
  if(declaredEdge&&(!Number.isFinite(p.edgeClearanceMil)||p.edgeClearanceMil<=0))fail('收尾板边距离必须为正数有限 mil');
  const edgeClearanceMil=placementPolicy(p).edgeClearanceMil;
  // The native FILL API quantizes vertices to 0.0001mil and returns a 0.2mil edge parameter.
  // Reserve its half-width conservatively in the polygon clearance proof.
  return {...(declaredClearance?{minimumClearanceMil:p.clearanceMil+.1001}:{}),edgeClearanceMil:edgeClearanceMil+.1001,
    sources:{minimumClearanceMil:declaredClearance?'project-constraints':'shared-rule-floor',edgeClearanceMil:declaredEdge?'project-constraints':'default-conservative'},
    note:'Conservative defaults and native FILL compensation are not manufacturing evidence.'};
}
export function readBoundNative(taskId,board) {
  return readNativeBoardFile(nativeFile(taskId),board);
}
/** Concave source pads are envelopes only until routed copper exists. */
export function readBoundLayoutNative(taskId,board) {
  return readNativeLayoutFile(nativeFile(taskId),board);
}
export function readNativeLayoutFile(file,board) {
  const routed=board.lines?.length||board.vias?.some(v=>!v.footprintVia)||board.pours?.length||board.solidFills?.length;
  return bindNativeBoardFile(file,board,{layoutOnly:!routed});
}
/** Also usable during prepare, before a task state exists. */
export function readNativeBoardFile(file,board) {
  return bindNativeBoardFile(file,board,{});
}
function bindNativeBoardFile(file,board,options) {
  const raw=nativePcbGeometry(file,options);
  if(!nativeMatchesBoard(raw,board))fail('磁盘原生铜箔与当前 EDA 读回不一致，禁止基于旧文件规划或验收');
  const outlines=raw.docs.find(d=>d.docType==='PCB')?.recs.filter(r=>r.type==='POLY'&&r.body.layerId===11);
  if(outlines?.length!==1 || !samePath(outlines[0].body.path,board.outline?.path))fail('仅支持原生文件与 EDA 一致的单一板框，额外切口须单独实现');
  const outline=parseSimpleOutline(board.outline);
  if(!outline.ok)fail('泪滴需要可验证的单一简单直线板框：'+outline.reason);
  const o=outline.bbox;
  raw.bounds={minX:o.x0,minY:o.y0,maxX:o.x1,maxY:o.y1};
  raw.outline=outline;
  raw.outlineSegs=outline.segments.map(edge=>({...edge}));
  if(board.footprintBoundaries){
    const boundaries=nativeFootprintBoundaries(raw),expected=board.footprintBoundaries.copperKeepouts??[],actual=boundaries.copperKeepouts??[];
    if((expected.length||actual.length)&&stableStringify(expected)!==stableStringify(actual))
      fail('Saved and live footprint copper keepouts differ');
    raw.footprintBoundaries=boundaries;
  }
  return {file,raw};
}

export async function saveForFinishing(taskId) {
  const sess=await requireWriterSession(taskId);if(!sess.ok)throw new ProtocolError('SESSION_LOST',sess.message);
  const r=await invokeFile(sess.sessionId,path.join(import.meta.dirname,'code','agent-save.js'),{timeoutMs:120000,label:'interactive/finish-save'});
  if(!r.ok||r.value?.ok!==true)throw new ProtocolError('RECOVERY_REQUIRED','泪滴原生保存未确认成功');
}

export function assertFinishFillHistory(taskId,board,constraints,options) {
  if(!board.solidFills?.length)return null;
  if(requireState(taskId).reconstruction)fail('Reconstructed tasks do not support finishing over existing repair FILLs');
  const proof=verifyGroundRepairHistory(taskId,board,constraints,options);
  if(proof?.status!=='PASS')fail('Existing FILLs lack replayable ground repair ownership: '+(proof?.reason||'missing repair history'));
  return proof;
}

export function buildFinishPlan(taskId,board,constraints,parameters={}) {
  const p=constraints.pcb||constraints;
  if(p.finishing?.teardrops!==true || !Number.isInteger(p.finishing.maxFills)||p.finishing.maxFills<1||p.finishing.maxFills>512)fail('缺少显式 finishing 泪滴开关或有限预算');
  if(!board.nativeGroundRules?.defaultsOnly)fail('尚不支持带网络/区域净空覆盖规则的交互泪滴规划');
  const preservedFillHistory=assertFinishFillHistory(taskId,board,constraints);
  const {file,raw}=readBoundNative(taskId,board),clearanceOptions=finishClearanceOptions(constraints),generated=planRequiredTeardrops(raw,circuitFor(raw,constraints),clearanceOptions);
  if(!generated.ok)fail('泪滴候选不能覆盖全部适用交界：'+stableStringify(generated.missing));
  const tears=JSON.parse(JSON.stringify(generated.tears.map(t=>({...t,path:t.path.map(v=>typeof v==='number'?Math.round(v*10000)/10000:v)}))));
  const nativeSha256=sha256(fs.readFileSync(file));
  const scope=finishScope({taskId,state:requireState(taskId),board,constraints,parameters,nativeSha256,tears});
  const proposed={...raw,solidFills:[...raw.solidFills,...tears.map((t,i)=>({id:'proposed-'+i,source:'FILL',fillStyle:'SOLID',net:t.net,layer:t.layer,path:t.path}))]};
  const quantizedProof=verifyRequiredPcbQuality(proposed,circuitFor(raw,constraints),{requireCold:false,teardropOptions:clearanceOptions})
    .checks.find(c=>c.rule==='TEARDROP_GEOMETRY');
  if(quantizedProof?.status!=='PASS')fail('量化后的泪滴候选未通过完整几何覆盖与项目净空');
  const body=JSON.parse(JSON.stringify({schema:'pcb-interactive-finish-plan/v1',taskId,revision:requireState(taskId).revision,
    physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),
    nativeSha256,clearanceOptions,tears,notApplicable:generated.notApplicable,quantizedProof,
    ...(preservedFillHistory?{preservedFills:structuredClone(board.solidFills),preservedFillHistory}:{}),
    ...(scope.authorization?{finishAuthorization:scope.authorization,effectiveMaxFills:scope.maxFills}:{})}));
  const plan={...body,planHash:sha256(stableStringify(body))};
  writeJson(path.join(taskDirs(taskId).candidatesDir,'finish-'+plan.planHash+'.json'),plan);
  return plan;
}

export function verifyFinish(before,after,plan) {
  if(!plan||!Array.isArray(plan.tears))return {ok:false,message:'缺少泪滴计划'};
  const prior=before.solidFills||[],all=after.solidFills||[],ids=new Set(prior.map(f=>f.id));
  const preservedBound=!prior.length||stableStringify(plan.preservedFills)===stableStringify(prior);
  const a={...before,pours:(before.pours||[]).map(({fillCount,...x})=>x)},
    b={...after,solidFills:all.filter(f=>ids.has(f.id)),pours:(after.pours||[]).map(({fillCount,...x})=>x)};
  const fills=all.filter(f=>!ids.has(f.id)),used=new Set(),matched=plan.tears.every(t=>{
    const hits=fills.filter(f=>!used.has(f.id)&&f.net===t.net&&f.layerId===t.layer
      &&f.fillMode===0&&Math.abs(f.widthMil-.2)<1e-7&&samePath(f.polygon,t.path));
    if(hits.length!==1)return false;used.add(hits[0].id);return true;
  });
  const unique=all.every(f=>typeof f.id==='string'&&f.id)&&new Set(all.map(f=>f.id)).size===all.length;
  const ok=after.readIntegrity?.complete!==false && unique && preservedBound && physicalHash(a)===physicalHash(b) && matched && fills.length===plan.tears.length
    && (after.pours||[]).every(p=>p.fillCount>0);
  return {ok,message:ok?null:'泪滴实际形状、保护对象或地铜重建读回不符',affectedNets:[...new Set(plan.tears.map(t=>t.net))],
    diff:{planHash:plan.planHash,createdFillIds:fills.map(f=>f.id),representation:'solid-FILL-equivalent-teardrops'}};
}

export function verifyFinishNative(taskId,board,constraints) {
  try {
    const {file,raw}=readBoundNative(taskId,board);
    const clearanceOptions=finishClearanceOptions(constraints);
    const report=verifyRequiredPcbQuality(raw,circuitFor(raw,constraints),{requireCold:false,teardropOptions:clearanceOptions});
    const check=report.checks.find(x=>x.rule==='TEARDROP_GEOMETRY');
    return {...check,status:check?.status??'NOT_VERIFIED',nativeSha256:sha256(fs.readFileSync(file)),
      nativeFills:raw.solidFills.length,clearanceOptions,representation:'solid-FILL-equivalent-teardrops',scope:'independent-native-copper-geometry-with-project-clearance'};
  } catch(e) {return {status:'NOT_VERIFIED',reason:e.message};}
}
