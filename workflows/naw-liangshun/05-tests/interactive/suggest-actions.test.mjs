import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateAction } from '../../02-pcb-generator/assets/runtime/interactive/suggest-actions.mjs';
import { validateActionRequest } from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
const context={taskId:'candidate-test',state:{attemptId:'attempt-0002',revision:7},board:{components:[],lines:[],vias:[],pours:[]}};
const segment={net:'S',layerId:1,x1:100,y1:100,x2:100,y2:200,widthMil:10};
test('placement action carries exact task, attempt, revision, hash and target identity',()=>{
  const r=candidateAction({...context,kind:'placement',target:{ref:'R9',componentId:'c9',layerId:1},candidate:{x:123,y:456,rotationDeg:90,hardStatus:'PASS'}});
  assert.equal(r.observedRevision,7);assert.equal(r.attemptId,'attempt-0002');assert.equal(r.action,'move_component');
  assert.deepEqual(r.target,{ref:'R9',componentId:'c9'});assert.equal(r.parameters.rotationDeg,90);assert.equal(r.expectedGeometryHash.length,64);
  assert.doesNotThrow(()=>validateActionRequest(r));
});
test('single line and short path candidates expose the appropriate controlled action',()=>{
  const a=candidateAction({...context,kind:'path',candidate:{segments:[segment],widthMil:10}});assert.equal(a.action,'create_segment');
  const candidate={segments:[segment,{...segment,x1:100,y1:200,x2:200,y2:200}],widthMil:10};
  const path=candidateAction({...context,kind:'path',candidate}),first=candidateAction({...context,kind:'path',candidate,firstSegment:true});
  assert.equal(path.action,'connect_path');assert.equal(first.action,'create_segment');assert.equal(first.parameters.anchorMode,'start');
  assert.notEqual(path.operationId,first.operationId);assert.equal(first.observedRevision,7);
});
test('illegal candidates and arbitrary unanchored-segment modes are rejected',()=>{
  assert.throws(()=>candidateAction({...context,kind:'path',candidate:{segments:[segment],legal:false}}),/非法候选/);
  const r=candidateAction({...context,kind:'path',candidate:{segments:[segment]}});r.parameters.anchorMode='none';
  assert.throws(()=>validateActionRequest(r),/只接受/);
});
test('keeping a legal current position is a comparison baseline, not a mutation command',()=>{assert.throws(()=>candidateAction({...context,kind:'placement',candidate:{x:1,y:2,isCurrentPosition:true},target:{componentId:'c',ref:'C1'}}),/比较基线/);});
