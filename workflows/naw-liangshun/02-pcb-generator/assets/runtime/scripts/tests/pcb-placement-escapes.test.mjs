import test from 'node:test';
import assert from 'node:assert/strict';
import { planLayout, predictPlacementGeometry, verifyLayout } from '../../workflow/lib/layout-only.mjs';
import { planPlacementEscapes, placementPreservesEscapes } from '../pcb-placement-escapes.mjs';
import { planPowerEscapes } from '../pcb-power-escape.mjs';
import { copperViaFits } from '../p2-pcbmaze.mjs';

const pad=(ref,num,net,x,y,layer=1,extra={})=>({k:ref+':'+num,ref,num:String(num),net,x,y,rx:x,ry:y,layer,through:false,hw:18,hh:4,ang:0,shape:'RECT',...extra});
function fixture(){
  const names=['IC1','TAP','C1'],components=names.map(ref=>({ref,part:'test',x:0,y:0}));
  const pads=Array.from({length:6},(_,i)=>pad('IC1',i+1,'N'+(i+1),300,250+20*i));
  pads.push(...Array.from({length:6},(_,i)=>pad('TAP',i+1,'N'+(i+1),50,50+i*50,1,{through:true,hw:10,hh:10})));
  pads.push(pad('C1',1,'N1',260,260,2,{hw:10,hh:10}),pad('C1',2,'N2',340,260,2,{hw:10,hh:10}));
  const circuit={components,nets:Array.from({length:6},(_,i)=>({name:'N'+(i+1),pins:['IC1.'+(i+1),'TAP.'+(i+1),...(i<2?['C1.'+(i+1)]:[])]})),
    pcb:{layers:4,outline:[0,0,'L',600,0,600,600,0,600,0,0],connectors:[],lockedRefs:['IC1','TAP'],positions:{IC1:[300,300],TAP:[50,50]},componentGapMil:20,placementGridMil:20}};
  const data={pads,lines:[],vias:[],pours:[],docs:[{docType:'PCB',recs:names.map(ref=>({type:'COMPONENT',body:{x:ref==='IC1'?300:ref==='TAP'?50:300,y:ref==='IC1'?300:ref==='TAP'?50:260,angle:0,layerId:ref==='C1'?2:1,attrs:{Designator:ref}}}))}]};
  return {data,circuit};
}
test('已锁定密集器件也预留跨层过孔；底层无源件不得堵住顶层出口，锁定点保留',()=>{
  const {data,circuit}=fixture(),before=JSON.stringify(data);
  // Reproduce an explicitly obstructing preference, rather than relying on
  // the old bug which treated every C designator as IC decoupling.
  circuit.pcb.positions.C1=[300,260];
  const reservation=planPlacementEscapes(data,circuit,{includeRefs:['IC1','TAP']});
  assert.equal(reservation.ok,true);assert.ok(reservation.vias.length>0);
  const old=planLayout(data,circuit,{reserveEscapes:false}),next=planLayout(data,circuit);
  const oldGeom=predictPlacementGeometry(data,old.positions),newGeom=predictPlacementGeometry(data,next.positions);
  assert.equal(placementPreservesEscapes(oldGeom.pads.filter(p=>p.ref==='C1'),reservation),false);
  assert.equal(placementPreservesEscapes(newGeom.pads.filter(p=>p.ref==='C1'),reservation),true);
  assert.deepEqual([next.positions.IC1.x,next.positions.IC1.y],[300,300]);
  assert.deepEqual([next.positions.TAP.x,next.positions.TAP.y],[50,50]);
  assert.equal(next.positions.C1.layer,2);assert.ok(next.routingReservations.blockedCandidates.C1>0);
  assert.equal(verifyLayout(newGeom,circuit).ok,true);assert.equal(JSON.stringify(data),before);
  assert.equal(reservation.report.status,'RESERVATIONS_ONLY_NOT_ROUTED');assert.equal(newGeom.lines.length,0);
});
test('预测旋转与显式底面镜像同时更新精确盘心、多边形及层；缺省保留装配面',()=>{
  const {data}=fixture();data.pads[0]={...data.pads[0],shape:'POLYGON',polygonPoints:[[298,248],[302,248],[302,252],[298,252]]};
  const p=predictPlacementGeometry(data,{IC1:{x:400,y:400,rotation:90,layer:1}}).pads[0];
  assert.ok(Math.abs(p.x-450)<1e-8);assert.ok(Math.abs(p.y-400)<1e-8);assert.equal(p.rx,p.x);assert.equal(p.ry,p.y);
  assert.ok(Math.abs(p.polygonPoints[0][0]-452)<1e-8);assert.ok(Math.abs(p.polygonPoints[0][1]-398)<1e-8);
  const bottom=predictPlacementGeometry(data,{IC1:{x:400,y:400,rotation:90,layer:2}}).pads[0];
  assert.ok(Math.abs(bottom.x-350)<1e-8);assert.ok(Math.abs(bottom.y-400)<1e-8);assert.equal(bottom.layer,2);
  assert.ok(Math.abs(bottom.polygonPoints[0][0]-348)<1e-8);assert.ok(Math.abs(bottom.polygonPoints[0][1]-398)<1e-8);
  assert.equal(predictPlacementGeometry(data,{IC1:{x:400,y:400,rotation:90}}).pads[0].layer,1);
});
test('电源短出口与过孔联合选点，避让另一面的异网焊盘并遵守原批准长度',()=>{
  const pads=[pad('IC1',1,'SUPPLY',100,100,1,{hw:35,hh:6.25}),pad('IC1',2,'A',100,120,1,{hw:35,hh:6.25}),pad('IC1',3,'A',100,80,1,{hw:35,hh:6.25}),pad('J',1,'SUPPLY',290,100,1,{hw:18,hh:18}),
    pad('BLOCK',1,'OTHER',179,100,2,{hw:5,hh:5})];
  const args={pads,nets:[{name:'SUPPLY',pins:['IC1:1','J:1']}],netWidths:{SUPPLY:20},neckExceptions:{SUPPLY:[{pad:'IC1.1',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,reason:'test'}]},bounds:{minX:0,minY:0,maxX:360,maxY:220},outlineSegs:[],copperLayers:4};
  const r=planPowerEscapes(args);assert.equal(r.vias.length,1);assert.ok(r.escapes[0].lengthMil<=80);
  assert.notDeepEqual(r.escapes[0].exit,[179,100]);
  assert.equal(copperViaFits(r.vias[0],{...args,lines:r.lines,vias:[]}),true);
});
