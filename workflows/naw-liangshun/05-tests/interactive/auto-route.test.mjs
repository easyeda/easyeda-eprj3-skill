import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {netConnectivity} from '../../02-pcb-generator/assets/runtime/interactive/geometry.mjs';
import {autoRoute,routingTasks,batchTasks,simulationContext} from '../../02-pcb-generator/assets/runtime/interactive/auto-route.mjs';

const rules=buildRules({signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,groundNets:['GND']});
const comp=(ref,x,y,pads)=>({componentId:'c-'+ref,ref,x,y,layerId:1,pads:pads.map(([n,net,px,py])=>({padNumber:n,net,x:px,y:py,hw:10,hh:10,layerId:1}))});
/* A 横、B 纵必然交叉；C 三个焊盘需要两段；GND 走铺铜不在自动连线范围 */
const board=()=>({copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:1400,y1:1000}},lines:[],vias:[],components:[
  comp('A1',100,500,[['1','A',200,500]]),comp('A2',900,500,[['1','A',800,500]]),
  comp('B1',500,100,[['1','B',500,200]]),comp('B2',500,900,[['1','B',500,800]]),
  comp('C1',1100,200,[['1','C',1100,200],['2','GND',1150,200]]),comp('C2',1100,500,[['1','C',1100,500],['2','GND',1150,500]]),comp('C3',1100,800,[['1','C',1100,800]])]});

test('连接清单按实际连通分组生成最小生成树；地网走铺铜不生成连线',()=>{
  const t=routingTasks(board(),rules);
  assert.deepEqual([...new Set(t.map(x=>x.net))].sort(),['A','B','C']);
  assert.equal(t.filter(x=>x.net==='C').length,2);
  assert.ok(t.every((x,i)=>i===0||t[i-1].lengthMil<=x.lengthMil));
  assert.equal(batchTasks(t,{maxSize:4}).flat().length,t.length);
});

test('一次运行到底：交叉网自动换层，全部信号连通，结束时只验收一次',async()=>{
  const ctx=simulationContext(board(),rules),r=await autoRoute(ctx,{saveEvery:1000});
  assert.equal(r.outcome,'SIGNALS_CONNECTED',JSON.stringify(r.unrouted));
  for(const n of ['A','B','C'])assert.equal(netConnectivity(ctx.board(),n).connected,true,n);
  assert.ok(ctx.board().vias.length>=1);assert.equal(ctx.finalized.called,1);
  assert.equal(r.stats.accepted,r.stats.dispatched-r.stats.rejected);assert.equal(r.stopped,null);
});

test('写入不确定立即停止，不继续派发，不做验收，要求对账',async()=>{
  const ctx=simulationContext(board(),rules),inner=ctx.act;let calls=0;
  ctx.act=async req=>++calls===2?{ok:false,status:'UNCERTAIN',error:{code:'WRITE_UNCERTAIN',message:'CLI 超时'}}:inner(req);
  const r=await autoRoute(ctx);
  assert.equal(calls,2);assert.equal(r.outcome,'STOPPED_NEEDS_RECONCILE');assert.equal(r.stopped.code,'WRITE_UNCERTAIN');
  assert.equal(ctx.finalized.called,0);assert.equal(r.finalize.status,'NOT_RUN');
});

for(const code of ['READBACK_MISMATCH','SESSION_LOST','STALE_STATE','BUDGET_EXHAUSTED'])
  test('执行器返回 '+code+' 时停止，不当成候选失败跳过',async()=>{
    const ctx=simulationContext(board(),rules);let calls=0;
    ctx.act=async()=>(calls++,{ok:false,status:'REJECTED',error:{code,message:code}});
    const r=await autoRoute(ctx);assert.equal(calls,1);assert.equal(r.stopped.code,code);
  });

test('动作上限：停止后按实际板列出未完成连接，并保存验收部分成果',async()=>{
  const ctx=simulationContext(board(),rules),r=await autoRoute(ctx,{maxActions:2});
  assert.equal(r.stats.dispatched,2);assert.equal(r.outcome,'STOPPED_PARTIAL_SAVED');assert.equal(r.stopped.code,'ACTION_LIMIT');
  assert.ok(r.unrouted.length>0);assert.equal(ctx.finalized.called,1);
});

test('普通准入拒绝只跳过该候选；连续拒绝超过上限时停止',async()=>{
  const ctx=simulationContext(board(),rules);
  ctx.act=async req=>({ok:false,status:'REJECTED',operationId:req.operationId,error:{code:'CONSTRAINT_VIOLATION',message:'x'}});
  const r=await autoRoute(ctx,{maxConsecutiveRejects:3});
  assert.equal(r.stopped.code,'NO_PROGRESS');assert.equal(r.stats.dispatched,3);assert.equal(ctx.finalized.called,1);
});

test('信号未全部连通时不铺地铜；全部连通后才执行收尾',async()=>{
  let copper=0;const ctx=simulationContext(board(),rules);ctx.copperFinish=async()=>(copper++,{status:'EXECUTED',steps:[]});
  assert.equal((await autoRoute(ctx)).copper.status,'EXECUTED');assert.equal(copper,1);
  const c2=simulationContext(board(),rules);c2.copperFinish=async()=>(copper++,{status:'EXECUTED'});
  const r=await autoRoute(c2,{maxActions:1});assert.equal(copper,1);assert.equal(r.copper,null);
});

test('布局键缓存只在离线规划内生效：器件数组变化即重算，规划外不缓存，异步函数被拒绝',async()=>{
  const {withLayoutKeyCache,fanoutProgress}=await import('../../02-pcb-generator/assets/runtime/interactive/fanout.mjs');
  const {sha256,stableStringify}=await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  const b={components:[{ref:'U',x:0,y:0,rotationDeg:0,layerId:1,pads:[]}],outline:{bbox:{x0:0,y0:0,x1:10,y1:10}},copperLayers:2,lines:[]};
  const key=x=>sha256(stableStringify({outline:x.outline,copperLayers:x.copperLayers,
    components:x.components.map(c=>({ref:c.ref,x:c.x,y:c.y,rotationDeg:c.rotationDeg,layerId:c.layerId,pads:c.pads}))}));
  const r={signalFanout:{mode:'outward'},groundAccess:false,groundPour:null,fanoutBinding:{ok:true,layoutKey:key(b),optionsKey:stableStringify({signalFanout:{mode:'outward'},groundAccess:false,groundPour:null}),plan:{enabled:true,stems:[]}}};
  const moved={...b,components:[{...b.components[0],x:1}]},virtual={...b,lines:[{net:'S',layerId:1,x1:1,y1:1,x2:2,y2:1,widthMil:8}]};
  /* 规划内：同一器件数组的虚拟板命中缓存，换了器件数组必须重算并判失效 */
  assert.deepEqual(withLayoutKeyCache(()=>[fanoutProgress(b,r,'S').ok,fanoutProgress(virtual,r,'S').ok,fanoutProgress(moved,r,'S').ok]),[true,true,false]);
  /* 规划外不缓存：原地改动器件后立即判失效（执行器写前检查走这条路径） */
  const mutated=structuredClone(b);assert.equal(fanoutProgress(mutated,r,'S').ok,true);
  mutated.components[0].x=5;assert.equal(fanoutProgress(mutated,r,'S').ok,false);
  assert.throws(()=>withLayoutKeyCache(async()=>1),/同步/);
});

test('connections 清单只读：同时给出单层与换层候选，候选在当前板上逐步合法，请求字段有界',async()=>{
  const {connectionOptions}=await import('../../02-pcb-generator/assets/runtime/interactive/auto-route.mjs');
  const {withLayoutKeyCache}=await import('../../02-pcb-generator/assets/runtime/interactive/fanout.mjs');
  const {validateSuggestRequest}=await import('../../02-pcb-generator/assets/runtime/interactive/protocol.mjs');
  const b=board(),before=JSON.stringify(b);
  const r=withLayoutKeyCache(()=>connectionOptions(b,rules,{limit:10,layerChanges:[2]}));
  assert.equal(JSON.stringify(b),before);
  assert.equal(r.remaining,routingTasks(b,rules).length);
  assert.ok(r.rows.every(x=>x.layerChange.length===1&&x.layerChange[0].layerId===2));
  assert.ok(r.rows.some(x=>x.top.length>0));
  assert.deepEqual(withLayoutKeyCache(()=>connectionOptions(b,rules,{nets:['C']})).rows.map(x=>x.net),['C','C']);
  assert.doesNotThrow(()=>validateSuggestRequest({kind:'connections',limit:5,offset:0,nets:['A'],layerChanges:[2,16]}));
  for(const bad of [{kind:'connections',limit:0},{kind:'connections',layerChanges:[1]},{kind:'connections',layerChanges:[2,2]},
    {kind:'connections',count:2},{kind:'path',net:'A',from:{x:1,y:1},to:{x:2,y:2},limit:3}])
    assert.throws(()=>validateSuggestRequest(bad));
});

test('route 命令只在已确认预算内运行，并复用 act 与 finalize',()=>{
  const src=fs.readFileSync('pcb-agent.mjs','utf8'),body=src.slice(src.indexOf('async function cmdRoute'),src.indexOf('/* ── check'));
  assert.match(body,/taskBudgetStatus/);assert.match(body,/canDispatch/);assert.match(body,/assertStageAllows/);
  assert.match(body,/cmdAct\(/);assert.match(body,/finalizeTask\(/);assert.doesNotMatch(body,/executeAction\(/);
});
