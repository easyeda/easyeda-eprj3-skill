import test from 'node:test';
import assert from 'node:assert/strict';
import {savedReadbackRefreshProof,machineSerializationEqual,nativeLineSerializationEqual} from '../../02-pcb-generator/assets/runtime/interactive/readback-refresh.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
function fixture(){
 const taskId='precision-commit-48',before={readIntegrity:{complete:true},copperLayers:4,components:[{ref:'PART',componentId:'c',x:100,y:200,rotationDeg:0,layerId:1,pads:[]}],
  outline:{bbox:{x0:0,y0:0,x1:2000,y1:500}},lines:[{id:'old',net:'SIGNAL',layerId:1,x1:10,y1:20,x2:1825.7549999999997,y2:20,widthMil:8}],vias:[],pours:[],solidFills:[]};
 const request={schema:'pcb-interactive-action/v1',taskId,attemptId:'attempt',operationId:'op-2',observedRevision:1,action:'connect_path',parameters:{net:'OTHER',widthMil:8,unit:'mil',segments:[{net:'OTHER',layerId:2,x1:100,y1:100,x2:120,y2:120,widthMil:8}]},intent:{reason:'Independent additive test line'}};
 const expected={...structuredClone(before),lines:[...structuredClone(before.lines),{id:'new',net:'OTHER',layerId:2,x1:100,y1:100,x2:120,y2:120,widthMil:8}]},actual=structuredClone(expected);actual.lines[0].x2=1825.755;
 const requestHash=actionRequestHash(request),created=[{kind:'line',id:'new'}],done={finished:true,ok:true,rolledBack:false,taskId,operationId:'op-2',requestHash,dispatchId:'dispatch',created};
 const prepare={kind:'prepare',operationId:'op-2',observedRevision:1,requestHash,dispatchId:'dispatch',beforeEvidence:'before',executionFinished:'done',beforePhysicalHash:physicalHash(before)};
 const commit={kind:'commit',operationId:'op-2',observedRevision:1,committedRevision:2,requestHash,evidence:'result',afterPhysicalHash:physicalHash(expected),diff:{createdLineIds:['new'],createdViaIds:[],mergedExistingCopper:false,undoSafe:true}};
 const result={request,verify:{ok:true},act:{ok:true,created}},state={status:'ACTIVE',revision:2,lastSavedRevision:2,geometryHash:geometryHash(expected),lastSavedAt:'saved',bindings:{projectPath:'project.eprj3'}};
 const save={ok:true,saveReturned:true,revision:2,at:'saved',projectPath:'project.eprj3',counts:{components:1,lines:2,vias:0,pours:0},fileHashes:[{path:'native',sha256:'hash'}]};
 const args={taskId,state,actual,done,save,operations:[prepare,{kind:'dispatch',operationId:'op-2',dispatchId:'dispatch'},commit],readEvidence:n=>n==='before'?{request,board:before}:result};
 return {args,before,expected,request,prepare,commit,result};
}
test('only a complete exact latest saved creation can prove machine serialization drift',()=>{
 const f=fixture(),before=structuredClone(f.args.actual),r=savedReadbackRefreshProof(f.args);
 assert.equal(r.machineSerializationOnly,true);assert.equal(r.nativePrecisionGeometryEqual,true);
 assert.notEqual(r.beforeGeometryHash,r.afterGeometryHash);assert.deepEqual(f.args.actual,before);
});
for(const [name,change]of [
 ['physical coordinate movement',f=>{f.args.actual.lines[0].x2+=.000001;}],
 ['changed net',f=>{f.args.actual.lines[0].net='different';}],
 ['changed width',f=>{f.args.actual.lines[0].widthMil=7;}],
 ['changed component',f=>{f.args.actual.components[0].rotationDeg=90;}],
 ['changed via inventory',f=>{f.args.actual.vias.push({id:'extra'});}],
 ['new duplicated line',f=>{f.args.actual.lines.push({...f.args.actual.lines[1],id:'duplicate'});}],
 ['missing line',f=>{f.args.actual.lines.pop();}],
 ['missing completion',f=>{f.args.done.finished=false;}],
 ['wrong dispatch',f=>{f.args.done.dispatchId='other';}],
 ['unowned created object',f=>{f.commit.diff.createdLineIds=['other'];}],
 ['merged creation',f=>{f.commit.diff.mergedExistingCopper=true;}],
 ['wrong committed physical hash',f=>{f.commit.afterPhysicalHash='other';}],
 ['stale revision',f=>{f.args.state.revision++;}],
 ['unsaved revision',f=>{f.args.state.lastSavedRevision--;}],
 ['save failed',f=>{f.args.save.ok=false;}],
 ['incomplete actual read',f=>{f.args.actual.readIntegrity.complete=false;}],
 ['wrong original request',f=>{f.request.parameters.widthMil=7;}],
 ['pending write',f=>{f.args.operations.push({kind:'prepare',operationId:'pending'});}]
])test('saved readback refresh refuses '+name,()=>{const f=fixture();change(f);assert.throws(()=>savedReadbackRefreshProof(f.args));});
test('machine precision comparison preserves structure and refuses material tolerance',()=>{
 assert.equal(machineSerializationEqual({x:3802.620000000001},{x:3802.62}),true);
 for(const b of [{x:3802.620001},{x:3802.62,y:0},{x:'3802.62'},{}])assert.equal(machineSerializationEqual({x:3802.62},b),false);
});

function precisionFixture(){
 const f=fixture();f.before.lines[0].x2=1825.75496;f.expected.lines[0].x2=1825.75496;
 f.expected.lines[1].x2=120.00000000000001;
 f.prepare.beforePhysicalHash=physicalHash(f.before);f.commit.afterPhysicalHash=physicalHash(f.expected);
 f.args.state.geometryHash=geometryHash(f.expected);f.result.verify.diff=f.commit.diff;
 f.commit.at='2026-12-10T05:12:40.937Z';f.args.save.at='2026-12-10T05:13:09.671Z';f.args.state.lastSavedAt=f.args.save.at;
 f.args.committedReadback={schema:'pcb-current-connectivity-audit/v1',taskId:f.args.taskId,revision:2,
  geometryHash:f.args.state.geometryHash,at:'2026-12-10T05:13:06.558Z',board:structuredClone(f.expected)};
 return f;
}
test('native precision scope proves the exact committed board before serializing LINE coordinates',()=>{
 const f=precisionFixture(),before=structuredClone(f.args.actual),r=savedReadbackRefreshProof(f.args);
 assert.equal(r.nativeLineSerializationOnly,true);assert.equal(r.machineSerializationOnly,false);
 assert.equal(r.nativePrecisionGeometryEqual,true);assert.deepEqual(f.args.actual,before);
 const oldScope={...f.args};delete oldScope.committedReadback;assert.throws(()=>savedReadbackRefreshProof(oldScope));
});
for(const [name,change]of [
 ['different task',f=>f.args.committedReadback.taskId='other'],
 ['different revision',f=>f.args.committedReadback.revision++],
 ['different hash',f=>f.args.committedReadback.geometryHash='other'],
 ['readback predates commit',f=>f.args.committedReadback.at='2026-12-10T05:12:40.000Z'],
 ['readback follows save',f=>f.args.committedReadback.at='2026-12-10T05:13:10.000Z'],
 ['unbound original geometry',f=>f.args.committedReadback.board.lines[0].x2+=.000001],
 ['incomplete original read',f=>f.args.committedReadback.board.readIntegrity.complete=false],
 ['changed cold component',f=>f.args.actual.components[0].x+=.000001],
 ['changed cold width',f=>f.args.actual.lines[0].widthMil+=.000001],
 ['noncanonical same-cell coordinate',f=>f.args.actual.lines[0].x2=1825.75499],
 ['different rounded coordinate',f=>f.args.actual.lines[0].x2=1825.7551],
 ['changed layer',f=>f.args.actual.lines[0].layerId=2],
 ['changed id',f=>f.args.actual.lines[0].id='other'],
 ['different exact result delta',f=>f.result.verify.diff={...f.commit.diff,createdLineIds:['other']}],
 ['missing completion evidence',f=>f.args.done.ok=false],
 ['wrong exact commit hash',f=>f.commit.afterPhysicalHash='other'],
])test('native LINE precision refresh refuses '+name,()=>{const f=precisionFixture();change(f);assert.throws(()=>savedReadbackRefreshProof(f.args));});
test('native LINE serialization has a canonical four-decimal target and exact non-coordinate fields',()=>{
 const a={components:[],lines:[{id:'line',net:'NET',widthMil:8,x1:1,y1:2,x2:3.123456,y2:4}]},b=structuredClone(a);b.lines[0].x2=3.1235;
 assert.equal(nativeLineSerializationEqual(a,b),true);
 for(const change of [v=>v.lines[0].x2=3.12349,v=>v.lines[0].x2=3.1236,v=>v.lines[0].widthMil+=.000001,v=>v.lines[0].net='OTHER',v=>v.lines[0].id='OTHER',v=>v.components.push({id:'extra'}),v=>v.lines.push({...v.lines[0]})]){
  const bad=structuredClone(b);change(bad);assert.equal(nativeLineSerializationEqual(a,bad),false);
 }
});
