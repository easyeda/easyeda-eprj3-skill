/** Offline whole-group proposals. Native placement remains a serial guarded action. */
import {createHash} from 'node:crypto';
import {createLayoutRegularityContext,auditFunctionalRegularity,functionalRowTemplates} from '../workflow/lib/layout-regularity.mjs';
import {moveApiPads,geometryBox,apiPlacementNode,sameComponentAngle} from '../workflow/lib/placement-geometry.mjs';
import {assessServicePlacement} from '../workflow/lib/layout-services.mjs';
import {checkPlacement} from './guard.mjs';
import {placementImpact} from './impact.mjs';
import {evaluateExits} from './exits.mjs';
import {previewDesignatorLanes} from './designator-lanes.mjs';

export function previewPlacementRows(board,circuit,rules,{count=3,maxCandidates=96,coordSourceOf,validateFinal,designatorBounds,nativeSource}={}){
  if(!Number.isInteger(count)||count<1||count>10)throw Error('Row preview count must be 1..10');
  if(!Number.isInteger(maxCandidates)||maxCandidates<0||maxCandidates>192)throw Error('Row candidate budget must be 0..192');
  const context=createLayoutRegularityContext(board,circuit,rules),inventory=auditFunctionalRegularity(context),candidates=[],rejected=[],pending=[];
  const missingGeometry=[...context.nodes.values()].filter(n=>!n.box).map(n=>n.ref);
  if(missingGeometry.length)return {ok:true,kind:'placement_rows',status:'PARTIAL_NOT_VERIFIED',inventory,candidates:[],
    budget:{maxCandidates,considered:0,available:0,exhausted:false},acceptedCount:0,rejectedCount:0,rejectedSample:[],
    pending:[{reason:'MEASURED_PLACEMENT_GEOMETRY_REQUIRED',refs:missingGeometry}],scope:'Missing measured geometry prevents final group validation; no candidates admitted'};
  let considered=0,exhausted=false;
  const initialService=board.components.length?assessServicePlacement(board,board.components[0],{x:board.components[0].x,y:board.components[0].y,rotationDeg:board.components[0].rotationDeg??0},circuit):null;
  const exitCores=board.components.filter(c=>c.pads?.length>=6),exitOptions={lengthMil:circuit.pcb?.escapeCorridors?.lengthMil??120};
  const initialExits=new Map(exitCores.map(c=>[c.ref,evaluateExits(board,c,{x:c.x,y:c.y,rotationDeg:c.rotationDeg??0},exitOptions)]));
  // Round-robin templates keep the first large group from consuming the whole budget.
  for(const group of context.visualGroups.filter(g=>!g.eligible))pending.push({group:group.id,reason:'CRITICAL_ENDPOINT_LIMIT_REQUIRED',refs:group.blockedRefs});
  const groups=context.arrangementGroups.map(group=>({group,templates:functionalRowTemplates(context,group)}));
  const available=groups.reduce((s,g)=>s+g.templates.length,0),depth=Math.max(0,...groups.map(g=>g.templates.length));
  for(let i=0;i<depth&&!exhausted;i++)for(const entry of groups){
    const template=entry.templates[i];if(!template)continue;
    if(considered>=maxCandidates){exhausted=true;break;}considered++;
    const {group}=entry,poses=template.poses,before=template.before.costMil,rowBefore=template.before.row;
    if(template.rowRegressions.length){rejected.push({group:group.id,reason:'RELATED_ROW_REGRESSION',groups:template.rowRegressions});continue;}
    if(template.estimatedImprovementMil<=.02)continue;
    const endpointReview=template.after.endpointReview;
    if(endpointReview?.unboundPads){pending.push({group:group.id,reason:'VISUAL_TERMINAL_REVIEW_REQUIRED'});continue;}
    if(endpointReview?.maxIncreaseMil>.15){rejected.push({group:group.id,reason:'VISUAL_TERMINAL_DISTANCE_REGRESSION',maxIncreaseMil:endpointReview.maxIncreaseMil});continue;}
    const moving=group.refs.filter(ref=>{const c=context.by.get(ref),p=poses[ref];return Math.hypot(p.x-c.x,p.y-c.y)>.0001||!sameComponentAngle(p.rotation,c.rotationDeg??0,.0001);});
    if(!moving.length)continue;
    const fixed=moving.filter(ref=>(circuit.pcb?.lockedRefs||[]).includes(ref));
    if(fixed.length){rejected.push({group:group.id,reason:'LOCKED_OBJECT',refs:fixed});continue;}
    const wired=moving.filter(ref=>{const c=context.by.get(ref);return !placementImpact(board,{...c,pads:c.pads.map(p=>({...p,hw:p.hw??p.w/2,hh:p.hh??p.h/2}))}).canMoveDirectly;});
    if(wired.length){rejected.push({group:group.id,reason:'WIRED_COMPONENT',refs:wired});continue;}
    const finalBoard={...board,components:board.components.map(c=>{const p=poses[c.ref];if(!p)return c;const n=apiPlacementNode(c);return {...c,x:p.x,y:p.y,rotationDeg:p.rotation,layerId:p.layer,
      pads:moveApiPads(c,{x:p.x,y:p.y,rotationDeg:p.rotation,layerId:p.layer}),nativeEnvelope:geometryBox(n.geometry,p)};})};
    const proof=validateFinal?validateFinal(finalBoard,poses):null;
    if(rules.projectPlacementRequired&&!proof){pending.push({group:group.id,reason:'NATIVE_PROJECT_VALIDATOR_REQUIRED'});continue;}
    if(proof&&!proof.ok){rejected.push({group:group.id,reason:'PROJECT_PLACEMENT',detail:proof.reason||proof.failedRules});continue;}
    // Full-group native validation replaces only the single-pose project callback.
    // Keep functional membership bound to the observed board during comparison.
    const terminalIndex=new Map();for(const c of finalBoard.components)for(const pad of c.pads||[])if(pad.net){
      if(!terminalIndex.has(pad.net))terminalIndex.set(pad.net,[]);terminalIndex.get(pad.net).push({ref:c.ref,pad});
    }
    const finalContext={...context,nodes:new Map(finalBoard.components.map(c=>[c.ref,apiPlacementNode(c)])),by:new Map(finalBoard.components.map(c=>[c.ref,c])),terminalIndex};
    const finalRules={...rules,layoutRegularityContext:finalContext,...(proof?{placementProjectCheck:()=>proof}:{})};
    const failed=moving.flatMap(ref=>{const c=finalBoard.components.find(c=>c.ref===ref),p=poses[ref];
      return checkPlacement(finalBoard,c,{x:p.x,y:p.y,rotationDeg:p.rotation,layerId:p.layer},finalRules,{coordSourceOf}).checks.filter(c=>c.status==='FAIL').map(c=>({ref,rule:c.rule}));});
    if(failed.length){rejected.push({group:group.id,reason:'UNIFIED_PLACEMENT_CHECK',failed});continue;}
    const exitRegressions=exitCores.flatMap(c=>{
      const next=finalBoard.components.find(n=>n.ref===c.ref),a=initialExits.get(c.ref),b=evaluateExits(finalBoard,next,{x:next.x,y:next.y,rotationDeg:next.rotationDeg??0},exitOptions);
      const formerlyClear=new Set(a.perPad?.filter(p=>p.status==='CLEAR').map(p=>String(p.padNumber)));
      return !a.ok||!b.ok||b.perPad.some(p=>formerlyClear.has(String(p.padNumber))&&p.status!=='CLEAR')?[c.ref]:[];
    });
    if(exitRegressions.length){rejected.push({group:group.id,reason:'NEIGHBOR_EXIT_REGRESSION',refs:exitRegressions});continue;}
    let service;
    try{service=assessServicePlacement(finalBoard,finalBoard.components[0],{x:finalBoard.components[0].x,y:finalBoard.components[0].y,rotationDeg:finalBoard.components[0].rotationDeg??0},circuit);}
    catch(e){pending.push({group:group.id,reason:e.message});continue;}
    if(!service.services.ok||!service.exits.ok){rejected.push({group:group.id,reason:'SERVICE_OR_ESCAPE',failedRules:service.services.checks.filter(c=>c.status!=='PASS').map(c=>c.rule),exitViolations:service.exits.violations?.length});continue;}
    const after=template.after.costMil,rowAfter=template.after.row;
    if(after>=before-.02||rowAfter.baselineErrorMil>rowBefore.baselineErrorMil+.02)continue;
    // Aesthetic gains cannot pay for worse declared service distances or exits.
    const oldChecks=new Map(initialService.services.checks.map(c=>[c.rule,c]));
    const worseService=service.services.checks.some(c=>{const old=oldChecks.get(c.rule);return old&&['distanceMil','sourceDistanceMil'].some(k=>Number.isFinite(c[k])&&c[k]>old[k]+.15);});
    if(worseService||service.costMil>initialService.costMil+.15){rejected.push({group:group.id,reason:'SERVICE_COST_REGRESSION'});continue;}
    candidates.push({group:group.id,basis:group.basis,reason:group.reason,axis:template.axis,baseline:template.baseline,rows:template.rows,orientation:template.orientation,offset:template.offset,gapMil:template.gapMil,poses,movingRefs:moving,
      before:{costMil:before,row:rowBefore,affectedGroups:template.before.affectedGroups},after:{costMil:after,row:rowAfter,affectedGroups:template.after.affectedGroups},improvementMil:before-after,hardStatus:'PASS',serviceChecks:service.services.checks,endpointReview,
      electricalOwnership:group.electricalOwnership??'SEE_FUNCTIONAL_EVIDENCE',
      planHash:createHash('sha256').update(JSON.stringify({context:context.key,group:group.id,poses})).digest('hex')});
  }
  candidates.sort((a,b)=>b.improvementMil-a.improvementMil||a.group.localeCompare(b.group)||a.planHash.localeCompare(b.planHash));
  const top=[],seen=new Set();for(const c of candidates){if(seen.has(c.group))continue;seen.add(c.group);top.push(c);if(top.length>=count)break;}
  for(const candidate of top)candidate.designatorLanes=candidate.rows.length===1&&designatorBounds
    ?previewDesignatorLanes(board,{id:candidate.group,refs:candidate.rows[0],axis:candidate.axis},designatorBounds,{source:nativeSource,poses:candidate.poses})
    :{status:'NOT_VERIFIED',candidates:[],pending:[{rule:'DESIGNATOR_LANE_EVIDENCE',status:'NOT_VERIFIED',reason:candidate.rows.length===1?'Measured native text bounds required':'Multiple lanes require a separate combined text plan'}]};
  return {ok:true,kind:'placement_rows',status:exhausted?'BUDGET_EXHAUSTED_NOT_VERIFIED':pending.length?'PARTIAL_NOT_VERIFIED':'OFFLINE_PREVIEW_ONLY',inventory,candidates:top,
    budget:{maxCandidates,considered,available,exhausted},acceptedCount:candidates.length,rejectedCount:rejected.length,rejectedSample:rejected.slice(0,8),pending:pending.slice(0,16),
    scope:'Final group geometry preview only. Plans are alternatives, not composable actions. Revalidate the chosen final group and serial order before native writes; no electrical or global routing acceptance.'};
}
