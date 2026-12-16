import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sha256} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {nativePcbGeometry} from '../../02-pcb-generator/assets/runtime/scripts/pcb-native-geometry.mjs';
import {buildDiagnosticRoutingException,verifyDiagnosticRoutingBinding,evaluateDiagnosticRoutingException} from '../../02-pcb-generator/assets/runtime/interactive/diagnostic-routing.mjs';
import {initialWorkflow,layoutFingerprint,routingPermission} from '../../02-pcb-generator/assets/runtime/interactive/stages.mjs';

const authorization={approved:true,approvedBy:'user',source:'Continue explicitly authorized diagnostic routing.',at:'2026-11-09T12:00:00.000Z'};
const uuidMap=[{sourceUuid:'fp-source',currentUuid:'fp-current'}];
const rec=(type,id,body)=>({type,id,body});
const nativeRow=({type,id,body})=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
function writeNative(file,docs){
  fs.writeFileSync(file,docs.map(doc=>[nativeRow(rec('DOCHEAD','dochead',doc.meta)),...doc.recs.map(nativeRow)].join('\n')).join('\n\n')+'\n');
}

function makeFixture(t,{baselineMutator=()=>{}}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-diagnostic-zindex-'));
  t.after(()=>{const target=path.resolve(dir),root=path.resolve(os.tmpdir())+path.sep;
    assert.ok(target.startsWith(root));fs.rmSync(target,{recursive:true,force:true});});
  const projectPath=path.join(dir,'candidate.eprj3'),nativeFile=path.join(dir,'pcb','PCB1.epcb2');
  fs.mkdirSync(path.dirname(nativeFile));fs.writeFileSync(projectPath,'isolated test project');
  const componentId='connector',ref='J_TEST';
  const pad=rec('PAD','pad-1',{layerId:1,num:'1',centerX:0,centerY:0,padAngle:0,padOffsetX:0,padOffsetY:0,
    relativeAngle:0,plated:true,hole:null,defaultPad:{padType:'RECT',width:8,height:8},netName:'SIGNAL'});
  const docs=[
    {meta:{docType:'PCB',uuid:'pcb-current'},recs:[
      rec('COMPONENT',componentId,{x:50,y:50,angle:0,layerId:1,attrs:{Designator:ref,Footprint:'fp-current',Value:'connector'}}),
      rec('ATTR','attr-footprint',{parentId:componentId,layerId:3,key:'Footprint',value:'fp-current',x:null,y:null,zIndex:71}),
      rec('ATTR','attr-designator',{parentId:componentId,layerId:3,key:'Designator',value:ref,x:50,y:50,zIndex:72}),
      rec('LAYER','["LAYER",1]',{layerId:1,layerType:'TOP',use:true}),
      rec('LAYER','["LAYER",2]',{layerId:2,layerType:'BOTTOM',use:true}),
      rec('LAYER','["LAYER",3]',{layerId:3,layerType:'TOP_SILK',use:true}),
      rec('LAYER','["LAYER",4]',{layerId:4,layerType:'BOT_SILK',use:true}),
      rec('RULE','clearance',{clearance:4}),rec('STACKUP','stackup',{totalThickness:40}),
      rec('POLY','edge',{layerId:11,path:[0,0,'L',0,200,200,200,200,0,0,0]})]},
    {meta:{docType:'FOOTPRINT',uuid:'fp-current'},recs:[pad,
      rec('POLY','cutout',{layerId:11,path:[0,-5,'L',0,5,120,5,120,-5,0,-5]})]}
  ];
  baselineMutator(docs);writeNative(nativeFile,docs);
  const raw=nativePcbGeometry(nativeFile),board={project:{pcbUuid:'pcb-current'},readIntegrity:{complete:true},copperLayers:2,
    outline:{bbox:{x0:0,y0:0,x1:200,y1:200}},lines:[],vias:[],pours:[],solidFills:[],components:[{
      componentId,ref,x:50,y:50,rotationDeg:0,layerId:1,pads:raw.pads.map(p=>({padNumber:p.num,net:p.net,x:p.x,y:p.y,
        w:p.hw*2,h:p.hh*2,hw:p.hw,hh:p.hh,layerId:1,through:false,nativeMechanical:{fields:{primitiveId:p.id}}}))}]};
  const scope={ref,componentId,ruleName:'test-rule',outlineIds:['edge',componentId+'cutout'],padIds:[componentId+'pad-1'],
    expectedLeafCount:2,expectedCounts:{'Clearance Error':1,'Clearance Error in the same footprint':1}};
  board.drc=['Clearance Error','Clearance Error in the same footprint'].map((name,index)=>({name,count:1,list:[{
    errorType:name,errorObjType:'Board Outline to SMD Pad',ruleName:scope.ruleName,ruleTypeName:'Safe Spacing',
    objs:[scope.outlineIds[index],scope.padIds[0]],obj1:{typeName:'Board Outline'},obj2:{typeName:'SMD Pad',suffix:': '+ref+'_1'},
    explanation:{param:{minDistance:'1mil',shouldBe:'>= 4mil'},errData:{obj1:scope.outlineIds[index],obj2:scope.padIds[0],obj1Type:'Board Outline',obj2Type:'SMD Pad',
      name:scope.ruleName,errorType:'Safe Spacing',isInSameComponent:index===1,layerIds:[1],minDistance:1,clearance:4}}
  }]}));
  const exception=buildDiagnosticRoutingException({board,raw,scope,authorization,documentUuidMap:uuidMap});
  const referencePath=path.join(dir,'reviewed-native.epcb2');fs.copyFileSync(nativeFile,referencePath);
  const referenceEntry={path:referencePath,sha256:sha256(fs.readFileSync(referencePath))};
  const exceptionPath=path.join(dir,'exception.json');fs.writeFileSync(exceptionPath,JSON.stringify(exception));
  const mapPath=path.join(dir,'uuid-map.json');fs.writeFileSync(mapPath,JSON.stringify({pairs:uuidMap}));
  const mapBytes=fs.readFileSync(mapPath);
  const review={reviewId:'review-zindex',diagnosticException:exception,
    diagnosticAcceptance:{ok:true,routingAllowed:true,status:'EXCEPTION_ACCEPTED_NOT_VERIFIED'},
    diagnosticBinding:{exceptionHash:exception.exceptionHash,exceptionPath,exceptionSha256:sha256(fs.readFileSync(exceptionPath)),
      documentUuidMapPath:mapPath,documentUuidMapSha256:sha256(mapBytes),nativeFile},
    nativeDrcGate:exception.nativeDrcGate,files:[referenceEntry]};
  const bindings={projectPath,sourceHash:'source',netlistSha256:'netlist',constraintsSha256:'constraints'};
  review.bindings=bindings;review.layoutFingerprint=layoutFingerprint(board);
  const state={authoringMode:'ai-single-object',bindings,
    workflow:{...initialWorkflow(),stage:'ROUTING',currentReview:review,routingApproval:{approved:true,reviewId:review.reviewId,
      layoutFingerprint:layoutFingerprint(board),diagnosticExceptionHash:exception.exceptionHash}}};
  const rawFor=mutator=>{
    const current=structuredClone(docs);mutator(current);writeNative(nativeFile,current);
    return {docs:current,raw:nativePcbGeometry(nativeFile)};
  };
  return {dir,docs,nativeFile,referencePath,referenceEntry,exception,board,scope,review,state,raw,rawFor,
    verify:(currentRaw=raw,files=[])=>verifyDiagnosticRoutingBinding({board,raw:currentRaw,exception,documentUuidMap:uuidMap,nativeReferenceFiles:files}),
    evaluate:(currentBoard=board,currentRaw=raw,files=[])=>evaluateDiagnosticRoutingException({board:currentBoard,raw:currentRaw,
      exception,documentUuidMap:uuidMap,nativeReferenceFiles:files})};
}

const changeZ=docs=>{for(const r of docs[0].recs.filter(r=>r.type==='ATTR'))r.body.zIndex-=70;};
const currentAttrs=docs=>docs[0].recs.filter(r=>r.type==='ATTR');

test('exact protected hash stays strict-compatible without a native reference',t=>{
  const f=makeFixture(t),result=f.verify();
  assert.equal(result.ok,true,result.reason);assert.equal(result.nativeDesignEquivalence,undefined);
  assert.equal(result.nativeDrcGate.status,'FAIL');assert.equal(result.manufacturingAllowed,false);
});

test('review-bound zIndex-only fallback proves equivalence in binding and full evaluation paths',t=>{
  const f=makeFixture(t),before=structuredClone(f.raw),oldException=structuredClone(f.exception);
  const {raw}=f.rawFor(changeZ);
  const strict=f.verify(raw);assert.equal(strict.ok,false);
  assert.equal(strict.reason,'Diagnostic protected design binding changed: nativeDesignHash');
  const bound=f.verify(raw,f.review.files),evaluated=f.evaluate(f.board,raw,f.review.files);
  assert.equal(bound.ok,true,bound.reason);assert.equal(evaluated.ok,true,evaluated.reason);
  for(const proof of [bound,evaluated]){
    assert.equal(proof.nativeDrcGate.status,'FAIL');assert.equal(proof.manufacturingAllowed,false);
    assert.equal(proof.nativeDesignEquivalence.kind,'PCB_RENDER_STATE_ONLY');
    assert.equal(proof.nativeDesignEquivalence.strictFailure.reason,'Diagnostic protected design binding changed: nativeDesignHash');
    assert.equal(proof.nativeDesignEquivalence.reference.fileSha256,f.referenceEntry.sha256);
    assert.equal(proof.nativeDesignEquivalence.changes.length,2);
    assert.equal(proof.nativeDesignEquivalence.status,'DIAGNOSTIC_ONLY_NOT_VERIFIED');
  }
  assert.equal(before.docs[0].recs.find(r=>r.id==='attr-footprint').body.zIndex,71);
  assert.equal(f.raw.docs[0].recs.find(r=>r.id==='attr-footprint').body.zIndex,71);
  assert.deepEqual(f.exception,oldException);
  f.rawFor(changeZ);
  const permission=routingPermission(f.state,f.board);
  assert.equal(permission.allowed,true,permission.diagnostic?.proof?.reason);
  assert.equal(permission.diagnostic.proof.nativeDesignEquivalence.changes.length,2);
  assert.equal(permission.diagnostic.manufacturingAllowed,false);
});

test('reference file must be present, review-hash bound, and reproduce the exception hash',t=>{
  const f=makeFixture(t),{raw}=f.rawFor(changeZ);
  assert.equal(f.verify(raw).ok,false);
  fs.appendFileSync(f.referencePath,' ');
  assert.equal(f.verify(raw,f.review.files).ok,false,'drifted reference rejected');
  fs.copyFileSync(f.nativeFile,f.referencePath);
  const changed=structuredClone(f.docs);changed[0].recs.find(r=>r.type==='STACKUP').body.totalThickness++;
  const wrongPath=path.join(f.dir,'wrong-hash.epcb2');writeNative(wrongPath,changed);
  const wrongEntry={path:wrongPath,sha256:sha256(fs.readFileSync(wrongPath))};
  assert.equal(f.verify(raw,[wrongEntry]).ok,false,'a newly hash-bound but wrong baseline is not authoritative');
});

test('fallback rejects a wrong PCB identity or incomplete UUID map',t=>{
  const f=makeFixture(t),{raw}=f.rawFor(changeZ);
  const wrongIdentity=structuredClone(f.docs);wrongIdentity[0].meta.uuid='another-pcb';
  const wrongPath=path.join(f.dir,'wrong-pcb.epcb2');writeNative(wrongPath,wrongIdentity);
  const wrongEntry={path:wrongPath,sha256:sha256(fs.readFileSync(wrongPath))};
  assert.equal(f.verify(raw,[wrongEntry]).ok,false);
  const result=verifyDiagnosticRoutingBinding({board:f.board,raw,exception:f.exception,documentUuidMap:[],nativeReferenceFiles:f.review.files});
  assert.equal(result.ok,false);
});

for(const [label,mutate] of [
  ['removed current zIndex',docs=>{changeZ(docs);delete currentAttrs(docs)[0].body.zIndex;}],
  ['fractional zIndex',docs=>{changeZ(docs);currentAttrs(docs)[0].body.zIndex=1.5;}],
  ['string zIndex',docs=>{changeZ(docs);currentAttrs(docs)[0].body.zIndex='1';}],
  ['unsafe zIndex',docs=>{changeZ(docs);currentAttrs(docs)[0].body.zIndex=Number.MAX_SAFE_INTEGER+1;}],
  ['attribute value',docs=>{changeZ(docs);currentAttrs(docs).find(r=>r.body.key==='Designator').body.value='other';}],
  ['attribute position',docs=>{changeZ(docs);currentAttrs(docs)[0].body.x=2;}],
  ['attribute layer',docs=>{changeZ(docs);currentAttrs(docs)[0].body.layerId=4;}],
  ['unknown attribute layer',docs=>{changeZ(docs);currentAttrs(docs)[0].body.layerId=9;}],
  ['added PCB attribute',docs=>{changeZ(docs);docs[0].recs.push(rec('ATTR','extra',{parentId:'connector',layerId:3,key:'Value',value:'x',zIndex:5}));}],
  ['deleted PCB attribute',docs=>{changeZ(docs);docs[0].recs=docs[0].recs.filter(r=>r.id!=='attr-designator');}],
  ['added protected PCB record',docs=>{changeZ(docs);docs[0].recs.push(rec('RULE','second-rule',{clearance:5}));}],
  ['deleted protected PCB record',docs=>{changeZ(docs);docs[0].recs=docs[0].recs.filter(r=>r.id!=='clearance');}],
  ['changed protected PCB record type',docs=>{changeZ(docs);docs[0].recs.find(r=>r.id==='clearance').type='STACKUP';}],
  ['footprint pad geometry',docs=>{changeZ(docs);docs[1].recs.find(r=>r.type==='PAD').body.defaultPad.width++;}],
  ['footprint copper geometry',docs=>{changeZ(docs);docs[1].recs.push(rec('POLY','copper',{layerId:1,path:[0,0,'L',0,1,1,1,1,0,0,0]}));}],
  ['protected rule',docs=>{changeZ(docs);docs[0].recs.find(r=>r.type==='RULE').body.clearance++;}],
  ['LAYER header/body identity conflict',docs=>{changeZ(docs);docs[0].recs.find(r=>r.id==='["LAYER",3]').body.layerId=1;}],
  ['layer declared copper',docs=>{changeZ(docs);docs[0].recs.find(r=>r.id==='["LAYER",3]').body.layerType='TOP';}],
])test('render-order fallback rejects '+label,t=>{
  const f=makeFixture(t),{raw}=f.rawFor(mutate),result=f.verify(raw,f.review.files);
  assert.equal(result.ok,false,label);assert.equal(result.manufacturingAllowed,false);
});

test('render-order fallback rejects a missing reference zIndex',t=>{
  const f=makeFixture(t,{baselineMutator:docs=>delete currentAttrs(docs)[0].body.zIndex});
  const {raw}=f.rawFor(docs=>currentAttrs(docs)[0].body.zIndex=99);
  const result=f.verify(raw,f.review.files);
  assert.equal(result.ok,false);
  assert.match(result.reason,/safe integers/);
});

test('render-state fallback restores only exact DRC display fields and rejects other primitive changes',t=>{
  const f=makeFixture(t,{baselineMutator:docs=>{docs[0].recs.push(rec('PRIMITIVE','["PRIMITIVE","DRC",0]',{display:true,color:'#FFCC00'}));
    docs[0].recs.push(rec('PRIMITIVE','["PRIMITIVE",null]',{display:true,pick:false,transparency:null,viewMode:null}));}});
  const change=docs=>{changeZ(docs);docs[0].recs.find(r=>r.id==='["PRIMITIVE","DRC",0]').body.display=false;
    docs[0].recs.find(r=>r.id==='["PRIMITIVE",null]').body.display=false;};
  const {raw}=f.rawFor(change),result=f.verify(raw,f.review.files);
  assert.equal(result.ok,true,result.reason);assert.equal(result.nativeDesignEquivalence.kind,'PCB_RENDER_STATE_ONLY');
  assert.equal(result.nativeDesignEquivalence.restorations.length,4);
  for(const mutate of [docs=>docs[0].recs.find(r=>r.id==='["PRIMITIVE","DRC",0]').body.color='#000000',
    docs=>{const r=docs[0].recs.find(r=>r.id==='["PRIMITIVE",null]');r.body.unknown=true;},
    docs=>docs[0].recs.push(rec('PRIMITIVE','["PRIMITIVE","OTHER"]',{display:false}))]){
    const changed=f.rawFor(x=>{change(x);mutate(x);});assert.equal(f.verify(changed.raw,f.review.files).ok,false);
  }
});test('actual raw copperLayers cannot classify silk attributes as harmless',t=>{
  const f=makeFixture(t),{raw}=f.rawFor(changeZ);
  raw.copperLayers=[1,2,3];
  const result=f.verify(raw,f.review.files);
  assert.equal(result.ok,false);assert.match(result.reason,/declared copper/);
});

test('legacy routing copper exclusions remain unchanged while fresh DRC leaves remain exact',t=>{
  const f=makeFixture(t),{docs,raw}=f.rawFor(current=>{
    changeZ(current);current[0].recs.push(rec('LINE','diagnostic-route',{layerId:1,netName:'SIGNAL',startX:50,startY:50,endX:60,endY:50,width:4}));
  });
  const binding=f.verify(raw,f.review.files);
  assert.equal(binding.ok,true,binding.reason);
  const altered=structuredClone(f.board);altered.drc[0].list[0].explanation.errData.minDistance=2;
  const evaluated=f.evaluate(altered,raw,f.review.files);
  assert.equal(evaluated.ok,false);assert.equal(evaluated.manufacturingAllowed,false);
  assert.ok(docs[0].recs.some(r=>r.id==='diagnostic-route'));
});




