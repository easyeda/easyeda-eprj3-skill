import test from 'node:test';import assert from 'node:assert/strict';
import {assessRoute,routeWithRepair} from '../pcb-route-repair.mjs';import {repairPadExitBranches} from '../pcb-pad-exit-repair.mjs';
function fixture(net='DATA',angle=0){
 const turn=([x,y])=>{const t=angle*Math.PI/180;return [x*Math.cos(t)-y*Math.sin(t),x*Math.sin(t)+y*Math.cos(t)];};
 const p={k:'CORE:1',ref:'CORE',num:'1',net,x:0,y:0,rx:0,ry:0,hw:29.7,hh:29.7,ang:225+angle,shape:'POLYGON',polygonPoints:[[-20.86,-29.7],[-29.7,-20.86],[20.86,29.7],[29.69,20.86]].map(turn),layer:1,multi:true};
 const [qx,qy]=turn([-180,245.255]),q={...p,k:'EDGE:1',ref:'EDGE',x:qx,y:qy,rx:qx,ry:qy,shape:'RECT',polygonPoints:undefined,hw:20,hh:20,ang:angle,through:true};
 const pads=[p,q,...[-1,1].map((n,i)=>{const [x,y]=turn([n*14.14,-n*14.14]);return {...p,k:'CORE:X'+i,num:'X'+i,net:'OTHER'+i,multi:false,x,y,rx:x,ry:y,polygonPoints:p.polygonPoints.map(([a,b])=>[a+x,b+y])};})];
 const line=(a,b)=>{const [x1,y1]=turn(a),[x2,y2]=turn(b);return {net,layer:1,w:8,x1,y1,x2,y2};};
 const stem=line([0,0],[-200,-200]),route={lines:[stem,line([0,0],[25.734,25.734]),line([25.734,25.734],[25.734,39.521]),line([25.734,39.521],[-180,245.255])],vias:[],report:{failed:[]}};
 return {args:{pads,nets:[{name:net,pins:[p.k,q.k]}],netWidths:{[net]:8},outlineSegs:[],bounds:{minX:-400,minY:-400,maxX:400,maxY:400},copperLayers:2,groundNet:'RETURN',groundLayer:15},route,stem};
}
test('角部擦边分支按实际铜边延伸，改名与旋转后仍保持连通、净空和原有长出口',()=>{
 for(const [net,angle]of [['DATA',0],['RENAMED',90],['BUS',180]]){
  const {args,route,stem}=fixture(net,angle),before=structuredClone(route),proof=assessRoute(args,route);
  assert.equal(proof.summary.clearance,0);assert.equal(proof.summary.teardropMissing,1);
  const r=repairPadExitBranches(args,route,proof,{evaluate:assessRoute,deadlineMs:Date.now()+10000});
  assert.equal(r.assessment.ok,true);assert.equal(r.moves.length,1);assert.ok(r.route.lines.some(l=>JSON.stringify(l)===JSON.stringify(stem)));assert.deepEqual(route,before);
 }
});
test('铺铜地网、受保护网、差分网和过期预算不允许普通出口修形',()=>{
 const {args,route}=fixture(),proof=assessRoute(args,route);
 for(const more of [{groundNet:'DATA'},{protectedNets:['DATA']},{dpPairs:[['DATA','MATE']]}])assert.equal(repairPadExitBranches({...args,...more},route,proof,{evaluate:assessRoute}).moves.length,0);
 assert.equal(repairPadExitBranches(args,route,proof,{evaluate:assessRoute,deadlineMs:0}).moves.length,0);
});
test('正式离线修复器会调用出口修形，仍以完整验收结果决定通过',()=>{
 const {args,route}=fixture();const result=routeWithRepair(args,{initialRoute:route,maxAttempts:1,timeBudgetMs:2000});
 assert.equal(result.report.acceptance.ok,true);assert.equal(result.report.padExitBranches.length,1);assert.equal(result.report.repair.stopReason,'PASSED');
});
