/** A repair branch may retain a reviewed layout only after independent native geometry comparison. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,stableStringify,sha256} from './protocol.mjs';
import {layoutFingerprint,reviewFilesCurrent,reviewLayoutCurrent,initialWorkflow} from './stages.mjs';
import {projectPlan} from '../workflow/lib/project-plan.mjs';
import {nativeFootprintFor} from '../workflow/lib/native-mechanical-geometry.mjs';
import {buildRequiredPcbPolicy,bindRequiredNetRoles} from '../scripts/pcb-required-quality.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {boardThicknessDeclaration,verifyBoardThickness,verifyBoardThicknessReceipt} from '../workflow/lib/board-thickness.mjs';
import {carryDiagnosticRepairLayout} from './diagnostic-repair-branch.mjs';
import {validLocalRepairLimits} from './local-limits.mjs';
const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
/** 只影响布线阶段、不影响器件位置与焊盘的参数；分支增加它们不需要重新审阅布局（原生布局仍逐项比对） */
const ROUTING_ONLY_KEYS=['localRepair','groundPour','finishing','planeLayers'];

/** Project electrical, connector and nominal-thickness declarations require a new pure-layout review. */
export function projectBranchConstraints(constraints,extra,sourceCircuit,{options={},layers}={}){
  if(['from-layout','adopt-reviewed-layout','carry-layout','routing-params','repair-limits'].some(key=>options[key]!==undefined))
    fail('project-params cannot carry/adopt a review or combine with other branch parameter modes');
  const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
  const allowed=['netRoles','powerNets','differentialPairs','connectors','boardThickness'];
  if(!object(extra)||!Object.keys(extra).length||Object.keys(extra).some(key=>!allowed.includes(key)))
    fail('project-params accepts only netRoles/powerNets/differentialPairs/connectors/boardThickness');
  if(!Array.isArray(sourceCircuit?.components)||!sourceCircuit.components.length||!Array.isArray(sourceCircuit.nets))
    fail('project-params requires the bound source component and net contract');
  const result=structuredClone(constraints),pcb=result.pcb||result;
  if(Object.hasOwn(extra,'boardThickness')){
    try { boardThicknessDeclaration(extra); } catch(error) { fail(error.message); }
    if(Object.hasOwn(pcb,'boardThickness')&&stableStringify(pcb.boardThickness)!==stableStringify(extra.boardThickness))
      fail('Cannot replace or remove an existing boardThickness declaration');
    pcb.boardThickness=structuredClone(extra.boardThickness);
  }
  const priorRequired=buildRequiredPcbPolicy({...sourceCircuit,pcb});
  const retain=(old,item,additions,label)=>{
    if(Object.entries(old).some(([key,value])=>!Object.hasOwn(item,key)||stableStringify(item[key])!==stableStringify(value))
      ||Object.keys(item).some(key=>!Object.hasOwn(old,key)&&!additions.includes(key)))
      fail('Cannot replace or remove an existing '+label);
  };
  const widthFloor=(width,nets,label)=>{
    if(width===undefined)return;
    if(!priorRequired.ok||nets.some(net=>!Number.isFinite(priorRequired.routeWidths[net])||width<priorRequired.routeWidths[net]))
      fail('Cannot weaken the existing required routing width: '+label);
  };
  if(extra.netRoles!==undefined){
    if(!object(extra.netRoles)||!Object.keys(extra.netRoles).length)fail('netRoles requires explicit network roles');
    for(const [name,role] of Object.entries(extra.netRoles)){
      if(!['ground','power','clock','signal'].includes(role))fail('Unknown network role: '+name);
      if(pcb.netRoles?.[name]!==undefined&&pcb.netRoles[name]!==role)fail('Cannot replace an existing explicit network role: '+name);
    }
    pcb.netRoles={...(pcb.netRoles||{}),...structuredClone(extra.netRoles)};
  }
  if(extra.powerNets!==undefined){
    if(!Array.isArray(extra.powerNets)||!extra.powerNets.length)fail('powerNets requires explicit networks');
    const names=new Set(),prior=pcb.powerNets||[];
    if(!Array.isArray(prior))fail('Existing powerNets is invalid');
    const merged=structuredClone(prior);
    for(const item of extra.powerNets){
      const name=typeof item==='string'?item:item?.name;
      if(typeof name!=='string'||!name||names.has(name)||typeof item!=='string'&&(!object(item)
        ||Object.keys(item).some(key=>!['name','widthMil','currentA'].includes(key))))fail('Power declaration identity or fields are invalid');
      for(const key of ['widthMil','currentA'])if(object(item)&&Object.hasOwn(item,key)
        &&(!Number.isFinite(item[key])||item[key]<=0))fail('Power declaration requires a positive finite '+key+': '+name);
      if(object(item)&&Object.hasOwn(item,'currentA')&&!Object.hasOwn(item,'widthMil'))
        fail('Power declarations with currentA require an explicit widthMil: '+name);
      names.add(name);
      const old=prior.filter(row=>(typeof row==='string'?row:row?.name)===name);
      if(old.length>1)fail('Cannot replace an existing explicit power declaration: '+name);
      if(old.length){
        const previous=typeof old[0]==='string'?{name:old[0]}:old[0],candidate=typeof item==='string'?{name:item}:item;
        retain(previous,candidate,['widthMil','currentA'],'explicit power declaration: '+name);
        if(!Object.hasOwn(previous,'widthMil'))widthFloor(candidate.widthMil,[name],name);
        merged[prior.indexOf(old[0])]=structuredClone(item);
      }else{
        widthFloor(object(item)?item.widthMil:undefined,[name],name);
        merged.push(structuredClone(item));
      }
    }
    pcb.powerNets=merged;
  }
  if(extra.differentialPairs!==undefined){
    if(!Array.isArray(extra.differentialPairs)||!extra.differentialPairs.length)fail('differentialPairs requires explicit pairs');
    const prior=pcb.differentialPairs||[],merged=structuredClone(prior),names=new Set();
    if(!Array.isArray(prior)||pcb.differentialNets!==undefined)fail('Existing differential declarations must use differentialPairs');
    for(const pair of extra.differentialPairs){
      if(!object(pair)||Object.keys(pair).some(key=>!['name','positive','negative','positivePath','negativePath','widthMil','gapMil','impedanceOhm','maxSkewMil'].includes(key))
        ||typeof pair.name!=='string'||!pair.name||names.has(pair.name)||typeof pair.positive!=='string'||typeof pair.negative!=='string')
        fail('Differential pair identity or fields are invalid');
      for(const key of ['widthMil','gapMil','impedanceOhm','maxSkewMil'])if(Object.hasOwn(pair,key)
        &&(!Number.isFinite(pair[key])||(key==='maxSkewMil'?pair[key]<0:pair[key]<=0)))
        fail('Differential declaration requires a finite '+key+' within its allowed range: '+pair.name);
      names.add(pair.name);
      for(const [field,net] of [['positivePath',pair.positive],['negativePath',pair.negative]])if(pair[field]!==undefined){
        const ends=pair[field],pins=sourceCircuit.nets.find(row=>row.name===net)?.pins||[];
        if(!object(ends)||Object.keys(ends).sort().join(',')!=='source,target'||typeof ends.source!=='string'||typeof ends.target!=='string'
          ||ends.source===ends.target||!pins.includes(ends.source)||!pins.includes(ends.target))fail('Differential path must bind actual distinct source pins: '+field);
      }
      const old=prior.filter(row=>row?.name===pair.name);
      if(old.length>1)fail('Cannot replace an existing differential declaration: '+pair.name);
      if(old.length){
        retain(old[0],pair,['widthMil','gapMil','impedanceOhm','maxSkewMil'],'differential declaration: '+pair.name);
        if(!Object.hasOwn(old[0],'widthMil'))widthFloor(pair.widthMil,[old[0].positive,old[0].negative],pair.name);
        merged[prior.indexOf(old[0])]=structuredClone(pair);
      }else{
        widthFloor(pair.widthMil,[pair.positive,pair.negative],pair.name);
        merged.push(structuredClone(pair));
      }
    }
    pcb.differentialPairs=merged;
  }
  if(extra.connectors!==undefined){
    if(!Array.isArray(extra.connectors)||!extra.connectors.length)fail('connectors requires explicit source-bound declarations');
    const base={...structuredClone(sourceCircuit),pcb:{...structuredClone(pcb),...(layers===undefined?{}:{layers})}};
    const prior=projectPlan(base).connectors,refs=new Set(),merged=structuredClone(prior);
    if(new Set(prior.map(item=>item?.ref)).size!==prior.length)fail('Existing connector identities are duplicated');
    for(const item of extra.connectors){
      if(!object(item)||Object.keys(item).some(key=>!['ref','edge','rotation','matingAxis','matingDirection','orientationEvidence','expectedFootprint','signalPads'].includes(key))
        ||typeof item.ref!=='string'||!item.ref||refs.has(item.ref))fail('Connector declaration identity or fields are invalid');
      refs.add(item.ref);
      const source=sourceCircuit.components.filter(component=>component.ref===item.ref);
      if(source.length!==1||typeof item.expectedFootprint!=='string'||!item.expectedFootprint
        ||item.expectedFootprint!==source[0].footprintUuid)fail('Connector declaration must bind the unique source footprint: '+item.ref);
      if(typeof item.orientationEvidence!=='string'||!item.orientationEvidence.trim())fail('Connector declaration requires orientation evidence: '+item.ref);
      if(item.matingAxis==='z'&&item.matingDirection!==undefined)fail('Z-axis connector cannot declare an in-plane mating direction: '+item.ref);
      const index=prior.findIndex(row=>row.ref===item.ref),old=prior[index];
      if(old&&old.inferred!==true&&stableStringify(old)!==stableStringify(item))fail('Cannot replace an existing explicit connector declaration: '+item.ref);
      if(index<0)merged.push(structuredClone(item));else merged[index]=structuredClone(item);
    }
    // Materialize every inferred interface so refining one cannot drop the others.
    pcb.connectors=merged;
  }
  const circuit={...structuredClone(sourceCircuit),pcb:{...structuredClone(pcb),...(layers===undefined?{}:{layers})}},plan=projectPlan(circuit),required=buildRequiredPcbPolicy(circuit);
  if(!plan.ok||!required.ok)fail('Invalid project parameters: '+[...plan.errors,...required.errors].join('; '));
  return {constraints:result,circuit,plan,required,parameters:structuredClone(extra)};
}

/** Bind the declarations to an unchanged, complete native layout before copying. */
export function verifyProjectBranchLayout(state,board,raw,prepared){
  if(!state||state.status==='RECOVERY_REQUIRED'||!board||board.readIntegrity?.complete!==true
    ||['lines','vias','pours','solidFills'].some(key=>!Array.isArray(board[key])||board[key].length)
    ||!raw?.ok||raw.invalid?.length||raw.unsupportedCopper?.length||raw.tears?.length
    ||['lines','vias','pours','solidFills'].some(key=>!Array.isArray(raw[key])||raw[key].length))
    fail('project-params requires settled complete native readback without copper');
  if(geometryHash(board)!==state.geometryHash||!nativeMatchesBoard(raw,board))fail('Project branch layout differs from the registered native board');
  const thickness=verifyBoardThickness(prepared.circuit.pcb,{...raw,nativeStackup:board.nativeStackup});
  if(!thickness.ok)fail('Project branch nominal board thickness is not verified: '+thickness.checks.map(check=>check.reason).join('; '));
  const docs=raw.docs.filter(doc=>doc.docType==='PCB');
  if(docs.length!==1||docs[0].recs.some(row=>row.type==='DELETE_DOC'&&row.body?.isDelete))fail('Project branch PCB identity is not unique');
  const rows=docs[0].recs.filter(row=>row.type==='COMPONENT'),circuit=prepared.circuit;
  if(rows.length!==circuit.components.length||board.components.length!==rows.length
    ||new Set(rows.map(row=>row.id)).size!==rows.length||new Set(rows.map(row=>row.body.attrs?.Designator)).size!==rows.length)
    fail('Project branch component identities are incomplete or duplicated');
  for(const component of circuit.components){
    const matches=rows.filter(row=>row.body.attrs?.Designator===component.ref),row=matches[0];
    const actual=board.components.filter(item=>item.ref===component.ref);
    if(matches.length!==1||actual.length!==1||actual[0].componentId!==row.id
      ||component.uniqueId!==undefined&&row.body.attrs['Unique ID']!==component.uniqueId
      ||component.deviceUuid!==undefined&&row.body.attrs.Device!==component.deviceUuid)
      fail('Project branch source component/device/footprint identity differs: '+component.ref);
    const devices=raw.docs.filter(doc=>doc.docType==='DEVICE'&&doc.meta?.uuid===row.body.attrs.Device);
    if(devices.length!==1||devices[0].recs.filter(record=>record.type==='META').length!==1)
      fail('Project branch requires a unique native device definition: '+component.ref);
    const {uuid,footprint}=nativeFootprintFor(raw,row);
    if(!footprint||component.footprintUuid!==undefined&&uuid!==component.footprintUuid)
      fail('Project branch source footprint definition differs or is not unique: '+component.ref);
    const a=actual[0],b=row.body,delta=Math.abs(Math.atan2(Math.sin((a.rotationDeg-(b.angle??0))*Math.PI/180),Math.cos((a.rotationDeg-(b.angle??0))*Math.PI/180)));
    if(![a.x,a.y,a.rotationDeg,b.x,b.y,b.angle??0].every(Number.isFinite)||Math.abs(a.x-b.x)>.00011||Math.abs(a.y-b.y)>.00011
      ||delta>1e-6||a.layerId!==b.layerId)fail('Project branch native component pose differs: '+component.ref);
  }
  for(const connector of prepared.parameters.connectors||[]){
    const pads=new Set(raw.pads.filter(pad=>pad.ref===connector.ref).map(pad=>String(pad.num)));
    if(!pads.size||connector.signalPads?.some(number=>!pads.has(number)))
      fail('Connector declaration must bind actual native terminal pads: '+connector.ref);
  }
  const bound=bindRequiredNetRoles(raw,circuit),plan=projectPlan(circuit,{geometry:raw});
  if(!bound.ok||!plan.ok||plan.layerPlan.selected!==board.copperLayers)fail('Project parameters cannot bind source nets or the current native copper layers');
  return {schema:'pcb-project-parameter-branch/v1',status:'LAYOUT_REVIEW_REQUIRED',parameters:prepared.parameters,
    sourceContractSha256:sha256(stableStringify({components:circuit.components,nets:circuit.nets})),
    constraintsSha256:sha256(stableStringify(prepared.constraints)),geometryHash:geometryHash(board),
    physicalHash:physicalHash(board,{nativePrecision:true}),projectPlan:plan,required:bound.contract,
    coordSources:structuredClone(state.coordSources||{}),sourceRevision:state.revision,
    ...(thickness.configured?{boardThickness:thickness}:{}),
    scope:'Electrical, connector orientation and native nominal-thickness declarations only; component poses, source identity and physical rules remain unchanged. New layout review and routing approval are required.'};
}

export function projectBranchWorkflow(state){
  return {...initialWorkflow(),...(state.workflow?.currentReview?{lastInvalidatedReview:state.workflow.currentReview.reviewId}:{}),
    invalidatedBy:'project-parameters-branch'};
}

/** Opening may leave a recorded writer even when the ready check fails. */
export async function inspectProjectBranchSource({open,save,inspect,close}){
  let proof,error;
  try{
    const opened=await open();
    if(!opened?.ok)fail('Cannot open the current project for a project-parameter branch');
    const saved=await save();
    if(!saved?.ok)fail('Cannot save the current project before a project-parameter branch');
    proof=await inspect();
  }catch(caught){error=caught;}
  let closed;
  try{closed=await close();}
  catch(caught){throw new ProtocolError('RECOVERY_REQUIRED','Project branch writer closure threw; copying is prohibited',
    {originalError:error?String(error.message||error):null,closeError:String(caught.message||caught)});}
  if(!closed?.ok)throw new ProtocolError('RECOVERY_REQUIRED','Project branch writer closure is unconfirmed; copying is prohibited',
    {originalError:error?String(error.message||error):null,closed});
  if(error)throw error;
  return {...proof,writerClose:closed};
}

/** Append explicit pad-local necks; preserve every existing width and exception. */
function appendPowerNecks(pcb,list){
  if(!Array.isArray(list)||!list.length||list.length>64)fail('powerNeckExceptions 需要 1..64 个明确网络声明');
  const seen=new Set();
  for(const item of list){
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).some(k=>!['net','exceptions'].includes(k))
      ||typeof item.net!=='string'||!item.net||seen.has(item.net))fail('powerNeckExceptions 网络身份不唯一或字段不完整');
    seen.add(item.net);
    const matches=(pcb.powerNets||[]).filter(p=>p.name===item.net);
    if(matches.length!==1||!Number.isFinite(matches[0].widthMil)||matches[0].widthMil<=0)fail('收颈必须绑定已有的唯一电源网络和主干宽度');
    if(!Array.isArray(item.exceptions)||!item.exceptions.length||item.exceptions.length>64)fail('收颈需要 1..64 个明确焊盘范围');
    const power=matches[0],keys=new Set((power.neckExceptions||[]).map(e=>e.pad+':'+e.layer));
    for(const e of item.exceptions){
      if(!e||typeof e!=='object'||Array.isArray(e)||Object.keys(e).sort().join(',')!=='layer,maxDistanceMil,maxLengthMil,minWidthMil,pad,reason'
        ||typeof e.pad!=='string'||e.pad.lastIndexOf('.')<=0||e.pad.endsWith('.')
        ||![1,2,15,16].includes(e.layer)||pcb.layers===2&&![1,2].includes(e.layer)
        ||![e.minWidthMil,e.maxDistanceMil,e.maxLengthMil].every(v=>Number.isFinite(v)&&v>0)
        ||e.minWidthMil>=power.widthMil||typeof e.reason!=='string'||!e.reason.trim())fail('收颈必须声明焊盘、实际层、较小正线宽、有限距离与累计长度以及依据');
      const key=e.pad+':'+e.layer;if(keys.has(key))fail('收颈焊盘与层重复；不能替换已有范围');keys.add(key);
    }
    power.neckExceptions=[...(power.neckExceptions||[]),...structuredClone(item.exceptions)];
  }
}
/** 分支新增布线阶段参数；局部收颈不改变既有主干宽度或布局几何。 */
export function routingBranchConstraints(constraints,extra,sourceCircuit) {
  if(!extra||typeof extra!=='object'||Array.isArray(extra)||!Object.keys(extra).length
    ||Object.keys(extra).some(k=>!['groundPour','groundAccess','gndByPour','groundNets','finishing','planeLayers','clearanceMil','powerNeckExceptions'].includes(k)))fail('布线分支参数只接受既有布线字段或明确的单地网铺铜声明');
  const obj=v=>v&&typeof v==='object'&&!Array.isArray(v);
  if(extra.groundPour!==undefined&&!obj(extra.groundPour))fail('groundPour 必须是对象');
  if(extra.finishing!==undefined&&!obj(extra.finishing))fail('finishing 必须是对象');
  if(extra.planeLayers!==undefined&&(!Array.isArray(extra.planeLayers)||!extra.planeLayers.length
    ||extra.planeLayers.some(n=>![1,2,15,16].includes(n))))fail('planeLayers 必须是 1/2/15/16 组成的非空数组');
  const result=structuredClone(constraints),pcb=result.pcb||result;
  if(extra.clearanceMil!==undefined&&(!Number.isFinite(extra.clearanceMil)||extra.clearanceMil<(pcb.clearanceMil||6)))
    fail('布线分支不得降低原铜箔净空');
  if(['groundAccess','groundNets','gndByPour'].some(k=>Object.hasOwn(extra,k))){
    const prior=buildRequiredPcbPolicy({...sourceCircuit,pcb});
    if(!extra.groundPour||!prior.ok||prior.ground.mode!=='pour-only'||prior.ground.nets.length!==1
      ||extra.groundPour.net!==prior.ground.nets[0]||extra.gndByPour!==true
      ||stableStringify(extra.groundNets)!==stableStringify(prior.ground.nets)
      ||pcb.gndByPour===false||pcb.groundNets!==undefined&&stableStringify(pcb.groundNets)!==stableStringify(extra.groundNets)
      ||Object.hasOwn(extra,'groundAccess')&&(extra.groundAccess!==false||extra.groundPour.accessVias!=='none'||!!pcb.groundAccess||!!pcb.groundPour))
      fail('布线分支须保留源契约中已有的唯一铺铜地网；不能关闭现有接入预留');
  }
  const {powerNeckExceptions,...standard}=extra;
  Object.assign(pcb,structuredClone(standard));
  if(powerNeckExceptions!==undefined)appendPowerNecks(pcb,powerNeckExceptions);
  return result;
}

export function repairBranchConstraints(constraints,limits) {
  if(!validLocalRepairLimits(limits))fail('修复分支需要明确且有限的删除/新增条数、成对过孔和区域预算');
  const result=structuredClone(constraints),pcb=result.pcb||result;
  pcb.localRepair={...limits};return result;
}
const normalized=x=>typeof x==='number'&&Number.isFinite(x)?Math.round(x*10000)/10000:Array.isArray(x)?x.map(normalized):
  x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,normalized(v)])):x;
function nativeLayout(raw){
  if(!raw?.ok||raw.invalid?.length||raw.unsupportedCopper?.length)fail('原生布局无法完整解析');
  const pcb=raw.docs.find(d=>d.docType==='PCB');if(!pcb)fail('原生布局缺主文档');
  const components=pcb.recs.filter(r=>r.type==='COMPONENT').map(r=>({ref:r.body.attrs?.Designator,x:r.body.x,y:r.body.y,
    angle:r.body.angle??0,layer:r.body.layerId,locked:r.body.isLocked??r.body.locked??false})).sort((a,b)=>a.ref.localeCompare(b.ref));
  const pads=raw.pads.map(p=>({key:p.k,net:p.net,x:p.rx??p.x,y:p.ry??p.y,hw:p.hw,hh:p.hh,angle:p.ang,layer:p.layer,
    through:p.through,shape:p.shape,polygon:p.polygonPoints,hole:p.hole})).sort((a,b)=>a.key.localeCompare(b.key));
  const outlines=pcb.recs.filter(r=>r.type==='POLY'&&r.body.layerId===11).map(r=>r.body.path);
  return normalized({components,pads,outlines,layers:raw.copperLayers});
}
export function carryReviewedLayout(state,board,currentRaw,sourceRaw,sourceReviewBoard,priorConstraints,constraints,{diagnosticContinuation}={}) {
  if(state.diagnosticRepairBranch){
    if(!diagnosticContinuation)fail('Diagnostic repair carry requires its current closed cold continuation audit');
    return carryDiagnosticRepairLayout({state,board,currentRaw,sourceRaw,sourceReviewBoard,priorConstraints,constraints,...diagnosticContinuation});
  }
  if(diagnosticContinuation)fail('Diagnostic continuation evidence cannot change a strict branch');
  const review=state.workflow?.currentReview,approved=state.workflow?.continuationApproval;
  if(!state.branchedFrom||!review||!approved?.approved||approved.reviewId!==review.reviewId||!reviewFilesCurrent(review)
    ||layoutFingerprint(sourceReviewBoard)!==review.layoutFingerprint)fail('缺少哈希完整、曾获明确确认的父布局，禁止继承确认');
  const strip=c=>{const copy=structuredClone(c),p=copy.pcb||copy;for(const k of ROUTING_ONLY_KEYS)delete p[k];
    for(const net of p.powerNets||[])delete net.neckExceptions;return copy;};
  if(stableStringify(strip(priorConstraints))!==stableStringify(strip(constraints)))fail('仅 localRepair 及布线阶段参数（groundPour/finishing/planeLayers）可在分支改变；其他约束变化需要重新布局审阅');
  const pcb=constraints.pcb||constraints;
  const receipt=verifyBoardThicknessReceipt(pcb,review.project?.project?.checks);
  const thickness=verifyBoardThickness(pcb,{...currentRaw,nativeStackup:board.nativeStackup});
  const sourceThickness=verifyBoardThickness(priorConstraints.pcb||priorConstraints,{...sourceRaw,nativeStackup:sourceReviewBoard.nativeStackup});
  if(!receipt.ok||!thickness.ok||!sourceThickness.ok)fail('当前或父布局名义板厚及其冷开证明不满足声明，不能沿用确认');
  const oldPower=(priorConstraints.pcb||priorConstraints).powerNets||[],newPower=(constraints.pcb||constraints).powerNets||[];
  const additions=[];
  for(const old of oldPower){const next=newPower.find(n=>n.name===old.name),before=old.neckExceptions||[],after=next?.neckExceptions||[];
    if(stableStringify(before)!==stableStringify(after.slice(0,before.length)))fail('不能通过布线分支删除或改写已有收颈范围');
    if(after.length>before.length)additions.push({net:old.name,exceptions:after.slice(before.length)});}
  if(additions.length)appendPowerNecks(structuredClone(priorConstraints.pcb||priorConstraints),additions);
  if(sha256(stableStringify(nativeLayout(currentRaw)))!==sha256(stableStringify(nativeLayout(sourceRaw))))
    fail('当前实际器件、封装、焊盘、网络、板框或层数与已确认布局不同，不能沿用确认');
  return {...review,layoutFingerprint:layoutFingerprint(board),bindings:state.bindings,workingProjectPath:state.bindings.projectPath,
    continuedFrom:{taskId:state.branchedFrom.taskId,reviewId:review.reviewId,layoutFingerprint:review.layoutFingerprint,
      sourceCoordinatesPath:review.coordinatesPath,nativeGeometryEqual:true,scope:'布局确认延续；现存布线仍需修复和独立验收'}};
}

/** A new isolated PCB may adopt a previously reviewed, copper-free AI layout only
 * when the live native component/pad identity is identical and the source review
 * carries explicit per-object AI provenance. Review files are hash-checked by the
 * same stage helper used for routing permission. */
/** Copy only the reviewed component poses into the new task constraints; all
 * identity/geometry validation is then performed against the new native board. */
export function adoptedLayoutConstraints(constraints,review){
  const authoring=review?.authoringMode==='ai-single-object'&&review?.authoringProvenance?.enforced===true&&!review?.authoringProvenance?.seededRefs?.length;
  const legacyReviewed=review?.adoptedLayout?.schema==='pcb-adopted-layout/v1';
  if(!authoring&&!legacyReviewed)fail('继承布局既不是单对象作者布局，也没有声明为历史已审阅布局');
  if(review?.board?.lines?.length||review?.board?.vias?.length||review?.board?.pours?.length||review?.board?.solidFills?.length)fail('继承布局审阅版含铜箔');
  const byRef=new Map((review.board.components||[]).map(c=>[String(c.ref),c]));if(byRef.size!==(review.board.components||[]).length)fail('继承布局存在重复位号');
  const result=structuredClone(constraints),pcb=result.pcb||result;
  const locked=new Set((pcb.lockedRefs||[]).map(String));
  pcb.positions={...(pcb.positions||{})};pcb.rotations={...(pcb.rotations||{})};
  for(const [ref,c] of byRef){if(locked.has(ref))continue;pcb.positions[ref]=[c.x,c.y];pcb.rotations[ref]=c.rotationDeg??0;}
  return result;
}
export function adoptedLayoutProvenance(review,operationsFile,board,constraints){
  const failMessage=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
  if(!review||review.schema!=='pcb-layout-review/v1'||!reviewLayoutCurrent(review,review.board))failMessage('采用布局审阅文件不能从自身板几何复验');
  const authoring=review.authoringMode==='ai-single-object'&&review.authoringProvenance?.enforced===true&&!review.authoringProvenance?.seededRefs?.length;
  const legacyReviewed=review.adoptedLayout?.schema==='pcb-adopted-layout/v1';
  if(!authoring&&!legacyReviewed)failMessage('采用布局既不是无算法初值的 AI 单对象作者布局，也没有声明为历史已审阅布局');
  if(!Array.isArray(review.files)||!review.files.length||!review.files.every(f=>fs.existsSync(f.path)&&sha256(fs.readFileSync(f.path))===f.sha256))failMessage('采用布局审阅文件哈希不完整');
  if(review.board.lines?.length||review.board.vias?.length||review.board.pours?.length||review.board.solidFills?.length)failMessage('采用布局审阅版必须为纯布局');
  if(board.lines?.length||board.vias?.length||board.pours?.length||board.solidFills?.length)failMessage('新任务初始化板必须为纯布局，不能继承铜箔');
  if(review.bindings?.constraintsSha256!==sha256(stableStringify(constraints)))failMessage('采用布局与当前任务约束不一致');
  if(layoutFingerprint(board)!==layoutFingerprint(review.board))failMessage('新任务原生器件/焊盘/板框几何与采用的审阅布局不一致');
  const locked=new Set((constraints.pcb?.lockedRefs||[]).map(String));
  if(legacyReviewed&&!authoring){
    /* Legacy review has no current per-object provenance. Record the inherited
       layout as adopted, never as this turn's AI placement. */
    return Object.fromEntries((board.components||[]).map(c=>[c.ref,locked.has(c.ref)?'mechanical_fixed':'adopted_reviewed_layout']));
  }
  if(typeof operationsFile!=='string'||!fs.existsSync(operationsFile))failMessage('采用布局缺少原始逐器件操作日志');
  const operations=fs.readFileSync(operationsFile,'utf8').split(/\r?\n/).filter(Boolean).map((line,i)=>{try{return JSON.parse(line);}catch{throw new ProtocolError('CONSTRAINT_VIOLATION','采用布局操作日志第 '+(i+1)+' 行损坏');}});
  const commits=operations.filter(o=>o.kind==='commit'&&['move_component','place_component'].includes(o.action)&&Number.isInteger(o.committedRevision)&&o.committedRevision<=review.revision);
  const committedRefs=new Set(commits.map(o=>o.diff?.ref).filter(Boolean));
  for(const o of commits){
    if(typeof o.evidence!=='string'||!o.evidence.trim())failMessage('采用布局的提交缺少 evidence 文件: '+(o.operationId||'unknown'));
    const evidence=path.join(path.dirname(operationsFile),'evidence',o.evidence);
    if(!fs.existsSync(evidence))failMessage('采用布局的 evidence 文件不存在: '+o.evidence);
    const ev=JSON.parse(fs.readFileSync(evidence,'utf8'));
    if(ev.ok===false||ev.request?.operationId!==o.operationId||ev.request?.action!==o.action||(o.diff?.ref&&ev.request?.target?.ref!==o.diff.ref))failMessage('采用布局的 evidence 与逐器件提交不一致: '+o.operationId);
  }
  const missing=(board.components||[]).map(c=>c.ref).filter(ref=>!locked.has(ref)&&!committedRefs.has(ref));
  if(missing.length)failMessage('采用布局缺少非机械器件的逐器件提交: '+missing.slice(0,12).join(',')+(missing.length>12?'…':''));
  return Object.fromEntries((board.components||[]).map(c=>[c.ref,locked.has(c.ref)?'mechanical_fixed':'agent_choice']));
}
export function adoptBranchBaseline(state,actualHash,operations,{evidence,source}){
  if(actualHash===state.geometryHash)return {state,record:null};
  const at=Date.parse(state.branchedFrom?.at);
  if(!Number.isFinite(at)||operations.some(r=>r.kind==='geometry-dispatch'&&Date.parse(r.at)>=at))
    fail('分支已有几何写入或来源不明，不允许通过布局确认接管外部铜箔变化；先对账');
  const revision=state.revision+1;
  return {state:{...state,revision,geometryHash:actualHash},record:{kind:'external-branch-baseline',at:new Date().toISOString(),
    beforeGeometryHash:state.geometryHash,afterGeometryHash:actualHash,committedRevision:revision,evidence,source,
    note:'首次几何派发前绑定用户实际副本；推进revision使旧请求失效，外部铜箔不获得新建归属'}};
}
