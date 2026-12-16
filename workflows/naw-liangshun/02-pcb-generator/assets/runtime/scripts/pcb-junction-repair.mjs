/** Bounded movement of unanchored trace bends; every accepted candidate is re-proved. */
import {finishCopper,copperChangeFits} from './p2-pcbmaze.mjs';
import {nativeTeardrops} from './pcb-plane.mjs';
export function repairLocalPadJunctions(args,route,assessment,{evaluate,deadlineMs=Infinity,maxNets=1}={}){
  if(!assessment.violations.length||assessment.violations.some(v=>v.rule!=='TEARDROP_EXIT'))return null;
  const deadline=Math.min(deadlineMs,Date.now()+10000),moves=[],changedNets=new Set();
  let current=route,proof=assessment;
  for(let round=0;round<4&&Date.now()<deadline;round++){
    let accepted=false;
    for(const m of proof.violations){
      const l=current.lines[m.line],p=args.pads.find(p=>p.k===m.joint?.pad);
      if(!l||!p||args.protectedNets?.includes(l.net))continue;
      if(!changedNets.has(l.net)&&changedNets.size>=maxNets)continue;
      const ends=[[l.x1,l.y1],[l.x2,l.y2]];
      if(ends.some(([x,y])=>Math.hypot(x-p.x,y-p.y)>Math.hypot(p.hw,p.hh)+2*l.w))continue;
      // Real pad/via anchors stay fixed. Move all incident endpoints together.
      if(ends.some(([x,y])=>args.pads.some(q=>q.net===l.net&&(q.through||q.layer===l.layer)&&Math.hypot(q.x-x,q.y-y)<.05)
        ||current.vias.some(v=>v.net===l.net&&Math.hypot(v.x-x,v.y-y)<.05)))continue;
      for(const fraction of [.5,.75,1,.25]){
        if(Date.now()>=deadline)break;
        const dx=(p.x-(l.x1+l.x2)/2)*fraction,dy=(p.y-(l.y1+l.y2)/2)*fraction;
        const parts=[],others=[];
        for(const q of current.lines){const moved={...q};let changed=false;
          if(q.net===l.net&&q.layer===l.layer)for(const end of[1,2])if(ends.some(([x,y])=>Math.hypot(q['x'+end]-x,q['y'+end]-y)<.01)){
            moved['x'+end]+=dx;moved['y'+end]+=dy;changed=true;
          }(changed?parts:others).push(moved);
        }
        const data={...args,lines:current.lines,vias:current.vias};
        if(!copperChangeFits(parts,others,data))continue;
        const finished=finishCopper({...data,lines:[...others,...parts]});
        const candidate={...current,lines:[...current.lines.filter(q=>q.net!==l.net),...finished.lines.filter(q=>q.net===l.net)]};
        if(nativeTeardrops({...data,lines:candidate.lines}).missing.length>=proof.summary.teardropMissing)continue;
        const checked=evaluate(args,candidate);
        if(checked.violations.some(v=>v.rule!=='TEARDROP_EXIT')||checked.violations.length>=proof.violations.length)continue;
        moves.push({net:l.net,pad:p.k,fraction,offsetMil:[dx,dy],missingBefore:proof.summary.teardropMissing,missingAfter:checked.summary.teardropMissing});
        current=candidate;proof=checked;changedNets.add(l.net);accepted=true;break;
      }
      if(accepted)break;
    }
    if(!accepted||proof.ok)break;
  }
  return moves.length?{...current,report:{...current.report,localJunctionRepairs:[...(current.report.localJunctionRepairs||[]),...moves]}}:null;
}
