import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeFootprintVias,bindFootprintVias,nativeStandaloneVias} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-vias.mjs';
import {placementImpact} from '../../02-pcb-generator/assets/runtime/interactive/impact.mjs';
import {nativePlacementNodes} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';

function fixture({angle=0,layerId=1}={}){
  const component={type:'COMPONENT',id:'c',body:{x:100,y:200,angle,layerId,footprintPrimitives:true,attrs:{Designator:'U1',Footprint:'fp'}}};
  const via={type:'VIA',id:'v',body:{centerX:30,centerY:60,viaDiameter:23.622,holeDiameter:11.812,viaType:'NORMAL',locked:false,netName:''}};
  const net={type:'PAD_NET',id:JSON.stringify(['PAD_NET','c','v','v']),body:{padNet:'G'}};
  const raw={docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[component,net]},{docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[
    {type:'CANVAS',body:{originX:10,originY:20}},via]}]};
  const a=angle*Math.PI/180,x=20,y=layerId===2?-40:40;
  const board={components:[{componentId:'c',ref:'U1',x:100,y:200,rotationDeg:angle,layerId,pads:[{net:'G',x:100,y:200,hw:100,hh:100}]}],
    lines:[],vias:[{id:'cv',net:'G',x:100+x*Math.cos(a)-y*Math.sin(a),y:200+x*Math.sin(a)+y*Math.cos(a),diameterMil:23.6,holeMil:11.8,viaType:0,locked:false}]};
  return {raw,board};
}

test('native footprint VIA ownership binds origin, mirror, rotation, net override and API quantization',()=>{
  for(const angle of [0,90,37,180])for(const layerId of [1,2]){
    const {raw,board}=fixture({angle,layerId}),bound=bindFootprintVias(raw,board);
    assert.equal(bound.items.length,1);assert.equal(bound.vias[0].footprintVia.componentId,'c');
    assert.equal(bound.vias[0].footprintVia.localY,40);
    const layout={...raw,pads:[{ref:'U1',rx:100,ry:200,hw:5,hh:5,ang:0,through:false,layer:1}],footprintVias:bound.items,vias:bound.items};
    assert.equal(nativeStandaloneVias(layout).length,0);
    const node=nativePlacementNodes(layout,{pcb:{},components:[{ref:'U1'}]})[0];
    assert.equal(node.through,true);assert.ok(node.geometry.points.length>4);
    const predicted=predictPlacementGeometry(layout,{U1:{x:700,y:500,rotation:90,layer:2}});
    assert.equal(nativeStandaloneVias(predicted).length,0);assert.ok(Math.abs(predicted.vias[0].x-740)<1e-9);
  }
});

for(const [name,change] of [
  ['API ID',f=>f.board.vias[0].id='c-v'],['API net',f=>f.board.vias[0].net='OTHER'],
  ['API coordinate',f=>f.board.vias[0].x+=.001],['API diameter',f=>f.board.vias[0].diameterMil=23.7],
  ['API hole',f=>f.board.vias[0].holeMil=11.9],['via type',f=>f.board.vias[0].viaType=1],
  ['lock state',f=>f.board.vias[0].locked=true],['unserved parent net',f=>f.board.components[0].pads[0].net='OTHER'],
  ['unbound parent',f=>f.raw.docs[0].recs[0].body.footprintPrimitives=false],
  ['duplicate override',f=>f.raw.docs[0].recs.push(structuredClone(f.raw.docs[0].recs[1]))],
  ['main document ID collision',f=>f.raw.docs[0].recs.push({type:'VIA',id:'cv',body:{}})],
  ['ambiguous footprint',f=>f.raw.docs.push(structuredClone(f.raw.docs[1]))],
])test('footprint VIA proof refuses '+name,()=>{const f=fixture();change(f);assert.throws(()=>bindFootprintVias(f.raw,f.board));});

test('only proven own footprint vias bypass attached-route veto; standalone same-net and foreign children still block',()=>{
  const f=fixture();f.board.vias=bindFootprintVias(f.raw,f.board).vias;
  const target=f.board.components[0];
  assert.equal(placementImpact(f.board,target).canMoveDirectly,true);
  f.board.vias.push({...f.board.vias[0],id:'standalone',footprintVia:undefined});
  assert.deepEqual(placementImpact(f.board,target).attachedViaIds,['standalone']);
  f.board.vias.at(-1).footprintVia={...f.board.vias[0].footprintVia,componentId:'other'};
  assert.equal(placementImpact(f.board,target).canMoveDirectly,false);
});

test('missing footprint source cannot turn unknown via into an owned child',()=>{
  const f=fixture();f.raw.docs[1].recs=f.raw.docs[1].recs.filter(r=>r.type!=='VIA');
  assert.equal(nativeFootprintVias(f.raw).length,0);
  const bound=bindFootprintVias(f.raw,f.board);assert.equal(bound.vias[0].footprintVia,undefined);
  assert.equal(placementImpact({...f.board,vias:bound.vias},f.board.components[0]).canMoveDirectly,false);
});

test('complete observer inventory accepts only source standalone and proven footprint vias',()=>{
  const f=fixture(),bind=()=>bindFootprintVias(f.raw,f.board,{requireCompleteInventory:true});
  assert.equal(bind().items.length,1);
  f.board.vias.push({id:'route',net:'SIG',x:500,y:500,diameterMil:19.7,holeMil:12});
  assert.throws(bind,/inventory differs/);
  f.raw.docs[0].recs.push({type:'VIA',id:'route',body:{}});
  assert.equal(bind().vias.length,2);
  f.raw.docs[0].recs.push({type:'VIA',id:'missing',body:{}});
  assert.throws(bind,/inventory differs/);
  f.raw.docs[0].recs.pop();f.raw.docs[0].recs.push({type:'VIA',id:'route',body:{}});
  assert.throws(bind,/Ambiguous source via inventory/);
});

test('complete observer inventory refuses an unproven footprint API via',()=>{
  const f=fixture();f.raw.docs[1].recs=f.raw.docs[1].recs.filter(r=>r.type!=='VIA');
  assert.throws(()=>bindFootprintVias(f.raw,f.board,{requireCompleteInventory:true}),/inventory differs/);
});
