import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRoute,finishPartialRoute,routeWithRepair} from '../pcb-route-repair.mjs';
import {verifyFanoutLines} from '../pcb-outward-fanout.mjs';
import {pcbRoute} from '../p2-pcbmaze.mjs';

const pad=(k,net,x,y)=>({k,ref:k.split(':')[0],num:'1',net,x,y,rx:x,ry:y,hw:18,hh:18,ang:0,layer:1,shape:'RECT',multi:true});
function fixture(){
  const pads=[pad('A:1','DATA',50.3,100),pad('B:1','DATA',100.6,200),pad('C:1','PENDING',250,100),pad('D:1','PENDING',350,100)];
  const args={pads,nets:['DATA','PENDING'].map(name=>({name,pins:pads.filter(p=>p.net===name).map(p=>p.k)})),netWidths:{DATA:20,PENDING:8},
    outlineSegs:[],bounds:{minX:0,minY:0,maxX:400,maxY:300},copperLayers:2,groundNet:'RETURN',groundLayer:15};
  const route={lines:[{net:'DATA',layer:1,x1:50.3,y1:100,x2:50.3,y2:150,w:20},
    {net:'DATA',layer:1,x1:50.6,y1:150,x2:100.6,y2:200,w:20}],vias:[],report:{timedOut:true,failed:[{net:'PENDING',reason:'NOT_ATTEMPTED'}],
      checkpoint:{acceptance:'NOT_VERIFIED'}}};
  return {args,route};
}
test('resume accepts only a signed power neck; an out-of-scope narrow segment still forces reroute',()=>{
 const pads=[{k:'A:1',ref:'A',num:'1',net:'DATA',x:50.3,y:100,rx:50.3,ry:100,hw:18,hh:18,ang:0,layer:1,shape:'RECT',multi:true},{k:'B:1',ref:'B',num:'1',net:'DATA',x:300,y:100,rx:300,ry:100,hw:10,hh:10,ang:0,layer:1,shape:'RECT',multi:true}];
 const good=[{net:'DATA',layer:1,w:8,x1:50.3,y1:100,x2:110.3,y2:100}];
 const a={pads,nets:[{name:'DATA',pins:['A:1','B:1']}],netWidths:{DATA:20},neckExceptions:{DATA:[{pad:'A.1',layer:1,minWidthMil:8,maxDistanceMil:80,maxLengthMil:80,reason:'fixture'}]},bounds:{minX:0,minY:0,maxX:400,maxY:300},outlineSegs:[[0,0,400,0],[400,0,400,300],[400,300,0,300],[0,300,0,0]],copperLayers:4,groundNet:'RETURN',initialCopper:{lines:good,vias:[]},protectedNets:[],deadlineMs:Date.now()+1000,maxRepairRounds:0};
 const r=pcbRoute(a);assert.equal(Array.isArray(r.report.resumeConnectivity.broken),true);
 const bad=[{...good[0],x2:112.5}];assert.throws(()=>pcbRoute({...a,protectedNets:['DATA'],initialCopper:{lines:bad,vias:[]}}),/不能静默拆除|不能按存在走线推定完成/);
});
test('超时网格快照按精确坐标收尾，未尝试网络、超时及原始证据保留',()=>{
  const {args,route}=fixture(),original=JSON.stringify({args,route}),before=assessRoute(args,route);
  assert.ok(before.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'&&v.net==='DATA'));
  const r=finishPartialRoute(args,route,before,{deadlineMs:Date.now()+5000});
  assert.equal(r.detail.status,'APPLIED');assert.equal(r.assessment.summary.clearance,0);assert.equal(r.assessment.summary.width,0);
  assert.equal(r.assessment.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'&&v.net==='DATA'),false);
  assert.ok(r.assessment.violations.some(v=>v.rule==='UNCONNECTED'&&v.net==='PENDING'));
  assert.equal(r.route.report.timedOut,true);assert.deepEqual(r.route.report.failed,route.report.failed);
  assert.equal(r.assessment.ok,false);assert.equal(JSON.stringify({args,route}),original);
});
test('有界收尾不会改变保护网，截止后返回原候选且不把检查点当作验收',()=>{
  const {args,route}=fixture(),before=assessRoute(args,route);
  const expired=finishPartialRoute(args,route,before,{deadlineMs:Date.now()-1});
  assert.equal(expired.detail.status,'TIME_BUDGET');assert.equal(expired.route,route);assert.equal(expired.assessment,before);
  const locked=finishPartialRoute({...args,protectedNets:['DATA']},route,before,{deadlineMs:Date.now()+5000});
  assert.equal(locked.detail.status,'REJECTED');assert.deepEqual(locked.route.lines,route.lines);
});
test('强制扇出铜箔必须保留，跨入预留地通道的收尾不得被采纳',()=>{
  const {args,route}=fixture(),stem=route.lines[0];
  const plan={enabled:true,stems:[{pad:'A:1',net:'DATA',kind:'SIGNAL_STEM',layer:1,widthMil:20,parts:[stem]}],unplanned:[]};
  const guarded=finishPartialRoute({...args,fanoutPlan:plan},route,assessRoute(args,route),{deadlineMs:Date.now()+5000});
  assert.equal(verifyFanoutLines(plan,guarded.route.lines).ok,true);
  const reserve={net:'RETURN',layer:1,x1:50.45,y1:145,x2:50.45,y2:155,w:8};
  const blocked=finishPartialRoute(args,route,assessRoute(args,route),{deadlineMs:Date.now()+5000,reservedLines:[reserve]});
  assert.equal(blocked.detail.status,'REJECTED');assert.deepEqual(blocked.route.lines,route.lines);
  assert.equal(blocked.route.lines.some(l=>l.net==='RETURN'),false);
});
test('工作流采用收尾后的失败候选仍保持 TIME_BUDGET，不能升级为已通过',()=>{
  const {args,route}=fixture();
  const r=routeWithRepair(args,{initialRoute:route,maxAttempts:1,timeBudgetMs:5000});
  assert.equal(r.report.checkpointFinishing.status,'APPLIED');assert.equal(r.report.repair.stopReason,'TIME_BUDGET');
  assert.equal(r.report.repair.ok,false);assert.equal(r.report.acceptance.ok,false);
  assert.equal(r.report.repair.finishingReserveMs,250);
  assert.equal(r.report.repair.attempts[0].initialAssessment.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'&&v.net==='DATA'),true);
  assert.equal(r.report.acceptance.violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'&&v.net==='DATA'),false);
});
