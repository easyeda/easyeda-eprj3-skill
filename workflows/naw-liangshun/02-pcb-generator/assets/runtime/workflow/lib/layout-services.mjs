/** Pad-level placement intent. Geometry is evidence of locality, never circuit performance. */
import {netRole,isConnectorComponent} from './component-roles.mjs';
import {apiPlacementNode,moveApiPads,geometryBox} from './placement-geometry.mjs';
import {escapeCorridorPolicy} from './escape-corridors.mjs';
import {createHash} from 'node:crypto';

const need=(ok,message)=>{if(!ok)throw Error('layoutServices: '+message);};
const key=p=>String(p).replace(/:([^:]*)$/,'.$1');
const padKey=(n,p)=>n.ref+'.'+String(p.num??p.padNumber??p.k?.split(':').at(-1));
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const positive=n=>Number.isFinite(n)&&n>0;
const inventoryCache=new Map();

export function layoutServiceOptions(pcb={},refs){
  const groups=pcb.layoutServices??[];need(Array.isArray(groups),'groups must be an array');
  const ids=new Set();
  for(const g of groups){
    need(g&&typeof g.id==='string'&&g.id&&!ids.has(g.id),'unique group id required');ids.add(g.id);
    need(Object.keys(g).every(k=>['id','anchor','role','reason','members','links','series','pairs'].includes(k)),'unknown group field');
    need(typeof g.reason==='string'&&g.reason.trim()&&typeof g.role==='string'&&g.role.trim(),'role and evidence reason required');
    need(typeof g.anchor==='string'&&(!refs||refs.includes(g.anchor)),'unknown anchor');
    need(Array.isArray(g.members)&&g.members.length>0&&new Set(g.members).size===g.members.length&&g.members.every(r=>typeof r==='string'&&(!refs||refs.includes(r)))&&g.members.includes(g.anchor),'unique actual members including anchor required');
    const validPad=p=>typeof p==='string'&&p.lastIndexOf('.')>0&&g.members.includes(p.slice(0,p.lastIndexOf('.')));
    for(const l of g.links||[]){
      need(Object.keys(l).every(k=>['from','to','maxDistanceMil'].includes(k))&&validPad(l.from)&&validPad(l.to)&&positive(l.maxDistanceMil),'link requires real member endpoints and positive maximum distance');
    }
    for(const s of g.series||[]){
      need(Object.keys(s).every(k=>['ref','nearPad','farPad','source','target','maxSourceDistanceMil'].includes(k))&&g.members.includes(s.ref)&&typeof s.nearPad==='string'&&typeof s.farPad==='string'&&s.nearPad!==s.farPad&&validPad(s.source)&&validPad(s.target)&&positive(s.maxSourceDistanceMil),'series terminal assignment required');
    }
    for(const p of g.pairs||[]){
      need(Object.keys(p).every(k=>['refs','sourcePads'].includes(k))&&Array.isArray(p.refs)&&p.refs.length===2&&new Set(p.refs).size===2&&p.refs.every(r=>g.members.includes(r))&&Array.isArray(p.sourcePads)&&p.sourcePads.length===2&&p.sourcePads.every(validPad),'pair order requires two members and two source pads');
    }
  }
  return groups;
}

export function auditLayoutServices(nodes,circuit={}){
  const groups=layoutServiceOptions(circuit.pcb||{},nodes.map(n=>n.ref)),by=new Map(nodes.map(n=>[n.ref,n]));
  const pads=new Map();for(const n of nodes)for(const p of n.pads||[]){const k=padKey(n,p);if(pads.has(k))pads.set(k,null);else pads.set(k,p);}
  const checks=[];let costMil=0;
  const add=(rule,ok,detail)=>checks.push({rule,status:ok===null?'NOT_VERIFIED':ok?'PASS':'FAIL',...detail});
  const endpoint=p=>pads.get(key(p));
  for(const g of groups){
    for(const l of g.links||[]){
      const a=endpoint(l.from),b=endpoint(l.to),valid=!!a&&!!b&&!!a.net&&a.net===b.net;
      const d=valid?distance(a,b):null;if(d!==null)costMil+=d;
      add('SERVICE_LINK:'+g.id+':'+l.from+'>'+l.to,valid?d<=l.maxDistanceMil+.15:null,{group:g.id,refs:[l.from.split('.')[0],l.to.split('.')[0]],distanceMil:d,maxDistanceMil:l.maxDistanceMil,reason:valid?undefined:'Missing, ambiguous or different-net endpoints'});
    }
    for(const s of g.series||[]){
      const a=endpoint(s.ref+'.'+s.nearPad),b=endpoint(s.ref+'.'+s.farPad),src=endpoint(s.source),dst=endpoint(s.target);
      const valid=!!a&&!!b&&!!src&&!!dst&&!!a.net&&!!b.net&&a.net!==b.net&&a.net===src.net&&b.net===dst.net;
      const d=valid?distance(a,src):null;
      const dot=valid?(b.x-a.x)*(a.x-src.x)+(b.y-a.y)*(a.y-src.y):null;
      if(d!==null)costMil+=d+distance(b,dst);
      add('SERVICE_SERIES:'+g.id+':'+s.ref,valid?dot>0&&d<=s.maxSourceDistanceMil+.15:null,{group:g.id,refs:[s.ref,s.source.split('.')[0],s.target.split('.')[0]],sourceDistanceMil:d,maxSourceDistanceMil:s.maxSourceDistanceMil,outwardDot:dot,reason:valid?undefined:'Series endpoint nets or pin identity do not match'});
    }
    for(const p of g.pairs||[]){
      const [a,b]=p.sourcePads.map(endpoint),[x,y]=p.refs.map(r=>by.get(r));
      const valid=!!a&&!!b&&!!x&&!!y&&distance(a,b)>.001;
      const dot=valid?(y.x-x.x)*(b.x-a.x)+(y.y-x.y)*(b.y-a.y):null;
      add('SERVICE_PAIR_ORDER:'+g.id,valid?dot>0:null,{group:g.id,refs:p.refs,sourcePads:p.sourcePads,orderDot:dot});
    }
  }
  return {configured:groups.length>0,ok:checks.every(c=>c.status==='PASS'),checks,costMil,groups:groups.map(g=>({id:g.id,anchor:g.anchor,members:g.members,role:g.role})),scope:'Declared pad-net identity, terminal orientation, order and bounded locality only; no timing, EMC, power-loop or global routing acceptance'};
}

/** Topology can suggest ownership; shared rails never choose an owner. */
export function layoutServiceInventory(circuit){
  const cacheKey=createHash('sha256').update(JSON.stringify({components:circuit.components,nets:circuit.nets,pcb:circuit.pcb})).digest('hex');
  const cached=inventoryCache.get(cacheKey);if(cached)return {...structuredClone(cached),cache:{status:'HIT',key:cacheKey}};
  const pcb=circuit.pcb||{},components=circuit.components||[],groups=layoutServiceOptions(pcb,components.map(c=>c.ref));
  const entries=components.map(c=>({ref:c.ref,text:[c.role,c.part,c.value,c.footprint,c.sourceName].filter(Boolean).join(' '),connector:isConnectorComponent(c)||(pcb.connectors||[]).some(j=>j.ref===c.ref)}));
  const kind=e=>e.connector?'connector':/switch|button|tact|SW-SMD|SKRK/i.test(e.text)?'button':/LED|indicator/i.test(e.text)?'indicator':/sensor|thermist|hall/i.test(e.text)?'sensor':null;
  const services=entries.filter(e=>kind(e)).map(e=>({ref:e.ref,kind:kind(e),groups:groups.filter(g=>g.members.includes(e.ref)).map(g=>g.id)}));
  const signalNets=(circuit.nets||[]).filter(n=>['signal','clock'].includes(netRole(n.name,pcb)));
  const candidates=[];
  for(const c of components){
    const ns=signalNets.filter(n=>n.pins.some(p=>p.startsWith(c.ref+'.')));
    const owners=services.filter(s=>s.kind==='button'&&ns.some(n=>n.pins.some(p=>p.startsWith(s.ref+'.'))));
    const passive=/resistor|capacitor|\b[RC]0[2468]0[2356]\b|c0603|c0805|r0603|r0805/i.test(entries.find(e=>e.ref===c.ref)?.text||'');
    if(passive&&owners.length)candidates.push({ref:c.ref,kind:'button-support',owners:owners.map(o=>o.ref),confidence:owners.length===1?'TOPOLOGY_CANDIDATE':'UNKNOWN',reason:'Shared non-rail signal; electrical placement responsibility still requires review'});
    if(/TVS|SMBJ|ESD/i.test(entries.find(e=>e.ref===c.ref)?.text||'')&&!groups.some(g=>g.members.includes(c.ref)))candidates.push({ref:c.ref,kind:'entry-protection',confidence:'UNKNOWN',reason:'Rail connectivity alone cannot identify the protected connector'});
  }
  const result={services,candidates,unassigned:services.filter(s=>!s.groups.length).map(s=>s.ref),groups:groups.map(g=>({id:g.id,anchor:g.anchor,members:g.members})),scope:'Source metadata and non-rail topology inventory; candidates are not accepted ownership or mechanical evidence'};
  if(inventoryCache.size>=32)inventoryCache.delete(inventoryCache.keys().next().value);inventoryCache.set(cacheKey,structuredClone(result));
  return {...result,cache:{status:'MISS',key:cacheKey}};
}

export function assessServicePlacement(board,target,pose,circuit){
  const nodes=(board.components||[]).map(c=>{
    const n=apiPlacementNode(c),moving=c.ref===target.ref,ps=moving?moveApiPads(c,pose):c.pads;
    const x=moving?pose.x:c.x,y=moving?pose.y:c.y,rotation=moving?pose.rotationDeg??c.rotationDeg:c.rotationDeg;
    const box=geometryBox(n.geometry,{x,y,rotation,layer:n.layer});
    return {...n,x,y,rotation,pads:ps.map(p=>({...p,num:p.padNumber,k:c.ref+':'+p.padNumber,layer:p.layerId,hw:(p.w??p.hw*2)/2,hh:(p.h??p.hh*2)/2,ang:p.rotationDeg??0})),
      local:{x0:box.x0-x,x1:box.x1-x,y0:box.y0-y,y1:box.y1-y}};
  });
  const services=auditLayoutServices(nodes,circuit),exits=escapeCorridorPolicy(nodes,circuit).audit();
  return {services,exits,costMil:services.costMil+(exits.violations.length+(exits.preferredViolations?.length||0))*(circuit.pcb?.escapeCorridors?.lengthMil??0)};
}
