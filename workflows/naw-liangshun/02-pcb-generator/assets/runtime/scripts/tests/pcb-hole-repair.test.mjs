import test from 'node:test';import assert from 'node:assert/strict';
import {repairHoleClearance} from '../pcb-hole-repair.mjs';import {assessRoute} from '../pcb-route-repair.mjs';
function fixture(){
 const pads=[[40,110],[160,30]].map(([x,y],i)=>({k:'P'+i+':1',ref:'P'+i,num:'1',net:'DATA',x,y,hw:10,hh:10,ang:0,shape:'RECT',layer:1,multi:true}));
 pads.push({k:'MOUNT:0',ref:'MOUNT',num:'0',net:'',x:100,y:100,hw:20,hh:20,shape:'ELLIPSE',ang:0,through:true,layer:12,hole:{width:40}});
 const args={pads,nets:[{name:'DATA',pins:['P0:1','P1:1']}],netWidths:{DATA:8},copperLayers:2,outlineSegs:[],bounds:{minX:-100,minY:-100,maxX:400,maxY:400}};
 const route={lines:[[40,110,80,70],[80,70,120,70],[120,70,160,30]].map(([x1,y1,x2,y2])=>({net:'DATA',layer:1,w:8,x1,y1,x2,y2})),vias:[],report:{failed:[]}};
 return{args,route};
}
test('只移动孔附近的非锚点折点，保持网络、端点、线宽和45度方向并完整复验',()=>{
 const {args,route}=fixture(),before=JSON.stringify(route),proof=assessRoute(args,route);
 assert.equal(proof.summary.clearance,1);
 const r=repairHoleClearance(args,route,proof,{evaluate:assessRoute});
 assert.equal(r.moves.length,1);assert.equal(r.assessment.ok,true,JSON.stringify(r.assessment));
 assert.deepEqual([r.route.lines[0].x1,r.route.lines[0].y1],[40,110]);assert.deepEqual([r.route.lines[2].x2,r.route.lines[2].y2],[160,30]);
 assert.ok(r.route.lines.every(l=>l.w===8));assert.equal(JSON.stringify(route),before);
});
test('孔附近存在真实过孔锚点时不移动该锚点，也不豁免净空',()=>{
 const {args,route}=fixture();route.vias.push({net:'DATA',x:80,y:70,diameter:24.02,holeDiameter:12.01});
 const r=repairHoleClearance(args,route,assessRoute(args,route),{evaluate:assessRoute});assert.equal(r.moves.length,0);assert.equal(r.assessment.ok,false);
});
