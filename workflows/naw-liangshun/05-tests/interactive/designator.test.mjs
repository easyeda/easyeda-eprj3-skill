import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {attributeSha256,resolveDesignator,checkDesignatorPlacement,verifyDesignatorBounds,designatorSourceUnchanged,invalidateDesignatorReview} from '../../02-pcb-generator/assets/runtime/interactive/designator.mjs';
import {validateActionRequest,sha256,stableStringify,ACTION_SCHEMA} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {classifyWriteOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';

const attr={id:'a',type:'ATTR',body:{parentId:'c',key:'Designator',value:'R1',x:100,y:140,layerId:3,locked:false,valueVisible:true,keyVisible:false,fontSize:45,angle:0}};
const raw=()=>({ok:true,invalid:[],docs:[{docType:'PCB',meta:{uuid:'pcb'},recs:[structuredClone(attr)]}]});
const designator=()=>({attributeId:'a',expectedAttributeSha256:attributeSha256(attr),x:200,y:240,unit:'mil'});
const request=()=>({schema:ACTION_SCHEMA,taskId:'demo',attemptId:'attempt-a',operationId:'op-a',observedRevision:0,
  action:'move_component',target:{componentId:'c',ref:'R1'},parameters:{x:200,y:200,unit:'mil',designator:designator()}});
const envelope=()=>({points:[[-10,-10],[10,10]],source:'native-envelope'});
const board=()=>({components:[{ref:'R1',componentId:'c',x:100,y:100,rotationDeg:0,layerId:1,pads:[],nativePlacementGeometry:envelope()},
  {ref:'R2',componentId:'other',x:400,y:100,rotationDeg:0,layerId:1,pads:[],nativePlacementGeometry:envelope()}],outline:{bbox:{x0:0,y0:0,x1:600,y1:600}}});
function bounds(){
  const body={schema:'pcb-designator-bounds/v1',pcbUuid:'pcb',items:[{id:'a',parentId:'c',componentX:100,componentY:100,ref:'R1',attribute:structuredClone(attr.body),attributeSha256:attributeSha256(attr),box:{x0:90,x1:110,y0:130,y1:150}},
    {id:'other-a',parentId:'other',componentX:400,componentY:100,ref:'R2',attribute:{...attr.body,parentId:'other',value:'R2',x:400,y:140},box:{x0:390,x1:410,y0:130,y1:150}}]};
  return {...body,sha256:sha256(stableStringify(body))};
}
test('Designator protocol allows only complete ATTR binding and finite position-only parameters',()=>{
  const q=request();assert.doesNotThrow(()=>validateActionRequest(q));
  for(const change of [d=>d.fontSize=20,d=>d.rotationDeg=90,d=>d.x=Infinity,d=>delete d.unit,d=>d.unit='mm',d=>d.expectedAttributeSha256='bad']){
    const bad=request();change(bad.parameters.designator);assert.throws(()=>validateActionRequest(bad));
  }
});
test('Designator source binding refuses ambiguous, locked, hidden, renamed, style-changed, or stale ATTRs',()=>{
  assert.equal(resolveDesignator(raw(),request().target,designator()).id,'a');
  for(const change of [r=>r.docs[0].recs.push(structuredClone(attr)),r=>r.docs[0].recs[0].body.locked=true,
    r=>r.docs[0].recs[0].body.valueVisible=false,r=>r.docs[0].recs[0].body.value='OTHER',r=>r.docs[0].recs[0].body.fontSize=20,r=>r.docs[0].recs[0].body.x++]){
    const bad=raw();change(bad);assert.throws(()=>resolveDesignator(bad,request().target,designator()));
  }
});
test('Designator clearance rejects new text, component, board-edge conflicts and opposite-face exceptions remain explicit',()=>{
  const q=request(),b=board(),e=bounds();assert.equal(checkDesignatorPlacement(b,q,e).ok,true);
  for(const d of [{x:400,y:140},{x:200,y:200},{x:0,y:0}]){
    const bad=structuredClone(q);Object.assign(bad.parameters.designator,d);assert.equal(checkDesignatorPlacement(b,bad,e).ok,false);
  }
  const flip=structuredClone(q);flip.parameters.layerId=2;assert.throws(()=>checkDesignatorPlacement(b,flip,e),/face/);
  const mutated=structuredClone(e);mutated.items[0].box.x0++;assert.throws(()=>checkDesignatorPlacement(b,q,mutated),/hash/);
  assert.equal(checkDesignatorPlacement(b,q,e).pending[0].status,'NOT_VERIFIED');
});
test('Designator post-save proof accepts only actual translated glyph bounds and complete unchanged style',()=>{
  const before=bounds(),after=structuredClone(before),q=request();
  after.items[0].attribute.x=200;after.items[0].attribute.y=240;after.items[0].box={x0:190,x1:210,y0:230,y1:250};
  assert.equal(verifyDesignatorBounds(before,after,q).ok,true);
  for(const change of [x=>x.items[0].box.x0+=.1,x=>x.items[0].attribute.angle=90,x=>x.items[1].attribute.x++,x=>x.items.pop()]){
    const bad=structuredClone(after);change(bad);assert.equal(verifyDesignatorBounds(before,bad,q).ok,false);
  }
});
test('Text-only mutations cannot be classified as not executed from an unchanged physical hash',()=>{
  assert.equal(classifyWriteOutcome({beforePhysicalHash:'same'},{},request()).verdict,'UNKNOWN');
  const binding={docUuid:'pcb',records:[{docUuid:'pcb',type:'ATTR',id:attr.id,body:attr.body}]};
  assert.equal(designatorSourceUnchanged(binding,raw()),true);
  const changed=raw();changed.docs[0].recs[0].body.x++;assert.equal(designatorSourceUnchanged(binding,changed),false);
  const state={workflow:{stage:'AWAITING_LAYOUT_REVIEW',currentReview:{reviewId:'old'},routingApproval:{approved:true}}};
  const updated=invalidateDesignatorReview(state,request());assert.equal(updated.workflow.currentReview,null);assert.equal(updated.workflow.routingApproval,null);assert.equal(updated.workflow.lastInvalidatedReview,'old');
  assert.equal(state.workflow.currentReview.reviewId,'old');
});
test('native coordinate serialization allows only the existing half-step precision and preserves every style field',()=>{
  const before=bounds(),after=structuredClone(before),q=request();
  q.parameters.designator.x=200.00000000000003;
  after.items[0].attribute.x=200;after.items[0].attribute.y=240;after.items[0].box={x0:190,x1:210,y0:230,y1:250};
  assert.equal(verifyDesignatorBounds(before,after,q).ok,true);
  after.items[0].attribute.x+=.000052;assert.equal(verifyDesignatorBounds(before,after,q).ok,false);
  after.items[0].attribute.x=200;after.items[1].attribute.fontSize+=.000001;
  assert.equal(verifyDesignatorBounds(before,after,q).ok,false);
});
test('Native text proof preserves only independently proven embedded zIndex materialization',()=>{
  const before=bounds(),after=structuredClone(before),q=request();
  before.items[1].attribute.zIndex=-1;after.items[1].attribute.zIndex=77;
  after.items[0].attribute.x=200;after.items[0].attribute.y=240;after.items[0].box={x0:190,x1:210,y0:230,y1:250};
  assert.equal(verifyDesignatorBounds(before,after,q).ok,false);
  const change={key:stableStringify(['PCB','pcb','ATTR','other-a']),scope:'unchanged-top-component-embedded-attribute-index-materialization',field:'zIndex',before:-1,after:77};
  assert.equal(verifyDesignatorBounds(before,after,q,{sourceSerializationChanges:[change]}).ok,true);
  after.items[1].attribute.fontSize=20;assert.equal(verifyDesignatorBounds(before,after,q,{sourceSerializationChanges:[change]}).ok,false);
});

const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
const runSource=new AsyncFunction('__CLI__','eda',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-source-layout.js','utf8'));
const record=(type,id,body)=>JSON.stringify({type,id})+'||'+JSON.stringify(body)+'|';
const textSource=()=>[record('DOCHEAD','',{uuid:'pcb',docType:'PCB'}),record('COMPONENT','c',{x:100,y:100,angle:0,layerId:1}),record('ATTR','a',attr.body)].join(String.fromCharCode(10));
test('Injected source writer changes only explicit Designator x/y and rejects stale full record before mutation',async()=>{
  for(const stale of [false,true]){
    let writes=0,written='';const args={action:'move_component',target:request().target,before:{...request().target,x:100,y:100,rotationDeg:0,layerId:1},parameters:{...request().parameters,x:100,y:100},designatorBinding:{id:'a',body:structuredClone(attr.body),sha256:attributeSha256(attr)}};
    if(stale)args.designatorBinding.body.fontSize=20;
    const eda={sys_FileManager:{getDocumentSource:async()=>textSource(),setDocumentSource:async value=>{writes++;written=value;return true;}},pcb_Document:{save:async()=>true}};
    const out=await runSource({args},eda);assert.equal(out.ok,!stale);assert.equal(writes,stale?0:1);
    if(!stale){
      const line=written.split(String.fromCharCode(10)).find(x=>x.includes('"type":"ATTR"'));
      const body=JSON.parse(line.slice(line.indexOf('||')+2,-1));
      assert.deepEqual(body,{...attr.body,x:200,y:240});assert.equal(out.attrs[0].explicit,true);
    }
  }
});

const runBounds=new AsyncFunction('__CLI__','eda','globalThis',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-text-bounds.js','utf8'));
test('Native text bounds cache requires complete source record equality and re-queries forced glyphs',async()=>{
  let calls=0;const state={},args={pcbUuid:'pcb',items:[{id:'a',attribute:attr.body}]};
  const eda={sys_FileManager:{getDocumentSource:async()=>textSource()},pcb_Primitive:{getPrimitivesBBox:async()=>{calls++;return {minX:90,maxX:110,minY:130,maxY:150};}}};
  assert.equal((await runBounds({args},eda,state)).queried,1);assert.equal((await runBounds({args},eda,state)).cached,1);assert.equal(calls,1);
  assert.equal((await runBounds({args:{...args,forceIds:['a']}},eda,state)).queried,1);assert.equal(calls,2);
  const bad=structuredClone(args);bad.items[0].attribute.fontSize=20;await assert.rejects(runBounds({args:bad},eda,state),/Complete ATTR/);
});
