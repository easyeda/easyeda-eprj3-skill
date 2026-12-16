import test from 'node:test';import assert from 'node:assert/strict';
import {repairFanoutSeams} from '../pcb-fanout-seam.mjs';
import {assessRoute} from '../pcb-route-repair.mjs';
import {verifyFanoutLines} from '../pcb-outward-fanout.mjs';
function fixture(angle=0){
  const c=Math.cos(angle*Math.PI/180),s=Math.sin(angle*Math.PI/180),xy=(x,y)=>[300+x*c-y*s,300+x*s+y*c];
  const l=(x1,y1,x2,y2)=>{[x1,y1]=xy(x1,y1);[x2,y2]=xy(x2,y2);return {net:'BUS_DATA',layer:1,w:8,x1,y1,x2,y2};};
  const pad=(k,x,y)=>{[x,y]=xy(x,y);return {k,ref:k,num:'1',net:'BUS_DATA',x,y,rx:x,ry:y,layer:1,hw:10,hh:10,shape:'RECT',ang:angle,multi:true};};
  const stem=l(10.3,10,100.6,100.3),pads=[pad('CORE_A:7',10.3,10),pad('HEADER_B:3',120,10)];
  const args={pads,nets:[{name:'BUS_DATA',pins:pads.map(p=>p.k)}],netWidths:{BUS_DATA:8},gridMil:2,copperLayers:2,outlineSegs:[],groundNet:'RETURN',groundLayer:15,
    bounds:{minX:0,minY:0,maxX:600,maxY:600},
    fanoutPlan:{enabled:true,stems:[{pad:pads[0].k,net:'BUS_DATA',kind:'SIGNAL_STEM',layer:1,widthMil:8,exit:xy(100.6,100.3),parts:[stem]}],unplanned:[]}};
  const route={lines:[stem,l(100,100,120,80),l(120,80,120,10)],vias:[],report:{failed:[]}};
  return {args,route,stem,xy};
}
test('按任意位号和45度旋转移动网格折点，保留精确强制出口且不增碎桥',()=>{
  for(const angle of [0,45,90,135,180,225,270,315]){
    const {args,route,stem}=fixture(angle),before=JSON.stringify(route),proof=assessRoute(args,route);
    assert.ok(proof.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'));
    const r=repairFanoutSeams(args,route,proof,{evaluate:assessRoute});
    assert.equal(r.moves.length,1,JSON.stringify(r.assessment));assert.equal(r.moves[0].mode,'MOVE_GRID_BEND');
    assert.equal(r.assessment.ok,true,JSON.stringify(r.assessment));assert.equal(r.route.lines.length,3);
    assert.ok(r.route.lines.some(l=>JSON.stringify(l)===JSON.stringify(stem)));assert.equal(verifyFanoutLines(args.fanoutPlan,r.route.lines).ok,true);
    assert.equal(JSON.stringify(route),before);
  }
});
test('邻近异网铜和地通道预留阻止移动，不靠降低净空或移动强制线通过',()=>{
  const {args,route,xy}=fixture(),p=xy(119.9,80.6),barrier={net:'RETURN',layer:1,w:8,x1:p[0],y1:p[1],x2:p[0]+10,y2:p[1]};
  const r=repairFanoutSeams(args,route,assessRoute(args,route),{evaluate:assessRoute,reservedLines:[barrier]});
  assert.equal(r.moves.length,0);assert.equal(r.route,route);
});
test('保护网、差分组、截止和超过量化距离的缺口保留为失败',()=>{
  for(const variant of ['protected','differential','deadline','largeGap']){
    const {args,route}=fixture();if(variant==='protected')args.protectedNets=['BUS_DATA'];
    if(variant==='differential')args.dpPairs=[['BUS_DATA','PAIR']];
    if(variant==='largeGap'){route.lines[1].x1+=5;route.lines[1].y1+=5;}
    const r=repairFanoutSeams(args,route,assessRoute(args,route),{evaluate:assessRoute,deadlineMs:variant==='deadline'?Date.now()-1:Infinity});
    assert.equal(r.moves.length,0);assert.equal(r.route,route);
  }
  assert.throws(()=>repairFanoutSeams({},null,null),/independent/);
});
