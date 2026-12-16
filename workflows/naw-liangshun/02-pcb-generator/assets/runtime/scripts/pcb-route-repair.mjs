/** Bounded, offline copper repair. Candidates never write EDA; native/cold gates remain mandatory. */
import {pcbRoute,pcbLocalCheck,padDist,finishCopper,copperChangeFits} from './p2-pcbmaze.mjs';
import {nativeTeardrops} from './pcb-plane.mjs';
import {pcbRules} from './pcb-rules.mjs';
import {requiredPolicy,verifyPowerTargetWidth} from './pcb-required-quality.mjs';
import {brokenSignalNets} from './pcb-connectivity.mjs';
import {planPowerEscapes,escapeLineKey} from './pcb-power-escape.mjs';
import {repairLocalPadJunctions} from './pcb-junction-repair.mjs';
import {planSignalEscapes} from './pcb-signal-escape.mjs';
import {repairHoleClearance} from './pcb-hole-repair.mjs';
import {repairJunctionEntries} from './pcb-junction-entry.mjs';
import {repairViaJunctions} from './pcb-via-junction.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
import {signalFanoutOptions,verifyFanoutLines,routingEndpointPads} from './pcb-outward-fanout.mjs';
import {groundAccessOptions,planGroundAccess,verifyGroundAccess} from './pcb-ground-access.mjs';
import {repairDisconnectedIslands,chooseRepairScope,planRepairLandings} from './pcb-island-repair.mjs';
import {recoverNeighbourCopper} from './pcb-neighbour-recovery.mjs';
import {repairFanoutSeams} from './pcb-fanout-seam.mjs';
import {repairPadExitBranches} from './pcb-pad-exit-repair.mjs';
import {copperBoundaryCheck,routingCopperOutline} from './pcb-copper-boundary.mjs';
import {pcbRouteQuality} from './pcb-route-quality.mjs';
import {PLACEMENT_DEFAULTS} from '../workflow/lib/placement-geometry.mjs';

const netNames=args=>new Set(args.nets.filter(n=>n.pins.length>=2).map(n=>n.name));
const geometry=(args,route)=>({...args,lines:route.lines,vias:route.vias,
  pads:args.pads.map(p=>({...p,multi:args.nets.some(n=>n.name===p.net && n.pins.length>=2)})),netPairs:args.dpPairs||[]});

export function assessRoute(args,route){
  const violations=[],active=netNames(args),data=geometry(args,route);
  const add=(rule,nets,details={})=>violations.push({rule,nets:[...new Set(nets.filter(n=>active.has(n)))],...details});
  if(groundAccessOptions(args.groundAccess).enabled){
    if(!args.groundAccessPlan?.enabled||args.groundAccessPlan.net!==args.groundNet||JSON.stringify(args.groundAccessPlan.options)!==JSON.stringify(groundAccessOptions(args.groundAccess)))add('UNVERIFIED_GEOMETRY',[],{reason:'缺已绑定且选项与地网一致的地接入计划'});
    else for(const v of verifyGroundAccess(args.groundAccessPlan,route,args).violations)add('GROUND_ACCESS',[],v);
  }
  const legalLayers=args.copperLayers===2?[1,2]:[1,2,15,16];
  for(const l of route.lines){
    const target=args.netWidths?.[l.net]??args.defaultWidthMil??pcbRules.trackMin;
    if(![l.w,l.x1,l.y1,l.x2,l.y2].every(Number.isFinite)||l.w<target-.005&&!args.neckExceptions?.[l.net]?.length)add('TARGET_WIDTH',[l.net],{actual:l.w,target});
    if(!legalLayers.includes(l.layer)||l.layer===args.groundLayer && l.net!==args.groundNet)add('COPPER_LAYER',[l.net],{layer:l.layer});
  }
  if(route.lines.some(l=>![l.w,l.x1,l.y1,l.x2,l.y2].every(Number.isFinite)) || route.vias.some(v=>![v.x,v.y].every(Number.isFinite)))
    return {schema:'pcb-route-assessment/v1',ok:false,violations:[{rule:'INVALID_GEOMETRY',nets:[]}],affectedNets:[],summary:{unconnected:active.size,clearance:0,width:0,teardropMissing:null}};
  for(const [net,exceptions]of Object.entries(args.neckExceptions||{})){
    const proof=verifyPowerTargetWidth(data,{name:net,widthMil:args.netWidths[net],neckExceptions:exceptions,targetSource:'project'});
    if(proof.status!=='PASS')add('TARGET_WIDTH',[net],{proof});
  }
  const local=pcbLocalCheck(data),padNet=new Map(data.pads.map(p=>[p.k,p.net]));
  const outline=routingCopperOutline(args),edgeMil=args.edgeClearanceMil??PLACEMENT_DEFAULTS.edgeClearanceMil;
  for(const l of route.lines){const proof=copperBoundaryCheck(outline,{...l,widthMil:l.w},edgeMil);if(proof.status!=='PASS')add('COPPER_EDGE',[l.net],{id:l.id,...proof});}
  for(const v of route.vias){const proof=copperBoundaryCheck(outline,{...v,diameterMil:v.diameter??pcbRules.viaDiameter},edgeMil);if(proof.status!=='PASS')add('COPPER_EDGE',[v.net],{id:v.id,...proof});}
  const style=pcbRouteQuality(data);
  for(const l of style.non45Lines)add('TRACE_DIRECTION',[l.net],{line:l});
  for(const c of style.acuteCorners)add('TRACE_ACUTE_CORNER',[c.net],{corner:c});
  for(const v of local.violations)add(v.type,[padNet.get(v.a)??v.a,padNet.get(v.b)??v.b],v);
  for(const b of local.unconnected)if(active.has(b.net))add('UNCONNECTED',[b.net],b);
  for(const b of brokenSignalNets(data,{isGround:n=>!active.has(n),copperLayers:args.copperLayers??4}))add('ENDPOINT_CONNECTIVITY',[b.net],b);
  if(signalFanoutOptions(args.signalFanout).enabled){
    if(!args.fanoutPlan?.enabled)add('UNVERIFIED_GEOMETRY',[],{reason:'缺已绑定的向外扇出计划'});
    else{const proof=verifyFanoutLines(args.fanoutPlan,route.lines,route.vias);for(const c of proof.checks.filter(c=>!c.ok))add('OUTWARD_FANOUT',[c.net],c);if(proof.unplanned.length)add('OUTWARD_FANOUT',[],{reason:'声明的向外出口存在未规划项',unplanned:proof.unplanned});}
  }
  for(const b of local.orphanCopper)if(active.has(b.net))add('ORPHAN_COPPER',[b.net],b);
  for(const f of route.report?.failed||[])add('ROUTER_FAILED',[f.net],f);
  let tears;
  try{tears=nativeTeardrops(data);for(const m of tears.missing)add('TEARDROP_EXIT',[m.net],m);}
  catch(e){add('UNVERIFIED_GEOMETRY',[],{reason:e.message});}
  return {schema:'pcb-route-assessment/v1',ok:violations.length===0,violations,
    affectedNets:[...new Set(violations.flatMap(v=>v.nets))],
    summary:{unconnected:local.unconnected.filter(n=>active.has(n.net)).length,clearance:local.clrViolations,
      width:violations.filter(v=>v.rule==='TARGET_WIDTH').length,teardropMissing:tears?.missing.length??null},
    routingGeometry:{edge:violations.filter(v=>v.rule==='COPPER_EDGE').length,non45:style.non45Lines.length,acute:style.acuteCorners.length},
    scope:'实际目标线宽/已实现局部铜箔净空/信号连通/可生成泪滴出口；尚未写盘，须再过原生文件与冷开门禁'};
}

function exitKeepouts(args,route,assessment){
  const blocks=[];
  for(const m of assessment.violations.filter(v=>v.rule==='TEARDROP_EXIT')){
    const l=route.lines[m.line],joint=m.joint?.pad?args.pads.find(p=>p.k===m.joint.pad):route.vias[m.joint?.via];
    if(!l||!joint)continue;
    const size=Math.hypot(l.x2-l.x1,l.y2-l.y1);if(!size)continue;
    const t=Math.max(0,Math.min(1,((joint.x-l.x1)*(l.x2-l.x1)+(joint.y-l.y1)*(l.y2-l.y1))/(size*size)));
    const closest={x:l.x1+t*(l.x2-l.x1),y:l.y1+t*(l.y2-l.y1)};
    if(joint.hw!=null && padDist(closest.x,closest.y,joint)>.01){
      // Cover the whole grazing section. Blocking only its nearest endpoint
      // merely moves the same unprovable contact a few mil along the pad edge.
      const steps=Math.max(1,Math.ceil(size/Math.max(2,l.w/3)));
      for(let i=0;i<=steps;i++){
        const x=l.x1+(l.x2-l.x1)*i/steps,y=l.y1+(l.y2-l.y1)*i/steps;
        if(padDist(x,y,joint)<=l.w/2+.01)blocks.push({net:m.net,layer:l.layer,x,y,radius:l.w/2+2});
      }continue;
    }
    const ux=(l.x2-l.x1)/size*(m.direction||1),uy=(l.y2-l.y1)/size*(m.direction||1);
    let lo=0,hi=joint.hw!=null?Math.hypot(joint.hw,joint.hh)*2:0;
    if(joint.hw!=null)for(let i=0;i<24;i++){const mid=(lo+hi)/2;
      if(padDist(joint.x+ux*mid,joint.y+uy*mid,joint)<=0)lo=mid;else hi=mid;}
    const distance=joint.hw!=null?hi:(joint.diameter??pcbRules.viaDiameter)/2;
    blocks.push({net:m.net,layer:l.layer,x:joint.x+ux*(distance+3),y:joint.y+uy*(distance+3),radius:Math.max(2,l.w/2)});
  }
  return blocks;
}

const better=(a,b,args)=>!b||compareRouteScores(routeAssessmentScore(args,a.assessment),routeAssessmentScore(args,b.assessment))<0;

/** A timed-out grid snapshot has not run pcbRoute's exact-coordinate finishing.
 * Keep the raw checkpoint and its timeout, and only adopt independently checked
 * improvements. This does not resume search, write EDA, or verify a project.
 */
export function finishPartialRoute(args,candidate,assessment,{deadlineMs,reservedLines=[]}={}){
  const counts=a=>a.violations.reduce((out,v)=>(out[v.rule]=(out[v.rule]||0)+1,out),{});
  const before=counts(assessment),started=Date.now();
  const record=(status,extra={})=>({status,before,elapsedMs:Date.now()-started,...extra,
    scope:'Offline checkpoint finishing only; original search timeout and failed tasks retained. Native DRC/cold-open NOT_RUN.'});
  if(!Number.isFinite(deadlineMs)||Date.now()>=deadlineMs)
    return {route:candidate,assessment,detail:record('TIME_BUDGET')};
  try{
    const finished=finishCopper({...args,lines:structuredClone(candidate.lines),vias:candidate.vias,
      netPairs:args.dpPairs||[],obstacleLines:[...(args.obstacleLines||[]),...reservedLines],deadlineMs});
    const immutable=new Set(args.protectedNets||[]);
    const lines=[...finished.lines.filter(l=>!immutable.has(l.net)),...candidate.lines.filter(l=>immutable.has(l.net)).map(l=>({...l}))];
    let proposed={...candidate,lines},checked=assessRoute(args,proposed);
    const seams=repairFanoutSeams(args,proposed,checked,{evaluate:assessRoute,reservedLines,deadlineMs});
    proposed=seams.route;checked=seams.assessment;
    const padExits=repairPadExitBranches(args,proposed,checked,{evaluate:assessRoute,reservedLines,deadlineMs});
    proposed=padExits.route;checked=padExits.assessment;
    const after=counts(checked);
    // A lower total cannot hide a new clearance, width, mandatory-stem, ground
    // reservation or teardrop failure. Topology is also guarded per pad group.
    const noNewRuleFailures=Object.entries(after).every(([rule,n])=>n<=(before[rule]||0));
    const oldKeys=new Set(candidate.lines.map(escapeLineKey));
    const reservationSafe=copperChangeFits(proposed.lines.filter(l=>!oldKeys.has(escapeLineKey(l))),
      [...(args.obstacleLines||[]),...reservedLines],{pads:[],vias:[],outlineSegs:[],netPairs:args.dpPairs||[]});
    const accepted=noNewRuleFailures&&reservationSafe&&compareRouteScores(routeAssessmentScore(args,checked),routeAssessmentScore(args,assessment))<0;
    const detail=record(accepted?'APPLIED':'REJECTED',{after,changes:finished.changes.length,
      healedGaps:finished.gapHeal.length,fanoutSeams:seams.moves,padExitBranches:padExits.moves,reservationSafe,topologyRejected:finished.topologyGuard.rejected});
    return {route:accepted?proposed:candidate,assessment:accepted?checked:assessment,detail};
  }catch(e){
    if(e.code!=='ROUTE_TIME_BUDGET')throw e;
    return {route:candidate,assessment,detail:record('TIME_BUDGET')};
  }
}

export function routeWithRepair(args,{initialRoute,onAttempt,onCheckpoint,...settings}={}){
  const options={...requiredPolicy.routing.repair,...args.repair,...settings};
  const {maxAttempts,timeBudgetMs,maxRipNets,innerRescueRounds}=options;
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>6 || !Number.isFinite(timeBudgetMs)||timeBudgetMs<1||timeBudgetMs>900000
    || !Number.isInteger(maxRipNets)||maxRipNets<1||maxRipNets>8 || !Number.isInteger(innerRescueRounds)||innerRescueRounds<0||innerRescueRounds>12)throw new Error('非法布线修复预算');
  const started=Date.now(),deadlineMs=Math.min(args.deadlineMs??Infinity,started+timeBudgetMs),attempts=[];
  // Reserve part of the existing budget, rather than extending it after A* has
  // exhausted everything. Raw onCheckpoint snapshots remain unchanged.
  const finishingReserveMs=Math.min(10000,Math.max(0,deadlineMs-started)*.05);
  const searchDeadlineMs=deadlineMs-finishingReserveMs;
  const repairBlocks=[...(args.routeKeepouts||[])],blockKeys=new Set();
  const rememberBlocks=blocks=>{for(const b of blocks){const key=[b.net,b.layer,b.x.toFixed(4),b.y.toFixed(4),b.radius.toFixed(4)].join('/');
    if(!blockKeys.has(key)){blockKeys.add(key);repairBlocks.push(b);}}};
  const power=planPowerEscapes(args),signal=planSignalEscapes(args,power),ground=planGroundAccess(args,{lines:[...power.lines,...signal.lines],vias:[...power.vias,...signal.vias],reservations:signal.reservations});
  if(ground.enabled){
    if(ground.unplanned.length)throw Error('地接入不可实现: '+JSON.stringify(ground.unplanned));
    if(args.groundAccessPlan?.signature&&args.groundAccessPlan.signature!==ground.signature)throw Error('布局与布线的地接入计划不一致');
    args={...args,groundAccessPlan:ground};
  }
  if(signal.fanout?.enabled){
    if(signal.fanout.unplanned.length)throw Error('向外扇出不可实现，停止布线: '+JSON.stringify(signal.fanout.unplanned));
    if(args.fanoutPlan?.signature&&args.fanoutPlan.signature!==signal.fanout.signature)throw Error('布局预检与布线的向外出口计划不一致');
    args={...args,fanoutPlan:signal.fanout};
  }
  const escape={...power,lines:[...power.lines,...signal.lines],vias:[...power.vias,...signal.vias,...ground.vias],routingPads:signal.routingPads},fixedKeys=new Set(escape.lines.map(escapeLineKey));
  const viaKey=v=>[v.net,v.x,v.y].join('/'),fixedViaKeys=new Set(escape.vias.map(viaKey));
  const runCandidate=request=>{
    const initial=request.initialCopper?{...request.initialCopper,lines:request.initialCopper.lines.filter(l=>!fixedKeys.has(escapeLineKey(l))),vias:request.initialCopper.vias.filter(v=>!fixedViaKeys.has(viaKey(v)))}:undefined;
    const landing=planRepairLandings(args,{routingPads:escape.routingPads,selected:request.repairRemovedNets||[],focus:request.repairFocus,
      lines:[...escape.lines,...(initial?.lines||[]),...(args.obstacleLines||[])],vias:[...escape.vias,...(initial?.vias||[]),...(args.obstacleVias||[])],reservedLines:[...signal.reservations,...ground.lines]});
    const decorate=r=>({...r,lines:[...escape.lines.map(l=>({...l})),...landing.lines,...r.lines],vias:[...escape.vias.map(v=>({...v})),...landing.vias,...r.vias],report:{...r.report,powerEscapes:escape.escapes,signalEscapes:signal.escapes,unplannedEscapes:signal.unplanned,groundAccess:ground,repairLandings:{placed:landing.landings,unplanned:landing.unplanned}}});
    const r=pcbRoute({...request,routeFirstNets:request.repairFocus?[request.repairFocus]:[],preferredDirections:request.preferredDirections??signal.vias.length>0,onCheckpoint:onCheckpoint?candidate=>onCheckpoint(decorate(candidate)):undefined,pads:landing.routingPads,routeKeepouts:[...escape.routeKeepouts,...(request.routeKeepouts||[]).filter(k=>!(args.routeKeepouts||[]).includes(k))],
      obstacleLines:[...(args.obstacleLines||[]),...escape.lines,...landing.lines,...signal.reservations,...ground.lines],obstacleVias:[...(args.obstacleVias||[]),...escape.vias,...landing.vias],initialCopper:initial});
    return decorate(r);
  };
  let best,pendingCandidate,request={...args,deadlineMs:searchDeadlineMs,maxRepairRounds:innerRescueRounds},stopReason='ATTEMPT_LIMIT';
  for(let i=0;i<maxAttempts;i++){
    if(Date.now()>deadlineMs){stopReason='TIME_BUDGET';break;}
    let candidate;
    try{candidate=pendingCandidate??(i===0 && initialRoute?structuredClone(initialRoute):runCandidate(request));pendingCandidate=null;}
    catch(e){stopReason=e.code==='ROUTE_TIME_BUDGET'?'TIME_BUDGET':'ROUTE_ERROR';attempts.push({attempt:i+1,accepted:false,error:e.message,stopReason});break;}
    let assessment=assessRoute(args,candidate);
    const initialAssessment=assessment;
    if(candidate.report?.timedOut){
      const partial=finishPartialRoute(args,candidate,assessment,{deadlineMs,reservedLines:[...signal.reservations,...ground.lines]});
      candidate={...partial.route,report:{...partial.route.report,checkpointFinishing:partial.detail}};
      assessment=partial.assessment;
    }
    if(request.repairReference&&request.repairRemovedNets?.length&&!candidate.report?.timedOut&&Date.now()<deadlineMs){
      const recovered=recoverNeighbourCopper(args,candidate,request.repairReference,assessment,{evaluate:assessRoute,nets:request.repairRemovedNets,focus:request.repairFocus,
        reservedLines:[...signal.reservations,...ground.lines],deadlineMs:Math.min(deadlineMs,Date.now()+20000)});
      if(recovered.route!==candidate){candidate={...recovered.route,report:{...recovered.route.report,neighbourRecovery:recovered.steps}};assessment=recovered.assessment;}
    }
    if(!assessment.ok && !candidate.report?.timedOut && Date.now()<deadlineMs){
      const localDeadline=Math.min(deadlineMs,Date.now()+40000);
      if(assessment.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY')){
        const seams=repairFanoutSeams(args,candidate,assessment,{evaluate:assessRoute,reservedLines:[...signal.reservations,...ground.lines],deadlineMs:localDeadline});
        if(seams.moves.length){candidate={...seams.route,report:{...seams.route.report,fanoutSeams:seams.moves}};assessment=seams.assessment;}
      }
      if(assessment.violations.some(v=>v.rule==='clr-line-hole')){
        const patched=repairHoleClearance(args,candidate,assessment,{evaluate:assessRoute,deadlineMs:localDeadline});
        if(patched.moves.length){candidate={...patched.route,report:{...patched.route.report,holeRepairs:[...(candidate.report.holeRepairs||[]),...patched.moves]}};assessment=patched.assessment;}
      }
      // Restore electrical connectivity before spending the local budget on exit shaping.
      if(assessment.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY')&&Date.now()<localDeadline){
        const patched=repairDisconnectedIslands(args,candidate,assessment,{evaluate:assessRoute,deadlineMs:localDeadline,maxNets:maxRipNets,maxMoves:maxRipNets,reservedLines:[...signal.reservations,...ground.lines]});
        if(patched.moves.length){candidate={...patched.route,report:{...patched.route.report,islandBridges:[...(candidate.report.islandBridges||[]),...patched.moves]}};assessment=patched.assessment;}
      }
      if(assessment.violations.some(v=>v.rule==='TEARDROP_EXIT') && Date.now()<localDeadline){
        const exits=repairPadExitBranches(args,candidate,assessment,{evaluate:assessRoute,reservedLines:[...signal.reservations,...ground.lines],deadlineMs:localDeadline});
        if(exits.moves.length){candidate={...exits.route,report:{...exits.route.report,padExitBranches:[...(candidate.report.padExitBranches||[]),...exits.moves]}};assessment=exits.assessment;}
      }
      if(assessment.violations.some(v=>v.rule==='TEARDROP_EXIT') && Date.now()<localDeadline){
        const patched=repairJunctionEntries(args,candidate,assessment,{evaluate:assessRoute,deadlineMs:localDeadline});
        if(patched.moves.length){candidate={...patched.route,report:{...patched.route.report,junctionEntries:[...(candidate.report.junctionEntries||[]),...patched.moves]}};assessment=patched.assessment;}
      }
      if(assessment.violations.some(v=>v.rule==='TEARDROP_EXIT'&&v.joint?.via!=null) && Date.now()<localDeadline){
        const patched=repairViaJunctions(args,candidate,assessment,{evaluate:assessRoute,fixedVias:escape.vias,deadlineMs:localDeadline});
        if(patched.moves.length){candidate={...patched.route,report:{...patched.route.report,viaJunctions:[...(candidate.report.viaJunctions||[]),...patched.moves]}};assessment=patched.assessment;}
      }
    }
    const state={candidate,assessment};
    const accepted=better(state,best,args);if(accepted)best=state;
    const attempt={attempt:i+1,seed:request.orderSeed??0,accepted,assessment,initialAssessment,
      removedNets:request.repairRemovedNets||[],elapsedMs:Date.now()-started};
    attempts.push(attempt);onAttempt?.({...candidate,assessment},attempt);
    if(candidate.report?.timedOut){stopReason='TIME_BUDGET';break;}
    if(assessment.ok){stopReason='PASSED';break;}
    if(assessment.violations.some(v=>!v.nets.length)){stopReason='UNREPAIRABLE_INPUT';break;}
    // A whole-net reroute must not recreate an earlier bad exit that a local
    // repair has already removed. Keep those search hints for this run only.
    rememberBlocks(exitKeepouts(args,candidate,assessment));
    if(i+1<maxAttempts){
      pendingCandidate=repairLocalPadJunctions(args,best.candidate,best.assessment,{evaluate:assessRoute,deadlineMs,maxNets:maxRipNets});
      if(pendingCandidate){request={...request,repairRemovedNets:[]};continue;}
    }
    if(best.assessment.affectedNets.some(n=>args.protectedNets?.includes(n))){stopReason='PROTECTED_NET';break;}
    const scope=chooseRepairScope(args,best.candidate,best.assessment,{maxNets:maxRipNets}),selected=new Set(scope.nets);
    attempt.nextRepairScope=scope;
    for(const [a,b] of args.dpPairs||[]){if(selected.has(a))selected.add(b);if(selected.has(b))selected.add(a);}
    if([...selected].some(n=>args.protectedNets?.includes(n))){stopReason='PROTECTED_NET';break;}
    if(selected.size>maxRipNets){stopReason='REPAIR_SCOPE_LIMIT';break;}
    if(!selected.size){stopReason='NO_REPAIR_SCOPE';break;}
    const unchanged=args.nets.map(n=>n.name).filter(n=>!selected.has(n));
    request={...args,deadlineMs:searchDeadlineMs,maxRepairRounds:innerRescueRounds,orderSeed:(args.orderSeed||0)+i+1,
      protectedNets:[...new Set([...(args.protectedNets||[]),...unchanged])],repairRemovedNets:[...selected],repairFocus:scope.focus,repairReference:best.candidate,
      initialCopper:{lines:best.candidate.lines.filter(l=>!selected.has(l.net)),vias:best.candidate.vias.filter(v=>!selected.has(v.net)),failed:[]},
      routeKeepouts:[...repairBlocks]};
  }
  const fallback={lines:[],vias:[],report:{failed:args.nets.filter(n=>n.pins.length>=2).map(n=>({net:n.name,reason:stopReason}))}};
  const result=best?.candidate??fallback,assessment=best?.assessment??{ok:false,violations:[{rule:stopReason,nets:[]}],summary:{unconnected:netNames(args).size}};
  return {...result,report:{...result.report,acceptance:assessment,repair:{ok:stopReason==='PASSED',stopReason,attempts,
    maxAttempts,timeBudgetMs,finishingReserveMs,elapsedMs:Date.now()-started,bestRestored:attempts.length>1 && !attempts.at(-1).accepted}}};
}


