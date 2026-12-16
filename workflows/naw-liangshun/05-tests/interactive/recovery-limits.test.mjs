import test from 'node:test';
import assert from 'node:assert/strict';
import {boundRestoreConstraints,buildRestorePlan} from '../../02-pcb-generator/assets/runtime/interactive/restore.mjs';
const binding={taskId:'arbitrary-board',revision:17,operationId:'failed-path',requestHash:'a'.repeat(64),actualPhysicalHash:'b'.repeat(64),constraintsSha256:'c'.repeat(64)};
const declaration=()=>({schema:'pcb-additive-recovery-limits/v1',scope:'delete-failed-additions-only',approved:true,approvedBy:'agent-under-user-delegation',source:'Continue routing with bounded recovery of failed additions',...binding,limits:{maxRemovedLines:1,maxAddedLines:2,maxAreaMil2:2000}});
test('recovery cap is bound separately without mutating design constraints',()=>{
 const constraints={pcb:{layers:4,clearanceMil:7}},before=structuredClone(constraints);
 const result=boundRestoreConstraints(constraints,declaration(),binding);
 assert.deepEqual(constraints,before);assert.deepEqual(result.pcb.localRepair,declaration().limits);
 assert.equal(result.pcb.clearanceMil,7);
 const old={id:'keep',net:'B',layerId:2,x1:200,y1:200,x2:230,y2:220,widthMil:9};
 const lines=[{net:'A',layerId:1,x1:10,y1:20.1,x2:10,y2:20,widthMil:8},{net:'A',layerId:1,x1:10,y1:20,x2:110,y2:20,widthMil:8}];
 const board={components:[],lines:[old],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true}};
 const request={action:'connect_path',parameters:{net:'A',segments:lines,vias:[]}};
 const options={operationId:'failed-path',act:{created:[{kind:'line',id:'omitted',requested:lines[0]},{kind:'line',id:'added',requested:lines[1]}]},unlocked:{lineIds:['added'],viaIds:[]}};
 const current={...board,lines:[old,{...lines[1],id:'added'}]};
 assert.throws(()=>buildRestorePlan(board,current,request,constraints,options));
 assert.deepEqual(buildRestorePlan(board,current,request,result,options).currentLines.map(x=>x.id),['added']);
 assert.throws(()=>buildRestorePlan(board,{...current,lines:[{...old,y1:199},current.lines[1]]},request,result,options));
});
test('stale, wider, unbounded and cross-action recovery declarations are rejected',()=>{
 for(const change of [d=>d.revision++,d=>d.operationId='other',d=>d.actualPhysicalHash='d'.repeat(64),d=>d.constraintsSha256='d'.repeat(64),d=>d.approved=false,d=>d.scope='route',d=>d.source='',d=>d.extra=true,d=>d.limits.maxRemovedLines=1.5,d=>d.limits.maxAreaMil2=Infinity,d=>d.limits.maxAddedVias=2]){const d=declaration();change(d);assert.throws(()=>boundRestoreConstraints({},d,binding));}
 assert.throws(()=>boundRestoreConstraints({pcb:{localRepair:{maxRemovedLines:1,maxAddedLines:1,maxAreaMil2:1000}}},declaration(),binding));
});
