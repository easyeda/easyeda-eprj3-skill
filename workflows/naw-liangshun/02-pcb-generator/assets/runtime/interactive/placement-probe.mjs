import { moveApiPads } from '../workflow/lib/placement-geometry.mjs';
import { predictPlacementGeometry } from '../workflow/lib/layout-only.mjs';
import { bindFanoutRules, withLayoutKeyCache } from './fanout.mjs';
import { checkSegment, checkVia, isGroundNet } from './guard.mjs';
import { netConnectivity, padLayerCompatible } from './geometry.mjs';
import { buildGroundPlan } from './ground.mjs';

/** Bounded, non-mutating trial using the real candidate generator and guards.
 * routeSearch is injected by candidates.mjs to keep the dependency graph acyclic.
 */
export function probePlacementReachability(board,target,pos={},options={}){
  return withLayoutKeyCache(()=>trial(board,target,pos,options));
}
function trial(board,target,pos,{rules,raw,circuit,routeSearch,maxTargets=Infinity,searchBudget={maxShapes:300,maxDurationMs:500}}){
  if(rules)rules={...rules,groundNets:new Set(rules.groundNets||[]),netWidths:rules.netWidths||{},powerNets:rules.powerNets||{}};
  const started=performance.now(),pose={...pos,x:pos.x??target.x,y:pos.y??target.y},moved={...target,...pose,pads:moveApiPads(target,pose)};
  let virtual={...board,components:(board.components||[]).map(c=>c===target||c.componentId&&c.componentId===target.componentId?moved:c),
    lines:[...(board.lines||[])],vias:[...(board.vias||[])]};
  const nets=[...new Set(moved.pads.map(p=>String(p.net||'')).filter(Boolean))],perNet=[],ground=[],deadline=started+searchBudget.maxDurationMs;
  let shapes=0,tried=0,bindingError=null;
  if(!rules||typeof routeSearch!=='function')bindingError='MISSING_UNIFIED_ROUTER';
  else if(board.readIntegrity?.complete===false||!board.outline?.bbox||board.pours?.length||board.solidFills?.length)bindingError='UNSUPPORTED_OR_INCOMPLETE_GEOMETRY';
  else if(rules.signalFanout||rules.groundAccess){
    if(!raw||!circuit)bindingError='MISSING_NATIVE_FANOUT_GEOMETRY';
    else try{
      const predicted=predictPlacementGeometry(raw,{[target.ref]:{x:pose.x,y:pose.y,rotation:pose.rotationDeg??target.rotationDeg??0,layer:pose.layerId??target.layerId??1}});
      rules=bindFanoutRules(virtual,rules,predicted,circuit);
      if(!rules.fanoutBinding?.ok)bindingError=rules.signalFanout?'OUTWARD_FANOUT_PLAN':'GROUND_ACCESS_PLAN';
    }catch(e){bindingError=String(e.message||e);}
  }
  const remaining=()=>({maxShapes:searchBudget.maxShapes-shapes,maxDurationMs:Math.min(5000,deadline-performance.now())});
  const apply=candidate=>{
    let next=virtual;
    for(const s of candidate.segments||[]){
      if(!checkSegment(next,s,rules,{anchor:'none'}).ok)return false;
      next={...next,lines:[...next.lines,{...s,id:'probe-line-'+next.lines.length}]};
    }
    for(const v of candidate.vias||[]){
      if(!checkVia(next,v,rules).ok)return false;
      next={...next,vias:[...next.vias,{...v,id:'probe-via-'+next.vias.length}]};
    }
    if(next===virtual)return false;
    virtual=next;return true;
  };
  for(const net of nets){
    const row={net,status:'NOT_VERIFIED',firstOpen:null,connections:[],reason:null};
    perNet.push(row);
    if(bindingError){row.reason=bindingError;continue;}
    if(performance.now()>=deadline){row.reason='SEARCH_BUDGET_EXHAUSTED';continue;}
    if(isGroundNet(net,rules)){
      const item={net,status:'NOT_VERIFIED',spaceVerified:false,connectivity:'NOT_VERIFIED'};ground.push(item);
      try{
        if(!rules.gndByPour)throw Error('GROUND_STRATEGY_UNDECLARED');
        const p=buildGroundPlan(virtual,circuit||{}, {taskId:'placement-probe',revision:0,net,rules,
          unconnectedPads:moved.pads.filter(p=>p.net===net).map(p=>target.ref+':'+p.padNumber)});
        item.spaceVerified=true;item.status='ACCESS_RESERVED';item.padCount=p.pads.length;item.viaCount=p.vias.length;
        item.strategy=p.scope;row.status='GROUND_ACCESS_RESERVED';
      }catch(e){item.reason=row.reason=String(e.message||e);}
      continue;
    }
    if(tried>=maxTargets){row.reason='NETWORK_LIMIT';continue;}tried++;
    let conn=netConnectivity(virtual,net),iterations=0;
    const maxSteps=Math.max(32,conn.padCount*4+32);
    while(!conn.connected&&iterations++<maxSteps){
      const budget=remaining();if(budget.maxShapes<1||budget.maxDurationMs<10){row.reason='SEARCH_BUDGET_EXHAUSTED';break;}
      const pairs=[];
      for(let i=0;i<conn.groups.length;i++)for(let j=i+1;j<conn.groups.length;j++){
        for(const a of conn.groups[i].pads)for(const b of conn.groups[j].pads){
          const pa=conn.pads.find(p=>p.ref===a.ref&&p.padNumber===a.padNumber),pb=conn.pads.find(p=>p.ref===b.ref&&p.padNumber===b.padNumber);
          const layers=(rules.copperLayers||[1,2]).filter(l=>padLayerCompatible(pa,l)&&padLayerCompatible(pb,l)&&!(rules.planeLayers||[]).includes(l));
          if(layers.length)pairs.push({from:a,to:b,layers,d:Math.hypot(pa.x-pb.x,pa.y-pb.y)});
        }
      }
      pairs.sort((a,b)=>a.d-b.d);
      let progressed=false;
      for(const pair of pairs){
        for(const layerId of pair.layers){
          const b=remaining();if(b.maxShapes<1||b.maxDurationMs<10){row.reason='SEARCH_BUDGET_EXHAUSTED';break;}
          const result=routeSearch(virtual,{kind:'path',net,from:pair.from,to:pair.to,searchBudget:b},rules,{layerId,count:1});
          shapes+=Math.max(1,result.search?.considered||0);
          row.connections.push({from:pair.from,to:pair.to,layerId,reason:result.reason||null,search:result.search});
          const candidate=result.candidates?.find(c=>c.legal!==false);
          const prior=virtual;
          if(candidate&&apply(candidate)){
            const next=netConnectivity(virtual,net);
            // A required stem is intermediate progress; only endpoint topology proves success.
            if(candidate.goal==='COMPLETE_REQUIRED_OUTWARD_STEM'||next.groupCount<conn.groupCount){conn=next;progressed=true;break;}
            virtual=prior;row.reason='ENDPOINT_CONNECTION_NOT_PROVEN';break;
          }
          if(result.search?.exhausted)row.reason='SEARCH_BUDGET_EXHAUSTED';
        }
        if(progressed||row.reason==='SEARCH_BUDGET_EXHAUSTED')break;
      }
      if(!progressed){row.reason ||= pairs.length?'NO_LEGAL_CANDIDATE_IN_BOUNDED_SEARCH':'LAYER_OR_ENDPOINT_GEOMETRY_UNSUPPORTED';break;}
    }
    if(conn.connected){row.status=conn.padCount>1?'REACHABLE':'SINGLE_PIN';row.reason=null;row.firstOpen='UNIFIED_VIRTUAL_ROUTE';}
    else row.reason ||= 'SEARCH_STEP_LIMIT';
    row.groupCount=conn.groupCount;
  }
  const signal=perNet.filter(n=>!ground.some(g=>g.net===n.net)),reachable=signal.filter(n=>n.status==='REACHABLE'||n.status==='SINGLE_PIN').length;
  const complete=nets.length>0&&perNet.every(n=>n.status!=='NOT_VERIFIED');
  return {ok:!bindingError,status:complete?'VERIFIED_LOCAL_TRIAL':'NOT_VERIFIED',complete,totalTargets:nets.length,tried,
    reachable,unreachable:signal.length-reachable,notVerified:perNet.filter(n=>n.status==='NOT_VERIFIED').length,
    omittedNets:perNet.filter(n=>['NETWORK_LIMIT','SEARCH_BUDGET_EXHAUSTED'].includes(n.reason)).map(n=>n.net),
    ratio:signal.length?reachable/signal.length:null,perNet,ground,
    search:{...searchBudget,considered:shapes,elapsedMs:performance.now()-started},
    scope:'统一路径候选及规则的虚拟板局部试走；不是布线器完成凭证，不写铜箔；地网仅评估接入空间，最终连通须原生铺铜及冷开 DRC'};
}
export function placementReachabilityGate(result,{all=false}={}){
  const groundOk=result?.ground?.every(g=>g.spaceVerified===true)??false;
  const ok=!!result&&groundOk&&(all?result.complete===true&&result.notVerified===0:result.reachable>0);
  return {required:true,mode:all?'all':'any',ok,ratio:result?.ratio??null,reachable:result?.reachable??0,tried:result?.tried??0,
    complete:result?.complete===true,notVerified:result?.notVerified??null,
    note:'全部模式覆盖完整相关网络和声明出口，端点连接须由虚拟板拓扑证明；遗漏、截断或不支持均为未验证，地网接入单列'};
}
