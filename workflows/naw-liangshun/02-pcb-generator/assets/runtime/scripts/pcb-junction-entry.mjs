/** Redirect a grazing contact through the real joint centre, preserving outer copper. */
import {copperChangeFits} from './p2-pcbmaze.mjs';
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
function paths(a,b){
  const dx=b[0]-a[0],dy=b[1]-a[1],d=Math.min(Math.abs(dx),Math.abs(dy));
  return [[a,[a[0]+Math.sign(dx)*d,a[1]+Math.sign(dy)*d],b],[a,[b[0]-Math.sign(dx)*d,b[1]-Math.sign(dy)*d],b]]
    .map(ps=>ps.filter((p,i)=>!i||distance(p,ps[i-1])>1e-6));
}
const count=(p,rule)=>p.violations.filter(v=>v.rule===rule).length;
export function repairJunctionEntries(args,route,assessment,{evaluate,deadlineMs=Infinity,maxMoves=32}={}){
  if(typeof evaluate!=='function')throw Error('泪滴入口修复需要完整验收器');
  let current=route,proof=assessment;const moves=[];
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let accepted=false;
    for(const issue of proof.violations.filter(v=>v.rule==='TEARDROP_EXIT')){
      const l=current.lines[issue.line],joint=issue.joint?.pad?args.pads.find(p=>p.k===issue.joint.pad):current.vias[issue.joint?.via];
      if(!l||!joint||args.protectedNets?.includes(l.net))continue;
      const a=[l.x1,l.y1],b=[l.x2,l.y2],centre=[joint.x,joint.y],length=distance(a,b);if(length<1e-6)continue;
      const t=((centre[0]-a[0])*(b[0]-a[0])+(centre[1]-a[1])*(b[1]-a[1]))/(length*length);
      const radius=joint.hw!=null?Math.hypot(joint.hw,joint.hh):joint.diameter/2;
      const at=f=>[a[0]+f*(b[0]-a[0]),a[1]+f*(b[1]-a[1])];
      const projected=at(t),perpendicular=distance(projected,centre),contact=Math.sqrt(Math.max(0,(radius+l.w/2)**2-perpendicular**2));
      candidates: for(const extra of [.1,.5,1,2,4,8,16,24]){
        const lo=Math.max(0,t-(contact+extra)/length),hi=Math.min(1,t+(contact+extra)/length),left=at(lo),right=at(hi);
        for(const first of paths(left,centre))for(const second of paths(centre,right)){
          if(Date.now()>=deadlineMs)break;
          const ps=[a,...first,...second,b].filter((p,i,ps)=>!i||distance(p,ps[i-1])>1e-6);
          const parts=ps.slice(1).map((q,i)=>({...l,x1:ps[i][0],y1:ps[i][1],x2:q[0],y2:q[1]}));
          const others=current.lines.filter((_,i)=>i!==issue.line);
          if(!copperChangeFits(parts,others,{...args,vias:current.vias}))continue;
          const candidate={...current,lines:[...current.lines.slice(0,issue.line),...parts,...current.lines.slice(issue.line+1)]};
          const next=evaluate(args,candidate);
          if(next.summary.teardropMissing>=proof.summary.teardropMissing||next.summary.clearance>proof.summary.clearance||next.summary.unconnected>proof.summary.unconnected||next.summary.width>proof.summary.width
            ||count(next,'ENDPOINT_CONNECTIVITY')>count(proof,'ENDPOINT_CONNECTIVITY')||count(next,'ORPHAN_COPPER')>count(proof,'ORPHAN_COPPER'))continue;
          moves.push({net:l.net,joint:issue.joint,line:issue.line,missingBefore:proof.summary.teardropMissing,missingAfter:next.summary.teardropMissing,extraMil:extra});
          current=candidate;proof=next;accepted=true;break candidates;
        }
        if(accepted)break;
      }
      if(accepted)break;
    }
    if(!accepted)break;
  }
  return {route:current,assessment:proof,moves,status:proof.ok?'OFFLINE_PASS_REQUIRES_NATIVE_AND_COLD':'NOT_VERIFIED'};
}
