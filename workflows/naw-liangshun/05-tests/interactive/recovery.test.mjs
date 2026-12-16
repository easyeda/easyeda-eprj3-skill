import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { physicalHash, unresolvedWrites, ensureTaskDirs, appendOperation, checkIdempotency, taskDirs, nextAttemptId } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { unaffectedObjectsMatch, savedPlacementPrecisionProof } from '../../02-pcb-generator/assets/runtime/interactive/recovery.mjs';
import { geometryHash } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import { verifyOutcome } from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
import { readFault } from '../../02-pcb-generator/assets/runtime/interactive/faults.mjs';
import { saveProject } from '../../02-pcb-generator/assets/runtime/interactive/journal.mjs';
import { writeState, readState } from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

test('saved placement precision proof accepts only bound native serialization drift and rejects foreign geometry', () => {
  const component=(ref,x)=>({componentId:ref,ref,x,y:20,rotationDeg:0,layerId:1,locked:false,pads:[{padNumber:'1',net:'N',x,y:20,w:2,h:2,hw:1,hh:1,rotationDeg:0,layerId:1,through:false}]});
  const before={copperLayers:4,components:[component('R1',10),component('R2',442.4549999999999)],lines:[],vias:[],pours:[],solidFills:[]};
  const after=structuredClone(before);after.components[0]=component('R1',20);after.components[1]=component('R2',442.455);
  const request={action:'move_component',target:{ref:'R1'},parameters:{x:20,y:20,rotationDeg:0,layerId:1}};
  const expected=structuredClone(before);expected.components[0].x=20;const hash=geometryHash(expected);
  const raw={ok:true,copperLayers:[1,2,15,16],invalid:[],unsupportedCopper:[],tears:[],lines:[],vias:[],pours:[],solidFills:[],
    pads:after.components.map(c=>({ref:c.ref,k:c.ref+':1',num:'1',net:'N',x:c.x,y:20,rx:c.x,ry:20,hw:1,hh:1,ang:0,layer:1,through:false,shape:'RECT'})),
    docs:[{docType:'PCB',recs:after.components.map(c=>({type:'COMPONENT',id:c.ref,body:{x:c.x,y:20,angle:0,layerId:1,attrs:{Designator:c.ref}}}))}]};
  assert.equal(savedPlacementPrecisionProof(before,after,request,raw,hash),true);
  const changed=structuredClone(after);changed.components[1].x+=.0001;
  assert.equal(savedPlacementPrecisionProof(before,changed,request,raw,hash),false);
  const netChanged=structuredClone(after);netChanged.components[1].pads[0].net='OTHER';
  assert.equal(savedPlacementPrecisionProof(before,netChanged,request,raw,hash),false);
  assert.equal(savedPlacementPrecisionProof(before,{...after,outline:{bbox:{x0:1,y0:0,x1:1000,y1:1000}}},request,raw,hash),false);
  assert.equal(savedPlacementPrecisionProof({...before,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000},path:[0,0,'L',1000,0]}},{...after,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000},path:[0,0,'L',1000,1]}},request,raw,
    geometryHash({...expected,outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000},path:[0,0,'L',1000,0]}})),false);
  assert.equal(savedPlacementPrecisionProof(before,{...after,lines:[{}]},request,raw,hash),false);
  assert.equal(savedPlacementPrecisionProof(before,after,request,raw,'wrong'),false);
});

test('uncertain is unresolved; a reject from an earlier attempt cannot close a later prepare', () => {
  const p = { kind: 'prepare', operationId: 'op-1' };
  assert.equal(unresolvedWrites([p, { kind: 'uncertain', operationId: 'op-1' }]).length, 1);
  assert.equal(unresolvedWrites([p, { kind: 'reject', operationId: 'op-1' }, p]).length, 1);
  assert.equal(unresolvedWrites([p, { kind: 'commit', operationId: 'op-1' }]).length, 0);
});
test('resume always advances beyond both branch state and recorded attempts', () => {
  assert.equal(nextAttemptId({ attemptId: 'attempt-0004' }, [{ attemptId: 'attempt-0001' }]), 'attempt-0005');
  assert.equal(nextAttemptId({ attemptId: 'attempt-0002' }, [{ attemptId: 'attempt-0007' }]), 'attempt-0008');
});
test('uncertain cannot be blindly retried with the same operationId', () => {
  const id = 'test-recovery-' + process.pid;
  const d = ensureTaskDirs(id);
  try {
    appendOperation(id, { kind: 'prepare', operationId: 'op-1' });
    appendOperation(id, { kind: 'uncertain', operationId: 'op-1' });
    assert.throws(() => checkIdempotency(id, { operationId: 'op-1' }), (e) => e.code === 'WRITE_UNCERTAIN');
  } finally { fs.rmSync(d.base, { recursive: true, force: true }); }
});
test('physical fingerprint catches drill and pour-net edits without count changes', () => {
  const b = { components: [], lines: [], vias: [{ id: 'v', holeMil: 12 }], pours: [{ net: 'GND' }] };
  assert.notEqual(physicalHash(b), physicalHash({ ...b, vias: [{ id: 'v', holeMil: 16 }] }));
  assert.notEqual(physicalHash(b), physicalHash({ ...b, pours: [{ net: 'AGND' }] }));
});
test('recovery rejects an unrelated component movement', () => {
  const b = { components: [{ ref: 'R1', x: 0 }, { ref: 'R2', x: 5 }], lines: [], vias: [], pours: [] };
  const req = { action: 'move_component', target: { ref: 'R1' } };
  assert.equal(unaffectedObjectsMatch(b, { ...b, components: [{ ref: 'R1', x: 9 }, { ref: 'R2', x: 5 }] }, req), true);
  assert.equal(unaffectedObjectsMatch(b, { ...b, components: [{ ref: 'R1', x: 9 }, { ref: 'R2', x: 6 }] }, req), false);
});
test('via recovery recomputes the bounded new-via proof and rejects foreign copper or old record drift', () => {
  const old={id:'old',net:'OTHER',x:10,y:20,diameterMil:24,holeMil:12};
  const before={components:[],lines:[],vias:[old],pours:[]};
  const req={action:'create_via',parameters:{net:'N',x:100,y:200,diameterMil:24.0158,holeMil:12.0078}};
  const added={id:'new',net:'N',x:100,y:200,diameterMil:24,holeMil:12};
  const after={...before,vias:[old,added]};
  assert.equal(unaffectedObjectsMatch(before,after,req),true);
  const outcome=verifyOutcome(before,after,req,{},{});
  assert.equal(outcome.ok,true);assert.deepEqual(outcome.diff.createdViaIds,['new']);assert.equal(outcome.diff.undoSafe,true);
  assert.equal(outcome.diff.viaMatch.dimensionToleranceMil,.05);
  assert.equal(outcome.diff.viaMatch.matches[0].actual.holeMil,12);
  assert.match(outcome.diff.viaMatch.toleranceSource,/not a quantization/);
  for(const actual of [
    {...before,vias:[old,added,{...added,id:'extra',x:300}]},
    {...before,vias:[{...old,holeMil:12.000001},added]},
    {...before,vias:[old,{...added,holeMil:10}]},
    {...before,vias:[old,{...added,x:100.001}]}
  ]){
    assert.equal(unaffectedObjectsMatch(before,actual,req),false);
    assert.equal(verifyOutcome(before,actual,req,{},{}).ok,false);
  }
});
test('an unrelated extra line cannot stand in for the requested geometry', () => {
  const req = { action: 'create_segment', parameters: { net: 'N', layerId: 1, x1: 0, y1: 0, x2: 20, y2: 0, widthMil: 10 } };
  const after = { lines: [{ net: 'N', layerId: 1, x1: 100, y1: 0, x2: 120, y2: 0, widthMil: 10 }] };
  assert.equal(verifyOutcome({ lines: [] }, after, req, {}, {}).ok, false);
  after.lines[0] = { ...req.parameters, widthMil: 4 };
  assert.equal(verifyOutcome({ lines: [] }, after, req, {}, {}).ok, false);
});
test('fault injection is off by default and never accepts an arbitrary config path', () => {
  const prev = process.env.PCB_INTERACTIVE_FAULT_CONFIG;
  try {
    delete process.env.PCB_INTERACTIVE_FAULT_CONFIG;
    assert.equal(readFault('test-x'), null);
    process.env.PCB_INTERACTIVE_FAULT_CONFIG = taskDirs('test-other').stateFile;
    assert.throws(() => readFault('test-x'), /current task/);
  } finally {
    if (prev === undefined) delete process.env.PCB_INTERACTIVE_FAULT_CONFIG;
    else process.env.PCB_INTERACTIVE_FAULT_CONFIG = prev;
  }
});
test('recovery evidence saving cannot bypass the required partial-write proof', async () => {
  const id = 'test-recovery-save-' + process.pid, d = ensureTaskDirs(id);
  try {
    writeState(id, { status: 'RECOVERY_REQUIRED', revision: 7 });
    const saved = await saveProject(id, { recoveryEvidence: true });
    assert.equal(saved.ok, false); assert.equal(saved.code, 'RECOVERY_REQUIRED');
    assert.equal(readState(id).status, 'RECOVERY_REQUIRED'); assert.equal(readState(id).revision, 7);
    assert.equal(fs.existsSync(d.lockFile), false);
  } finally { fs.rmSync(d.base, { recursive: true, force: true }); }
});
