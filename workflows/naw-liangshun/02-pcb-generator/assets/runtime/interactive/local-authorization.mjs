/** Scoped, geometry-bound repair declarations never change reviewed task inputs. */
import fs from 'node:fs';
import path from 'node:path';
import {ProtocolError,sha256,stableStringify} from './protocol.mjs';
import {geometryHash} from './task.mjs';
import {validLocalRepairLimits} from './local-limits.mjs';

const need=(ok,message)=>{if(!ok)throw new ProtocolError('CONSTRAINT_VIOLATION','local repair authorization: '+message);};
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
const text=value=>typeof value==='string'&&value.trim().length>0;
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const same=(a,b)=>stableStringify(a)===stableStringify(b);
const exact=(value,names)=>object(value)&&Object.keys(value).sort().join(',')===names.slice().sort().join(',');

export function localRepairParametersHash(parameters) {
  const {repairAuthorization,...base}=parameters;
  return sha256(stableStringify(base));
}

export function localRepairScope({taskId,revision,state,board,constraints,parameters}) {
  const limits=(constraints.pcb||constraints).localRepair;
  if(parameters.repairAuthorization===undefined) {
    need(validLocalRepairLimits(limits),'task requires finite explicit line and area limits');
    return {limits};
  }
  const ref=parameters.repairAuthorization;
  need(exact(ref,['path','sha256'])&&text(ref.path)&&path.isAbsolute(ref.path)&&digest(ref.sha256),
    'requires only an absolute path and SHA-256');
  let authorization;
  try {
    const bytes=fs.readFileSync(ref.path);
    need(sha256(bytes)===ref.sha256,'authorization bytes changed');
    authorization=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  } catch(error) {
    if(error instanceof ProtocolError)throw error;
    need(false,'authorization cannot be read: '+String(error.message||error));
  }
  const completion=authorization?.schema==='pcb-local-completion-authorization/v1';
  const connectedRepair=authorization?.schema==='pcb-local-connected-repair-authorization/v1';
  const topologyRepair=authorization?.schema==='pcb-local-topology-repair-authorization/v1';
  const jointRepair=authorization?.schema==='pcb-local-joint-repair-authorization/v1';
  const fields=['schema','taskId','revision','geometryHash','constraintsSha256','reviewId','net','lineIds','viaIds',
    'parametersSha256',completion||connectedRepair||topologyRepair||jointRepair?'limits':'viaLimits','approved','approvedBy','source','userInstruction','at','scope'];
  if(jointRepair)fields.push('nets');
  if(authorization?.approvedBy==='agent-under-user-delegation')fields.push('delegationSource');
  need(exact(authorization,fields)&&(completion?authorization.scope==='complete-unfinished-net':
    connectedRepair?authorization.scope==='preserve-connected-net':
    topologyRepair?authorization.scope==='preserve-pad-partition':jointRepair?authorization.scope==='preserve-connected-nets':
    authorization.schema==='pcb-local-via-repair-authorization/v1'&&authorization.scope==='local-via-repair'),
    'unsupported or ambiguous authorization scope');
  need(authorization.approved===true&&['user','agent-under-user-delegation'].includes(authorization.approvedBy)
    &&text(authorization.source)&&text(authorization.userInstruction)&&text(authorization.at)
    &&Number.isFinite(Date.parse(authorization.at))
    &&(authorization.approvedBy!=='agent-under-user-delegation'||text(authorization.delegationSource)),
    'explicit user instruction, provenance and timestamp are required');
  const review=state?.workflow?.currentReview,approval=state?.workflow?.routingApproval;
  need(state&&Number.isInteger(revision)&&revision===state.revision&&authorization.taskId===taskId
    &&authorization.revision===revision&&digest(state.geometryHash)&&authorization.geometryHash===state.geometryHash
    &&geometryHash(board)===state.geometryHash&&digest(state.bindings?.constraintsSha256)
    &&authorization.constraintsSha256===state.bindings.constraintsSha256
    &&text(review?.reviewId)&&authorization.reviewId===review.reviewId
    &&state.workflow.stage==='ROUTING'&&approval?.approved===true&&approval.reviewId===review.reviewId,
    'task, revision, geometry, inputs or approved review changed');
  need(text(parameters.net)&&authorization.net===parameters.net
    &&Array.isArray(parameters.lineIds)&&parameters.lineIds.length>0
    &&same(authorization.lineIds,parameters.lineIds)&&same(authorization.viaIds,parameters.viaIds||[])
    &&authorization.parametersSha256===localRepairParametersHash(parameters),
    'selected objects or replacement geometry differ from the authorized parameters');
  need(jointRepair?Array.isArray(parameters.nets)&&parameters.nets.length>=2&&parameters.nets.length<=8
    &&parameters.nets.every(text)&&new Set(parameters.nets).size===parameters.nets.length
    &&parameters.net===parameters.nets[0]&&same(authorization.nets,parameters.nets)
    &&parameters.preserveUnselectedLines===true:parameters.nets===undefined,
    'joint repair requires exact unique nets and protected unselected copper');
  if(completion||connectedRepair||topologyRepair||jointRepair) {
    const declared=authorization.limits;
    need(validLocalRepairLimits(declared)&&['maxRemovedVias','maxAddedVias'].every(k=>Object.hasOwn(declared,k)),
      'completion requires finite line, via and area limits');
    if(limits!==undefined) {
      need(validLocalRepairLimits(limits),'existing task limits are invalid');
      need(Object.entries(limits).every(([key,value])=>declared[key]<=value),
        'completion cannot enlarge existing task limits');
    }
    return {limits:declared,completion,connectedRepair,topologyRepair,jointRepair,authorization:{reference:{path:path.resolve(ref.path),sha256:ref.sha256},
      declaration:authorization}};
  }
  need(validLocalRepairLimits(limits),'task requires finite explicit line and area limits');
  const viaLimits=authorization.viaLimits;
  need(exact(viaLimits,['maxRemovedVias','maxAddedVias'])
    &&Object.values(viaLimits).every(value=>Number.isInteger(value)&&value>=0&&value<=128)
    &&((parameters.viaIds||[]).length||(parameters.vias||[]).length)
    &&(parameters.viaIds||[]).length<=viaLimits.maxRemovedVias
    &&(parameters.vias||[]).length<=viaLimits.maxAddedVias,'via limits are missing, excessive or exceeded');
  return {limits:{...limits,...viaLimits},authorization:{reference:{path:path.resolve(ref.path),sha256:ref.sha256},
    declaration:authorization}};
}
