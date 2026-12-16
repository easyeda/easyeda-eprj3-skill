import {ProtocolError, stableStringify} from './protocol.mjs';
import {geometryHash} from './task.mjs';
import {buildRules, checkSegment, checkVia, endpointAnchored} from './guard.mjs';
import {netConnectivity, padSegmentDistance, padLayerCompatible, circleRectDistance, pointSegmentDistance} from './geometry.mjs';
import {bindFanoutRules, withLayoutKeyCache} from './fanout.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {verifyIncrementalPlacement, verifyIncrementalPlacementProject, verifyPlacementNativeApplication} from './layout.mjs';
import {createPlacementSourceBinding, verifyComponentMove} from './placement-proof.mjs';
import {coveredLine, requestedViaMatches, linePartitionMatches} from './copper-proof.mjs';
import {recognizeProtectedLineRestoration,projectProtectedLinePartitions} from './protected-line-restoration.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
import {predictPlacementGeometry} from '../workflow/lib/layout-only.mjs';
import {moveApiPads, nativePlacementNodes, geometryBox} from '../workflow/lib/placement-geometry.mjs';

const need=(ok,message,detail)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION',message,detail);};
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const main=raw=>raw.docs.find(d=>d.docType==='PCB');
const removeBoardLines=(board,ids)=>({...board,lines:board.lines.filter(l=>!ids.has(l.id))});
const removeSourceLines=(raw,ids)=>({...raw,lines:raw.lines.filter(l=>!ids.has(l.id)),docs:raw.docs.map(d=>d!==main(raw)?d:{...d,recs:d.recs.filter(r=>r.type!=='LINE'||!ids.has(r.id))})});
const removeBoardVias=(board,ids)=>({...board,vias:board.vias.filter(v=>!ids.has(v.id))});
const removeSourceVias=(raw,ids)=>({...raw,vias:raw.vias.filter(v=>!ids.has(v.id)),docs:raw.docs.map(d=>d!==main(raw)?d:{...d,recs:d.recs.filter(r=>r.type!=='VIA'||!ids.has(r.id))})});
const keys=(value,list)=>value&&typeof value==='object'&&!Array.isArray(value)&&same(Object.keys(value).sort(),[...list].sort());
const padKeys=g=>g.pads.map(p=>stableStringify([p.ref,String(p.padNumber),p.copperIsland??null]));

/** Preserve existing pad/via groups and require each new segment to serve a connected group. */
export function verifyReworkTopology(before,base,added,nets,viaAliases={}){
 const board={...base,lines:[...base.lines,...added]};
 for(const net of nets){
  const prior=netConnectivity(before,net,{tol:.0002}),next=netConnectivity(board,net,{tol:.0002});
  const newNodeIds=board.lines.filter(l=>l.net===net).flatMap((l,i)=>added.includes(l)?['s:'+i]:[]);
  const movedNodeIds=board.vias.filter(v=>v.net===net).flatMap((v,i)=>Object.hasOwn(viaAliases,v.id)?['v:'+i]:[]);
  // Connectivity node indexes change when a selected via is removed/recreated.
  const viaKeys=(b,g)=>g.vias.map(v=>{const id=b.vias.filter(v=>v.net===net)[Number(v.slice(2))]?.id;return viaAliases[id]??id;});
  const preserved=(old,now)=>padKeys(old).every(p=>padKeys(now).includes(p))
   &&viaKeys(before,old).every(v=>v&&viaKeys(board,now).includes(v));
  const useful=g=>new Set(padKeys(g)).size>=2
   ||prior.groups.some(old=>old.pads.length>0&&old.vias.length>0&&preserved(old,g));
  if(prior.status==='NOT_VERIFIED'||next.status==='NOT_VERIFIED'||prior.padCount!==next.padCount
   ||prior.groups.some(g=>!next.groups.some(n=>preserved(g,n)))
   ||newNodeIds.some(id=>!next.groups.some(g=>g.segments.includes(id)&&useful(g)))
   ||movedNodeIds.some(id=>!next.groups.some(g=>g.vias.includes(id)&&useful(g))))return {ok:false,net,prior,next};
 }
 return {ok:true};
}

function checkPaths(base,raw,circuit,paths,vias=[],enforceRequiredRouting=false){
 const initial=bindFanoutRules(base,buildRules(circuit),raw,circuit);
 const rules=enforceRequiredRouting?bindRequiredRoutingRules(base,initial,circuit):initial;
 const virtual={...base,lines:[...base.lines],vias:[...base.vias]};
 for(const via of vias){
  const check=checkVia(virtual,via,rules);
  need(check.ok,'Replacement via failed shared routing checks',check.checks.filter(c=>c.status==='FAIL'));
  virtual.vias.push(via);
 }
 return withLayoutKeyCache(()=>paths.flatMap((segments,i)=>{
  const last=segments.at(-1),first=segments[0];
  need(endpointAnchored(first.x1,first.y1,first.net,virtual,first.layerId,.0002)
   &&endpointAnchored(last.x2,last.y2,last.net,virtual,last.layerId,.0002),'Both path endpoints must attach to current copper');
  return segments.map((s,j)=>{
   const check=checkSegment(virtual,s,rules,{anchor:segments.length===1?'both':j===0?'start':j===segments.length-1?'end':'none'});
   need(check.ok,'Replacement segment failed shared routing checks',{path:i,segment:j,failures:check.checks.filter(c=>c.status==='FAIL')});
   const line={...s,id:'rework-virtual-'+i+'-'+j};virtual.lines.push(line);return line;
  });
 }));
}

/** Read-only prediction, also run immediately before dispatch. No attachment is omitted. */
export function planAttachedPlacement({board,raw,circuit,adoption,request,taskId,coordSources,enforceRequiredRouting=false,copperOwnership=adoption?.copperOwnership?.objects}){
 const {ref,pose,lineIds,paths,region}=request,viaMoves=request.viaMoves??[];
 need(board.readIntegrity?.complete===true&&board.copperLayers===2&&nativeMatchesBoard(raw,board)
  &&!raw.pours.length&&!raw.solidFills.length&&!raw.fills?.length,'Complete two-layer native/readback baseline without filled copper required');
 need(keys(pose,['x','y','rotationDeg','layerId'])&&[pose.x,pose.y,pose.rotationDeg].every(Number.isFinite)
  &&[1,2].includes(pose.layerId),'Explicit current pose required');
 need(keys(region,['x0','y0','x1','y1'])&&Object.values(region).every(Number.isFinite)
  &&region.x1>region.x0&&region.y1>region.y0&&(region.x1-region.x0)*(region.y1-region.y0)<=160000
  &&Math.max(region.x1-region.x0,region.y1-region.y0)<=600,'Bounded local region required');
 const inside=(x,y,r=0)=>x-r>=region.x0&&y-r>=region.y0&&x+r<=region.x1&&y+r<=region.y1;
 const fits=l=>inside(l.x1,l.y1,l.widthMil/2)&&inside(l.x2,l.y2,l.widthMil/2);
 const matches=board.components.filter(c=>c.ref===ref),part=matches[0];
 need(matches.length===1&&part.layerId===pose.layerId&&inside(part.x,part.y)&&inside(pose.x,pose.y)
  &&part.pads.length>0&&part.pads.every(p=>!p.through&&p.layerId===part.layerId),'Unique same-face surface component within rework region required');
 const poseRequest={action:'move_component',target:{ref,componentId:part.componentId},parameters:{...pose,unit:'mil'}};
 const attached=(item,d,r)=>part.pads.some(p=>p.net&&p.net===item.net&&(item.layerId==null||padLayerCompatible(p,item.layerId))&&padSegmentDistance(p,d)<=r+.0002);
 const attachedVias=board.vias.filter(v=>attached(v,{x1:v.x,y1:v.y,x2:v.x,y2:v.y},v.diameterMil/2));
 const samePose=['x','y','rotationDeg','layerId'].every(k=>part[k]===pose[k]);
 need(!raw.footprintVias?.some(v=>v.ref===ref),'Footprint vias cannot be moved by this operation');
 const attachedLines=board.lines.filter(l=>attached(l,l,l.widthMil/2));
 const ids=new Set(lineIds??[]);
 const actual=board.lines.filter(l=>ids.has(l.id));
 need(Array.isArray(viaMoves)&&viaMoves.length<=4&&new Set(viaMoves.map(v=>v.id)).size===viaMoves.length
  &&viaMoves.every(v=>keys(v,['id','x','y'])&&typeof v.id==='string'&&[v.x,v.y].every(Number.isFinite)),
  'Bounded exact via moves required');
 const selectedVias=viaMoves.map(move=>{
  const matches=board.vias.filter(v=>v.id===move.id),v=matches[0];
  need(matches.length===1&&!v.footprintVia&&[v.x,v.y,v.diameterMil,v.holeMil].every(Number.isFinite)
   &&inside(v.x,v.y,v.diameterMil/2)&&inside(move.x,move.y,v.diameterMil/2),'Selected standalone via is invalid or outside region');
  const object=main(raw).recs.find(r=>r.type==='VIA'&&r.id===v.id);
  need(object?.body.locked===false&&copperOwnership?.some(a=>a.type==='VIA'&&a.id===v.id&&same(a.body,object.body)),
   'Selected via lacks unlocked verified ownership');
  need(board.lines.filter(l=>l.net===v.net&&pointSegmentDistance(v.x,v.y,l.x1,l.y1,l.x2,l.y2)<=v.diameterMil/2+l.widthMil/2+.0002).every(l=>ids.has(l.id)),
   'All lines incident to a moved via must be selected');
  return {before:{...v},after:{...v,x:move.x,y:move.y},object:{id:object.id,type:object.type,body:object.body}};
 });
 // A touching standalone via is removable only through the complete selected-via proof above.
 need(samePose||attachedVias.every(v=>selectedVias.some(s=>s.before.id===v.id)),
  'Every attached standalone via must be selected for controlled rebuilding');
 need(Array.isArray(lineIds)&&ids.size===lineIds.length&&ids.size>0&&ids.size<=16
  &&actual.length===ids.size&&attachedLines.length>0&&attachedLines.every(l=>ids.has(l.id))&&actual.every(fits),'Select all attached lines and bounded connected continuation lines',attachedLines.map(l=>l.id));
 const connected=new Set(attachedLines.map(l=>l.id));
 for(let pass=0;pass<actual.length;pass++)for(const l of actual)if(!connected.has(l.id)&&actual.some(a=>connected.has(a.id)&&a.net===l.net
  &&[[l.x1,l.y1],[l.x2,l.y2]].some(p=>[[a.x1,a.y1],[a.x2,a.y2]].some(q=>Math.hypot(p[0]-q[0],p[1]-q[1])<=.0002
   &&(a.layerId===l.layerId||selectedVias.some(v=>v.before.net===l.net&&Math.hypot(v.before.x-p[0],v.before.y-p[1])<=.0002))))))connected.add(l.id);
 need(connected.size===ids.size,'Continuation lines must share exact same-net same-layer endpoints with selected attached copper');
 const objects=main(raw).recs.filter(r=>r.type==='LINE'&&ids.has(r.id)).map(({id,type,body})=>({id,type,body}));
 need(adoption?.schema==='pcb-routed-source-adoption/v1'&&adoption.taskId===taskId&&objects.length===ids.size
  &&objects.every(r=>r.body.locked===false&&copperOwnership?.some(a=>a.type===r.type&&a.id===r.id&&same(a.body,r.body))),
 'Selected lines must be unlocked and identical to verified copper ownership');
 const nets=[...new Set(actual.map(l=>l.net))];
 need(Array.isArray(paths)&&paths.length>0&&paths.length<=12&&paths.every(p=>Array.isArray(p)&&p.length>0)
  &&paths.flat().length<=32,'Bounded nonempty replacement paths required');
 for(const p of paths)for(const [i,l] of p.entries()){
  need(keys(l,['net','layerId','widthMil','x1','y1','x2','y2'])&&nets.includes(l.net)&&[1,2].includes(l.layerId)
   &&[l.x1,l.y1,l.x2,l.y2,l.widthMil].every(Number.isFinite)&&l.widthMil>=Math.min(...actual.filter(a=>a.net===l.net).map(a=>a.widthMil))
   &&fits(l)&&(!i||l.net===p[0].net&&l.layerId===p[0].layerId&&Math.hypot(l.x1-p[i-1].x2,l.y1-p[i-1].y2)<=.0002),'Invalid replacement segment, width, continuity or region');
 }
 need(nets.every(net=>paths.some(p=>p[0].net===net)),'Every attached net needs a replacement path');
 const viaIds=new Set(selectedVias.map(v=>v.before.id));
 const baseRaw=removeSourceVias(removeSourceLines({...raw,nativeStackup:board.nativeStackup},ids),viaIds),base=removeBoardVias(removeBoardLines(board,ids),viaIds);
 const nextRaw=samePose?baseRaw:predictPlacementGeometry(baseRaw,{[ref]:{x:pose.x,y:pose.y,rotation:pose.rotationDeg,layer:pose.layerId}});
 const movedNative=nextRaw.pads.filter(p=>p.ref===ref);
 const predicted=samePose?part:{...part,...pose,pads:moveApiPads(part,pose).map(p=>{
  const source=movedNative.find(n=>n.id===p.nativeMechanical?.fields?.primitiveId);
  need(source,'Moved pad missing exact source identity');
  return {...p,x:source.rx,y:source.ry,rotationDeg:source.ang,...(source.polygonPoints?{polygonPoints:source.polygonPoints}:{})};
 })};
 const next={...base,components:base.components.map(c=>c===part?predicted:c)};
 const options={coordSources,board,taskId};
 const placement=verifyIncrementalPlacement(baseRaw,nextRaw,circuit,ref,options);
 const project=verifyIncrementalPlacementProject(baseRaw,nextRaw,circuit,ref,options);
 need(placement.ok&&project.ok,'Proposed placement failed shared checks',{placement:placement.violations,project:project.violations});
 const box=geometryBox(nativePlacementNodes(nextRaw,circuit).find(n=>n.ref===ref).geometry,
  nativePlacementNodes(nextRaw,circuit).find(n=>n.ref===ref));
 for(const v of selectedVias){
  need(nets.includes(v.before.net)&&circleRectDistance(v.after.x,v.after.y,v.after.diameterMil/2,box)>=(Number(circuit.pcb.clearanceMil)||6)-.0002,
   'Replacement via obstructs the component envelope');
  need([1,2].every(layer=>paths.flat().some(l=>l.net===v.after.net&&l.layerId===layer
   &&[[l.x1,l.y1],[l.x2,l.y2]].some(p=>Math.hypot(p[0]-v.after.x,p[1]-v.after.y)<=.0002))),
   'A moved via requires connected replacement paths on both copper layers');
 }
 const added=checkPaths(next,nextRaw,circuit,paths,selectedVias.map(v=>v.after),enforceRequiredRouting);
 const topology=verifyReworkTopology(board,{...next,vias:[...next.vias,...selectedVias.map(v=>v.after)]},added,nets,
  Object.fromEntries(selectedVias.map(v=>[v.after.id,v.before.id])));
 need(topology.ok,'Replacement would lose a connected group or leave unattached copper',topology);
 return {schema:'pcb-adopted-attached-placement-plan/v1',...(enforceRequiredRouting?{requiredRouting:true}:{}),objects,nets,paths,poseRequest,region,placement,project,
  ...(samePose?{unchangedPlacement:true}:{}),
  ...(selectedVias.length?{viaMoves:selectedVias}:{}),
  pcbUuid:board.project.pcbUuid,beforeGeometryHash:geometryHash(board),sourceBinding:createPlacementSourceBinding(baseRaw,base,poseRequest),
  before:{ref,componentId:part.componentId,x:part.x,y:part.y,rotationDeg:part.rotationDeg,layerId:part.layerId}};
}

export function verifyAttachedPlacement({before,raw,after,afterRaw,plan,circuit,taskId,coordSources,creationInventory}){
 try{
  need(after.readIntegrity?.complete===true&&nativeMatchesBoard(afterRaw,after),'Final native geometry differs from API readback');
  const selectedIds=new Set(plan.objects.map(o=>o.id)),protectedBefore=removeBoardLines(before,selectedIds),protectedSource=removeSourceLines(raw,selectedIds);
  const repartition=projectProtectedLinePartitions(protectedBefore,protectedSource,after,afterRaw);
  after=repartition.board;afterRaw=repartition.raw;
  const partition=recognizeProtectedLineRestoration(protectedBefore,protectedSource,after,afterRaw);
  if(partition){after=partition.board;afterRaw=partition.raw;}
  const removed=new Set(plan.objects.map(o=>o.id)),oldIds=new Set(before.lines.map(l=>l.id)),moves=plan.viaMoves??[];
  const removedVias=new Set(moves.map(v=>v.before.id)),addedVias=after.vias.filter(v=>!before.vias.some(b=>b.id===v.id));
  need(after.vias.every(v=>!removedVias.has(v.id))&&addedVias.length===moves.length,'Moved via inventory differs');
  const aliases={};
  for(const move of moves){const matches=addedVias.filter(v=>requestedViaMatches(v,move.after));
   need(matches.length===1&&!Object.hasOwn(aliases,matches[0].id),'Moved via is missing, duplicated or changed');
   const object=main(afterRaw).recs.find(r=>r.type==='VIA'&&r.id===matches[0].id);
   need(object&&same(object.body,{...move.object.body,centerX:move.after.x,centerY:move.after.y}),
    'Moved via source changed dimensions, rules or other protected properties');
   aliases[matches[0].id]=move.before.id;}
  const added=after.lines.filter(l=>!oldIds.has(l.id)),addedIds=new Set(added.map(l=>l.id)),segments=plan.paths.flat();
  need(removed.size>0&&after.lines.every(l=>!removed.has(l.id))&&added.length>0,'Removed line survived or no new lines found');
  const sameCopper=(a,b)=>coveredLine(a,b)&&coveredLine(a,b,{sourceAtLeast:false});
  need(segments.every(s=>sameCopper(s,added))&&added.every(l=>sameCopper(l,segments))
   &&linePartitionMatches(segments,added),'Replacement copper partition differs or contains duplicate copper');
  const uniqueIds=xs=>xs.every(x=>typeof x.id==='string'&&x.id)&&new Set(xs.map(x=>x.id)).size===xs.length;
  need([before.lines,after.lines,before.vias,after.vias].every(uniqueIds),'Copper object identity is missing or duplicated');
  if(creationInventory!==undefined){
   need(Array.isArray(creationInventory)&&uniqueIds(creationInventory)
    &&creationInventory.every(c=>['line','via'].includes(c.kind)),'Invalid returned creation inventory');
   for(const kind of ['line','via']){
    const entries=creationInventory.filter(c=>c.kind===kind),objects=kind==='line'?added:addedVias;
    const exact=entries.length===objects.length&&objects.every(o=>entries.some(c=>c.id===o.id));
    // Saved LINEs may be partitioned; returned request geometry must explain every interval.
    const split=kind==='line'&&entries.length===segments.length&&entries.every(c=>c.requested)
     &&linePartitionMatches(segments,entries.map(c=>c.requested))&&linePartitionMatches(segments,objects);
    need(entries.every(c=>!oldIds.has(c.id)&&!before.vias.some(v=>v.id===c.id))&&(exact||split),
     'Returned creation inventory differs from actual replacement copper');
    if(entries.some(c=>c.requested))need(entries.every(c=>c.requested)&& (kind==='line'
     ?linePartitionMatches(segments,entries.map(c=>c.requested))
     :entries.every(c=>objects.filter(v=>v.id===c.id&&requestedViaMatches(v,c.requested)).length===1)),
     'Returned creation geometry differs from the bound replacement');
   }
  }
  const base=removeBoardVias(removeBoardLines(before,removed),removedVias),actual=removeBoardVias(removeBoardLines(after,addedIds),new Set(addedVias.map(v=>v.id)));
  const baseRaw=removeSourceVias(removeSourceLines(raw,removed),removedVias),actualRaw=removeSourceVias(removeSourceLines(afterRaw,addedIds),new Set(addedVias.map(v=>v.id)));
  const restored=recognizeProtectedLineRestoration(base,baseRaw,actual,actualRaw);
  const protectedBoard=restored?.board??actual,protectedRaw=restored?.raw??actualRaw;
  const component=verifyComponentMove(base,protectedBoard,plan.poseRequest,{sourceBinding:plan.sourceBinding,sourceAfter:protectedRaw});
  need(component.ok,'Protected source or component readback mismatch',component);
  const placement=verifyPlacementNativeApplication(baseRaw,protectedRaw,circuit,plan.poseRequest,{coordSources,beforeBoard:base,afterBoard:protectedBoard,taskId});
  need(placement.ok,'Actual placement failed shared checks',{reason:placement.reason,violations:placement.incremental?.violations});
  checkPaths(actual,actualRaw,circuit,plan.paths,addedVias,plan.requiredRouting===true);
  const topology=verifyReworkTopology(before,{...actual,vias:[...actual.vias,...addedVias]},added,plan.nets,aliases);
  need(topology.ok,'Actual replacement topology differs',topology);
  return {ok:true,component,placement,createdLineIds:[...addedIds],removedLineIds:[...removed],topology,
   ...(moves.length?{createdViaIds:addedVias.map(v=>v.id),removedViaIds:[...removedVias],viaAliases:aliases}:{}),
   ...(repartition.partitions.length?{protectedLinePartitions:repartition.partitions}:{}),
   ...(partition||restored?{protectedLineRestoration:partition?.restoration??restored.restoration}:{})};
 }catch(e){return {ok:false,message:e.message,detail:e.detail};}
}
