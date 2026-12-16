/** Rip only a bounded window, preserve its exact outside ports, then re-prove the whole board. */
import {pcbRoute,copperViaFits,finishCopper} from './p2-pcbmaze.mjs';
import {escapeLineKey} from './pcb-power-escape.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {retainCopperTopology} from './pcb-finishing-guard.mjs';
import {repairDisconnectedIslands} from './pcb-island-repair.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
const inside=(p,b)=>p.x>=b.minX&&p.x<=b.maxX&&p.y>=b.minY&&p.y<=b.maxY;
const part=(l,a,b)=>({...l,x1:l.x1+(l.x2-l.x1)*a,y1:l.y1+(l.y2-l.y1)*a,x2:l.x1+(l.x2-l.x1)*b,y2:l.y1+(l.y2-l.y1)*b});
export function clipRegionLine(l,b){
  let lo=0,hi=1;const dx=l.x2-l.x1,dy=l.y2-l.y1;
  for(const [p,q]of [[-dx,l.x1-b.minX],[dx,b.maxX-l.x1],[-dy,l.y1-b.minY],[dy,b.maxY-l.y1]]){
    if(Math.abs(p)<1e-12){if(q<0)return null;continue;}const r=q/p;
    if(p<0)lo=Math.max(lo,r);else hi=Math.min(hi,r);if(lo>=hi-1e-10)return null;
  }
  return [lo,hi];
}
export function planRegionCut(args,route,{nets,center,radius,focus}={}){
  if(!Array.isArray(nets)||!nets.length||nets.length>8||!Array.isArray(center)||!center.every(Number.isFinite)||!Number.isFinite(radius)||radius<=0)throw Error('Invalid regional scope');
  const selected=new Set(nets),excluded=new Set([args.groundNet,...(args.protectedNets||[]),...(args.dpPairs||[]).flat()]);
  if(nets.some(n=>excluded.has(n)))throw Error('Protected net in regional scope');
  const mandatory=(args.fanoutPlan?.stems||[]).filter(s=>s.kind==='SIGNAL_STEM').flatMap(s=>s.parts),fixed=new Set(mandatory.map(escapeLineKey));
  const box={minX:Math.max(args.bounds.minX,center[0]-radius),maxX:Math.min(args.bounds.maxX,center[0]+radius),minY:Math.max(args.bounds.minY,center[1]-radius),maxY:Math.min(args.bounds.maxY,center[1]+radius)};
  const lines=[],ports=[],removedLines=[],removedVias=[];
  const diameter=Math.ceil(pcbRules.viaDiameter*100)/100,holeDiameter=Math.max(12.01,Math.ceil(pcbRules.viaHole*100)/100);
  const access={net:focus,x:center[0],y:center[1],diameter,holeDiameter};
  const port=(net,x,y,layer,through=false)=>{
    let p=ports.find(p=>p.net===net&&p.layer===layer&&Math.hypot(p.x-x,p.y-y)<1e-6);if(p){p.through||=through;return;}
    const width=args.netWidths?.[net]??8;
    ports.push({k:'__REGION_PORT:'+ports.length,ref:'__REGION_PORT',num:String(ports.length),net,x,y,rx:x,ry:y,layer,through,hw:width/2,hh:width/2,shape:'ELLIPSE',ang:0,multi:true,anchorOnly:true});
  };
  for(const l of route.lines){
    if(!selected.has(l.net)||fixed.has(escapeLineKey(l))){lines.push({...l});continue;}
    const clipped=clipRegionLine(l,box);if(!clipped){lines.push({...l});continue;}
    const [lo,hi]=clipped;removedLines.push(part(l,lo,hi));
    if(lo>1e-10){const q=part(l,0,lo);lines.push(q);port(l.net,q.x2,q.y2,l.layer);}
    if(hi<1-1e-10){const q=part(l,hi,1);lines.push(q);port(l.net,q.x1,q.y1,l.layer);}
  }
  // Existing layer transitions are boundary anchors too. Remove only a barrel
  // that actually blocks the proposed landing, rather than every local via.
  const vias=route.vias.filter(v=>{if(selected.has(v.net)&&inside(v,box)&&!copperViaFits(access,{pads:[],lines:[],vias:[v],outlineSegs:[]})){removedVias.push(v);return false;}return true;}).map(v=>({...v}));
  for(const v of vias)if(selected.has(v.net)&&inside(v,box))port(v.net,v.x,v.y,1,true);
  for(const stem of args.fanoutPlan?.stems||[]){if(stem.kind!=='SIGNAL_STEM'||!selected.has(stem.net))continue;const last=stem.parts.at(-1);if(last&&inside({x:last.x2,y:last.y2},box))port(stem.net,last.x2,last.y2,last.layer);}
  const realPads=args.pads.filter(p=>selected.has(p.net)&&inside(p,box));
  return {box,lines,vias,ports,realPads,removedLines,removedVias,access,mandatory};
}
export function repairRegionalAccess(args,route,assessment,{evaluate,scope,reservedLines=[],deadlineMs=Infinity,radii,maxPairs=3}={}){
  if(typeof evaluate!=='function'||!scope?.focus||!scope.nets?.length)return {route,assessment,steps:[],moves:[]};
  const stem=args.fanoutPlan?.stems?.find(s=>s.kind==='SIGNAL_STEM'&&s.net===scope.focus);if(!stem)return {route,assessment,steps:[],moves:[]};
  const center=stem.exit??[stem.parts.at(-1).x2,stem.parts.at(-1).y2],steps=[];
  for(const radius of radii??[pcbRules.viaDiameter*3,pcbRules.viaDiameter*5,pcbRules.viaDiameter*8]){
    if(Date.now()>=deadlineMs)break;
    const cut=planRegionCut(args,route,{nets:scope.nets,focus:scope.focus,center,radius});
    if(!copperViaFits(cut.access,{...args,lines:[...cut.lines,...reservedLines],vias:cut.vias})){steps.push({radius,status:'ACCESS_BLOCKED',removedLines:cut.removedLines.length});continue;}
    const accessPort=cut.ports.find(p=>p.net===scope.focus&&Math.hypot(p.x-center[0],p.y-center[1])<.01);if(!accessPort){steps.push({radius,status:'NO_FOCUS_PORT'});continue;}accessPort.through=true;
    const vias=cut.vias.some(v=>v.net===cut.access.net&&Math.hypot(v.x-cut.access.x,v.y-cut.access.y)<.01)?cut.vias:[...cut.vias,cut.access],portPads=[...cut.ports,...cut.realPads],bounds={minX:Math.max(args.bounds.minX,cut.box.minX-40),maxX:Math.min(args.bounds.maxX,cut.box.maxX+40),minY:Math.max(args.bounds.minY,cut.box.minY-40),maxY:Math.min(args.bounds.maxY,cut.box.maxY+40)};
    const request={...args,pads:[...args.pads,...cut.ports],nets:args.nets.map(n=>({...n,pins:scope.nets.includes(n.name)?portPads.filter(p=>p.net===n.name).map(p=>p.k):[]})),bounds,outlineSegs:[],initialCopper:undefined,protectedNets:[],maxRepairRounds:0,
      obstacleLines:[...cut.lines,...reservedLines],obstacleVias:vias,deadlineMs:Math.min(deadlineMs,Date.now()+20000)};
    try{
      const local=pcbRoute(request);
      const finished=finishCopper({...args,pads:[...args.pads.map(p=>({...p,multi:inside(p,cut.box)&&p.multi})),...cut.ports],lines:local.lines,vias:[...vias,...local.vias],obstacleLines:[...cut.lines,...reservedLines],deadlineMs});
      let candidate={...route,lines:[...cut.lines,...finished.lines],vias:[...vias,...local.vias],report:{...route.report,failed:[]}},proof=evaluate(args,candidate);
      if(proof.summary.clearance>assessment.summary.clearance||proof.summary.width>assessment.summary.width){steps.push({radius,status:'REGION_REJECTED',summary:proof.summary,localFailed:local.report.failed});continue;}
      const bridged=repairDisconnectedIslands(args,candidate,proof,{evaluate,reservedLines,deadlineMs,maxNets:scope.nets.length,maxMoves:12,maxPairs});
      candidate=bridged.route;proof=bridged.assessment;
      const guard=retainCopperTopology({pads:args.pads,vias:candidate.vias,beforeVias:route.vias,before:route.lines,after:candidate.lines,protectedLines:cut.mandatory});
      const accepted=!guard.rejected.length&&proof.summary.clearance<=assessment.summary.clearance&&proof.summary.width<=assessment.summary.width&&proof.summary.teardropMissing<=assessment.summary.teardropMissing
        &&compareRouteScores(routeAssessmentScore(args,proof),routeAssessmentScore(args,assessment))<0;
      steps.push({radius,status:accepted?'IMPROVED':'NO_IMPROVEMENT',ports:cut.ports.length,removedLines:cut.removedLines.length,removedVias:cut.removedVias.length,summary:proof.summary,guard:guard.rejected,bridges:bridged.moves});
      if(accepted){candidate.report.failed=proof.violations.filter(v=>v.rule==='UNCONNECTED').map(v=>({net:v.net}));return {route:candidate,assessment:proof,steps,moves:[steps.at(-1)]};}
    }catch(e){steps.push({radius,status:'ERROR',error:e.message});}
  }
  return {route,assessment,steps,moves:[]};
}
