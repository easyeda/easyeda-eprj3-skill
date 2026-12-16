import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {servicePlanReviewComplete} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {layoutFingerprint} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';

function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-service-completed-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'native.epcb2');fs.writeFileSync(file,'Independent synthetic archived native binding');
  const pcb={layoutServices:[{id:'service',anchor:'PART',members:['PART'],role:'test',reason:'Independent endpoint fixture'}],escapeCorridors:false};
  const pose={id:'part-id',x:100,y:200,rotation:90,layer:2},evidence={schema:'pcb-bound-layout-service-plan/v1',afterHash:'constraints',
    request:structuredClone(pcb),poses:[{ref:'PART',before:{...pose,x:0},final:pose}],protectedPoses:[]};
  const board={readIntegrity:{complete:true},copperLayers:4,outline:{path:[0,0,'L',400,0,400,400,0,400,0,0]},
    components:[{ref:'PART',componentId:'part-id',x:100,y:200,rotationDeg:90,layerId:2,pads:[]}],lines:[],vias:[],pours:[],solidFills:[]};
  const closed=sessionId=>({ok:true,closed:true,sessionId,raw:{status:'closed',sessionId}});
  const bindings={sourceHash:'source',netlistSha256:'independent'},record={kind:'layout-review',reviewId:'frozen-review',revision:5};
  const review={schema:'pcb-layout-review/v1',reviewId:record.reviewId,revision:5,bindings:{...bindings,constraintsSha256:'constraints'},board,
    files:[{path:file,sha256:sha256(fs.readFileSync(file))}],layoutFingerprint:layoutFingerprint(board),layout:{status:'PASS'},project:{status:'PASS'},
    nativeDrcGate:{ok:true},coldOpenConsistent:true,coldProof:{bothNativeReadbacksBound:true,postCloseNativeBound:true},
    writerSessionClose:closed('writer'),coldSessionClose:closed('cold')};
  review.projectPath=path.join(dir,'synthetic.eprj3');record.projectPath=review.projectPath;record.layoutFingerprint=review.layoutFingerprint;
  return {pcb,evidence,bindings,record,review};
}
const check=f=>servicePlanReviewComplete(f.review,f.record,f.evidence,f.bindings,f.pcb);
test('strict cold-reviewed final service poses become provenance without erasing requirements',t=>{
  const f=fixture(t),before=JSON.stringify(f);assert.equal(check(f),true);assert.equal(JSON.stringify(f),before);
  f.pcb.powerNets=[{name:'SUPPLY',widthMil:24}];assert.equal(check(f),true);
});
for(const [name,change]of [
  ['old unfinished pose',f=>{f.review.board.components[0].x=0;f.review.layoutFingerprint=layoutFingerprint(f.review.board);}],
  ['changed identity',f=>{f.review.board.components[0].componentId='other';f.review.layoutFingerprint=layoutFingerprint(f.review.board);}],
  ['different netlist',f=>{f.bindings.netlistSha256='other';}],
  ['different source',f=>{f.bindings.sourceHash='other';}],
  ['wrong constraints',f=>{f.review.bindings.constraintsSha256='other';}],
  ['changed services',f=>{f.pcb.layoutServices[0].reason='Changed hard service scope';}],
  ['changed escape requirement',f=>{f.pcb.escapeCorridors={mode:'hard'};}],
  ['failed strict layout',f=>{f.review.layout.status='FAIL';}],
  ['failed native gate',f=>{f.review.nativeDrcGate.ok=false;}],
  ['missing post-close proof',f=>{delete f.review.coldProof.postCloseNativeBound;}],
  ['reused writer',f=>{f.review.coldSessionClose=f.review.writerSessionClose;}],
  ['unconfirmed close',f=>{f.review.coldSessionClose.raw.status='open';}],
  ['changed native archive',f=>{fs.appendFileSync(f.review.files[0].path,'changed');}],
  ['unbound board fingerprint',f=>{f.review.layoutFingerprint='changed';}],
  ['wrong ledger review',f=>{f.record.reviewId='other';}],
  ['changed ledger fingerprint',f=>{f.record.layoutFingerprint='other';}],
  ['changed ledger native project',f=>{f.record.projectPath='other';}],
  ['empty plan',f=>{f.evidence.poses=[];}],
  ['unprotected extra component',f=>{f.review.board.components.push({...f.review.board.components[0],ref:'EXTRA',componentId:'extra'});f.review.layoutFingerprint=layoutFingerprint(f.review.board);}],
  ['routed review',f=>{f.review.board.lines.push({id:'line'});}]
])test('unfinished or invalid service evidence remains constrained: '+name,t=>{
  const f=fixture(t);change(f);assert.equal(check(f),false);
});
