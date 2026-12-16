import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {placementOnlyDeclaration,placementOnlyResult} from '../../02-pcb-generator/assets/runtime/interactive/placement-only.mjs';
import {buildInitialization,verifyInitialization} from '../../02-pcb-generator/assets/runtime/interactive/initialization.mjs';
import {coldInitializationBaseline,verifyInitializationStackup} from '../../02-pcb-generator/assets/runtime/interactive/initialization-cold.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

const target=()=>({unit:'mm',totalThickness:.8,basis:'all-physical-layers',source:'Original explicit user target; process basis pending'});
const failed=()=>({ok:false,checks:[{rule:'OTHER_REQUIRED_GATE',status:'PASS'},
  {rule:'BOARD_THICKNESS',status:'FAIL',actualMil:66.68,declaration:target(),reason:'Cold measured thickness differs'}]});
const closed=sessionId=>({ok:true,closed:true,sessionId,raw:{status:'closed',sessionId}});

function fixture(t,{taskId='placement-scope-test',authorization={}}={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-placement-only-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'authorization.json');
  const record={schema:'pcb-placement-only-authorization/v1',taskId,
    source:'User explicitly authorized a placement-only stage gate repair',scope:'placement-only',
    deferredRules:['BOARD_THICKNESS'],boardThickness:target(),...authorization};
  fs.writeFileSync(file,JSON.stringify(record));
  const pcb={boardThickness:target(),placementOnly:{authorizationFile:file,authorizationSha256:sha256(fs.readFileSync(file))}};
  return {dir,file,record,pcb,taskId,reseal(value=record){fs.writeFileSync(file,JSON.stringify(value));pcb.placementOnly.authorizationSha256=sha256(fs.readFileSync(file));}};
}

function board(layers=4) {
  const ids=layers===4?[1,15,16,2]:[1,2];
  const physical=ids.flatMap((layerId,index)=>[
    {layerId,layerType:layerId===1?'TOP':layerId===2?'BOTTOM':'SIGNAL',kind:'copper',thickness:1.378},
    ...(index<ids.length-1?[{layerId:361+index,layerType:'SUBSTRATE',kind:'dielectric',thickness:20}]:[]),
  ]);
  return {copperLayers:layers,readIntegrity:{complete:true},components:[{ref:'R1',x:10,y:20,rotationDeg:0,layerId:1}],
    lines:[],vias:[],pours:[],solidFills:[],nativeStackup:{source:'PCB_Layer.getStackup',unit:'mil',layers:physical,
      totalThickness:physical.reduce((sum,layer)=>sum+layer.thickness,0)}};
}

test('absent authorization preserves existing strict results without extra metadata',()=>{
  const result=failed();assert.equal(placementOnlyDeclaration({boardThickness:target()}),null);
  assert.equal(placementOnlyResult({boardThickness:target()},result,board()),result);
  assert.equal(verifyInitializationStackup(board(),{layers:4,boardThickness:target()}).ok,false);
});

test('authorization binds current file bytes, task, source and the complete original thickness requirement',t=>{
  const f=fixture(t),binding=placementOnlyDeclaration(f.pcb,{taskId:f.taskId});
  assert.equal(binding.schema,'pcb-placement-only-binding/v1');
  assert.equal(binding.scope,'placement-only');assert.equal(binding.taskId,f.taskId);
  assert.equal(binding.authorizationFile,f.file);assert.equal(binding.authorizationSha256,f.pcb.placementOnly.authorizationSha256);
  assert.deepEqual(binding.boardThickness,target());assert.deepEqual(binding.deferredRules,['BOARD_THICKNESS']);
  f.pcb.placementOnly.authorizationSha256=f.pcb.placementOnly.authorizationSha256.toUpperCase();
  assert.equal(placementOnlyDeclaration(f.pcb,{taskId:f.taskId}).authorizationSha256,binding.authorizationSha256);
  assert.throws(()=>placementOnlyDeclaration(f.pcb,{taskId:'other-task'}),/taskId/);
});

test('missing files, changed bytes, relative paths, malformed hashes and malformed JSON are refused',t=>{
  for(const mutate of [
    f=>fs.unlinkSync(f.file),f=>fs.appendFileSync(f.file,' '),
    f=>f.pcb.placementOnly.authorizationFile='relative-authorization.json',
    f=>f.pcb.placementOnly.authorizationSha256='0'.repeat(64),
    f=>f.pcb.placementOnly.authorizationSha256='x'.repeat(64),
    f=>{fs.writeFileSync(f.file,'{');f.pcb.placementOnly.authorizationSha256=sha256(fs.readFileSync(f.file));},
    f=>f.pcb.placementOnly.extra=true,f=>f.pcb.placementOnly=null,
  ]) {
    const f=fixture(t);mutate(f);
    assert.throws(()=>placementOnlyDeclaration(f.pcb,{taskId:f.taskId}),error=>error.code==='CONSTRAINT_VIOLATION');
  }
});

test('a correctly hashed file cannot widen scope, omit provenance or replace original thickness',t=>{
  for(const mutation of [
    a=>a.schema='other',a=>a.taskId='',a=>a.source=' ',a=>a.scope='routing',
    a=>a.deferredRules=[],a=>a.deferredRules.push('NATIVE_DRC'),
    a=>a.boardThickness.totalThickness=1.6,a=>a.boardThickness.source='Replacement rationale',
    a=>delete a.boardThickness,
  ]) {
    const f=fixture(t);mutation(f.record);f.reseal();
    assert.throws(()=>placementOnlyDeclaration(f.pcb,{taskId:f.taskId}),error=>error.code==='CONSTRAINT_VIOLATION');
  }
  const f=fixture(t);delete f.pcb.boardThickness;
  assert.throws(()=>placementOnlyDeclaration(f.pcb,{taskId:f.taskId}),/boardThickness/);
});

test('only thickness FAIL or NOT_VERIFIED is deferred and every original check remains unchanged',t=>{
  const f=fixture(t);
  for(const status of ['FAIL','NOT_VERIFIED']) {
    const original=failed();original.checks[1].status=status;
    const before=structuredClone(original),result=placementOnlyResult(f.pcb,original,board(),{taskId:f.taskId});
    assert.equal(result.ok,true);assert.equal(result.strictOk,false);
    assert.equal(result.scopeStatus,'PLACEMENT_ONLY_NOT_VERIFIED');
    assert.deepEqual(result.checks,before.checks);assert.deepEqual(result.deferredChecks,[before.checks[1]]);
    assert.deepEqual(original,before);
  }
  const doubled=failed();doubled.checks.push({...doubled.checks[1],status:'NOT_VERIFIED',reason:'Source/getter binding differs'});
  const result=placementOnlyResult(f.pcb,doubled,board(),{taskId:f.taskId});
  assert.equal(result.ok,true);assert.equal(result.deferredChecks.length,2);
  assert.deepEqual(result.checks,doubled.checks);
});

test('strictly passing placement still retains the placement-only restriction',t=>{
  const f=fixture(t),result=placementOnlyResult(f.pcb,{ok:true,checks:[{rule:'BOARD_THICKNESS',status:'PASS'}]},board(),{taskId:f.taskId});
  assert.equal(result.ok,true);assert.equal(result.strictOk,true);
  assert.equal(result.scopeStatus,'PLACEMENT_ONLY_NOT_VERIFIED');assert.deepEqual(result.deferredChecks,[]);
});

test('any other failed or missing strict gate stays rejected',t=>{
  const f=fixture(t);
  for(const change of [
    r=>r.checks[0].status='FAIL',r=>r.checks[0].status='NOT_VERIFIED',
    r=>r.checks[1].status='PENDING',r=>r.checks=[],r=>r.checks[1].rule='COPPER_COUNT',
  ]) {
    const original=failed();change(original);
    const result=placementOnlyResult(f.pcb,original,board(),{taskId:f.taskId});
    assert.equal(result.ok,false);assert.deepEqual(result.deferredChecks,[]);
  }
});

test('incomplete readback, unsupported layers, missing inventories and any copper defeat deferral',t=>{
  const f=fixture(t);
  for(const change of [
    b=>b.readIntegrity.complete=false,b=>delete b.readIntegrity,b=>b.components=[],
    b=>b.copperLayers=6,b=>b.copperLayers=[1,2,15,15],b=>delete b.copperLayers,
    ...['lines','vias','pours','solidFills'].flatMap(key=>[b=>b[key].push({id:'existing'}),b=>delete b[key]]),
  ]) {
    const b=board();change(b);
    const result=placementOnlyResult(f.pcb,failed(),b,{taskId:f.taskId});
    assert.equal(result.ok,false,change.toString());assert.equal(result.strictOk,false);
    assert.equal(result.checks.some(check=>check.rule.startsWith('PLACEMENT_ONLY_')&&check.status==='FAIL'),true);
    assert.deepEqual(result.deferredChecks,[]);
  }
  for(const copperLayers of [2,4,[1,2],[1,2,15,16]]) {
    const b=board();b.copperLayers=copperLayers;
    assert.equal(placementOnlyResult(f.pcb,failed(),b,{taskId:f.taskId}).ok,true);
  }
});

test('initialization preserves the original target and explicit authorization, then keeps native failures',t=>{
  const f=fixture(t),setup=buildInitialization({pcb:{...f.pcb,layers:4,positions:{R1:[10,20]},rotations:{R1:0}}},{taskId:f.taskId});
  assert.deepEqual(setup.boardThickness,target());assert.deepEqual(setup.placementOnly,f.pcb.placementOnly);assert.equal(setup.taskId,f.taskId);
  const result=verifyInitialization(board(),setup);
  assert.equal(result.ok,true);assert.equal(result.strictOk,false);
  assert.equal(result.checks.find(check=>check.rule==='BOARD_THICKNESS').status,'FAIL');
  const mismatch=board();mismatch.components[0].x++;
  assert.equal(verifyInitialization(mismatch,setup).ok,false);
  assert.throws(()=>buildInitialization({pcb:f.pcb},{taskId:'another-task'}),/taskId/);
});

test('changed or removed authorization is checked again during initialization and cold validation',t=>{
  const f=fixture(t),setup=buildInitialization({pcb:{...f.pcb,layers:4}},{taskId:f.taskId});
  fs.appendFileSync(f.file,' ');
  assert.throws(()=>verifyInitialization(board(),setup),/hash changed/);
  assert.throws(()=>verifyInitializationStackup(board(),setup),/hash changed/);
  fs.unlinkSync(f.file);
  assert.throws(()=>verifyInitialization(board(),setup),/cannot be read/);
});

test('fresh cold baseline admits only thickness failure and returns the limited scope with its failed evidence',async t=>{
  const f=fixture(t),setup=buildInitialization({pcb:{...f.pcb,layers:4}},{taskId:f.taskId}),calls=[];
  const result=await coldInitializationBaseline({importResult:{saved:true,componentCount:1},writerSessionId:'writer',setup,
    closeWriter:async()=>{calls.push('close-writer');return closed('writer');},
    openCold:async()=>{calls.push('open-cold');return {ok:true,sessionId:'cold',reused:false};},
    readCold:async()=>{calls.push('read-cold');return {ok:true,board:board()};},
    closeCold:async()=>{calls.push('close-cold');return closed('cold');}});
  assert.equal(result.ok,true);assert.equal(result.strictOk,false);assert.equal(result.scopeStatus,'PLACEMENT_ONLY_NOT_VERIFIED');
  assert.equal(result.deferredChecks[0].status,'FAIL');assert.equal(result.stackupCheck.strictOk,false);
  assert.deepEqual(calls,['close-writer','open-cold','read-cold']);
});

test('authorized cold baseline still refuses other layer errors, copper and incomplete boards',async t=>{
  const f=fixture(t),setup=buildInitialization({pcb:{...f.pcb,layers:4}},{taskId:f.taskId});
  for(const change of [b=>b.copperLayers=2,b=>b.nativeStackup.layers.find(layer=>layer.kind==='copper').thickness=0,
    b=>b.lines.push({id:'track'}),b=>b.readIntegrity.complete=false]) {
    const b=board();change(b);let didClose=false;
    const result=await coldInitializationBaseline({importResult:{saved:true,componentCount:1},writerSessionId:'writer',setup,
      closeWriter:async()=>closed('writer'),openCold:async()=>({ok:true,sessionId:'cold',reused:false}),
      readCold:async()=>({ok:true,board:b}),closeCold:async()=>{didClose=true;return closed('cold');}});
    assert.equal(result.ok,false,change.toString());assert.equal(result.board,undefined);assert.equal(didClose,true);
  }
});

test('invalid authorization rejects before any cold lifecycle call',async t=>{
  const f=fixture(t),setup=buildInitialization({pcb:{...f.pcb,layers:4}},{taskId:f.taskId});
  fs.appendFileSync(f.file,' ');let called=false;
  await assert.rejects(()=>coldInitializationBaseline({setup,closeWriter:async()=>{called=true;return closed('writer');}}),/hash changed/);
  assert.equal(called,false);
});
