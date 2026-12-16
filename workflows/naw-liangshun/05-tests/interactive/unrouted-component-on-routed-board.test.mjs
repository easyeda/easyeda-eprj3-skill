import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {parseSimpleOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-simple-outline.mjs';
import {nativeCopperOutline} from '../../02-pcb-generator/assets/runtime/scripts/pcb-copper-boundary.mjs';
import {predictPlacementGeometry} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-only.mjs';
import {buildLayoutPlan,bindPlacementProjectRules,verifyPlacementNativeApplication} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {createPlacementSourceBinding} from '../../02-pcb-generator/assets/runtime/interactive/placement-proof.mjs';
import {routedPlacementReviewProof} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {layoutFingerprint,updateLayoutStage} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {sha256,stableStringify,actionRequestHash} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {geometryHash,physicalHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';

const dir=new URL('../fixtures/placement-native/concave-import-bootstrap/',import.meta.url);
const boardFor=raw=>({outline:raw.outline,readIntegrity:{complete:true},copperLayers:2,
  lines:raw.lines.map(l=>({...l,widthMil:l.w,layerId:l.layer})),
  vias:raw.vias.map(v=>({...v,diameterMil:v.diameter,holeMil:v.holeDiameter})),pours:[],solidFills:[],
  components:raw.docs.find(d=>d.docType==='PCB').recs.filter(r=>r.type==='COMPONENT').map(r=>({
    componentId:r.id,ref:r.body.attrs.Designator,x:r.body.x,y:r.body.y,rotationDeg:r.body.angle,layerId:r.body.layerId,
    pads:raw.pads.filter(p=>p.ref===r.body.attrs.Designator).map(p=>{
      const w=Number((p.hw*2).toFixed(1)),h=Number((p.hh*2).toFixed(1)),a=p.ang*Math.PI/180,c=Math.abs(Math.cos(a)),s=Math.abs(Math.sin(a));
      return {padNumber:String(p.num),net:p.net,x:Math.round(p.rx*10)/10,y:Math.round(p.ry*10)/10,hw:(c*w+s*h)/2,hh:(s*w+c*h)/2,w,h,rotationDeg:p.ang,layerId:p.layer,through:p.through,
        nativePadShape:[p.shape,w,h],nativeMechanical:{fields:{primitiveId:p.id,parentId:r.id}}};})
  }))});
function fixture(){
  let raw=nativePcbGeometry(new URL('PCB1.epcb2',dir));raw.outline=parseSimpleOutline(nativeCopperOutline(raw));
  const circuit=JSON.parse(fs.readFileSync(new URL('source-contract.json',dir),'utf8'));circuit.pcb.layoutOnly=true;
  const plan=buildLayoutPlan(raw,boardFor(raw),circuit,{taskId:'unrouted-placement-test',revision:0,constraints:circuit});
  raw=predictPlacementGeometry(raw,plan.layout.positions);
  raw.lines.push({id:'protected-line',net:'UNRELATED',layer:2,x1:30,y1:30,x2:60,y2:30,w:8});
  const coordSources=Object.fromEntries(circuit.components.map(c=>[c.ref,'agent_choice']));
  const pose={...plan.layout.positions.R1,x:plan.layout.positions.R1.x+1};
  return {raw,circuit,coordSources,pose};
}
const admission=f=>bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,boardFor(f.raw),{coordSources:f.coordSources}).placementProjectCheck('R1',f.pose);
const writeback=(f,after)=>verifyPlacementNativeApplication(f.raw,after,f.circuit,{action:'move_component',target:{ref:'R1'},parameters:{x:f.pose.x,y:f.pose.y,rotationDeg:f.pose.rotation,layerId:1}},
  {coordSources:f.coordSources,beforeBoard:boardFor(f.raw),afterBoard:boardFor(after)});

test('decided unrouted target can move with unrelated copper preserved in admission and native readback',()=>{
  const f=fixture(),text=JSON.stringify(f.raw),planned=admission(f);
  assert.equal(planned.ok,true,JSON.stringify(planned));assert.equal(planned.incremental.copperPlacement.ok,true);
  const after=predictPlacementGeometry(f.raw,{R1:f.pose}),result=writeback(f,after);
  assert.equal(result.ok,true,JSON.stringify(result));assert.equal(result.fullLayoutVerified,false);
  assert.equal(JSON.stringify(f.raw),text);
});

test('wired target, obstructed destination and unknown evidence remain rejected',()=>{
  for(const change of [
    f=>{const p=f.raw.pads.find(p=>p.ref==='R1');f.raw.lines[0]={id:'attached',net:p.net,layer:p.layer,x1:p.rx??p.x,y1:p.ry??p.y,x2:(p.rx??p.x)+100,y2:p.ry??p.y,w:8};},
    f=>{f.raw.lines[0]={id:'obstructing',net:'UNRELATED',layer:2,x1:f.pose.x-20,y1:f.pose.y,x2:f.pose.x+20,y2:f.pose.y,w:8};},
    f=>{delete f.raw.lines[0].w;},
    f=>{f.coordSources.C1='generated_seed';},
    f=>{f.coordSources.C1='unknown';},
    f=>{f.raw.pours.push({id:'pour'});},
    f=>{f.raw.solidFills.push({id:'fill'});},
    f=>{f.raw.tears.push({id:'tear'});},
    f=>{f.raw.fills.push({id:'derived-fill'});},
    f=>{f.raw.unsupportedCopper.push({id:'arc'});},
  ]){const f=fixture();change(f);assert.equal(admission(f).ok,false);}
  const f=fixture(),rules=bindPlacementProjectRules(buildRules(f.circuit),f.raw,f.circuit,{...boardFor(f.raw),readIntegrity:{complete:false}},{coordSources:f.coordSources});
  assert.equal(rules.placementProjectCheck('R1',f.pose).ok,false);
});

test('preserved vias are allowed only away from old target copper and the destination envelope',()=>{
  const f=fixture();f.raw.vias.push({id:'protected-via',net:'UNRELATED',x:50,y:50,diameter:20,holeDiameter:12});
  assert.equal(admission(f).ok,true);
  for(const change of [
    g=>{g.raw.vias.push({id:'obstructing-via',net:'UNRELATED',x:g.pose.x,y:g.pose.y,diameter:20,holeDiameter:12});},
    g=>{const p=g.raw.pads.find(p=>p.ref==='R1');g.raw.vias.push({id:'attached-via',net:p.net,x:p.rx??p.x,y:p.ry??p.y,diameter:20,holeDiameter:12});},
    g=>{g.raw.vias.push({id:'unknown-via',net:'UNRELATED',x:50,y:50,diameter:20});},
    g=>{const p=g.raw.pads.find(p=>p.ref==='R1');g.raw.lines[0]={id:'pad-edge-contact',net:p.net,layer:p.layer,x1:(p.rx??p.x)+p.hw-1,y1:p.ry??p.y,x2:(p.rx??p.x)+p.hw+10,y2:p.ry??p.y,w:1};},
  ]){const g=fixture();change(g);assert.equal(admission(g).ok,false);}
  for(const change of [a=>a.vias.pop(),a=>{a.vias[0].x+=1;},a=>{a.vias[0].id='changed';}]){
    const after=structuredClone(predictPlacementGeometry(f.raw,{R1:f.pose}));change(after);
    assert.equal(writeback(f,after).ok,false);
  }
});

test('post-write copper deletion or geometry drift cannot pass placement proof',()=>{
  for(const change of [a=>a.lines.pop(),a=>{a.lines[0].x2+=1;},a=>{a.lines[0].id='changed';}]){
    const f=fixture(),after=structuredClone(predictPlacementGeometry(f.raw,{R1:f.pose}));change(after);
    const result=writeback(f,after);assert.equal(result.ok,false);
  }
});

test('routing placement review requires one source-proved commit and preserves the original review',()=>{
  const f=fixture(),board=boardFor(f.raw),afterRaw=structuredClone(predictPlacementGeometry(f.raw,{R1:f.pose}));
  for(const doc of afterRaw.docs.filter(d=>d.docType==='PCB'))for(const r of doc.recs)if(r.type==='ATTR'&&r.body.parentId===board.components.find(c=>c.ref==='R1').componentId&&Number.isFinite(r.body.x)){r.body.x+=1;}
  const after=boardFor(afterRaw),target=board.components.find(c=>c.ref==='R1'),request={taskId:'test',action:'move_component',target:{ref:'R1',componentId:target.componentId},parameters:{x:f.pose.x,y:f.pose.y,rotationDeg:f.pose.rotation,layerId:1}};
  const before={board,placementContext:{raw:f.raw,coordSources:f.coordSources},placementSourceBinding:createPlacementSourceBinding(f.raw,board,request)};
  const file=fileURLToPath(new URL('../fixtures/placement-native/concave-import-bootstrap/source-contract.json',import.meta.url));
  const bindings={sourceHash:'source',constraintsSha256:'rules',netlistSha256:'netlist'},review={reviewId:'prior',layoutFingerprint:layoutFingerprint(board),bindings,files:[{path:file,sha256:sha256(fs.readFileSync(file))}]};
  const approval={approved:true,reviewId:'prior',layoutFingerprint:review.layoutFingerprint};
  let state={revision:5,lastOperationId:'move',geometryHash:geometryHash(after),bindings,workflow:{stage:'ROUTING',reviewRequired:true,currentReview:review,routingApproval:approval}};
  state=updateLayoutStage(state,after,{routedPlacement:{operationId:'move',evidence:'act.json'}});state.revision=6;
  const prepare={kind:'prepare',operationId:'move',beforeGeometryHash:geometryHash(board),requestHash:actionRequestHash(request),placementContextHash:sha256(stableStringify(before.placementContext)),placementSourceBindingHash:before.placementSourceBinding.sha256};
  const commit={kind:'commit',operationId:'move',observedRevision:5,committedRevision:6,afterPhysicalHash:physicalHash(after),requestHash:prepare.requestHash};
  const args={state,board:after,raw:afterRaw,before,request,circuit:f.circuit,prepare,commit};
  const proof=routedPlacementReviewProof(args);assert.equal(proof.ok,true);assert.equal(proof.geometry.status,'PLACEMENT_GEOMETRY_ONLY');
  assert.equal(state.workflow.currentReview,null);assert.equal(state.workflow.routingApproval,null);
  for(const change of [
    a=>{a.commit.committedRevision++;},a=>{a.state.lastOperationId='other';},a=>{a.before.placementContext.coordSources.R1='unknown';},
    a=>{a.board.lines=[];},a=>{a.raw.lines=[];},a=>{a.request.parameters.x++;},a=>{a.state.workflow.routedPlacementReview.approval.approved=false;},
  ]){const bad=structuredClone(args);change(bad);assert.throws(()=>routedPlacementReviewProof(bad));}
});
