import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyReworkTopology} from '../../02-pcb-generator/assets/runtime/interactive/attached-placement.mjs';
const wire=(x1,y1,x2,y2,extra={})=>({id:'w'+x1+':'+y1,net:'PORT_B',layerId:2,widthMil:8,x1,y1,x2,y2,...extra});
const pad=(ref,x,y=100)=>({ref,pads:[{padNumber:'3',net:'PORT_B',x,y,w:20,h:20,hw:10,hh:10,rotationDeg:90,shape:'RECT',through:false,layerId:2}]});
const board=(lines=[])=>({components:[pad('Z72',100),pad('J83',300),pad('T95',500)],lines,vias:[]});
test('rework preserves each old connected pad group and permits joining new pads',()=>{
 const before=board([wire(100,100,300,100)]),base=board(),added=[wire(100,100,300,100),wire(300,100,500,100)];
 assert.equal(verifyReworkTopology(before,base,added,['PORT_B']).ok,true);
 assert.equal(verifyReworkTopology(before,base,[wire(300,100,500,100)],['PORT_B']).ok,false);
});
test('floating and one-pad replacement copper fail even while other groups remain connected',()=>{
 const before=board([wire(100,100,300,100)]),base=board([wire(100,100,300,100)]);
 for(const added of [[wire(700,100,800,100)],[wire(500,100,550,100)],[wire(100,100,300,100,{layerId:1})]])
  assert.equal(verifyReworkTopology(before,base,added,['PORT_B']).ok,false);
});
test('preserves an existing single-pad via connection without authorizing new stubs',()=>{
 const via={id:'via-independent',net:'PORT_B',x:150,y:100,diameterMil:24,holeMil:12};
 const before={...board([wire(100,100,150,100)]),vias:[via]},base={...board(),vias:[via]};
 assert.equal(verifyReworkTopology(before,base,[wire(100,100,150,100)],['PORT_B']).ok,true);
 assert.equal(verifyReworkTopology(before,base,[wire(100,100,130,100)],['PORT_B']).ok,false);
 const disconnected={...board(),vias:[via]};
 assert.equal(verifyReworkTopology(disconnected,disconnected,[wire(100,100,150,100)],['PORT_B']).ok,false);
 assert.equal(verifyReworkTopology(before,base,[wire(100,100,150,100),wire(500,100,550,100)],['PORT_B']).ok,false);
});
