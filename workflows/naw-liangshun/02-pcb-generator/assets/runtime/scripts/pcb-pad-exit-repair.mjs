/** Replace a pad-corner grazing branch with a short axial exit and 45/90 link. */
import {copperChangeFits,padDist} from './p2-pcbmaze.mjs';
import {retainCopperTopology} from './pcb-finishing-guard.mjs';
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
function paths(a,b){const x=b[0]-a[0],y=b[1]-a[1],d=Math.min(Math.abs(x),Math.abs(y));return [[a,[a[0]+Math.sign(x)*d,a[1]+Math.sign(y)*d],b],[a,[b[0]-Math.sign(x)*d,b[1]-Math.sign(y)*d],b]];}
export function repairPadExitBranches(args,route,assessment,{evaluate,deadlineMs=Infinity,maxMoves=16,reservedLines=[]}={}){
  if(typeof evaluate!=='function')throw Error('Pad exit repair requires full independent assessment');
  const excluded=new Set([args.groundNet,...(args.protectedNets||[]),...(args.dpPairs||[]).flat()]),protectedLines=args.fanoutPlan?.stems?.filter(s=>s.kind==='SIGNAL_STEM').flatMap(s=>s.parts)??[];
  let current=route,proof=assessment;const moves=[];
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let accepted=false;
    for(const issue of proof.violations.filter(v=>v.rule==='TEARDROP_EXIT'&&v.joint?.pad)){
      const pad=args.pads.find(p=>p.k===issue.joint.pad),line=current.lines[issue.line];if(!pad||!line||excluded.has(line.net))continue;
      const centre=[pad.rx??pad.x,pad.ry??pad.y],ends=[[line.x1,line.y1],[line.x2,line.y2]],near=distance(ends[0],centre)<distance(ends[1],centre)?0:1,far=ends[1-near];
      const rays=[ends[near],...current.lines.filter(l=>l.net===line.net&&l.layer===line.layer).flatMap(l=>[[l.x1,l.y1],[l.x2,l.y2]].filter(p=>distance(p,centre)>.1&&distance(p,centre)<2*Math.hypot(pad.hw,pad.hh)))];
      const seen=new Set();
      candidates:for(const target of rays){
        const len=distance(target,centre);if(len<.1)continue;
        const dx=(target[0]-centre[0])/len,dy=(target[1]-centre[1])/len;
        if(Math.min(Math.abs(dx),Math.abs(dy),Math.abs(Math.abs(dx)-Math.abs(dy)))>.001)continue;
        const key=[dx.toFixed(4),dy.toFixed(4)].join('/');if(seen.has(key))continue;seen.add(key);
        let lo=0,hi=2*Math.hypot(pad.hw,pad.hh);for(let i=0;i<28;i++){const m=(lo+hi)/2;if(padDist(centre[0]+dx*m,centre[1]+dy*m,pad)<=0)lo=m;else hi=m;}
        for(const extra of [1,2,4,6,8,12,16,24]){
          if(Date.now()>=deadlineMs)break candidates;
          const anchor=[centre[0]+dx*(hi+extra),centre[1]+dy*(hi+extra)];
          for(const path of paths(anchor,far)){
            const ps=[centre,...path].filter((p,i,a)=>!i||distance(p,a[i-1])>1e-6),parts=ps.slice(1).map((p,i)=>({...line,x1:ps[i][0],y1:ps[i][1],x2:p[0],y2:p[1]})),others=current.lines.filter((_,i)=>i!==issue.line);
            if(!copperChangeFits(parts,[...others,...reservedLines,...(args.obstacleLines||[])],{...args,vias:current.vias}))continue;
            const candidate={...current,lines:[...others,...parts]},guard=retainCopperTopology({pads:args.pads,vias:current.vias,before:current.lines,after:candidate.lines,protectedLines});if(guard.rejected.length)continue;
            const next=evaluate(args,candidate),count=p=>p.violations.reduce((m,v)=>(m[v.rule]=(m[v.rule]||0)+1,m),{}),old=count(proof),now=count(next);
            if(next.summary.teardropMissing>=proof.summary.teardropMissing||Object.entries(now).some(([k,n])=>k!=='TEARDROP_EXIT'&&n>(old[k]||0)))continue;
            moves.push({net:line.net,pad:pad.k,oldLine:issue.line,anchor,extraMil:extra,before:proof.summary,after:next.summary});current=candidate;proof=next;accepted=true;break candidates;
          }
        }
      }
      if(accepted)break;
    }
    if(!accepted)break;
  }
  return {route:current,assessment:proof,moves};
}
