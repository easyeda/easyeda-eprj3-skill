import test from 'node:test';import assert from 'node:assert/strict';
import {recoverNeighbourCopper} from '../pcb-neighbour-recovery.mjs';import {assessRoute} from '../pcb-route-repair.mjs';
const pad=(k,net,x,y)=>({k,ref:k,num:'1',net,x,y,rx:x,ry:y,hw:10,hh:10,shape:'RECT',ang:0,layer:1,multi:true}),line=(net,x1,y1,x2,y2)=>({net,layer:1,w:8,x1,y1,x2,y2});
function fixture(){const pads=[pad('N_A','N',150,30),pad('N_B','N',150,190),pad('B_A','B',30,100),pad('B_B','B',80,100),pad('B_C','B',270,100)],a={pads,nets:[{name:'N',pins:['N_A','N_B']},{name:'B',pins:['B_A','B_B','B_C']}],netWidths:{N:8,B:8},copperLayers:2,groundNet:'G',outlineSegs:[],bounds:{minX:0,minY:0,maxX:300,maxY:220}},r={lines:[line('N',150,30,150,190)],vias:[],report:{failed:[{net:'B'}]}},old={lines:[line('B',30,100,80,100),line('B',80,100,270,100)],vias:[]};return {a,r,old};}
test('邻网恢复保留可用分支并只裁去冲突区，完整评估改善后才采用',()=>{
 const {a,r,old}=fixture(),p=assessRoute(a,r),before=JSON.stringify([r,old]),next=recoverNeighbourCopper(a,r,old,p,{evaluate:assessRoute,nets:['N','B'],focus:'N',deadlineMs:Date.now()+2000});
 assert.equal(JSON.stringify([r,old]),before);assert.equal(next.assessment.summary.clearance,0);assert.equal(next.assessment.summary.width,0);assert.equal(next.steps[0].accepted,true);assert.ok(next.steps[0].trimmed.length>=2);assert.deepEqual(next.route.lines.filter(l=>l.net==='N'),r.lines);assert.equal(next.assessment.violations.find(v=>v.rule==='ENDPOINT_CONNECTIVITY').groups.length,2);assert.ok(next.route.lines.every(l=>l.w===8));
});
test('地网、保护网、差分网、原本未通的邻网、超时和无完整验收器不恢复',()=>{
 const {a,r,old}=fixture(),p=assessRoute(a,r);assert.throws(()=>recoverNeighbourCopper(a,r,old,p),/验收器/);
 for(const more of [{groundNet:'B'},{protectedNets:['B']},{dpPairs:[['B','OTHER']]}])assert.equal(recoverNeighbourCopper({...a,...more},r,old,p,{evaluate:assessRoute,nets:['B']}).route,r);
 assert.equal(recoverNeighbourCopper(a,r,{lines:[],vias:[]},p,{evaluate:assessRoute,nets:['B']}).route,r);assert.equal(recoverNeighbourCopper(a,r,old,p,{evaluate:assessRoute,nets:['B'],deadlineMs:Date.now()-1}).route,r);
});
