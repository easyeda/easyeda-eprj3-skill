/** Pure, bounded single-ended bundle planning. This module never grants native write ownership. */
import {checkSegment,checkVia,buildRules,targetWidth,copperLayerSet,parallelOverlap} from './guard.mjs';
import {bindRequiredRoutingRules} from './required-routing.mjs';
import {bindFanoutRules,withLayoutKeyCache} from './fanout.mjs';
import {netConnectivity,segmentSegmentDistance,padLayerCompatible} from './geometry.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {nativeMatchesBoard} from './finishing.mjs';
import {netPath} from '../scripts/pcb-path-length.mjs';
import {sha256,stableStringify,ProtocolError} from './protocol.mjs';

export const BUNDLE_MEANDER_SCHEMA='pcb-bundle-meander-plan/v1';
const version='bundle-meander-1';
const serializable=value=>value instanceof Set?[...value].sort():Array.isArray(value)?value.map(serializable)
 :value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([k,v])=>[k,serializable(v)])):value;
const hash=value=>sha256(stableStringify(serializable(value)));
const equal=(a,b)=>stableStringify(a)===stableStringify(b);
const need=(ok,message)=>{if(!ok)throw new ProtocolError('PROTOCOL_INVALID',message);};
const keys=(value,allowed,label)=>need(value&&typeof value==='object'&&!Array.isArray(value)
 &&Object.keys(value).every(k=>allowed.includes(k)),label+' has unsupported or missing structure');
const number=(n,min=0,max=1e9)=>Number.isFinite(n)&&n>=min&&n<=max;
const integer=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const q=n=>Math.round(n*10000)/10000;
const point=p=>Array.isArray(p)&&p.length===2&&p.every(n=>number(n,-1e9));
const sum=segments=>segments.reduce((s,l)=>s+Math.hypot(l.x2-l.x1,l.y2-l.y1),0);
const samePoint=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])<.00011;
function segments(net,points,layerId,widthMil){
 const ps=[];
 for(const p of points){const next=p.map(q);if(!ps.length||!samePoint(next,ps.at(-1)))ps.push(next);}
 for(let i=ps.length-2;i>0;i--){
  const a=ps[i-1],b=ps[i],c=ps[i+1],x=b[0]-a[0],y=b[1]-a[1],u=c[0]-b[0],v=c[1]-b[1];
  if(Math.abs(x*v-y*u)<.0001&&x*u+y*v>0)ps.splice(i,1);
 }
 return ps.slice(1).map((p,i)=>({net,layerId,widthMil,x1:ps[i][0],y1:ps[i][1],x2:p[0],y2:p[1]}));
}
const frame=channel=>({
 local:p=>channel.axis==='x'?[p[0]*channel.direction,p[1]]:[p[1]*channel.direction,p[0]],
 world:p=>channel.axis==='x'?[p[0]*channel.direction,p[1]]:[p[1],p[0]*channel.direction]
});
function padEnd(board,raw,spec,net){
 keys(spec,['ref','padNumber'],'endpoint');
 need(typeof spec.ref==='string'&&String(spec.padNumber??'').length>0,'Endpoint identity required');
 const matches=board.components.filter(c=>c.ref===spec.ref).flatMap(c=>(c.pads||[]).filter(p=>String(p.padNumber)===String(spec.padNumber)));
 const saved=raw.pads.filter(p=>p.ref===spec.ref&&String(p.num)===String(spec.padNumber));
 need(matches.length===1&&saved.length===1&&matches[0].net===net&&saved[0].net===net,'Endpoint must uniquely belong to its actual source net');
 need([saved[0].rx??saved[0].x,saved[0].ry??saved[0].y].every(Number.isFinite),'Endpoint native centre is missing');
 return {...matches[0],ref:spec.ref,x:saved[0].rx??saved[0].x,y:saved[0].ry??saved[0].y,key:spec.ref+':'+spec.padNumber};
}
function endpointAccess(board,route,end,channel,isSource){
 const spec=route[isSource?'entry':'exit'];
 if(!spec){need(padLayerCompatible(end,channel.layerId),'Surface endpoint requires an explicit retained via');
  return {anchor:[end.x,end.y],lead:[],approach:[]};}
 keys(spec,['viaId','leadPoints','approachPoints'],'endpoint access');
 const vias=board.vias.filter(v=>v.id===spec.viaId&&v.net===route.net&&!v.footprintVia);
 need(vias.length===1,'Access via must be a unique existing standalone same-net via');
 for(const field of ['leadPoints','approachPoints'])need(spec[field]===undefined
  ||Array.isArray(spec[field])&&spec[field].length<=8&&spec[field].every(point),'Invalid bounded '+field);
 const via=vias[0],leadPoints=spec.leadPoints||[],leadLayer=end.through||end.layerId===12?channel.layerId:end.layerId;
 const ps=isSource?[[end.x,end.y],...leadPoints,[via.x,via.y]]:[[via.x,via.y],...leadPoints,[end.x,end.y]];
 return {anchor:[via.x,via.y],viaId:via.id,lead:segments(route.net,ps,leadLayer,route.widthMil),approach:spec.approachPoints||[]};
}
function protectedBoard(board,nets){return {...board,lines:board.lines.filter(l=>!nets.has(l.net))};}
function projectionHash(board,nets){return physicalHash(protectedBoard(board,nets),{nativePrecision:true,canonicalAngles:true});}
function prepare({board,raw,circuit,request,binding}){
 keys(request,['schema','unit','kind','binding','target','channels','routes','protection','searchBudget'],'bundle request');
 need(request.schema==='pcb-bundle-meander-request/v1'&&request.unit==='mil'&&request.kind==='single-ended-bus',
  'Explicit single-ended-bus request in PCB mil required; true differential pairs require their own planner');
 need(board?.readIntegrity?.complete===true&&nativeMatchesBoard(raw,board),'Complete API/native board agreement required');
 const docs=raw.docs?.filter(d=>d.docType==='PCB')||[],outlines=docs[0]?.recs.filter(r=>r.type==='POLY'&&r.body.layerId===11)||[];
 need(docs.length===1&&(!board.project?.pcbUuid||board.project.pcbUuid===docs[0].meta?.uuid)
  &&outlines.length===1&&equal(outlines[0].body.path,board.outline?.path),'Unique matching native PCB and outline required');
 need(!board.pours?.length&&!board.solidFills?.length&&!board.unsupportedCopper?.length,'Pours, fills and unsupported copper cannot be replanned');
 for(const field of ['lines','vias'])need(Array.isArray(board[field])&&board[field].every(o=>typeof o.id==='string'&&o.id)
  &&new Set(board[field].map(o=>o.id)).size===board[field].length,'Copper identities must be complete and unique');
 need(Array.isArray(request.routes)&&integer(request.routes.length,2,8),'A bundle contains 2..8 routes');
 need(Array.isArray(request.channels)&&integer(request.channels.length,1,8),'Explicit bounded channels required');
 keys(request.binding,['taskId','revision','geometryHash'],'binding');
 need(typeof request.binding.taskId==='string'&&request.binding.taskId.length>0&&integer(request.binding.revision,0,1e9)
  &&request.binding.geometryHash===geometryHash(board),'Fresh task revision and geometry hash required');
 need(equal(binding,request.binding),'Request must match the independently supplied observed task binding');
 keys(request.target,['lengthMil','toleranceMil','maxSpreadMil'],'length target');
 need(number(request.target.lengthMil,.6)&&number(request.target.toleranceMil)
  &&number(request.target.maxSpreadMil),'Explicit positive target and nonnegative tolerances required');
 const rules=bindFanoutRules(board,bindRequiredRoutingRules(board,buildRules(circuit),circuit),raw,circuit);
 const budget={maxCandidatesPerRoute:12,maxCombinations:128,maxOrderStates:256,maxDurationMs:5000,...request.searchBudget};
 if(request.searchBudget)keys(request.searchBudget,['maxCandidatesPerRoute','maxCombinations','maxOrderStates','maxDurationMs'],'search budget');
 need(integer(budget.maxCandidatesPerRoute,1,32)&&integer(budget.maxCombinations,1,2000)
  &&integer(budget.maxOrderStates,1,256)&&number(budget.maxDurationMs,1,30000),'Search budget is outside the bounded limits');
 const channels=new Map(),available=copperLayerSet(rules,board);
 for(const c of request.channels){
  keys(c,['id','axis','direction','layerId','bounds','baselineMil','lanePitchMil','startMil','pitchMil','cellWidthMil','bevelMil',
   'minAmplitudeMil','maxAmplitudeMil','amplitudeSign','maxWaves','selfGapMil'],'channel');
  keys(c.bounds,['x0','y0','x1','y1'],'channel bounds');
  need(typeof c.id==='string'&&c.id&&!channels.has(c.id)&&['x','y'].includes(c.axis)&&[1,-1].includes(c.direction)
   &&available.includes(c.layerId)&&!(rules.planeLayers||[]).includes(c.layerId),'Channel identity, orientation or measured layer is invalid');
  need(Object.values(c.bounds).length===4&&Object.values(c.bounds).every(n=>number(n,-1e9))
   &&c.bounds.x1>c.bounds.x0&&c.bounds.y1>c.bounds.y0,'Channel rectangle must have positive area');
  need([c.baselineMil,c.startMil].every(n=>number(n,-1e9))&&number(c.lanePitchMil,.6)
   &&number(c.bevelMil,.6)&&number(c.cellWidthMil,4*c.bevelMil+.6)
   &&number(c.pitchMil,c.cellWidthMil+.6)&&number(c.minAmplitudeMil,2*c.bevelMil+.6)
   &&number(c.maxAmplitudeMil,c.minAmplitudeMil)&&[1,-1].includes(c.amplitudeSign)
   &&integer(c.maxWaves,1,16)&&number(c.selfGapMil,rules.clearanceMil),'Channel motif dimensions are invalid or below clearance');
  channels.set(c.id,c);
 }
 const names=new Set(),lanes=new Set(),defs=[];
 const differential=new Set((circuit.pcb?.differentialPairs||[]).flatMap(p=>[p.positive??p.positiveNet,p.negative??p.negativeNet])
  .map(name=>rules.requiredRouting.mapping[name]??name));
 for(const input of request.routes){
  keys(input,['net','source','target','channelId','laneIndex','entry','exit'],'route');
  const c=channels.get(input.channelId),role=rules.requiredRouting.roles[input.net],
   net=circuit.nets.find(n=>n.name===role?.logicalName),lane=input.channelId+':'+input.laneIndex;
  need(c&&typeof input.net==='string'&&!names.has(input.net)&&integer(input.laneIndex,0,7)&&!lanes.has(lane)
   &&net?.pins?.length===2&&!differential.has(input.net)&&!rules.groundNets.has(input.net)
   &&!rules.powerNets[input.net]&&['signal','clock'].includes(rules.requiredRouting.roles[input.net]?.role),
   'Routes must be unique two-pin single-ended signal/clock nets on distinct lanes');
  names.add(input.net);lanes.add(lane);
  const widthMil=targetWidth(input.net,rules).widthMil,route={...input,widthMil};
  const source=padEnd(board,raw,input.source,input.net),target=padEnd(board,raw,input.target,input.net);
  need(source.key!==target.key&&net.pins.includes(input.source.ref+'.'+input.source.padNumber)
   &&net.pins.includes(input.target.ref+'.'+input.target.padNumber),
   'Route endpoints must cover the source-net contract');
  const old=board.lines.filter(l=>l.net===input.net);
  need(old.length>0&&old.length<=64&&old.every(l=>typeof l.id==='string'&&l.locked!==true),'Only a bounded complete unlocked existing net can be replaced');
  const connectivity=netConnectivity(board,input.net,{tol:.0002});
  need(completeNet(connectivity,board,input.net),
   'Baseline selected net must be fully connected without dangling copper');
  const entry=endpointAccess(board,route,source,c,true),exit=endpointAccess(board,route,target,c,false),f=frame(c);
  const row=c.baselineMil+input.laneIndex*c.lanePitchMil;
  const head=[entry.anchor,...entry.approach].map(f.local),tail=[...exit.approach,exit.anchor].map(f.local);
  const last=head.at(-1),first=tail[0],start=c.startMil*c.direction;
  const joinIn=[last[0]+Math.abs(row-last[1]),row],joinOut=[first[0]-Math.abs(row-first[1]),row];
  need(joinIn[0]<=start&&joinOut[0]>=start,'Channel lies behind its entry or exit; provide valid approach points');
  const baseline=[...entry.lead,...segments(input.net,[...head,joinIn,joinOut,...tail].map(f.world),c.layerId,widthMil),...exit.lead];
  const before=measure(raw,board,input.net,source.key,target.key);
  need(before.ok&&number(before.lengthMil,.6),'Baseline endpoint path cannot be measured');
  defs.push({input:route,channel:c,source,target,entry,exit,frame:f,row,start,head,tail,joinIn,joinOut,baseline,
   replaceLineIds:old.map(l=>l.id),retainedViaIds:board.vias.filter(v=>v.net===input.net).map(v=>v.id),beforeMil:before.lengthMil});
 }
 const protection=request.protection||{};
 keys(protection,['nets','lineIds','viaIds','componentRefs'],'protection');
 for(const k of Object.keys(protection))need(Array.isArray(protection[k])&&new Set(protection[k]).size===protection[k].length
  &&protection[k].every(x=>typeof x==='string'&&x.length>0),'Invalid protection inventory');
 for(const n of protection.nets||[])need(!names.has(n)&&board.components.some(c=>c.pads.some(p=>p.net===n)),'Protected net is absent or selected');
 for(const id of protection.lineIds||[])need(board.lines.some(l=>l.id===id&&!names.has(l.net)),'Protected line is absent or selected');
 for(const id of protection.viaIds||[])need(board.vias.some(v=>v.id===id),'Protected via is absent');
 for(const ref of protection.componentRefs||[])need(board.components.filter(c=>c.ref===ref).length===1,'Protected component is not unique');
 return {board,raw,circuit,request,rules,budget,defs,names,channels,base:protectedBoard(board,names),
  protectedHash:projectionHash(board,names),inputSha256:hash(circuit),nativeSha256:hash(raw),rulesSha256:hash(rules)};
}
function completeNet(connectivity,board,net){
 return connectivity.connected&&connectivity.padCount===2&&connectivity.groups.length===1
  &&connectivity.groups[0].segments.length===board.lines.filter(l=>l.net===net).length
  &&connectivity.groups[0].vias.length===board.vias.filter(v=>v.net===net).length;
}
function measure(raw,board,net,source,target){
 return netPath({...raw,pads:raw.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y,layer:p.layer===12&&p.through?1:p.layer})),
  lines:board.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil})),
  vias:board.vias.map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil}))},net,source,target);
}
function wavePoints(def,count,amplitude){
 const {channel:c,row,start}=def,points=[];
 for(let i=0;i<count;i++){
  const x=start+i*c.pitchMil,b=c.bevelMil,w=c.cellWidthMil,s=c.amplitudeSign;
  for(const [u,v]of [[0,0],[b,b],[b,amplitude-b],[2*b,amplitude],[w-2*b,amplitude],[w-b,amplitude-b],[w-b,b],[w,0]])
   points.push([q(x+u),q(row+s*v)]);
 }
 return points;
}
function buildRoute(def,count,amplitude){
 amplitude=q(amplitude);
 const {input,channel:c,frame:f}=def,waves=wavePoints(def,count,amplitude);
 return {net:input.net,source:def.source.key,target:def.target.key,channelId:c.id,laneIndex:input.laneIndex,
  layerId:c.layerId,widthMil:input.widthMil,replaceLineIds:[...def.replaceLineIds],retainedViaIds:[...def.retainedViaIds],beforeMil:def.beforeMil,
  segments:[...def.entry.lead,...segments(input.net,[...def.head,def.joinIn,...waves,def.joinOut,...def.tail].map(f.world),c.layerId,input.widthMil),...def.exit.lead],
  motif:{count,amplitudeMil:q(amplitude),baselineMil:def.row,startMil:c.startMil,pitchMil:c.pitchMil,bevelMil:c.bevelMil,
   cellWidthMil:c.cellWidthMil,axis:c.axis,direction:c.direction,amplitudeSign:c.amplitudeSign},
  wavePoints:waves.map(f.world)};
}
function replace(board,route){
 const lines=board.lines.filter(l=>l.net!==route.net),ids=new Set(lines.map(l=>l.id));
 let prefix='bundle:'+route.net+':';while(route.segments.some((_,i)=>ids.has(prefix+i)))prefix+=':';
 return {...board,lines:[...lines,...route.segments.map((l,i)=>({...l,id:prefix+i}))]};
}
function selfChecks(route,minGap){
 let parallelGap=null;
 const failures=[];
 for(let i=1;i<route.segments.length;i++){
  const a=route.segments[i-1],b=route.segments[i];if(a.layerId!==b.layerId)continue;
  if(!samePoint([a.x2,a.y2],[b.x1,b.y1])){failures.push({rule:'ORDERED_PATH_GAP',segments:[i-1,i]});continue;}
  const ax=a.x2-a.x1,ay=a.y2-a.y1,bx=b.x2-b.x1,by=b.y2-b.y1;
  const cosine=(ax*bx+ay*by)/(Math.hypot(ax,ay)*Math.hypot(bx,by));
  if(cosine<Math.SQRT1_2-.0001)failures.push({rule:'BUNDLE_BEND_45',segments:[i-1,i]});
 }
 for(let i=0;i<route.segments.length;i++)for(let j=i+2;j<route.segments.length;j++){
  const a=route.segments[i],b=route.segments[j];if(a.layerId!==b.layerId)continue;
  const distance=segmentSegmentDistance(a,b);
  if(distance<.0001)failures.push({rule:'SELF_INTERSECTION',segments:[i,j]});
  const overlap=parallelOverlap(a,b);
  if(overlap?.overlapMil>.6){
   const gap=distance-(a.widthMil+b.widthMil)/2;
   parallelGap=parallelGap===null?gap:Math.min(parallelGap,gap);
   if(gap<minGap-.0001)failures.push({rule:'SELF_RETURN_CLEARANCE',segments:[i,j],gapMil:gap,requiredMil:minGap});
  }
 }
 return {ok:!failures.length,parallelGapMil:parallelGap,failures};
}
function inChannel(route,channel){
 const r=route.widthMil/2,b=channel.bounds;
 return route.segments.filter(s=>s.layerId===channel.layerId).flatMap(s=>[[s.x1,s.y1],[s.x2,s.y2]])
  .every(([x,y])=>x-r>=b.x0-.0001&&x+r<=b.x1+.0001&&y-r>=b.y0-.0001&&y+r<=b.y1+.0001);
}
function routeChecks(ctx,board,route,expired=()=>false){
 const failures=[],def=ctx.defs.find(d=>d.input.net===route.net),c=def.channel;
 if(!inChannel(route,c))failures.push({rule:'BUNDLE_CHANNEL_BOUNDS'});
 if(route.segments.length>128)failures.push({rule:'BOUNDED_SEGMENT_COUNT'});
 for(let i=0;i<route.segments.length;i++){
  if(expired())return {ok:false,exhausted:true,failures:[{rule:'SEARCH_BUDGET_EXHAUSTED'}]};
  const s=route.segments[i],own=board.lines.filter(l=>l.net===route.net);
  const checked=checkSegment({...board,lines:board.lines.filter(l=>l!==own[i])},
   s,ctx.rules,{anchor:'none',fanoutBoard:board});
  failures.push(...checked.checks.filter(c=>c.status==='FAIL').map(c=>({...c,net:route.net})));
 }
 for(const v of board.vias.filter(v=>v.net===route.net&&!v.footprintVia)){
  if(expired())return {ok:false,exhausted:true,failures:[{rule:'SEARCH_BUDGET_EXHAUSTED'}]};
  const checked=checkVia({...board,vias:board.vias.filter(x=>x!==v)},v,ctx.rules,{fanoutBoard:board});
  failures.push(...checked.checks.filter(c=>c.status==='FAIL').map(c=>({...c,net:route.net})));
 }
 const self=selfChecks(route,c.selfGapMil);failures.push(...self.failures);
 const connectivity=netConnectivity(board,route.net,{tol:.0002});
 if(!completeNet(connectivity,board,route.net))
  failures.push({rule:'COMPLETE_NET_CONNECTIVITY'});
 const measured=measure(ctx.raw,board,route.net,def.source.key,def.target.key);
 if(!measured.ok||Math.abs(measured.lengthMil-ctx.request.target.lengthMil)>ctx.request.target.toleranceMil+.0001)
  failures.push({rule:'ENDPOINT_PATH_LENGTH',lengthMil:measured.lengthMil,targetMil:ctx.request.target.lengthMil});
 if(measured.ok&&Math.abs(measured.lengthMil-sum(route.segments))>.001)
  failures.push({rule:'PATH_SHORTCUT_OR_BRANCH',pathMil:measured.lengthMil,copperMil:sum(route.segments)});
 return {ok:!failures.length,failures,lengthMil:measured.lengthMil,selfParallelGapMil:self.parallelGapMil};
}
function publicChecks(result){return {...result,failures:result.failures.slice(0,12)};}
function motifFits(def,count,amplitude){
 const c=def.channel;
 return count===0?amplitude===0:amplitude>=c.minAmplitudeMil&&amplitude<=c.maxAmplitudeMil
  &&def.start+(count-1)*c.pitchMil+c.cellWidthMil<=def.joinOut[0]-.6;
}
function candidates(ctx,def,expired){
 const wanted=ctx.request.target.lengthMil-sum(def.baseline),c=def.channel,found=[];
 const cases=[];
 if(Math.abs(wanted)<=ctx.request.target.toleranceMil)cases.push([0,0]);
 for(let count=1;count<=c.maxWaves;count++){
  const amplitude=q((wanted/count+c.bevelMil*(8-4*Math.SQRT2))/2);
  if(!motifFits(def,count,amplitude))continue;
  cases.push([count,amplitude]);
 }
 const failures=[];let attempted=0;
 for(const [count,amplitude] of cases){
  if(expired())break;
  attempted++;
  const r=buildRoute(def,count,amplitude);
  const b=replace(ctx.base,r);
  const check=routeChecks(ctx,b,r,expired);
  if(!check.ok){failures.push(publicChecks(check));continue;}
  r.afterMil=check.lengthMil;r.selfParallelGapMil=check.selfParallelGapMil;
  found.push(r);
  if(found.length>=ctx.budget.maxCandidatesPerRoute)break;
 }
 return {routes:found,attempted,truncated:attempted<cases.length,failures:failures.slice(0,2)};
}
function finalChecks(ctx,routes,expired=()=>false){
 let board=ctx.base;
 for(const r of routes)board=replace(board,r);
 const checks=routes.map(r=>({net:r.net,...publicChecks(routeChecks(ctx,board,r,expired))}));
 const spreadMil=Math.max(...checks.map(c=>c.lengthMil))-Math.min(...checks.map(c=>c.lengthMil));
 const protectedUnchanged=projectionHash(board,ctx.names)===ctx.protectedHash;
 let minimumInterNetGapMil=null;
 for(let i=0;i<routes.length;i++)for(let j=i+1;j<routes.length;j++)for(const a of routes[i].segments)for(const b of routes[j].segments){
  if(a.layerId!==b.layerId)continue;
  const gap=segmentSegmentDistance(a,b)-(a.widthMil+b.widthMil)/2;
  minimumInterNetGapMil=minimumInterNetGapMil===null?gap:Math.min(minimumInterNetGapMil,gap);
 }
 return {ok:checks.every(c=>c.ok)&&spreadMil<=ctx.request.target.maxSpreadMil+.0001&&protectedUnchanged&&!expired(),
  checks,spreadMil,protectedUnchanged,minimumInterNetGapMil,board};
}
function stepProof(board,next,route){return {net:route.net,replaceLineIds:route.replaceLineIds,retainedViaIds:route.retainedViaIds,
 replacementSha256:hash(route.segments),virtualBeforeGeometryHash:geometryHash(board),virtualAfterGeometryHash:geometryHash(next)};}
function serialOrder(ctx,routes,expired,stats){
 const failed=new Set();
 function visit(board,mask,steps){
  if(expired()){stats.orderExhausted=true;return null;}
  if(mask===(1<<routes.length)-1)return steps;
  if(failed.has(mask))return null;
  if(stats.orderStates>=ctx.budget.maxOrderStates){stats.orderExhausted=true;return null;}
  stats.orderStates++;
  for(let i=0;i<routes.length;i++){
   if(mask&(1<<i))continue;
   const next=replace(board,routes[i]),check=routeChecks(ctx,next,routes[i],expired);
   if(!check.ok)continue;
   const tail=visit(next,mask|(1<<i),[...steps,stepProof(board,next,routes[i])]);
   if(tail)return tail;
  }
  failed.add(mask);return null;
 }
 return visit(ctx.board,0,[]);
}
function checkOrder(ctx,routes,order,expired){
 need(Array.isArray(order)&&order.length===routes.length&&new Set(order).size===routes.length
  &&order.every(net=>ctx.names.has(net)),'Execution order must cover each selected net exactly once');
 let board=ctx.board;const steps=[];
 for(const net of order){
  const route=routes.find(r=>r.net===net),next=replace(board,route),check=routeChecks(ctx,next,route,expired);
  if(!check.ok)return {steps:null,failedStep:net,check:publicChecks(check)};
  steps.push(stepProof(board,next,route));board=next;
 }
 return {steps};
}
function bindings(ctx){return {...ctx.request.binding,physicalHash:physicalHash(ctx.board,{nativePrecision:true,canonicalAngles:true}),
 nativeSha256:ctx.nativeSha256,inputSha256:ctx.inputSha256,rulesSha256:ctx.rulesSha256,requestSha256:hash(ctx.request),plannerVersion:version};}
function planSummary(ctx,routes,final,steps,stats){
 const {board,...checks}=final;
 return {schema:BUNDLE_MEANDER_SCHEMA,scope:'OFFLINE_GEOMETRY_ONLY',taskId:ctx.request.binding.taskId,
  revision:ctx.request.binding.revision,geometryHash:ctx.request.binding.geometryHash,bindings:bindings(ctx),request:structuredClone(ctx.request),
  target:structuredClone(ctx.request.target),selected:structuredClone(routes),final:checks,execution:{status:steps?'GEOMETRY_ORDER_VERIFIED':'NO_SERIAL_ORDER',
   serialOrder:steps?.map(s=>s.net)||[],steps:steps||[],
   stepHashScope:'VIRTUAL_GEOMETRY_ONLY_NOT_NATIVE_CREATION_IDS',nativeAuthorization:'NOT_GRANTED',
   note:'Recheck current geometry, exact copper ownership, review and action budget through the existing write entry before each transaction.'},
  protection:{...ctx.request.protection,allUnselectedCopperAndLayout:true,allExistingVias:true,physicalHash:ctx.protectedHash},
  alignment:ctx.request.channels.map(c=>({channelId:c.id,axis:c.axis,direction:c.direction,layerId:c.layerId,
   lanePitchMil:c.lanePitchMil,commonStartMil:c.startMil,pitchMil:c.pitchMil,cellWidthMil:c.cellWidthMil,bevelMil:c.bevelMil,turnAngleDeg:45})),
  stats,pending:['NATIVE_WRITE_READBACK','COLD_OPEN','NATIVE_DRC','ELECTRICAL_TIMING','IMPEDANCE']};
}
const seal=plan=>({...plan,planSha256:hash(plan)});
export function planBundleMeander(args){
 const ctx=prepare(args),started=performance.now(),stats={candidateCounts:{},combinations:0,orderStates:0,orderExhausted:false};
 const expired=()=>performance.now()-started>=ctx.budget.maxDurationMs;
 return withLayoutKeyCache(()=>{
  const pools=ctx.defs.map(def=>{const p=candidates(ctx,def,expired);stats.candidateCounts[def.input.net]=p.routes.length;return p;});
  const missing=ctx.defs.filter((_,i)=>!pools[i].routes.length).map(d=>d.input.net);
  if(missing.length)return {schema:BUNDLE_MEANDER_SCHEMA,scope:'OFFLINE_GEOMETRY_ONLY',ok:false,
   code:expired()?'SEARCH_BUDGET_EXHAUSTED':'NO_CHECKED_ROUTE',bindings:bindings(ctx),missing,
   selected:[],failures:pools.map((p,i)=>({net:ctx.defs[i].input.net,failures:p.failures})),stats};
  let bestFinal,answer,exhausted=false;
  function walk(index,chosen){
   if(answer)return;
   if(expired()||stats.combinations>=ctx.budget.maxCombinations){exhausted=true;return;}
   if(index===pools.length){
    stats.combinations++;const final=finalChecks(ctx,chosen,expired);if(!final.ok)return;
    bestFinal??={routes:chosen,final};
    const steps=serialOrder(ctx,chosen,expired,stats);
    if(steps)answer=planSummary(ctx,chosen,final,steps,stats);
    return;
   }
   for(const r of pools[index].routes){walk(index+1,[...chosen,r]);if(answer||exhausted)return;}
  }
  walk(0,[]);stats.elapsedMs=performance.now()-started;
  if(answer)return seal({...answer,ok:true,code:'PASS'});
  const limited=exhausted||expired()||stats.orderExhausted||pools.some(p=>p.truncated);
  if(bestFinal)return {...planSummary(ctx,bestFinal.routes,bestFinal.final,null,stats),ok:false,
   code:limited?'SEARCH_BUDGET_EXHAUSTED':'FINAL_LEGAL_NO_SERIAL_ORDER'};
  return {schema:BUNDLE_MEANDER_SCHEMA,scope:'OFFLINE_GEOMETRY_ONLY',ok:false,
   code:limited?'SEARCH_BUDGET_EXHAUSTED':'NO_CHECKED_BUNDLE',bindings:bindings(ctx),selected:[],stats};
 });
}
/** Custom candidates and generated candidates use this same final and serial checker. */
export function checkBundleMeander({routes,serialOrder:order,...args}){
 const ctx=prepare(args);
 need(Array.isArray(routes)&&routes.length===ctx.defs.length&&new Set(routes.map(r=>r.net)).size===routes.length
  &&routes.every(r=>ctx.names.has(r.net)),'Exact complete candidate bundle required');
 for(const r of routes){
  const d=ctx.defs.find(d=>d.input.net===r.net);
  keys(r,['net','source','target','channelId','laneIndex','layerId','widthMil','replaceLineIds','retainedViaIds','beforeMil',
   'segments','motif','wavePoints','afterMil','selfParallelGapMil'],'candidate');
  need(integer(r.motif?.count,0,d.channel.maxWaves)&&number(r.motif.amplitudeMil)
   &&motifFits(d,r.motif.count,r.motif.amplitudeMil),'Invalid candidate motif or available channel length');
  const expected=buildRoute(d,r.motif.count,r.motif.amplitudeMil);
  need(Object.keys(expected).every(k=>equal(expected[k],r[k])),
   'Candidate geometry, endpoint access, retained vias or exact removal scope differs from its bound motif');
 }
 return withLayoutKeyCache(()=>{
  const stats={orderStates:0,orderExhausted:false},started=performance.now(),expired=()=>performance.now()-started>=ctx.budget.maxDurationMs;
  const final=finalChecks(ctx,routes,expired);
  for(const r of routes){const check=final.checks.find(c=>c.net===r.net);if(check.exhausted)continue;
   need((r.afterMil===undefined||equal(r.afterMil,check.lengthMil))
    &&(r.selfParallelGapMil===undefined||equal(r.selfParallelGapMil,check.selfParallelGapMil)),'Candidate measurement evidence changed');}
  const ordered=final.ok&&order?checkOrder(ctx,routes,order,expired):null;
  const steps=final.ok?(order?ordered.steps:serialOrder(ctx,routes,expired,stats)):null;
  const code=expired()||stats.orderExhausted?'SEARCH_BUDGET_EXHAUSTED':!final.ok?'BUNDLE_GEOMETRY_FAILED':steps?'PASS'
   :order?'EXECUTION_ORDER_BLOCKED':'FINAL_LEGAL_NO_SERIAL_ORDER';
  return seal({...planSummary(ctx,routes,final,steps,stats),ok:code==='PASS',code,...(ordered?.failedStep?{orderFailure:ordered}:{})});
 });
}
export function verifyBundleMeanderPlan({plan,...args}){
 need(plan?.schema===BUNDLE_MEANDER_SCHEMA&&plan.ok===true&&plan.scope==='OFFLINE_GEOMETRY_ONLY','A successful bound offline bundle plan is required');
 const {planSha256,...body}=plan;need(hash(body)===planSha256,'Plan content hash changed');
 if(args.request)need(equal(args.request,plan.request),'Verification request differs from the bound plan');
 const ctx=prepare({...args,request:plan.request});
 need(equal(bindings(ctx),plan.bindings),'Plan board, native geometry, input, rules or request binding changed');
 const checked=checkBundleMeander({...args,request:plan.request,routes:plan.selected,serialOrder:plan.execution?.serialOrder});
 need(checked.ok&&['schema','scope','taskId','revision','geometryHash','bindings','request','target','final','execution','protection','alignment','pending']
  .every(k=>equal(checked[k],plan[k])),'Bound bundle or supplied execution proof no longer passes');
 return checked;
}
