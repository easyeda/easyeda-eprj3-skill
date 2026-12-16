/** Move an unanchored straight section on its neighbouring supporting lines. */
import {copperChangeFits,distSegSeg,padDist} from './p2-pcbmaze.mjs';
import {pcbRules} from './pcb-rules.mjs';
const near=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])<.005;
const ends=l=>[[l.x1,l.y1],[l.x2,l.y2]];
function intersect(a,b,c,d){
  const ux=b[0]-a[0],uy=b[1]-a[1],vx=d[0]-c[0],vy=d[1]-c[1],det=ux*vy-uy*vx;
  if(Math.abs(det)<1e-8)return null;
  const t=((c[0]-a[0])*vy-(c[1]-a[1])*vx)/det;return[a[0]+t*ux,a[1]+t*uy];
}
const count=(proof,rule)=>proof.violations.filter(v=>v.rule===rule).length;
export function repairHoleClearance(args,route,assessment,{evaluate,deadlineMs=Infinity,maxMoves=24}={}){
  if(typeof evaluate!=='function')throw Error('孔间距修复需要完整验收器');
  let current=route,proof=assessment;const moves=[];
  const anchor=(point,l)=>args.pads.some(p=>p.net===l.net&&(p.through||p.layer===l.layer)&&padDist(point[0],point[1],p)<=.01)
    || current.vias.some(v=>v.net===l.net&&Math.hypot(v.x-point[0],v.y-point[1])<=v.diameter/2+.01);
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let accepted=false;
    for(const violation of proof.violations.filter(v=>v.rule==='clr-line-hole')){
      const hole=args.pads.find(p=>p.k===violation.b);if(!hole?.hole?.width)continue;
      for(let index=0;index<current.lines.length&&!accepted;index++){
        const l=current.lines[index];if(l.net!==violation.a)continue;
        const gap=distSegSeg(hole.x,hole.y,hole.x,hole.y,l.x1,l.y1,l.x2,l.y2)-hole.hole.width/2-l.w/2;
        if(gap>=pcbRules.holeTrack-.005)continue;
        const points=ends(l);if(points.some(p=>anchor(p,l)))continue;
        const neighbors=points.map(p=>current.lines.filter((q,i)=>i!==index&&q.net===l.net&&q.layer===l.layer&&ends(q).some(e=>near(p,e))));
        if(neighbors.some(ns=>ns.length!==1)||neighbors[0][0]===neighbors[1][0])continue;
        const length=Math.hypot(l.x2-l.x1,l.y2-l.y1);if(length<.01)continue;
        const normal=[-(l.y2-l.y1)/length,(l.x2-l.x1)/length],mid=[(l.x1+l.x2)/2,(l.y1+l.y2)/2];
        const sign=Math.sign((mid[0]-hole.x)*normal[0]+(mid[1]-hole.y)*normal[1])||1;
        for(const margin of [.05,.2,.5,1,2,4,8]){
          if(Date.now()>=deadlineMs)break;
          const offset=(pcbRules.holeTrack-gap+margin)*sign,shift=p=>[p[0]+normal[0]*offset,p[1]+normal[1]*offset];
          const targets=neighbors.map(ns=>intersect(...ends(ns[0]),shift(points[0]),shift(points[1])));
          if(targets.some(p=>!p))continue;
          const parts=[],others=[],lines=current.lines.map((q,i)=>{
            if(q!==l&&q!==neighbors[0][0]&&q!==neighbors[1][0]){others.push(q);return q;}
            const moved={...q};for(const e of [1,2])for(let j=0;j<2;j++)if(near([q['x'+e],q['y'+e]],points[j])){
              moved['x'+e]=targets[j][0];moved['y'+e]=targets[j][1];
            }
            parts.push(moved);return moved;
          });
          if(parts.some(q=>Math.hypot(q.x2-q.x1,q.y2-q.y1)<.01)||!copperChangeFits(parts,others,{...args,vias:current.vias}))continue;
          const candidate={...current,lines},next=evaluate(args,candidate);
          if(next.summary.clearance>=proof.summary.clearance||next.summary.unconnected>proof.summary.unconnected||next.summary.width>proof.summary.width
            ||next.summary.teardropMissing>proof.summary.teardropMissing||count(next,'ENDPOINT_CONNECTIVITY')>count(proof,'ENDPOINT_CONNECTIVITY')||count(next,'ORPHAN_COPPER')>count(proof,'ORPHAN_COPPER'))continue;
          moves.push({net:l.net,hole:hole.k,line:index,offsetMil:offset,clearanceBefore:proof.summary.clearance,clearanceAfter:next.summary.clearance});
          current=candidate;proof=next;accepted=true;break;
        }
      }
      if(accepted)break;
    }
    if(!accepted)break;
  }
  return {route:current,assessment:proof,moves,status:proof.ok?'OFFLINE_PASS_REQUIRES_NATIVE_AND_COLD':'NOT_VERIFIED'};
}
