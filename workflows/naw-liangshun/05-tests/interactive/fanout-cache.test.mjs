import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {cachedFanoutRules,fanoutCacheKey,readCachedFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout-cache.mjs';
import {fanoutProgress} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {nativeMatchesBoard} from '../../02-pcb-generator/assets/runtime/interactive/finishing.mjs';
import {nodeEnv} from '../../02-pcb-generator/assets/runtime/workflow/lib/lceda.mjs';
import {realFanoutFixture} from './real-fanout-fixture.mjs';
const f=realFanoutFixture(),taskId='cache-fixture';
const args=extra=>({taskId,...f,acquireNative:async()=>f.raw,...extra});

test('真实封装布局与原生文件绑定后只计算一次；命中不保存原生文件，覆盖仍看新铜箔',async()=>{
  assert.equal(nativeMatchesBoard(f.raw,f.board),true);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-cache-')),file=path.join(dir,'plan.json');let acquisitions=0;
  try{
    const first=await cachedFanoutRules(args({file,acquireNative:async()=>{acquisitions++;return f.raw;}}));
    assert.equal(first.cache,'MISS');assert.equal(first.rules.fanoutBinding.ok,true);
    const part=first.rules.fanoutBinding.plan.stems.find(s=>s.kind!=='POUR_CORRIDOR_RESERVATION'&&s.parts.length).parts[0];
    const b=structuredClone(f.board);b.lines=[{...part,layerId:part.layer,widthMil:part.w}];
    const second=await cachedFanoutRules(args({file,board:b,acquireNative:async()=>{throw Error('缓存命中不得再次保存或解析原生文件');}}));
    assert.equal(second.cache,'HIT');assert.equal(acquisitions,1);
    const a=fanoutProgress(f.board,first.rules,part.net),after=fanoutProgress(b,second.rules,part.net);
    assert.ok(after.missing.length<a.missing.length,'计划缓存不能把铜箔覆盖也缓存成旧值');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

for(const [name,change] of [
  ['位置',b=>b.components[0].x++],['旋转',b=>b.components[0].rotationDeg++],['面别',b=>b.components[0].layerId=2],
  ['引脚位置',b=>b.components[0].pads[0].x++],['焊盘铜形',b=>b.components[0].pads[0].nativePadShape=['RECT',20,30]],
  ['器件身份',b=>b.components[0].componentId='changed-native-component'],
  ['板框路径',b=>b.outline.path[0]++],['板框完整性',b=>b.outline.count=2],['铜层',b=>b.copperLayers=2],
  ['工程身份',b=>b.project.pcbUuid='other']])
  test('缓存键在'+name+'变化时失效',()=>{
    const b=structuredClone(f.board);change(b);
    assert.notEqual(fanoutCacheKey(taskId,f.board,f.circuit,'v1'),fanoutCacheKey(taskId,b,f.circuit,'v1'));
  });

test('不同任务、工程约束、网表和实现版本均不能沿用缓存',()=>{
  const key=fanoutCacheKey(taskId,f.board,f.circuit,'v1'),c=structuredClone(f.circuit);
  assert.notEqual(key,fanoutCacheKey('other',f.board,f.circuit,'v1'));
  assert.notEqual(key,fanoutCacheKey(taskId,f.board,f.circuit,'v2'));
  c.pcb.signalWidthMil++;assert.notEqual(key,fanoutCacheKey(taskId,f.board,c,'v1'));
  c.nets[0].pins.pop();assert.notEqual(key,fanoutCacheKey(taskId,f.board,c,'v1'));
});

test('损坏缓存不乐观放行；重新取得原生绑定，失败的计划不落缓存',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-cache-')),file=path.join(dir,'plan.json');let reads=0;
  try{
    fs.writeFileSync(file,'{"schema":"native-fanout-cache/v1","key":"invalid"}');
    const r=await cachedFanoutRules(args({file,acquireNative:async()=>{reads++;return f.raw;}}));
    assert.equal(r.cache,'MISS');assert.equal(reads,1);
    const invalid=structuredClone(f.circuit);invalid.pcb.signalFanout.coreRefs=['MISSING'];
    const rules={...f.rules,signalFanout:invalid.pcb.signalFanout},bad=path.join(dir,'failed.json');
    const failed=await cachedFanoutRules(args({file:bad,rules,circuit:invalid}));
    assert.equal(failed.rules.fanoutBinding.ok,false);assert.equal(fs.existsSync(bad),false);
    await assert.rejects(cachedFanoutRules(args({file:path.join(dir,'unbound.json'),acquireNative:async()=>{throw Error('binding failed');}})),/binding failed/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('不完整实际观察不读缓存；未声明出口时没有额外原生调用',async()=>{
  await assert.rejects(cachedFanoutRules(args({file:'not-used',board:{...f.board,readIntegrity:{complete:false}}})),/不完整/);
  assert.equal((await cachedFanoutRules(args({file:'not-used',board:{components:[]},rules:{...f.rules,signalFanout:false,groundAccess:false},acquireNative:()=>{throw Error('unneeded');}}))).cache,'DISABLED');
});

test('真实板关闭可选预留时仍取得原生孔绑定，后续铜箔动作复用缓存',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-hole-cache-')),file=path.join(dir,'plan.json');
  const circuit=structuredClone(f.circuit);circuit.pcb.signalFanout=false;circuit.pcb.groundAccess=false;
  const rules={...f.rules,signalFanout:false,groundAccess:false};let acquisitions=0;
  try{
    const first=await cachedFanoutRules(args({rules,circuit,file,acquireNative:async()=>{acquisitions++;return f.raw;}}));
    assert.equal(first.cache,'MISS');assert.equal(acquisitions,1);
    assert.equal(first.rules.fanoutBinding.nativeHoleGeometry.supported,true);
    assert.equal(first.rules.fanoutBinding.plan,null);assert.equal(first.rules.fanoutBinding.groundAccessPlan,null);
    const board=structuredClone(f.board);board.lines=[{net:'SIGNAL_1',layerId:1,x1:10,y1:10,x2:20,y2:20,widthMil:8}];
    const second=await cachedFanoutRules(args({board,rules,circuit,file,acquireNative:async()=>{throw Error('unexpected acquisition');}}));
    assert.equal(second.cache,'HIT');assert.equal(acquisitions,1);
    for(const change of [b=>b.components[0].x++,b=>b.components[0].componentId='changed-native-component']){
      const board=structuredClone(f.board);change(board);
      assert.equal(readCachedFanoutRules({taskId,board,rules,circuit,file}),null);
    }
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('独立Node命令可以复用派生缓存；不依赖同进程全局内存',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-cache-')),file=path.join(dir,'plan.json');
  try{
    await cachedFanoutRules(args({file}));
    const code=`import {realFanoutFixture} from './05-tests/interactive/real-fanout-fixture.mjs';
      import {cachedFanoutRules} from './02-pcb-generator/assets/runtime/interactive/fanout-cache.mjs';
      const r=await cachedFanoutRules({taskId:'cache-fixture',...realFanoutFixture(),file:process.argv[1],acquireNative:()=>{throw Error('unexpected native acquisition');}});
      console.log(r.cache);`;
    const child=spawnSync(process.execPath,['--input-type=module','-e',code,file],{encoding:'utf8',windowsHide:true,env:nodeEnv()});
    assert.equal(child.status,0,child.stderr);assert.equal(child.stdout.trim(),'HIT');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
