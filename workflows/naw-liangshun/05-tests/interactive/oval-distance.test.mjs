import test from 'node:test';
import assert from 'node:assert/strict';
import {padSegmentDistance} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import {segmentPadDistance} from '../../02-pcb-generator/assets/runtime/scripts/p2-pcbmaze.mjs';
import {buildRules,checkSegment} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
for(const rotationDeg of [0,90,135,270])test('oval capsule distance agrees with native evaluator at '+rotationDeg,()=>{
 const p={x:330,y:480,w:16,h:70,rotationDeg,shape:'OVAL'};
 const rotate=(x,y)=>{const a=rotationDeg*Math.PI/180;return [p.x+x*Math.cos(a)-y*Math.sin(a),p.y+x*Math.sin(a)+y*Math.cos(a)];};
 for(const [x,y] of [[0,0],[0,35],[8,35],[12,30],[23,48]]){const a=rotate(x,y),b=rotate(x+45,y-10),s={x1:a[0],y1:a[1],x2:b[0],y2:b[1]};
  assert.ok(Math.abs(padSegmentDistance(p,s)-Math.max(0,segmentPadDistance(s,{...p,hw:8,hh:35,ang:rotationDeg})))<1e-9);}
 const a=rotate(8,35);assert.ok(padSegmentDistance(p,{x1:a[0],y1:a[1],x2:a[0],y2:a[1]})>3);
});
test('oval cap corner is clear while a true copper intrusion is rejected',()=>{
 const p={padNumber:'7',net:'FOREIGN',x:300,y:300,w:20,h:80,hw:10,hh:40,shape:'OVAL',rotationDeg:0,layerId:1};
 const board={copperLayers:2,components:[{ref:'Z71',pads:[p]},{ref:'J92',pads:[{...p,padNumber:'1',net:'DATA',x:500}]}],
  outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000}},lines:[],vias:[],pours:[]};
 const rules=buildRules({pcb:{clearanceMil:2,signalWidthMil:4,edgeClearanceMil:5,gndByPour:false}});
 const probe=y=>checkSegment(board,{net:'DATA',layerId:1,widthMil:4,x1:310,y1:y,x2:350,y2:y},rules,{anchor:'none'}).checks.find(c=>c.rule==='PAD_CLEARANCE');
 assert.equal(probe(340).status,'PASS');assert.equal(probe(330).status,'FAIL');
 const poly={...p,polygonPoints:[[290,260],[310,260],[310,340],[290,340]]};
 assert.equal(padSegmentDistance(poly,{x1:310,y1:340,x2:350,y2:340}),0);
});
