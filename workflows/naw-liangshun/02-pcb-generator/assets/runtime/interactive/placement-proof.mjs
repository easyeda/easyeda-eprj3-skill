import { physicalHash } from './task.mjs';
import { COORD_SOURCES, sha256, stableStringify } from './protocol.mjs';
import { moveApiPads, moveNativePads, sameComponentAngle } from '../workflow/lib/placement-geometry.mjs';
import {bindFootprintVias,ownedFootprintVia} from '../scripts/pcb-footprint-vias.mjs';
import {resolveDesignator} from './designator.mjs';

const equivalent=(a,b,key='')=>{
  if(['layerId','padNumber','componentId','ref','net'].includes(key))return a===b;
  if(key==='rotationDeg')return sameComponentAngle(a,b,.02);
  if(typeof a==='number'&&typeof b==='number')return Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=.02;
  if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>equivalent(v,b[i]));
  if(a&&typeof a==='object')return !!b&&typeof b==='object'
    &&stableStringify(Object.keys(a).sort())===stableStringify(Object.keys(b).sort())
    &&Object.keys(a).every(k=>equivalent(a[k],b[k],k));
  return a===b;
};
const unique=(board,target)=>{
  const matches=(board.components||[]).filter(c=>(target.ref&&c.ref===target.ref)||(target.componentId&&c.componentId===target.componentId));
  return matches.length===1&&(!target.ref||matches[0].ref===target.ref)
    &&(!target.componentId||matches[0].componentId===target.componentId)?matches[0]:null;
};

/** Persist provenance in the same commit/recovery transaction as the verified pose. */
export function markPlacementAccepted(state,action,target,board){
  if(!['move_component','place_component'].includes(action))return state;
  const actual=unique(board,target||{});
  if(!actual?.ref)throw Error('已提交单器件动作缺少唯一实际位号');
  return {...state,coordSources:{...(state.coordSources||{}),[actual.ref]:COORD_SOURCES.AGENT_CHOICE}};
}

const near=(a,b,tolerance=1e-8)=>Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<=tolerance;
const padId=p=>p.nativeMechanical?.fields?.primitiveId;
const sourceRecords=raw=>{
  if(raw?.ok!==true||raw.invalid?.length)throw Error('原生源记录未完整解析');
  const records=[],keys=new Set();
  for(const doc of raw.docs||[]){
    const meta={...doc.meta};
    // Native save refreshes timestamps and the 16-hex client token. Other header semantics stay protected.
    if(Number.isFinite(meta.updateTime))delete meta.updateTime;
    if(/^\d{13}$/.test(String(meta.version)))delete meta.version;
    if(/^[a-f0-9]{16}$/i.test(String(meta.client)))delete meta.client;
    for(const record of [{type:'DOCHEAD',id:null,body:meta},...(doc.recs||[])]){
      const key=stableStringify([doc.docType,doc.meta?.uuid,record.type,record.id]);
      if(keys.has(key))throw Error('原生源记录身份重复');
      keys.add(key);records.push({key,docType:doc.docType,docUuid:doc.meta?.uuid,type:record.type,id:record.id,body:record.body});
    }
  }
  return records.sort((a,b)=>a.key.localeCompare(b.key));
};
const sourceTarget=(raw,target)=>{
  const docs=(raw.docs||[]).filter(d=>d.docType==='PCB');
  if(docs.length!==1)throw Error('原生主PCB文档不唯一');
  const matches=docs[0].recs.filter(r=>r.type==='COMPONENT'&&(r.id===target.componentId||r.body.attrs?.Designator===target.ref));
  if(matches.length!==1||matches[0].id!==target.componentId||matches[0].body.attrs?.Designator!==target.ref)throw Error('原生目标器件身份不唯一或不符');
  const component=matches[0],pads=(raw.pads||[]).filter(p=>p.ref===target.ref);
  if(!pads.length||new Set(pads.map(p=>p.id)).size!==pads.length||pads.some(p=>!String(p.id).startsWith(component.id)))throw Error('原生物理焊盘身份不唯一或未绑定器件');
  return {docUuid:docs[0].meta.uuid,component,pads};
};
const quantized=(actual,exact)=>{
  if(near(actual,Math.round(exact*10)/10,1e-7))return true;
  // A rotated native center exactly on a half-cell can round either way in EDA.
  const scaled=exact*10,lower=Math.floor(scaled);
  return near(scaled,lower+.5,1e-8)
    &&(near(actual,lower/10,1e-7)||near(actual,(lower+1)/10,1e-7));
};
// EDA's unit conversion can choose either adjacent cell at an exact decimal tie.
// The complete source dimensions and before/after API mechanical shape stay bound.
const quantizedSize=(actual,exact)=>{
  if(near(actual,Number(exact.toFixed(1)),1e-7))return true;
  const scaled=exact*10,lower=Math.floor(scaled);
  return near(scaled,lower+.5,1e-10)
    &&(near(actual,lower/10,1e-7)||near(actual,(lower+1)/10,1e-7));
};
const shapePoints=p=>{
  if(p.polygonPoints)return p.polygonPoints;
  const a=p.ang*Math.PI/180,c=Math.cos(a),s=Math.sin(a);
  return [[-p.hw,-p.hh],[-p.hw,p.hh],[p.hw,p.hh],[p.hw,-p.hh]].map(([x,y])=>[p.rx+x*c-y*s,p.ry+x*s+y*c]);
};
const sourcePadMatches=(source,api,componentId)=>{
  if(padId(api)!==source.id||api.nativeMechanical?.fields?.parentId!==componentId
    ||String(api.padNumber)!==String(source.num)||api.net!==source.net||api.layerId!==source.layer||api.through!==source.through
    ||!quantized(api.x,source.rx)||!quantized(api.y,source.ry)||!sameComponentAngle(api.rotationDeg,source.ang,1e-6))return false;
  if(api.polygonPoints){
    const expected=shapePoints(source),unused=new Set(expected.map((_,i)=>i));
    if(api.nativePadShape?.[0]!=='POLYGON'||api.polygonPoints.length!==expected.length)return false;
    for(const p of api.polygonPoints){const i=[...unused].find(i=>near(p[0],expected[i][0],.00011)&&near(p[1],expected[i][1],.00011));if(i===undefined)return false;unused.delete(i);}
    const hw=Math.max(...api.polygonPoints.map(p=>Math.abs(p[0]-api.x))),hh=Math.max(...api.polygonPoints.map(p=>Math.abs(p[1]-api.y)));
    return near(api.hw,hw)&&near(api.hh,hh)&&near(api.w,hw*2)&&near(api.h,hh*2);
  }
  if(!['RECT','OVAL','ELLIPSE'].includes(source.shape)||api.nativePadShape?.[0]!==source.shape
    ||!quantizedSize(api.w,source.hw*2)||!quantizedSize(api.h,source.hh*2)
    ||!near(api.nativePadShape[1],api.w)||!near(api.nativePadShape[2],api.h))return false;
  const a=api.rotationDeg*Math.PI/180,c=Math.abs(Math.cos(a)),s=Math.abs(Math.sin(a));
  return near(api.hw,(c*api.w+s*api.h)/2)&&near(api.hh,(s*api.w+c*api.h)/2);
};
function bindSourcePads(source,actual){
  if(source.pads.length!==(actual.pads||[]).length||new Set(actual.pads.map(padId)).size!==actual.pads.length)throw Error('实际物理焊盘数量或身份不唯一');
  const byId=new Map(actual.pads.map(p=>[padId(p),p]));
  for(const pad of source.pads){const api=byId.get(pad.id);if(!api||!sourcePadMatches(pad,api,actual.componentId))throw Error('实际焊盘与源身份、网络、尺寸或量化姿态不符: '+pad.id);}
}

/** Bind the high-precision source before the API's 0.1mil pad quantization.
 * Re-rotating already quantized API centers compounds the error. */
export function createPlacementSourceBinding(raw,board,request){
  const target=unique(board,request.target||{});if(!target)throw Error('目标器件身份不唯一');
  const source=sourceTarget(raw,target),body=source.component.body;
  if(!near(body.x,target.x,.00011)||!near(body.y,target.y,.00011)||!sameComponentAngle(body.angle,target.rotationDeg,.00011)||body.layerId!==target.layerId)throw Error('写前原生源姿态与实际器件不符');
  bindSourcePads(source,target);
  const footprintVias=bindFootprintVias(raw,board).vias.filter(v=>ownedFootprintVia(v,target));
  for(const via of footprintVias)if(stableStringify(via)!==stableStringify(board.vias.find(v=>v.id===via.id)))throw Error('写前封装过孔归属证明缺失或已变化');
  const binding={schema:'pcb-placement-source-binding/v1',target:{ref:target.ref,componentId:target.componentId},docUuid:source.docUuid,
    beforePhysicalHash:physicalHash(board,{nativePrecision:true,canonicalAngles:true}),component:structuredClone(source.component),
    pads:structuredClone(source.pads),footprintVias:structuredClone(footprintVias),records:structuredClone(sourceRecords(raw)),
    ...(request.parameters?.designator?{designator:resolveDesignator(raw,target,request.parameters.designator)}:{})};
  return {...binding,sha256:sha256(stableStringify(binding))};
}
export function placementSourceBindingHash(binding){
  if(!binding)return null;const {sha256:recorded,...body}=binding;return recorded===sha256(stableStringify(body))?recorded:null;
}
const sameWrappedComponentBody=(before,after)=>Number.isFinite(before.angle)&&Number.isFinite(after.angle)
  &&((before.angle%360)+360)%360===((after.angle%360)+360)%360
  &&stableStringify({...before,angle:after.angle})===stableStringify(after);
function componentAngleSerialization(prior,next,expected,binding){
  if(prior.docType!=='PCB'||prior.docUuid!==binding.docUuid||prior.type!=='COMPONENT'
    ||!sameWrappedComponentBody(expected,next.body))return null;
  // Saving source can wrap an unchanged component angle by complete turns.
  return {key:prior.key,field:'angle',before:expected.angle,after:next.body.angle,
    scope:'equivalent-component-angle-serialization'};
}
function inheritedAttributeIndex(prior,next,expected,binding,byKey,movedParent){
  if(prior.docType!=='PCB'||prior.docUuid!==binding.docUuid||prior.type!=='ATTR'
    ||prior.body.zIndex!==-1||!Number.isSafeInteger(next.body.zIndex)||next.body.zIndex<=0
    ||!['Footprint','Designator'].includes(prior.body.key))return null;
  const own=prior.body.parentId===binding.target.componentId;
  const parentKey=stableStringify(['PCB',binding.docUuid,'COMPONENT',prior.body.parentId]);
  const parent=binding.records.find(r=>r.key===parentKey),afterParent=byKey.get(parentKey);
  if(!parent||!afterParent||own&&(!movedParent||movedParent.layerId!==1
    ||parent.body.layerId!==1||stableStringify(parent.body)!==stableStringify(binding.component.body))
    ||![1,2].includes(parent.body.layerId)||prior.body.layerId!==(parent.body.layerId===1?3:4)
    ||parent.body.footprintPrimitives!==true
    ||parent.body.attrs?.[prior.body.key]!==prior.body.value
    ||typeof prior.id!=='string'||!prior.id.startsWith(parent.id))return null;
  const expectedParent=own?{...parent.body,...movedParent}:parent.body;
  if(stableStringify(expectedParent)!==stableStringify(afterParent.body)
    &&!sameWrappedComponentBody(expectedParent,afterParent.body))return null;
  const localId=prior.id.slice(parent.id.length),footprint=parent.body.attrs?.Footprint;
  if(!localId||typeof footprint!=='string'||!footprint)return null;
  const localKey=stableStringify(['FOOTPRINT',footprint,'ATTR',localId]);
  const local=binding.records.find(r=>r.key===localKey),afterLocal=byKey.get(localKey);
  const sameKey=r=>r.type==='ATTR'&&r.body.key===prior.body.key;
  if(binding.records.filter(r=>sameKey(r)&&r.docType==='PCB'&&r.docUuid===binding.docUuid&&r.body.parentId===parent.id).length!==1
    ||binding.records.filter(r=>sameKey(r)&&r.docType==='FOOTPRINT'&&r.docUuid===footprint).length!==1)return null;
  // An unchanged bottom instance mirrors the template's top legend onto layer 4.
  // Only its exact template index may materialize, not other attribute edits.
  if(!local||!afterLocal||stableStringify(local.body)!==stableStringify(afterLocal.body)
    ||local.body.parentId!==''||local.body.key!==prior.body.key||local.body.layerId!==3
    ||local.body.zIndex!==next.body.zIndex
    ||stableStringify({...expected,zIndex:next.body.zIndex})!==stableStringify(next.body))return null;
  return {key:prior.key,field:'zIndex',before:-1,after:next.body.zIndex,parentKey,footprintAttributeKey:localKey,
    scope:own?'moved-top-component-embedded-attribute-index-materialization'
      :parent.body.layerId===2?'unchanged-bottom-component-embedded-attribute-index-materialization'
        :'unchanged-top-component-embedded-attribute-index-materialization'};
}
function sourceMoveProof(before,after,request,binding,raw){
  if(binding?.schema!=='pcb-placement-source-binding/v1'||!placementSourceBindingHash(binding)
    ||binding.beforePhysicalHash!==physicalHash(before,{nativePrecision:true,canonicalAngles:true}))throw Error('写前源绑定缺失、过期或哈希不符');
  const old=unique(before,binding.target),actual=unique(after,binding.target);
  if(!old||!actual||unique(before,request.target||{})!==old)throw Error('请求与源目标身份不符');
  const p=request.parameters||{},pose={x:p.x,y:p.y,rotation:p.rotationDeg??old.rotationDeg,layer:p.layerId??old.layerId};
  const source=sourceTarget(raw,binding.target),body=source.component.body,original=binding.component.body;
  if(source.docUuid!==binding.docUuid||!near(body.x,pose.x,.00011)||!near(body.y,pose.y,.00011)
    ||!sameComponentAngle(body.angle,pose.rotation,.00011)||body.layerId!==pose.layer)throw Error('写后原生源姿态与请求不符');
  if(!near(body.x,actual.x,.00011)||!near(body.y,actual.y,.00011)||!sameComponentAngle(body.angle,actual.rotationDeg,.00011)||body.layerId!==actual.layerId)throw Error('写后原生源姿态与API器件不符');
  const records=sourceRecords(raw);
  if(records.length!==binding.records.length)throw Error('单器件动作改变了原生源记录集合');
  const byKey=new Map(records.map(r=>[r.key,r])),dx=body.x-original.x,dy=body.y-original.y,sourceSerializationChanges=[];
  // Explicit text edits retain their separate strict style and bounding-box proof.
  const movedParent=p.designator?null:{x:body.x,y:body.y,angle:body.angle,layerId:body.layerId};
  const fromLegend=original.layerId===1?3:4,toLegend=body.layerId===1?3:4;
  for(const prior of binding.records){
    const next=byKey.get(prior.key);if(!next)throw Error('原生源记录身份已变化');
    let expected=prior.body;
    if(prior.docUuid===binding.docUuid&&prior.type==='COMPONENT'&&prior.id===old.componentId)expected={...expected,x:body.x,y:body.y,angle:body.angle,layerId:body.layerId};
    else if(prior.docUuid===binding.docUuid&&prior.type==='ATTR'&&prior.body.parentId===old.componentId){
      const d=p.designator,explicit=d&&prior.id===d.attributeId;
      if(explicit&&(!binding.designator||binding.designator.id!==prior.id||binding.designator.sha256!==d.expectedAttributeSha256
        ||stableStringify(binding.designator.body)!==stableStringify(prior.body)))throw Error('Designator complete source binding differs');
      if(prior.body.x!=null&&prior.body.y!=null){
        if(!near(next.body.x,explicit?d.x:prior.body.x+dx,.00011)||!near(next.body.y,explicit?d.y:prior.body.y+dy,.00011))throw Error('器件属性位置与请求位移不符');
        expected={...expected,x:next.body.x,y:next.body.y};
      }
      if(fromLegend!==toLegend&&prior.body.layerId===fromLegend){
        const angle=sameComponentAngle(prior.body.angle,fromLegend===3?0:180,.000001)?toLegend===3?0:180:prior.body.angle;
        expected={...expected,layerId:toLegend,...(angle!==undefined?{angle}:{})};
      }
    }
    if(stableStringify(expected)!==stableStringify(next.body)){
      const materialized=componentAngleSerialization(prior,next,expected,binding)
        ||inheritedAttributeIndex(prior,next,expected,binding,byKey,movedParent);
      if(!materialized)throw Error('单器件动作改变了保护原生源记录: '+prior.key);
      sourceSerializationChanges.push(materialized);
    }
  }
  const predicted=moveNativePads(binding.pads,original,pose),byId=new Map(source.pads.map(p=>[p.id,p]));
  for(const pad of predicted){const got=byId.get(pad.id);if(!got||!near(pad.rx,got.rx,.0002)||!near(pad.ry,got.ry,.0002)
    ||!sameComponentAngle(pad.ang,got.ang,.00011)||pad.layer!==got.layer||pad.net!==got.net
    ||(!pad.polygonPoints&&(pad.hw!==got.hw||pad.hh!==got.hh))
    ||(pad.polygonPoints&&(!got.polygonPoints||pad.polygonPoints.length!==got.polygonPoints.length
      ||pad.polygonPoints.some((p,i)=>!near(p[0],got.polygonPoints[i][0],.0002)||!near(p[1],got.polygonPoints[i][1],.0002)))))throw Error('写后原生焊盘与写前源重建不符');}
  bindSourcePads({pads:binding.pads},old);bindSourcePads(source,actual);
  const children=bindFootprintVias(raw,after).vias.filter(v=>ownedFootprintVia(v,actual)),previous=binding.footprintVias||[];
  if(children.length!==previous.length)throw Error('封装过孔集合已变化');
  for(const via of children){
    const prior=previous.find(v=>v.id===via.id),got=after.vias.find(v=>v.id===via.id);
    if(!prior||stableStringify(via)!==stableStringify(got)
      ||stableStringify({...prior,x:via.x,y:via.y})!==stableStringify(via))throw Error('封装过孔身份、网络或非位置字段已变化');
  }
  const actualById=new Map(actual.pads.map(p=>[padId(p),p])),sourceSurfaceDrillArtifacts=[];
  for(const pad of old.pads){
    const got=actualById.get(padId(pad)),omitGeometry=p=>Object.fromEntries(Object.entries(p).filter(([k])=>!['x','y','w','h','hw','hh','rotationDeg','layerId','polygonPoints','nativePadShape','nativeMechanical','nativeMechanicalRaw'].includes(k)));
    if(stableStringify(omitGeometry(pad))!==stableStringify(omitGeometry(got)))throw Error('目标焊盘非姿态字段已变化');
    const flip=old.layerId!==actual.layerId;
    const mirror=mechanical=>{
      if(!mechanical)return mechanical;const result=structuredClone(mechanical),fields=result.fields||result;
      if(flip&&Number.isFinite(fields.holeOffsetY))fields.holeOffsetY=-fields.holeOffsetY;
      if(flip&&Number.isFinite(fields.holeRotation))fields.holeRotation=-fields.holeRotation;
      return result;
    };
    const strict=(a,b,key='')=>{
      if(key==='holeRotation')return Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(Math.atan2(Math.sin(2*(a-b)),Math.cos(2*(a-b))))<1e-8;
      if(typeof a==='number'&&typeof b==='number')return near(a,b,1e-9);
      if(Array.isArray(a))return Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>strict(v,b[i]));
      if(a&&typeof a==='object')return !!b&&typeof b==='object'&&stableStringify(Object.keys(a).sort())===stableStringify(Object.keys(b).sort())&&Object.keys(a).every(k=>strict(a[k],b[k],k));
      return a===b;
    };
    const localId=String(padId(pad)).slice(old.componentId.length);
    const localRecords=binding.records.filter(r=>r.docType==='FOOTPRINT'&&r.docUuid===original.attrs?.Footprint&&r.type==='PAD'&&r.id===localId);
    const noSourceDrill=old.layerId===actual.layerId&&[1,2].includes(pad.layerId)&&pad.layerId===got.layerId
      &&pad.through===false&&got.through===false&&pad.hole===null&&got.hole===null
      &&pad.polygonPoints&&got.polygonPoints&&localRecords.length===1
      &&localRecords[0].body.hole===null&&[1,2].includes(localRecords[0].body.layerId)
      &&localRecords[0].body.defaultPad?.padType==='POLYGON'
      &&!binding.records.some(r=>r.docType==='PCB'&&r.type==='PAD'&&r.id===padId(pad));
    const mechanicalMatches=(previous,next)=>{
      if(strict(previous,next))return true;
      if(!noSourceDrill||!previous||!next)return false;
      const a=previous.fields||previous,b=next.fields||next,h=a.hole,k=b.hole;
      // EDA derives a tiny unused drill for surface polygons from rounded world
      // geometry. Only this coordinate jitter is allowed; the null source hole
      // and all actual pad vertices/other fields remain independently protected.
      if(!Array.isArray(h)||!Array.isArray(k)||h.length!==3||k.length!==3||h[0]!=='ROUND'||k[0]!=='ROUND'
        ||![h[1],h[2],k[1],k[2]].every(v=>Number.isFinite(v)&&v>0)
        ||!near(h[1],h[2],1e-9)||!near(k[1],k[2],1e-9)||!near(h[1],k[1],.0002))return false;
      const normalized=structuredClone(previous);(normalized.fields||normalized).hole=structuredClone(k);
      return strict(normalized,next);
    };
    const priorMechanical=mirror(pad.nativeMechanical),priorRaw=mirror(pad.nativeMechanicalRaw);
    if(!mechanicalMatches(priorMechanical,got.nativeMechanical)||!mechanicalMatches(priorRaw,got.nativeMechanicalRaw))throw Error('目标焊盘原生机械字段与受控变换不符');
    if(!strict(priorMechanical,got.nativeMechanical)||!strict(priorRaw,got.nativeMechanicalRaw))sourceSurfaceDrillArtifacts.push({padId:padId(pad),
      before:priorMechanical?.fields?.hole,after:got.nativeMechanical?.fields?.hole,scope:'source-null-drill-surface-polygon-api-jitter',toleranceMil:.0002});
    if(!pad.polygonPoints&&!strict(pad.nativePadShape,got.nativePadShape))throw Error('目标焊盘原生形状字段已变化');
  }
  return {sourceBindingSha256:binding.sha256,padCoordinates:'native-source-then-0.1mil-quantization',
    footprintViaIds:children.map(v=>v.id),protectedSourceRecordsUnchanged:sourceSerializationChanges.length===0,sourceSerializationChanges,
    ...(sourceSurfaceDrillArtifacts.length?{sourceSurfaceDrillArtifacts}:{})};
}

/** Accept one complete pose change only; protect every other observed object. */
export function verifyComponentMove(before,after,request,{sourceBinding,sourceAfter}={}){
  const old=unique(before,request.target||{}),actual=unique(after,request.target||{}),p=request.parameters||{};
  const failed=message=>({ok:false,reconcile:true,message});
  if(p.designator&&(!sourceBinding||!sourceAfter))return failed('Explicit Designator requires both complete source images');
  if(!old||!actual||!old.componentId||old.componentId!==actual.componentId)return failed('目标器件身份不唯一或已变化，须对账');
  if(after.readIntegrity?.complete===false)return failed('写后几何读取不完整，须对账');
  const pose={x:p.x,y:p.y,rotationDeg:p.rotationDeg??old.rotationDeg,layerId:p.layerId??old.layerId};
  if(!Number.isFinite(pose.x)||!Number.isFinite(pose.y)||!Number.isFinite(pose.rotationDeg)||![1,2].includes(pose.layerId))return failed('缺少完整目标姿态');
  const expected={...old,...pose,pads:moveApiPads(old,pose)};
  const {pads:expectedPads,...expectedMeta}=expected,{pads:actualPads,...actualMeta}=actual;
  if(!equivalent(expectedMeta,actualMeta))return failed('读回器件姿态或身份字段与预期不符，须对账');
  let sourceProof=null;
  if(sourceBinding||sourceAfter){try{sourceProof=sourceMoveProof(before,after,request,sourceBinding,sourceAfter);}catch(e){return failed(String(e.message||e));}}
  const unused=new Set((actualPads||[]).map((_,i)=>i));
  const padsMatch=sourceProof||expectedPads.length===(actualPads||[]).length&&expectedPads.every(pad=>{
    const i=[...unused].find(i=>equivalent(pad,actualPads[i]));
    if(i===undefined)return false;unused.delete(i);return true;
  });
  if(!padsMatch)return failed('读回目标焊盘的身份、网络、姿态或尺寸与预期不符，须对账');
  const protectedAfter={...after,components:(after.components||[]).map(c=>c===actual?old:c)};
  if(sourceProof?.footprintViaIds.length)protectedAfter.vias=(after.vias||[]).map(v=>sourceProof.footprintViaIds.includes(v.id)?before.vias.find(x=>x.id===v.id):v);
  if(physicalHash(before,{nativePrecision:true,canonicalAngles:true})!==physicalHash(protectedAfter,{nativePrecision:true,canonicalAngles:true}))return failed('单器件移动改变了其他保护对象，须对账');
  return {ok:true,reconcile:false,affectedNets:[...new Set(expectedPads.map(p=>p.net).filter(Boolean))],diff:{ref:old.ref,
    position:{before:{x:old.x,y:old.y},requested:{x:p.x,y:p.y},after:{x:actual.x,y:actual.y}},
    rotation:{before:old.rotationDeg,requested:pose.rotationDeg,after:actual.rotationDeg,ok:true},
    layer:{before:old.layerId,requested:pose.layerId,after:actual.layerId,ok:true},padIdentityVerified:true,protectedObjectsUnchanged:true,...(sourceProof?{sourceProof}:{})}};
}
