/** Bounded add-only bridges and evidence-based neighbour selection. Full-board evaluation is mandatory. */
import {pcbRoute,distSegSeg,copperChangeFits,copperViaFits} from './p2-pcbmaze.mjs';
import {brokenSignalNets} from './pcb-connectivity.mjs';
import {retainCopperTopology} from './pcb-finishing-guard.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
import {pcbRules} from './pcb-rules.mjs';
const paired=args=>new Set((args.dpPairs||[]).flat());
const pending=(args,proof)=>proof.violations.filter(v=>v.rule==='ENDPOINT_CONNECTIVITY').sort((a,b)=>Number((args.priorityNets||[]).includes(b.net))-Number((args.priorityNets||[]).includes(a.net))||(b.groups?.length??2)-(a.groups?.length??2)||a.net.localeCompare(b.net));
/** Only selected failed nets may gain a landing. A through target always has a real, checked via. */
export function planRepairLandings(args,{routingPads=args.pads,lines=[],vias=[],reservedLines=[],focus,selected=[]}={}){
  const pads=routingPads.map(p=>({...p})),addedLines=[],addedVias=[],landings=[],unplanned=[];
  const forbidden=new Set([args.groundNet,...(args.protectedNets||[]),...paired(args)]);
  const selectedSet=new Set(selected),diameter=Math.ceil(pcbRules.viaDiameter*100)/100,holeDiameter=Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100);
  for(const stem of args.fanoutPlan?.stems||[]){
    if(stem.kind!=='SIGNAL_STEM'||stem.net!==focus||!selectedSet.has(stem.net)||forbidden.has(stem.net))continue;
    const last=stem.parts.at(-1),index=pads.findIndex(p=>p.k===stem.pad&&p.anchorOnly);if(!last||index<0||pads[index].through)continue;
    const length=Math.hypot(last.x2-last.x1,last.y2-last.y1);if(!length)continue;let chosen;
    for(const extensionMil of [0,diameter,2*diameter,3*diameter]){
      const x=last.x2+(last.x2-last.x1)/length*extensionMil,y=last.y2+(last.y2-last.y1)/length*extensionMil;
      const via={net:stem.net,x,y,diameter,holeDiameter},parts=extensionMil?[{net:stem.net,layer:last.layer,w:last.w,x1:last.x2,y1:last.y2,x2:x,y2:y}]:[];
      const ctx={...args,pads:args.pads,lines:[...lines,...addedLines,...reservedLines],vias:[...vias,...addedVias]};
      if(args.bounds&&(x-diameter/2<args.bounds.minX+pcbRules.trackEdge||x+diameter/2>args.bounds.maxX-pcbRules.trackEdge||y-diameter/2<args.bounds.minY+pcbRules.trackEdge||y+diameter/2>args.bounds.maxY-pcbRules.trackEdge))continue;
      if(!copperViaFits(via,ctx)||!copperChangeFits(parts,ctx.lines,{...ctx,vias:[...ctx.vias,via]}))continue;
      chosen={pad:stem.pad,net:stem.net,extensionMil,via,parts};break;
    }
    if(!chosen){unplanned.push({pad:stem.pad,net:stem.net,reason:'NO_CLEAR_REPAIR_LANDING'});continue;}
    addedLines.push(...chosen.parts);addedVias.push(chosen.via);landings.push(chosen);
    pads[index]={...pads[index],x:chosen.via.x,y:chosen.via.y,rx:chosen.via.x,ry:chosen.via.y,through:true,hw:diameter/2,hh:diameter/2};
  }
  return {routingPads:pads,lines:addedLines,vias:addedVias,landings,unplanned};
}
function exactBridgeAnchors(args,endpoints,routed,retained,reservedLines,width){
  const added=[];
  for(const p of endpoints.filter(p=>!p.real)){
    const closest=routed.lines.filter(l=>l.net===p.net&&(p.through||p.layer===l.layer)).map(l=>{
      const dx=l.x2-l.x1,dy=l.y2-l.y1,den=dx*dx+dy*dy,t=den?Math.max(0,Math.min(1,((p.x-l.x1)*dx+(p.y-l.y1)*dy)/den)):0,x=l.x1+t*dx,y=l.y1+t*dy;
      return {x,y,layer:l.layer,d:Math.hypot(x-p.x,y-p.y)};
    }).sort((a,b)=>a.d-b.d)[0];
    if(!closest||closest.d>width/2+1)return null;if(closest.d<=.05)continue;
    const vx=closest.x-p.x,vy=closest.y-p.y,d=Math.min(Math.abs(vx),Math.abs(vy));let chosen;
    const context={...args,pads:args.pads,lines:[...retained.lines,...routed.lines,...added,...reservedLines],vias:[...retained.vias,...routed.vias],outlineSegs:args.outlineSegs,slots:args.slots||[]};
    for(const bend of [[p.x+Math.sign(vx)*d,p.y+Math.sign(vy)*d],[closest.x-Math.sign(vx)*d,closest.y-Math.sign(vy)*d]]){
      const points=[[p.x,p.y],bend,[closest.x,closest.y]],parts=points.slice(1).map((q,i)=>({net:p.net,layer:closest.layer,w:width,x1:points[i][0],y1:points[i][1],x2:q[0],y2:q[1]})).filter(l=>Math.hypot(l.x2-l.x1,l.y2-l.y1)>1e-7);
      if(copperChangeFits(parts,[...retained.lines,...routed.lines,...added,...reservedLines],context)){chosen=parts;break;}
    }
    if(!chosen)return null;added.push(...chosen);
  }
  return added;
}
/** Reuse an existing same-net barrel only when it contains every incident track end in full. */
export function reuseRetainedVias(routed,retainedVias){
  const reused=[],vias=routed.vias.filter(v=>{
    const incident=routed.lines.flatMap(l=>[1,2].filter(e=>l.net===v.net&&Math.hypot(l['x'+e]-v.x,l['y'+e]-v.y)<=.05).map(e=>({l,e})));
    const existing=retainedVias.find(q=>q.net===v.net&&incident.length&&incident.every(({l,e})=>Math.hypot(l['x'+e]-q.x,l['y'+e]-q.y)+l.w/2<=q.diameter/2-.005));
    if(!existing)return true;reused.push({removed:v,existing});return false;
  });
  return {...routed,vias,reusedVias:reused};
}
export function chooseRepairScope(args,route,proof,{maxNets=8}={}){
  const locked=new Set(args.protectedNets||[]),priority=new Set(args.priorityNets||[]),active=new Set(args.nets.filter(n=>n.pins.length>=2).map(n=>n.name)),selected=[],blockers=[];
  const add=net=>{if(active.has(net)&&!locked.has(net)&&!selected.includes(net)&&selected.length<maxNets)selected.push(net);};
  const open=pending(args,proof),focus=open[0]?.net;
  // Never keep an already-open network as protected seed copper. The routing
  // engine rightly rejects such retained fragments; remove and reroute every
  // open net that fits the bounded scope.
  for(const v of open)add(v.net);
  if(selected.length<maxNets){
    const tips=open.flatMap(v=>(args.fanoutPlan?.stems||[]).filter(s=>s.net===v.net&&s.kind==='SIGNAL_STEM').flatMap(s=>s.parts.slice(-1))),near=new Map();
    for(const tip of tips)for(const l of route.lines){if(open.some(v=>v.net===l.net)||locked.has(l.net)||priority.has(l.net)||paired(args).has(l.net))continue;
      const distance=distSegSeg(tip.x2,tip.y2,tip.x2,tip.y2,l.x1,l.y1,l.x2,l.y2)-l.w/2;
      if(distance<=pcbRules.viaDiameter/2+pcbRules.viaTrack)near.set(l.net,Math.min(near.get(l.net)??Infinity,distance));
    }
    for(const tip of tips)for(const v of route.vias){if(open.some(o=>o.net===v.net)||locked.has(v.net)||priority.has(v.net)||paired(args).has(v.net))continue;const distance=Math.hypot(tip.x2-v.x,tip.y2-v.y)-(v.diameter??pcbRules.viaDiameter)/2;if(distance<=pcbRules.viaDiameter/2+pcbRules.viaTrack)near.set(v.net,Math.min(near.get(v.net)??Infinity,distance));}
    for(const [net,distanceMil]of [...near].sort((a,b)=>a[1]-b[1]||a[0].localeCompare(b[0]))){if(selected.length>=maxNets)break;add(net);blockers.push({net,distanceMil});}
  }
  for(const v of proof.violations.filter(v=>v.rule.startsWith('clr-')||v.rule==='TARGET_WIDTH'))for(const net of v.nets||[])add(net);
  for(const [a,b]of args.dpPairs||[])if(selected.includes(a)!==selected.includes(b)){const other=selected.includes(a)?b:a;if(locked.has(other)||selected.length>=maxNets)return {nets:[],reason:'DIFFERENTIAL_PAIR_SCOPE',focus,blockers};add(other);}
  return {nets:selected,focus,blockers,reason:'OPEN_NETS_AND_BOUNDED_NEARBY_BLOCKERS'};
}
export function repairDisconnectedIslands(args,route,assessment,{evaluate,deadlineMs=Infinity,maxMoves=4,maxPairs=3,maxNets=8,reservedLines=[]}={}){
  if(typeof evaluate!=='function')throw Error('铜岛补桥需要完整验收器');
  let current=route,proof=assessment;const moves=[],steps=[],excluded=new Set([...(args.protectedNets||[]),...paired(args)]);
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let changed=false;
    for(const issue of pending(args,proof).filter(v=>!excluded.has(v.net)).slice(0,maxNets)){
      if(Date.now()>=deadlineMs)break;
      const net=issue.net,physical=args.pads.filter(p=>p.net===net).map((p,i)=>({...p,k:'__BRIDGE_REAL:'+i,real:true})),markers=[];
      const mark=(x,y,layer)=>markers.push({k:'__BRIDGE_TIP:'+markers.length,net,x,y,rx:x,ry:y,layer,through:false,shape:'ELLIPSE',ang:0,hw:.01,hh:.01});
      for(const l of current.lines.filter(l=>l.net===net)){mark(l.x1,l.y1,l.layer);mark(l.x2,l.y2,l.layer);}
      const pads=[...physical,...markers],byKey=new Map(pads.map(p=>[p.k,p])),groups=brokenSignalNets({pads,lines:current.lines.filter(l=>l.net===net),vias:current.vias.filter(v=>v.net===net)},{isGround:()=>false,copperLayers:args.copperLayers??4})[0]?.groups.filter(g=>g.some(k=>byKey.get(k).real));
      // A legal endpoint may be an existing track tip or a real pad. Keep both
      // groups so a cross-layer gap can be bridged from actual geometry.
      if(!groups||groups.length<2)continue;
      const pairs=[];
      for(let i=0;i<groups.length;i++)for(let j=i+1;j<groups.length;j++)for(const ka of groups[i])for(const kb of groups[j]){const a=byKey.get(ka),b=byKey.get(kb);pairs.push({a,b,d:Math.hypot(a.x-b.x,a.y-b.y)+(a.layer!==b.layer&&!a.through&&!b.through?pcbRules.viaDiameter*4:0)});}
      pairs.sort((a,b)=>a.d-b.d);const width=args.netWidths?.[net]??args.defaultWidthMil??8;
      for(const pair of pairs.slice(0,maxPairs)){
        if(Date.now()>=deadlineMs)break;
        const endpoints=[pair.a,pair.b].map((p,i)=>({...p,k:'__BRIDGE_TARGET:'+i,ref:'__BRIDGE_TARGET',num:String(i),multi:true,...(!p.real?{hw:width/2,hh:width/2}:{})}));
        const otherLines=current.lines.filter(l=>l.net!==net),otherVias=current.vias.filter(v=>v.net!==net);
        const request={...args,pads:[...args.pads,...endpoints],nets:args.nets.map(n=>({...n,pins:n.name===net?endpoints.map(p=>p.k):[]})),initialCopper:null,protectedNets:[],maxRepairRounds:0,deadlineMs:Math.min(deadlineMs,Date.now()+10000),routingWidthOrder:'ascending',obstacleLines:[...(args.obstacleLines||[]),...otherLines,...reservedLines],obstacleVias:[...(args.obstacleVias||[]),...otherVias]};
        try{const routed=reuseRetainedVias(pcbRoute(request),current.vias),anchors=exactBridgeAnchors(args,endpoints,routed,current,reservedLines,width);
          if(!anchors){steps.push({net,accepted:false,reason:'NO_EXACT_BRIDGE_ANCHOR'});continue;}
          const candidate={...current,lines:[...current.lines,...routed.lines,...anchors],vias:[...current.vias,...routed.vias],report:{...current.report,failed:[]}},next=evaluate(args,candidate);
          const topology=retainCopperTopology({pads:args.pads,vias:candidate.vias,beforeVias:current.vias,before:current.lines,after:candidate.lines});
          const accepted=!topology.rejected.length&&next.summary.clearance<=proof.summary.clearance&&next.summary.width<=proof.summary.width&&next.summary.teardropMissing<=proof.summary.teardropMissing&&compareRouteScores(routeAssessmentScore(args,next),routeAssessmentScore(args,proof))<0;
          steps.push({net,accepted,before:proof.summary,after:next.summary,exactAnchors:anchors.length,reusedVias:routed.reusedVias,topologyRejected:topology.rejected,
            remainingGroups:next.violations.filter(v=>v.rule==='ENDPOINT_CONNECTIVITY'&&v.net===net).map(v=>v.groups),anchors:endpoints.map(p=>({x:p.x,y:p.y,layer:p.layer}))});
          if(accepted){candidate.report.failed=next.violations.filter(v=>v.rule==='UNCONNECTED').map(v=>({net:v.net,reason:'Independent connectivity still open'}));moves.push(steps.at(-1));current=candidate;proof=next;changed=true;break;}
        }catch(e){steps.push({net,accepted:false,error:e.message});}
      }
      if(changed)break;
    }
    if(!changed)break;
  }
  return {route:current,assessment:proof,moves,steps};
}






