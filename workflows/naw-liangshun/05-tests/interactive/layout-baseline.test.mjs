import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {assertLayoutBaselineRefreshAllowed,isolatedLayoutBaselineProof,verifyLayoutBaselineBoard,refreshLayoutBaseline} from '../../02-pcb-generator/assets/runtime/interactive/layout-baseline.mjs';
import {writeState,requireState,taskDirs,geometryHash,readOperations,appendOperation} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {layoutFingerprint,routingPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {copyAndIsolate} from '../../02-pcb-generator/scripts/from-project.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {realFanoutFixture} from './real-fanout-fixture.mjs';

let serial=0;
function fixture(){
  const id='test-baseline-'+process.pid+'-'+serial++,dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-layout-baseline-'));
  const parent=path.join(dir,'parent'),current=path.join(dir,'current'),f=realFanoutFixture(),old=f.board;
  fs.mkdirSync(path.join(parent,'pcb'),{recursive:true});
  const uuid=f.raw.docs.find(d=>d.docType==='PCB').meta.uuid,native=path.join(parent,'pcb','PCB1.epcb2'),index=path.join(parent,'parent.eprj3');
  fs.copyFileSync(f.file,native);
  fs.writeFileSync(index,JSON.stringify({name:'parent',default_sheet:'1111111111111111',profile:{boards:{},schematics:{'2222222222222222':{uuid:'2222222222222222'}},sheets:{'1111111111111111':{}},pcbs:{[uuid]:{uuid}}}}));
  const bindings={sourceHash:'source',netlistSha256:'netlist',constraintsSha256:'constraints'},review={schema:'pcb-layout-review/v1',reviewId:'layout-parent',revision:7,
    layoutFingerprint:layoutFingerprint(old),bindings,projectPath:index,coordinatesPath:path.join(parent,'layout-review.json'),files:[index,native].map(file=>({path:file,sha256:sha256(fs.readFileSync(file))}))};
  fs.writeFileSync(review.coordinatesPath,JSON.stringify({...review,board:old}));
  copyAndIsolate(parent,current,id);
  const state={status:'READY',revision:7,geometryHash:geometryHash(old),bindings:{...bindings,projectPath:path.join(current,id+'.eprj3'),targetDir:current},
    branchedFrom:{taskId:'parent',revision:7,at:'2026-11-05T00:00:00.000Z',savedLayoutId:review.reviewId},workflow:{stage:'LAYOUT',reviewRequired:true,currentReview:review,routingApproval:null}};
  const raw=nativePcbGeometry(path.join(current,'pcb','PCB1.epcb2')),board=structuredClone(old);
  board.project.pcbUuid=raw.docs.find(d=>d.docType==='PCB').meta.uuid;
  board.nativeStackup={unit:'mil',totalThickness:board.copperLayers,layers:raw.copperLayers.map(layerId=>({layerId,kind:'copper',thickness:1}))};
  for(const c of board.components)for(const p of c.pads){const source=raw.pads.find(r=>r.ref===c.ref&&String(r.num)===p.padNumber);p.nativeMechanical={fields:{primitiveId:source.id,parentId:c.componentId}};}
  writeState(id,state);
  return {id,dir,parent,current,state,old,board,raw,review,cleanup:()=>{
    assert.ok(dir.startsWith(path.join(os.tmpdir(),'pcb-layout-baseline-')));fs.rmSync(dir,{recursive:true,force:true});
    const task=taskDirs(id).base;assert.ok(task.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(task,{recursive:true,force:true});
  }};
}

test('baseline refresh accepts only an exact UUID-isolated project and retains new native facts',()=>{
  const f=fixture();try{
    assert.equal(assertLayoutBaselineRefreshAllowed(f.state,[]).reviewId,f.review.reviewId);
    const proof=isolatedLayoutBaselineProof(f.id,f.state);assert.equal(proof.files.length,3);assert.equal(proof.sourceReviewId,f.review.reviewId);
    const result=verifyLayoutBaselineBoard(f.board,f.raw,{board:f.old});assert.equal(result.pads,f.raw.pads.length);assert.deepEqual(result.nativeStackup,f.board.nativeStackup);
  }finally{f.cleanup();}
});

for(const [name,mutate] of [
  ['copper',s=>{s.workflow.routingApproval={approved:true};}],['stage',s=>{s.workflow.stage='ROUTING';}],
  ['revision',s=>{s.revision++;}],['source review',s=>{s.branchedFrom.savedLayoutId='other';}],
  ['untracked origin',s=>{delete s.branchedFrom.at;}],['repeated refresh',s=>{s.layoutBaselineRefresh={};}],
])test('baseline refresh rejects '+name,()=>{const f=fixture();try{mutate(f.state);assert.throws(()=>assertLayoutBaselineRefreshAllowed(f.state,[]),/基线刷新/);}finally{f.cleanup();}});

test('any geometry dispatch in the branch, including malformed timestamps, rejects refresh',()=>{
  const f=fixture();try{for(const at of ['2026-11-05T00:00:00.000Z','invalid',undefined])assert.throws(()=>assertLayoutBaselineRefreshAllowed(f.state,[{kind:'geometry-dispatch',at}]),/对账/);}
  finally{f.cleanup();}
});

for(const [name,mutate] of [
  ['native body',f=>fs.appendFileSync(path.join(f.current,'pcb','PCB1.epcb2'),'\n')],
  ['index',f=>{const file=f.state.bindings.projectPath,value=JSON.parse(fs.readFileSync(file));value.name='other';fs.writeFileSync(file,JSON.stringify(value));}],
  ['extra file',f=>fs.writeFileSync(path.join(f.current,'unexpected.epcb2'),'extra')],
  ['archive hash',f=>fs.appendFileSync(path.join(f.parent,'pcb','PCB1.epcb2'),'\n')],
])test('baseline source proof rejects changed '+name,()=>{const f=fixture();try{mutate(f);assert.throws(()=>isolatedLayoutBaselineProof(f.id,f.state));}finally{f.cleanup();}});

for(const [name,mutate] of [
  ['incomplete read',b=>{b.readIntegrity.complete=false;}],['copper',b=>{b.lines.push({id:'unexpected'});}],
  ['duplicate component',b=>{b.components[1].componentId=b.components[0].componentId;}],
  ['duplicate pad',b=>{b.components[0].pads[0].nativeMechanical.fields.primitiveId=b.components[1].pads[0].nativeMechanical.fields.primitiveId;}],
  ['pad parent',b=>{b.components[0].pads[0].nativeMechanical.fields.parentId='other';}],
  ['pad number',b=>{b.components[0].pads[0].padNumber='unexpected';}],
  ['pad net',b=>{b.components[0].pads[0].net='unexpected';}],
  ['through classification',b=>{b.components[0].pads[0].through=!b.components[0].pads[0].through;}],
  ['missing stackup',b=>{delete b.nativeStackup;}],['invalid total',b=>{b.nativeStackup.totalThickness+=1;}],
])test('baseline board proof rejects '+name,()=>{const f=fixture();try{mutate(f.board);assert.throws(()=>verifyLayoutBaselineBoard(f.board,f.raw,{board:f.old}));}finally{f.cleanup();}});

test('existing native stackup facts cannot be replaced through the refresh entry',()=>{
  const f=fixture();try{const prior={...f.old,nativeStackup:structuredClone(f.board.nativeStackup)};prior.nativeStackup.layers[0].thickness+=1;
    assert.throws(()=>verifyLayoutBaselineBoard(f.board,f.raw,{board:prior}),/叠层事实/);
  }finally{f.cleanup();}
});

test('refresh closes before cold open, advances revision, clears routing permission and preserves archive',async()=>{
  const f=fixture(),calls=[];try{
    const before=fs.readFileSync(f.review.coordinatesPath),r=await refreshLayoutBaseline(f.id,{
      readBoard:async()=>{calls.push('read');return {ok:true,board:structuredClone(f.board)};},
      closeWriterSession:async()=>{calls.push('close');return {ok:true};},
      openWriterSession:async()=>{calls.push('open');return {ok:true,reused:false};},
    });
    assert.equal(r.ok,true);assert.deepEqual(calls,['read','close','open','read','close']);
    const state=requireState(f.id);assert.equal(state.revision,8);assert.equal(state.geometryHash,geometryHash(f.board));
    assert.equal(state.workflow.stage,'LAYOUT');assert.equal(state.workflow.currentReview,null);assert.equal(routingPermission(state,f.board).allowed,false);
    assert.deepEqual(fs.readFileSync(f.review.coordinatesPath),before);assert.equal(readOperations(f.id).filter(o=>o.kind==='geometry-dispatch').length,0);
    assert.equal(readOperations(f.id).at(-1).kind,'layout-baseline-refresh');
    await assert.rejects(refreshLayoutBaseline(f.id),/基线刷新/);
  }finally{f.cleanup();}
});

for(const failure of ['writer close','cold source change','cold read','open failed','open threw','reused session','cold close'])test('failed '+failure+' preserves the old baseline with rejection evidence',async()=>{
  const f=fixture();let closes=0,reads=0;try{
    await assert.rejects(refreshLayoutBaseline(f.id,{
      readBoard:async()=>({ok:!(failure==='cold read'&&++reads===2),board:structuredClone(f.board)}),
      closeWriterSession:async()=>{closes++;if(failure==='cold source change'&&closes===1)fs.appendFileSync(path.join(f.current,'pcb','PCB1.epcb2'),'\n');return {ok:!(failure==='writer close'&&closes===1||failure==='cold close')};},
      openWriterSession:async()=>{if(failure==='open threw')throw Error('renderer startup failed');return {ok:failure!=='open failed',reused:failure==='reused session'};},
    }));
    assert.equal(requireState(f.id).revision,7);assert.equal(requireState(f.id).geometryHash,f.state.geometryHash);
    const record=readOperations(f.id).at(-1);assert.equal(record.kind,'layout-baseline-refresh-rejected');
    assert.equal(JSON.parse(fs.readFileSync(path.join(taskDirs(f.id).evidenceDir,record.evidence))).writeDispatched,false);
    if(['open failed','open threw'].includes(failure))assert.equal(closes,2);
  }finally{f.cleanup();}
});

test('unsettled writes block baseline refresh before any session calls',async()=>{
  const f=fixture();try{appendOperation(f.id,{kind:'prepare',operationId:'unsettled'});await assert.rejects(refreshLayoutBaseline(f.id),/未结算/);assert.equal(requireState(f.id).revision,7);}
  finally{f.cleanup();}
});
