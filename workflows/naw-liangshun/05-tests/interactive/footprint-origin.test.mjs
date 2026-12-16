import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {nativeFootprintOrigin,footprintLocalPoint} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-origin.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {nativeFootprintBoundaries} from '../../02-pcb-generator/assets/runtime/scripts/pcb-footprint-boundary.mjs';
import {nativePlacementNodes,geometryBox} from '../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs';
import {nativeMechanicalGeometry,nativePadHoleGeometry,transformMechanicalShape,footprintGeometrySha256} from '../../02-pcb-generator/assets/runtime/workflow/lib/native-mechanical-geometry.mjs';
import {outlineGeometrySha256} from '../../02-pcb-generator/assets/runtime/workflow/lib/edge-mount-allowances.mjs';
import {inferMatingDirection,resolveConnectorOrientations} from '../../02-pcb-generator/assets/runtime/workflow/lib/connector-orientation.mjs';
import {manufacturingModel} from '../../02-pcb-generator/assets/runtime/interactive/manufacturing-files.mjs';
import {nativeMatchesBoard} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-footprint-origin-'));
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
const close=(actual,expected)=>{assert.equal(actual.length,expected.length);actual.forEach((n,i)=>assert.ok(Math.abs(n-expected[i])<1e-8,JSON.stringify({actual,expected})));};
// Explicit cardinal transforms keep expected geometry independent of the production helpers.
const world=([x,y],layer,rotation)=>{if(layer===2)y=-y;return rotation===90?[500-y,600+x]:rotation===270?[500+y,600-x]:[500+x,600+y];};
function fixture({layer=1,rotation=0}={}){
  const pad=(num,centerX,centerY,defaultPad,extra={})=>({type:'PAD',id:'p'+num,body:{num,centerX,centerY,layerId:1,padAngle:0,hole:null,netName:'N'+num,defaultPad,...extra}});
  const body={x:500,y:600,angle:rotation,layerId:layer,attrs:{Designator:'PART',Footprint:'fp'}};
  const footprint={docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[
    {type:'META',id:'meta',body:{title:'ORIGIN_TEST'}},
    {type:'CANVAS',id:'canvas',body:{originX:100,originY:-40,unit:'mm'}},
    pad('1',110,-20,{padType:'RECT',width:8,height:6}),
    pad('2',130,-20,{padType:'POLYGON',path:[120,-25,'L',140,-25,140,-15,120,-15,120,-25]}),
    pad('3',100,-40,{padType:'POLYGON',path:[98,-42,'L',104,-42,100,-36,98,-42]}),
    pad('4',90,-30,{padType:'OVAL',width:70,height:30},{layerId:12,padOffsetX:3,padOffsetY:2,relativeAngle:90,plated:true,hole:{holeType:'SLOT',width:60,height:20}}),
    {type:'POLY',id:'silk',body:{layerId:3,width:0,path:[20,-120,'L',180,-120,180,40,20,40,20,-120]}},
    {type:'POLY',id:'edge',body:{layerId:11,path:[110,-20,'L',130,-20]}}
  ]};
  const docs=[{docType:'PCB',meta:{uuid:'pcb'},recs:[
    {type:'COMPONENT',id:'comp',body},
    ...[1,2].map(layerId=>({type:'LAYER',id:'l'+layerId,body:{layerId,layerType:layerId===1?'TOP':'BOTTOM',use:true}})),
    {type:'POLY',id:'outline',body:{layerId:11,path:[0,0,'L',1000,0,1000,1000,0,1000,0,0]}}
  ]},footprint];
  const file=path.join(dir,'pose-'+layer+'-'+rotation+'.epcb2');
  fs.writeFileSync(file,docs.flatMap(d=>[row('DOCHEAD','doc',{docType:d.docType,...d.meta}),...d.recs.map(r=>row(r.type,r.id,r.body))]).join('\n'));
  return {raw:nativePcbGeometry(file),body,footprint};
}
function observedBoard(raw){
  const pads=raw.pads.map(p=>({padNumber:p.num,net:p.net,x:p.rx,y:p.ry,w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,rotationDeg:p.ang,
    layerId:p.layer,through:p.through,...(p.polygonPoints?{polygonPoints:p.polygonPoints}:{})}));
  const b=raw.docs[0].recs.find(r=>r.type==='COMPONENT').body;
  return {components:[{componentId:'comp',ref:'PART',x:b.x,y:b.y,rotationDeg:b.angle,layerId:b.layerId,pads}],
    copperLayers:2,lines:[],vias:[],pours:[],solidFills:[],outline:{path:raw.docs[0].recs.find(r=>r.type==='POLY').body.path}};
}

test('footprint origin stays in mil despite display unit; missing origin is compatible and invalid/ambiguous origins reject',()=>{
  assert.deepEqual(nativeFootprintOrigin({recs:[]}),[0,0]);
  assert.deepEqual(nativeFootprintOrigin({recs:[{type:'CANVAS',body:{originX:137.7857,originY:-55,unit:'mm'}}]}),[137.7857,-55]);
  assert.deepEqual(footprintLocalPoint([147.7857,-35],[137.7857,-55]),[10,20]);
  for(const recs of [[{type:'CANVAS',body:{originX:0}}],[{type:'CANVAS',body:{originX:NaN,originY:0}}],
    [{type:'CANVAS',body:{originX:'1',originY:0}}],[{type:'CANVAS',body:{originX:0,originY:0}},{type:'CANVAS',body:{originX:0,originY:0}}]])
    assert.throws(()=>nativeFootprintOrigin({recs}),/origin|ambiguous/);
  for(const p of [[NaN,0],[0],null])assert.throws(()=>footprintLocalPoint(p,[0,0]));
});

for(const layer of [1,2])for(const rotation of [0,90,270]){
  test('nonzero origin transforms pads, envelopes, boundaries and holes: layer '+layer+', rotation '+rotation,()=>{
    const {raw,body}=fixture({layer,rotation});
    const expectedCenters=[[10,20],[30,20],[0,0],[-10,10]];
    raw.pads.forEach((p,i)=>close([p.rx,p.ry],world(expectedCenters[i],layer,rotation)));
    const triangle=[[-2,-2],[4,-2],[0,4]].map(p=>world(p,layer,rotation));
    raw.pads[2].polygonPoints.forEach((p,i)=>close(p,triangle[i]));
    assert.equal(raw.pads[0].layer,layer);assert.equal(raw.pads[3].through,true);
    const [node]=nativePlacementNodes(raw,{pcb:{}});
    assert.deepEqual(geometryBox(node.geometry,{x:body.x,y:body.y,rotation,layer}),{x0:420,x1:580,y0:520,y1:680});
    const bounds=nativeFootprintBoundaries(raw);assert.equal(bounds.ok,true,bounds.reason);
    const segment=bounds.items[0].segments[0];
    close([segment.x1,segment.y1],world([10,20],layer,rotation));
    close([segment.x2,segment.y2],world([30,20],layer,rotation));
    const component=raw.docs[0].recs.find(r=>r.type==='COMPONENT'),mechanical=nativeMechanicalGeometry(raw,component);
    close(mechanical.pads[0].points[0],[6,17]);
    close(mechanical.pads[2].points[0],[-2,-2]);
    const hole=transformMechanicalShape(mechanical.holes[0],{x:500,y:600,rotation,layer});
    close(hole.start,world([-7,-8],layer,rotation));close(hole.end,world([-7,32],layer,rotation));
    const board=observedBoard(raw);assert.equal(nativeMatchesBoard(raw,board),true);
    board.components[0].pads[0].x+=.1;assert.equal(nativeMatchesBoard(raw,board),false,'existing tolerance must still reject a shifted API pad');
  });
}

test('manufacturing slot center and endpoints subtract nonzero canvas origin before bottom rotation',()=>{
  const {raw}=fixture({layer:2,rotation:90}),model=manufacturingModel(raw,observedBoard(raw));
  assert.equal(model.holes.length,1);const [hole]=model.holes,mm=.0254;
  assert.equal(hole.shape,'slot');assert.equal(hole.sourceId,'compp4');
  close([hole.x,hole.y],[512*mm,593*mm]);
  close([hole.x1,hole.y1],[492*mm,593*mm]);close([hole.x2,hole.y2],[532*mm,593*mm]);
  close([hole.width,hole.length],[20*mm,60*mm]);
});

test('round source drills retain offsets in the same origin-normalized local frame',()=>{
  const local=nativePadHoleGeometry({centerX:110,centerY:-20,padAngle:0,padOffsetX:3,padOffsetY:2,plated:false,
    hole:{holeType:'ROUND',width:12,height:12}},{id:'round',origin:[100,-40]});
  assert.equal(local.kind,'circle');assert.equal(local.radiusMil,6);assert.equal(local.plated,false);close(local.center,[13,22]);
  close(transformMechanicalShape(local,{x:500,y:600,rotation:90,layer:2}).center,[522,613]);
});

test('declared body geometry is already relative to component origin and is never offset a second time',()=>{
  const {raw,footprint}=fixture(),outline=observedBoard(raw).outline.path;
  const body=[[-120,-100],[120,-100],[120,100],[-120,100]],pcb={holeToEdgeClearanceMil:3,edgeMountAllowances:[{
    id:'synthetic-body',ref:'PART',scope:'body-only',reason:'Independent component-local body regression',
    expectedFootprint:{uuid:'fp',geometrySha256:footprintGeometrySha256(footprint)},expectedOutlineSha256:outlineGeometrySha256(outline),
    expectedPose:{xMil:500,yMil:600,rotationDeg:0,layerId:1},
    bodyGeometry:{coordinateSpace:'footprint-local-mil',polygon:body,evidence:{path:import.meta.filename,sha256:'a'.repeat(64),locator:'synthetic unit fixture'}},
    allowedOutsideMaterial:{coordinateSpace:'board-mil',polygon:[[1000,400],[1100,400],[1100,800],[1000,800]]},requiredBoardThicknessMil:60
  }]};
  const [node]=nativePlacementNodes(raw,{pcb});
  assert.deepEqual(node.geometry.points.slice(-4),body);
  assert.deepEqual(geometryBox(node.geometry,{x:500,y:600,rotation:0,layer:1}),{x0:380,x1:620,y0:500,y1:700});
});

test('connector inference returns component-local centers and auto board edge uses the corrected center',()=>{
  const footprint={docType:'FOOTPRINT',meta:{uuid:'connector-fp'},recs:[
    {type:'CANVAS',body:{originX:100,originY:5000,unit:'mm'}},
    ...[90,100,110].map((x,i)=>({type:'PAD',body:{num:String(i+1),centerX:x,centerY:5000,layerId:1,defaultPad:{padType:'RECT',width:5,height:8}}})),
    {type:'POLY',body:{layerId:3,path:[70,4990,'L',130,4990,130,5070,70,5070,70,4990]}}
  ]};
  const evidence=inferMatingDirection(footprint);
  assert.deepEqual(evidence.localDirection,[0,1]);assert.deepEqual(evidence.bodyCenter,[0,30]);assert.deepEqual(evidence.terminalCenter,[0,0]);
  const data={docs:[{docType:'PCB',recs:[{type:'COMPONENT',body:{x:500,y:10,angle:0,layerId:1,attrs:{Designator:'PORT',Footprint:'connector-fp'}}}]},footprint]};
  const result=resolveConnectorOrientations(data,{pcb:{outline:[0,0,'L',1000,0,1000,1000,0,1000,0,0],connectors:[{ref:'PORT',edge:'auto'}]}});
  assert.equal(result.ok,true);assert.equal(result.connectors[0].edge,'top');assert.equal(result.connectors[0].rotation,180);assert.equal(result.aligned,false);
});
