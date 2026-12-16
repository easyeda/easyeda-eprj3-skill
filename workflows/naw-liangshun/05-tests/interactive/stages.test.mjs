import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {physicalHash,geometryHash} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {initialWorkflow,layoutFingerprint,legacyLayoutFingerprint,reviewLayoutCurrent,reviewFilesCurrent,assertStageAllows,assertAuthoringAllows,approveReviewedLayout,updateLayoutStage,routingPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';
import {layoutPreview,savedLayoutBranchSource} from '../../02-pcb-generator/assets/runtime/interactive/review.mjs';
import {placementImpact} from '../../02-pcb-generator/assets/runtime/interactive/impact.mjs';
import {checkPlacement,buildRules} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';
import {placementCandidates} from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';
const board=()=>({components:[{componentId:'c1',ref:'C1',x:10,y:20,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'S',x:5,y:20,w:8,h:10}]}],outline:{bbox:{x0:0,y0:0,x1:100,y1:100}},copperLayers:4,lines:[],vias:[],pours:[]});
function fixture(fn){const base=path.resolve('runtime/interactive/test-stage-'+process.pid),file=path.join(base,'review.txt');fs.mkdirSync(base,{recursive:true});fs.writeFileSync(file,'saved review');const b=board(),s={bindings:{sourceHash:'s',netlistSha256:'n',constraintsSha256:'c'},workflow:initialWorkflow()},r={reviewId:'review-1',layoutFingerprint:layoutFingerprint(b),bindings:s.bindings,files:[{path:file,sha256:sha256(fs.readFileSync(file))}]};s.workflow.currentReview=r;
 try{return fn(s,r,b,file);}finally{assert.ok(base.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(base,{recursive:true,force:true});}}
test('F407 historical signed-off layout reviews remain revalidatable but real changes stay rejected',()=>{
  const base='output/history/interactive-stm32f407-layout-20261028c';
  for(const d of ['layout-1793176933997-2a2c1dad','layout-1793177172723-c9d98ca2']){
    const file=path.join(base,d,'layout-review.json');if(!fs.existsSync(file))continue;
    const review=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(legacyLayoutFingerprint(review.board),review.layoutFingerprint,d);
    assert.equal(reviewLayoutCurrent(review,review.board),true,d);
    const changed=structuredClone(review.board);changed.components[0].pads[0].rotationDeg=(Number(changed.components[0].pads[0].rotationDeg)||0)+1;
    assert.equal(reviewLayoutCurrent(review,changed),false,d+' changed pad rotation');
  }
});
test('AI 单对象作者模式拒绝整板布局/布线黑盒但允许单对象动作',()=>{
  const s={authoringMode:'ai-single-object'};
  for(const action of ['plan_layout','apply_layout','plan_route','apply_route'])assert.throws(()=>assertAuthoringAllows(s,{action}),e=>e.code==='CONSTRAINT_VIOLATION');
  for(const action of ['move_component','place_component','create_segment','connect_path'])assert.doesNotThrow(()=>assertAuthoringAllows(s,{action}));
  assert.doesNotThrow(()=>assertAuthoringAllows({}, {action:'plan_layout'}));
});
test('new workflow forbids every copper entry before review while placement remains allowed',()=>{const s={workflow:initialWorkflow()};for(const action of ['create_segment','connect_path','create_via','apply_pours','finish_copper','plan_route','apply_route','replace_copper','finalize'])assert.throws(()=>assertStageAllows(s,{action},board()),e=>e.code==='CONSTRAINT_VIOLATION');assert.doesNotThrow(()=>assertStageAllows(s,{action:'move_component'},board()));});
test('a saved matching review and explicit instruction enables routing, copper changes keep that layout approval',()=>fixture((s,r,b)=>{const next=approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'用户明确确认此版并要求布线'});assert.equal(routingPermission(next,b).allowed,true);assert.equal(routingPermission(next,{...b,lines:[{id:'l'}]}).allowed,true);assert.throws(()=>approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId}),/明确指令/);}));
test('moved, rotated, flipped or changed-outline layouts invalidate review and approval',()=>fixture((s,r,b)=>{const next=approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'user'});for(const modify of [x=>x.components[0].x++,x=>x.components[0].rotationDeg=90,x=>x.components[0].layerId=2,x=>x.outline.bbox.x1++]){const changed=structuredClone(b);modify(changed);assert.equal(routingPermission(next,changed).allowed,false);assert.equal(updateLayoutStage(next,changed).workflow.stage,'LAYOUT');assert.equal(updateLayoutStage(next,changed).workflow.routingApproval,null);}}));
test('review hash list ignores only its own post-write JSON while binding every other artifact',()=>{
  const base=path.resolve('runtime/interactive/test-review-self-'+process.pid),reviewFile=path.join(base,'layout-review.json'),nativeFile=path.join(base,'PCB1.epcb2');
  fs.mkdirSync(base,{recursive:true});
  try{
    fs.writeFileSync(nativeFile,'native');const b=board(),review={layoutFingerprint:layoutFingerprint(b),coordinatesPath:reviewFile,files:[
      {path:nativeFile,sha256:sha256(fs.readFileSync(nativeFile))},
      {path:reviewFile,sha256:'pre-write-self-hash'},
    ]};
    fs.writeFileSync(reviewFile,'complete review');
    assert.equal(reviewFilesCurrent(review),true);
    fs.writeFileSync(nativeFile,'tampered');
    assert.equal(reviewFilesCurrent(review),false,'other captured files must remain hash-bound');
  }finally{assert.ok(base.startsWith(path.resolve('runtime/interactive')+path.sep));fs.rmSync(base,{recursive:true,force:true});}
});
test('tampered review artifact, wrong review ID and changed inputs do not authorize routing',()=>fixture((s,r,b,f)=>{assert.throws(()=>approveReviewedLayout(s,r,b,{approved:true,reviewId:'old',source:'user'}),e=>e.code==='STALE_STATE');assert.throws(()=>approveReviewedLayout({...s,bindings:{...s.bindings,netlistSha256:'new'}},r,b,{approved:true,reviewId:r.reviewId,source:'user'}),e=>e.code==='STALE_STATE');fs.writeFileSync(f,'edited');assert.throws(()=>approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'user'}),e=>e.code==='STALE_STATE');}));
test('native precision and array ordering are stable but pad geometry and identity are bound',()=>{const a=board(),b=structuredClone(a);b.components[0].x+=.0000001;assert.equal(layoutFingerprint(a),layoutFingerprint(b));b.components[0].pads[0].net='GND';assert.notEqual(layoutFingerprint(a),layoutFingerprint(b));});
test('actual thickness and dielectric stackup changes invalidate saved layout and write fingerprints',()=>fixture((s,r,b)=>{
  b.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',totalThickness:31.4961,layers:[{id:1,thickness:.7},{id:3,thickness:30.0961},{id:2,thickness:.7}]};
  r.layoutFingerprint=layoutFingerprint(b);r.board=structuredClone(b);
  const next=approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'delegated synthetic stage regression'});
  assert.equal(routingPermission(next,b).allowed,true);
  for(const modify of [x=>{x.nativeStackup.layers[1].thickness+=.1;x.nativeStackup.totalThickness+=.1;},x=>x.nativeStackup.layers[1].thickness+=.1,x=>delete x.nativeStackup]){
    const changed=structuredClone(b);modify(changed);
    assert.notEqual(physicalHash(b),physicalHash(changed));
    assert.notEqual(geometryHash(b),geometryHash(changed));
    assert.equal(routingPermission(next,changed).allowed,false);
    assert.equal(updateLayoutStage(next,changed).workflow.stage,'LAYOUT');
  }
}));
test('historical layout fingerprints cannot authorize new stackup evidence through legacy comparison',()=>fixture((s,r,b)=>{
  r.layoutFingerprint=legacyLayoutFingerprint(b);r.board=structuredClone(b);
  const next=approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'historical fixture'});
  b.nativeStackup={source:'PCB_Layer.getStackup',unit:'mil',totalThickness:62.9921,layers:[]};
  assert.equal(legacyLayoutFingerprint(b),r.layoutFingerprint);
  assert.equal(reviewLayoutCurrent(r,b),false);
  assert.equal(routingPermission(next,b).allowed,false);
  assert.throws(()=>approveReviewedLayout(s,r,b,{approved:true,reviewId:r.reviewId,source:'new observation'}),e=>e.code==='STALE_STATE');
}));
test('preview escapes source labels and shows native outline bounds, units and unapproved state',()=>{const b=board();b.components[0].ref='<script>x</script>';const html=layoutPreview(b,{reviewId:'r1',revision:0,layoutFingerprint:'h'});assert.ok(html.includes('&lt;script&gt;'));assert.ok(!html.includes('<script>x'));assert.ok(html.includes('viewBox="-20 -120 140 140"'));assert.ok(html.includes('布局等待审阅'));assert.ok(html.includes('mil'));});
test('moving away from connected copper is refused even when the destination is empty',()=>{const b=board(),c=b.components[0];Object.assign(c.pads[0],{hw:4,hh:5,layerId:1});b.lines=[{id:'attached',net:'S',layerId:1,x1:5,y1:20,x2:40,y2:20,widthMil:10}];const impact=placementImpact(b,c);assert.deepEqual(impact.attachedLineIds,['attached']);const r=checkPlacement(b,c,{x:80,y:80,unit:'mil'},buildRules({pcb:{edgeClearanceMil:1,componentGapMil:1}}));assert.equal(r.checks.find(x=>x.rule==='WIRED_COMPONENT').status,'FAIL');});
test('same-net traces on the opposite layer do not attach to an SMT pad',()=>{const b=board(),c=b.components[0];Object.assign(c.pads[0],{hw:4,hh:5,layerId:1});b.lines=[{id:'bottom',net:'S',layerId:2,x1:5,y1:20,x2:40,y2:20,widthMil:10}];assert.equal(placementImpact(b,c).canMoveDirectly,true);});
test('actual native envelope can reject a candidate whose pad-only boxes are clear',()=>{const b=board(),c=b.components[0];Object.assign(c.pads[0],{hw:4,hh:5,layerId:1});c.nativeEnvelope={x0:0,y0:0,x1:30,y1:40};b.components.push({componentId:'r',ref:'R1',x:70,y:60,layerId:1,pads:[{x:70,y:60,w:4,h:4,hw:2,hh:2}],nativeEnvelope:{x0:55,y0:45,x1:85,y1:75}});const r=checkPlacement(b,c,{x:40,y:40,unit:'mil'},buildRules({pcb:{edgeClearanceMil:1,componentGapMil:10}}));assert.equal(r.checks.find(x=>x.rule==='COMPONENT_COLLISION').status,'FAIL');});
test('displaying forty rejected samples must not terminate a bounded search before later legal positions',()=>{
  const b={components:[],lines:[],vias:[],pours:[],outline:{bbox:{x0:-500,y0:-500,x1:500,y1:500}},copperLayers:2};
  const target={componentId:'c',ref:'C1',x:-400,y:0,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'S',x:-400,y:0,w:10,h:10,hw:5,hh:5,layerId:1}]};
  b.components=[target,{componentId:'r',ref:'R1',x:0,y:0,layerId:1,pads:[{padNumber:'1',net:'S',x:0,y:0,w:400,h:400,hw:200,hh:200,layerId:1}]}];
  const r=placementCandidates(b,target,buildRules({pcb:{componentGapMil:20,edgeClearanceMil:10}}),{rings:6,gridMil:50,count:3});
  assert.ok(r.rejectedCount>40);assert.equal(r.acceptedCount+r.rejectedCount,r.considered);assert.ok(r.acceptedCount>1);assert.ok(r.rejectedSample.length<=8);assert.equal(r.currentPosition.isCurrentPosition,true);
});
test('saved-layout fallback cannot bypass changed revision, routing stage or missing archive hashes',()=>{const s={revision:8,workflow:{stage:'AWAITING_LAYOUT_REVIEW',currentReview:{reviewId:'r',revision:7,files:[]}}};assert.throws(()=>savedLayoutBranchSource(s,'r'),e=>e.code==='STALE_STATE');s.revision=7;s.workflow.stage='ROUTING';assert.throws(()=>savedLayoutBranchSource(s,'r'),e=>e.code==='STALE_STATE');s.workflow.stage='AWAITING_LAYOUT_REVIEW';assert.throws(()=>savedLayoutBranchSource(s,'r'),e=>e.code==='STALE_STATE');});

import {buildDiagnosticRoutingException,evaluateDiagnosticRoutingException,nativeDiagnosticDesignHash,
  verifyDiagnosticRoutingBinding} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-routing.mjs';
import {layoutDrcEvidence} from '../../02-pcb-generator/assets/runtime/workflow/lib/quality.mjs';

function diagnosticFixture({globalCount=12,footprintCount=12,explicitCounts=false}={}){
  const componentId='connector-component',footprintUuid='connector-footprint',globalId='global-edge',localId=componentId+'edge';
  const pads=Array.from({length:12},(_,i)=>({padNumber:String(i+1),net:'SIGNAL_'+i,x:20+i,y:30,w:1,h:4,
    through:false,layerId:1,nativeMechanical:{fields:{primitiveId:componentId+'pad'+i,parentId:componentId}}}));
  const b={readIntegrity:{complete:true},components:[{componentId,ref:'USB_TEST',x:20,y:30,rotationDeg:0,layerId:1,pads}],
    copperLayers:2,outline:{path:[0,0,'L',100,0,100,100,0,100,0,0]},lines:[],vias:[],pours:[],solidFills:[]};
  const record=(type,id,body)=>({type,id,body});
  const raw={ok:true,invalid:[],copperLayers:[1,2],docs:[{docType:'PCB',meta:{uuid:'isolated-pcb-A'},recs:[
    record('COMPONENT',componentId,{x:20,y:30,angle:0,layerId:1,attrs:{Designator:'USB_TEST',Footprint:footprintUuid,Device:'same-material'}}),
    record('POLY',globalId,{layerId:11,width:10,path:b.outline.path}),
    record('RULE','safe-rule',{name:'project-rule',clearance:1.18}),
    record('LAYER_PHYS','stackup',{thicknessMil:63}),
    record('ELE_PLACEHOLDER','placeholder1',{dataType:'ATTR',max:176}),
  ]},{docType:'FOOTPRINT',meta:{uuid:footprintUuid},recs:[
    record('POLY','edge',{layerId:11,width:10,path:[0,0,'L',20,0]}),
    ...pads.map((pad,i)=>record('PAD','pad'+i,{num:pad.padNumber,layerId:1,centerX:i,centerY:0,
      defaultPad:{padType:'RECT',width:1,height:4},hole:null})),
  ]}]};
  const groups=['Clearance Error','Clearance Error in the same footprint'];
  b.drc=groups.map((group,index)=>({name:group,count:12,list:[{name:'Board Outline to SMD Pad',count:12,list:pads.map((pad,i)=>{
    const outlineId=index?localId:globalId,physicalPadId=pad.nativeMechanical.fields.primitiveId;
    return {errorType:group,errorObjType:'Board Outline to SMD Pad',ruleName:'project-rule',ruleTypeName:'Safe Spacing',
      obj1:{typeName:'Board Outline',suffix:': edge'},obj2:{typeName:'SMD Pad',suffix:'(SIGNAL_'+i+'): USB_TEST_'+pad.padNumber},
      objs:[outlineId,physicalPadId],pos:{x:i,y:0},globalIndex:'err'+(i+index*12),
      explanation:{param:{minDistance:'10.6mil',shouldBe:'>= 11.8mil'},errData:{name:'project-rule',
        obj1:outlineId,obj2:physicalPadId,obj1Type:'Board Outline',obj2Type:'SMD Pad',
        errorType:'Safe Spacing',isInSameComponent:!!index,layerIds:[1],minDistance:1.06+i*.001,clearance:1.18,position:{x:i,y:0}}}};
  })}]}));
  b.drc.push({name:'Connection Error',count:1,list:[{errorType:'Connection Error',net:'SIGNAL_0',
    objs:[pads[0].nativeMechanical.fields.primitiveId],explanation:{errData:{errorType:'No Connection'}}}]});
  for(const [i,count] of [globalCount,footprintCount].entries()){
    b.drc[i].count=count;b.drc[i].list[0].count=count;b.drc[i].list[0].list.length=count;
  }
  b.drc=b.drc.filter(root=>root.count>0);
  const scope={ref:'USB_TEST',componentId,ruleName:'project-rule',
    outlineIds:[globalCount?globalId:null,footprintCount?localId:null].filter(Boolean),
    padIds:pads.slice(0,Math.max(globalCount,footprintCount)).map(pad=>pad.nativeMechanical.fields.primitiveId),
    expectedLeafCount:globalCount+footprintCount};
  if(explicitCounts)scope.expectedCounts={
    'Clearance Error':globalCount,'Clearance Error in the same footprint':footprintCount};
  const authorization={approved:true,approvedBy:'user',at:'2026-11-05T08:00:00Z',source:'Explicitly continue routing this current layout with its listed USB diagnostics'};
  const exception=buildDiagnosticRoutingException({board:b,raw,scope,authorization});
  return {b,raw,scope,authorization,exception};
}
const evaluateDiagnostic=f=>evaluateDiagnosticRoutingException({board:f.b,raw:f.raw,exception:f.exception});

test('exact diagnostic continuation preserves native FAIL and all 24 engineering leaves',()=>{
  const f=diagnosticFixture(),native=layoutDrcEvidence(f.b),result=evaluateDiagnostic(f);
  assert.equal(native.status,'FAIL');assert.equal(native.ok,false);
  assert.equal(result.ok,true);assert.equal(result.status,'EXCEPTION_ACCEPTED_NOT_VERIFIED');
  assert.deepEqual(result.nativeDrcGate,native);assert.equal(result.acceptedDiagnosticLeaves,24);
  assert.equal(result.connectionErrors,1);assert.equal(result.manufacturingAllowed,false);
  assert.equal(f.exception.productionReady,false);
});

test('diagnostic continuation rejects extra, missing and same-count duplicate native leaves',()=>{
  for(const mode of ['extra','missing','duplicate']){
    const f=diagnosticFixture(),root=f.b.drc[0],group=root.list[0];
    if(mode==='extra'){group.list.push(structuredClone(group.list[0]));group.count++;root.count++;}
    if(mode==='missing'){group.list.pop();group.count--;root.count--;}
    if(mode==='duplicate')group.list[1]=structuredClone(group.list[0]);
    assert.equal(evaluateDiagnostic(f).ok,false,mode);
  }
});

test('diagnostic signatures bind distances, required clearance, coordinates, rule and exact object metadata',()=>{
  for(const mutate of [leaf=>leaf.explanation.errData.minDistance+=.001,
    leaf=>leaf.explanation.errData.clearance+=.001,leaf=>leaf.pos.x+=.001,
    leaf=>leaf.explanation.errData.position.x+=.001,leaf=>leaf.explanation.param.shouldBe='>= 9mil',
    leaf=>leaf.ruleName='relaxed-rule',leaf=>leaf.obj2.suffix='(SIGNAL_0): OTHER_1',
    leaf=>leaf.objs[1]='other-component-pad',leaf=>leaf.explanation.errData.obj2='other-component-pad']){
    const f=diagnosticFixture();mutate(f.b.drc[0].list[0].list[0]);assert.equal(evaluateDiagnostic(f).ok,false);
  }
});

test('diagnostic continuation rejects shorts, unknown groups and errors hidden in explanation or group metadata',()=>{
  for(const mutate of [b=>b.drc.push({name:'Short Circuit',count:1,list:[{errorType:'Short Circuit'}]}),
    b=>{b.drc[0].list[0].list[0].explanation.extra={errorType:'Short Circuit'};},
    b=>{b.drc[0].unlisted={errorType:'Clearance Error'};},
    b=>{b.drc[2].list[0].explanation.extra={errorType:'Clearance Error'};},
    b=>{b.drc[0].list[0].list[0].explanation.errData.errorType='Short Circuit';}]){
    const f=diagnosticFixture();mutate(f.b);assert.equal(evaluateDiagnostic(f).ok,false);
  }
});

test('diagnostic continuation requires complete fresh DRC and exact per-group counts',()=>{
  for(const mutate of [b=>delete b.drc,b=>{b.drcError='native timeout';},b=>{b.drcUnavailable='missing';},
    b=>{b.readIntegrity.complete=false;},b=>{b.drc[0].count=11;},b=>{b.drc[1].list[0].list='malformed';}]){
    const f=diagnosticFixture();mutate(f.b);assert.equal(evaluateDiagnostic(f).ok,false);
  }
});

test('diagnostic signatures tolerate enumeration/UI changes but preserve engineering metadata',()=>{
  const f=diagnosticFixture();
  for(const root of f.b.drc.slice(0,2))for(const leaf of root.list[0].list){leaf.globalIndex='reindexed';leaf.visible=false;
    leaf.parentId='reindexed-ui-parent';leaf.explanation.errData.globalIndex='reindexed';}
  f.b.drc.reverse();for(const root of f.b.drc.filter(root=>root.list[0]?.list))root.list[0].list.reverse();
  assert.equal(evaluateDiagnostic(f).ok,true);
});

test('diagnostic binding rejects layout, source pad, net, rule, outline, stackup or protected identity changes',()=>{
  for(const mutate of [f=>{f.b.components[0].x++;f.raw.docs[0].recs[0].body.x++;},
    f=>{f.raw.docs[1].recs[1].body.defaultPad.width++;},f=>{f.b.components[0].pads[0].net='DIFFERENT';},
    f=>{f.raw.docs[0].recs[2].body.clearance=.5;},f=>{f.raw.docs[0].recs[1].body.width++;},
    f=>{f.raw.docs[0].recs[3].body.thicknessMil++;},f=>{f.raw.docs[0].recs[0].id='replacement-component';},
    f=>{f.raw.docs[1].recs[1].id='replacement-pad';},f=>{f.b.components[0].ref='OTHER';},
    f=>{f.b.components.push(structuredClone(f.b.components[0]));}]){
    const f=diagnosticFixture();mutate(f);assert.equal(evaluateDiagnostic(f).ok,false);
  }
});

test('native diagnostic projection permits isolated PCB document UUID and native ticket changes',()=>{
  const f=diagnosticFixture(),before=nativeDiagnosticDesignHash(f.raw);
  f.raw.docs[0].meta.uuid='isolated-pcb-B';f.raw.docs[0].meta.updateTime=9999;
  for(const doc of f.raw.docs)for(const record of doc.recs){record.ticket=999;record.line=999;}
  assert.equal(nativeDiagnosticDesignHash(f.raw),before);assert.equal(evaluateDiagnostic(f).ok,true);
});

test('native diagnostic projection permits supported PCB copper while preserving footprint and document geometry',()=>{
  const f=diagnosticFixture(),before=nativeDiagnosticDesignHash(f.raw);
  for(const type of ['LINE','VIA','POUR','FILL','SOLIDFILL','SOLID_FILL'])f.raw.docs[0].recs.push({type,id:type+'-new',body:{layerId:1,netName:'SIGNAL_0'}});
  f.raw.docs[0].recs.push({type:'POURED',id:'pour-result',idParsed:['POURED','POUR-new'],body:{cached:true}});
  f.b.lines.push({id:'LINE-new',net:'SIGNAL_0'});f.b.vias.push({id:'VIA-new',net:'SIGNAL_0'});
  assert.equal(nativeDiagnosticDesignHash(f.raw),before);
  assert.equal(verifyDiagnosticRoutingBinding({board:f.b,raw:f.raw,exception:f.exception}).ok,true);
  f.raw.docs[0].recs.push({type:'LINE',id:'documentation',body:{layerId:13,startX:0,endX:10}});
  assert.notEqual(nativeDiagnosticDesignHash(f.raw),before);
  const g=diagnosticFixture();g.raw.docs[1].recs.push({type:'LINE',id:'footprint-line',body:{layerId:1,startX:0,endX:10}});
  assert.equal(evaluateDiagnostic(g).ok,false);
});

test('native allocation counters may advance, but extra placeholder geometry and actual record changes remain bound',()=>{
  const f=diagnosticFixture(),before=nativeDiagnosticDesignHash(f.raw);
  f.raw.docs[0].recs.find(record=>record.type==='ELE_PLACEHOLDER').body.max=200;
  f.raw.docs[0].recs.push({type:'ELE_PLACEHOLDER',id:'placeholder2',body:{dataType:'LINE',max:10}});
  assert.equal(nativeDiagnosticDesignHash(f.raw),before);assert.equal(evaluateDiagnostic(f).ok,true);
  f.raw.docs[0].recs.at(-1).body.path=[0,0,'L',10,0];assert.notEqual(nativeDiagnosticDesignHash(f.raw),before);
});

test('explicit library UUID mappings are bijective and cannot rename component or compound pad identities',()=>{
  const f=diagnosticFixture(),renamed=structuredClone(f.raw);
  renamed.docs[1].meta.uuid='footprint-new';renamed.docs[0].recs[0].body.attrs.Footprint='footprint-new';
  assert.notEqual(nativeDiagnosticDesignHash(renamed),nativeDiagnosticDesignHash(f.raw));
  const map=[{sourceUuid:'connector-footprint',currentUuid:'footprint-new'}];
  assert.equal(nativeDiagnosticDesignHash(renamed,{documentUuidMap:map}),nativeDiagnosticDesignHash(f.raw));
  assert.throws(()=>nativeDiagnosticDesignHash(renamed,{documentUuidMap:[...map,...map]}),/bijective/);
  assert.throws(()=>nativeDiagnosticDesignHash(f.raw,{documentUuidMap:[{sourceUuid:'connector-component',currentUuid:'connector-footprint'}]}),/primitive identities/);
  assert.throws(()=>nativeDiagnosticDesignHash(f.raw,{documentUuidMap:[{sourceUuid:'connector-componentpad0',currentUuid:'connector-footprint'}]}),/primitive identities/);
  assert.throws(()=>nativeDiagnosticDesignHash(f.raw,{documentUuidMap:[{sourceUuid:'original-rule',currentUuid:'project-rule'}]}),/actual native documents/);
});

test('diagnostic artifact and explicit user authorization are required and cannot turn native failure into PASS',()=>{
  for(const mutate of [f=>{f.exception.authorization.source='';},f=>{f.exception.nativeDrcGate.status='PASS';},
    f=>{f.exception.manufacturingAllowed=true;},f=>{f.exception.signatures[0]='0'.repeat(64);},
    f=>{f.exception.exceptionHash='0'.repeat(64);}]){
    const f=diagnosticFixture();mutate(f);assert.equal(evaluateDiagnostic(f).ok,false);
  }
  const f=diagnosticFixture();
  for(const authorization of [{...f.authorization,source:''},{...f.authorization,approved:false},
    {...f.authorization,approvedBy:'agent'}, {...f.authorization,at:'invalid'}])assert.throws(()=>buildDiagnosticRoutingException({
    board:f.b,raw:f.raw,scope:f.scope,authorization}),/authorization/);
  assert.throws(()=>buildDiagnosticRoutingException({board:f.b,raw:f.raw,scope:{...f.scope,expectedLeafCount:25},authorization:f.authorization}),/exactly 24 leaves/);
});

test('explicit same-footprint-only counts support twelve exact leaves and retain the native failure',()=>{
  const f=diagnosticFixture({globalCount:0,explicitCounts:true}),result=evaluateDiagnostic(f);
  assert.equal(result.ok,true,result.reason);assert.equal(result.acceptedDiagnosticLeaves,12);
  assert.deepEqual(f.exception.counts,{'Clearance Error':0,'Clearance Error in the same footprint':12});
  assert.deepEqual(f.exception.scope.expectedCounts,f.exception.counts);
  assert.equal(result.nativeDrcGate.status,'FAIL');assert.equal(result.nativeDrcGate.ok,false);
  assert.equal(result.manufacturingAllowed,false);assert.equal(f.exception.productionReady,false);
  assert.equal(verifyDiagnosticRoutingBinding({board:f.b,raw:f.raw,exception:f.exception}).ok,true);
  assert.equal(result.connectionErrors,1);
});

test('explicit diagnostic counts are project declared rather than fixed to one count or distribution',()=>{
  for(const [globalCount,footprintCount] of [[12,12],[3,5],[5,0],[0,1]]){
    const f=diagnosticFixture({globalCount,footprintCount,explicitCounts:true}),result=evaluateDiagnostic(f);
    assert.equal(result.ok,true,result.reason);assert.equal(result.acceptedDiagnosticLeaves,globalCount+footprintCount);
  }
});

for(const [name,mutate] of [
  ['missing typed counts',scope=>delete scope.expectedCounts],
  ['null typed counts',scope=>scope.expectedCounts=null],
  ['array typed counts',scope=>scope.expectedCounts=[]],
  ['omitted zero group',scope=>delete scope.expectedCounts['Clearance Error']],
  ['unsupported group',scope=>scope.expectedCounts['Short Circuit']=0],
  ['negative group count',scope=>scope.expectedCounts['Clearance Error']=-1],
  ['fractional group count',scope=>scope.expectedCounts['Clearance Error']=.5],
  ['string group count',scope=>scope.expectedCounts['Clearance Error']='0'],
  ['unsafe group count',scope=>scope.expectedCounts['Clearance Error']=Number.MAX_SAFE_INTEGER+1],
  ['infinite group count',scope=>scope.expectedCounts['Clearance Error']=Infinity],
  ['leaf total mismatch',scope=>scope.expectedLeafCount=13],
  ['fractional leaf count',scope=>scope.expectedLeafCount=12.5],
  ['empty leaf scope',scope=>{scope.expectedLeafCount=0;scope.expectedCounts['Clearance Error in the same footprint']=0;}],
])test('explicit diagnostic scope refuses '+name,()=>{
  const f=diagnosticFixture({globalCount:0,explicitCounts:true}),scope=structuredClone(f.scope);mutate(scope);
  assert.throws(()=>buildDiagnosticRoutingException({board:f.b,raw:f.raw,scope,authorization:f.authorization}));
});

test('a twelve-leaf readback cannot reuse the legacy twenty-four-leaf declaration or artifact',()=>{
  const f=diagnosticFixture({globalCount:0,explicitCounts:true}),legacy=diagnosticFixture();
  assert.throws(()=>buildDiagnosticRoutingException({board:f.b,raw:f.raw,scope:legacy.scope,authorization:f.authorization}),/authorized counts/);
  f.exception=legacy.exception;assert.equal(evaluateDiagnostic(f).ok,false);
  legacy.exception=diagnosticFixture({globalCount:0,explicitCounts:true}).exception;
  assert.equal(evaluateDiagnostic(legacy).ok,false);
});

for(const mode of ['extra','missing','duplicate','changed','global','unsupported'])
test('twelve-leaf diagnostic acceptance rejects '+mode+' leaves',()=>{
  const f=diagnosticFixture({globalCount:0,explicitCounts:true}),root=f.b.drc[0],leaves=root.list[0];
  if(mode==='extra'){leaves.list.push(structuredClone(leaves.list[0]));leaves.count++;root.count++;}
  if(mode==='missing'){leaves.list.pop();leaves.count--;root.count--;}
  if(mode==='duplicate')leaves.list[1]=structuredClone(leaves.list[0]);
  if(mode==='changed')leaves.list[0].explanation.errData.minDistance+=.001;
  if(mode==='global')f.b.drc.unshift({name:'Clearance Error',count:1,list:[structuredClone(leaves.list[0])]});
  if(mode==='unsupported')f.b.drc.push({name:'Short Circuit',count:1,list:[{errorType:'Short Circuit'}]});
  assert.equal(evaluateDiagnostic(f).ok,false,mode);
});

test('building an exception rejects duplicate native pairs even when display coordinates differ',()=>{
  for(const changePosition of [false,true]){
    const f=diagnosticFixture({globalCount:0,explicitCounts:true}),leaves=f.b.drc[0].list[0].list;
    leaves[1]=structuredClone(leaves[0]);
    if(changePosition){leaves[1].pos.x++;leaves[1].explanation.errData.position.x++;}
    assert.throws(()=>buildDiagnosticRoutingException({board:f.b,raw:f.raw,scope:f.scope,authorization:f.authorization}),/Duplicate/);
  }
});

test('rehashing a twelve-leaf artifact cannot hide malformed counts, duplicate signatures or native PASS',()=>{
  for(const mutate of [
    exception=>exception.counts['Clearance Error']=1,
    exception=>exception.counts['Short Circuit']=0,
    exception=>delete exception.counts['Clearance Error'],
    exception=>exception.scope.expectedLeafCount=24,
    exception=>exception.scope.expectedCounts['Clearance Error']=1,
    exception=>delete exception.scope.expectedCounts,
    exception=>exception.signatures[1]=exception.signatures[0],
    exception=>exception.signatures.pop(),
    exception=>exception.nativeDrcGate.status='PASS',
  ]){
    const f=diagnosticFixture({globalCount:0,explicitCounts:true});mutate(f.exception);
    const {exceptionHash,...body}=f.exception;f.exception.exceptionHash=sha256(stableStringify(body));
    const result=verifyDiagnosticRoutingBinding({board:f.b,raw:f.raw,exception:f.exception});
    assert.equal(result.ok,false,result.reason);assert.equal(result.routingAllowed,false);
    assert.equal(result.manufacturingAllowed,false);
  }
});
