/** Additive, endpoint-bound ground FILL repairs; existing copper remains protected. */
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash,physicalHash} from './task.mjs';
import {buildRules} from './guard.mjs';
import {padPolygon,segmentsIntersect} from './geometry.mjs';
import {requestedViaMatches} from './copper-proof.mjs';
import {tearPolygon} from '../scripts/pcb-junctions.mjs';
import {validateConvexPolygon,validateSimplePolygon} from '../scripts/pcb-polygon.mjs';
import {teardropClearanceContext,teardropClearanceFits,rememberTeardrop} from '../scripts/pcb-teardrop-geometry.mjs';
import {copperBoundaryCheck} from '../scripts/pcb-copper-boundary.mjs';
import {fanoutChecks} from './fanout.mjs';

const fail=m=>{throw new ProtocolError('CONSTRAINT_VIOLATION',m);};
const equal=(a,b)=>stableStringify(a)===stableStringify(b);
const physical=b=>physicalHash(b,{nativePrecision:true,canonicalAngles:true});
const one=p=>Array.isArray(p?.[0])&&p.length===1?p[0]:p;
export const isGroundBridgePlan=p=>['anchored-ground-fill','anchored-ground-via-fill'].includes(p?.accessMode);

function continuousPolygon(path,segments,width){
  const r=width/2, normals=segments.map(s=>{const dx=s.x2-s.x1,dy=s.y2-s.y1,d=Math.hypot(dx,dy);return [-dy/d,dx/d,d];});
  const side=sign=>path.flatMap(([x,y],i)=>{
    const a=normals[i-1],b=normals[i],offset=(n,t=r)=>[x+sign*t*n[0],y+sign*t*n[1]];
    if(!a||!b)return [offset(a??b)];
    const cross=a[0]*b[1]-a[1]*b[0],dot=a[0]*b[0]+a[1]*b[1];
    if(Math.abs(cross)<1e-8)return [];
    if(sign*cross<0)return [offset(a),offset(b)];
    const run=r*Math.abs(cross)/(1+dot);
    if(Math.min(a[2],b[2])<=run+.001)fail('Continuous ground FILL turn is too close to an endpoint');
    return [offset([a[0]+b[0],a[1]+b[1]],r/(1+dot))];
  });
  const ring=[...side(1),...side(-1).reverse()].map(p=>p.map(n=>Math.round(n*10000)/10000));
  validateSimplePolygon(ring);
  return [...ring[0],'L',...ring.slice(1).flat(),...ring[0]];
}

export function buildGroundBridgePlan(board,constraints,{taskId,revision,net,bridges,rules:boundRules,sourceSha256}){
  const pcb=constraints.pcb||constraints,rules=buildRules(constraints),g=pcb.groundPour;
  const layers=board.copperLayers===2?[1,2]:board.copperLayers===4?[1,2,15,16]:[];
  if(board.readIntegrity?.complete===false||pcb.gndByPour!==true||rules.groundNets.size!==1||!rules.groundNets.has(net)
    ||g?.net!==net||!equal([...(g.layers||[])].sort((a,b)=>a-b),layers)||!layers.length
    ||!board.nativeGroundRules?.defaultsOnly||board.nativeGroundRules.copperClearanceMil<rules.clearanceMil
    ||board.lines.some(l=>l.net===net)||board.pours.length!==layers.length
    ||!layers.every(l=>board.pours.filter(p=>p.layerId===l&&p.net===net&&p.fillCount>0&&p.fillMethod==='solid'&&p.preserveSilos===false).length===1))fail('Ground bridges require complete pour-only ground and current all-layer native pours');
  if(!Array.isArray(bridges)||!bridges.length||bridges.length>16)fail('Ground bridge scope must contain 1..16 endpoint pairs');
  const continuous=bridges.some(b=>b?.continuous);
  if(continuous&&!/^[a-f0-9]{64}$/.test(sourceSha256||''))fail('Continuous ground FILL requires current native source evidence');
  const pads=board.components.flatMap(c=>(c.pads||[]).map(p=>({...p,ref:c.ref,id:p.nativeMechanical?.fields?.primitiveId??p.id,
    layer:p.layerId,ang:p.rotationDeg??0,shape:'POLYGON',polygonPoints:padPolygon(p),hw:(p.w??p.hw*2)/2,hh:(p.h??p.hh*2)/2})));
  const data={pads,lines:board.lines.map(l=>({...l,layer:l.layerId,w:l.widthMil})),
    vias:board.vias.map(v=>({...v,diameter:v.diameterMil,holeDiameter:v.holeMil})),
    solidFills:(board.solidFills||[]).map(f=>({id:f.id,net:f.net,layer:f.layerId,path:f.polygon})),outline:board.outline,
    footprintBoundaries:board.footprintBoundaries};
  const context=teardropClearanceContext(data,{minimumClearanceMil:rules.clearanceMil+.2001,edgeClearanceMil:rules.edgeClearanceMil+.2001});
  const anchor=(id,layer)=>{
    const found=[...pads,...data.vias].filter(p=>p.id===id&&p.net===net&&(p.diameter!==undefined||p.through||p.layer===layer));
    if(found.length!==1)fail('Ground bridge endpoint is absent, ambiguous, or on another net/layer');
    return found[0];
  };
  const fills=bridges.flatMap(b=>{
    if(!b||Object.keys(b).some(k=>!['fromId','toId','layerId','widthMil','path','continuous'].includes(k))||b.fromId===b.toId
      ||!layers.includes(b.layerId)||!Number.isFinite(b.widthMil)||b.widthMil<rules.signalWidthMil
      ||b.widthMil>g.accessWidthMil)fail('Ground bridge fields or bounded width are invalid');
    if(b.continuous!==undefined&&(b.continuous!==true||!Array.isArray(b.path)))fail('Continuous ground FILL requires an explicit bounded path');
    const a=anchor(b.fromId,b.layerId),z=anchor(b.toId,b.layerId);
    const path=b.path===undefined?[[a.x,a.y],[z.x,z.y]]:b.path;
    if(!Array.isArray(path)||path.length<2||path.length>9||path.some(p=>!Array.isArray(p)||p.length!==2||!p.every(Number.isFinite))
      ||Math.hypot(path[0][0]-a.x,path[0][1]-a.y)>.000051
      ||Math.hypot(path.at(-1)[0]-z.x,path.at(-1)[1]-z.y)>.000051)fail('Ground bridge path must bind both actual endpoints with 2..9 finite points');
    const segments=path.slice(1).map((p,i)=>({x1:path[i][0],y1:path[i][1],x2:p[0],y2:p[1]}));
    const length=segments.reduce((sum,s)=>sum+Math.hypot(s.x2-s.x1,s.y2-s.y1),0);
    if(length<1||length>500)fail('Ground bridge length must be 1..500mil');
    if(b.path!==undefined&&segments.some((s,i)=>{
      const dx=s.x2-s.x1,dy=s.y2-s.y1,n=Math.hypot(dx,dy),prior=segments[i-1];
      if(n<.6||!(Math.abs(dx)<=.0001||Math.abs(dy)<=.0001||Math.abs(Math.abs(dx)-Math.abs(dy))<=.0001))return true;
      return prior&&(dx*(prior.x2-prior.x1)+dy*(prior.y2-prior.y1))<-.0001;
    }))fail('Ground bridge path requires non-reversing 0/45/90 degree segments of at least 0.6mil');
    if(b.path!==undefined&&segments.some((s,i)=>segments.slice(i+2).some(t=>segmentsIntersect(s,t))))
      fail('Ground bridge path must not cross or revisit an earlier segment');
    if(b.continuous){
      if((rules.signalFanout||rules.groundAccess)&&!boundRules?.fanoutBinding?.ok)fail('Continuous ground FILL requires current native exit evidence');
      if(segments.some(s=>fanoutChecks(board,{net,layerId:b.layerId,widthMil:b.widthMil,...s},boundRules??rules)
        .some(c=>c.status==='FAIL')))fail('Continuous ground FILL blocks a declared chip exit');
      const polygon=continuousPolygon(path,segments,b.widthMil),points=tearPolygon(polygon);
      if(!points||!teardropClearanceFits(points,{net,layer:b.layerId},context)||segments.some(s=>
        copperBoundaryCheck(board.outline,{...s,widthMil:b.widthMil+.2002,layerId:b.layerId},rules.edgeClearanceMil,board.footprintBoundaries).status!=='PASS'))
        fail('Continuous ground FILL violates actual copper or footprint boundary clearance: '+b.fromId+' -> '+b.toId);
      rememberTeardrop(context,points,{net,layer:b.layerId});
      return [{net,layerId:b.layerId,polygon,fromId:b.fromId,toId:b.toId,widthMil:b.widthMil,segments}];
    }
    return segments.map((s,index)=>{
    const dx=s.x2-s.x1,dy=s.y2-s.y1,d=Math.hypot(dx,dy);
    const nx=-dy/d*b.widthMil/2,ny=dx/d*b.widthMil/2;
    const polygon=[s.x1+nx,s.y1+ny,'L',s.x2+nx,s.y2+ny,s.x2-nx,s.y2-ny,s.x1-nx,s.y1-ny,s.x1+nx,s.y1+ny]
      .map(v=>typeof v==='number'?Math.round(v*10000)/10000:v);
    const points=tearPolygon(polygon);validateConvexPolygon(points.map(p=>[p.x,p.y]));
    const fill={net,layerId:b.layerId,polygon,fromId:b.fromId,toId:b.toId,widthMil:b.widthMil,
      ...(b.path!==undefined?{segmentIndex:index,segment:s}:{})};
    if(!teardropClearanceFits(points,{net,layer:b.layerId},context)
      ||copperBoundaryCheck(board.outline,{...s,widthMil:b.widthMil+.2002,layerId:b.layerId},rules.edgeClearanceMil,board.footprintBoundaries).status!=='PASS')fail('Ground bridge violates actual copper or footprint boundary clearance: '+b.fromId+' -> '+b.toId);
    rememberTeardrop(context,points,{net,layer:b.layerId});return fill;
    });
  });
  if(fills.length>16)fail('Ground bridge paths exceed the 16 FILL budget');
  if(new Set(fills.map(f=>stableStringify([f.layerId,f.polygon]))).size!==fills.length)fail('Duplicate ground bridge');
  const body={schema:'pcb-ground-plan/v1',taskId,revision,net,layers,repairOnly:true,accessMode:'anchored-ground-fill',
    geometryHash:geometryHash(board),physicalHash:physicalHash(board),constraintsHash:sha256(stableStringify(constraints)),
    bridges:structuredClone(bridges),fills,vias:[],accessLines:[],...(continuous?{sourceSha256}:{}),status:'PLANNED_NOT_CONNECTED',
    scope:'Additive ground FILLs between current same-net pad/via centers; preserved copper; native rebuild and cold DRC required'};
  return {...body,planHash:sha256(stableStringify(body))};
}

export function verifyGroundBridgeRepair(before,after,plan){
  if(!isGroundBridgePlan(plan)||!plan.repairOnly||!Array.isArray(plan.fills))return {ok:false,message:'Missing bound ground FILL plan'};
  const ids=new Set((before.solidFills||[]).map(f=>f.id)),added=(after.solidFills||[]).filter(f=>!ids.has(f.id));
  const matches=plan.fills.map(f=>added.filter(a=>a.net===f.net&&a.layerId===f.layerId&&a.fillMode===0
    &&Math.abs(a.widthMil-.2)<1e-7&&equal(one(a.polygon),one(f.polygon))));
  const priorViaIds=new Set((before.vias||[]).map(v=>v.id)),addedVias=(after.vias||[]).filter(v=>!priorViaIds.has(v.id));
  const requested=plan.vias||[],viaMatches=requested.map(v=>addedVias.filter(a=>requestedViaMatches(a,v)));
  const viasOk=priorViaIds.size===(before.vias||[]).length&&addedVias.length===requested.length
    &&new Set((after.vias||[]).map(v=>v.id)).size===(after.vias||[]).length
    &&(after.vias||[]).every(v=>typeof v.id==='string'&&v.id.length>0)
    &&viaMatches.every(m=>m.length===1)&&new Set(viaMatches.map(m=>m[0])).size===requested.length;
  const preserved=physical(before)===physical({...after,vias:(after.vias||[]).filter(v=>priorViaIds.has(v.id)),solidFills:after.solidFills.filter(f=>ids.has(f.id)),pours:before.pours});
  const pours=(after.pours||[]).length===before.pours.length&&after.pours.every(p=>p.fillCount>0
    &&before.pours.some(({fillCount,...b})=>equal(b,(({fillCount,...a})=>a)(p))));
  const complete=plan.accessMode==='anchored-ground-via-fill'?after.readIntegrity?.complete===true
    &&equal(before.nativeViaRules,after.nativeViaRules)&&equal(before.nativeHoleRules,after.nativeHoleRules):after.readIntegrity?.complete!==false;
  const ok=complete&&preserved&&pours&&viasOk&&added.length===plan.fills.length
    &&after.solidFills.every(f=>typeof f.id==='string'&&f.id.length>0)
    &&new Set(after.solidFills.map(f=>f.id)).size===after.solidFills.length&&matches.every(m=>m.length===1)
    &&new Set(matches.map(m=>m[0])).size===matches.length;
  return {ok,reconcile:true,message:ok?null:'Ground FILL readback or protected copper differs',affectedNets:[plan.net],
    diff:{planHash:plan.planHash,createdFillIds:added.map(f=>f.id),createdLineIds:[],createdViaIds:addedVias.map(v=>v.id),status:'GROUND_BRIDGES_ADDED_COLD_DRC_PENDING'}};
}
