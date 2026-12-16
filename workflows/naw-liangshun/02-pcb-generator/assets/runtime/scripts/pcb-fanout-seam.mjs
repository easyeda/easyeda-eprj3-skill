/** Join exact mandatory fanout tips to grid copper without moving the stems. */
import {copperChangeFits} from './p2-pcbmaze.mjs';
import {escapeLineKey} from './pcb-power-escape.mjs';
import {retainCopperTopology} from './pcb-finishing-guard.mjs';
import {routeAssessmentScore,compareRouteScores} from './pcb-route-score.mjs';
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const point=(l,e)=>[l['x'+e],l['y'+e]];
const at=(l,e,p)=>({...l,['x'+e]:p[0],['y'+e]:p[1]});
const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
const axis45=l=>{const dx=Math.abs(l.x2-l.x1),dy=Math.abs(l.y2-l.y1);return Math.min(dx,dy,Math.abs(dx-dy))<.05;};
function intersection(p,u,q,v){
  const den=cross(u,v);if(Math.abs(den)<1e-9)return null;
  const t=cross([q[0]-p[0],q[1]-p[1]],v)/den;
  return [p[0]+t*u[0],p[1]+t*u[1]];
}
export function repairFanoutSeams(args,route,assessment,{evaluate,reservedLines=[],deadlineMs=Infinity,maxMoves=32}={}){
  if(typeof evaluate!=='function')throw Error('Fanout seam repair requires independent assessment');
  const mandatory=(args.fanoutPlan?.stems||[]).filter(s=>s.kind==='SIGNAL_STEM'),fixed=new Set(mandatory.flatMap(s=>s.parts.map(escapeLineKey)));
  const exclude=new Set([args.groundNet,...(args.protectedNets||[]),...(args.dpPairs||[]).flat()]);
  const maxGap=Math.min(3,Math.max(.3,(args.gridMil??1)*Math.SQRT2+.15));
  const count=a=>a.violations.reduce((m,v)=>(m[v.rule]=(m[v.rule]||0)+1,m),{});
  let current=route,proof=assessment;const moves=[];
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let accepted=false;
    const broken=new Set(proof.violations.filter(v=>v.rule==='ENDPOINT_CONNECTIVITY').map(v=>v.net));
    for(const stem of mandatory){
      if(Date.now()>=deadlineMs)break;if(exclude.has(stem.net)||!broken.has(stem.net))continue;
      const last=stem.parts.at(-1);if(!last)continue;
      const s=stem.exit??[last.x2,last.y2];if(!s.every(Number.isFinite))continue;
      const near=[];
      current.lines.forEach((l,index)=>{if(l.net!==stem.net||l.layer!==last.layer||fixed.has(escapeLineKey(l)))return;
        for(const e of [1,2]){const d=distance(s,point(l,e));if(d>.15&&d<=maxGap)near.push({l,index,e,d});}
      });
      near.sort((a,b)=>a.d-b.d);
      for(const n of near.slice(0,6)){
        const otherEnd=n.e===1?2:1,b=point(n.l,otherEnd),u=[b[0]-n.l['x'+n.e],b[1]-n.l['y'+n.e]],candidates=[];
        const incident=current.lines.map((l,index)=>({l,index})).filter(q=>q.index!==n.index&&q.l.net===stem.net&&q.l.layer===last.layer
          &&[1,2].some(e=>distance(b,point(q.l,e))<=.05));
        const anchored=args.pads.some(p=>p.net===stem.net&&(p.through||p.layer===last.layer)&&distance(b,[p.rx??p.x,p.ry??p.y])<.15)
          ||current.vias.some(v=>v.net===stem.net&&distance(b,[v.x,v.y])<.15);
        // Translate the nearby bend along its next supporting segment. The two
        // existing long segments remain 45/90 degrees; no sub-mil bridge needed.
        if(!anchored&&incident.length===1){
          const q=incident[0],qe=distance(b,point(q.l,1))<=.05?1:2,far=point(q.l,qe===1?2:1),v=[far[0]-b[0],far[1]-b[1]];
          const joint=intersection(s,u,b,v);
          if(joint&&distance(joint,b)<=maxGap*2&&!fixed.has(escapeLineKey(q.l))){
            const first=at(at(n.l,n.e,s),otherEnd,joint),second=at(q.l,qe,joint);
            if(axis45(first)&&axis45(second)&&distance(s,joint)>=.25&&distance(joint,far)>=.25)
              candidates.push({replace:[n.index,q.index],parts:[first,second],mode:'MOVE_GRID_BEND',joint});
          }
        }
        // A straight extension can meet a fixed pad/via or existing T branch.
        const direct=at(n.l,n.e,s);if(axis45(direct))candidates.push({replace:[n.index],parts:[direct],mode:'EXACT_TIP'});
        for(const proposal of candidates){
          if(Date.now()>=deadlineMs)break;
          const remove=new Set(proposal.replace),others=current.lines.filter((_,i)=>!remove.has(i));
          if(!copperChangeFits(proposal.parts,[...others,...reservedLines,...(args.obstacleLines||[])],{...args,vias:current.vias}))continue;
          const candidate={...current,lines:[...others,...proposal.parts]},guard=retainCopperTopology({pads:args.pads,vias:current.vias,before:current.lines,after:candidate.lines,protectedLines:mandatory.flatMap(s=>s.parts)});
          if(guard.rejected.length)continue;
          const next=evaluate(args,candidate),beforeCount=count(proof),afterCount=count(next);
          if(Object.entries(afterCount).some(([k,n])=>n>(beforeCount[k]||0))||compareRouteScores(routeAssessmentScore(args,next),routeAssessmentScore(args,proof))>=0)continue;
          moves.push({pad:stem.pad,net:stem.net,mode:proposal.mode,tip:s,gapMil:n.d,joint:proposal.joint,before:proof.summary,after:next.summary});
          current=candidate;proof=next;accepted=true;break;
        }
        if(accepted)break;
      }
      if(accepted)break;
    }
    if(!accepted)break;
  }
  return {route:current,assessment:proof,moves};
}
