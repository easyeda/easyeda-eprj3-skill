import test from 'node:test';import assert from 'node:assert/strict';
import {routeHybrid,prepareHybridRouting} from '../pcb-hybrid-route.mjs';
function fixture(){return {pads:[20,180].map((x,i)=>({k:'PORT_'+i+':1',ref:'PORT_'+i,num:'1',net:'DATA',x,y:50,layer:1,shape:'RECT',hw:15,hh:15,ang:0,multi:true})),nets:[{name:'DATA',pins:['PORT_0:1','PORT_1:1']}],copperLayers:2,netWidths:{DATA:8},bounds:{minX:0,maxX:200,minY:0,maxY:100},outlineSegs:[],groundAccess:false};}
const copper={lines:[{net:'DATA',layer:1,x1:20,y1:50,x2:180,y2:50,w:8}],vias:[],report:{failed:[]}};
test('混合编排独立验收实际铜箔并保存检查点，不采信路由器成功标志',async()=>{
 const points=[],requests=[],r=await routeHybrid(fixture(),{solve:async q=>{requests.push(q);return structuredClone(copper);},timeBudgetMs:2000,onCheckpoint:c=>points.push(c.phase)});
 assert.equal(r.report.acceptance.ok,true);assert.equal(r.report.repair.ok,true);assert.equal(points[0],'RAW');assert.equal(points.at(-1),'FINISHED');assert.ok(points.includes('FINISH-pad-exits'));assert.equal(requests.length,1);
 const bad=await routeHybrid(fixture(),{solve:async()=>({...copper,lines:[]}),timeBudgetMs:2000,maxAttempts:1});assert.equal(bad.report.acceptance.ok,false);assert.equal(bad.report.failed[0].net,'DATA');
});
test('普通混合引擎拒绝未支持的差分、既有保护铜和非法预算',async()=>{
 assert.throws(()=>prepareHybridRouting({...fixture(),dpPairs:[['DATA','OTHER']]}),/差分/);assert.throws(()=>prepareHybridRouting({...fixture(),protectedNets:['DATA']}),/保护铜/);
 await assert.rejects(routeHybrid(fixture(),{solve:async()=>copper,timeBudgetMs:900001}),/预算/);
 const a=fixture(),before=structuredClone(a);await routeHybrid(a,{solve:async()=>structuredClone(copper),timeBudgetMs:2000});assert.deepEqual(a,before);
});
test('续跑重验实际铜箔，不采信已保存的成功标签，不重布已合格候选',async()=>{
 let calls=0;const r=await routeHybrid(fixture(),{initialRoute:copper,solve:async()=>{calls++;throw Error('unnecessary');},timeBudgetMs:1000});assert.equal(r.report.acceptance.ok,true);assert.equal(calls,0);
 const bad=await routeHybrid(fixture(),{initialRoute:{...copper,lines:[],report:{acceptance:{ok:true}}},solve:async()=>{calls++;return {...copper,lines:[]};},maxAttempts:1,timeBudgetMs:1000});assert.equal(bad.report.acceptance.ok,false);assert.equal(calls,1);
 await assert.rejects(routeHybrid(fixture(),{initialRoute:{...copper,lines:[{...copper.lines[0],net:'FOREIGN'}]},solve:async()=>copper,timeBudgetMs:1000}),/实际输入/);
});
