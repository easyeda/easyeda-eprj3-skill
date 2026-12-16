import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptedInputHistory,historicalAdoptedCircuit} from '../../02-pcb-generator/assets/runtime/interactive/adopted-input-history.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
function fixture(){
 const taskId='history-rotated-71',a=JSON.stringify({pcb:{signalWidthMil:9,rotations:{Z62:90}}}),
  b=JSON.stringify({pcb:{signalWidthMil:9,rotations:{Z62:180}}}),
  c=JSON.stringify({pcb:{signalWidthMil:9,rotations:{Z62:180},netRoles:{FEED_A:'power'},powerNets:[{name:'FEED_A',widthMil:32}]}});
 const entries=[[2,a,b],[7,b,c]].map(([observedRevision,beforeText,afterText],i)=>{
  const beforeHash=sha256(beforeText),afterHash=sha256(afterText),evidence='input-'+i+'.json';
  return {row:{kind:'adopted-input-revision',observedRevision,committedRevision:observedRevision+1,evidence,beforeHash,afterHash,nativeWriteDispatched:false},
   proof:{schema:'pcb-adopted-input-revision-evidence/v1',taskId,beforeText,afterText,beforeHash,afterHash,budgetUnchanged:true,nativeWriteDispatched:false,
    request:{observedRevision,expectedConstraintsSha256:beforeHash}}};
 });
 const operations=Array.from({length:10},(_,i)=>entries.find(e=>e.row.observedRevision===i)?.row
  ??{kind:'commit',observedRevision:i,committedRevision:i+1});
 const args={taskId,currentText:c,currentRevision:10,operations,readEvidence:file=>entries.find(e=>e.row.evidence===file)?.proof};
 return {args,entries,a,b,c};
}
test('historical input preserves each transaction boundary and current strengthened requirements',()=>{
 const f=fixture(),at=adoptedInputHistory(f.args);
 for(const revision of [0,2])assert.deepEqual(at(revision),JSON.parse(f.a));
 for(const revision of [3,7])assert.deepEqual(at(revision),JSON.parse(f.b));
 for(const revision of [8,10])assert.deepEqual(at(revision),JSON.parse(f.c));
 const current={nets:[{name:'FEED_A',pins:['Z62.4']}],pcb:{...JSON.parse(f.c).pcb,layoutOnly:true,authoringMode:'ai-single-object'}};
 const old=historicalAdoptedCircuit(current,at(2));
 assert.equal(old.pcb.rotations.Z62,90);assert.equal(old.pcb.powerNets,undefined);assert.equal(old.pcb.layoutOnly,true);
 assert.equal(current.pcb.powerNets[0].widthMil,32);
});
test('history rejects modified evidence, gaps, duplicate revisions and a stale current binding',()=>{
 for(const change of [
  f=>f.entries[0].proof.beforeText+=' ',f=>f.entries[1].proof.afterText+=' ',
  f=>f.args.operations.shift(),f=>f.args.operations.push(f.entries[1].row),
  f=>f.entries[0].row.committedRevision=4,f=>f.entries[1].proof.taskId='other-task',
  f=>f.entries[1].proof.request.observedRevision=6,f=>f.entries[1].proof.nativeWriteDispatched=true,
  f=>f.args.currentText=f.b,f=>f.args.currentRevision=6,
 ]){const f=fixture();change(f);assert.throws(()=>adoptedInputHistory(f.args),change.toString());}
 const at=adoptedInputHistory(fixture().args);assert.throws(()=>at(-1));assert.throws(()=>at(11));
});

test('a strict service binding is replayed before later routing-only input additions',()=>{
 const taskId='history-service-53',beforeText=JSON.stringify({pcb:{layers:4,layoutServices:[],escapeCorridors:false}},null,2);
 const service={id:'local',anchor:'PART',members:['PART'],role:'service',reason:'Exact test service'};
 const after=JSON.parse(beforeText);after.pcb.layoutServices=[service];const afterText=JSON.stringify(after,null,2);
 const final=structuredClone(after);final.pcb.finishing={teardrops:true,maxFills:10};const currentText=JSON.stringify(final,null,2);
 const at='2026-12-10T00:00:00Z',request={schema:'pcb-layout-service-plan/v1',approved:true,observedRevision:1,
  expectedConstraintsSha256:sha256(beforeText),layoutServices:[service],escapeCorridors:false};
 const proof={schema:'pcb-bound-layout-service-plan/v1',taskId,at,request,beforeConstraints:beforeText,beforeHash:sha256(beforeText),afterHash:sha256(afterText),geometry:{ok:true},project:{ok:true},nativeWriteDispatched:false};
 const electrical={schema:'pcb-adopted-input-revision-evidence/v1',taskId,beforeText:afterText,afterText:currentText,beforeHash:sha256(afterText),afterHash:sha256(currentText),budgetUnchanged:true,nativeWriteDispatched:false,
  request:{observedRevision:3,expectedConstraintsSha256:sha256(afterText)}};
 const operations=[{kind:'commit',observedRevision:0,committedRevision:1},
  {kind:'layout-service-plan',at,committedRevision:2,evidence:'service.json',nativeWriteDispatched:false},
  {kind:'commit',observedRevision:2,committedRevision:3},
  {kind:'adopted-input-revision',observedRevision:3,committedRevision:4,evidence:'electrical.json',beforeHash:electrical.beforeHash,afterHash:electrical.afterHash,nativeWriteDispatched:false}];
 const args={taskId,currentText,currentRevision:4,operations,readEvidence:n=>n==='service.json'?proof:electrical};
 const history=adoptedInputHistory(args);assert.deepEqual(history(1),JSON.parse(beforeText));assert.deepEqual(history(2),after);assert.deepEqual(history(4),final);
 for(const mutate of [p=>p.geometry.ok=false,p=>p.request.observedRevision=0,p=>p.request.layoutServices=[],p=>p.beforeConstraints+=' ',p=>p.taskId='different']){
  const saved=structuredClone(proof);mutate(proof);assert.throws(()=>adoptedInputHistory(args));Object.keys(proof).forEach(k=>delete proof[k]);Object.assign(proof,saved);
 }
});
