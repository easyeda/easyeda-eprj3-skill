/** Recover useful branches of a displaced net; trim conflicts, then require a complete independent evaluation. */
import {copperChangeFits,copperViaFits} from './p2-pcbmaze.mjs';
import {brokenSignalNets} from './pcb-connectivity.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
export function recoverNeighbourCopper(args,route,reference,assessment,{evaluate,nets=[],focus,reservedLines=[],deadlineMs=Infinity}={}){
  if(typeof evaluate!=='function')throw Error('邻网铜箔恢复需要完整验收器');
  const excluded=new Set([args.groundNet,focus,...(args.protectedNets||[]),...(args.dpPairs||[]).flat()]),broken=new Set(assessment.violations.filter(v=>v.rule==='ENDPOINT_CONNECTIVITY').map(v=>v.net)),steps=[];
  let current=route,proof=assessment;
  for(const net of nets){
    if(Date.now()>=deadlineMs)break;if(excluded.has(net)||!broken.has(net))continue;
    const pads=args.pads.filter(p=>p.net===net),oldLines=reference.lines.filter(l=>l.net===net),oldVias=reference.vias.filter(v=>v.net===net);
    if(!oldLines.length||brokenSignalNets({pads,lines:oldLines,vias:oldVias},{isGround:()=>false,copperLayers:args.copperLayers??4}).length)continue;
    const lines=current.lines.filter(l=>l.net!==net),vias=current.vias.filter(v=>v.net!==net),removed=[],trimmed=[];
    for(const via of oldVias)if(copperViaFits(via,{...args,lines:[...lines,...reservedLines],vias}))vias.push(via);else removed.push({kind:'via',via});
    let timedOut=false;
    for(const l of oldLines){
      if(Date.now()>=deadlineMs){timedOut=true;break;}
      const ctx={...args,vias},others=[...lines,...reservedLines];
      if(copperChangeFits([l],others,ctx)){lines.push(l);continue;}
      const count=Math.ceil(Math.hypot(l.x2-l.x1,l.y2-l.y1)/Math.max(.5,Math.min(2,args.gridMil??1)));let begin=null;
      // Each retained capsule is checked in full; sampling never licenses an unchecked gap.
      for(let i=0;i<count;i++){
        if(Date.now()>=deadlineMs){timedOut=true;break;}
        const part={...l,x1:l.x1+(l.x2-l.x1)*i/count,y1:l.y1+(l.y2-l.y1)*i/count,x2:l.x1+(l.x2-l.x1)*(i+1)/count,y2:l.y1+(l.y2-l.y1)*(i+1)/count},fits=copperChangeFits([part],others,ctx);
        if(fits&&begin==null)begin={...part};if(fits){begin.x2=part.x2;begin.y2=part.y2;}
        if(begin&&(!fits||i===count-1)){lines.push(begin);trimmed.push(begin);begin=null;}
      }
      removed.push({kind:'line',line:l});if(timedOut)break;
    }
    if(timedOut){steps.push({net,accepted:false,reason:'TIME_BUDGET'});break;}
    const candidate={...current,lines,vias,report:{...current.report,failed:(current.report?.failed||[]).filter(v=>v.net!==net)}},next=evaluate(args,candidate),accepted=compareRouteScores(routeAssessmentScore(args,next),routeAssessmentScore(args,proof))<0;
    steps.push({net,accepted,removed,trimmed,before:proof.summary,after:next.summary});
    if(accepted){current=candidate;proof=next;}
  }
  return {route:current,assessment:proof,steps};
}
