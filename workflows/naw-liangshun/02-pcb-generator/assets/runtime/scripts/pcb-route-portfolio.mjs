/** Select compatible whole-net routes from independently assessed candidates. No EDA writes. */
import {copperChangeFits,copperViaFits} from './p2-pcbmaze.mjs';
import {compareRouteScores,routeAssessmentScore} from './pcb-route-score.mjs';
const key=o=>JSON.stringify({lines:o.lines.map(l=>[l.layer,l.w,...[[l.x1,l.y1],[l.x2,l.y2]].sort().flat()]).sort(),vias:o.vias.map(v=>[v.x,v.y,v.diameter,v.holeDiameter]).sort()});
export function combineRoutePortfolio(args,candidates,{evaluate,deadlineMs=Infinity,maxNodes=20000}={}){
  if(typeof evaluate!=='function'||!candidates.length)throw Error('Portfolio needs candidates and independent assessment');
  const nets=args.nets.filter(n=>n.pins.length>=2).map(n=>n.name),domains=new Map(nets.map(n=>[n,[]])),sources=[],cache=new Map();let optionId=0,nodes=0,timedOut=false;
  const evaluated=candidates.map((entry,index)=>{
    const route=entry.route??entry,assessment=evaluate(args,route);sources.push({index,id:entry.id??String(index),summary:assessment.summary,violations:assessment.violations.length});return {route,assessment,index};
  });
  const fixedVias=evaluated[0].route.vias.filter(v=>!nets.includes(v.net)).map(v=>({...v}));
  // Connectivity first may retain a teardrop issue as a later repair task. The
  // final result is always evaluated with every rule; this is not a waiver.
  for(const {route,assessment,index}of evaluated){
    if(assessment.violations.some(v=>!v.nets?.length))continue;
    const bad=new Set(assessment.violations.filter(v=>!['TEARDROP_EXIT','ROUTER_FAILED'].includes(v.rule)).flatMap(v=>v.nets));
    for(const net of nets){if(bad.has(net)||args.protectedNets?.includes(net)&&index!==0)continue;
      const lines=route.lines.filter(l=>l.net===net),vias=route.vias.filter(v=>v.net===net),option={id:optionId++,net,source:index,lines,vias};option.key=key(option);
      if(!copperChangeFits(lines,[],{pads:[],vias:fixedVias,outlineSegs:[]})||!vias.every(v=>copperViaFits(v,{pads:[],lines:[],vias:fixedVias,outlineSegs:[]})))continue;
      option.tears=assessment.violations.filter(v=>v.rule==='TEARDROP_EXIT'&&v.net===net).length;
      option.cost=lines.reduce((s,l)=>s+Math.hypot(l.x2-l.x1,l.y2-l.y1),0)+vias.length*100;
      if(!domains.get(net).some(o=>o.key===option.key))domains.get(net).push(option);
    }
  }
  const missing=nets.filter(n=>!domains.get(n).length),counts=Object.fromEntries([...domains].map(([n,d])=>[n,d.length]));
  if(missing.length)return {ok:false,reason:'MISSING_NET_OPTIONS',missing,sources,counts};
  for(const d of domains.values())d.sort((a,b)=>a.tears-b.tears||Number(a.source!==0)-Number(b.source!==0)||a.cost-b.cost);
  const mates=new Map((args.dpPairs||[]).flatMap(([a,b])=>[[a,b],[b,a]]));
  const compatible=(a,b)=>{
    if(mates.get(a.net)===b.net&&a.source!==b.source)return false;
    const k=a.id<b.id?a.id+'/'+b.id:b.id+'/'+a.id;if(cache.has(k))return cache.get(k);
    if(Date.now()>=deadlineMs){timedOut=true;return false;}
    const context={pads:[],outlineSegs:[],slots:[],netPairs:args.dpPairs||[]};
    const ok=copperChangeFits(a.lines,b.lines,{...context,vias:b.vias})&&copperChangeFits(b.lines,a.lines,{...context,vias:a.vias})
      &&a.vias.every(v=>copperViaFits(v,{...context,lines:b.lines,vias:b.vias}));
    cache.set(k,ok);return ok;
  };
  const search=(remaining,chosen)=>{
    if(Date.now()>=deadlineMs||++nodes>maxNodes){timedOut=true;return null;}
    if(!remaining.size)return chosen;
    const [net,options]=[...remaining].sort((a,b)=>a[1].length-b[1].length||args.nets.find(n=>n.name===b[0]).pins.length-args.nets.find(n=>n.name===a[0]).pins.length)[0];
    for(const option of options){
      const next=new Map();let possible=true;
      for(const [other,otherOptions]of remaining){if(other===net)continue;const valid=otherOptions.filter(o=>compatible(option,o));if(!valid.length){possible=false;break;}next.set(other,valid);}
      if(!possible){if(timedOut)return null;continue;}
      const solution=search(next,[...chosen,option]);if(solution)return solution;if(timedOut)return null;
    }
    return null;
  };
  const chosen=search(domains,[]);
  if(!chosen)return {ok:false,reason:timedOut?'TIME_BUDGET':'NO_COMPATIBLE_SELECTION',sources,counts,nodes,pairChecks:cache.size};
  const route={lines:chosen.flatMap(o=>o.lines.map(l=>({...l}))),vias:[...fixedVias,...chosen.flatMap(o=>o.vias.map(v=>({...v})))],report:{failed:[],portfolio:{sources,selection:chosen.map(o=>({net:o.net,source:o.source})),nodes,pairChecks:cache.size,scope:'Whole-net selection, not native verification'}}},assessment=evaluate(args,route);
  route.report.failed=assessment.violations.filter(v=>v.rule==='UNCONNECTED').map(v=>({net:v.net,reason:'Independent portfolio connectivity'}));
  const best=evaluated.slice().sort((a,b)=>compareRouteScores(routeAssessmentScore(args,a.assessment),routeAssessmentScore(args,b.assessment)))[0];
  return {ok:assessment.ok,reason:assessment.ok?'OFFLINE_PASSED':'REQUIRES_REPAIR',route,assessment,sources,counts,nodes,pairChecks:cache.size,
    improved:compareRouteScores(routeAssessmentScore(args,assessment),routeAssessmentScore(args,best.assessment))<0};
}
