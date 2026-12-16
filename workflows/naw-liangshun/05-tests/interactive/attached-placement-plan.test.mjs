import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {planAttachedPlacement,verifyAttachedPlacement} from '../../02-pcb-generator/assets/runtime/interactive/attached-placement.mjs';
import {attachedTransactionOwnership,verifiedAttachedCopperOwnership,replayAdoptedCopperOwnership,routingCreatedOwnership,historicalAttachedCircuit,selectCommittedAdoptedCopper} from '../../02-pcb-generator/assets/runtime/interactive/attached-placement-task.mjs';
import {geometryHash,physicalHash,ensureTaskDirs,writeJson,appendOperation,writeState,readOperations} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {routedPlacementReviewProof} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {adoptedReviewCopperOwnership,adoptedCopperInventory} from '../../02-pcb-generator/assets/runtime/interactive/adopted-review.mjs';
import {updateLayoutStage,layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {planAdoptedNetReplacement,planAdoptedNetReplacementGroup,verifyAdoptedNetReplacement,adoptedNetTransactionOwnership,adoptedColdSettlementOwnership,adoptedProtectedHash,adoptedReplacementReceiptState,adoptedBeforeWriteUnchanged} from '../../02-pcb-generator/assets/runtime/interactive/adopted-rework.mjs';
const clone=structuredClone;
test('missing-args error text without a matching finished receipt remains uncertain',()=>{
 const execution={taskId:'task',operationId:'op',requestHash:'hash',finishedPath:'receipt.json'};
 assert.equal(adoptedReplacementReceiptState(null,execution),'uncertain');
 assert.equal(adoptedReplacementReceiptState({error:'Missing args',finished:true},execution),'uncertain');
 assert.equal(adoptedReplacementReceiptState({...execution,finished:false,writeStarted:false,ok:false,phase:'before-write'},execution),'uncertain');
});
test('before-write settlement requires complete unchanged API and native source',()=>{
 const f=fixture(),proof={before:f.board,after:clone(f.board),beforeRaw:f.raw,afterRaw:clone(f.raw)};
 assert.equal(adoptedBeforeWriteUnchanged(proof),true);
 for(const mutate of [p=>p.after.readIntegrity.complete=false,p=>p.after.lines[0].x1+=.001,
  p=>p.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE').body.startX+=.00002,
  p=>p.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true]){
  const changed=clone(proof);mutate(changed);assert.equal(adoptedBeforeWriteUnchanged(changed),false);
 }
});
const names={C1:'M31',C2:'M42',R1:'Z53',R2:'Z64',R3:'Z75',R4:'Z86'},nets={GND:'RETURN_B','$1N1':'PORT_B','$1N2':'PORT_C',VIN_A:'INPUT_B',VIN_B:'INPUT_C'};
function api(raw){
 return {project:{pcbUuid:raw.docs.find(d=>d.docType==='PCB').meta.uuid},copperLayers:2,outline:nativeCopperOutline(raw),readIntegrity:{complete:true},
  lines:raw.lines.map(l=>({id:l.id,net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w})),
  vias:raw.vias.map(v=>({id:v.id,net:v.net,x:v.x,y:v.y,diameterMil:v.diameter,holeMil:v.holeDiameter})),pours:[],solidFills:[],
  components:raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT').map(r=>({componentId:r.id,ref:r.body.attrs.Designator,x:r.body.x,y:r.body.y,rotationDeg:r.body.angle,layerId:r.body.layerId,locked:r.body.locked,pads:raw.pads.filter(p=>p.ref===r.body.attrs.Designator).map(p=>{
   const w=Number((p.hw*2).toFixed(1)),h=Number((p.hh*2).toFixed(1)),a=p.ang*Math.PI/180,c=Math.abs(Math.cos(a)),s=Math.abs(Math.sin(a));
   return {padNumber:String(p.num),net:p.net,x:Math.round(p.rx*10)/10,y:Math.round(p.ry*10)/10,w,h,hw:(c*w+s*h)/2,hh:(s*w+c*h)/2,shape:p.shape,rotationDeg:p.ang,layerId:p.layer,through:p.through,nativePadShape:[p.shape,w,h],
    nativeMechanical:{fields:{primitiveId:p.id,parentId:r.id,hole:null,holeOffsetX:0,holeOffsetY:0,holeRotation:0,metallization:true,specialPad:[]},failures:{}}};
  })}))};
}
function setLines(raw,lines){
 raw.lines=lines;const doc=raw.docs.find(d=>d.docType==='PCB');doc.recs=doc.recs.filter(r=>r.type!=='LINE');
 for(const l of lines)doc.recs.push({type:'LINE',id:l.id,body:{netName:l.net,layerId:l.layer,startX:l.x1,startY:l.y1,endX:l.x2,endY:l.y2,width:l.w,locked:false}});
}
function fixture(){
 const dir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);let raw=nativePcbGeometry(new URL('PCB1.epcb2',dir));
 const contract=JSON.parse(fs.readFileSync(new URL('source-contract.json',dir),'utf8')),outline=[0,0,'L',3000,0,3000,2000,0,2000,0,0];
 raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='POLY'&&r.body.layerId===11).body.path=outline;
 raw=predictPlacementGeometry(raw,{C1:{x:300,y:300,rotation:180,layer:1},R1:{x:600,y:300,rotation:180,layer:1},C2:{x:1200,y:300,rotation:90,layer:1},R2:{x:300,y:1000,rotation:90,layer:1},R3:{x:900,y:1000,rotation:270,layer:1},R4:{x:1500,y:1000,rotation:0,layer:1}});
 for(const d of raw.docs)for(const r of d.recs){if(r.body.attrs?.Designator)r.body.attrs.Designator=names[r.body.attrs.Designator];if(r.type==='ATTR'&&r.body.key==='Designator')r.body.value=names[r.body.value]??r.body.value;}
 for(const p of raw.pads){p.ref=names[p.ref];p.net=nets[p.net];}
 const p=raw.pads.find(p=>p.ref==='M31'&&p.num==='1'),q=raw.pads.find(p=>p.ref==='Z53'&&p.num==='2');
 setLines(raw,[{id:'owned-1',net:'PORT_B',layer:1,w:10,x1:p.rx,y1:p.ry,x2:q.rx,y2:q.ry}]);
 const board=api(raw),circuit={...contract,components:contract.components.map(c=>({...c,ref:names[c.ref]})),nets:contract.nets.map(n=>({...n,name:nets[n.name],pins:n.pins.map(p=>{const [r,num]=p.split('.');return names[r]+'.'+num;})})),
  pcb:{layers:2,outline,layoutOnly:true,connectors:[],componentGapMil:20,clearanceMil:8,signalWidthMil:10,gndByPour:false}};
 const paths=[[{net:'PORT_B',layerId:1,widthMil:10,x1:p.rx,y1:320,x2:p.rx+20,y2:300},{net:'PORT_B',layerId:1,widthMil:10,x1:p.rx+20,y1:300,x2:q.rx,y2:q.ry}]];
 const request={ref:'M31',pose:{x:300,y:320,rotationDeg:180,layerId:1},lineIds:['owned-1'],paths,region:{x0:200,y0:200,x1:700,y1:500}};
 const taskId='synthetic-rework',coordSources=Object.fromEntries(board.components.map(c=>[c.ref,'adopted_reviewed_layout']));
 const adoption={schema:'pcb-routed-source-adoption/v1',taskId,copperOwnership:{objects:clone(raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'))}};
 return {raw,board,circuit,request,taskId,coordSources,adoption};
}
test('source-bound attached plan and post-write proof preserve unrelated records and copper',()=>{
 const f=fixture(),plan=planAttachedPlacement(f);assert.equal(plan.placement.ok,true);
 const afterRaw=predictPlacementGeometry(f.raw,{M31:{x:300,y:320,rotation:180,layer:1}});
 const target=afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='M31');
 for(const r of afterRaw.docs.find(d=>d.docType==='PCB').recs)if(r.type==='ATTR'&&r.body.parentId===target.id&&r.body.y!=null)r.body.y+=20;
 setLines(afterRaw,f.request.paths.flat().map((s,i)=>({...s,id:'new-'+i,layer:s.layerId,w:s.widthMil})));
 const after=api(afterRaw),proof=verifyAttachedPlacement({...f,before:f.board,after,afterRaw,plan});assert.equal(proof.ok,true,JSON.stringify(proof));
 for(const mutate of [r=>r.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='Z75').body.locked=true,r=>r.lines[0].w=11,r=>r.pads.find(p=>p.ref==='M31').net='FOREIGN']){
  const changed=clone(afterRaw);mutate(changed);assert.equal(verifyAttachedPlacement({...f,before:f.board,after:api(changed),afterRaw:changed,plan}).ok,false);
 }
});
test('same-pose copper rework preserves component and protected copper without relocation',()=>{
 const f=fixture(),part=f.board.components.find(c=>c.ref==='M31');
 f.request.pose={x:part.x,y:part.y,rotationDeg:part.rotationDeg,layerId:part.layerId};
 const l=f.board.lines[0];f.request.paths=[[{net:l.net,layerId:l.layerId,widthMil:l.widthMil,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2}]];
 const plan=planAttachedPlacement(f);assert.equal(plan.unchangedPlacement,true);assert.equal(plan.placement.ok,true);
 const afterRaw=clone(f.raw);setLines(afterRaw,f.request.paths.flat().map((s,i)=>({...s,id:'unchanged-new-'+i,layer:s.layerId,w:s.widthMil})));
 assert.equal(verifyAttachedPlacement({...f,before:f.board,after:api(afterRaw),afterRaw,plan}).ok,true);
 const altered=clone(afterRaw);altered.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='M31').body.x+=1;
 assert.equal(verifyAttachedPlacement({...f,before:f.board,after:api(altered),afterRaw:altered,plan}).ok,false);
});
for(const [name,mutate] of [
 ['missing attached line',f=>f.request.lineIds=[]],['unowned copper',f=>f.adoption.copperOwnership.objects=[]],
 ['locked part',f=>{f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='M31').body.locked=true;}],
 ['narrow replacement',f=>f.request.paths[0][0].widthMil=8],['foreign network',f=>f.request.paths[0][0].net='FOREIGN'],
 ['floating endpoint',f=>f.request.paths[0].at(-1).x2=450],['oversized region',f=>f.request.region.x1=900],
 ['component collision',f=>f.request.pose.x=600],
])test('attached plan refuses '+name,()=>{const f=fixture();mutate(f);assert.throws(()=>planAttachedPlacement(f));});

function continuationFixture(){
 const f=fixture(),old=f.raw.lines[0],x=(old.x1+old.x2)/2,y=(old.y1+old.y2)/2;
 setLines(f.raw,[{...old,x2:x,y2:y},{...old,id:'owned-2',x1:x,y1:y}]);
 f.board=api(f.raw);
 f.adoption.copperOwnership.objects=clone(f.raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'));
 f.request.lineIds.push('owned-2');return f;
}
function branchedReplacementFixture(){
 const f=fixture(),net='PORT_B',l=f.board.lines[0],point={x:450,y:300};
 const wire=(x1,y1,x2,y2,layerId=1)=>({net,layerId,widthMil:10,x1,y1,x2,y2});
 f.adoption.stage='ADOPTED_REWORK';
 for(const p of f.raw.pads)if(p.ref==='Z64'&&p.net===net)p.net='RESERVED_B';
 f.board=api(f.raw);
 f.board.nativeHoleRules={supported:true,holeClearanceMil:8};
 f.vias=[{net,x:point.x,y:point.y,diameterMil:24,holeMil:12},{net,x:l.x2,y:l.y2,diameterMil:24,holeMil:12}];
 f.segments=[wire(l.x1,l.y1,450,300),wire(450,300,l.x2,l.y2,2)];
 return {...f,net};
}
test('explicit adopted via scope checks full net geometry and protected records',()=>{
 const f=branchedReplacementFixture(),plan=planAdoptedNetReplacement(f);
 assert.equal(plan.schema,'pcb-adopted-net-replacement/v2');assert.equal(plan.topology.connected,true);
 const raw=clone(f.raw),doc=raw.docs.find(d=>d.docType==='PCB');
 setLines(raw,f.segments.map((s,i)=>({...s,id:'replacement-'+i,layer:s.layerId,w:s.widthMil})));
 raw.vias=f.vias.map((v,i)=>({id:'replacement-via-'+i,net:f.net,x:v.x,y:v.y,diameter:24,holeDiameter:12}));
 for(const v of raw.vias)doc.recs.push({type:'VIA',id:v.id,body:{netName:f.net,centerX:v.x,centerY:v.y,viaDiameter:24,holeDiameter:12,locked:false}});
 const after=api(raw);assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:raw,plan}).ok,true);
 for(const mutate of [b=>b.vias.push({...b.vias[0],id:'extra'}),b=>b.vias[0].holeMil=14,b=>b.lines[0].net='FOREIGN']){
  const changed=clone(after);mutate(changed);assert.equal(verifyAdoptedNetReplacement({before:f.board,after:changed,afterRaw:raw,plan}).ok,false);
 }
});
test('adopted joint replacement plans and verifies a complete multi-net final state',()=>{
 const f=branchedReplacementFixture(),padPairs=f.raw.pads.filter(p=>p.net==='PORT_C');assert(padPairs.length>=2);
 const [a,b]=padPairs,portC={id:'owned-port-c',net:'PORT_C',layer:1,w:10,x1:a.rx,y1:a.ry,x2:b.rx,y2:b.ry};
 for(const p of padPairs.slice(2))p.net='RESERVED_C';
 const protectedLine={id:'protected-joint-line',net:'PORT_D',layer:1,w:10,x1:2200,y1:1600,x2:2300,y2:1600};
 const oldViaSources=f.vias.map((v,i)=>({id:'owned-port-b-via-'+i,net:v.net,x:v.x,y:v.y,diameter:v.diameterMil,holeDiameter:v.holeMil}));
 const remoteVia={id:'protected-port-b-remote',net:'PORT_B',x:400,y:300,diameter:20,holeDiameter:12};
 f.raw.vias=[...oldViaSources,remoteVia];
 for(const v of f.raw.vias)f.raw.docs.find(d=>d.docType==='PCB').recs.push({type:'VIA',id:v.id,
  body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:v.diameter,holeDiameter:v.holeDiameter,locked:false}});
 setLines(f.raw,[...f.raw.lines,portC,protectedLine]);f.board=api(f.raw);f.board.nativeHoleRules={supported:true,holeClearanceMil:8};
 f.adoption.copperOwnership.objects=clone(f.raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>['LINE','VIA'].includes(r.type)));
 const xs=[a.rx-160,a.rx+160,b.rx-160,b.rx+160,(a.rx+b.rx)/2].filter(x=>x>20&&x<2980);
 const ys=[a.ry-160,a.ry+160,b.ry-160,b.ry+160,(a.ry+b.ry)/2].filter(y=>y>20&&y<1980);
 let plan=null,lastError='No clear orthogonal test path';
 for(const x of xs)for(const y of ys){
  if(plan)break;
  const points=[[a.rx,a.ry],[x,a.ry],[x,y],[b.rx,y],[b.rx,b.ry]],pathSegments=points.slice(1).map((p,i)=>({
   net:'PORT_C',layerId:1,widthMil:10,x1:points[i][0],y1:points[i][1],x2:p[0],y2:p[1]}))
   .filter(s=>Math.hypot(s.x2-s.x1,s.y2-s.y1)>.6);
  try{plan=planAdoptedNetReplacementGroup({...f,net:'PORT_B',nets:['PORT_B','PORT_C'],segments:[...f.segments,...pathSegments],
   viaIds:oldViaSources.map(v=>v.id),vias:f.vias});break;}catch(error){lastError=error.message;}
 }
 assert(plan,lastError);
 assert.equal(plan.schema,'pcb-adopted-net-replacement/v5');assert.deepEqual(plan.nets,['PORT_B','PORT_C']);
 const raw=clone(f.raw),doc=raw.docs.find(d=>d.docType==='PCB');
 setLines(raw,[protectedLine,...plan.segments.map((s,i)=>({...s,id:'joint-line-'+i,layer:s.layerId,w:s.widthMil}))]);
 raw.vias=[remoteVia,...plan.vias.map((v,i)=>({id:'joint-via-'+i,net:v.net,x:v.x,y:v.y,diameter:v.diameterMil,holeDiameter:v.holeMil}))];
 doc.recs=doc.recs.filter(r=>r.type!=='VIA');
 for(const v of raw.vias)doc.recs.push({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:v.diameter,holeDiameter:v.holeDiameter,locked:false}});
 const after=api(raw),proof=verifyAdoptedNetReplacement({before:f.board,after,afterRaw:raw,beforeRaw:f.raw,plan});
 assert.equal(proof.ok,true,JSON.stringify(proof));assert.equal(after.lines.find(l=>l.id===protectedLine.id)?.x1,protectedLine.x1);
 assert.deepEqual(after.vias.find(v=>v.id===remoteVia.id),{id:remoteVia.id,net:remoteVia.net,x:remoteVia.x,y:remoteVia.y,diameterMil:20,holeMil:12});
 const taskId='joint-owned-test',operationId='joint-owned-op',request={observedRevision:8,operationId,net:'PORT_B',nets:['PORT_B','PORT_C'],
  segments:plan.segments,viaIds:plan.viaIds,vias:plan.vias},requestHash=sha256(stableStringify(request));
 const execution={taskId,operationId,requestHash,finishedPath:'joint-finished.json'},created=after.lines.filter(l=>!f.board.lines.some(o=>o.id===l.id)),
  createdVias=after.vias.filter(v=>!f.board.vias.some(o=>o.id===v.id));
 const receipt={...execution,finished:true,ok:true,writeStarted:true,phase:'saved',saved:true,
  created:created.map(l=>l.id),removed:plan.objects.filter(o=>o.type!=='VIA').map(o=>o.id),
  createdVias:createdVias.map(v=>v.id),removedVias:plan.objects.filter(o=>o.type==='VIA').map(o=>o.id)};
 const prepare={action:'adopted-net-replacement',operationId,requestHash,observedRevision:8,beforePhysicalHash:physicalHash(f.board)},
  commit={action:'adopted-net-replacement',operationId,requestHash,observedRevision:8,committedRevision:9,afterPhysicalHash:physicalHash(after)},
  transaction={ok:true,request,plan,receipt,proof,board:after,revision:9,dispatched:{ok:true,value:{...receipt}}};
 const ownership=adoptedNetTransactionOwnership({commit,prepare,before:{board:f.board,raw:f.raw,request,plan,execution},result:transaction,
  afterRaw:raw,circuit:f.circuit,adoption:f.adoption,copperOwnership:f.adoption.copperOwnership.objects,operations:[],readEvidence:()=>null});
 assert.equal(ownership.removed.length,plan.objects.length);assert.equal(ownership.objects.length,created.length+createdVias.length);
 const missing=clone(after);missing.lines=missing.lines.filter(l=>l.net!=='PORT_C');
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after:missing,afterRaw:raw,beforeRaw:f.raw,plan}).ok,false);
 const changed=clone(raw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id===protectedLine.id).body.endX++;
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:changed,beforeRaw:f.raw,plan}).ok,false);
 for(const mutate of [
  r=>{r.body.centerX++;},r=>{r.body.netName='OTHER';},r=>{r.body.viaDiameter++;},r=>{r.body.holeDiameter++;},
 ]){
  const changedRemote=clone(raw);mutate(changedRemote.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id===remoteVia.id));
  assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:changedRemote,beforeRaw:f.raw,plan}).ok,false);
 }
 const duplicatedRemote=clone(raw),duplicateDoc=duplicatedRemote.docs.find(d=>d.docType==='PCB');
 duplicateDoc.recs.push(clone(duplicateDoc.recs.find(r=>r.id===remoteVia.id)));
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:duplicatedRemote,beforeRaw:f.raw,plan}).ok,false);
 const missingRemote=clone(raw),missingDoc=missingRemote.docs.find(d=>d.docType==='PCB');
 missingDoc.recs=missingDoc.recs.filter(r=>r.id!==remoteVia.id);
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:missingRemote,beforeRaw:f.raw,plan}).ok,false);
 const viewBefore=clone(f.raw),viewAfter=clone(raw);
 for(const source of [viewBefore,viewAfter]){
  const doc=source.docs.find(d=>d.docType==='PCB');doc.recs=doc.recs.filter(r=>r.type!=='ACTIVE_LAYER');
 }
 viewBefore.docs.find(d=>d.docType==='PCB').recs.push({type:'ACTIVE_LAYER',id:'ACTIVE_LAYER',body:{layerId:1}});
 viewAfter.docs.find(d=>d.docType==='PCB').recs.push({type:'ACTIVE_LAYER',id:'ACTIVE_LAYER',body:{layerId:2}});
 const viewPlan={...plan,protectedSourceHash:adoptedProtectedHash(viewBefore,plan.nets,
  {includeVias:true,copperLayerIds:plan.copperLayerIds??[1,2],viaIds:plan.viaIds})};
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:viewAfter,beforeRaw:viewBefore,plan:viewPlan}).ok,true);
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:viewAfter,beforeRaw:viewBefore,
  plan:{...viewPlan,protectedSourceHash:'unbound-source'}}).ok,false);
});
for(const [name,mutate] of [
 ['missing cross-layer via',f=>f.vias=[]],['floating via',f=>f.vias.push({...f.vias[0],x:750,y:700})],
 ['foreign via',f=>f.vias[0].net='OTHER'],['via on foreign pad',f=>{f.vias[0].x=f.board.components[1].pads[0].x;f.vias[0].y=f.board.components[1].pads[0].y;}],
 ['narrow branch',f=>f.segments[1].widthMil=6],['unowned lines',f=>f.adoption.copperOwnership.objects=[]],
])test('adopted via transaction refuses '+name,()=>{const f=branchedReplacementFixture();mutate(f);assert.throws(()=>planAdoptedNetReplacement(f));});
function viaFixture(){
 const f=fixture(),l=f.raw.lines[0],doc=f.raw.docs.find(d=>d.docType==='PCB');
 const via=(id,x,y)=>({id,net:'PORT_B',x,y,diameter:24,holeDiameter:12});
 f.raw.vias=[via('turn-hole',450,300),via('fixed-hole',l.x2,l.y2)];
 for(const v of f.raw.vias)doc.recs.push({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:24,holeDiameter:12,locked:false}});
 setLines(f.raw,[{...l,x2:450},{...l,id:'bottom-wire',layer:2,x1:450}]);
 f.board={...api(f.raw),nativeHoleRules:{supported:true,holeClearanceMil:8}};f.adoption.copperOwnership.objects=clone(doc.recs.filter(r=>['LINE','VIA'].includes(r.type)));
 f.request.lineIds=['owned-1','bottom-wire'];f.request.viaMoves=[{id:'turn-hole',x:470,y:320}];
 const wire=(x1,y1,x2,y2,layerId)=>({net:'PORT_B',layerId,widthMil:10,x1,y1,x2,y2});
 f.request.paths=[[wire(l.x1,320,470,320,1)],[wire(470,320,490,300,2),wire(490,300,l.x2,l.y2,2)]];
 return f;
}
test('owned via and both faces may be rebuilt while preserving exact source properties',()=>{
 const f=viaFixture(),plan=planAttachedPlacement(f);assert.equal(plan.viaMoves.length,1);
 const afterRaw=predictPlacementGeometry(f.raw,{M31:{x:300,y:320,rotation:180,layer:1}}),doc=afterRaw.docs.find(d=>d.docType==='PCB');
 const target=doc.recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='M31');
 for(const r of doc.recs)if(r.type==='ATTR'&&r.body.parentId===target.id&&r.body.y!=null)r.body.y+=20;
 afterRaw.vias=afterRaw.vias.map(v=>v.id==='turn-hole'?{...v,id:'rebuilt-hole',x:470,y:320}:v);
 const r=doc.recs.find(r=>r.type==='VIA'&&r.id==='turn-hole');r.id='rebuilt-hole';r.body={...r.body,centerX:470,centerY:320};
 setLines(afterRaw,f.request.paths.flat().map((s,i)=>({...s,id:'new-'+i,layer:s.layerId,w:s.widthMil})));
 const after={...api(afterRaw),nativeHoleRules:f.board.nativeHoleRules};
 const proof=verifyAttachedPlacement({...f,before:f.board,after,afterRaw,plan});assert.equal(proof.ok,true,JSON.stringify(proof));
 assert.deepEqual(proof.viaAliases,{'rebuilt-hole':'turn-hole'});
 const changed=clone(afterRaw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='rebuilt-hole').body.ruleName='changed';
 assert.equal(verifyAttachedPlacement({...f,before:f.board,after:api(changed),afterRaw:changed,plan}).ok,false);
});
test('touching standalone via requires exact selected ownership and every incident layer',()=>{
 const f=viaFixture(),l=f.raw.lines[0],x=l.x1+12,doc=f.raw.docs.find(d=>d.docType==='PCB');
 f.raw.vias.find(v=>v.id==='turn-hole').x=x;
 doc.recs.find(r=>r.type==='VIA'&&r.id==='turn-hole').body.centerX=x;
 setLines(f.raw,[{...f.raw.lines[0],x2:x},{...f.raw.lines[1],x1:x}]);
 f.board={...api(f.raw),nativeHoleRules:f.board.nativeHoleRules};
 f.adoption.copperOwnership.objects=clone(doc.recs.filter(r=>['LINE','VIA'].includes(r.type)));
 assert.equal(planAttachedPlacement(f).viaMoves.length,1);
 for(const mutate of [
  a=>a.request.viaMoves=[],
  a=>a.request.lineIds=['owned-1'],
  a=>a.adoption.copperOwnership.objects=a.adoption.copperOwnership.objects.filter(o=>o.id!=='turn-hole'),
  a=>a.raw.footprintVias=[{ref:'M31',id:'embedded'}],
  a=>a.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='turn-hole').body.locked=true,
 ]){const bad=clone(f);mutate(bad);assert.throws(()=>planAttachedPlacement(bad));}
});
test('bounded continuation selection retains every incident branch beyond eight native partitions',()=>{
 const f=fixture(),old=f.raw.lines[0],parts=Array.from({length:10},(_,i)=>({...old,id:'partition-'+i,
  x1:old.x1+(old.x2-old.x1)*i/10,x2:old.x1+(old.x2-old.x1)*(i+1)/10}));
 setLines(f.raw,parts);f.board=api(f.raw);f.request.lineIds=parts.map(l=>l.id);
 f.adoption.copperOwnership.objects=clone(f.raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'));
 assert.equal(planAttachedPlacement(f).objects.length,10);
 const oversized=clone(f);oversized.request.lineIds=Array.from({length:17},(_,i)=>'partition-'+i);
 assert.throws(()=>planAttachedPlacement(oversized));
});
for(const [name,mutate] of [
 ['unowned via',f=>f.adoption.copperOwnership.objects=f.adoption.copperOwnership.objects.filter(o=>o.type!=='VIA')],
 ['locked via',f=>f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='turn-hole').body.locked=true],
 ['missing incident bottom line',f=>f.request.lineIds=['owned-1']],
 ['foreign via identity',f=>f.request.viaMoves[0].id='foreign'],
 ['via inside moved body',f=>f.request.viaMoves[0].x=300],
 ['missing bottom path',f=>f.request.paths.pop()],
 ['changed diameter request',f=>f.request.viaMoves[0].diameterMil=20],
])test('via placement repair rejects '+name,()=>{const f=viaFixture();mutate(f);assert.throws(()=>planAttachedPlacement(f));});

function savedTransactionFixture(){
 const f=fixture();
 Object.assign(f.request,{operationId:'source-bound-73',observedRevision:7,expectedGeometryHash:geometryHash(f.board)});
 const plan=planAttachedPlacement(f),afterRaw=predictPlacementGeometry(clone(f.raw),{M31:{x:300,y:320,rotation:180,layer:1}});
 const target=afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='M31');
 for(const r of afterRaw.docs.find(d=>d.docType==='PCB').recs)if(r.type==='ATTR'&&r.body.parentId===target.id&&r.body.y!=null)r.body.y+=20;
 setLines(afterRaw,f.request.paths.flat().map((s,i)=>({...s,id:'saved-'+i,layer:s.layerId,w:s.widthMil})));
 const after=api(afterRaw),proof=verifyAttachedPlacement({...f,before:f.board,after,afterRaw,plan});
 assert.equal(proof.ok,true);
 const requestHash=sha256(stableStringify(f.request)),operationId=f.request.operationId,action='adopted-attached-placement';
 const execution={taskId:f.taskId,operationId,requestHash,finishedPath:'saved-proof-73.json'};
 return {...f,afterRaw,prepare:{kind:'prepare',action,operationId,requestHash,observedRevision:7,beforePhysicalHash:physicalHash(f.board)},
  commit:{kind:'commit',action,operationId,requestHash,observedRevision:7,committedRevision:8,afterPhysicalHash:physicalHash(after)},
  before:{board:f.board,raw:f.raw,request:f.request,execution,plan},result:{ok:true,proof,board:after},
  receipt:{...execution,ok:true,finished:true,writeStarted:true,phase:'saved',created:proof.createdLineIds,removed:proof.removedLineIds}};
}
test('saved attached copper may be reworked using exact transaction source records',()=>{
 const f=savedTransactionFixture(),owned=attachedTransactionOwnership(f);
 assert.deepEqual(owned.objects.map(o=>o.id),f.result.proof.createdLineIds);
 assert.deepEqual(owned.removed,['owned-1']);
 assert.equal(f.adoption.copperOwnership.objects[0].id,'owned-1');
 const next={...f,board:f.result.board,raw:f.afterRaw,copperOwnership:owned.objects,request:{...f.request,pose:{...f.request.pose,y:330},
  lineIds:owned.objects.map(o=>o.id),paths:[[{net:'PORT_B',layerId:1,widthMil:10,x1:f.request.paths[0][0].x1,y1:330,x2:f.request.paths[0][0].x1+30,y2:300},
   {net:'PORT_B',layerId:1,widthMil:10,x1:f.request.paths[0][0].x1+30,y1:300,x2:f.request.paths[0].at(-1).x2,y2:300}]]}};
 assert.equal(planAttachedPlacement(next).placement.ok,true);
 assert.throws(()=>planAttachedPlacement({...next,copperOwnership:undefined}),/ownership/);
});

test('routing creation ownership requires exact committed source and rejects changed copper',()=>{
 const f=fixture(),requested={...f.board.lines[0]};delete requested.id;
 const before={...clone(f.board),lines:[]},request={taskId:f.taskId,operationId:'op-new-port',observedRevision:4,action:'connect_path',parameters:{net:'PORT_B',segments:[requested],unit:'mil'}},requestHash=actionRequestHash(request);
 const diff={createdLineIds:['owned-1'],createdViaIds:[],mergedExistingCopper:false},prepare={kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before)};
 const commit={kind:'commit',action:'connect_path',operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,diff,evidence:'after'};
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{created:[{kind:'line',id:'owned-1',requested}]}}};
 const args={board:f.board,raw:f.raw,operations:[prepare,commit],readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),['owned-1']);
 for(const change of [a=>a.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE').body.width++,a=>a.operations[1].diff.mergedExistingCopper=true]){const bad=clone({...args,readEvidence:undefined});bad.readEvidence=args.readEvidence;change(bad);assert.deepEqual(routingCreatedOwnership(bad),[]);}
 evidence.after.request={...request,parameters:{...request.parameters,net:'FOREIGN'}};assert.throws(()=>routingCreatedOwnership(args),/evidence differs/);
});

test('standalone line ID-only ownership requires its original complete delta and finished receipt',()=>{
 const f=fixture(),after=clone(f.board),before={...clone(f.board),lines:[]},requested={...after.lines[0]};delete requested.id;
 const request={taskId:f.taskId,operationId:'standalone-line',observedRevision:4,action:'create_segment',parameters:{...requested,unit:'mil'}},requestHash=actionRequestHash(request);
 const diff={createdLineIds:['owned-1'],createdViaIds:[],mergedExistingCopper:false},created=[{kind:'line',id:'owned-1'}];
 const prepare={kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before),dispatchId:'line-dispatch',executionFinished:'line-finished.json'};
 const commit={kind:'commit',action:request.action,operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,afterPhysicalHash:physicalHash(after),diff,evidence:'after'};
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{ok:true,created}},
  'line-finished.json':{finished:true,ok:true,rolledBack:false,taskId:f.taskId,operationId:request.operationId,requestHash,dispatchId:prepare.dispatchId,finishedPath:'/evidence/line-finished.json',created}};
 const args={board:after,raw:f.raw,operations:[prepare,commit],readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),['owned-1']);
 const future={...clone(after),lines:[...clone(after.lines),{...requested,id:'later-line',y1:700,y2:700}]},later={kind:'prepare',beforeEvidence:'later'};
 assert.deepEqual(routingCreatedOwnership({...args,board:future,operations:[prepare,commit,later],readEvidence:k=>k==='later'?{board:after}:evidence[k]}).map(o=>o.id),['owned-1']);
 for(const mutate of [e=>delete e['line-finished.json'],e=>e['line-finished.json'].dispatchId='wrong',e=>e['line-finished.json'].created=[],
  e=>e.after.act.created.push({kind:'line',id:'extra'})]){
  const copy=clone(evidence);mutate(copy);assert.throws(()=>routingCreatedOwnership({...args,readEvidence:k=>copy[k]}));
 }
 const badBefore=clone(evidence);badBefore.before.board.components[0].x++;
 assert.deepEqual(routingCreatedOwnership({...args,readEvidence:k=>badBefore[k]}),[]);
 const changed=clone(f.raw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='owned-1').body.width++;
 assert.deepEqual(routingCreatedOwnership({...args,raw:changed}),[]);
});

test('standalone via ID-only return requires the completed request and exact post-write delta',()=>{
 const f=fixture(),before=clone(f.board),requested={net:'PORT_B',x:800,y:700,diameterMil:24,holeMil:12,unit:'mil'},id='single-access-via';
 f.raw.docs.find(d=>d.docType==='PCB').recs.push({type:'VIA',id,body:{netName:requested.net,centerX:requested.x,centerY:requested.y,viaDiameter:24,holeDiameter:12,locked:false}});
 f.raw.vias.push({id,net:requested.net,x:requested.x,y:requested.y,diameter:24,holeDiameter:12});
 const after=api(f.raw),request={taskId:f.taskId,operationId:'single-via',observedRevision:4,action:'create_via',parameters:requested},requestHash=actionRequestHash(request);
 const diff={createdLineIds:[],createdViaIds:[id],mergedExistingCopper:false},created=[{kind:'via',id}];
 const prepare={kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before),dispatchId:'single-dispatch',executionFinished:'single-finished.json'};
 const commit={kind:'commit',action:request.action,operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,afterPhysicalHash:physicalHash(after),diff,evidence:'after'};
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{ok:true,created}},
  'single-finished.json':{finished:true,ok:true,rolledBack:false,taskId:f.taskId,operationId:request.operationId,requestHash,dispatchId:prepare.dispatchId,finishedPath:'/evidence/single-finished.json',created}};
 const args={board:after,raw:f.raw,operations:[prepare,commit],readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),[id]);
 const later={kind:'prepare',beforeEvidence:'later'},future={...clone(after),lines:[]};
 assert.deepEqual(routingCreatedOwnership({...args,board:future,operations:[prepare,commit,later],readEvidence:k=>k==='later'?{board:after}:evidence[k]}).map(o=>o.id),[id]);
 for(const mutate of [e=>delete e['single-finished.json'],e=>e['single-finished.json'].dispatchId='other',
  e=>e['single-finished.json'].taskId='other',e=>e['single-finished.json'].requestHash='other',
  e=>e['single-finished.json'].finishedPath='/evidence/other.json',e=>e['single-finished.json'].rolledBack=true,
  e=>e['single-finished.json'].created=[],e=>e.after.act.created.push({kind:'via',id:'extra'}),
  e=>e.after.act.ok=false,e=>e.after.request.parameters.net='FOREIGN']){
  const bad=clone(evidence);mutate(bad);assert.throws(()=>routingCreatedOwnership({...args,readEvidence:k=>bad[k]}));
 }
 const drift=clone(after);drift.vias[0].x++;
 assert.throws(()=>routingCreatedOwnership({...args,board:drift}),/completed copper delta/);
 const changed=clone(f.raw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='VIA').body.viaDiameter++;
 assert.deepEqual(routingCreatedOwnership({...args,raw:changed}),[]);
});

test('last ID-only line can reconstruct its exact committed readback without a subsequent snapshot',()=>{
 const f=fixture(),after=clone(f.board),before={...clone(f.board),lines:[]},line=after.lines[0],{id,...requested}=line;
 const request={taskId:f.taskId,operationId:'last-line',observedRevision:4,action:'create_segment',parameters:{...requested,unit:'mil'}},requestHash=actionRequestHash(request);
 const diff={createdLineIds:[id],createdViaIds:[],mergedExistingCopper:false,foundInReadback:true,found:{id,x1:line.x1,y1:line.y1,x2:line.x2,y2:line.y2,widthMil:line.widthMil}},created=[{kind:'line',id}];
 const prepare={kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before),dispatchId:'last-dispatch',executionFinished:'last-finished.json'};
 const commit={kind:'commit',action:request.action,operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,afterPhysicalHash:physicalHash(after),diff,evidence:'after'};
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{ok:true,created}},
  'last-finished.json':{finished:true,ok:true,rolledBack:false,taskId:f.taskId,operationId:request.operationId,requestHash,dispatchId:prepare.dispatchId,finishedPath:'/evidence/last-finished.json',created}};
 const future={...clone(after),lines:[...clone(after.lines),{...requested,id:'later',y1:800,y2:800}]},args={board:future,raw:f.raw,operations:[prepare,commit],readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),[id]);
 for(const change of [e=>e.after.verify.diff.found.x1++,e=>e.after.verify.diff.found.widthMil++,e=>e.after.verify.diff.found.id='other',e=>delete e.after.verify.diff.foundInReadback,
  e=>delete e['last-finished.json'],e=>e['last-finished.json'].requestHash='other',e=>e['last-finished.json'].created=[]]){
  const copy=clone(evidence),journal=clone(args.operations);change(copy);journal[1].diff=copy.after.verify.diff;
  assert.throws(()=>routingCreatedOwnership({...args,operations:journal,readEvidence:k=>copy[k]}));
 }
 const journal=clone(args.operations);journal[1].afterPhysicalHash=physicalHash(future);
 assert.throws(()=>routingCreatedOwnership({...args,operations:journal}),/completed copper delta/);
 const raw=clone(f.raw);raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id===id).body.width++;
 assert.deepEqual(routingCreatedOwnership({...args,raw}),[]);
});

test('last ID-only via reconstruction requires its complete actual readback and exact board hash',()=>{
 const f=fixture(),before=clone(f.board),via={id:'last-via',net:'PORT_B',x:800,y:700,diameterMil:24,holeMil:12},after={...clone(before),vias:[via]};
 const request={taskId:f.taskId,operationId:'last-via',observedRevision:4,action:'create_via',parameters:{net:via.net,x:via.x,y:via.y,diameterMil:24,holeMil:12,unit:'mil'}},requestHash=actionRequestHash(request),created=[{kind:'via',id:via.id}];
 const diff={createdLineIds:[],createdViaIds:[via.id],mergedExistingCopper:false,foundInReadback:true,via};
 const prepare={kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before),dispatchId:'last-via-dispatch',executionFinished:'last-via-finished.json'};
 const commit={kind:'commit',action:request.action,operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,afterPhysicalHash:physicalHash(after),diff,evidence:'after'};
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{ok:true,created}},
  'last-via-finished.json':{finished:true,ok:true,rolledBack:false,taskId:f.taskId,operationId:request.operationId,requestHash,dispatchId:prepare.dispatchId,finishedPath:'/evidence/last-via-finished.json',created}};
 f.raw.docs.find(d=>d.docType==='PCB').recs.push({type:'VIA',id:via.id,body:{netName:via.net,centerX:via.x,centerY:via.y,viaDiameter:24,holeDiameter:12,locked:false}});
 const args={board:{...after,lines:[]},raw:f.raw,operations:[prepare,commit],readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),[via.id]);
 for(const change of [e=>e.after.verify.diff.via.holeMil++,e=>e.after.verify.diff.via.net='FOREIGN',e=>delete e.after.verify.diff.via.x,
  e=>e['last-via-finished.json'].rolledBack=true,e=>e['last-via-finished.json'].dispatchId='other']){
  const copy=clone(evidence),journal=clone(args.operations);change(copy);journal[1].diff=copy.after.verify.diff;
  assert.throws(()=>routingCreatedOwnership({...args,operations:journal,readEvidence:k=>copy[k]}));
 }
});

test('routing replay reads each transaction once and still checks every current object',()=>{
 const f=fixture(),first={...f.board.lines[0]},second={...first,id:'owned-second',y1:first.y1+30,y2:first.y2+30};
 f.board.lines.push(second);
 const doc=f.raw.docs.find(d=>d.docType==='PCB'),record=clone(doc.recs.find(r=>r.id===first.id));
 record.id=second.id;record.body.startY=second.y1;record.body.endY=second.y2;doc.recs.push(record);
 const requested=f.board.lines.map(({id,...line})=>line),before={...clone(f.board),lines:[]};
 const request={taskId:f.taskId,operationId:'two-created-ports',observedRevision:4,action:'connect_path',parameters:{net:'PORT_B',segments:requested,unit:'mil'}},requestHash=actionRequestHash(request);
 const diff={createdLineIds:f.board.lines.map(l=>l.id),createdViaIds:[],mergedExistingCopper:false};
 const operations=[{kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:4,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before)},
  {kind:'commit',action:'connect_path',operationId:request.operationId,requestHash,observedRevision:4,committedRevision:5,diff,evidence:'after'}];
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{created:requested.map((p,i)=>({kind:'line',id:diff.createdLineIds[i],requested:p}))}}},reads={};
 const args={board:f.board,raw:f.raw,operations,readEvidence:k=>{reads[k]=(reads[k]??0)+1;return evidence[k];}};
 assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),diff.createdLineIds);
 assert.deepEqual(reads,{before:1,after:1});
 record.body.width++;assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),[first.id]);
 evidence.after.request={...request,parameters:{...request.parameters,net:'FOREIGN'}};
 assert.throws(()=>routingCreatedOwnership(args),/evidence differs/);
});

test('routing replacement ownership replays exact committed plan and refuses altered provenance',()=>{
 const f=fixture(),requested={...f.board.lines[0]};delete requested.id;
 const empty={...clone(f.board),lines:[]},oldBoard={...clone(f.board),lines:[{...requested,id:'previous-line'}]},constraints={pcb:{signalWidthMil:10}};
 const first={taskId:f.taskId,operationId:'create-original',observedRevision:2,action:'connect_path',parameters:{net:'PORT_B',segments:[requested],unit:'mil'}},firstHash=actionRequestHash(first);
 const firstDiff={createdLineIds:['previous-line'],createdViaIds:[],mergedExistingCopper:false};
 const request={taskId:f.taskId,operationId:'replace-original',observedRevision:3,action:'replace_copper',parameters:{unit:'mil'}};
 const contents={schema:'pcb-local-repair-plan/v1',taskId:f.taskId,revision:3,net:'PORT_B',physicalHash:physicalHash(oldBoard),constraintsHash:sha256(stableStringify(constraints)),beforeLines:oldBoard.lines,segments:[requested]};
 const plan={...contents,planHash:sha256(stableStringify(contents))};request.parameters.planHash=plan.planHash;const hash=actionRequestHash(request);
 const diff={planHash:plan.planHash,removedLineIds:['previous-line'],createdLineIds:['owned-1'],removedViaIds:[],createdViaIds:[],rollback:false};
 const operations=[{kind:'prepare',operationId:first.operationId,requestHash:firstHash,beforeEvidence:'initial',observedRevision:2,beforeGeometryHash:geometryHash(empty),beforePhysicalHash:physicalHash(empty)},
 {kind:'commit',action:'connect_path',operationId:first.operationId,requestHash:firstHash,observedRevision:2,committedRevision:3,diff:firstDiff,evidence:'created'},
 {kind:'prepare',operationId:request.operationId,requestHash:hash,beforeEvidence:'prior',observedRevision:3,beforeGeometryHash:geometryHash(oldBoard),beforePhysicalHash:physicalHash(oldBoard)},
 {kind:'commit',action:'replace_copper',operationId:request.operationId,requestHash:hash,observedRevision:3,committedRevision:4,diff,evidence:'replaced'}];
 const evidence={initial:{board:empty,request:first},created:{request:first,verify:{ok:true,diff:firstDiff},act:{created:[{id:'previous-line',kind:'line',requested}]}},
 prior:{board:oldBoard,request,constraints,localPlan:plan},replaced:{request,verify:{ok:true,diff},act:{created:[{id:'owned-1',kind:'line',requested}]}}};
 const args={board:f.board,raw:f.raw,operations,readEvidence:k=>evidence[k]};assert.deepEqual(routingCreatedOwnership(args).map(o=>o.id),['owned-1']);
 const replay=clone(evidence),journal=clone(operations),replacement=journal.at(-1),prepare=journal.at(-2);
 replay.replaced.afterBoard=clone(f.board);replacement.afterPhysicalHash=physicalHash(f.board);replacement.recovered=true;
 prepare.dispatchId='dispatch-recovered-73';prepare.executionFinished='finished-recovered-73.json';
 replay.original=clone(replay.replaced);replay.original.act.ok=true;delete replay.replaced.act.created;
 journal.splice(journal.length-1,0,{kind:'uncertain',action:request.action,operationId:request.operationId,requestHash:hash,evidence:'original',act:clone(replay.original.act)});
 replay[prepare.executionFinished]={finished:true,ok:true,taskId:f.taskId,operationId:request.operationId,requestHash:hash,dispatchId:prepare.dispatchId,finishedPath:'/evidence/'+prepare.executionFinished};
 const recovered={...args,operations:journal,readEvidence:k=>replay[k]};
 assert.deepEqual(routingCreatedOwnership(recovered).map(o=>o.id),['owned-1']);
 for(const mutate of [e=>delete e.original,e=>e.original.request.taskId='foreign',e=>e.original.act.created=[],
  e=>e['finished-recovered-73.json'].finished=false,e=>e['finished-recovered-73.json'].dispatchId='foreign']){
  const bad=clone(replay);mutate(bad);assert.throws(()=>routingCreatedOwnership({...recovered,readEvidence:k=>bad[k]}));
 }
 for(const mutate of [e=>e.prior.localPlan.segments[0].widthMil++,e=>e.prior.constraints.pcb.signalWidthMil++,e=>e.replaced.act.created[0].requested.net='WRONG',
  e=>e.created.verify.ok=false,e=>e.created.act.created=[],e=>delete e.created,e=>e.created.request={...e.created.request,taskId:'foreign'}]){
  const bad=clone(evidence);mutate(bad);assert.throws(()=>routingCreatedOwnership({...args,readEvidence:k=>bad[k]}),/ownership|evidence/);
 }
});

test('review-only merged source proof binds the full delta without granting editable ownership',()=>{
 const f=fixture(),old={...f.board.lines[0],id:'old-part',x2:400},afterLine={...old,id:'merged-part',x2:500};
 const before={...clone(f.board),lines:[old]},after={...clone(f.board),lines:[afterLine]};
 setLines(f.raw,[{...afterLine,layer:1,w:10}]);
 const requested={...afterLine,x1:400};delete requested.id;
 const request={taskId:f.taskId,operationId:'join-and-merge',observedRevision:8,action:'connect_path',parameters:{net:old.net,segments:[requested],unit:'mil'}},requestHash=actionRequestHash(request);
 const diff={createdLineIds:[afterLine.id],createdViaIds:[],mergedExistingCopper:true},operations=[
  {kind:'prepare',operationId:request.operationId,requestHash,beforeEvidence:'before',observedRevision:8,beforeGeometryHash:geometryHash(before),beforePhysicalHash:physicalHash(before)},
  {kind:'commit',action:request.action,operationId:request.operationId,requestHash,observedRevision:8,committedRevision:9,afterPhysicalHash:physicalHash(after),diff,evidence:'after'}];
 const evidence={before:{board:before,request},after:{request,verify:{ok:true,diff},act:{created:[{kind:'line',id:afterLine.id,requested}]}}};
 const args={board:after,raw:f.raw,operations,readEvidence:k=>evidence[k]};
 assert.deepEqual(routingCreatedOwnership(args),[]);
 assert.deepEqual(routingCreatedOwnership({...args,includeVerifiedMerges:true}).map(o=>o.id),[afterLine.id]);
 const changed=clone(args.board);changed.lines[0].x2++;
 assert.throws(()=>routingCreatedOwnership({...args,board:changed,includeVerifiedMerges:true}),/post-write/);
 const bad=clone(evidence);bad.before.board.lines[0].x2--;
 assert.deepEqual(routingCreatedOwnership({...args,readEvidence:k=>bad[k],includeVerifiedMerges:true}),[]);
});

test('historical adoption transition ends at the strict review and requires bound defect bytes',t=>{
 const id='test-historical-adoption-'+process.pid+'-'+Date.now(),dirs=ensureTaskDirs(id);
 t.after(()=>{if(dirs.base.endsWith(id))fs.rmSync(dirs.base,{recursive:true,force:true});});
 const file=dirs.evidenceDir+'/defects.json';writeJson(file,{defects:[{rule:'componentGap',objects:['M91','Z82']}]});
 const adoption={bindings:{baselineDefects:{path:file,sha256:sha256(fs.readFileSync(file))}}},adFile=dirs.evidenceDir+'/adoption.json';writeJson(adFile,adoption);
 writeState(id,{status:'PARTIAL_SAVED',revision:12,adoptedRouting:{path:adFile,sha256:sha256(fs.readFileSync(adFile))}});
 const args={taskId:id,adoption,circuit:{pcb:{signalWidthMil:11}},revision:4,operations:[{kind:'layout-review',revision:10}]};
 assert.equal(historicalAttachedCircuit(args).pcb.adoptedPlacementTransition.defects[0].objects[0],'M91');
 assert.equal(historicalAttachedCircuit({...args,revision:10}).pcb.adoptedPlacementTransition,undefined);
 assert.equal(args.circuit.pcb.adoptedPlacementTransition,undefined);
 fs.appendFileSync(file,' ');assert.throws(()=>historicalAttachedCircuit(args),/defects changed/);
});

test('routing attached move invalidates approval and strictly reproduces the saved transaction',t=>{
 const f=savedTransactionFixture(),id='test-attached-routing-'+process.pid+'-'+Date.now(),dirs=ensureTaskDirs(id);
 t.after(()=>{if(dirs.base.endsWith(id))fs.rmSync(dirs.base,{recursive:true,force:true});});
 f.taskId=id;f.adoption.taskId=id;f.before.execution.taskId=id;
 const adFile=dirs.evidenceDir+'/adoption.json';writeJson(adFile,f.adoption);
 const bindings={sourceHash:'source',constraintsSha256:'rules',netlistSha256:'netlist'},file=dirs.evidenceDir+'/prior.json';writeJson(file,{identity:'prior-review'});
 const review={reviewId:'prior',layoutFingerprint:layoutFingerprint(f.board),bindings,files:[{path:file,sha256:sha256(fs.readFileSync(file))}]},approval={approved:true,reviewId:'prior',layoutFingerprint:review.layoutFingerprint};
 const pending={kind:'attached',operationId:f.request.operationId,evidence:'act.json'},state0={revision:7,lastOperationId:f.request.operationId,bindings,workflow:{stage:'ROUTING',reviewRequired:true,currentReview:review,routingApproval:approval}};
 const state={...updateLayoutStage(state0,f.result.board,{routedPlacement:pending}),revision:8,geometryHash:geometryHash(f.result.board),coordSources:f.coordSources,adoptedRouting:{path:adFile,sha256:sha256(fs.readFileSync(adFile))}};
 f.before.routingParent={review,approval};f.prepare.beforeGeometryHash=geometryHash(f.board);
 const args={state,board:f.result.board,raw:f.afterRaw,before:f.before,request:f.request,circuit:f.circuit,prepare:f.prepare,commit:f.commit};
 assert.equal(routedPlacementReviewProof(args).ok,true);assert.equal(state.workflow.currentReview,null);assert.equal(state.workflow.routingApproval,null);
 for(const change of [a=>a.before.plan.paths[0][0].widthMil++,a=>a.before.routingParent.approval.approved=false,a=>a.board.lines[0].widthMil++,a=>a.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='Z75').body.locked=true,
  a=>a.before.plan.project.project.diagnostics.find(d=>d.rule==='FUNCTIONAL_ROW_AND_SPACING').cache.key='changed']){const bad=clone(args);change(bad);assert.throws(()=>routedPlacementReviewProof(bad));}
});
test('unproven disappeared creation IDs cannot claim final attached copper',()=>{
 const f=savedTransactionFixture();f.result.dispatched={value:{created:['native-before-save'],removed:f.receipt.removed}};
 f.receipt.created=['native-before-save'];
 assert.throws(()=>attachedTransactionOwnership(f));
 f.result.dispatched.value.created=['unrelated-return'];
 assert.throws(()=>attachedTransactionOwnership(f));
});
test('legacy ordered returned IDs explain a saved partition without editing the receipt',()=>{
 const f=savedTransactionFixture(),raw=clone(f.afterRaw),l=raw.lines[0];
 setLines(raw,[{...l,id:'partition-a',x2:(l.x1+l.x2)/2,y2:(l.y1+l.y2)/2},
  {...l,id:'partition-b',x1:(l.x1+l.x2)/2,y1:(l.y1+l.y2)/2},...raw.lines.slice(1)]);
 f.afterRaw=raw;f.result.board=api(raw);f.commit.afterPhysicalHash=physicalHash(f.result.board);
 f.result.proof=verifyAttachedPlacement({...f,before:f.board,after:f.result.board,afterRaw:raw,plan:f.before.plan});
 f.result.dispatched={value:{created:clone(f.receipt.created)}};
 const prior=clone(f.receipt);
 assert.deepEqual(attachedTransactionOwnership(f).objects.map(o=>o.id).sort(),f.result.proof.createdLineIds.sort());
 assert.deepEqual(f.receipt,prior);
 for(const ids of [[],['only-one'],['reused','reused'],['owned-1','other']]){const bad=clone(f);bad.receipt.created=ids;assert.throws(()=>attachedTransactionOwnership(bad));}
});
test('attached proof rejects full and partial duplicate copper with consistent source records',()=>{
 const f=savedTransactionFixture(),args={...f,before:f.board,plan:f.before.plan};
 for(const partial of [false,true]){
  const raw=clone(f.afterRaw),line=raw.lines[0];
  setLines(raw,[...raw.lines,{...line,id:'extra-duplicate',...(partial?{x2:(line.x1+line.x2)/2,y2:(line.y1+line.y2)/2}:{})}]);
  assert.equal(verifyAttachedPlacement({...args,after:api(raw),afterRaw:raw}).ok,false);
 }
});
test('attached inventory accepts proven native partitions and rejects missing or foreign IDs',()=>{
 const f=savedTransactionFixture(),raw=clone(f.afterRaw),l=raw.lines[0],x=(l.x1+l.x2)/2,y=(l.y1+l.y2)/2;
 setLines(raw,[{...l,id:'split-first',x2:x,y2:y},{...l,id:'split-second',x1:x,y1:y},...raw.lines.slice(1)]);
 const inventory=f.before.plan.paths.flat().map((requested,i)=>({kind:'line',id:'returned-'+i,requested}));
 const args={...f,before:f.board,after:api(raw),afterRaw:raw,plan:f.before.plan,creationInventory:inventory};
 assert.equal(verifyAttachedPlacement(args).ok,true);
 for(const entries of [inventory.slice(1),[...inventory,inventory[0]],inventory.map(c=>({...c,requested:{...c.requested,net:'FOREIGN'}})),
  inventory.map(({kind,id})=>({kind,id}))])assert.equal(verifyAttachedPlacement({...args,creationInventory:entries}).ok,false);
 f.receipt.created=inventory.map(c=>c.id);f.receipt.creationInventory=inventory;
 f.result.board=api(raw);f.afterRaw=raw;f.commit.afterPhysicalHash=physicalHash(f.result.board);
 f.result.proof=verifyAttachedPlacement(args);f.result.dispatched={value:{created:f.receipt.created}};
 assert.deepEqual(attachedTransactionOwnership(f).objects.map(o=>o.id).sort(),f.result.proof.createdLineIds.sort());
});
for(const [name,mutate] of [
 ['missing receipt',f=>f.receipt=null],['unfinished receipt',f=>f.receipt.finished=false],
 ['wrong receipt task',f=>f.receipt.taskId='foreign-task'],['wrong receipt path',f=>f.receipt.finishedPath='foreign.json'],
 ['wrong request hash',f=>f.commit.requestHash='foreign'],['stale board proof',f=>f.result.board.lines[0].widthMil=11],
 ['changed plan',f=>f.before.plan.region.x0-=1],
 ['missing created id',f=>f.receipt.created=[]],['changed source body',f=>f.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE').body.width=11],
 ['changed unrelated source',f=>f.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT'&&r.body.attrs.Designator==='Z75').body.locked=true],
])test('transaction ownership refuses '+name,()=>{const f=savedTransactionFixture();mutate(f);assert.throws(()=>attachedTransactionOwnership(f));});

test('ownership ledger uses persisted source after later unrelated geometry changes',t=>{
 const f=savedTransactionFixture(),id='test-attached-ownership-'+process.pid+'-'+Date.now(),dirs=ensureTaskDirs(id);
 t.after(()=>{if(dirs.base.endsWith(id))fs.rmSync(dirs.base,{recursive:true,force:true});});
 f.taskId=id;f.adoption.taskId=id;f.before.execution.taskId=id;f.receipt.taskId=id;
 f.before.execution.finishedPath=dirs.evidenceDir+'/finished.json';f.receipt.finishedPath=f.before.execution.finishedPath;
 writeJson(f.before.execution.finishedPath,f.receipt);
 f.prepare.beforeEvidence='before.json';f.commit.evidence='result.json';
 writeJson(dirs.evidenceDir+'/before.json',f.before);
 writeJson(dirs.evidenceDir+'/result.json',{...f.result,afterRaw:f.afterRaw});
 appendOperation(id,f.prepare);appendOperation(id,f.commit);
 const changed=clone(f.result.board);changed.components.at(-1).x+=10;
 const args={...f,board:changed,raw:null};
 const owned=verifiedAttachedCopperOwnership(args);
 assert.deepEqual(owned.filter(o=>o.type==='LINE').map(o=>o.id),f.result.proof.createdLineIds);
 // A routing caller must not retroactively apply whole-net width acceptance to a placement transaction.
 const routingCircuit={...f.circuit,pcb:{...f.circuit.pcb,layoutOnly:false,powerNets:[{name:'PORT_C',widthMil:35}]}};
 assert.throws(()=>planAttachedPlacement({...f,circuit:routingCircuit}),/Proposed placement failed shared checks/);
 assert.deepEqual(verifiedAttachedCopperOwnership({...args,circuit:routingCircuit}),owned);
 assert.equal(routingCircuit.pcb.layoutOnly,false);
 writeJson(dirs.evidenceDir+'/result.json',f.result);
 assert.throws(()=>verifiedAttachedCopperOwnership(args),/post-save source/);
 assert.deepEqual(verifiedAttachedCopperOwnership({...f,board:f.result.board,raw:f.afterRaw}).filter(o=>o.type==='LINE').map(o=>o.id),f.result.proof.createdLineIds);
});

test('exact same-net same-layer continuation may be replaced with its attached segment',()=>{
 assert.equal(planAttachedPlacement(continuationFixture()).placement.ok,true);
});
function netTransactionFixture(){
 const f=fixture();f.adoption.stage='ADOPTED_REWORK';
 for(const p of f.raw.pads)if(p.ref==='Z64'&&p.net==='PORT_B')p.net='RESERVED_B';
 f.board=api(f.raw);
 const segments=f.board.lines.map(({id,...s})=>s),request={observedRevision:3,operationId:'net-repair-73',net:'PORT_B',segments};
 const plan=planAdoptedNetReplacement({...f,net:request.net,segments});
 const afterRaw=clone(f.raw);setLines(afterRaw,afterRaw.lines.map(l=>({...l,id:'net-new-73'})));
 const after=api(afterRaw),proof=verifyAdoptedNetReplacement({before:f.board,after,afterRaw,plan});assert.equal(proof.ok,true);
 const requestHash=sha256(stableStringify(request)),action='adopted-net-replacement';
 return {...f,afterRaw,prepare:{action,operationId:request.operationId,requestHash,observedRevision:3,beforePhysicalHash:physicalHash(f.board)},
  commit:{action,operationId:request.operationId,requestHash,observedRevision:3,committedRevision:4,afterPhysicalHash:physicalHash(after)},
  before:{board:f.board,raw:f.raw,request,plan},result:{ok:true,request,plan,revision:4,board:after,proof,dispatched:{ok:true,value:{ok:true,saved:true}}}};
}
function fourLayerReplacementFixture(){
 const f=branchedReplacementFixture(),doc=f.raw.docs.find(d=>d.docType==='PCB');
 for(const layerId of [15,16])doc.recs.push({type:'LAYER',id:String(layerId),body:{layerId,layerType:'SIGNAL',use:true}});
 f.raw.copperLayers=[1,2,15,16];f.board.copperLayers=4;f.circuit.pcb.layers=4;f.circuit.pcb.planeLayers=[15];
 f.segments=f.segments.map(s=>({...s,layerId:s.layerId===2?16:s.layerId}));
 return f;
}
test('four-layer adopted net binds complete actual layers and retains plane guard',()=>{
 const f=fourLayerReplacementFixture(),plan=planAdoptedNetReplacement(f);
 assert.deepEqual(plan.copperLayerIds,[1,2,15,16]);assert.equal(plan.topology.connected,true);
 const reserved=clone(f);reserved.segments=reserved.segments.map(s=>({...s,layerId:s.layerId===16?15:s.layerId}));
 assert.throws(()=>planAdoptedNetReplacement(reserved),/PLANE_LAYER_RESERVED/);
 const two=clone(f);two.board.copperLayers=2;two.raw.copperLayers=[1,2];two.raw.docs.find(d=>d.docType==='PCB').recs=two.raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type!=='LAYER'||![15,16].includes(r.body.layerId));
 assert.throws(()=>planAdoptedNetReplacement(two),/Invalid segment fields/);
});
test('four-layer subset permits top-to-inner via and preserves all other source records',()=>{
 const f=fourLayerReplacementFixture();
 const selected=f.board.lines[0],request={...f,net:selected.net,lineIds:[selected.id],segments:f.segments,vias:f.vias};
 const plan=planAdoptedNetReplacement(request);assert.equal(plan.schema,'pcb-adopted-net-replacement/v4');
 assert.deepEqual(plan.copperLayerIds,[1,2,15,16]);
 const raw=clone(f.raw),doc=raw.docs.find(d=>d.docType==='PCB');
 setLines(raw,f.segments.map((s,i)=>({...s,id:'four-new-'+i,layer:s.layerId,w:s.widthMil})));
 raw.vias=f.vias.map((v,i)=>({id:'four-via-'+i,net:v.net,x:v.x,y:v.y,diameter:v.diameterMil,holeDiameter:v.holeMil}));
 for(const v of raw.vias)doc.recs.push({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:v.diameter,holeDiameter:v.holeDiameter,locked:false}});
 const after={...api(raw),copperLayers:4};
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:raw,plan}).ok,true);
 const changed=clone(raw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true;
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:changed,plan}).ok,false);
 const floating=clone(request);floating.vias.push({...floating.vias[0],x:500,y:420});
 assert.throws(()=>planAdoptedNetReplacement(floating),/two actual layers/);
});
test('inner-layer source stays protected by default and is selected only with an actual layer binding',()=>{
 const f=fourLayerReplacementFixture(),doc=f.raw.docs.find(d=>d.docType==='PCB'),net=f.net;
 const inner={type:'LINE',id:'same-net-inner',body:{netName:net,layerId:16,startX:800,startY:500,endX:850,endY:500,width:10,locked:false}};
 doc.recs.push(inner);const oldHash=adoptedProtectedHash(f.raw,net),allHash=adoptedProtectedHash(f.raw,net,{copperLayerIds:[1,2,15,16]});
 inner.body.endX++;
 assert.notEqual(adoptedProtectedHash(f.raw,net),oldHash);
 assert.equal(adoptedProtectedHash(f.raw,net,{copperLayerIds:[1,2,15,16]}),allHash);
 const bad=clone(f);bad.raw.copperLayers=[1,2];assert.throws(()=>planAdoptedNetReplacement(bad),/differs|readback/);
});
test('saved net replacement gives attached repair exact re-proved source ownership',()=>{
 const f=netTransactionFixture(),owned=adoptedNetTransactionOwnership(f);
 assert.deepEqual(owned.objects.map(o=>o.id),['net-new-73']);assert.deepEqual(owned.removed.map(o=>o.id),['owned-1']);
 const request={...f.request,lineIds:['net-new-73']};
 assert.equal(planAttachedPlacement({...f,raw:f.afterRaw,board:f.result.board,request,copperOwnership:owned.objects}).placement.ok,true);
});
test('bounded local adoption ownership excludes original, locked and current drifted copper',()=>{
 const f=netTransactionFixture(),verified=adoptedNetTransactionOwnership(f).objects;
 const args={adoption:f.adoption,verified,board:f.result.board,raw:f.afterRaw};
 assert.deepEqual(selectCommittedAdoptedCopper(args).map(o=>o.id),['net-new-73']);
 for(const mutate of [
  a=>a.adoption.copperOwnership.objects=clone(a.verified),
  a=>a.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='net-new-73').body.width++,
  a=>a.board.lines[0].x2++,
  a=>a.verified[0].body.locked=true,
  a=>a.board.lines.push(clone(a.board.lines[0])),
 ]){const bad=clone(args);mutate(bad);assert.deepEqual(selectCommittedAdoptedCopper(bad),[]);}
 const bad=clone(f);bad.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true;
 assert.throws(()=>adoptedNetTransactionOwnership(bad));
});
test('local replacement follows the committed adopted predecessor at its write revision',t=>{
 const f=netTransactionFixture(),taskId='test-local-adopted-ancestor-'+process.pid+'-'+Date.now(),dirs=ensureTaskDirs(taskId);
 t.after(()=>{if(dirs.base.endsWith(taskId))fs.rmSync(dirs.base,{recursive:true,force:true});});
 f.adoption.taskId=taskId;
 for(const [row,kind,field,name] of [[f.prepare,'prepare','beforeEvidence','adopted-before.json'],[f.commit,'commit','evidence','adopted-result.json']]){
  appendOperation(taskId,{...row,kind,[field]:name});
  writeJson(dirs.evidenceDir+'/'+name,kind==='prepare'?f.before:{...f.result,afterRaw:f.afterRaw});
 }
 const before=f.result.board,old=before.lines[0],{id,...segment}=old,raw=clone(f.afterRaw);
 setLines(raw,[{...segment,id:'new-local-line',w:8,layer:1}]);
 const board=api(raw),constraints={pcb:{signalWidthMil:8}},parameters={preserveUnselectedLines:true};
 const body={schema:'pcb-local-repair-plan/v1',taskId,revision:4,net:old.net,physicalHash:physicalHash(before),
  constraintsHash:sha256(stableStringify(constraints)),parameters,protectedNetLines:[],unlocked:{lineIds:[old.id],viaIds:[]},
  beforeLines:[old],segments:[{...segment,widthMil:8}]};
 const planHash=sha256(stableStringify(body)),localPlan={...body,planHash};
 const request={taskId,action:'replace_copper',operationId:'op-local-adopted',observedRevision:4,parameters:{planHash,unit:'mil'}};
 const base={action:request.action,operationId:request.operationId,requestHash:actionRequestHash(request),observedRevision:4};
 const diff={planHash,removedLineIds:[old.id],createdLineIds:['new-local-line'],removedViaIds:[],createdViaIds:[],rollback:false};
 appendOperation(taskId,{...base,kind:'prepare',beforeEvidence:'local-before.json',beforePhysicalHash:physicalHash(before),beforeGeometryHash:geometryHash(before)});
 appendOperation(taskId,{...base,kind:'commit',committedRevision:5,afterPhysicalHash:physicalHash(board),diff,evidence:'local-result.json'});
 writeJson(dirs.evidenceDir+'/local-before.json',{request,board:before,constraints,localPlan});
 writeJson(dirs.evidenceDir+'/local-result.json',{request,afterBoard:board,verify:{ok:true,diff},act:{created:[{kind:'line',id:'new-local-line',requested:body.segments[0]}]}});
 const operations=readOperations(taskId),args={board,raw,operations,selected:new Set(['new-local-line']),
  readEvidence:name=>JSON.parse(fs.readFileSync(dirs.evidenceDir+'/'+name,'utf8'))};
 const replay=()=>replayAdoptedCopperOwnership({...f,taskId,board,raw,operations,scoped:true});
 assert.throws(()=>routingCreatedOwnership(args),/ancestor/);
 const {adoptedAncestor}=replay();
 assert.equal(adoptedAncestor('LINE',old,operations[2]),true);
 assert.equal(adoptedAncestor('LINE',old,operations[0]),false);
 assert.equal(adoptedAncestor('LINE',f.board.lines[0],operations[2]),false);
 assert.equal(adoptedAncestor('LINE',{...old,widthMil:old.widthMil+1},operations[2]),false);
 assert.deepEqual(routingCreatedOwnership({...args,adoptedAncestor}).map(o=>o.id),['new-local-line']);
 const freshOperations=readOperations(taskId);
 assert.notEqual(freshOperations[2],operations[2]);
 const freshHistory=replayAdoptedCopperOwnership({...f,taskId,board,raw,operations:freshOperations,scoped:true});
 assert.deepEqual(routingCreatedOwnership({...args,operations:freshOperations,adoptedAncestor:freshHistory.adoptedAncestor}).map(o=>o.id),['new-local-line']);
 assert.throws(()=>routingCreatedOwnership({...args,operations:freshOperations,adoptedAncestor}),/ancestor/);
 for(const history of [undefined,readOperations(taskId)]){
  const inventory=adoptedReviewCopperOwnership({...f,taskId,board,raw,reopenedRoutingRework:true,operations:history});
  const current=new Set(raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>['LINE','ARC','VIA'].includes(r.type)).map(r=>r.type+':'+r.id));
  assert.equal(adoptedCopperInventory(raw,inventory.filter(o=>current.has(o.type+':'+o.id))).ok,true);
  assert(inventory.some(o=>o.id==='new-local-line'));
 }
 assert(!adoptedReviewCopperOwnership({...f,taskId,board,raw,operations}).some(o=>o.id==='new-local-line'));
 assert.equal(adoptedAncestor('LINE',old),false);
 const damaged=clone(f.afterRaw);
 damaged.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id===old.id).body.locked=true;
 writeJson(dirs.evidenceDir+'/adopted-result.json',{...f.result,afterRaw:damaged});
 assert.throws(replay,/source|ownership/);
});
for(const schema of [1,2,3,4])for(const partial of [false,true])test('adopted v'+schema+' rejects '+(partial?'partial':'full')+' duplicate native copper',()=>{
 const f=netTransactionFixture(),segments=f.before.request.segments;
 const plan=planAdoptedNetReplacement({...f,net:'PORT_B',segments,...(schema>=3?{lineIds:['owned-1']}:schema===2?{vias:[]}:{} )});
 if(schema===4){plan.schema='pcb-adopted-net-replacement/v4';plan.vias=[];}
 const raw=clone(f.afterRaw),extra={...raw.lines[0],id:'duplicate-net-73'};if(partial)extra.x1=(extra.x1+extra.x2)/2;
 setLines(raw,[...raw.lines,extra]);
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after:api(raw),afterRaw:raw,plan}).ok,false);
});
test('adopted subset preserves existing pad groups and all unselected copper',()=>{
 const f=netTransactionFixture(),segments=f.before.request.segments;
 const plan=planAdoptedNetReplacement({...f,net:'PORT_B',segments,lineIds:['owned-1']});
 assert.equal(plan.schema,'pcb-adopted-net-replacement/v3');
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after:f.result.board,afterRaw:f.afterRaw,plan}).ok,true);
 const changed=clone(f.afterRaw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true;
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after:f.result.board,afterRaw:changed,plan}).ok,false);
 for(const ids of [[],['foreign'],['owned-1','owned-1']])assert.throws(()=>planAdoptedNetReplacement({...f,net:'PORT_B',segments,lineIds:ids}));
 assert.throws(()=>planAdoptedNetReplacement({...f,net:'PORT_B',segments:segments.map(s=>({...s,x2:s.x1+2})),lineIds:['owned-1']}));
 assert.throws(()=>planAdoptedNetReplacement({...f,net:'PORT_B',segments,lineIds:['owned-1'],vias:[]}));
});
test('adopted subset settlement allows only active-layer view state drift',()=>{
 const f=fixture(),doc=f.raw.docs.find(d=>d.docType==='PCB');
 f.adoption.stage='ADOPTED_REWORK';
 const active=doc.recs.find(r=>r.type==='ACTIVE_LAYER');
 if(active)active.body={layerId:16};else doc.recs.push({type:'ACTIVE_LAYER',id:'ACTIVE_LAYER',body:{layerId:16}});
 f.board=api(f.raw);
 const segments=f.board.lines.map(({id,...s})=>s),plan=planAdoptedNetReplacement({...f,net:'PORT_B',segments,lineIds:['owned-1']});
 const afterRaw=clone(f.raw);setLines(afterRaw,segments.map((s,i)=>({...s,id:'view-state-'+i,layer:s.layerId,w:s.widthMil})));
 afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='ACTIVE_LAYER').body.layerId=1;
 const after=api(afterRaw);
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw,plan}).ok,false);
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw,beforeRaw:f.raw,plan}).ok,true);
 const changed=clone(afterRaw);changed.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true;
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after,afterRaw:changed,beforeRaw:f.raw,plan}).ok,false);
});
test('new subset candidates reject narrow copper under the complete source width contract',()=>{
 const f=netTransactionFixture(),segments=f.before.request.segments;
 const pads=f.board.components.flatMap(c=>c.pads.filter(p=>p.net).map(p=>({net:p.net,pin:c.ref+'.'+p.padNumber})));
 f.circuit.nets=[...new Set(pads.map(p=>p.net))].map(name=>({name,pins:pads.filter(p=>p.net===name).map(p=>p.pin)}));
 f.circuit.pcb.netWidths={PORT_B:18};
 const args={...f,net:'PORT_B',segments,lineIds:['owned-1']};
 assert.throws(()=>planAdoptedNetReplacement({...args,enforceRequiredRouting:true}),/width|TRACE_WIDTH|shared checks/);
});
function subsetTransactionFixture(){
 const f=netTransactionFixture(),request={...f.before.request,lineIds:['owned-1']};
 const plan=planAdoptedNetReplacement({...f,...request}),requestHash=sha256(stableStringify(request));
 const execution={taskId:f.taskId,operationId:request.operationId,requestHash,finishedPath:'subset-receipt.json'};
 const receipt={...execution,ok:true,finished:true,writeStarted:true,phase:'saved',saved:true,
  created:['net-new-73'],removed:['owned-1'],createdVias:[],removedVias:[]};
 f.prepare.requestHash=requestHash;f.commit.requestHash=requestHash;
 f.before={...f.before,request,plan,execution};
 f.result={...f.result,request,plan,receipt,proof:verifyAdoptedNetReplacement({before:f.board,after:f.result.board,afterRaw:f.afterRaw,plan}),
  dispatched:{ok:true,value:clone(receipt)}};return f;
}
function subsetViaFixture(){
 const f=viaFixture();f.adoption.stage='ADOPTED_REWORK';
 const l=f.board.lines.find(l=>l.id==='owned-1'),net='PORT_B';
 const wire=(x1,y1,x2,y2,layerId)=>({net,layerId,widthMil:10,x1,y1,x2,y2});
 const segments=[wire(l.x1,l.y1,350,300,1),wire(350,300,400,350,1),wire(400,350,450,300,2)];
 return {...f,net,lineIds:['owned-1'],segments,vias:[{net,x:400,y:350,diameterMil:24,holeMil:12}]};
}
test('local via addition preserves existing holes, both faces and exact transaction ownership',()=>{
 const f=subsetViaFixture(),plan=planAdoptedNetReplacement(f);assert.equal(plan.schema,'pcb-adopted-net-replacement/v4');
 const afterRaw=clone(f.raw);setLines(afterRaw,[...afterRaw.lines.filter(l=>l.id!=='owned-1'),...f.segments.map((s,i)=>({...s,id:'patch-new-'+i,layer:s.layerId,w:s.widthMil}))]);
 const v={id:'patch-hole',net:f.net,x:400,y:350,diameter:24,holeDiameter:12};afterRaw.vias.push(v);
 afterRaw.docs.find(d=>d.docType==='PCB').recs.push({type:'VIA',id:v.id,body:{netName:v.net,centerX:v.x,centerY:v.y,viaDiameter:24,holeDiameter:12,locked:false}});
 const after=api(afterRaw),proof=verifyAdoptedNetReplacement({before:f.board,after,afterRaw,plan});assert.equal(proof.ok,true,JSON.stringify(proof));
 const request={observedRevision:9,operationId:'patch-via-47',net:f.net,lineIds:f.lineIds,segments:f.segments,vias:f.vias},requestHash=sha256(stableStringify(request));
 const execution={taskId:f.taskId,operationId:request.operationId,requestHash,finishedPath:'patch-via.json'},receipt={...execution,ok:true,finished:true,writeStarted:true,phase:'saved',saved:true,created:['patch-new-0','patch-new-1','patch-new-2'],removed:['owned-1'],createdVias:['patch-hole'],removedVias:[]};
 const txn={...f,afterRaw,before:{board:f.board,raw:f.raw,request,plan,execution},prepare:{action:'adopted-net-replacement',operationId:request.operationId,requestHash,observedRevision:9,beforePhysicalHash:physicalHash(f.board)},commit:{action:'adopted-net-replacement',operationId:request.operationId,requestHash,observedRevision:9,committedRevision:10,afterPhysicalHash:physicalHash(after)},result:{ok:true,request,plan,receipt,proof,board:after,revision:10,dispatched:{ok:true,value:clone(receipt)}}};
 const owned=adoptedNetTransactionOwnership(txn);assert.deepEqual(owned.objects.map(o=>o.id).sort(),['patch-hole','patch-new-0','patch-new-1','patch-new-2']);
 for(const mutate of [b=>b.vias[0].x+=1,b=>b.vias.push({...b.vias.at(-1),id:'extra'}),b=>b.vias.at(-1).holeMil=14,b=>b.lines.find(l=>l.id==='bottom-wire').widthMil=11]){const bad=clone(after);mutate(bad);assert.equal(verifyAdoptedNetReplacement({before:f.board,after:bad,afterRaw,plan}).ok,false);}
 for(const key of ['removedVias','createdVias']){const bad=clone(txn);bad.result.receipt[key]=['foreign'];bad.result.dispatched.value=clone(bad.result.receipt);assert.throws(()=>adoptedNetTransactionOwnership(bad));}
});
for(const [name,mutate]of [
 ['empty additions',f=>f.vias=[]],['too many additions',f=>f.vias=Array.from({length:9},()=>f.vias[0])],
 ['floating addition',f=>f.vias[0].y=650],['single-face decoration',f=>{f.vias[0].x=350;f.segments=[...f.board.lines.filter(l=>l.id==='owned-1').map(({id,...l})=>l)];}],
 ['duplicate hole',f=>f.vias.push({...f.vias[0]})],['foreign hole net',f=>f.vias[0].net='OTHER'],
 ['oversized region',f=>f.vias[0].x=1700],['insufficient annulus',f=>f.vias[0].diameterMil=12],
])test('local via addition rejects '+name,()=>{const f=subsetViaFixture();mutate(f);assert.throws(()=>planAdoptedNetReplacement(f));});
test('saved subset copper ownership replays exact line scope and receipt',()=>{
 const f=subsetTransactionFixture();assert.deepEqual(adoptedNetTransactionOwnership(f).objects.map(o=>o.id),['net-new-73']);
});
for(const [name,mutate]of [
 ['missing receipt',f=>delete f.result.receipt],['unfinished receipt',f=>f.result.receipt.finished=false],
 ['foreign task',f=>f.result.receipt.taskId='foreign'],['protected via deletion',f=>f.result.receipt.removedVias=['protected']],
 ['wrong removed source',f=>f.result.receipt.removed=[]],['receipt differs from dispatch',f=>f.result.receipt.created=['foreign']],
 ['scope changed',f=>delete f.before.request.lineIds],
])test('saved subset rejects '+name,()=>{const f=subsetTransactionFixture();mutate(f);assert.throws(()=>adoptedNetTransactionOwnership(f));});
test('ground subset preserves fixed via and unselected same-net bottom copper',()=>{
 const f=viaFixture();f.adoption.stage='ADOPTED_REWORK';f.circuit.pcb.groundNets=['PORT_B'];
 const segments=f.board.lines.filter(l=>l.id==='owned-1').map(({id,...s})=>s);
 const args={...f,net:'PORT_B',lineIds:['owned-1'],segments};const plan=planAdoptedNetReplacement(args);
 const raw=clone(f.raw);setLines(raw,raw.lines.map(l=>l.id==='owned-1'?{...l,id:'subset-new'}:l));
 assert.equal(verifyAdoptedNetReplacement({before:f.board,after:api(raw),afterRaw:raw,plan}).ok,true);
 for(const mutate of [r=>r.vias[0].x+=1,r=>r.lines.find(l=>l.id==='bottom-wire').w+=1,
  r=>r.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='VIA').body.centerX+=1]){
  const bad=clone(raw);mutate(bad);assert.equal(verifyAdoptedNetReplacement({before:f.board,after:api(bad),afterRaw:bad,plan}).ok,false);
 }
});
for(const [name,mutate]of [
 ['locked target',f=>f.raw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.id==='owned-1').body.locked=true],
 ['unowned target',f=>f.adoption.copperOwnership.objects=[]],['wrong net',f=>f.net='OTHER'],
 ['floating addition',f=>f.segments=[{...f.segments[0],x1:700,x2:750,y1:700,y2:700}]],
 ['reversed oversized region',f=>f.segments=[{...f.segments[0],x1:1500,x2:300,y1:300,y2:300}]],
])test('subset planning rejects '+name,()=>{const f=netTransactionFixture();f.net='PORT_B';f.lineIds=['owned-1'];f.segments=f.before.request.segments;mutate(f);assert.throws(()=>planAdoptedNetReplacement(f));});
function legacySettlementFixture(){
 const f=netTransactionFixture(),closed=id=>({ok:true,closed:true,sessionId:id,raw:{sessionId:id,status:'closed'}});
 f.commit.reconciled=true;
 f.failure={request:clone(f.before.request),plan:clone(f.before.plan),dispatched:{ok:true,value:{ok:true,saved:true,writeStarted:true,created:['net-new-73'],removed:['owned-1']}}};
 f.result={operationId:f.commit.operationId,requestHash:f.commit.requestHash,closed:closed('writer-a'),
  cold:{ok:true,proof:f.result.proof,board:f.result.board,coldSessionClose:closed('cold-b')}};
 return f;
}
test('legacy cold settlement re-proves source without rewriting old plan hashes',()=>{
 const f=legacySettlementFixture();f.before.plan.protectedSourceHash='historical-normalization';
 f.failure.plan=clone(f.before.plan);assert.deepEqual(adoptedColdSettlementOwnership(f).objects.map(o=>o.id),['net-new-73']);
 assert.equal(f.before.plan.protectedSourceHash,'historical-normalization');
});
for(const [name,mutate]of [
 ['unconfirmed close',f=>f.result.closed.raw.status='running'],
 ['reused session',f=>f.result.cold.coldSessionClose=f.result.closed],
 ['unsaved native',f=>f.failure.dispatched.value.saved=false],
 ['foreign created copper',f=>f.failure.dispatched.value.created=['foreign']],
 ['missing removed source',f=>f.failure.dispatched.value.removed=[]],
 ['changed request',f=>f.before.request.segments=[]],
 ['changed cold source',f=>f.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE').body.width=11],
 ['changed cold proof',f=>f.result.cold.proof.protectedSourceHash='foreign'],
])test('legacy settlement rejects '+name,()=>{const f=legacySettlementFixture();mutate(f);assert.throws(()=>adoptedColdSettlementOwnership(f));});
for(const [name,mutate] of [
 ['unsaved',f=>f.result.dispatched.value.saved=false],['request changed',f=>f.before.request.operationId='other'],
 ['plan changed',f=>f.before.plan.segments=[]],['wrong revision',f=>f.result.revision=5],
 ['source changed',f=>f.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='LINE').body.width=11],
 ['foreign source',f=>f.afterRaw.docs.find(d=>d.docType==='PCB').recs.find(r=>r.type==='COMPONENT').body.locked=true],
])test('net ownership refuses '+name,()=>{const f=netTransactionFixture();mutate(f);assert.throws(()=>adoptedNetTransactionOwnership(f));});

for(const [name,mutate] of [
 ['disconnected',l=>{l.x1+=5;l.x2+=5;}],['different layer',l=>l.layer=2],['different net',l=>l.net='PORT_C']
])test('continuation refuses '+name,()=>{
 const f=continuationFixture();mutate(f.raw.lines[1]);setLines(f.raw,f.raw.lines);f.board=api(f.raw);
 f.adoption.copperOwnership.objects=clone(f.raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='LINE'));
 assert.throws(()=>planAttachedPlacement(f),/Continuation lines/);
});
