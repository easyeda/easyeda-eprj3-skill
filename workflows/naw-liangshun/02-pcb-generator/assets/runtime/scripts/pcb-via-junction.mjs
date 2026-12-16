/** Move an unfixed via by a few mil to make room for a proven taper. */
import {copperChangeFits,copperViaFits,padDist} from './p2-pcbmaze.mjs';
const distance=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const close=(a,b)=>distance(a,b)<.01;
const ends=l=>[[l.x1,l.y1],[l.x2,l.y2]];
const count=(proof,rule)=>proof.violations.filter(v=>v.rule===rule).length;
function paths(a,b){
  const dx=b[0]-a[0],dy=b[1]-a[1],d=Math.min(Math.abs(dx),Math.abs(dy));
  return [[a,[a[0]+Math.sign(dx)*d,a[1]+Math.sign(dy)*d],b],
    [a,[b[0]-Math.sign(dx)*d,b[1]-Math.sign(dy)*d],b]]
    .map(ps=>ps.filter((p,i)=>!i||distance(p,ps[i-1])>1e-6));
}
function combinations(sets){
  return sets.reduce((all,set)=>all.flatMap(prefix=>set.map(item=>[...prefix,item])),[[]]);
}
export function repairViaJunctions(args,route,assessment,{evaluate,fixedVias=[],deadlineMs=Infinity,maxMoves=4}={}){
  if(typeof evaluate!=='function')throw Error('过孔入口修复需要完整验收器');
  let current=route,proof=assessment;const moves=[];
  for(let round=0;round<maxMoves&&Date.now()<deadlineMs;round++){
    let accepted=false;
    for(const issue of proof.violations.filter(v=>v.rule==='TEARDROP_EXIT'&&v.joint?.via!=null)){
      const index=issue.joint.via,via=current.vias[index],line=current.lines[issue.line];
      if(!via||!line||via.fixed||via.stitching||args.protectedNets?.includes(via.net)
        ||fixedVias.some(v=>v.net===via.net&&close([v.x,v.y],[via.x,via.y])))continue;
      if(args.pads.some(p=>p.net===via.net&&padDist(via.x,via.y,p)<=(via.diameter/2)))continue;
      const centre=[via.x,via.y],incident=current.lines.filter(l=>l.net===via.net&&ends(l).some(p=>close(p,centre)));
      if(!incident.length||incident.length>4||incident.some(l=>l.fixed||l.w<(args.netWidths?.[l.net]??args.defaultWidthMil??8)-.005))continue;
      const dx=line.x2-line.x1,dy=line.y2-line.y1,length=Math.hypot(dx,dy);if(length<.01)continue;
      const t=((via.x-line.x1)*dx+(via.y-line.y1)*dy)/(length*length);
      const projection=[line.x1+t*dx,line.y1+t*dy],others=current.lines.filter(l=>!incident.includes(l));
      candidates: for(const step of [0,1,-1,2,-2,3,-3,4,-4,6,-6,8,-8]){
        if(Date.now()>=deadlineMs)break;
        const point=[projection[0]+dx/length*step,projection[1]+dy/length*step];
        if(distance(point,centre)<.01||distance(point,centre)>8)continue;
        const moved={...via,x:point[0],y:point[1]},vias=current.vias.map((v,i)=>i===index?moved:v);
        if(!copperViaFits(moved,{...args,lines:others,vias:vias.filter((_,i)=>i!==index)}))continue;
        const variants=incident.map(l=>{
          const far=ends(l).find(p=>!close(p,centre));
          return far?paths(point,far).map(ps=>ps.slice(1).map((p,i)=>({...l,x1:ps[i][0],y1:ps[i][1],x2:p[0],y2:p[1]}))):[[]];
        });
        for(const choice of combinations(variants)){
          if(Date.now()>=deadlineMs)break candidates;
          const parts=choice.flat();if(!copperChangeFits(parts,others,{...args,vias}))continue;
          const candidate={...current,lines:[...others,...parts],vias},next=evaluate(args,candidate);
          if(next.summary.teardropMissing==null||next.summary.teardropMissing>=proof.summary.teardropMissing
            ||next.summary.unconnected>proof.summary.unconnected||next.summary.clearance>proof.summary.clearance||next.summary.width>proof.summary.width
            ||count(next,'ENDPOINT_CONNECTIVITY')>count(proof,'ENDPOINT_CONNECTIVITY')||count(next,'ORPHAN_COPPER')>count(proof,'ORPHAN_COPPER')
            ||next.violations.some(v=>!v.nets.length))continue;
          moves.push({net:via.net,via:index,from:centre,to:point,missingBefore:proof.summary.teardropMissing,missingAfter:next.summary.teardropMissing});
          current=candidate;proof=next;accepted=true;break candidates;
        }
      }
      if(accepted)break;
    }
    if(!accepted)break;
  }
  return {route:current,assessment:proof,moves,status:proof.ok?'OFFLINE_PASS_REQUIRES_NATIVE_AND_COLD':'NOT_VERIFIED'};
}
