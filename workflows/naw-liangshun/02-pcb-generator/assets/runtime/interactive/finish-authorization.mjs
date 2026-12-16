/** An exact candidate authorization extends only the single finishing action budget. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash} from './task.mjs';

const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION','finish authorization: '+message);};
const object=x=>x&&typeof x==='object'&&!Array.isArray(x);
const text=x=>typeof x==='string'&&x.trim().length>0;
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const exact=(x,keys)=>object(x)&&Object.keys(x).sort().join(',')===keys.slice().sort().join(',');

export function finishCandidateHash(tears) {return sha256(stableStringify(tears));}

export function finishScope({taskId,state,board,constraints,parameters={},nativeSha256,tears}) {
  const finishing=(constraints.pcb||constraints).finishing;
  need(finishing?.teardrops===true&&Number.isInteger(finishing.maxFills)&&finishing.maxFills>=1&&finishing.maxFills<=512,
    'requires the original finite task finishing budget');
  if(parameters.finishAuthorization===undefined){
    need(tears.length<=finishing.maxFills,'candidate count exceeds task budget: '+tears.length+' > '+finishing.maxFills);
    return {maxFills:finishing.maxFills};
  }
  const ref=parameters.finishAuthorization;
  need(exact(ref,['path','sha256'])&&text(ref.path)&&path.isAbsolute(ref.path)&&digest(ref.sha256),'requires absolute path and SHA-256');
  let declaration;
  try{
    const bytes=fs.readFileSync(ref.path);need(sha256(bytes)===ref.sha256,'authorization bytes changed');
    declaration=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  }catch(error){if(error instanceof ProtocolError)throw error;need(false,'cannot read authorization: '+error.message);}
  const fields=['schema','taskId','revision','geometryHash','constraintsSha256','reviewId','nativeSha256','candidateSha256',
    'maxFills','approved','approvedBy','source','userInstruction','at','scope'];
  if(declaration?.approvedBy==='agent-under-user-delegation')fields.push('delegationSource');
  need(exact(declaration,fields)&&declaration.schema==='pcb-finish-authorization/v1'&&declaration.scope==='exact-finish-candidates',
    'unsupported or ambiguous scope');
  need(declaration.approved===true&&['user','agent-under-user-delegation'].includes(declaration.approvedBy)
    &&text(declaration.source)&&text(declaration.userInstruction)&&text(declaration.at)&&Number.isFinite(Date.parse(declaration.at))
    &&(declaration.approvedBy!=='agent-under-user-delegation'||text(declaration.delegationSource)),
    'explicit user instruction and provenance required');
  const review=state?.workflow?.currentReview,approval=state?.workflow?.routingApproval;
  need(state&&declaration.taskId===taskId&&declaration.revision===state.revision&&digest(state.geometryHash)
    &&declaration.geometryHash===state.geometryHash&&geometryHash(board)===state.geometryHash
    &&digest(state.bindings?.constraintsSha256)&&declaration.constraintsSha256===state.bindings.constraintsSha256
    &&text(review?.reviewId)&&declaration.reviewId===review.reviewId&&state.workflow.stage==='ROUTING'
    &&approval?.approved===true&&approval.reviewId===review.reviewId,'task, geometry, inputs or approved review changed');
  need(digest(nativeSha256)&&declaration.nativeSha256===nativeSha256
    &&declaration.candidateSha256===finishCandidateHash(tears),'native source or exact candidate set changed');
  need(Number.isInteger(declaration.maxFills)&&declaration.maxFills>finishing.maxFills
    &&declaration.maxFills<=4096&&declaration.maxFills===tears.length,'exact finite candidate count required (maximum 4096)');
  return {maxFills:declaration.maxFills,authorization:{reference:{path:path.resolve(ref.path),sha256:ref.sha256},declaration}};
}
