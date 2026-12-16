/** Candidate ordering only. Full required-rule acceptance remains unchanged. */
export function compareRouteScores(a,b){
  for(let i=0;i<Math.max(a.length,b.length);i++){const d=(a[i]??0)-(b[i]??0);if(d)return d;}
  return 0;
}

export function routeFailureScore(failed,nets,{priorityNets=[]}={}){
  const pins=new Map(nets.map(n=>[n.name,n.pins.length])),priority=new Set(priorityNets),byNet=new Map();
  for(const f of failed){
    const left=Math.max(1,Array.isArray(f.left)?f.left.length:Array.isArray(f.blockedPads)?f.blockedPads.length:Math.max(1,(pins.get(f.net)??2)-1));
    byNet.set(f.net,Math.max(byNet.get(f.net)??0,left));
  }
  return [[...byNet].filter(([n])=>priority.has(n)).reduce((s,[,v])=>s+v,0),[...byNet.values()].reduce((s,v)=>s+v,0),byNet.size];
}

export function routeAssessmentScore(args,assessment){
  const violations=assessment.violations||[],priority=new Set(args.priorityNets||[]),groups=new Map();
  for(const v of violations)if(['UNCONNECTED','ENDPOINT_CONNECTIVITY'].includes(v.rule)){
    const count=Number.isFinite(v.groups)?v.groups:Array.isArray(v.groups)?v.groups.length:v.islands??2;
    groups.set(v.net,Math.max(groups.get(v.net)??0,Math.max(1,count-1)));
  }
  // Severe geometry is never tradable for extra connectivity. Once those
  // invariants pass, open topology is primary so cosmetic local repairs cannot
  // roll a better-connected route back into a worse one.
  const severe=violations.filter(v=>v.rule.startsWith('clr-')||['COPPER_LAYER','INVALID_GEOMETRY','UNVERIFIED_GEOMETRY','OUTWARD_FANOUT','GROUND_ACCESS',
    'COPPER_EDGE','TRACE_DIRECTION','TRACE_ACUTE_CORNER'].includes(v.rule)).length;
  const openGroups=[...groups.values()].reduce((s,v)=>s+v,0),openNets=groups.size;
  const priorityGroups=[...groups].filter(([n])=>priority.has(n)).reduce((s,[,v])=>s+v,0);
  const hard=violations.filter(v=>v.rule==='TARGET_WIDTH').length;
  return [severe,openGroups,priorityGroups,openNets,hard,violations.length];
}


