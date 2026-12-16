import test from 'node:test';import assert from 'node:assert/strict';
import {repairJunctionEntries} from '../pcb-junction-entry.mjs';import {assessRoute} from '../pcb-route-repair.mjs';
test('擦过过孔的同网走线改为经真实孔心，固定外端、孔位和目标线宽，再验证全部必需项',()=>{
 const pads=[{k:'A:1',ref:'A',num:'1',net:'DATA',x:0,y:108.456,hw:10,hh:10,shape:'RECT',ang:0,layer:1,multi:true},
  {k:'B:1',ref:'B',num:'1',net:'DATA',x:100,y:100,hw:6,hh:6,shape:'RECT',ang:0,layer:2,multi:true},
  ...[40,170].map((x,i)=>({k:'OTHER'+i+':1',ref:'OTHER'+i,num:'1',net:'OTHER',x,y:122.071,hw:2,hh:2,shape:'RECT',ang:0,layer:1,multi:true}))];
 const args={pads,nets:['DATA','OTHER'].map(name=>({name,pins:pads.filter(p=>p.net===name).map(p=>p.k)})),netWidths:{DATA:8,OTHER:8},outlineSegs:[],copperLayers:2,bounds:{minX:-100,minY:-100,maxX:400,maxY:400}};
 const route={lines:[{net:'DATA',layer:1,x1:0,y1:108.456,x2:91.544,y2:108.456,w:8},
  {net:'DATA',layer:1,x1:91.544,y1:108.456,x2:100,y2:100,w:8},{net:'OTHER',layer:1,x1:40,y1:122.071,x2:170,y2:122.071,w:8}],vias:[{net:'DATA',x:100,y:100,diameter:24.02,holeDiameter:12.01}],report:{failed:[]}};
 const before=JSON.stringify(route),proof=assessRoute(args,route);assert.ok(proof.summary.teardropMissing>0);
 const r=repairJunctionEntries(args,route,proof,{evaluate:assessRoute});
 assert.ok(r.moves.length>0);assert.equal(r.assessment.ok,true,JSON.stringify(r.assessment));assert.deepEqual(r.route.vias,route.vias);
 assert.ok(r.route.lines.some(l=>l.x1===100&&l.y1===100||l.x2===100&&l.y2===100));assert.ok(r.route.lines.every(l=>l.w===8));assert.equal(JSON.stringify(route),before);
});
