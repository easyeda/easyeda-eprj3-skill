import {buildRequiredPcbPolicy} from '../scripts/pcb-required-quality.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
import {buildRules} from './guard.mjs';
import {stableStringify} from './protocol.mjs';

const need=(ok,message)=>{if(!ok)throw Error(message);};
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const keys=(value,allowed)=>object(value)&&Object.keys(value).every(key=>allowed.includes(key));

/** Add source-bound electrical requirements without changing geometry or weakening prior rules. */
export function adoptedElectricalRevision(constraints,source,board,request){
 const next=structuredClone(constraints),pcb=next.pcb||next;
 const prior=buildRequiredPcbPolicy({...source,pcb});
 need(prior.ok,'Prior required contract is invalid');
 need(request.schema==='pcb-adopted-electrical-revision/v1','Wrong electrical revision schema');
 need(keys(request,['schema','observedRevision','expectedGeometryHash','expectedConstraintsSha256','approvedBy','source',
  'netRoles','powerNets','powerNeckAdditions','groundNeckExceptions','netWidths','electricalEvidence']),'Unsupported electrical revision fields');
 const nets=new Map(),pins=new Set(),changed=new Set();
 for(const net of source.nets??[]){
  need(typeof net.name==='string'&&net.name&&!nets.has(net.name)&&Array.isArray(net.pins)&&net.pins.length,'Invalid source network');
  for(const pin of net.pins){need(typeof pin==='string'&&pin.lastIndexOf('.')>0&&!pin.endsWith('.')&&!pins.has(pin),'Invalid or duplicate source pin');pins.add(pin);}
  nets.set(net.name,net);
 }
 const add=net=>{need(nets.has(net),'Unknown source network: '+net);changed.add(net);};
 if(request.netRoles!==undefined){
  need(object(request.netRoles)&&Object.keys(request.netRoles).length,'Explicit role additions required');
  pcb.netRoles??={};
  for(const [net,role] of Object.entries(request.netRoles)){
   add(net);need(['ground','power','clock','signal'].includes(role),'Invalid role');
   need(pcb.netRoles[net]===undefined,'Cannot overwrite an explicit role');
   const before=prior.roles[net].role;
   need(before===role||before==='signal'&&['power','clock'].includes(role),'Cannot change an existing ground, power or clock identity');
   need(before!=='ground'||role==='ground','Cannot relabel ground');pcb.netRoles[net]=role;
  }
 }
 if(request.powerNets!==undefined){
  need(Array.isArray(request.powerNets)&&request.powerNets.length,'Explicit power additions required');
  const names=new Set((pcb.powerNets??[]).map(item=>typeof item==='string'?item:item.name));
  pcb.powerNets??=[];
  for(const item of request.powerNets){
   need(keys(item,['name','widthMil','currentA','neckExceptions'])&&typeof item.name==='string','Invalid power fields');
   add(item.name);need(!names.has(item.name),'Cannot overwrite or duplicate a power declaration');names.add(item.name);
   need(pcb.netRoles?.[item.name]==='power'||prior.roles[item.name].role==='power','New power requires an explicit power identity');
   need(Number.isFinite(item.widthMil)&&item.widthMil>=prior.routeWidths[item.name],'Cannot lower the existing width');
   if(item.currentA!==undefined)need(Number.isFinite(item.currentA)&&item.currentA>0,'Invalid design current');
   if(item.neckExceptions!==undefined){
    need(Array.isArray(item.neckExceptions)&&item.neckExceptions.length>0&&item.neckExceptions.length<=32,'Bounded power necks required');
    for(const e of item.neckExceptions)need(keys(e,['pad','layer','minWidthMil','maxDistanceMil','maxLengthMil','reason','postVia'])
     &&Object.keys(e).length===(e.postVia===undefined?6:7)&&typeof e.reason==='string'&&e.reason.length>=20,'Invalid power neck fields');
   }
   pcb.powerNets.push(structuredClone(item));
  }
 }
 if(request.powerNeckAdditions!==undefined){
  need(Array.isArray(request.powerNeckAdditions)&&request.powerNeckAdditions.length>0
   &&request.powerNeckAdditions.length<=16,'Bounded power neck additions required');
  const seen=new Set();
  for(const item of request.powerNeckAdditions){
   need(keys(item,['net','exceptions'])&&Object.keys(item).length===2&&!seen.has(item.net),'Invalid or duplicate power neck addition');
   seen.add(item.net);add(item.net);
   const target=(pcb.powerNets??[]).find(p=>object(p)&&p.name===item.net);
   need(target&&(constraints.pcb||constraints).powerNets?.some(p=>object(p)&&p.name===item.net)
    &&prior.roles[item.net].role==='power','Power neck additions require an existing explicit power declaration');
   need(Array.isArray(item.exceptions)&&item.exceptions.length>0
    &&(target.neckExceptions??[]).length+item.exceptions.length<=32,'Bounded nonempty power necks required');
   const pads=new Set((target.neckExceptions??[]).map(e=>e.pad+'@'+e.layer));
   for(const e of item.exceptions){
    const key=e?.pad+'@'+e?.layer;
    need(keys(e,['pad','layer','minWidthMil','maxDistanceMil','maxLengthMil','reason','postVia'])&&Object.keys(e).length===(e.postVia===undefined?6:7)
     &&typeof e.reason==='string'&&e.reason.length>=20&&!pads.has(key),'Cannot overwrite or duplicate a power neck');
    pads.add(key);
   }
   target.neckExceptions=[...(target.neckExceptions??[]),...structuredClone(item.exceptions)];
  }
 }
 if(request.groundNeckExceptions!==undefined){
  need(pcb.gndByPour===false&&Array.isArray(request.groundNeckExceptions)&&request.groundNeckExceptions.length>0
   &&request.groundNeckExceptions.length<=16,'Routed ground neck declarations required');
  const seen=new Set((pcb.groundNeckExceptions??[]).map(item=>item.net));
  for(const item of request.groundNeckExceptions){
   need(keys(item,['net','exceptions'])&&Object.keys(item).length===2&&!seen.has(item.net),'Cannot overwrite a ground neck declaration');
   add(item.net);seen.add(item.net);need(prior.roles[item.net].role==='ground','Ground neck must preserve the source ground role');
   need(Array.isArray(item.exceptions)&&item.exceptions.length>0&&item.exceptions.length<=32,'Bounded ground necks required');
   for(const e of item.exceptions)need(keys(e,['pad','layer','minWidthMil','maxDistanceMil','maxLengthMil','reason'])
    &&Object.keys(e).length===6&&typeof e.reason==='string'&&e.reason.length>=20,'Invalid ground neck fields');
  }
  pcb.groundNeckExceptions=[...(pcb.groundNeckExceptions??[]),...structuredClone(request.groundNeckExceptions)];
 }
 if(request.netWidths!==undefined){
  need(object(request.netWidths)&&Object.keys(request.netWidths).length,'Explicit width additions required');pcb.netWidths??={};
  for(const [net,width] of Object.entries(request.netWidths)){
   add(net);need(pcb.netWidths[net]===undefined,'Cannot overwrite an explicit width');
   need(Number.isFinite(width)&&width>=prior.routeWidths[net],'Cannot lower the existing width');pcb.netWidths[net]=width;
  }
 }
 need(changed.size>0&&changed.size<=256,'Bounded nonempty electrical changes required');
 need(Array.isArray(request.electricalEvidence)&&request.electricalEvidence.length===changed.size,'Every changed network needs one electrical basis');
 const evidence=new Map();
 for(const e of request.electricalEvidence){
  need(keys(e,['net','pins','maxCurrentA','basis','currentCapacity'])&&Object.keys(e).length===5&&changed.has(e.net)&&!evidence.has(e.net),'Electrical basis set differs');
  need(Array.isArray(e.pins)&&e.pins.every(pin=>typeof pin==='string')&&new Set(e.pins).size===e.pins.length
   &&same([...e.pins].sort(),[...nets.get(e.net).pins].sort()),'Electrical basis must bind every exact source pin');
  need(Number.isFinite(e.maxCurrentA)&&e.maxCurrentA>0&&typeof e.basis==='string'&&e.basis.length>=40
   &&e.currentCapacity==='NOT_VERIFIED','Design envelope is not verified current capacity');evidence.set(e.net,e);
 }
 for(const p of request.powerNets??[])if(p.currentA!==undefined)need(p.currentA===evidence.get(p.name).maxCurrentA,'Design current differs from its evidence');
 for(const item of request.powerNeckAdditions??[]){
  const current=pcb.powerNets.find(p=>p.name===item.net).currentA;
  if(current!==undefined)need(current===evidence.get(item.net).maxCurrentA,'Existing design current differs from neck evidence');
 }
 const after=buildRequiredPcbPolicy({...source,pcb});need(after.ok,'Invalid electrical policy: '+after.errors.join('; '));
 need(same(prior.ground,after.ground),'Ground identity or strategy changed');
 for(const [net,old] of Object.entries(prior.roles)){
  need(after.routeWidths[net]>=prior.routeWidths[net],'A required width became weaker');
  if(old.role!=='signal')need(after.roles[net].role===old.role,'A protected role changed');
 }
 const oldPcb=constraints.pcb||constraints;
 for(const key of Object.keys(oldPcb).filter(key=>!['netRoles','powerNets','netWidths','groundNeckExceptions'].includes(key)))
  need(same(pcb[key],oldPcb[key]),'Non-electrical input changed');
 bindRequiredRoutingRules(board,buildRules({pcb}),{...source,pcb});
 return next;
}
