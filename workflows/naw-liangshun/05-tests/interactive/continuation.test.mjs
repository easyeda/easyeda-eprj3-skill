import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
import {repairBranchConstraints,routingBranchConstraints,carryReviewedLayout,adoptBranchBaseline} from '../../02-pcb-generator/assets/runtime/interactive/continuation.mjs';
import {layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {writerHeadless,writerNeedsReadyCheck,writeSession,requireWriterSession,waitForProjectReady} from '../../02-pcb-generator/assets/runtime/interactive/session.mjs';
import {taskDirs} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {cli,withCliTransport} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {realFanoutFixture} from './real-fanout-fixture.mjs';
import {nativeMatchesBoard} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import vm from 'node:vm';
const limits={maxRemovedLines:12,maxAddedLines:32,maxAreaMil2:4000000};
test('修复分支只增加显式预算，不改变原约束',()=>{
  const c={pcb:{layers:2,groundNets:['RETURN'],outline:[0,0,'L',100,0,100,100,0,100,0,0]}};
  const next=repairBranchConstraints(c,limits);assert.equal(c.pcb.localRepair,undefined);assert.deepEqual(next.pcb,{...c.pcb,localRepair:limits});
  for(const bad of [{...limits,extra:1},{...limits,maxRemovedLines:0},{...limits,maxAddedLines:Infinity},{...limits,maxAreaMil2:-1}])
    assert.throws(()=>repairBranchConstraints(c,bad),/预算/);
  const vias={...limits,maxRemovedVias:4,maxAddedVias:0};assert.deepEqual(repairBranchConstraints(c,vias).pcb.localRepair,vias);
  for(const bad of [{...limits,maxRemovedVias:4},{...vias,maxAddedVias:-1},{...vias,maxRemovedVias:129},{...vias,maxAddedVias:1.5}])
    assert.throws(()=>repairBranchConstraints(c,bad),/预算/);
});
test('布线分支参数只接受地铜/泪滴/平面层，不改原约束；布局相关键仍被拒绝',()=>{
  const c={pcb:{layers:4,groundNets:['GND']}},extra={groundPour:{net:'GND'},finishing:{teardrops:true,maxFills:512},planeLayers:[15]};
  const next=routingBranchConstraints(c,extra);assert.equal(c.pcb.groundPour,undefined);assert.deepEqual(next.pcb,{...c.pcb,...extra});
  for(const bad of [{},{positions:{}},{planeLayers:[3]},{planeLayers:[]},{groundPour:[1]},{finishing:'x'}])
    assert.throws(()=>routingBranchConstraints(c,bad),/布线分支|必须/);
});
test('分支增加布线阶段参数后仍可延续布局确认；改动其他约束仍拒绝',()=>{
  const f=fixture();try{
    const prior={pcb:{layers:2}},next=routingBranchConstraints(prior,{groundPour:{net:'GND'},planeLayers:[2]});
    assert.equal(carryReviewedLayout(f.state,f.old,f.raw,structuredClone(f.raw),f.old,prior,next).continuedFrom.nativeGeometryEqual,true);
    assert.throws(()=>carryReviewedLayout(f.state,f.old,f.raw,f.raw,f.old,prior,{pcb:{...next.pcb,componentGapMil:10}}),/约束/);
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('explicit final ground pour preserves the inferred single ground and existing copper clearance',()=>{
  const c={pcb:{layers:4}},source={nets:[{name:'GND',pins:['A.1','B.1']},{name:'S',pins:['A.2','B.2']}]};
  const extra={groundNets:['GND'],gndByPour:true,groundPour:{net:'GND',accessVias:'none'},groundAccess:false,clearanceMil:6};
  assert.deepEqual(routingBranchConstraints(c,extra,source).pcb,{...c.pcb,...extra});
  for(const bad of [{...extra,clearanceMil:5.9},{...extra,gndByPour:false},{...extra,groundNets:['S']},{...extra,groundAccess:true}])
    assert.throws(()=>routingBranchConstraints(c,bad,source),/铜箔净空|地网/);
  assert.throws(()=>routingBranchConstraints({pcb:{...c.pcb,groundAccess:{}}},extra,source),/接入预留/);
});
test('布线分支只追加有依据的有限电源收颈，主干和已有范围保持不变',()=>{
  const old={pad:'IC.1',layer:1,minWidthMil:10,maxDistanceMil:80,maxLengthMil:100,reason:'existing pad ingress'};
  const c={pcb:{layers:2,powerNets:[{name:'SUPPLY',widthMil:20,neckExceptions:[old]}]}};
  const local={pad:'IC.2',layer:1,minWidthMil:8,maxDistanceMil:60,maxLengthMil:90,reason:'measured fine-pitch ingress'};
  const extra={powerNeckExceptions:[{net:'SUPPLY',exceptions:[local]}]};
  const next=routingBranchConstraints(c,extra);
  assert.equal(c.pcb.powerNets[0].neckExceptions.length,1);
  assert.deepEqual(next.pcb.powerNets[0],{name:'SUPPLY',widthMil:20,neckExceptions:[old,local]});
  for(const bad of [[],[{net:'UNKNOWN',exceptions:[local]}],[{net:'SUPPLY',exceptions:[old]}],
    [{net:'SUPPLY',exceptions:[{...local,minWidthMil:0}]}],[{net:'SUPPLY',exceptions:[{...local,minWidthMil:20}]}],
    [{net:'SUPPLY',exceptions:[{...local,maxLengthMil:Infinity}]}],[{net:'SUPPLY',exceptions:[{...local,layer:15}]}],
    [{net:'SUPPLY',exceptions:[{...local,reason:''}]}],[{net:'SUPPLY',exceptions:[{...local,pad:'IC'}]}],
    [{net:'SUPPLY',exceptions:[{...local,skipChecks:true}]}],[{net:'SUPPLY',exceptions:[local]},{net:'SUPPLY',exceptions:[local]}]]){
    assert.throws(()=>routingBranchConstraints(c,{powerNeckExceptions:bad}),/收颈|powerNeckExceptions/);
  }
});
test('延续布局独立重验新增收颈，不接受改主干、删除旧范围或无界追加',()=>{
  const f=fixture();try{
    const old={pad:'IC.1',layer:1,minWidthMil:10,maxDistanceMil:80,maxLengthMil:100,reason:'old ingress'};
    const prior={pcb:{layers:2,powerNets:[{name:'SUPPLY',widthMil:20,neckExceptions:[old]}]}};
    const local={...old,pad:'IC.2',minWidthMil:8};
    const next=routingBranchConstraints(prior,{powerNeckExceptions:[{net:'SUPPLY',exceptions:[local]}]});
    const carry=c=>carryReviewedLayout(f.state,f.old,f.raw,f.raw,f.old,prior,c);
    assert.equal(carry(next).continuedFrom.nativeGeometryEqual,true);
    for(const mutate of [c=>c.pcb.powerNets[0].widthMil=8,c=>c.pcb.powerNets[0].neckExceptions.shift(),
      c=>c.pcb.powerNets[0].neckExceptions[0].maxLengthMil=200,c=>c.pcb.powerNets[0].neckExceptions[1].maxLengthMil=Infinity]){
      const bad=structuredClone(next);mutate(bad);assert.throws(()=>carry(bad),/约束|收颈/);
    }
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-continuation-')),file=path.join(dir,'layout-review.json'),payload=path.join(dir,'bound-native.epcb2');
  fs.writeFileSync(file,'review document');fs.writeFileSync(payload,'immutable');
  const old={copperLayers:2,outline:{bbox:{x0:0,y0:0,x1:100,y1:100}},components:[{componentId:'id',ref:'A',x:50,y:50,pads:[]}],lines:[],vias:[]};
  const review={reviewId:'layout-reviewed',layoutFingerprint:layoutFingerprint(old),coordinatesPath:file,files:[{path:payload,sha256:sha256('immutable')}]};
  const state={branchedFrom:{taskId:'parent'},bindings:{projectPath:'new-copy'},workflow:{currentReview:review,continuationApproval:{approved:true,reviewId:review.reviewId}}};
  const raw={ok:true,copperLayers:[1,2],pads:[{k:'A:1',net:'S',rx:50,ry:50,hw:4,hh:10,ang:0,layer:1,shape:'RECT',through:false}],
    docs:[{docType:'PCB',recs:[{type:'COMPONENT',body:{attrs:{Designator:'A'},x:50,y:50,layerId:1}},{type:'POLY',body:{layerId:11,path:[0,0,'L',100,0,100,100,0,100,0,0]}}]}]};
  return {dir,file,payload,old,state,raw};
}
test('新读回元数据不会冒充布局改变；原生几何一致才延续确认，现存铜箔不算完成',()=>{
  const f=fixture();try{
    const board={...f.old,outline:{...f.old.outline,count:1},lines:[{net:'S'}]};
    const r=carryReviewedLayout(f.state,board,f.raw,structuredClone(f.raw),f.old,{pcb:{layers:2}},{pcb:{layers:2,localRepair:limits}});
    assert.equal(r.continuedFrom.nativeGeometryEqual,true);assert.equal(r.layoutFingerprint,layoutFingerprint(board));
    assert.equal(f.state.workflow.currentReview.layoutFingerprint,layoutFingerprint(f.old));
  }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
for(const [name,mutate]of [['位置',r=>r.docs[0].recs[0].body.x++],['焊盘',r=>r.pads[0].rx++],['网络',r=>r.pads[0].net='OTHER'],
  ['外廓',r=>r.pads[0].shape='ELLIPSE'],['铜层',r=>r.copperLayers=[1,2,15,16]],['板框',r=>r.docs[0].recs[1].body.path[0]++]])
 test('原生'+name+'变化不得延续布局确认',()=>{const f=fixture();try{const raw=structuredClone(f.raw);mutate(raw);
  assert.throws(()=>carryReviewedLayout(f.state,f.old,raw,f.raw,f.old,{},{}),/不同/);}finally{fs.rmSync(f.dir,{recursive:true,force:true});}});
test('没有旧确认、父约束改变或审阅文件被改，不能借修复分支重新授权',()=>{
 const f=fixture();try{
  assert.throws(()=>carryReviewedLayout({...f.state,workflow:{...f.state.workflow,continuationApproval:null}},f.old,f.raw,f.raw,f.old,{},{}),/确认/);
  assert.throws(()=>carryReviewedLayout(f.state,f.old,f.raw,f.raw,f.old,{pcb:{layers:2}},{pcb:{layers:4}}),/约束/);
  fs.writeFileSync(f.payload,'tampered');assert.throws(()=>carryReviewedLayout(f.state,f.old,f.raw,f.raw,f.old,{},{}),/父布局/);
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('冷开沿用已成功的可见模式；显式调用仍可覆盖，缺省新任务保持headless',()=>{
 assert.equal(writerHeadless({headless:false},undefined),false);assert.equal(writerHeadless({headless:true},false),false);
 assert.equal(writerHeadless(null,undefined),true);assert.throws(()=>writerHeadless({},'false'),/布尔/);
});
test('原生绑定容许同ID导线端点反向，不容许换ID、移位、改层或变细',()=>{
 const f=realFanoutFixture();f.raw.lines=[{id:'L',net:'S',layer:1,x1:10,y1:20,x2:100,y2:20,w:8}];
 f.board.lines=[{id:'L',net:'S',layerId:1,x1:100,y1:20,x2:10,y2:20,widthMil:8}];
 assert.equal(nativeMatchesBoard(f.raw,f.board),true);
 for(const change of [{id:'other'},{x1:101},{layerId:2},{widthMil:7}])assert.equal(nativeMatchesBoard(f.raw,{...f.board,lines:[{...f.board.lines[0],...change}]}),false);
});

test('arc inventory is explicit and never admits ordinary routing',()=>{
 const f=realFanoutFixture(),arc={id:'arc-inventory',type:'ARC',netName:'S',layerId:1,startX:20,startY:30,endX:40,endY:50,angle:90,width:8,locked:false};
 f.raw.unsupportedCopper=[{id:arc.id,type:'ARC',net:'S',layer:1}];
 f.raw.docs.find(d=>d.docType==='PCB').recs.push({id:arc.id,type:'ARC',body:Object.fromEntries(Object.entries(arc).filter(([k])=>!['id','type'].includes(k)))});
 f.board.unsupportedCopper=[arc];f.board.readIntegrity={complete:false,lines:{failed:0},vias:{failed:0,inventoryComplete:true},unsupportedCopper:{count:1}};
 assert.equal(nativeMatchesBoard(f.raw,f.board),false);
 assert.equal(nativeMatchesBoard(f.raw,f.board,{inventoryArcsOnly:true}),true);
 for(const change of [b=>b.unsupportedCopper[0].angle++,b=>b.unsupportedCopper.push({...arc}),b=>b.readIntegrity.vias.inventoryComplete=false,b=>b.readIntegrity.complete=true]){
  const b=structuredClone(f.board);change(b);assert.equal(nativeMatchesBoard(f.raw,b,{inventoryArcsOnly:true}),false);
 }
});
test('首次派发前接纳用户已保存铜箔需推进版本；开始写入后不得沿用此入口',()=>{
 const s={revision:2,geometryHash:'old',branchedFrom:{at:'2026-10-30T00:00:00Z'}};
 const r=adoptBranchBaseline(s,'new',[],{evidence:'bound.json',source:'user saved edits'});assert.equal(r.state.revision,3);assert.equal(s.revision,2);
 assert.equal(r.record.kind,'external-branch-baseline');assert.equal(adoptBranchBaseline(s,'old',[],{}).record,null);
 assert.throws(()=>adoptBranchBaseline(s,'new',[{kind:'geometry-dispatch',at:'2026-10-30T00:01:00Z'}],{}),/对账/);
});
test('就绪轮询的首个API读取悬空时，仍能在总预算内继续探测',async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-wait.js','utf8');let calls=0;
 const out=await vm.runInNewContext('(async()=>{'+code+'})()',{
  __CLI__:{args:{timeoutMs:1000}},eda:{dmt_Project:{getCurrentProjectInfo:()=>++calls===1?new Promise(()=>{}):Promise.resolve({uuid:'project',data:[{pcb:{uuid:'pcb'}}]})},
   dmt_EditorControl:{openDocument:async()=> 'pcb-tab'},pcb_PrimitiveComponent:{getAll:async()=>[{}]}},
  setTimeout:(f,ms)=>setTimeout(f,Math.min(ms,2)),clearTimeout});
 assert.equal(out.ok,true);assert.equal(out.pcbUuid,'pcb');assert.ok(calls>=2);
 assert.equal(out.componentCount,1);assert.equal(out.readyProbeVersion,2);
});
for(const mode of ['unreadable','throws','hung','closed-tab'])test('metadata alone does not make a PCB ready: '+mode,async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-wait.js','utf8');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()',{
  __CLI__:{args:{timeoutMs:12}},eda:{dmt_Project:{getCurrentProjectInfo:async()=>({uuid:'project',data:[{pcb:{uuid:'pcb'}}]})},
   dmt_EditorControl:{openDocument:async()=>mode==='closed-tab'?null:'tab'},
   pcb_PrimitiveComponent:{getAll:async()=>{if(mode==='throws')throw Error('not loaded');if(mode==='hung')return new Promise(()=>{});return null;}}},
  setTimeout:(f,ms)=>setTimeout(f,Math.min(ms,2)),clearTimeout});
 assert.equal(out.ok,false);assert(out.attempts.some(a=>a.error));assert.equal(out.componentCount,undefined);
});
test('project-only readiness does not open or query a PCB',async()=>{
 const code=fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-wait.js','utf8');
 const out=await vm.runInNewContext('(async()=>{'+code+'})()',{
  __CLI__:{args:{timeoutMs:100,expectPcb:false}},eda:{dmt_Project:{getCurrentProjectInfo:async()=>({uuid:'project'})}},setTimeout,clearTimeout});
 assert.equal(out.ok,true);assert.equal(out.componentCount,undefined);
});
test('会话列出但就绪失败时，必须重新探测；读取/写入入口不能直接使用该ID',async()=>{
  assert.equal(writerNeedsReadyCheck({readyAt:'ok',lastFailure:'PROJECT_NOT_READY'},true),true);
  assert.equal(writerNeedsReadyCheck({readyAt:'ok',readyExpectPcb:false},true),true);
  assert.equal(writerNeedsReadyCheck({readyAt:'ok',readyExpectPcb:true},true),true);
  assert.equal(writerNeedsReadyCheck({readyAt:'ok',readyExpectPcb:true,readyProbeVersion:2},true),false);
  assert.equal(writerNeedsReadyCheck({},false),true);
  const taskId='test-ready-'+process.pid+'-'+Date.now(),dir=taskDirs(taskId).base;
  assert.ok(path.resolve(dir).startsWith(path.resolve('runtime/interactive')+path.sep));
  try{writeSession(taskId,{sessionId:'listed-but-not-ready',lastFailure:'PROJECT_NOT_READY'});
    assert.equal((await requireWriterSession(taskId)).code,'RECOVERY_REQUIRED');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('启动就绪屏障使用普通官方CLI调用域，完成后仍保留外层常驻传输',async()=>{
  let intercepted=0;
  const transport={execute:async()=>{intercepted++;return {ok:true,value:{warm:true}};}};
  await withCliTransport(transport,async()=>{
    const r=await waitForProjectReady('session-test',{timeoutMs:50,invoke:async(id,file,options)=>{
      assert.equal(id,'session-test');assert.ok(file.endsWith('agent-wait.js'));assert.equal(options.args.timeoutMs,50);
      return cli(['-e','process.stdout.write(JSON.stringify({ok:true,value:{ok:true,waitedMs:2,pcbUuid:"PCB",componentCount:1,readyProbeVersion:2}}))'],{exe:process.execPath});
    }});
    assert.equal(r.ok,true);assert.equal(r.pcbUuid,'PCB');assert.equal(intercepted,0);
    assert.equal((await cli(['doctor'],{exe:process.execPath})).value.warm,true);assert.equal(intercepted,1);
  });
});
test('session readiness refuses legacy metadata-only success responses',async()=>{
 const r=await waitForProjectReady('session-test',{timeoutMs:50,invoke:async()=>({ok:true,value:{ok:true,pcbUuid:'PCB'}})});
 assert.equal(r.ok,false);assert.match(r.error,/not proven/);
});
