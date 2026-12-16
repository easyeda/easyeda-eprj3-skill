import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {canonicalAngle,canonicalBoardAngles,geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {savedPlacementPrecisionProof} from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import {layoutDrcEvidence} from '../../02-pcb-generator/assets/runtime/workflow/lib/quality.mjs';
const board=()=>({copperLayers:4,outline:{bbox:{x0:0,y0:0,x1:2000,y1:2000}},components:[
  {componentId:'native-id',ref:'controller',x:700,y:900,rotationDeg:225,layerId:1,locked:false,
    pads:[{padNumber:'1',net:'S',x:710,y:920,rotationDeg:270,w:10,h:30}]}],lines:[],vias:[],pours:[],solidFills:[]});
test('角度归一化只改变表示：整圈、负角、浮点尾差及负零等价',()=>{
  for(const [a,b]of [[270,-90],[225,-135],[0,360],[0,-720],[270,-90.00000000000001]])assert.equal(canonicalAngle(a),canonicalAngle(b));
  assert.equal(Object.is(canonicalAngle(-0),-0),false);assert.equal(canonicalAngle(undefined),undefined);assert.ok(Number.isNaN(canonicalAngle(NaN)));
});
test('cold-open等价角度保持几何摘要、原生精度物理摘要和新布局指纹一致',()=>{
  const a=board(),b=board();b.components[0].rotationDeg=-135;b.components[0].pads[0].rotationDeg=-90.00000000000001;
  assert.equal(geometryHash(a),geometryHash(b));assert.equal(layoutFingerprint(a),layoutFingerprint(b));
  assert.equal(physicalHash(a,{nativePrecision:true,canonicalAngles:true}),physicalHash(b,{nativePrecision:true,canonicalAngles:true}));
  assert.notEqual(physicalHash(a),physicalHash(b),'旧收据的物理哈希语义保持原样');
});
test('归一化不改输入，不把真实旋转、移位、换面或焊盘网络变化当成等价',()=>{
  const a=board(),before=JSON.stringify(a);canonicalBoardAngles(a);assert.equal(JSON.stringify(a),before);
  for(const change of [b=>b.components[0].rotationDeg+=.01,b=>b.components[0].x+=.01,b=>b.components[0].layerId=2]){
    const b=board();change(b);assert.notEqual(geometryHash(a),geometryHash(b));assert.notEqual(layoutFingerprint(a),layoutFingerprint(b));
  }
  const b=board();b.components[0].pads[0].net='OTHER';assert.notEqual(layoutFingerprint(a),layoutFingerprint(b));
  assert.notEqual(physicalHash(a,{nativePrecision:true,canonicalAngles:true}),physicalHash(b,{nativePrecision:true,canonicalAngles:true}));
});
test('接近0/360的原生精度舍入不产生两个指纹；实际1度仍拒绝',()=>{
  const a=board(),b=board();a.components[0].rotationDeg=0;b.components[0].rotationDeg=-1e-10;
  assert.equal(geometryHash(a),geometryHash(b));assert.equal(layoutFingerprint(a),layoutFingerprint(b));
  assert.equal(physicalHash(a,{nativePrecision:true,canonicalAngles:true}),physicalHash(b,{nativePrecision:true,canonicalAngles:true}));
  b.components[0].rotationDeg=1;assert.notEqual(geometryHash(a),geometryHash(b));
});
test('native stackup fingerprints tolerate EDA thickness serialization while retaining physical changes',()=>{
  const exact=board(),readback=board();
  const layers=[
    {layerId:3,layerName:'Top Silkscreen',layerType:'TOP_SILK',kind:'other',material:null,thickness:0,permittivity:null,lossTangent:null,zIndex:1},
    {layerId:7,layerName:'Top Paste',layerType:'TOP_PASTE_MASK',kind:'other',material:null,thickness:0,permittivity:null,lossTangent:null,zIndex:2},
    {layerId:5,layerName:'Top Mask',layerType:'TOP_SOLDER_MASK',kind:'other',material:'',thickness:.3937007,permittivity:3.3,lossTangent:.02,zIndex:3},
    {layerId:1,layerName:'Top Copper',layerType:'TOP',kind:'copper',material:null,thickness:1.37895245,permittivity:null,lossTangent:null,zIndex:1000},
    {layerId:361,layerName:'Dielectric',layerType:'SUBSTRATE',kind:'dielectric',material:'FR4',thickness:59.4488057,permittivity:4.5,lossTangent:0,zIndex:1001},
    {layerId:2,layerName:'Bottom Copper',layerType:'BOTTOM',kind:'copper',material:null,thickness:1.37795245,permittivity:null,lossTangent:null,zIndex:9000},
    {layerId:6,layerName:'Bottom Mask',layerType:'BOT_SOLDER_MASK',kind:'other',material:'',thickness:.3937007,permittivity:3.3,lossTangent:.02,zIndex:10000},
    {layerId:8,layerName:'Bottom Paste',layerType:'BOT_PASTE_MASK',kind:'other',material:null,thickness:0,permittivity:null,lossTangent:null,zIndex:10001},
    {layerId:4,layerName:'Bottom Silkscreen',layerType:'BOT_SILK',kind:'other',material:null,thickness:0,permittivity:null,lossTangent:null,zIndex:10002},
  ];
  exact.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',totalThickness:62.99311199999999,layers};
  readback.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',totalThickness:62.994,layers:layers.map(layer=>({
    ...layer,thickness:Math.round(layer.thickness*1000)/1000,
    ...(['copper','dielectric'].includes(layer.kind)?{}:{permittivity:layer.permittivity??0,lossTangent:layer.lossTangent??0}),
  }))};
  assert.equal(geometryHash(exact),geometryHash(readback));
  assert.equal(layoutFingerprint(exact),layoutFingerprint(readback));
  assert.equal(physicalHash(exact),physicalHash(readback));
  assert.equal(physicalHash(exact,{nativePrecision:true}),physicalHash(readback,{nativePrecision:true}));
  for(const mutate of [
    b=>{b.nativeStackup.layers[4].thickness+=.001;b.nativeStackup.totalThickness+=.001;},
    b=>{b.nativeStackup.totalThickness+=1;},
    b=>{b.nativeStackup.layers[4].material='OTHER';},
    b=>{b.nativeStackup.layers[4].layerId=362;},
    b=>{b.nativeStackup.layers.reverse();},
  ]){
    const changed=structuredClone(readback);mutate(changed);
    assert.notEqual(geometryHash(readback),geometryHash(changed));
    assert.notEqual(layoutFingerprint(readback),layoutFingerprint(changed));
    assert.notEqual(physicalHash(readback),physicalHash(changed));
  }
});
test('几何旧哈希仍可复算作证据，不能因此把旧布局确认自动当成新确认',()=>{
  const a=board();a.components[0].rotationDeg=-135;
  assert.notEqual(geometryHash(a),geometryHash(a,{legacyAngles:true}));
  const positive=board();assert.equal(geometryHash(positive),geometryHash(positive,{legacyAngles:true}));
});
test('旧负角度哈希只在完整无铜平移及原生反向证明一致时可对账',()=>{
  const c=x=>({componentId:'part',ref:'part',x,y:100,rotationDeg:-90,layerId:1,locked:false,pads:[{padNumber:'1',net:'S',x,y:100,w:2,h:2,hw:1,hh:1,rotationDeg:-90,layerId:1,through:false}]});
  const before={copperLayers:2,components:[c(100)],lines:[],vias:[],pours:[],solidFills:[]},expected=structuredClone(before);expected.components[0].x=200;
  const actual={...structuredClone(before),components:[{...c(200),rotationDeg:270,pads:[{...c(200).pads[0],rotationDeg:270}]}]};
  const raw={ok:true,copperLayers:[1,2],invalid:[],unsupportedCopper:[],tears:[],lines:[],vias:[],pours:[],solidFills:[],pads:[{ref:'part',k:'part:1',num:'1',net:'S',x:200,y:100,rx:200,ry:100,hw:1,hh:1,ang:270,layer:1,through:false,shape:'RECT'}],docs:[{docType:'PCB',recs:[{id:'part',type:'COMPONENT',body:{x:200,y:100,angle:270,layerId:1,attrs:{Designator:'part'}}}]}]};
  const request={action:'move_component',target:{ref:'part'},parameters:{x:200,y:100}},old=geometryHash(expected,{legacyAngles:true});
  assert.equal(savedPlacementPrecisionProof(before,actual,request,raw,old),true);
  const changed=structuredClone(actual);changed.components[0].rotationDeg=271;assert.equal(savedPlacementPrecisionProof(before,changed,request,raw,old),false);
  assert.equal(savedPlacementPrecisionProof(before,{...actual,lines:[{id:'new'}]},request,raw,old),false);
});
const actualFile='runtime/evidence/automation-relayout-20261031/actual-board.json';
test('F407已保存revision22真实反例：新哈希匹配原登记值，无需重写state',{skip:!fs.existsSync(actualFile)},()=>{
  const actual=JSON.parse(fs.readFileSync(actualFile,'utf8')).board;
  const diagnosis=JSON.parse(fs.readFileSync('runtime/evidence/automation-relayout-20261031/diagnosis.json','utf8'));
  assert.equal(geometryHash(actual,{legacyAngles:true}),diagnosis.hashDiagnosis.actualHash);
  assert.equal(geometryHash(actual),diagnosis.hashDiagnosis.registeredHash);
  const changed=structuredClone(actual);changed.components[0].rotationDeg+=1;
  assert.notEqual(geometryHash(changed),diagnosis.hashDiagnosis.registeredHash);
});
test('F407真实原生DRC的explanation字段不把464条未连接重复统计为928条',{skip:!fs.existsSync(actualFile)},()=>{
 const actual=JSON.parse(fs.readFileSync(actualFile,'utf8')).board;
 const historical=JSON.parse(fs.readFileSync('runtime/evidence/automation-relayout-20261031/check-board.log','utf8').slice(fs.readFileSync('runtime/evidence/automation-relayout-20261031/check-board.log','utf8').indexOf('{')));
 // actual-board was captured without includeDrc. Use the preserved native DRC
 // rows from that check's bounded raw sample only when it contains the full tree.
 const drc=historical.drc.sample;
 assert.equal(Array.isArray(drc),true);assert.equal(historical.drc.total,464);
 assert.equal(layoutDrcEvidence({...actual,drc}).connectionErrors,464);
});
