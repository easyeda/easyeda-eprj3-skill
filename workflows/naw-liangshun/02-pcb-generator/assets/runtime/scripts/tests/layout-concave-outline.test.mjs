import test from 'node:test';
import assert from 'node:assert/strict';
import {planLayout,verifyLayout,predictPlacementGeometry} from '../../workflow/lib/layout-only.mjs';

const outline=[0,0,'L',1000,0,1000,1000,600,1000,600,400,400,400,400,1000,0,1000,0,0];
function fixture({halfWidth=35,halfHeight=20}={}){
  const refs=['ANCHOR','PART'];
  const circuit={components:refs.map(ref=>({ref,part:'part'})),nets:[],pcb:{outline,positions:{ANCHOR:[100,100],PART:[500,700]},lockedRefs:['ANCHOR'],connectors:[],edgeClearanceMil:12,componentGapMil:20,placementGridMil:40}};
  const data={pads:refs.map(ref=>({ref,k:ref+':1',num:'1',x:0,y:0,hw:halfWidth,hh:halfHeight,ang:0,layer:1,shape:'RECT'})),lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:refs.map(ref=>({type:'COMPONENT',body:{x:0,y:0,angle:0,layerId:1,attrs:{Designator:ref}}}))}]};
  return {data,circuit};
}

test('layout uses bounding box to search while rejecting a preferred point in the notch',()=>{
  const {data,circuit}=fixture(),before=JSON.stringify(data);
  const planned=planLayout(data,circuit,{reserveEscapes:false});
  assert.equal(planned.audit.ok,true);
  assert.notDeepEqual([planned.positions.PART.x,planned.positions.PART.y],[500,700]);
  assert.deepEqual([planned.positions.ANCHOR.x,planned.positions.ANCHOR.y],[100,100]);
  assert.equal(verifyLayout(predictPlacementGeometry(data,planned.positions),circuit).ok,true);
  assert.equal(JSON.stringify(data),before);
});

test('fixed anchor crossing an edge notch is refused without relocation',()=>{
  const {data,circuit}=fixture();circuit.pcb.positions.ANCHOR=[500,700];
  assert.throws(()=>planLayout(data,circuit,{reserveEscapes:false}),/锚点越界/);
  assert.deepEqual(circuit.pcb.positions.ANCHOR,[500,700]);
});

test('final layout audit rejects an envelope whose corners lie on both notch arms',()=>{
  const {data,circuit}=fixture({halfWidth:200,halfHeight:100});
  circuit.pcb.lockedRefs=[];
  const actual=predictPlacementGeometry(data,{ANCHOR:{x:250,y:150},PART:{x:500,y:700}});
  const result=verifyLayout(actual,circuit);
  assert.equal(result.ok,false);assert.deepEqual(result.outside,['PART']);
});

test('slanted simple board edges are supported but curved, open and self-intersecting paths fail',()=>{
  const {data,circuit}=fixture();circuit.pcb.outline=[0,0,'L',1000,0,800,1000,0,1000,0,0];
  assert.equal(planLayout(data,circuit,{reserveEscapes:false}).audit.ok,true);
  for(const path of [[0,0,'L',1000,0,1000,1000,0,1000],[0,0,'L',1000,1000,0,1000,1000,0,0,0],[0,0,'ARC',90,1000,0,1000,1000,0,1000,0,0]]){
    circuit.pcb.outline=path;
    assert.throws(()=>planLayout(data,circuit,{reserveEscapes:false}),/简单直线多边形/);
    assert.throws(()=>verifyLayout(data,circuit),/简单直线多边形/);
  }
});

test('ordinary connectors receive no implicit permission to span a notch',()=>{
  const {data,circuit}=fixture({halfWidth:200,halfHeight:100});
  circuit.pcb.positions.ANCHOR=[250,150];
  circuit.pcb.connectorOrientation='position-only';
  circuit.pcb.connectors=[{ref:'PART',edge:'bottom',rotation:0}];
  assert.throws(()=>planLayout(data,circuit,{reserveEscapes:false}),/未找到位置|越界/);
});
