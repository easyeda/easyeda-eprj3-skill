/** Functional row opportunities and local spacing, never a routability verdict. */
import {createHash} from 'node:crypto';
import {classifyBoard,netRole,isConnectorComponent} from './component-roles.mjs';
import {layoutServiceOptions} from './layout-services.mjs';
import {apiPlacementNode,geometryBox,aabbDistance,sharesPlacementFace,validBox,moveApiPads} from './placement-geometry.mjs';

const cache=new Map(),templateCache=new Map(),VERSION='functional-rows/3';
const need=(ok,message)=>{if(!ok)throw Error('layoutRegularity: '+message);};
const round=n=>Math.round(n*1e4)/1e4;
const median=xs=>[...xs].sort((a,b)=>a-b)[Math.floor(xs.length/2)];
const union=boxes=>({x0:Math.min(...boxes.map(b=>b.x0)),x1:Math.max(...boxes.map(b=>b.x1)),y0:Math.min(...boxes.map(b=>b.y0)),y1:Math.max(...boxes.map(b=>b.y1))});
const centre=(b,axis)=>(b[axis+'0']+b[axis+'1'])/2;
const coordinate=(b,axis,baseline)=>baseline==='center'?centre(b,axis):b[axis+(baseline==='min'?'0':'1')];
const critical=r=>['decoupling','crystal','clock-load'].includes(r?.role)||r?.profile?.hasClock||r?.regularityCritical
  ||r?.profile?.padCount===2&&r.profile.hasGround&&r.profile.hasRail;

export function layoutRegularityPolicy(pcb={}){
  const input=pcb.layoutRegularity;
  if(input===false)return {enabled:false,groups:[]};
  need(input===undefined||input&&typeof input==='object'&&!Array.isArray(input),'expected false or an options object');
  const p=input||{};
  need(Object.keys(p).every(k=>['enabled','visualRows','preferredGapMil','intraGroupGapMil','interGroupGapMil','toleranceMil','maxDisplacementMil','groups'].includes(k)),'unknown option');
  if(p.enabled!==undefined)need(typeof p.enabled==='boolean','enabled must be boolean');
  if(p.visualRows!==undefined)need(typeof p.visualRows==='boolean','visualRows must be boolean');
  const options=['preferredGapMil','intraGroupGapMil','interGroupGapMil','toleranceMil','maxDisplacementMil'];
  for(const k of options)if(p[k]!==undefined)need(Number.isFinite(p[k])&&p[k]>=0,k+' must be finite nonnegative mil');
  need(p.preferredGapMil===undefined||p.intraGroupGapMil===undefined,'preferredGapMil and intraGroupGapMil are aliases; specify only one');
  const groups=p.groups??[],ids=new Set();need(Array.isArray(groups),'groups must be an array');
  for(const g of groups){
    need(g&&Object.keys(g).every(k=>['id','refs','reason','axis','baseline','maxPerRow'].includes(k)),'unknown group field');
    need(typeof g.id==='string'&&g.id&&!ids.has(g.id),'unique group id required');ids.add(g.id);
    need(typeof g.reason==='string'&&g.reason.trim(),'functional evidence required');
    need(Array.isArray(g.refs)&&g.refs.length>=2&&g.refs.length<=8&&new Set(g.refs).size===g.refs.length&&g.refs.every(r=>typeof r==='string'&&r),'2..8 unique actual refs required');
    need(g.axis===undefined||['x','y'].includes(g.axis),'axis must be x or y');
    need(g.baseline===undefined||['min','max','center'].includes(g.baseline),'invalid baseline');
    need(g.maxPerRow===undefined||Number.isInteger(g.maxPerRow)&&g.maxPerRow>=2&&g.maxPerRow<=8,'maxPerRow must be 2..8');
  }
  return {enabled:p.enabled!==false,visualRows:p.visualRows!==false,groups,...Object.fromEntries(options.filter(k=>p[k]!==undefined).map(k=>[k,p[k]]))};
}

/** Spatial neighborhoods describe an alignment opportunity, never an electrical owner. */
function localVisualRows({components,nodes,passive,roles,bounded,scale,preferredGapMil,interGroupGapMil,seen}){
  const anchors=components.filter(c=>!passive(c)&&(c.pads||[]).length>=3&&validBox(nodes.get(c.ref).box));
  const zones=new Map(),radius=Math.max(scale*8,interGroupGapMil*4);
  for(const c of components.filter(passive)){
    const n=nodes.get(c.ref);if(!validBox(n.box))continue;
    if(Math.max(n.box.x1-n.box.x0,n.box.y1-n.box.y0)>Math.max(scale*5,preferredGapMil*4))continue;
    const nearby=anchors.filter(a=>sharesPlacementFace(n,nodes.get(a.ref)))
      .map(a=>({a,n:nodes.get(a.ref),distance:aabbDistance(n.box,nodes.get(a.ref).box)}))
      .filter(a=>a.distance<=radius).sort((a,b)=>a.distance-b.distance||a.a.ref.localeCompare(b.a.ref));
    if(!nearby.length)continue;
    const a=nearby[0],dx=centre(n.box,'x')-centre(a.n.box,'x'),dy=centre(n.box,'y')-centre(a.n.box,'y');
    const side=Math.abs(dx)/(a.n.box.x1-a.n.box.x0)>=Math.abs(dy)/(a.n.box.y1-a.n.box.y0)?(dx<0?'west':'east'):(dy<0?'south':'north');
    const key=[a.a.ref,side,n.layer].join(':');
    if(!zones.has(key))zones.set(key,{spatialAnchor:a.a.ref,side,axis:['west','east'].includes(side)?'y':'x',refs:[]});
    zones.get(key).refs.push(c.ref);
  }
  const groups=[];
  for(const zone of zones.values()){
    const axis=zone.axis,cross=axis==='x'?'y':'x';
    const ordered=zone.refs.sort((a,b)=>centre(nodes.get(a).box,axis)-centre(nodes.get(b).box,axis)||a.localeCompare(b));
    const clusters=[];let cluster=[];
    for(const ref of ordered){
      const box=nodes.get(ref).box,previous=cluster.length?nodes.get(cluster.at(-1)).box:null;
      const boxes=[...cluster.map(r=>nodes.get(r).box),box],centres=boxes.map(b=>centre(b,cross));
      if(previous&&(box[axis+'0']-previous[axis+'1']>Math.max(scale*4,preferredGapMil*3)
        ||Math.max(...centres)-Math.min(...centres)>Math.max(scale*6,interGroupGapMil*3)
        ||union(boxes)[axis+'1']-union(boxes)[axis+'0']>Math.max(scale*12,interGroupGapMil*6))){clusters.push(cluster);cluster=[];}
      cluster.push(ref);
    }
    if(cluster.length)clusters.push(cluster);
    for(const refs of clusters){
      // Balanced short runs avoid a long decorative line and a singleton tail.
      const chunks=Math.ceil(refs.length/5),size=Math.ceil(refs.length/chunks);
      for(let i=0;i<refs.length;i+=size){
        const members=refs.slice(i,i+size);if(members.length<2)continue;
        const signature=[...members].sort().join('|');if(seen.has(signature))continue;seen.add(signature);
        const blockedRefs=members.filter(ref=>critical(roles.get(ref))&&!bounded(ref));
        groups.push({id:'visual:'+createHash('sha256').update(signature+':'+axis).digest('hex').slice(0,12),refs:members,axis,
          spatialAnchor:zone.spatialAnchor,side:zone.side,basis:'LOCAL_GEOMETRY_ALIGNMENT',electricalOwnership:'NOT_INFERRED',
          reason:'Nearby small passives on one physical side; compare a short local baseline without assigning electrical ownership',
          maxPerRow:5,maxDisplacementMil:Math.max(scale*4,preferredGapMil*2),eligible:blockedRefs.length===0,blockedRefs});
      }
    }
  }
  return groups;
}

/** Cache includes poses, real geometry, nets, metadata and every policy input. */
export function createLayoutRegularityContext(board,circuit={},rules={}){
  const key=createHash('sha256').update(JSON.stringify({version:VERSION,components:board.components,outline:board.outline,pcb:circuit.pcb,metadata:circuit.components,nets:circuit.nets,gap:rules.componentGapMil})).digest('hex');
  if(cache.has(key))return {...cache.get(key),cache:{status:'HIT',key}};
  const pcb=circuit.pcb||{},policy=layoutRegularityPolicy(pcb),components=board.components||[],by=new Map(components.map(c=>[c.ref,c]));
  need(by.size===components.length,'duplicate component identity');
  const nodes=new Map(components.map(c=>[c.ref,apiPlacementNode(c)])),roles=classifyBoard(board,circuit).byRef,metadata=new Map((circuit.components||[]).map(c=>[c.ref,c]));
  for(const c of components){const m=metadata.get(c.ref)||{},text=[m.role,m.purpose,m.sourceName,...(c.pads||[]).map(p=>p.net)].filter(Boolean).join(' ');
    if(['decoupling','crystal','clock-load'].includes(m.role)||/feedback|VSENSE|VCAP|bootstrap|compensation|反馈|补偿|自举/i.test(text)||/(?:^|[ _/])FB(?:$|[ _/])/i.test(text))roles.get(c.ref).regularityCritical=true;
  }
  const services=layoutServiceOptions(pcb,[...by.keys()]),groups=[],unresolved=[],seen=new Set();
  const sizes=[...nodes.values()].filter(n=>validBox(n.box)).map(n=>Math.min(n.box.x1-n.box.x0,n.box.y1-n.box.y0));
  const gap=rules.componentGapMil??pcb.componentGapMil??40,scale=sizes.length?median(sizes):gap;
  const preferredGapMil=Math.max(gap,policy.intraGroupGapMil??policy.preferredGapMil??gap+scale*.5);
  const interGroupGapMil=Math.max(preferredGapMil,policy.interGroupGapMil??Math.max(preferredGapMil*2,gap+scale));
  const endpoint=key=>{const i=key.lastIndexOf('.');return by.get(key.slice(0,i))?.pads?.find(p=>String(p.padNumber)===key.slice(i+1));};
  const bounded=ref=>services.some(g=>(g.links||[]).some(l=>{
    const ends=[l.from,l.to],refs=ends.map(p=>p.slice(0,p.lastIndexOf('.'))),pads=ends.map(endpoint);
    return refs.includes(ref)&&refs.includes(g.anchor)&&pads.every(p=>p?.net)&&pads[0].net===pads[1].net&&netRole(pads[0].net,pcb)!=='ground';
  })||(g.series||[]).some(s=>s.ref===ref));
  const passive=c=>{const m=metadata.get(c.ref)||c,text=[m.role,m.part,m.value,m.footprint].filter(Boolean).join(' ');
    return !isConnectorComponent(m)&&new Set((c.pads||[]).map(p=>String(p.padNumber))).size===2
      &&(/resistor|capacitor|[RC]0[2468]0[2356]|[RC]0805/i.test(text)||['resistor','capacitor','decoupling','clock-load'].includes(m.role)||['resistor','capacitor','decoupling','clock-load'].includes(roles.get(c.ref)?.role));};
  const add=(g,explicit=false)=>{
    for(const ref of g.refs)need(by.has(ref),'unknown group ref: '+ref);
    const eligible=g.refs.filter(ref=>{const c=by.get(ref),n=nodes.get(ref);
      if(!validBox(n.box)){unresolved.push({ref,group:g.id,reason:'MISSING_MEASURED_ENVELOPE'});return false;}
      if(critical(roles.get(ref))&&!bounded(ref)){unresolved.push({ref,group:g.id,reason:'CRITICAL_SERVICE_LIMIT_REQUIRED'});return false;}
      return explicit||passive(c);
    });
    if(eligible.length<2)return;
    if(eligible.length>8){unresolved.push({group:g.id,refs:eligible,reason:'SPLIT_FUNCTIONAL_GROUP_REQUIRED'});return;}
    const faces=new Set(eligible.map(ref=>nodes.get(ref).layer));
    if(faces.size!==1){unresolved.push({group:g.id,reason:'MIXED_COMPONENT_FACES'});return;}
    const signature=[...eligible].sort().join('|');if(seen.has(signature))return;seen.add(signature);
    groups.push({...g,refs:eligible});
  };
  if(policy.enabled){
    for(const g of policy.groups)add({...g,basis:'DECLARED_FUNCTIONAL_GROUP'},true);
    for(const g of services)add({id:'service:'+g.id,refs:g.members.filter(r=>r!==g.anchor),anchor:g.anchor,reason:g.reason,basis:'DECLARED_PAD_SERVICE'});
    const netRefs=new Map();for(const c of components)for(const p of c.pads||[])if(p.net&&['signal','clock'].includes(netRole(p.net,pcb))){
      if(!netRefs.has(p.net))netRefs.set(p.net,new Set());netRefs.get(p.net).add(c.ref);
    }
    const automatic=new Map();
    for(const c of components.filter(passive)){
      const owners=new Set();
      for(const p of c.pads||[]){const refs=netRefs.get(p.net);if(!refs||refs.size>8)continue;
        for(const ref of refs)if(ref!==c.ref&&!passive(by.get(ref))&&(by.get(ref).pads||[]).length>=3)owners.add(ref);
      }
      if(owners.size!==1){unresolved.push({ref:c.ref,reason:owners.size?'AMBIGUOUS_SIGNAL_OWNER':'NO_UNIQUE_NON_RAIL_OWNER',owners:[...owners]});continue;}
      const anchor=[...owners][0],a=nodes.get(anchor),n=nodes.get(c.ref);if(!a.box||!n.box)continue;
      const dx=c.x-centre(a.box,'x'),dy=c.y-centre(a.box,'y'),side=Math.abs(dx)/(a.box.x1-a.box.x0)>=Math.abs(dy)/(a.box.y1-a.box.y0)?(dx<0?'west':'east'):(dy<0?'south':'north');
      const id='topology:'+anchor+':'+side;if(!automatic.has(id))automatic.set(id,{id,anchor,refs:[],reason:'Unique non-rail signal owner and same physical side; ownership remains heuristic',basis:'NON_RAIL_TOPOLOGY'});automatic.get(id).refs.push(c.ref);
    }
    for(const g of automatic.values()){
      // A large IC can serve several distant modules on one side. Never join
      // them into a decorative row merely because the owner happens to match.
      const remaining=new Set(g.refs);let cluster=0;
      while(remaining.size){const refs=[remaining.values().next().value];remaining.delete(refs[0]);
        for(let i=0;i<refs.length;i++)for(const ref of [...remaining])if(aabbDistance(nodes.get(refs[i]).box,nodes.get(ref).box)<=Math.max(scale*6,preferredGapMil*4)){refs.push(ref);remaining.delete(ref);}
        add({...g,id:g.id+':'+cluster++,refs});
      }
    }
  }
  const related=new Map(components.map(c=>[c.ref,new Set()]));
  for(const refs of [...groups.map(g=>g.refs),...services.map(g=>g.members)])for(const ref of refs)for(const other of refs)if(ref!==other)related.get(ref).add(other);
  const visualGroups=policy.enabled&&policy.visualRows?localVisualRows({components,nodes,passive,roles,bounded,scale,preferredGapMil,interGroupGapMil,seen}):[];
  const visualPeers=new Map(components.map(c=>[c.ref,new Set()]));
  for(const g of visualGroups)if(g.eligible)for(const ref of g.refs)for(const other of g.refs)if(ref!==other)visualPeers.get(ref).add(other);
  const arrangementGroups=[...groups,...visualGroups.filter(g=>g.eligible)];
  const terminalIndex=new Map();for(const c of components)for(const pad of c.pads||[])if(pad.net){
    if(!terminalIndex.has(pad.net))terminalIndex.set(pad.net,[]);terminalIndex.get(pad.net).push({ref:c.ref,pad});
  }
  const result={version:VERSION,key,enabled:policy.enabled,policy,pcb,groups,visualGroups,arrangementGroups,unresolved,nodes,by,roles,related,visualPeers,terminalIndex,scale,preferredGapMil,interGroupGapMil,toleranceMil:policy.toleranceMil??Math.max(.02,scale*.05),
    maxDisplacementMil:policy.maxDisplacementMil??Math.max(scale*4,preferredGapMil*4)};
  if(cache.size>=8)cache.delete(cache.keys().next().value);cache.set(key,result);
  return {...result,cache:{status:'MISS',key}};
}

export function measureFunctionalRow(context,group,poses={}){
  const items=group.refs.map(ref=>{const n=context.nodes.get(ref),p=poses[ref]||n;return {...p,ref,box:geometryBox(n.geometry,{...n,...p})};});
  const padAngles=items.flatMap(i=>{
    const pads=[...new Map((context.by.get(i.ref).pads||[]).map(p=>[String(p.padNumber),p])).values()];
    if(pads.length!==2||Math.hypot(pads[1].x-pads[0].x,pads[1].y-pads[0].y)<.001)return [];
    return [Math.atan2(pads[1].y-pads[0].y,pads[1].x-pads[0].x)+(i.rotation-context.nodes.get(i.ref).rotation)*Math.PI/180];
  });
  const orientationCostMil=context.scale*Math.min(padAngles.reduce((s,a)=>s+Math.abs(Math.sin(a)),0),padAngles.reduce((s,a)=>s+Math.abs(Math.cos(a)),0));
  let best=null;
  for(const axis of group.axis?[group.axis]:['x','y'])for(const baseline of group.baseline?[group.baseline]:['center','min','max']){
    for(const rows of group.rows?[group.rows]:rowShapes(context,group,axis)){
      const cross=axis==='x'?'y':'x',by=new Map(items.map(i=>[i.ref,i]));
      const lanes=rows.map(refs=>{
        const ordered=refs.map(r=>by.get(r)).sort((a,b)=>centre(a.box,axis)-centre(b.box,axis)||a.ref.localeCompare(b.ref));
        const values=ordered.map(i=>coordinate(i.box,cross,baseline)),gaps=ordered.slice(1).map((i,j)=>i.box[axis+'0']-ordered[j].box[axis+'1']);
        return {refs:ordered.map(i=>i.ref),box:union(ordered.map(i=>i.box)),baselineErrorMil:Math.max(...values)-Math.min(...values),gaps};
      }).sort((a,b)=>centre(a.box,cross)-centre(b.box,cross));
      const gaps=lanes.flatMap(l=>l.gaps),laneGaps=lanes.slice(1).map((l,i)=>l.box[cross+'0']-lanes[i].box[cross+'1']);
      const baselineErrorMil=Math.max(...lanes.map(l=>l.baselineErrorMil)),gapSpreadMil=gaps.length?Math.max(...gaps)-Math.min(...gaps):0;
      const compactnessCostMil=gaps.reduce((s,g)=>s+Math.abs(g-context.preferredGapMil),0)+laneGaps.reduce((s,g)=>s+Math.abs(g-context.interGroupGapMil),0);
      const laneCenterErrorMil=lanes.length>1?Math.max(...lanes.map(l=>centre(l.box,axis)))-Math.min(...lanes.map(l=>centre(l.box,axis))):0;
      const costMil=lanes.reduce((s,l)=>s+l.baselineErrorMil,0)+gapSpreadMil+compactnessCostMil+laneCenterErrorMil+orientationCostMil;
      if(!best||costMil<best.costMil)best={axis,baseline,baselineErrorMil,gapsMil:gaps,gapSpreadMil,compactnessCostMil,orientationCostMil,laneCenterErrorMil,laneGapsMil:laneGaps,
        rowCount:lanes.length,rows:lanes.map(l=>l.refs),costMil,refs:lanes.flatMap(l=>l.refs)};
    }
  }
  return best;
}

function rowShapes(context,group,axis){
  const cross=axis==='x'?'y':'x',n=group.refs.length;
  const caps=group.maxPerRow?[Math.min(n,group.maxPerRow)]:[...new Set([n,...(n>=4?[Math.ceil(n/2)]:[]),...(n>=6?[3]:[])])];
  return caps.map(cap=>{
    const refs=[...group.refs].sort((a,b)=>centre(context.nodes.get(a).box,cross)-centre(context.nodes.get(b).box,cross)||a.localeCompare(b)),rows=[];
    for(let i=0;i<n;i+=cap)rows.push(refs.slice(i,i+cap).sort((a,b)=>centre(context.nodes.get(a).box,axis)-centre(context.nodes.get(b).box,axis)||a.localeCompare(b)));
    return rows;
  });
}

function spacing(context,target,pose,box){
  return [...context.nodes.values()].filter(n=>n.ref!==target.ref&&n.box&&sharesPlacementFace(pose,n)).map(n=>{
    const service=context.related.get(target.ref)?.has(n.ref),visual=context.visualPeers.get(target.ref)?.has(n.ref);
    return {ref:n.ref,gapMil:aabbDistance(box,n.box),kind:service?'INTRA_GROUP':visual?'VISUAL_ALIGNMENT':'INTER_GROUP',
      preferredGapMil:service||visual?context.preferredGapMil:context.interGroupGapMil};
  }).filter(n=>n.gapMil<n.preferredGapMil);
}

/** Report actual non-rail terminal distances without guessing a service from shared rails. */
export function visualEndpointReview(context,group,poses={}){
  if(group.basis!=='LOCAL_GEOMETRY_ALIGNMENT')return null;
  const endpoints=[];let unboundPads=0;
  for(const ref of group.refs){
    const c=context.by.get(ref),p=poses[ref],moved=p?moveApiPads(c,{x:p.x,y:p.y,rotationDeg:p.rotation??c.rotationDeg,layerId:p.layer??c.layerId}):c.pads;
    for(let i=0;i<(c.pads||[]).length;i++){const pad=c.pads[i];
      if(!pad.net||!['signal','clock'].includes(netRole(pad.net,context.pcb||{})))continue;
      const peers=(context.terminalIndex.get(pad.net)||[]).filter(other=>other.ref!==ref);
      if(!peers.length){unboundPads++;continue;}
      for(const {ref:toRef,pad:to} of peers){
        const other=context.by.get(toRef),otherPose=poses[toRef],next=otherPose?moveApiPads(other,{x:otherPose.x,y:otherPose.y,rotationDeg:otherPose.rotation,layerId:otherPose.layer})[other.pads.indexOf(to)]:to;
        if(![pad.x,pad.y,moved[i]?.x,moved[i]?.y,to.x,to.y,next?.x,next?.y].every(Number.isFinite)){unboundPads++;continue;}
        const beforeMil=Math.hypot(pad.x-to.x,pad.y-to.y),afterMil=Math.hypot(moved[i].x-next.x,moved[i].y-next.y);
        endpoints.push({from:ref+'.'+pad.padNumber,to:toRef+'.'+to.padNumber,beforeMil,afterMil,increaseMil:afterMil-beforeMil});
      }
    }
  }
  return {electricalOwnership:'NOT_INFERRED',status:'TERMINAL_DISTANCE_REVIEW_ONLY',endpoints,unboundPads,
    maxIncreaseMil:Math.max(0,...endpoints.map(e=>e.increaseMil)),scope:'Distances do not establish service role, critical loops, or routability'};
}

export function assessRegularityPlacement(context,target,param){
  if(!context.enabled)return {configured:false,costMil:0,groups:[],crowding:[]};
  const node=context.nodes.get(target.ref),pose={...node,x:param.x,y:param.y,rotation:param.rotationDeg??node.rotation,layer:param.layerId??node.layer};
  const box=geometryBox(node.geometry,pose);if(!box)return {configured:true,costMil:0,status:'NOT_VERIFIED',groups:[],crowding:[]};
  const groups=context.arrangementGroups.filter(g=>g.refs.includes(target.ref)).map(g=>({id:g.id,basis:g.basis,...measureFunctionalRow(context,g,{[target.ref]:pose}),endpointReview:visualEndpointReview(context,g,{[target.ref]:pose})}));
  const crowding=spacing(context,target,pose,box);
  const crowdingCostMil=critical(context.roles.get(target.ref))&&!context.arrangementGroups.some(g=>g.refs.includes(target.ref))?0:crowding.reduce((s,n)=>s+n.preferredGapMil-n.gapMil,0);
  const alignmentCostMil=groups.reduce((s,g)=>s+g.costMil,0);
  return {configured:true,costMil:alignmentCostMil+crowdingCostMil,alignmentCostMil,crowdingCostMil,preferredGapMil:context.preferredGapMil,interGroupGapMil:context.interGroupGapMil,groups,crowding,
    scope:'Soft envelope spacing and functional baselines only; service, escapes and electrical limits take priority'};
}

/** Exact envelope baselines supplement radial samples; no board-wide R/C row. */
export function regularityPlacementSamples(context,target,angles,{limit=96}={}){
  const result=[],seen=new Set(),n=context.nodes.get(target.ref);if(!context.enabled)return result;
  const put=(x,y,rotationDeg,group)=>{const k=[round(x),round(y),rotationDeg].join(':');
    if(seen.has(k)||result.length>=limit||Math.hypot(x-target.x,y-target.y)>Math.min(context.maxDisplacementMil,group.maxDisplacementMil??Infinity))return;
    if(group.basis==='LOCAL_GEOMETRY_ALIGNMENT'){
      const anchor=context.nodes.get(group.spatialAnchor).box,axis=['west','east'].includes(group.side)?'x':'y',sign=['west','south'].includes(group.side)?-1:1;
      if(sign*(centre(geometryBox(n.geometry,{...n,x,y,rotation:rotationDeg}),axis)-centre(anchor,axis))<=0)return;
    }
    seen.add(k);result.push({x:round(x),y:round(y),rotationDeg,group:group.id});};
  for(const g of context.arrangementGroups.filter(g=>g.refs.includes(target.ref)))for(const ref of g.refs.filter(r=>r!==target.ref)){
    const peer=context.nodes.get(ref);
    for(const rotationDeg of angles)for(const axis of g.axis?[g.axis]:['x','y'])for(const baseline of g.baseline?[g.baseline]:['center','min','max']){
      const cross=axis==='x'?'y':'x',local=geometryBox(n.geometry,{...n,x:0,y:0,rotation:rotationDeg});
      const crossValue=coordinate(peer.box,cross,baseline)-coordinate(local,cross,baseline);
      for(const direction of [-1,1]){const value=direction<0?peer.box[axis+'0']-context.preferredGapMil-local[axis+'1']:peer.box[axis+'1']+context.preferredGapMil-local[axis+'0'];
        put(axis==='x'?value:crossValue,axis==='y'?value:crossValue,rotationDeg,g);
      }
    }
  }
  return result;
}

/** Compare a frozen group; moving across an owner boundary cannot erase its cost. */
export function assessFunctionalGroup(context,group,poses={}){
  const nodes=new Map(context.nodes);
  for(const [ref,p] of Object.entries(poses)){const n=nodes.get(ref);nodes.set(ref,{...n,...p,box:geometryBox(n.geometry,{...n,...p})});}
  const final={...context,nodes},crowding=[],seen=new Set();
  for(const ref of group.refs){const n=nodes.get(ref);
    for(const pair of spacing(final,n,n,n.box)){const k=[ref,pair.ref].sort().join('|');if(seen.has(k))continue;seen.add(k);crowding.push({from:ref,...pair});}
  }
  const row=measureFunctionalRow(context,group,poses),crowdingCostMil=crowding.reduce((s,p)=>s+p.preferredGapMil-p.gapMil,0);
  const affectedGroups=context.arrangementGroups.filter(g=>g.id!==group.id&&g.refs.some(ref=>group.refs.includes(ref)))
    .map(g=>({id:g.id,...measureFunctionalRow(context,g,poses)}));
  return {costMil:row.costMil+affectedGroups.reduce((s,g)=>s+g.costMil,0)+crowdingCostMil,row,affectedGroups,crowdingCostMil,crowding,endpointReview:visualEndpointReview(context,group,poses)};
}

/** Finite row/column, two-lane, individual-axis and obstacle-shift alternatives. */
export function functionalRowTemplates(context,group){
  if(group.eligible===false)return [];
  const cacheKey=context.key+':'+JSON.stringify(group);
  if(templateCache.has(cacheKey))return structuredClone(templateCache.get(cacheKey));
  const original=union(group.refs.map(r=>context.nodes.get(r).box)),templates=[],seen=new Set(),before=assessFunctionalGroup(context,group);
  const alignedAngle=(ref,axis,flip)=>{
    const n=context.nodes.get(ref),pads=[...new Map((context.by.get(ref).pads||[]).map(p=>[String(p.padNumber),p])).values()],a=pads[0],b=pads[1];
    const localAxis=a&&b&&Math.hypot(b.x-a.x,b.y-a.y)>.001?Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI-n.rotation:0;
    const desired=axis==='x'?0:90,angles=[0,90,180,270];
    const error=r=>Math.abs(Math.sin((localAxis+r-desired)*Math.PI/180));
    angles.sort((a,b)=>(Math.abs(error(a)-error(b))>1e-9?error(a)-error(b):0)||Math.abs((((a-n.rotation)%360)+540)%360-180)-Math.abs((((b-n.rotation)%360)+540)%360-180));
    return (angles[0]+flip)%360;
  };
  for(const axis of group.axis?[group.axis]:['x','y'])for(const rows of rowShapes(context,group,axis))for(const baseline of group.baseline?[group.baseline]:['center','min','max'])
    for(const orientation of ['current','longitudinal','transverse','longitudinal-flipped','transverse-flipped'])for(const gap of [context.preferredGapMil,context.preferredGapMil*1.5]){
    const cross=axis==='x'?'y':'x',poses={},lanes=[];let laneCursor=0;
    for(const refs of rows){
      const local=refs.map(ref=>{const n=context.nodes.get(ref),rotation=orientation==='current'?n.rotation:alignedAngle(ref,orientation.startsWith('longitudinal')?axis:cross,orientation.endsWith('flipped')?180:0);
        return {ref,n,rotation,box:geometryBox(n.geometry,{...n,x:0,y:0,rotation})};});
      const total=local.reduce((s,l)=>s+l.box[axis+'1']-l.box[axis+'0'],0)+gap*(refs.length-1);let cursor=centre(original,axis)-total/2;
      for(const l of local){const a=cursor-l.box[axis+'0'],b=-coordinate(l.box,cross,baseline);
        poses[l.ref]={x:axis==='x'?a:b,y:axis==='y'?a:b,rotation:l.rotation,layer:l.n.layer};cursor+=l.box[axis+'1']-l.box[axis+'0']+gap;}
      const box=union(local.map(l=>geometryBox(l.n.geometry,poses[l.ref]))),shift=laneCursor-box[cross+'0'];
      for(const ref of refs)poses[ref][cross]+=shift;
      laneCursor+=box[cross+'1']-box[cross+'0']+context.interGroupGapMil;lanes.push(refs);
    }
    const packed=union(group.refs.map(ref=>geometryBox(context.nodes.get(ref).geometry,poses[ref]))),shift=centre(original,cross)-centre(packed,cross);
    for(const p of Object.values(poses))p[cross]+=shift;
    const packedBox=union(group.refs.map(ref=>geometryBox(context.nodes.get(ref).geometry,poses[ref]))),step=Math.max(context.scale*2,context.interGroupGapMil);
    const offsets=[[0,0],[-step,0],[step,0],[0,-step],[0,step]];
    if(group.basis==='LOCAL_GEOMETRY_ALIGNMENT'){
      const anchor=context.nodes.get(group.spatialAnchor).box;
      // Small local shifts can preserve terminal distances where a full step would hit the anchor.
      for(const fraction of [.25,.5]){
        const dx=Math.sign(centre(anchor,'x')-centre(packedBox,'x'))*step*fraction,dy=Math.sign(centre(anchor,'y')-centre(packedBox,'y'))*step*fraction;
        offsets.push([dx,0],[0,dy],[dx,dy]);
      }
    }
    const obstacles=[...context.nodes.values()].filter(n=>!group.refs.includes(n.ref)&&n.box&&sharesPlacementFace(context.nodes.get(group.refs[0]),n)&&aabbDistance(packedBox,n.box)<context.interGroupGapMil)
      .sort((a,b)=>aabbDistance(packedBox,a.box)-aabbDistance(packedBox,b.box)||a.ref.localeCompare(b.ref)).slice(0,4);
    for(const n of obstacles){
      const margin=context.interGroupGapMil;
      offsets.push([n.box.x0-margin-packedBox.x1,0],[n.box.x1+margin-packedBox.x0,0],[0,n.box.y0-margin-packedBox.y1],[0,n.box.y1+margin-packedBox.y0]);
    }
    for(const [dx,dy] of offsets){
      const moved=Object.fromEntries(Object.entries(poses).map(([ref,p])=>[ref,{...p,x:round(p.x+dx),y:round(p.y+dy)}]));
      if(group.refs.some(ref=>{const p=moved[ref],n=context.nodes.get(ref);return Math.hypot(p.x-n.x,p.y-n.y)>Math.min(context.maxDisplacementMil,group.maxDisplacementMil??Infinity)+.0001;}))continue;
      if(group.basis==='LOCAL_GEOMETRY_ALIGNMENT'){
        const anchor=context.nodes.get(group.spatialAnchor).box,sideAxis=['west','east'].includes(group.side)?'x':'y',sign=['west','south'].includes(group.side)?-1:1;
        if(group.refs.some(ref=>sign*(centre(geometryBox(context.nodes.get(ref).geometry,moved[ref]),sideAxis)-centre(anchor,sideAxis))<=0))continue;
      }
      const key=JSON.stringify(moved);if(seen.has(key))continue;seen.add(key);
      const shape={...group,axis,baseline,rows:lanes},after=assessFunctionalGroup(context,shape,moved);
      const rowRegressions=after.affectedGroups.filter(g=>{const old=before.affectedGroups.find(a=>a.id===g.id);return old&&
        (old.baselineErrorMil<=context.toleranceMil&&g.baselineErrorMil>context.toleranceMil
        ||old.costMil<=context.toleranceMil&&g.costMil>context.toleranceMil);}).map(g=>g.id);
      templates.push({axis,baseline,rows:lanes,gapMil:gap,orientation,offset:{x:dx,y:dy},poses:moved,before,after,rowRegressions,
        estimatedImprovementMil:before.costMil-after.costMil,displacementMil:group.refs.reduce((s,ref)=>s+Math.hypot(moved[ref].x-context.nodes.get(ref).x,moved[ref].y-context.nodes.get(ref).y),0)});
    }
  }
  const reviewFailure=t=>t.after.endpointReview&&(t.after.endpointReview.unboundPads||t.after.endpointReview.maxIncreaseMil>.15)?1:0;
  templates.sort((a,b)=>reviewFailure(a)-reviewFailure(b)||b.estimatedImprovementMil-a.estimatedImprovementMil||a.displacementMil-b.displacementMil);
  if(templateCache.size>=16)templateCache.delete(templateCache.keys().next().value);
  templateCache.set(cacheKey,structuredClone(templates));
  return templates;
}

export function auditFunctionalRegularity(context){
  const groups=context.groups.map(g=>({id:g.id,refs:g.refs,basis:g.basis,reason:g.reason,...measureFunctionalRow(context,g)}));
  const visualGroups=context.visualGroups.map(g=>({...g,...measureFunctionalRow(context,g),endpointReview:visualEndpointReview(context,g),
    status:g.eligible?'GEOMETRIC_OPPORTUNITY_ONLY':'CRITICAL_ENDPOINT_LIMIT_REQUIRED'}));
  const issues=groups.filter(g=>g.costMil>context.toleranceMil).map(g=>({group:g.id,reason:'ROW_OR_SPACING_OPPORTUNITY',costMil:g.costMil}));
  const visualIssues=visualGroups.filter(g=>g.costMil>context.toleranceMil).map(g=>({group:g.id,reason:'LOCAL_VISUAL_ALIGNMENT_OPPORTUNITY',costMil:g.costMil,eligible:g.eligible,blockedRefs:g.blockedRefs}));
  const densePairs=[],seen=new Set();
  if(context.enabled)for(const n of context.nodes.values())if(n.box)for(const p of spacing(context,n,n,n.box)){
    const key=[n.ref,p.ref].sort().join('|');if(seen.has(key))continue;seen.add(key);densePairs.push({from:n.ref,...p,criticalServiceReview:critical(context.roles.get(n.ref))||critical(context.roles.get(p.ref))});
  }
  return {version:VERSION,cache:context.cache,groups,issues,visualGroups,visualIssues,densePairs,unresolved:context.unresolved,
    coverage:{components:context.nodes.size,groupedRefs:new Set(groups.flatMap(g=>g.refs)).size,visualOpportunityRefs:new Set(visualGroups.flatMap(g=>g.refs)).size,
      actionableVisualRefs:new Set(visualGroups.filter(g=>g.eligible).flatMap(g=>g.refs)).size,pendingVisualRefs:new Set(visualGroups.flatMap(g=>g.blockedRefs)).size,unresolvedCount:context.unresolved.length},
    preferredGapMil:context.preferredGapMil,interGroupGapMil:context.interGroupGapMil,toleranceMil:context.toleranceMil,status:'ADVISORY_NOT_ROUTABILITY_PROOF'};
}

export function auditNativeRegularity(nodes,circuit){
  const board={components:nodes.map(n=>({ref:n.ref,componentId:n.id,x:n.x,y:n.y,rotationDeg:n.rotation,layerId:n.layer,nativePlacementGeometry:n.geometry,
    pads:(n.pads||[]).map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y,padNumber:p.num??p.k?.split(':').at(-1),rotationDeg:p.ang??0,layerId:p.layer,w:p.hw*2,h:p.hh*2}))}))};
  return auditFunctionalRegularity(createLayoutRegularityContext(board,circuit));
}
