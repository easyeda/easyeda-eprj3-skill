import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {finishScope,finishCandidateHash} from '../../02-pcb-generator/assets/runtime/interactive/finish-authorization.mjs';
import {geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,validateActionRequest} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-finish-auth-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const board={components:[],lines:[],vias:[],pours:[],solidFills:[]};
  const state={revision:7,geometryHash:geometryHash(board),bindings:{constraintsSha256:sha256('input')},
    workflow:{stage:'ROUTING',currentReview:{reviewId:'review'},routingApproval:{approved:true,reviewId:'review'}}};
  const f={taskId:'finish-test',state,board,constraints:{pcb:{finishing:{teardrops:true,maxFills:2}}},
    parameters:{unit:'mil'},nativeSha256:sha256('native'),tears:[{net:'S',path:[1,2]},{net:'S',path:[3,4]},{net:'T',path:[5,6]}]};
  f.declaration={schema:'pcb-finish-authorization/v1',taskId:f.taskId,revision:state.revision,
    geometryHash:state.geometryHash,constraintsSha256:state.bindings.constraintsSha256,reviewId:'review',
    nativeSha256:f.nativeSha256,candidateSha256:finishCandidateHash(f.tears),maxFills:3,approved:true,
    approvedBy:'agent-under-user-delegation',source:'Current chat',userInstruction:'Maintain and complete routing',
    delegationSource:'Current user authorization',at:'2026-11-10T09:00:00Z',scope:'exact-finish-candidates'};
  const file=path.join(dir,'authorization.json');f.file=file;
  f.seal=()=>{const bytes=JSON.stringify(f.declaration);fs.writeFileSync(file,bytes);
    f.parameters.finishAuthorization={path:file,sha256:sha256(bytes)};};
  f.scope=()=>finishScope(f);f.seal();return f;
}

test('exact finish authorization binds candidates and preserves reviewed task limits',t=>{
  const f=fixture(t),before=structuredClone(f.constraints),scope=f.scope();
  assert.equal(scope.maxFills,3);assert.deepEqual(f.constraints,before);
  assert.deepEqual(scope.authorization.declaration,f.declaration);
  delete f.parameters.finishAuthorization;assert.throws(f.scope,/count exceeds/);
  f.tears.pop();assert.deepEqual(f.scope(),{maxFills:2});
});
test('finish authorization refuses altered file bytes, references and unavailable declarations',t=>{
  const changes=[f=>fs.appendFileSync(f.file,' '),f=>f.parameters.finishAuthorization.path='relative.json',
    f=>f.parameters.finishAuthorization.extra=true,f=>fs.unlinkSync(f.file),
    f=>f.parameters.finishAuthorization.sha256=sha256('other')];
  for(const change of changes){const f=fixture(t);change(f);assert.throws(f.scope);}
});
test('finish authorization rejects stale board, revision, source, inputs, candidates and review',t=>{
  const changes=[f=>f.taskId='other',f=>f.state.revision++,f=>f.state.geometryHash=sha256('other'),
    f=>f.board.vias.push({id:'new'}),f=>f.state.bindings.constraintsSha256=sha256('other'),
    f=>f.state.workflow.currentReview.reviewId='other',f=>f.state.workflow.routingApproval.approved=false,
    f=>f.state.workflow.stage='LAYOUT',f=>f.nativeSha256=sha256('other'),
    f=>f.tears[0].path[0]++,f=>f.tears.reverse(),f=>f.tears.push({net:'extra'})];
  for(const change of changes){const f=fixture(t);change(f);assert.throws(f.scope);}
});
test('finish authorization requires exact finite count and original valid task budget',t=>{
  for(const count of [0,2,4,Infinity,4097,3.5]){const f=fixture(t);f.declaration.maxFills=count;f.seal();assert.throws(f.scope);}
  for(const value of [null,0,-1,513,'2',Infinity]){const f=fixture(t);f.constraints.pcb.finishing.maxFills=value;assert.throws(f.scope);}
  const f=fixture(t);f.constraints.pcb.finishing.teardrops=false;assert.throws(f.scope);
});
test('finish authorization refuses loose scope and missing user provenance',t=>{
  const changes=[f=>f.declaration.approved=false,f=>f.declaration.approvedBy='agent',f=>f.declaration.source='',
    f=>f.declaration.userInstruction='',f=>f.declaration.delegationSource='',f=>f.declaration.at='bad',
    f=>f.declaration.scope='routing',f=>f.declaration.extra=true];
  for(const change of changes){const f=fixture(t);change(f);f.seal();assert.throws(f.scope);}
});
test('finish protocol accepts only object authorization references',()=>{
  const request={schema:'pcb-interactive-action/v1',taskId:'finish-test',attemptId:'attempt-0001',operationId:'op-finish-test',observedRevision:1,
    action:'finish_copper',parameters:{unit:'mil',finishAuthorization:{path:'x',sha256:'h'}}};
  assert.doesNotThrow(()=>validateActionRequest(request));
  for(const value of ['x',null,2,[]])assert.throws(()=>validateActionRequest({...request,parameters:{unit:'mil',finishAuthorization:value}}));
});
