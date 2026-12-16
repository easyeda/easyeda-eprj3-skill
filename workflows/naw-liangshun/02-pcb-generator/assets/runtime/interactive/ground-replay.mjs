/** Replay explicit additive ground repairs from immutable before/after evidence at cold verification. */
import fs from 'node:fs';
import path from 'node:path';
import {actionRequestHash,sha256,stableStringify} from './protocol.mjs';
import {physicalHash,readOperations,taskDirs} from './task.mjs';
import {buildRules} from './guard.mjs';
import {bindFanoutRules} from './fanout.mjs';
import {buildGroundViaFillPlan,buildGroundRepairPlan,verifyGroundAccessRepair,verifyGroundCold,combineGroundPlans} from './ground.mjs';
import {buildGroundBridgePlan,isGroundBridgePlan} from './ground-bridges.mjs';
import {verifyFinish,nativeMatchesBoard} from './finishing.mjs';
import {projectCircuit} from './layout.mjs';

const equal=(a,b)=>stableStringify(a)===stableStringify(b);
const need=(ok,message)=>{if(!ok)throw Error(message);};
const physical=b=>physicalHash({...b,pours:(b.pours||[]).map(({fillCount,...p})=>p)},
  {nativePrecision:true,canonicalAngles:true});

/** A repair never supplies ground connectivity itself: the initial pour proof and current cold DRC remain required. */
export function verifyGroundRepairReplay(taskId,board,constraints,initial,drc,coldConsistent,options={}){
  return replayGroundRepairs(taskId,board,constraints,initial,drc,coldConsistent,options,true);
}

/** Authorize preservation of owned repair FILLs, without asserting cold ground connectivity. */
export function verifyGroundRepairHistory(taskId,board,constraints,{records=readOperations(taskId),readEvidence,initial}={}){
  try{
    if(!initial){
      const applications=records.filter(r=>r.kind==='commit'&&r.action==='apply_pours');
      need(applications.length===1,'Ground history lacks a unique initial pour commit');
      const hash=applications[0].diff?.planHash;need(typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash),'Ground history lacks its initial plan hash');
      initial=JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).candidatesDir,'ground-'+hash+'.json'),'utf8'));
    }
    return replayGroundRepairs(taskId,board,constraints,initial,null,false,{records,readEvidence},false);
  }catch(error){return {status:'NOT_VERIFIED',reason:String(error.message||error),proofSource:'ground-repair-history'};}
}

function replayGroundRepairs(taskId,board,constraints,initial,drc,coldConsistent,{records=readOperations(taskId),readEvidence}={},requireCold){
  const all=records.filter(r=>r.kind==='commit'),repairs=all.filter(r=>r.action==='repair_ground_access');
  if(!repairs.length)return null;
  try{
    const safe=name=>{need(typeof name==='string'&&path.basename(name)===name,'Ground replay evidence is outside the task');
      return readEvidence?readEvidence(name):JSON.parse(fs.readFileSync(path.join(taskDirs(taskId).evidenceDir,name),'utf8'));};
    need(initial?.repairOnly===false&&initial.taskId===taskId
      &&initial.constraintsHash===sha256(stableStringify(constraints)), 'Ground repair replay lacks the initial pour plan');
    combineGroundPlans(initial,[]);
    const applications=all.filter(r=>r.action==='apply_pours'&&r.diff?.planHash===initial.planHash);
    need(applications.length===1&&applications[0].committedRevision===initial.revision+1,
      'Ground replay lacks a unique initial pour commit');
    need(board.readIntegrity?.complete===true&&(!requireCold||drc?.checked===true&&drc.total===0&&coldConsistent===true),
      'Ground repair replay requires complete consistent cold read and clean native DRC');
    const first=Math.min(...repairs.map(r=>r.committedRevision)),chain=all.filter(r=>r.committedRevision>=first);
    need(first>applications[0].committedRevision,'Ground repairs precede the initial pours');
    need(chain.every(r=>['repair_ground_access','finish_copper'].includes(r.action)),
      'Geometry changed after ground repair outside the supported replay scope');
    need(chain.every((r,i)=>Number.isInteger(r.committedRevision)
      &&(!i||r.committedRevision===chain[i-1].committedRevision+1))
      &&!records.some(r=>['undo','compensate'].includes(r.kind)&&r.committedRevision>=first),
      'Ground replay revisions are duplicated, discontinuous or undone');
    let replay=board;const hashes=[];
    for(const commit of [...chain].reverse()){
      const prepares=records.filter(r=>r.kind==='prepare'&&r.operationId===commit.operationId&&r.requestHash===commit.requestHash);
      need(prepares.length===1,'Ground replay lacks a unique prepare');
      const prep=prepares[0],before=safe(prep.beforeEvidence),act=safe(commit.evidence),request=before.request;
      need(request?.taskId===taskId&&request.action===commit.action&&request.operationId===commit.operationId
        &&actionRequestHash(request)===commit.requestHash&&equal(act.request,request)&&act.act?.ok===true&&act.verify?.ok===true
        &&request.observedRevision===prep.observedRevision&&commit.committedRevision===prep.observedRevision+1
        &&physicalHash(before.board)===prep.beforePhysicalHash&&equal(before.constraints,constraints),
        'Ground replay request, constraints or prepare binding differs');
      need(act.afterBoard&&physicalHash(act.afterBoard)===commit.afterPhysicalHash&&physical(act.afterBoard)===physical(replay),
        'Ground replay lacks the exact committed after-image');
      if(commit.action==='finish_copper'){
        const plan=before.finishPlan,{planHash,...body}=plan||{};
        need(plan?.taskId===taskId&&plan.revision===prep.observedRevision
          &&plan.constraintsHash===sha256(stableStringify(constraints))&&plan.physicalHash===physicalHash(before.board),
          'Finishing plan belongs to a different before-board, revision or inputs');
        need(planHash===sha256(stableStringify(body)),'Finishing plan hash differs');
        need(verifyFinish(before.board,act.afterBoard,plan).ok,'Finishing changed protected ground repair geometry');
        if(before.board.solidFills?.length){
          need(act.act.groundRebuilt===true,'Finishing lacks successful native ground rebuild completion');
          if(commit.recovered)need(act.executionReceipt?.finished===true&&act.executionReceipt.ok===true
            &&act.executionReceipt.taskId===taskId&&act.executionReceipt.requestHash===commit.requestHash
            &&act.executionReceipt.dispatchId===prep.dispatchId&&act.executionReceipt.groundRebuilt===true,
            'Finishing lacks the recovered renderer completion receipt');
        }
      }else{
        need(act.act.groundRebuilt===true,'Ground replay lacks successful native rebuild completion');
        if(commit.recovered)need(act.executionReceipt?.finished===true&&act.executionReceipt.ok===true
          &&act.executionReceipt.taskId===taskId&&act.executionReceipt.requestHash===commit.requestHash
          &&act.executionReceipt.dispatchId===prep.dispatchId&&act.executionReceipt.groundRebuilt===true,
          'Ground replay lacks the recovered renderer completion receipt');
        const plan=before.groundPlan,{planHash,...body}=plan||{};
        need(plan?.taskId===taskId&&plan.revision===prep.observedRevision&&request.parameters?.planHash===planHash
          &&planHash===sha256(stableStringify(body))&&plan.constraintsHash===sha256(stableStringify(constraints)),
          'Ground replay plan binding differs');
        let rebuilt;
        if(plan.accessMode==='anchored-ground-via-fill'||plan.bridges?.some(b=>b.continuous)){
          const raw=before.groundSourceBefore,circuit=before.groundCircuit;
          need(raw&&circuit&&equal(circuit,projectCircuit(taskId,constraints))&&nativeMatchesBoard(raw,before.board)
            &&sha256(stableStringify(raw))===plan.sourceSha256,'Ground replay lacks source and circuit identity');
          const rules=bindFanoutRules(before.board,buildRules(constraints),raw,circuit);
          rebuilt=(plan.accessMode==='anchored-ground-via-fill'?buildGroundViaFillPlan:buildGroundBridgePlan)(before.board,constraints,{taskId,revision:plan.revision,net:plan.net,
            viaAccess:plan.viaAccess,bridges:plan.bridges,rules,sourceSha256:plan.sourceSha256});
        }else if(isGroundBridgePlan(plan)){
          rebuilt=buildGroundBridgePlan(before.board,constraints,{taskId,revision:plan.revision,net:plan.net,bridges:plan.bridges});
        }else{
          need(before.groundSourceBefore&&equal(before.groundCircuit,projectCircuit(taskId,constraints))
            &&nativeMatchesBoard(before.groundSourceBefore,before.board),'Reservation repair replay lacks native binding');
          const rules=bindFanoutRules(before.board,buildRules(constraints),before.groundSourceBefore,before.groundCircuit);
          rebuilt=buildGroundRepairPlan(before.board,constraints,{taskId,revision:plan.revision,net:plan.net,padKeys:plan.padKeys,rules});
        }
        need(equal(rebuilt,plan)&&verifyGroundAccessRepair(before.board,act.afterBoard,plan).ok,'Ground repair cannot be independently reproduced');
        hashes.unshift(planHash);
      }
      replay=before.board;
    }
    need(!replay.solidFills?.length,'Ground repair history starts with unowned existing FILLs');
    const base=verifyGroundCold(replay,initial,drc||{},coldConsistent);
    need(requireCold?base.status==='PASS':base.readback&&base.padMatch&&base.padGeometryMatch
      &&replay.nativeGroundRules?.defaultsOnly===true
      &&replay.nativeGroundRules.copperClearanceMil>=initial.nativeRules.copperClearanceMil,
      'Initial ground proof differs before the repair chain');
    if(!requireCold)return {status:'PASS',proofSource:'replayed-owned-ground-repair-geometry',
      appliedPlanHashes:[initial.planHash,...hashes],groundConnectivity:'NOT_VERIFIED'};
    return {...base,status:'PASS',proofSource:'initial-pours-with-replayed-additive-repairs-and-current-cold-native-DRC',
      appliedPlanHashes:[initial.planHash,...hashes],coldConsistent:true};
  }catch(error){return {status:'NOT_VERIFIED',net:initial?.net,reason:String(error.message||error),proofSource:'ground-repair-replay'};}
}
