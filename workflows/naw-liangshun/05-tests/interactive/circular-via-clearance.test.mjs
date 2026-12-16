import test from 'node:test';
import assert from 'node:assert/strict';
import {circlePadDistance,circlePolygonDistance,padPolygon} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import {buildRules,checkVia} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
const pad={x:400,y:400,w:18,h:18,hw:9,hh:9,shape:'ELLIPSE',rotationDeg:0,net:'OTHER',padNumber:'1',layerId:1};
test('circular via-to-pad clearance excludes empty square corners',()=>{
 const x=420,y=420,r=10;
 assert.ok(Math.abs(circlePadDistance(x,y,r,pad)-(Math.hypot(20,20)-19))<1e-10);
 assert.ok(circlePadDistance(x,y,r,pad)>6);
 assert.ok(circlePolygonDistance(x,y,r,padPolygon(pad))<6);
});
test('circular via clearance still rejects copper intrusion and preserves other shapes',()=>{
 assert.equal(circlePadDistance(400,400,10,pad),0);
 assert.equal(circlePadDistance(420,400,10,pad),1);
 const square={...pad,shape:'RECT'};
 assert.equal(circlePadDistance(420,420,10,square),circlePolygonDistance(420,420,10,padPolygon(square)));
 const explicit={...pad,polygonPoints:[[391,391],[409,391],[409,409],[391,409]]};
 assert.equal(circlePadDistance(420,420,10,explicit),circlePolygonDistance(420,420,10,explicit.polygonPoints));
 const oval={...pad,h:35};
 assert.equal(circlePadDistance(420,420,10,oval),circlePolygonDistance(420,420,10,padPolygon(oval)));
 assert.equal(circlePadDistance(420,420,10,{}),0);
});
test('the via guard accepts true circular gaps but still checks opposite-face copper',()=>{
 const board={copperLayers:4,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  components:[{ref:'Z1',pads:[pad]},{ref:'Z2',pads:[{...pad,net:'SIGNAL',x:700}]}],lines:[],vias:[],pours:[]};
 const via={net:'SIGNAL',x:420,y:420,diameterMil:20,holeMil:12},rules=buildRules({pcb:{clearanceMil:6,signalWidthMil:8}});
 const check=b=>checkVia(b,via,rules).checks.find(c=>c.rule==='VIA_CLEARANCE');
 assert.equal(check(board).status,'PASS');
 assert.equal(check({...board,components:[...board.components,{ref:'Z3',pads:[{...pad,x:420,y:420,layerId:2}]}]}).status,'FAIL');
});
