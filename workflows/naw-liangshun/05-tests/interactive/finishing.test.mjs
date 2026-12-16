import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { geometryHash, physicalHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { nativeMatchesBoard, verifyFinish, selectNativeFile, finishClearanceOptions, readNativeLayoutFile, readNativeBoardFile } from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import { teardropClearanceContext, teardropClearanceFits } from '../../02-pcb-generator/assets/runtime/scripts/pcb-teardrop-geometry.mjs';
import { buildRules } from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
const polygon=[100,100,'L',120,104,120,96,100,100];
const before=()=>({components:[],lines:[],vias:[],pours:[],solidFills:[]});
const fill=()=>({id:'f1',net:'S',layerId:1,polygon:[polygon],fillMode:0,widthMil:.2,locked:false});
const plan={planHash:'h',tears:[{net:'S',layer:1,path:polygon}]};
test('layout reader preserves an outside-anchor concave pad but strict copper reading rejects its anchor',()=>{
  const base=path.resolve('runtime/unit-layout-pad-reader');fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'test-')),file=path.join(dir,'board.epcb2');
  const outline=[0,0,'L',300,0,300,300,0,300,0,0],points=[[-20,-20],[20,-20],[20,0],[0,0],[0,20],[-20,20]];
  const row=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|\n';
  const head=row('DOCHEAD','pcb',{docType:'PCB',uuid:'pcb'});
  const main=[1,2].map(layerId=>row('LAYER','l'+layerId,{layerId,layerType:layerId===1?'TOP':'BOTTOM',use:true})).join('')
    +row('POLY','outline',{layerId:11,path:outline})
    +row('COMPONENT','c',{x:100,y:100,angle:0,layerId:1,attrs:{Designator:'U',Footprint:'fp'}});
  const fp=row('DOCHEAD','fp',{docType:'FOOTPRINT',uuid:'fp'})
    +row('PAD','p',{num:'1',centerX:1000,centerY:1000,padAngle:0,layerId:1,defaultPad:{padType:'POLYGON',path:[-20,-20,'L',...points.slice(1).flat(),-20,-20]},hole:null});
  // The native component pad center remains independently bound even when outside a concave shape.
  const board={copperLayers:2,components:[{componentId:'c',ref:'U',pads:[{padNumber:'1',net:'',x:1100,y:1100,through:false,layerId:1,polygonPoints:points.map(([x,y])=>[x+100,y+100])}]}],
    outline:{path:outline},lines:[],vias:[],pours:[],solidFills:[]};
  try{
    fs.writeFileSync(file,head+main+fp);
    assert.throws(()=>readNativeBoardFile(file,board),/焊盘中心不在实际多边形铜内/);
    const result=readNativeLayoutFile(file,board);
    assert.equal(result.raw.pads[0].layoutEnvelopeOnly,true);
    const stale=structuredClone(board);stale.components[0].pads[0].polygonPoints[0][0]+=.001;
    assert.throws(()=>readNativeLayoutFile(file,stale),/读回不一致/);
    for(const field of ['lines','vias','pours','solidFills']){
      const routed=structuredClone(board);routed[field]=[{}];
      assert.throws(()=>readNativeLayoutFile(file,routed),/焊盘中心不在实际多边形铜内/,field);
    }
    fs.writeFileSync(file,head+main+row('LINE','unexpected',{layerId:1,netName:'S',startX:10,startY:10,endX:20,endY:10,width:4})+fp);
    assert.throws(()=>readNativeLayoutFile(file,board),/读回不一致/);
  }finally{assert.ok(path.resolve(dir).startsWith(base+path.sep));fs.rmSync(dir,{recursive:true,force:true});}
});
test('both geometry fingerprints include actual FILL geometry even when counts are unchanged',()=>{
  const a={...before(),solidFills:[fill()]},b=structuredClone(a);b.solidFills[0].polygon[0][0]++;
  assert.notEqual(geometryHash(a),geometryHash(b));assert.notEqual(physicalHash(a),physicalHash(b));
  assert.equal(physicalHash(before()),physicalHash({...before(),solidFills:undefined}));
});
test('cold fingerprints tolerate native 0.0001mil serialization without hiding copper or identity edits',()=>{
  const a={...before(),vias:[{id:'v',x:331.405000328,y:100,diameterMil:24,holeMil:12}]},b=structuredClone(a);
  b.vias[0].x=331.405;
  assert.notEqual(physicalHash(a),physicalHash(b));assert.equal(physicalHash(a,{nativePrecision:true}),physicalHash(b,{nativePrecision:true}));
  b.vias[0].x+=.0002;assert.notEqual(physicalHash(a,{nativePrecision:true}),physicalHash(b,{nativePrecision:true}));
  b.vias[0].x=a.vias[0].x;b.vias[0].id='other';assert.notEqual(physicalHash(a,{nativePrecision:true}),physicalHash(b,{nativePrecision:true}));
});
test('finish rejects wrong net/layer/shape/style, extra FILL and unrelated edits',()=>{
  const b=before(),a={...b,solidFills:[fill()]};assert.equal(verifyFinish(b,a,plan).ok,true);
  for(const patch of [{net:'OTHER'},{layerId:2},{fillMode:1},{widthMil:1},{widthMil:.21},{polygon:[[0,0,'L',1,1,2,2,0,0]]}]) {
    assert.equal(verifyFinish(b,{...a,solidFills:[{...fill(),...patch}]},plan).ok,false);
  }
  assert.equal(verifyFinish(b,{...a,solidFills:[fill(),{...fill(),id:'extra'}]},plan).ok,false);
  assert.equal(verifyFinish(b,{...a,vias:[{id:'unrelated'}]},plan).ok,false);
});
test('finish requires preserved POUR configuration and positive rebuilt copper',()=>{
  const b={...before(),pours:[{id:'p',net:'RETURN',polygon:[polygon],fillCount:1}]};
  const a={...b,solidFills:[fill()],pours:[{...b.pours[0],fillCount:2}]};
  assert.equal(verifyFinish(b,a,plan).ok,true);
  a.pours[0].fillCount=0;assert.equal(verifyFinish(b,a,plan).ok,false);
  a.pours[0].fillCount=1;a.pours[0].net='S';assert.equal(verifyFinish(b,a,plan).ok,false);
});
test('finish preserves prior ground bridge FILLs and reports only uniquely added teardrops',()=>{
  const bridge={id:'ground-bridge',net:'RETURN',layerId:1,polygon:[200,200,'L',300,200,300,208,200,208,200,200],fillMode:0,widthMil:.2};
  const b={...before(),solidFills:[bridge]},p={...plan,preservedFills:structuredClone(b.solidFills)},a={...b,solidFills:[bridge,fill()]};
  const proof=verifyFinish(b,a,p);assert.equal(proof.ok,true);assert.deepEqual(proof.diff.createdFillIds,['f1']);
  assert.equal(verifyFinish(b,a,plan).ok,false,'existing ground FILLs must be part of the bound plan');
  for(const change of [x=>x.solidFills.shift(),x=>x.solidFills[0].polygon[0]++,x=>x.solidFills[0].id='other',
    x=>x.solidFills[0].net='OTHER',x=>x.solidFills.push({...x.solidFills[1]}),x=>x.solidFills[1].id='']){
    const modified=structuredClone(a);change(modified);assert.equal(verifyFinish(b,modified,p).ok,false);
  }
  const duplicate={...p,tears:[...p.tears,...p.tears]};
  assert.equal(verifyFinish(b,{...a,solidFills:[...a.solidFills,{...fill(),id:'unrelated',net:'OTHER'}]},duplicate).ok,false);
});
test('native binding rejects missing copper, stale identity and incomplete API readback',()=>{
  const b={...before(),copperLayers:2},raw={ok:true,copperLayers:[1,2],invalid:[],unsupportedCopper:[],pads:[],lines:[],vias:[],pours:[],solidFills:[]};
  assert.equal(nativeMatchesBoard(raw,b),true);
  assert.equal(nativeMatchesBoard({...raw,lines:[{id:'old'}]},b),false);
  assert.equal(nativeMatchesBoard(raw,{...b,readIntegrity:{complete:false}}),false);
  assert.equal(nativeMatchesBoard({...raw,unsupportedCopper:[{}]},b),false);
  assert.equal(nativeMatchesBoard({...raw,copperLayers:[1,2,15,16]},b),false);
});
test('native binding rejects the observed 12.1 source versus 12.2 API drill disagreement',()=>{
  const b={...before(),copperLayers:2,vias:[{id:'via',net:'RETURN',x:100,y:200,diameterMil:24,holeMil:12.1}]};
  const raw={ok:true,copperLayers:[1,2],invalid:[],unsupportedCopper:[],pads:[],lines:[],pours:[],solidFills:[],
    vias:[{id:'via',net:'RETURN',x:100,y:200,diameter:24,holeDiameter:12.1}]};
  assert.equal(nativeMatchesBoard(raw,b),true);
  assert.equal(nativeMatchesBoard(raw,{...b,vias:[{...b.vias[0],holeMil:12.2}]}),false);
  assert.equal(nativeMatchesBoard(raw,{...b,vias:[{...b.vias[0],id:'foreign'}]}),false);
});
test('project teardrop spacing can strengthen the shared physical floor',()=>{
  const ps=[{x:0,y:10},{x:20,y:2.5},{x:20,y:-2.5},{x:0,y:-10}];
  const data={pads:[],vias:[],lines:[{net:'OTHER',layer:1,w:5,x1:15,y1:14,x2:40,y2:14}]};
  assert.equal(teardropClearanceFits(ps,{net:'S',layer:1},teardropClearanceContext(data)),true);
  assert.equal(teardropClearanceFits(ps,{net:'S',layer:1},teardropClearanceContext(data,{minimumClearanceMil:12})),false);
});

test('finishing shares the route edge default without declaring a placement margin or borrowing pour inset',()=>{
  const constraints={pcb:{clearanceMil:6,groundPour:{insetMil:80},connectors:[{ref:'PORT',edge:'left'}],
    positions:{PORT:[40,250]},rotations:{PORT:0},componentLayers:{PORT:1},positionSources:{PORT:'user_preferred'}}};
  const before=structuredClone(constraints),rules=buildRules(constraints),options=finishClearanceOptions(constraints);
  assert.equal(options.edgeClearanceMil,rules.edgeClearanceMil+.1001);
  assert.equal(options.edgeClearanceMil,12.1001);
  assert.equal(options.minimumClearanceMil,6.1001);
  assert.equal(options.sources.edgeClearanceMil,'default-conservative');
  assert.match(options.note,/not manufacturing evidence/);
  assert.equal(buildRules(constraints).preferredConnectorPolicy.edgeClearanceDeclared,false);
  assert.deepEqual(constraints,before);
});

test('finishing preserves strict explicit values and refuses malformed declarations in every verification mode',()=>{
  const options=finishClearanceOptions({pcb:{clearanceMil:9,edgeClearanceMil:24}});
  assert.equal(options.minimumClearanceMil,9.1001);assert.equal(options.edgeClearanceMil,24.1001);
  assert.equal(options.sources.edgeClearanceMil,'project-constraints');
  for(const key of ['clearanceMil','edgeClearanceMil'])for(const value of [null,0,-1,NaN,Infinity,'12',{}]){
    const constraints={pcb:{clearanceMil:6,edgeClearanceMil:12,[key]:value}};
    assert.throws(()=>finishClearanceOptions(constraints),undefined,key+':'+String(value));
    assert.throws(()=>finishClearanceOptions(constraints,{requireExplicitClearance:false}),undefined,key+':'+String(value));
  }
});

test('legacy quality verification can retain an undeclared copper floor while write planning still requires clearance',()=>{
  assert.throws(()=>finishClearanceOptions({pcb:{}}),/净空/);
  const options=finishClearanceOptions({pcb:{}},{requireExplicitClearance:false});
  assert.equal(Object.hasOwn(options,'minimumClearanceMil'),false);
  assert.equal(options.sources.minimumClearanceMil,'shared-rule-floor');
  assert.equal(options.edgeClearanceMil,12.1001);
});

test('actual teardrop boundary checks retain FILL compensation and stricter project edge distances',()=>{
  const data={pads:[],vias:[],lines:[],outline:[0,0,'L',200,0,200,200,0,200,0,0]};
  const polygonAt=x=>[{x,y:50},{x:x+20,y:55},{x:x+20,y:45}],tear={net:'S',layer:1};
  const normal=teardropClearanceContext(data,finishClearanceOptions({pcb:{clearanceMil:6}}));
  assert.equal(teardropClearanceFits(polygonAt(12.05),tear,normal),false);
  assert.equal(teardropClearanceFits(polygonAt(12.2),tear,normal),true);
  const strict=teardropClearanceContext(data,finishClearanceOptions({pcb:{clearanceMil:6,edgeClearanceMil:20}}));
  assert.equal(teardropClearanceFits(polygonAt(12.2),tear,strict),false);
  assert.equal(teardropClearanceFits(polygonAt(20.2),tear,strict),true);
});
test('native binding proves full API polygon vertices instead of a guessed pad size or coarse center',()=>{
  const raw={ok:true,copperLayers:[1,2],invalid:[],unsupportedCopper:[],lines:[],vias:[],pours:[],solidFills:[],
    pads:[{ref:'U',num:'1',net:'S',rx:100,ry:200,hw:10,hh:20,ang:0,shape:'RECT',layer:1,through:false}]};
  const board={...before(),copperLayers:2,components:[{ref:'U',pads:[{padNumber:'1',net:'S',x:100.0504,y:200,
    rotationDeg:180,layerId:1,through:false,w:20,h:40,polygonPoints:[[90,180],[90,220],[110,220],[110,180]]}]}]};
  assert.equal(nativeMatchesBoard(raw,board),true);
  board.components[0].pads[0].polygonPoints[0][0]+=.001;assert.equal(nativeMatchesBoard(raw,board),false);
});
test('native file selection follows active document UUID and retains deleted history',()=>{
  const base=path.resolve('runtime/unit-native-selection');fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,'test-'));
  const text=(uuid,deleted=false)=>JSON.stringify({type:'DOCHEAD',ticket:1})+'||'+JSON.stringify({docType:'PCB',uuid})+'|\n'
    +(deleted?JSON.stringify({type:'DELETE_DOC',ticket:2,id:'DELETE_DOC'})+'||'+JSON.stringify({isDelete:true})+'|\n':'');
  try {
    fs.writeFileSync(path.join(dir,'historical.epcb2'),text('old',true));fs.writeFileSync(path.join(dir,'active.epcb2'),text('live'));
    assert.equal(selectNativeFile(dir,'live'),path.join(dir,'active.epcb2'));
    assert.throws(()=>selectNativeFile(dir,'old'),/已删除/);
    fs.writeFileSync(path.join(dir,'duplicate.epcb2'),text('live'));assert.throws(()=>selectNativeFile(dir,'live'),/唯一/);
  }finally{assert.ok(path.resolve(dir).startsWith(base+path.sep));fs.rmSync(dir,{recursive:true,force:true});}
});
