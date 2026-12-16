import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInitialization, verifyInitialization } from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import { buildRules, checkPlacement } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import { boxInside, boxInset, evaluatePlacement } from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import { sameOutline } from '../../02-pcb-generator/assets/runtime/workflow/lib/project-constraints.mjs';
import { parseSimpleOutline, outlinePointInset } from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';

const notch=[0,0,'L',1000,0,1000,1000,600,1000,600,400,400,400,400,1000,0,1000,0,0];
const bbox={x0:0,y0:0,x1:1000,y1:1000};
const bridge={x0:300,y0:600,x1:700,y1:800};
const rectangle=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const invalidPaths=[
  [0,0,'L',1000,1000,0,1000,1000,0,0,0],
  [0,0,'L',1000,0,1000,1000,0,1000],
  [0,0,'ARC',90,1000,0,'L',1000,1000,0,1000,0,0],
  [rectangle,rectangle],
];

test('initialization retains a concave path and verifies its full native topology',()=>{
  const setup=buildInitialization({pcb:{outline:notch,positions:{}}});
  assert.deepEqual(setup.outline,notch);
  assert.equal(verifyInitialization({outline:{path:notch,count:1},components:[]},setup).ok,true);
  assert.equal(verifyInitialization({outline:{path:rectangle,bbox},components:[]},setup).ok,false);
  assert.equal(verifyInitialization({outline:{path:notch,count:2},components:[]},setup).ok,false);
});

test('initialization and outline equality reject unsupported or malformed geometry',()=>{
  for(const path of invalidPaths){
    assert.throws(()=>buildInitialization({outline:path}),/闭合简单直线/);
    assert.equal(sameOutline(path,path),false);
  }
  const points=parseSimpleOutline(notch).points,shifted=[...points.slice(3),...points.slice(0,3)];
  const reversed=[...shifted].reverse(),path=[...reversed[0],'L',...reversed.slice(1).flat(),...reversed[0]];
  assert.equal(sameOutline(notch,path),true);
});

test('four corners inside do not admit an envelope crossing a board notch',()=>{
  for(const [x,y]of [[300,600],[300,800],[700,600],[700,800]])assert.ok(outlinePointInset(notch,x,y)>0);
  assert.ok(boxInset(bridge,notch)<0);
  assert.equal(boxInside(notch,bridge),false);
  const geometry={source:'native-envelope',points:[[-200,-100],[200,-100],[200,100],[-200,100]],marginMil:0};
  const result=evaluatePlacement([],{ref:'PART',geometry},{x:500,y:700,rotation:0,layer:1},{path:notch,bbox},{edgeClearanceMil:0,componentGapMil:0});
  assert.equal(result.ok,false);assert.ok(result.insetMil<0);
});

test('placement uses actual notch clearance and keeps explicit rectangular compatibility',()=>{
  const nearBack={x0:450,y0:250,x1:550,y1:350};
  assert.equal(boxInset(nearBack,notch),50);
  assert.equal(boxInside(notch,nearBack,50),true);
  assert.equal(boxInside(notch,nearBack,50.0001),false);
  assert.equal(boxInside(bbox,bridge,100),true);
  assert.equal(boxInside({bbox},bridge,100),true);
  assert.equal(boxInside({bbox,id:'native-missing-path'},bridge,0),false);
  assert.equal(boxInside({...bbox,reader:'native'},bridge,0),false);
  assert.equal(boxInside({path:notch,bbox:{...bbox,x1:1001}},nearBack,0),false);
});

test('the interactive guard rejects crossing, invalid native paths and wrong native bounds',()=>{
  const target={ref:'PART',componentId:'component',x:500,y:200,layerId:1,rotationDeg:0,pads:[
    {padNumber:'1',net:'SIG',x:500,y:200,hw:200,hh:100,layerId:1},
  ]};
  const board={outline:{path:notch,bbox},components:[target],lines:[],vias:[],netNames:['SIG']};
  const rules=buildRules({edgeClearanceMil:0,componentGapMil:0});
  const rejected=checkPlacement(board,target,{x:500,y:700},rules);
  assert.equal(rejected.ok,false);assert.equal(rejected.checks.find(c=>c.rule==='BOARD_EDGE').status,'FAIL');
  assert.ok(rejected.insetMil<0);
  assert.equal(checkPlacement(board,target,{x:500,y:200},rules).ok,true);
  for(const outline of [{path:invalidPaths[0],bbox},{path:invalidPaths[2],bbox},{path:notch,bbox,count:2},{bbox,reader:'native'}]){
    const proof=checkPlacement({...board,outline},target,{x:500,y:200},rules);
    assert.equal(proof.ok,false);assert.equal(proof.checks.find(c=>c.rule==='BOARD_EDGE').status,'FAIL');
  }
});

test('rotation, bottom face and extra mechanical margin remain part of notch admission',()=>{
  const geometry={source:'native-envelope',points:[[-150,-30],[150,-30],[150,30],[-150,30]],marginMil:5};
  const target={ref:'ROTATED',geometry};
  const rules={edgeClearanceMil:10,componentGapMil:0};
  for(const layer of [1,2]){
    assert.equal(evaluatePlacement([],target,{x:200,y:700,rotation:90,layer},notch,rules).ok,true);
    assert.equal(evaluatePlacement([],target,{x:500,y:700,rotation:0,layer},notch,rules).ok,false);
  }
  const edgeBox={source:'native-envelope',points:[[-20,-20],[20,-20],[20,20],[-20,20]],marginMil:11};
  assert.equal(evaluatePlacement([],{ref:'MARGIN',geometry:edgeBox},{x:350,y:700,rotation:0,layer:1},notch,{...rules,edgeClearanceMil:20}).ok,false);
});
