/** Bounded external routing portfolio. Pure geometry orchestration: no EDA,
 * project names, component references, coordinates or acceptance exceptions. */
import {assessRoute} from './pcb-route-repair.mjs';
import {planPowerEscapes,escapeLineKey} from './pcb-power-escape.mjs';
import {planSignalEscapes} from './pcb-signal-escape.mjs';
import {groundAccessOptions,planGroundAccess,verifyGroundAccess} from './pcb-ground-access.mjs';
import {planRepairLandings} from './pcb-island-repair.mjs';
import {finishCopper,copperViaFits,copperChangeFits} from './p2-pcbmaze.mjs';
import {repairHoleClearance} from './pcb-hole-repair.mjs';
import {repairFanoutSeams} from './pcb-fanout-seam.mjs';
import {repairJunctionEntries} from './pcb-junction-entry.mjs';
import {repairPadExitBranches} from './pcb-pad-exit-repair.mjs';
import {planSafeMicroCleanup,planTinyBendRepair} from './pcb-safe-cleanup.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
import {pcbRules} from './pcb-rules.mjs';
const unique=lines=>[...new Map(lines.map(l=>[escapeLineKey(l),l])).values()];
export function prepareHybridRouting(input){
  if(input.dpPairs?.length)throw Error('Hybrid差分成对路由尚未实现，拒绝交给普通外部路由');
  if(input.protectedNets?.length||input.initialCopper?.lines?.length||input.initialCopper?.vias?.length)throw Error('Hybrid既有保护铜箔续跑尚未实现，拒绝隐式释放');
  const power=planPowerEscapes(input),signal=planSignalEscapes(input,power);
  if(power.unplanned?.length||signal.unplanned?.length||signal.fanout?.unplanned?.length)throw Error('Hybrid所需出口不能合法预留');
  if(input.fanoutPlan?.signature&&input.fanoutPlan.signature!==signal.fanout?.signature)throw Error('Hybrid出口签名与布局不一致');
  const ground=input.groundAccessPlan??planGroundAccess(input,{lines:[...power.lines,...signal.lines],vias:[...power.vias,...signal.vias],reservations:signal.reservations});
  const args={...input,fanoutPlan:signal.fanout,groundAccessPlan:ground},mandatory=unique([...power.lines,...signal.lines]),fixedVias=[...power.vias,...signal.vias];
  if(groundAccessOptions(input.groundAccess).enabled){
    if(!ground.enabled||JSON.stringify(ground.options)!==JSON.stringify(groundAccessOptions(input.groundAccess))||ground.net!==input.groundNet)throw Error('Hybrid地接入计划与项目不一致');
    const proof=verifyGroundAccess(ground,{lines:mandatory,vias:[...fixedVias,...ground.vias]},args);if(!proof.ok)throw Error('Hybrid地接入几何预检失败');
  }
  const reservedLines=(ground.lines||[]).map(l=>({...l,w:l.w+2*Math.max(0,pcbRules.planeTrack-pcbRules.padTrack)+.2}));
  return {args,mandatory,fixedVias,ground,reservedLines,routingPads:signal.routingPads};
}
export async function routeHybrid(input,{solve,timeBudgetMs=900000,maxAttempts=3,initialRoute,onCheckpoint=()=>{}}={}){
  if(typeof solve!=='function'||!Number.isInteger(timeBudgetMs)||timeBudgetMs<1||timeBudgetMs>900000||!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>6)throw Error('Hybrid需要受控路由器和有界预算');
  const prepared=prepareHybridRouting(input),{args,mandatory,fixedVias,ground,reservedLines,routingPads}=prepared,started=Date.now(),deadlineMs=started+timeBudgetMs,attempts=[];
  let best=null,proof=null,landed={lines:[],vias:[]};
  if(initialRoute){
    const names=new Set(args.nets.map(n=>n.name));
    if(!Array.isArray(initialRoute.lines)||!Array.isArray(initialRoute.vias)||[...initialRoute.lines,...initialRoute.vias].some(c=>!names.has(c.net)))throw Error('Hybrid续跑铜箔不属于实际输入网络');
    best=structuredClone(initialRoute);proof=assessRoute(args,best);onCheckpoint({attempt:0,phase:'RESUME_RECHECKED',candidate:best,assessment:proof});
  }
  const score=a=>routeAssessmentScore(args,a),better=a=>!proof||compareRouteScores(score(a),score(proof))<0;
  const finish=(raw,attempt,styleOnly=false)=>{
    let candidate={...raw,vias:[...raw.vias.filter(v=>v.net!==args.groundNet),...(ground.vias||[])]},a=assessRoute(args,candidate),changes=[];
    const finishDeadline=Math.min(deadlineMs,Date.now()+45000),progress=stage=>onCheckpoint({attempt,phase:'FINISH-'+stage,summary:a.summary});progress('initial');
    const take=(label,r)=>{if(compareRouteScores(score(r.assessment),score(a))<=0){candidate=r.route;a=r.assessment;changes.push({label,moves:r.moves?.length??0});}};
    try{
    if(!styleOnly){
    const finished=finishCopper({...args,...candidate,netPairs:args.dpPairs||[],obstacleLines:reservedLines,deadlineMs:finishDeadline});
    const f={...candidate,lines:finished.lines},fa=assessRoute(args,f);if(compareRouteScores(score(fa),score(a))<=0){candidate=f;a=fa;}
    progress('copper');
    take('holes',repairHoleClearance(args,candidate,a,{evaluate:assessRoute,deadlineMs:finishDeadline}));progress('holes');
    take('seams',repairFanoutSeams(args,candidate,a,{evaluate:assessRoute,reservedLines,deadlineMs:finishDeadline}));progress('seams');
    }
    // First complete topology and physical clearance. Expensive junction styling
    // on a route that still needs rip-up consumes the budget and is discarded.
    if(!a.summary.unconnected&&!a.summary.clearance&&!a.summary.width&&!a.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY')){
      if(styleOnly){take('pad-exits',repairPadExitBranches(args,candidate,a,{evaluate:assessRoute,reservedLines,deadlineMs:Math.min(finishDeadline,Date.now()+20000)}));progress('pad-exits');}
      take('entries',repairJunctionEntries(args,candidate,a,{evaluate:assessRoute,deadlineMs:Math.min(finishDeadline,Date.now()+20000)}));progress('entries');
      if(!styleOnly){take('pad-exits',repairPadExitBranches(args,candidate,a,{evaluate:assessRoute,reservedLines,deadlineMs:Math.min(finishDeadline,Date.now()+20000)}));progress('pad-exits');}
    }
    if(a.ok){const assess=lines=>assessRoute(args,{...candidate,lines}),safe=planSafeMicroCleanup({...args,...candidate},{assess,isGround:n=>n===args.groundNet}),bends=planTinyBendRepair({...args,...candidate,lines:safe.lines},{assess,isGround:n=>n===args.groundNet});candidate={...candidate,lines:bends.lines};a=assessRoute(args,candidate);changes.push({label:'safe-cleanup',removed:safe.removed.length,bends:bends.repaired.length});}
    }catch(error){if(error.code!=='ROUTE_TIME_BUDGET')throw error;changes.push({label:'finishing-budget',retained:true});}
    return {candidate,assessment:a,changes};
  };
  for(let i=0;i<maxAttempts&&Date.now()<deadlineMs;i++){
    if(proof?.ok)break;
    if(best&&proof.violations.length&&proof.violations.every(v=>v.rule==='TEARDROP_EXIT')){
      const r=finish(best,i+1,true),accepted=better(r.assessment);attempts.push({attempt:i+1,accepted,styleOnly:true,changes:r.changes,summary:r.assessment.summary});onCheckpoint({attempt:i+1,phase:'FINISHED',...r});
      if(accepted){best=r.candidate;proof=r.assessment;}if(proof.ok)break;continue;
    }
    let fixed={lines:mandatory,vias:fixedVias},mandatoryLines=mandatory,removed=[];
    if(best){
      fixed={lines:unique([...best.lines,...mandatory]),vias:best.vias.filter(v=>v.net!==args.groundNet)};
      if(i>=2){
        const pending=[...new Set(proof.violations.filter(v=>v.rule==='ENDPOINT_CONNECTIVITY').map(v=>v.net))],extra={lines:[],vias:[]};
        for(const focus of pending){const p=planRepairLandings(args,{routingPads,selected:[focus],focus,lines:[...mandatory,...landed.lines,...extra.lines],vias:[...fixedVias,...(ground.vias||[]),...landed.vias,...extra.vias],reservedLines});if(!p.unplanned.length){extra.lines.push(...p.lines);extra.vias.push(...p.vias);}}
        landed={lines:[...landed.lines,...extra.lines],vias:[...landed.vias,...extra.vias]};
        const blockers=new Set();for(const l of best.lines)if(!mandatory.some(m=>escapeLineKey(m)===escapeLineKey(l))&&!copperChangeFits([l],landed.lines,{...args,pads:[],vias:landed.vias}))blockers.add(l.net);
        for(const v of best.vias.filter(v=>v.net!==args.groundNet))if(!copperViaFits(v,{...args,pads:[],lines:landed.lines,vias:landed.vias}))blockers.add(v.net);
        removed=[...blockers];fixed={lines:unique([...best.lines.filter(l=>!blockers.has(l.net)),...mandatory,...landed.lines]),vias:[...best.vias.filter(v=>v.net!==args.groundNet&&!blockers.has(v.net)),...landed.vias]};mandatoryLines=unique([...mandatory,...landed.lines]);
      }
    }
    const request={args,initialCopper:fixed,mandatoryLines,reservedLines,fixedGroundVias:ground.vias||[],protectOnlyNecks:i>0,deadlineMs,attempt:i+1};
    try{
      const raw=await solve(request);onCheckpoint({attempt:i+1,phase:'RAW',candidate:raw});
      const r=finish(raw,i+1),accepted=better(r.assessment);attempts.push({attempt:i+1,accepted,removed,changes:r.changes,summary:r.assessment.summary});onCheckpoint({attempt:i+1,phase:'FINISHED',...r});
      if(accepted){best=r.candidate;proof=r.assessment;}if(proof?.ok)break;
    }catch(error){attempts.push({attempt:i+1,accepted:false,error:error.message});if(Date.now()>=deadlineMs)break;}
  }
  if(!best)throw Error('Hybrid没有可独立评估的候选: '+JSON.stringify(attempts));
  return {...best,report:{...best.report,failed:[...new Set(proof.violations.filter(v=>['UNCONNECTED','ENDPOINT_CONNECTIVITY'].includes(v.rule)).map(v=>v.net))].map(net=>({net})),acceptance:proof,repair:{ok:proof.ok,engine:'hybrid-experimental',attempts,ms:Date.now()-started,stopReason:proof.ok?'ACCEPTED':Date.now()>=deadlineMs?'TIME_BUDGET':'ATTEMPT_LIMIT'}},groundAccessPlan:ground,fanoutPlan:args.fanoutPlan};
}
