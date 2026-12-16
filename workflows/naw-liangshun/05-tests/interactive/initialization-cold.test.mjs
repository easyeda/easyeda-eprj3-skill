import test from 'node:test';
import assert from 'node:assert/strict';
import { coldInitializationBaseline, verifyInitializationStackup } from '../../02-pcb-generator/assets/runtime/interactive/initialization-cold.mjs';

const closed=sessionId=>({ok:true,closed:true,sessionId,raw:{status:'closed',sessionId}});
function board(layers=4) {
  const ids=layers===4?[1,15,16,2]:[1,2];
  return {copperLayers:layers,components:[{ref:'PORT'}],readIntegrity:{complete:true},
    nativeStackup:{unit:'mil',totalThickness:60,layers:ids.map(layerId=>({layerId,kind:'copper',thickness:1.378}))}};
}
function lifecycle(overrides={}) {
  const calls=[],deps={importResult:{saved:true,componentCount:1},writerSessionId:'writer',setup:{layers:4},
    closeWriter:async()=>{calls.push('close-writer');return closed('writer');},
    openCold:async()=>{calls.push('open-cold');return {ok:true,sessionId:'cold',reused:false};},
    readCold:async()=>{calls.push('read-cold');return {ok:true,board:board()};},
    closeCold:async opened=>{calls.push('close-cold');return closed(opened.sessionId);},...overrides};
  return {calls,deps,run:()=>coldInitializationBaseline(deps)};
}

test('initialization stackup validates physical copper identities for both supported layer counts',()=>{
  for(const layers of [2,4]) {
    const b=board(layers);assert.equal(verifyInitializationStackup(b,{layers}).ok,true);
    b.nativeStackup.layers.reverse();assert.equal(verifyInitializationStackup(b,{layers}).ok,true);
  }
});

test('a four-layer counter with the old two-layer stackup cannot establish the initial baseline',()=>{
  const b=board();b.nativeStackup=board(2).nativeStackup;
  const result=verifyInitializationStackup(b,{layers:4});
  assert.equal(result.ok,false);
  assert.deepEqual(result.checks[1].actual,[1,2]);
});

test('stackup readback refuses missing duplicate extra invalid or unsupported copper facts',()=>{
  for(const change of [
    b=>delete b.nativeStackup,b=>b.copperLayers=2,b=>b.nativeStackup.layers.pop(),
    b=>b.nativeStackup.layers.push({...b.nativeStackup.layers[0]}),
    b=>b.nativeStackup.layers[1].layerId=17,b=>b.nativeStackup.layers[0].thickness=0,
    b=>b.nativeStackup.unit='unknown',b=>b.nativeStackup.totalThickness=null,
  ]) {const b=board();change(b);assert.equal(verifyInitializationStackup(b,{layers:4}).ok,false);}
  assert.equal(verifyInitializationStackup(board(),{layers:null}).ok,false);
});

test('the revision-zero board comes only from a fresh session after confirmed writer close',async()=>{
  const f=lifecycle(),result=await f.run();
  assert.equal(result.ok,true);assert.equal(result.sessionId,'cold');
  assert.deepEqual(result.board.nativeStackup.layers.map(layer=>layer.layerId),[1,15,16,2]);
  assert.deepEqual(f.calls,['close-writer','open-cold','read-cold']);
});

test('a pending writer close cannot start the cold reader',async()=>{
  let finishClose,started;
  const entered=new Promise(resolve=>{started=resolve;}),f=lifecycle({closeWriter:()=>new Promise(resolve=>{finishClose=resolve;started();})});
  const running=f.run();await entered;assert.deepEqual(f.calls,[]);
  finishClose(closed('writer'));const result=await running;
  assert.equal(result.ok,true);assert.deepEqual(f.calls,['open-cold','read-cold']);
});

test('an unconfirmed save or close never starts a fresh session',async()=>{
  for(const overrides of [
    {importResult:{saved:false,componentCount:1}},
    {closeWriter:async()=>({ok:true,closed:true,sessionId:'writer',raw:{status:'running',sessionId:'writer'}})},
    {closeWriter:async()=>closed('other')},
    {closeWriter:async()=>{throw Error('close unknown');}},
  ]) {const f=lifecycle(overrides),result=await f.run();assert.equal(result.ok,false);assert.equal(f.calls.includes('open-cold'),false);}
});

test('reused or same-session opens never produce a baseline or claim the session as newly owned',async()=>{
  for(const opened of [{ok:true,sessionId:'cold',reused:true},{ok:true,sessionId:'writer',reused:false}]) {
    const f=lifecycle({openCold:async()=>opened}),result=await f.run();
    assert.equal(result.ok,false);assert.equal(result.code,'READBACK_MISMATCH');
    assert.equal(f.calls.includes('read-cold'),false);assert.equal(f.calls.includes('close-cold'),false);
  }
});

test('failed incomplete or mismatching cold readback closes the new session without a baseline',async()=>{
  for(const readCold of [
    async()=>({ok:false,message:'read failed'}),async()=>{throw Error('renderer read failed');},
    async()=>({ok:true,board:{...board(),readIntegrity:{complete:false}}}),
    async()=>({ok:true,board:{...board(),components:[]}}),
    async()=>({ok:true,board:{...board(),nativeStackup:board(2).nativeStackup}}),
  ]) {
    const f=lifecycle({readCold}),result=await f.run();
    assert.equal(result.ok,false);assert.equal(result.board,undefined);
    assert.equal(result.coldSessionClose.closed,true);assert.equal(f.calls.at(-1),'close-cold');
  }
});

test('a failed cold open closes its known or recovered new session before returning',async()=>{
  for(const overrides of [
    {openCold:async()=>({ok:false,sessionId:'cold',message:'not ready'})},
    {openCold:async()=>{throw Error('readiness threw');},recoverOpenedSession:async()=>({sessionId:'cold',closedAt:null})},
  ]) {
    const f=lifecycle(overrides),result=await f.run();
    assert.equal(result.ok,false);assert.equal(result.coldSessionClose.closed,true);
    assert.equal(f.calls.includes('read-cold'),false);
  }
});

test('unsettled failure cleanup requires recovery and cannot expose a usable baseline',async()=>{
  const f=lifecycle({readCold:async()=>({ok:false}),closeCold:async()=>({ok:false,closed:false})});
  const result=await f.run();assert.equal(result.ok,false);assert.equal(result.code,'RECOVERY_REQUIRED');
  assert.equal(result.board,undefined);assert.equal(result.auditFailure.ok,false);
});
