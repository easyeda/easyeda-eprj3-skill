/** Portable offline matrix: disk-native footprints, no EDA session or file writer. */
import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {fileURLToPath} from 'node:url';
import {planLayout,predictPlacementGeometry,verifyLayout} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {nativePlacementNodes,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {checkPlacement,buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {netRole} from '../../02-pcb-generator/assets/runtime/workflow/lib/component-roles.mjs';
const fixtureDir=new URL('../fixtures/placement-native/',import.meta.url);
function apiView(raw,circuit){
 const nodes=nativePlacementNodes(raw,circuit),nums=circuit.pcb.outline.filter(Number.isFinite),xs=nums.filter((_,i)=>i%2===0),ys=nums.filter((_,i)=>i%2===1);
 return {copperLayers:circuit.pcb.layers,outline:{bbox:{x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)}},lines:[],vias:[],pours:[],solidFills:[],components:nodes.map(n=>({
   ref:n.ref,componentId:n.id||n.ref,x:n.x,y:n.y,rotationDeg:n.rotation,layerId:n.layer,locked:false,nativeEnvelope:geometryBox(n.geometry,n),nativePlacementGeometry:n.geometry,
   pads:n.pads.map(p=>({padNumber:p.num,net:p.net,x:p.rx??p.x,y:p.ry??p.y,w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,rotationDeg:p.ang,layerId:p.layer,through:p.through,...(p.polygonPoints?{polygonPoints:p.polygonPoints}:{})}))}))};
}
function rename(f){
 const refs=new Map(f.circuit.components.map((c,i)=>[c.ref,'NODE_'+i])),nets=new Map(f.circuit.nets.map((n,i)=>[n.name,netRole(n.name,f.circuit.pcb)==='clock'?n.name:'NET_'+i]));
 f.circuit.pcb.netRoles=Object.fromEntries(f.circuit.nets.filter(n=>['power','ground'].includes(netRole(n.name,f.circuit.pcb))).map(n=>[nets.get(n.name),netRole(n.name,f.circuit.pcb)]));
 f.circuit.components.forEach(c=>{c.ref=refs.get(c.ref);});
 for(const n of f.circuit.nets){n.name=nets.get(n.name);n.pins=n.pins.map(k=>{const i=k.lastIndexOf('.');return refs.get(k.slice(0,i))+k.slice(i);});}
 for(const p of f.raw.pads){p.ref=refs.get(p.ref);p.k=p.ref+':'+p.num;if(p.net)p.net=nets.get(p.net);}
 for(const doc of f.raw.docs)if(doc.docType==='PCB')for(const r of doc.recs)if(r.type==='COMPONENT')r.body.attrs.Designator=refs.get(r.body.attrs.Designator);
}
function translate(f,dx,dy){
 f.circuit.pcb.outline=f.circuit.pcb.outline.map((v,i,a)=>{if(typeof v!=='number')return v;const n=a.slice(0,i).filter(Number.isFinite).length;return v+(n%2?dy:dx);});
 for(const p of f.raw.pads){p.x+=dx;p.y+=dy;if(p.rx!=null)p.rx+=dx;if(p.ry!=null)p.ry+=dy;if(p.polygonPoints)p.polygonPoints=p.polygonPoints.map(([x,y])=>[x+dx,y+dy]);}
 for(const doc of f.raw.docs)if(doc.docType==='PCB')for(const r of doc.recs)if(r.type==='COMPONENT'){r.body.x+=dx;r.body.y+=dy;}
}
export function runPlacementMatrix(){
 const rows=[];
 for(const name of ['filter','f407','c51'])for(const variant of ['baseline','rename','reverse-order','negative-coordinates']){
  const f=JSON.parse(fs.readFileSync(new URL(name+'.json',fixtureDir),'utf8'));
  // All frames are explicit offline test inputs. Keep the C51 fixture's
  // tighter 4000 mil case separately; no source project is modified.
  if(name==='c51')f.circuit.pcb.outline=[0,0,'L',5600,0,5600,5600,0,5600,0,0];
  if(variant==='rename')rename(f);
  if(variant==='reverse-order'){f.circuit.components.reverse();f.raw.pads.reverse();f.raw.docs[0].recs.reverse();}
  if(variant==='negative-coordinates')translate(f,-6500,-7000);
  const before=JSON.stringify(f),started=Date.now(),plan=planLayout(f.raw,f.circuit,{reserveEscapes:false});
  const predicted=predictPlacementGeometry(f.raw,plan.positions),verification=verifyLayout(predicted,f.circuit);
  assert.equal(verification.ok,true,name+':'+variant+':'+JSON.stringify(verification));
  assert.equal(JSON.stringify(f),before,'input mutation');
  const view=apiView(predicted,f.circuit),rules=buildRules(f.circuit.pcb);let agreementChecks=0;
  const samples=[view.components[0],view.components[Math.floor(view.components.length/2)],view.components.at(-1)];
  for(const target of samples)for(const [dx,dy]of [[0,0],[20,20],[-200,-200]]){
    const pose={x:target.x+dx,y:target.y+dy,rotationDeg:target.rotationDeg,layerId:target.layerId};
    const one=checkPlacement(view,target,pose,rules),all=verifyLayout(predictPlacementGeometry(predicted,{[target.ref]:{x:pose.x,y:pose.y,rotation:pose.rotationDeg,layer:pose.layerId}}),f.circuit);
    assert.equal(one.ok,all.ok,name+':'+variant+':'+target.ref+':'+JSON.stringify(pose));agreementChecks++;
  }
  rows.push({name,variant,ok:true,components:view.components.length,pads:predicted.pads.length,agreementChecks,elapsedMs:Date.now()-started,
    frameMil:name==='c51'?[5600,5600]:name==='f407'?[4000,4000]:[1000,800],frameSource:'EXPLICIT_OFFLINE_TEST_INPUT'});
 }
 const tight=JSON.parse(fs.readFileSync(new URL('c51.json',fixtureDir),'utf8')),original=JSON.stringify(tight.circuit.pcb.outline);let fixedResult;
 try{const p=planLayout(tight.raw,tight.circuit,{reserveEscapes:false});assert.equal(verifyLayout(predictPlacementGeometry(tight.raw,p.positions),tight.circuit).ok,true);fixedResult={status:'COMPLETE'};}
 catch(e){assert.match(e.message,/放不下|有界搜索/);fixedResult={status:'BOUNDED_SEARCH_INCOMPLETE',reason:e.message};}
 assert.equal(JSON.stringify(tight.circuit.pcb.outline),original,'fixed frame must not grow');rows.push({name:'c51',variant:'fixed-test-4000',ok:true,...fixedResult});
 const impossible=JSON.parse(fs.readFileSync(new URL('c51.json',fixtureDir),'utf8'));impossible.circuit.pcb.outline=[0,0,'L',100,0,100,100,0,100,0,0];
 assert.throws(()=>planLayout(impossible.raw,impossible.circuit,{reserveEscapes:false}),/放不下/);rows.push({name:'c51',variant:'impossible-fixed-100',ok:true,status:'REJECTED_WITHOUT_POSITION_OUTPUT'});
 return {ok:true,scope:'OFFLINE_NATIVE_GEOMETRY_ONLY',at:new Date().toISOString(),edaRun:false,geometryMatrixCases:rows.length,agreementChecks:rows.reduce((n,x)=>n+(x.agreementChecks||0),0),rows};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const report=runPlacementMatrix(),at=process.argv.indexOf('--output');if(at>=0)fs.writeFileSync(process.argv[at+1],JSON.stringify(report,null,2),{flag:'wx'});
 console.log(JSON.stringify(report,null,2));
}
