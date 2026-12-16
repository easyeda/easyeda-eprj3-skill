import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {nativePlacementView,bindPlacementProjectRules,verifyPlacementNativeApplication,verifyPreparedInitialization} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {buildRules,checkPlacement} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {buildInitialization,verifyInitialization} from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import {outlineGeometrySha256} from '../../02-pcb-generator/assets/runtime/workflow/lib/edge-mount-allowances.mjs';
import {footprintGeometrySha256} from '../../02-pcb-generator/assets/runtime/workflow/lib/native-mechanical-geometry.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-edge-mount-interactive-'));
const evidence=path.join(dir,'basis.txt');fs.writeFileSync(evidence,'Synthetic isolated body geometry for regression.');
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
const sha=crypto.createHash('sha256').update(fs.readFileSync(evidence)).digest('hex');
function fixture(){
  const outline=[0,0,'L',300,0,300,300,200,300,200,120,100,120,100,300,0,300,0,0];
  const fp={docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[-60,60].map((x,i)=>({type:'PAD',id:'pad-'+i,body:{num:String(i+1),centerX:x,centerY:20,padAngle:0,layerId:1,defaultPad:{padType:'RECT',width:8,height:8},hole:null}}))};
  const raw={pads:[90,210].map((x,i)=>({ref:'EDGE_A',k:'EDGE_A:'+i,num:String(i+1),x,y:140,hw:4,hh:4,ang:0,layer:1,shape:'RECT',net:''})),lines:[],vias:[],pours:[],
    docs:[{docType:'PCB',recs:[{type:'COMPONENT',id:'a',body:{x:150,y:120,angle:0,layerId:1,attrs:{Designator:'EDGE_A',Footprint:'fp'}}},{type:'POLY',id:'outline',body:{layerId:11,path:outline}}]},fp]};
  const board={components:[{componentId:'a',ref:'EDGE_A',x:150,y:120,rotationDeg:0,layerId:1,pads:raw.pads.map(p=>({padNumber:p.num,net:'',x:p.x,y:p.y,w:8,h:8,hw:4,hh:4,layerId:1,rotationDeg:0}))}],
    outline:{path:outline,count:1,closed:true},lines:[],vias:[],pours:[],copperLayers:2,readIntegrity:{complete:true},nativeStackup:{source:'PCB_Layer.getStackup',totalThickness:.8,unit:'mm'}};
  const circuit={components:[{ref:'EDGE_A',part:'test'}],nets:[],pcb:{outline,layoutOnly:true,edgeClearanceMil:4,componentGapMil:10,holeToEdgeClearanceMil:3,edgeMountAllowances:[{
    id:'body-only',ref:'EDGE_A',scope:'body-only',expectedFootprint:{uuid:'fp',geometrySha256:footprintGeometrySha256(fp)},expectedOutlineSha256:outlineGeometrySha256(outline),
    expectedPose:{xMil:150,yMil:120,rotationDeg:0,layerId:1},bodyGeometry:{coordinateSpace:'footprint-local-mil',polygon:[[-70,-40],[70,-40],[70,70],[-70,70]],evidence:{path:evidence,sha256:sha,locator:'synthetic drawing'}},
    allowedOutsideMaterial:{coordinateSpace:'board-mil',polygon:[[100,120],[200,120],[200,300],[100,300]]},requiredBoardThicknessMil:.8/.0254,reason:'Synthetic isolated mechanical test',
  }]}};
  return {raw,board,circuit};
}
test('incremental guard uses native evidence and the same strict body-only rule',()=>{
  const f=fixture(),view=nativePlacementView(f.board,f.raw,f.circuit),rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,f.board);
  const result=checkPlacement(view,view.components[0],{x:150,y:120},rules);
  assert.equal(result.ok,true,JSON.stringify(result.checks));
  const boundary=result.checks.find(c=>c.rule==='BOARD_EDGE');
  assert.equal(boundary.edgeMount.ok,true);assert.ok(boundary.insetMil<0);
  assert.equal(checkPlacement(view,view.components[0],{x:151,y:120},rules).ok,false);
  delete view.components[0].nativeMechanicalGeometry;
  assert.equal(checkPlacement(view,view.components[0],{x:150,y:120},rules).ok,false);
});

test('initialization and native readback retain the named mechanical constraints',()=>{
  const f=fixture(),setup=buildInitialization(f.circuit,{refs:['EDGE_A']}),view=nativePlacementView(f.board,f.raw,f.circuit);
  assert.equal(verifyInitialization(view,setup).ok,true);
  assert.equal(verifyInitialization(f.board,setup).ok,false);
  delete f.board.nativeStackup;
  const changed=nativePlacementView(f.board,f.raw,f.circuit),result=verifyInitialization(changed,setup);
  assert.equal(result.ok,false);
  assert.equal(result.checks.find(c=>c.rule==='BOARD_THICKNESS:EDGE_A').status,'NOT_VERIFIED');
});

test('prepare binds the saved native file before checking a recessed body and stackup',()=>{
  const f=fixture(),setup=buildInitialization(f.circuit,{refs:['EDGE_A']}),file=path.join(dir,'prepare.epcb2');
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|\n';
  const source=f.raw.docs.map((doc,i)=>row('DOCHEAD','doc',{docType:doc.docType,uuid:doc.meta?.uuid??'pcb'})
    +(i===0?[1,2].map(layerId=>row('LAYER','layer-'+layerId,{layerId,layerType:layerId===1?'TOP':'BOTTOM',use:true})).join(''):'')
    +doc.recs.map(rec=>row(rec.type,rec.id,rec.body)).join('')).join('');
  fs.writeFileSync(file,source);
  for(const pad of f.board.components[0].pads)pad.through=false;
  const verify=board=>verifyPreparedInitialization(board,{file,circuit:f.circuit,setup});
  const result=verify(f.board);
  assert.equal(result.ok,true,JSON.stringify(result));assert.match(result.nativeSha256,/^[a-f0-9]{64}$/);
  assert.equal(result.checks.find(c=>c.rule==='BODY_ALLOWANCE:EDGE_A').status,'PASS');
  assert.equal(verify({...f.board,nativeStackup:undefined}).ok,false);
  const changed=structuredClone(f.board);changed.components[0].pads[0].x++;
  assert.throws(()=>verify(changed),/读回不一致/);
  const nextDocument=source.indexOf(row('DOCHEAD','doc',{docType:'FOOTPRINT',uuid:'fp'}));
  assert.ok(nextDocument>0);
  fs.writeFileSync(file,source.slice(0,nextDocument)+row('LINE','unobserved',{layerId:1,netName:'SIGNAL',startX:10,startY:10,endX:20,endY:10,width:4})+source.slice(nextDocument));
  assert.throws(()=>verify(f.board),/读回不一致/);
});

test('single-component native writeback measures body allowance against API stackup',()=>{
  const f=fixture(),raw={...f.raw,ok:true,invalid:[],solidFills:[]};
  const request={action:'move_component',target:{ref:'EDGE_A'},parameters:{x:150,y:120,rotationDeg:0,layerId:1}};
  const check=board=>verifyPlacementNativeApplication(raw,raw,f.circuit,request,{beforeBoard:f.board,afterBoard:board});
  assert.equal(check(f.board).status,'PASS');
  assert.equal(check({...f.board,nativeStackup:{...f.board.nativeStackup,totalThickness:1.6}}).status,'FAIL');
  assert.equal(check({...f.board,nativeStackup:undefined}).status,'FAIL');
});

function mockEda({holeGetter=true,stackup=true,padLayer=12,defaultHole=false}={}){
  const pin={padNumber:'0',net:'',x:10,y:20,layer:12,rotation:90,pad:['RECT',30,12],
    hole:{holeType:'SLOT',width:20,height:6,custom:'preserved'},padOffsetX:1.25,padOffsetY:-.5,relativeAngle:90,plated:true};
  pin.layer=padLayer;
  for(const [key,value] of Object.entries({PrimitiveId:'pad-id',ParentComponentPrimitiveId:'comp',Hole:pin.hole,HoleOffsetX:1.25,HoleOffsetY:-.5,HoleRotation:90,Metallization:true,SpecialPad:[]}))pin['getState_'+key]=()=>value;
  if(defaultHole){delete pin.hole;pin.getState_Hole=()=>['ROUND',2.7402,2.7402];pin.through=true;}
  if(!holeGetter)delete pin.getState_HoleRotation;
  const component={getState_PrimitiveId:()=> 'comp',getState_Designator:()=> 'EDGE_A',getState_X:()=>0,getState_Y:()=>0,getState_Rotation:()=>0,getState_Layer:()=>1};
  const layer={getTheNumberOfCopperLayers:async()=>2};
  if(stackup)layer.getStackup=async()=>({layers:[],totalThickness:.8,unit:'mm'});
  return {dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>{}},pcb_Layer:layer,
    pcb_PrimitiveComponent:{getAll:async()=>[component],getAllPinsByPrimitiveId:async()=>[pin]},pcb_PrimitivePolyline:{getAll:async()=>[]},
    pcb_PrimitiveLine:{getAll:async()=>[]},pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitivePour:{getAll:async()=>[]},pcb_PrimitiveFill:{getAll:async()=>[]},pcb_Net:{getAllNetsName:async()=>[]}};
}
async function observe(eda){
  const source=fs.readFileSync(new URL('../../02-pcb-generator/assets/runtime/interactive/code/agent-observe.js',import.meta.url),'utf8');
  const run=Object.getPrototypeOf(async function(){}).constructor;
  return new run('__CLI__','eda',source)({args:{}},eda);
}
test('executed observer preserves hole shape, offsets, angle, plating and measured stackup',async()=>{
  const result=await observe(mockEda());assert.equal(result.ok,true,JSON.stringify(result));
  const p=result.components[0].pads[0];
  assert.deepEqual(p.hole,{holeType:'SLOT',width:20,height:6,custom:'preserved'});
  assert.equal(p.through,true);
  assert.equal(p.nativeMechanical.fields.holeRotation,90);
  assert.equal(p.nativeMechanical.fields.holeOffsetX,1.25);
  assert.equal(p.nativeMechanical.fields.holeOffsetY,-.5);
  assert.equal(p.nativeMechanical.fields.metallization,true);
  assert.deepEqual(p.nativeMechanical.failures,{});
  assert.equal(p.nativeMechanicalRaw.relativeAngle,90);assert.equal(p.nativeMechanicalRaw.plated,true);
  assert.deepEqual(result.nativeStackup,{source:'PCB_Layer.getStackup',totalThickness:.8,unit:'mm',layers:[]});
});

for(const padLayer of [1,2,15,16])test('observer does not promote surface layer '+padLayer+' using a default drill or through hint',async()=>{
  const result=await observe(mockEda({padLayer,defaultHole:true}));
  assert.equal(result.ok,true,JSON.stringify(result));
  const p=result.components[0].pads[0];
  assert.equal(p.layerId,padLayer);assert.equal(p.through,false);assert.equal(p.hole,null);
  assert.deepEqual(p.nativeMechanical.fields.hole,['ROUND',2.7402,2.7402]);
});

test('observer retains explicit raw mechanical fields without converting a surface pad to multilayer',async()=>{
  const result=await observe(mockEda({padLayer:1})),p=result.components[0].pads[0];
  assert.equal(p.through,false);assert.equal(p.hole,null);
  assert.deepEqual(p.nativeMechanicalRaw.hole,{holeType:'SLOT',width:20,height:6,custom:'preserved'});
  assert.deepEqual(p.nativeMechanical.fields.hole,p.nativeMechanicalRaw.hole);
});

test('observer marks unavailable hole orientation and stackup without fabricated defaults',async()=>{
  const result=await observe(mockEda({holeGetter:false,stackup:false}));
  assert.equal(result.ok,true);
  const p=result.components[0].pads[0];
  assert.equal(p.nativeMechanical.fields.holeRotation,undefined);
  assert.equal(p.nativeMechanical.failures.holeRotation,'GETTER_UNAVAILABLE');
  assert.equal(result.nativeStackup,undefined);assert.ok(result.nativeStackupError);
});
