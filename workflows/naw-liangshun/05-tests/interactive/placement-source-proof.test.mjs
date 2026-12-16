import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlacementSourceBinding, placementSourceBindingHash, verifyComponentMove,markPlacementAccepted } from '../../02-pcb-generator/assets/runtime/interactive/placement-proof.mjs';
import { verifyOutcome } from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import {bindFootprintVias,nativeFootprintVias} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-vias.mjs';
import {attributeSha256} from '../../02-pcb-generator/assets/runtime/interactive/designator.mjs';
import {unaffectedObjectsMatch} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';

const clone=x=>structuredClone(x);
const original={x:123.4495,y:-456.5152,angle:0,layerId:1,attrs:{Designator:'J_A',Footprint:'fp'},locked:false};
const localPads=[{id:'p1',x:-20.475,y:-10.3622,w:27.5591,h:70.8661},{id:'p2',x:20.475,y:5.51181,w:27.5591,h:51.1811}];
function source(pose=original){
  const a=pose.angle*Math.PI/180,c=Math.cos(a),s=Math.sin(a),bottom=pose.layerId===2;
  return {ok:true,invalid:[],docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[
    {type:'COMPONENT',id:'c',body:{...original,...pose}},
    {type:'ATTR',id:'attr',body:{parentId:'c',key:'Designator',value:'J_A',x:133.4495+(pose.x-original.x),y:-446.5152+(pose.y-original.y)}},
    {type:'COMPONENT',id:'other',body:{x:800,y:200,angle:0,layerId:1,attrs:{Designator:'R_B'}}},
  ]},{docType:'FOOTPRINT',meta:{uuid:'fp'},recs:localPads.map(p=>({type:'PAD',id:p.id,body:{centerX:p.x,centerY:p.y,num:'0',defaultPad:{padType:'OVAL',width:p.w,height:p.h}}}))}],
  pads:localPads.map(p=>{const rx=pose.x+p.x*c-(bottom?-p.y:p.y)*s,ry=pose.y+p.x*s+(bottom?-p.y:p.y)*c;
    return {id:'c'+p.id,ref:'J_A',num:'0',net:'G',rx,ry,x:Math.round(rx*10)/10,y:Math.round(ry*10)/10,hw:p.w/2,hh:p.h/2,ang:pose.angle,shape:'OVAL',through:true,layer:12};})};
}
function board(pose=original){
  const raw=source(pose);
  const pads=raw.pads.map(p=>{const w=Math.round(p.hw*20)/10,h=Math.round(p.hh*20)/10,a=pose.angle*Math.PI/180,c=Math.abs(Math.cos(a)),s=Math.abs(Math.sin(a));
    const mechanical={primitiveId:p.id,parentId:'c',hole:['SLOT',1.5748,5.90551],holeOffsetX:.0206,holeOffsetY:pose.layerId===2?-.0002:.0002,holeRotation:Math.PI/2,metallization:true,specialPad:[]};
    return {padNumber:'0',net:'G',x:p.x,y:p.y,w,h,hw:(c*w+s*h)/2,hh:(s*w+c*h)/2,rotationDeg:pose.angle,layerId:12,through:true,hole:mechanical.hole,
      nativePadShape:['OVAL',w,h],nativeMechanical:{reader:'IPCB_PrimitivePad getters',fields:mechanical,failures:{}},
      nativeMechanicalRaw:{hole:mechanical.hole,holeOffsetX:mechanical.holeOffsetX,holeOffsetY:mechanical.holeOffsetY,holeRotation:mechanical.holeRotation,metallization:true}};
  });
  return {components:[{componentId:'c',ref:'J_A',x:pose.x,y:pose.y,rotationDeg:pose.angle,layerId:pose.layerId,locked:false,padCount:2,pads},
    {componentId:'other',ref:'R_B',x:800,y:200,rotationDeg:0,layerId:1,pads:[]}],lines:[],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true}};
}
function fixture(parameters={x:original.x,y:original.y,rotationDeg:90,layerId:1}){
  const request={action:'move_component',target:{ref:'J_A',componentId:'c'},parameters},before=board(),pose={...original,x:parameters.x,y:parameters.y,angle:parameters.rotationDeg,layerId:parameters.layerId};
  const after=board(pose),binding=createPlacementSourceBinding(source(),before,request),raw=source(pose);
  return {before,after,request,binding,raw};
}
const verify=f=>verifyComponentMove(f.before,f.after,f.request,{sourceBinding:f.binding,sourceAfter:f.raw});

test('source proof records exact full-turn PCB component angle serialization and recovers the same write',()=>{
  for(const angle of [-720,-360,360,720]){
    const f=fixture(),hash=f.binding.sha256;f.raw.docs[0].recs[2].body.angle=angle;
    const result=verify(f);assert.equal(result.ok,true,result.message);
    assert.deepEqual(result.diff.sourceProof.sourceSerializationChanges,[{
      key:JSON.stringify(['PCB','pcb','COMPONENT','other']),field:'angle',before:0,after:angle,
      scope:'equivalent-component-angle-serialization'}]);
    assert.equal(result.diff.sourceProof.protectedSourceRecordsUnchanged,false);
    assert.equal(placementSourceBindingHash(f.binding),hash);
    assert.equal(verifyOutcome(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw},{}).ok,true);
    assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw}),true);
  }
});
for(const [name,change] of [
  ['real rotation',b=>b.angle=90],['small rotation',b=>b.angle=360.00000001],
  ['string angle',b=>b.angle='360'],['nonfinite angle',b=>b.angle=Infinity],
  ['position',b=>{b.angle=360;b.x+=.000001;}],['lock',b=>{b.angle=360;b.locked=true;}],
  ['layer',b=>{b.angle=360;b.layerId=2;}],['identity',b=>{b.angle=360;b.attrs.Designator='R_C';}],
])test('component angle serialization refuses '+name,()=>{
  const f=fixture();change(f.raw.docs[0].recs[2].body);assert.equal(verify(f).ok,false);
});
test('component angle serialization does not apply to attributes or footprint records',()=>{
  const f=fixture();f.raw.docs[0].recs[1].body.angle=360;assert.equal(verify(f).ok,false);
  const g=fixture(),beforeRaw=source();
  for(const raw of [beforeRaw,g.raw])raw.docs[1].recs.push({type:'COMPONENT',id:'nested',body:{angle:0}});
  g.binding=createPlacementSourceBinding(beforeRaw,g.before,g.request);
  g.raw.docs[1].recs.at(-1).body.angle=360;assert.equal(verify(g).ok,false);
});

test('explicit Designator source proof permits exact x/y and protects every other attribute field',()=>{
  const f=fixture({x:original.x,y:original.y,rotationDeg:0,layerId:1}),beforeRaw=source();
  const attribute=beforeRaw.docs[0].recs[1];
  Object.assign(attribute.body,{layerId:3,locked:false,valueVisible:true,keyVisible:false,fontSize:45,angle:0});
  f.raw=structuredClone(beforeRaw);
  f.request.parameters.designator={attributeId:'attr',expectedAttributeSha256:attributeSha256(attribute),x:200,y:-400,unit:'mil'};
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);
  Object.assign(f.raw.docs[0].recs[1].body,{x:200,y:-400});
  assert.equal(verify(f).ok,true);
  assert.equal(verifyComponentMove(f.before,f.after,f.request).ok,false);
  for(const change of [body=>body.fontSize=20,body=>body.angle=90,body=>body.value='OTHER',body=>body.x+=.001,body=>body.layerId=4]){
    const bad=structuredClone(f);change(bad.raw.docs[0].recs[1].body);assert.equal(verify(bad).ok,false);
  }
});

function viaFixture(parameters){
  const f=fixture(parameters),beforeRaw=source();
  for(const raw of [beforeRaw,f.raw]){
    raw.docs[0].recs[0].body.footprintPrimitives=true;
    raw.docs[0].recs[2].body.attrs.Footprint='empty';
    raw.docs.push({docType:'FOOTPRINT',meta:{uuid:'empty'},recs:[]});
    raw.docs[0].recs.push({type:'PAD_NET',id:JSON.stringify(['PAD_NET','c','v','v']),body:{padNet:'G'}});
    raw.docs[1].recs.push({type:'VIA',id:'v',body:{centerX:-5,centerY:7,viaType:'NORMAL',locked:false,netName:'',viaDiameter:23.622,holeDiameter:11.812}});
  }
  for(const [raw,b] of [[beforeRaw,f.before],[f.raw,f.after]]){
    b.vias=nativeFootprintVias(raw).map(v=>({id:v.id,net:v.net,x:v.x,y:v.y,diameterMil:23.6,holeMil:11.8,viaType:0,locked:false}));
    b.vias=bindFootprintVias(raw,b).vias;
  }
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);return f;
}
test('source-bound moves preserve and transform only verified embedded footprint vias including rotations and flips',()=>{
  for(const rotationDeg of [0,90,37,180])for(const layerId of [1,2]){
    const f=viaFixture({x:700,y:-1820,rotationDeg,layerId}),result=verify(f);
    assert.equal(result.ok,true,result.message);assert.deepEqual(result.diff.sourceProof.footprintViaIds,['cv']);
    assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw}),true);
    assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding}),false);
    assert.equal(verifyComponentMove(f.before,f.after,f.request).ok,false);
  }
});
for(const [name,change] of [
  ['position',f=>f.after.vias[0].x+=.001],['identity',f=>f.after.vias[0].id='other'],
  ['net',f=>f.after.vias[0].net='OTHER'],['diameter',f=>f.after.vias[0].diameterMil=23.7],
  ['ownership',f=>f.after.vias[0].footprintVia.componentId='other'],
  ['local source geometry',f=>f.raw.docs[1].recs.at(-1).body.centerX+=.001],
  ['extra via',f=>f.after.vias.push({...f.after.vias[0],id:'extra'})],
])test('source-bound move refuses embedded via '+name+' changes',()=>{const f=viaFixture();change(f);assert.equal(verify(f).ok,false);});

test('commit and recovery provenance resolves component-ID-only requests and protects untouched seeds',()=>{
  const f=fixture(),state={revision:1,coordSources:{J_A:'generated_seed',R_B:'generated_seed'}};
  const next=markPlacementAccepted(state,'move_component',{componentId:'c'},f.after);
  assert.equal(next.coordSources.J_A,'agent_choice');assert.equal(next.coordSources.R_B,'generated_seed');
  assert.equal(state.coordSources.J_A,'generated_seed');
  assert.throws(()=>markPlacementAccepted(state,'move_component',{componentId:'c',ref:'R_B'},f.after),/唯一/);
  assert.equal(markPlacementAccepted(state,'create_segment',{},f.after),state);
});

test('source-bound rotation quantizes original native centers once and retains distinct duplicate-number pads',()=>{
  const f=fixture();assert.equal(verifyComponentMove(f.before,f.after,f.request).ok,false);
  assert.equal(verify(f).ok,true);assert.equal(verify(f).diff.sourceProof.protectedSourceRecordsUnchanged,true);
  assert.equal(placementSourceBindingHash(f.binding),f.binding.sha256);
  f.after.components[0].pads.reverse();assert.equal(verify(f).ok,true);
});
test('source-bound coordinate half-cells accept both native rounding directions after rotation',()=>{
  const f=fixture({x:699.0878,y:-1820.275,rotationDeg:90,layerId:1});
  const pad=f.after.components[0].pads[0],sourcePad=f.raw.pads[0];
  assert.ok(Math.abs(sourcePad.rx-709.45)<1e-10);
  assert.ok(Math.abs(sourcePad.ry+1840.75)<1e-10);
  for(const x of [709.4,709.5])for(const y of [-1840.8,-1840.7]){
    pad.x=x;pad.y=y;assert.equal(verify(f).ok,true);
    assert.equal(verifyOutcome(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw},{}).ok,true);
  }
  for(const x of [709.3,709.6,709.45,709.41]){
    pad.x=x;assert.equal(verify(f).ok,false);
  }
});
test('source-bound coordinates beside a half-cell retain one allowed rounded cell',()=>{
  for(const [x,expected,wrong] of [[699.0877,709.4,709.5],[699.0879,709.5,709.4]]){
    const f=fixture({x,y:-1820.275,rotationDeg:90,layerId:1}),pad=f.after.components[0].pads[0];
    assert.equal(pad.x,expected);assert.equal(verify(f).ok,true);
    pad.x=wrong;assert.equal(verify(f).ok,false);
  }
});
for(const [height,nativeHeight] of [[53.15,53.1],[53.15,53.2],[23.15,23.1],[23.15,23.2],
  [23.14999,23.1],[23.15001,23.2]])test('source-bound pad size quantization '+height+' -> '+nativeHeight,()=>{
  const f=fixture(),beforeSource=source();
  for(const raw of [beforeSource,f.raw]){
    raw.pads[0].hh=height/2;
    raw.docs[1].recs[0].body.defaultPad.height=height;
  }
  for(const [b,rotated] of [[f.before,false],[f.after,true]]){
    const pad=b.components[0].pads[0];
    pad.h=nativeHeight;pad.nativePadShape[2]=nativeHeight;
    pad[rotated?'hw':'hh']=nativeHeight/2;
  }
  f.binding=createPlacementSourceBinding(beforeSource,f.before,f.request);
  assert.equal(verify(f).ok,true);
  const wrong=f.after.components[0].pads[0];
  const wrongHeight=nativeHeight+.2;
  wrong.h=wrongHeight;wrong.hw=wrongHeight/2;wrong.nativePadShape[2]=wrongHeight;
  assert.equal(verify(f).ok,false);
  const stale=clone(f.before);stale.components[0].pads[0].h=wrongHeight;
  assert.throws(()=>createPlacementSourceBinding(beforeSource,stale,f.request),/尺寸或量化姿态/);
});
for(const [height,wrongHeight] of [[23.14999,23.2],[23.15001,23.1]])test('pad sizes beside half-ties refuse adjacent cell '+height,()=>{
  const f=fixture(),beforeSource=source();
  beforeSource.pads[0].hh=height/2;beforeSource.docs[1].recs[0].body.defaultPad.height=height;
  const p=f.before.components[0].pads[0];p.h=wrongHeight;p.hh=wrongHeight/2;p.nativePadShape[2]=wrongHeight;
  assert.throws(()=>createPlacementSourceBinding(beforeSource,f.before,f.request),/尺寸或量化姿态/);
});
test('source-bound bottom pose mirrors small local hole Y offsets without a broad numeric tolerance',()=>{
  const f=fixture({x:original.x,y:original.y,rotationDeg:0,layerId:2});assert.equal(verify(f).ok,true);
  f.after.components[0].pads[0].nativeMechanical.fields.holeOffsetY=.0002;
  assert.equal(verify(f).ok,false);
});
function surfacePolygonFixture(){
  const f=fixture({x:700,y:1820,rotationDeg:0,layerId:1}),beforeRaw=source();
  for(const [raw,b] of [[beforeRaw,f.before],[f.raw,f.after]]){
    const p=raw.pads[0],api=b.components[0].pads[0],local=raw.docs[1].recs[0].body;
    p.through=false;p.layer=1;p.shape='POLYGON';
    p.polygonPoints=[[-10,-5],[10,-5],[10,5],[0,5],[0,2],[-10,2]].map(([x,y])=>[p.rx+x,p.ry+y]);
    local.layerId=1;local.hole=null;local.defaultPad={padType:'POLYGON',path:[0,0,'L',20,0,20,10,10,10,10,7,0,7,0,0]};
    api.layerId=1;api.through=false;api.hole=null;api.polygonPoints=clone(p.polygonPoints);
    api.nativePadShape=['POLYGON',api.polygonPoints];
    api.hw=Math.max(...p.polygonPoints.map(q=>Math.abs(q[0]-api.x)));api.hh=Math.max(...p.polygonPoints.map(q=>Math.abs(q[1]-api.y)));
    api.w=2*api.hw;api.h=2*api.hh;
    api.nativeMechanical.fields.hole=['ROUND',4.4883,4.4883];api.nativeMechanicalRaw.hole=['ROUND',4.4883,4.4883];
  }
  f.after.components[0].pads[0].nativeMechanical.fields.hole=['ROUND',4.48824,4.48824];
  f.after.components[0].pads[0].nativeMechanicalRaw.hole=['ROUND',4.48824,4.48824];
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);return f;
}
test('source-null surface polygon records tiny API-only unused drill jitter while retaining exact source proof',()=>{
  const f=surfacePolygonFixture(),result=verify(f);assert.equal(result.ok,true,result.message);
  assert.equal(result.diff.sourceProof.sourceSurfaceDrillArtifacts[0].scope,'source-null-drill-surface-polygon-api-jitter');
  assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw}),true);
});
for(const [name,change] of [
  ['real drill change',f=>f.after.components[0].pads[0].nativeMechanical.fields.hole[1]+=.001],
  ['noncircular drill',f=>f.after.components[0].pads[0].nativeMechanical.fields.hole[2]+=.00001],
  ['hole offset',f=>f.after.components[0].pads[0].nativeMechanical.fields.holeOffsetX+=.00001],
  ['source drill mutation',f=>f.raw.docs[1].recs[0].body.hole=['ROUND',4.48824]],
  ['polygon vertex mutation',f=>f.after.components[0].pads[0].polygonPoints[0][0]+=.001],
  ['through-pad conversion',f=>f.after.components[0].pads[0].through=true],
  ['raw-only larger drill',f=>f.after.components[0].pads[0].nativeMechanicalRaw.hole[1]+=.001],
])test('surface polygon API jitter exception refuses '+name,()=>{const f=surfacePolygonFixture();change(f);assert.equal(verify(f).ok,false);});
test('source-bound translated rotation checks permitted attribute translation',()=>{
  const f=fixture({x:143.4495,y:-446.5152,rotationDeg:90,layerId:1});assert.equal(verify(f).ok,true);
  f.raw.docs[0].recs[1].body.x+=.001;assert.equal(verify(f).ok,false);
});
test('a face change verifies matching legend movement without allowing arbitrary style changes',()=>{
  const f=fixture({x:143.4495,y:-446.5152,rotationDeg:180,layerId:2}),beforeRaw=source();
  Object.assign(beforeRaw.docs[0].recs[1].body,{layerId:3,angle:0,valueVisible:true,zIndex:7});
  Object.assign(f.raw.docs[0].recs[1].body,{layerId:4,angle:180,valueVisible:true,zIndex:7});
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);
  const result=verify(f);assert.equal(result.ok,true,result.message);
  for(const [key,value] of [['layerId',3],['angle',0],['valueVisible',false],['zIndex',8]]){
    const changed=clone(f);changed.raw.docs[0].recs[1].body[key]=value;assert.equal(verify(changed).ok,false,key);
  }
});
test('executor and reconcile outcome dispatch require both bound source images',()=>{
  const f=fixture();
  assert.equal(verifyOutcome(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw},{}).ok,true);
  assert.equal(verifyOutcome(f.before,f.after,f.request,{placementSourceBinding:f.binding},{}).ok,false);
  assert.equal(verifyOutcome(f.before,f.after,f.request,{placementSourceAfter:f.raw},{}).ok,false);
});
for(const [name,mutate] of [
  ['sub-tolerance pad position',f=>f.after.components[0].pads[0].x+=.01],
  ['sub-tolerance component position',f=>f.after.components[0].x+=.01],
  ['adjacent quantization cell',f=>f.after.components[0].pads[0].x+=.1],
  ['pad width',f=>f.after.components[0].pads[0].w+=.01],
  ['pad source size',f=>f.raw.docs[1].recs[0].body.defaultPad.width+=.0001],
  ['source record removal',f=>f.raw.docs[1].recs.pop()],
  ['source header units',f=>f.raw.docs[0].meta.unit='mm'],
  ['source protected pose',f=>f.raw.docs[0].recs[2].body.x+=.0001],
  ['source target non-pose metadata',f=>f.raw.docs[0].recs[0].body.locked=true],
  ['source requested angle',f=>f.raw.docs[0].recs[0].body.angle+=.001],
  ['duplicate physical pad identity',f=>f.after.components[0].pads[1].nativeMechanical.fields.primitiveId='cp1'],
  ['wrong physical pad parent',f=>f.after.components[0].pads[0].nativeMechanical.fields.parentId='other'],
  ['wrong electrical pad identity',f=>f.after.components[0].pads[0].padNumber='1'],
  ['wrong electrical net',f=>f.after.components[0].pads[0].net='OTHER'],
  ['small hole offset mutation',f=>f.after.components[0].pads[0].nativeMechanical.fields.holeOffsetX+=.00001],
  ['hole metallization',f=>f.after.components[0].pads[0].nativeMechanical.fields.metallization=false],
  ['protected observed object',f=>f.after.components[1].x+=.001],
  ['stale binding',f=>f.binding.component.body.x+=.001],
  ['incomplete observation',f=>f.after.readIntegrity.complete=false],
])test('source-bound proof refuses '+name,()=>{const f=fixture();mutate(f);assert.equal(verify(f).ok,false);});
test('source binding refuses stale source pose and duplicate component identity before dispatch',()=>{
  const f=fixture(),raw=source();raw.docs[0].recs[0].body.angle=90;
  assert.throws(()=>createPlacementSourceBinding(raw,f.before,f.request),/姿态/);
  const duplicate=source();duplicate.docs[0].recs.push(clone(duplicate.docs[0].recs[0]));
  assert.throws(()=>createPlacementSourceBinding(duplicate,f.before,f.request),/身份/);
});

function materializationFixture({key='Designator',localId='ie77',priorIndex=-1,nextIndex=77,configure=()=>{}}={}){
  const f=fixture(),beforeRaw=source();
  for(const raw of [beforeRaw,f.raw]){
    Object.assign(raw.docs[0].recs[2].body,{footprintPrimitives:true,attrs:{Designator:'R_B',Footprint:'fp'}});
    raw.docs[0].recs.push({type:'ATTR',id:'other'+localId,body:{parentId:'other',key,
      value:key==='Designator'?'R_B':'fp',layerId:3,x:810,y:210,valueVisible:true,zIndex:priorIndex}});
    raw.docs[1].recs.push({type:'ATTR',id:localId,body:{parentId:'',key,layerId:3,zIndex:77}});
  }
  f.raw.docs[0].recs.at(-1).body.zIndex=nextIndex;
  configure(beforeRaw,f.raw);
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);
  return f;
}
test('source proof records exact embedded attribute index materialization including visible nested IDs',()=>{
  for(const key of ['Footprint','Designator'])for(const localId of ['e77','ie77']){
    const f=materializationFixture({key,localId}),result=verify(f);
    assert.equal(result.ok,true,result.message);
    assert.equal(result.diff.sourceProof.protectedSourceRecordsUnchanged,false);
    assert.deepEqual(result.diff.sourceProof.sourceSerializationChanges,[{
      key:JSON.stringify(['PCB','pcb','ATTR','other'+localId]),field:'zIndex',before:-1,after:77,
      parentKey:JSON.stringify(['PCB','pcb','COMPONENT','other']),
      footprintAttributeKey:JSON.stringify(['FOOTPRINT','fp','ATTR',localId]),
      scope:'unchanged-top-component-embedded-attribute-index-materialization'}]);
  }
});
test('embedded attribute materialization remains strict when its unchanged parent angle wraps',()=>{
  const f=materializationFixture();f.raw.docs[0].recs[2].body.angle=-360;
  const result=verify(f);assert.equal(result.ok,true,result.message);
  assert.equal(result.diff.sourceProof.sourceSerializationChanges.length,2);
  f.raw.docs[0].recs.at(-1).body.value='OTHER';assert.equal(verify(f).ok,false);
});

test('recovery proves the exact index of unchanged mirrored bottom attributes',()=>{
  for(const key of ['Footprint','Designator']){
    const f=materializationFixture({key,configure:(a,b)=>{
      for(const raw of [a,b]){
        raw.docs[0].recs[2].body.layerId=2;
        raw.docs[0].recs.at(-1).body.layerId=4;
      }
    }});
    const result=verify(f);assert.equal(result.ok,true,result.message);
    assert.equal(result.diff.sourceProof.sourceSerializationChanges[0].scope,'unchanged-bottom-component-embedded-attribute-index-materialization');
    assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw}),true);
    f.raw.docs[0].recs.at(-1).body.angle=180;
    assert.equal(verify(f).ok,false);
  }
});

function movedMaterializationFixture(key){
  const f=fixture({x:700,y:-1820,rotationDeg:270,layerId:1}),beforeRaw=source();
  for(const raw of [beforeRaw,f.raw]){
    const doc=raw.docs[0],parent=doc.recs[0];
    parent.body.footprintPrimitives=true;
    if(key==='Designator'){
      doc.recs[1].id='cattr';
      Object.assign(doc.recs[1].body,{layerId:3,valueVisible:true,locked:false,zIndex:-1});
    }
    else doc.recs.push({type:'ATTR',id:'cfootprint',body:{parentId:'c',key,value:'fp',layerId:3,x:null,y:null,zIndex:-1}});
    raw.docs[1].recs.push({type:'ATTR',id:key==='Designator'?'attr':'footprint',body:{parentId:'',key,layerId:3,zIndex:77}});
  }
  f.raw.docs[0].recs[0].body.angle=-90;
  f.raw.docs[0].recs.find(r=>r.type==='ATTR'&&r.body.key===key).body.zIndex=77;
  f.binding=createPlacementSourceBinding(beforeRaw,f.before,f.request);
  return {...f,beforeRaw};
}
test('source proof and recovery accept only the moved top component inheriting its unchanged local index',()=>{
  for(const key of ['Footprint','Designator']){
    const f=movedMaterializationFixture(key),result=verify(f);
    assert.equal(result.ok,true,result.message);
    assert.equal(result.diff.sourceProof.protectedSourceRecordsUnchanged,false);
    assert.deepEqual(result.diff.sourceProof.sourceSerializationChanges.map(x=>[x.field,x.before,x.after,x.scope]),
      [['zIndex',-1,77,'moved-top-component-embedded-attribute-index-materialization']]);
    assert.equal(unaffectedObjectsMatch(f.before,f.after,f.request,{placementSourceBinding:f.binding,placementSourceAfter:f.raw}),true);
  }
});
for(const [name,change] of [
  ['different template index',(a,b)=>{b.zIndex=78;}],
  ['altered local attribute',(a,b,parent,local)=>{local.zIndex=78;b.zIndex=78;}],
  ['changed text position',(a,b)=>{b.x+=.01;}],
  ['changed positionless field',(a,b,parent)=>{parent.locked=true;}],
  ['changed visibility',(a,b)=>{b.valueVisible=false;}],
  ['custom text transaction',(a,b,parent,local,f)=>{
    f.request.parameters.designator={attributeId:'cattr',expectedAttributeSha256:attributeSha256({id:'cattr',body:a}),x:b.x,y:b.y,unit:'mil'};
    f.binding=createPlacementSourceBinding(f.beforeRaw,f.before,f.request);
  }],
])test('moved attribute materialization rejects '+name,()=>{
  const f=movedMaterializationFixture('Designator'),old=f.beforeRaw.docs[0].recs[1].body;
  change(old,f.raw.docs[0].recs[1].body,f.raw.docs[0].recs[0].body,f.raw.docs[1].recs.at(-1).body,f);
  assert.equal(verify(f).ok,false);
});
for(const [name,options] of [
  ['wrong inherited index',{nextIndex:78}],
  ['fractional inherited index',{nextIndex:77.5}],
  ['zero inherited index',{nextIndex:0,configure:(a,b)=>{for(const raw of [a,b])raw.docs[1].recs.at(-1).body.zIndex=0;}}],
  ['explicit instance index',{priorIndex:5}],
  ['reverse materialization',{priorIndex:77,nextIndex:-1}],
  ['other attribute key',{key:'Value'}],
  ['wrong local ID',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[1].recs.at(-1).id='e78';}}],
  ['wrong local key',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[1].recs.at(-1).body.key='Footprint';}}],
  ['unbound footprint',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs[2].body.attrs.Footprint='missing';}}],
  ['unexpanded footprint',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs[2].body.footprintPrimitives=false;}}],
  ['bottom component with a top instance attribute',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs[2].body.layerId=2;}}],
  ['other attribute layer',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs.at(-1).body.layerId=4;}}],
  ['changed parent',{configure:(a,b)=>{b.docs[0].recs[2].body.x+=.001;}}],
  ['changed embedded index',{configure:(a,b)=>{b.docs[1].recs.at(-1).body.zIndex=78;}}],
  ['changed embedded metadata',{configure:(a,b)=>{b.docs[1].recs.at(-1).body.locked=true;}}],
  ['changed attribute position',{configure:(a,b)=>{b.docs[0].recs.at(-1).body.x+=.001;}}],
  ['changed attribute visibility',{configure:(a,b)=>{b.docs[0].recs.at(-1).body.valueVisible=false;}}],
  ['attribute value outside parent identity',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs.at(-1).body.value='OTHER';}}],
  ['non-root embedded attribute',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[1].recs.at(-1).body.parentId='group';}}],
  ['ambiguous embedded key',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[1].recs.push({...clone(raw.docs[1].recs.at(-1)),id:'another'});}}],
  ['ambiguous instance key',{configure:(a,b)=>{for(const raw of [a,b])raw.docs[0].recs.push({...clone(raw.docs[0].recs.at(-1)),id:'otherduplicate'});}}],
])test('materialization proof rejects '+name,()=>assert.equal(verify(materializationFixture(options)).ok,false));
