import test from 'node:test';
import assert from 'node:assert/strict';
import {footprintDocumentHash,validateFootprintRevision,verifyFootprintRevision,validateSerializationTransition,verifyHeaderOnlySave} from '../../02-pcb-generator/assets/runtime/interactive/footprint-revision.mjs';
const fixture=()=>{
  const removal={type:'POLY',id:'slot',body:{layerId:11,locked:false,netName:'',path:[0,0,'L',10,0],width:1}};
  const pad={type:'PAD',id:'p1',body:{x:0,y:0,layerId:1,padNumber:'1',width:20,relativeAngle:0}};
  const raw={ok:true,invalid:[],lines:[],vias:[],pours:[],solidFills:[],pads:[{id:'cp1',net:'V',x:0}],docs:[
    {docType:'PCB',meta:{uuid:'pcb'},recs:[{type:'COMPONENT',id:'c',body:{attrs:{Designator:'S',Footprint:'fp'}}}]},
    {docType:'FOOTPRINT',meta:{uuid:'fp'},recs:[pad,removal]}]};
  const plan={schema:'pcb-footprint-revision/v1',approved:true,scope:'remove-noncopper-mounting-records',reason:'External lead assembly intentionally replaces inserted module mounting.',authorizationSource:'User explicitly delegated engineering decisions and workflow maintenance.',preserved:{pads:true,nets:true,componentPoses:true},componentId:'c',ref:'S',footprintUuid:'fp',padCount:1,remove:[removal],beforeFootprintSha256:footprintDocumentHash(raw.docs[1]),serializationTransitions:[]};
  const after=structuredClone(raw);after.docs[1].recs.pop();return {raw,plan,after};
};
test('only exact declared mounting removal accepted',()=>{const f=fixture();assert.equal(verifyFootprintRevision(f.raw,f.after,f.plan).ok,true);});
for(const [label,change]of [
  ['pad geometry',f=>f.after.docs[1].recs[0].body.width++],
  ['pad net',f=>f.after.pads[0].net='OTHER'],
  ['other document',f=>f.after.docs[0].recs[0].body.x=5],
  ['missing pad',f=>f.after.docs[1].recs=[]],
  ['extra primitive',f=>f.after.docs[1].recs.push({type:'LINE',id:'l',body:{}})],
  ['retained cut',f=>f.after=structuredClone(f.raw)],
])test('rejects '+label,()=>{const f=fixture();change(f);assert.throws(()=>verifyFootprintRevision(f.raw,f.after,f.plan));});
test('rejects shared footprint, locked geometry, copper and stale input',()=>{
  for(const mutate of [f=>f.raw.docs[0].recs.push({...structuredClone(f.raw.docs[0].recs[0]),id:'other'}),f=>{f.raw.docs[1].recs[1].body.locked=true;f.plan.beforeFootprintSha256=footprintDocumentHash(f.raw.docs[1]);},f=>f.raw.lines=[{}],f=>f.plan.beforeFootprintSha256='bad']){const f=fixture();mutate(f);assert.throws(()=>validateFootprintRevision(f.raw,f.plan));}
});
test('native pad serializer defaults are exact, never a geometry mask',()=>{
  const f=fixture(),a=f.raw.docs[1].recs[0].body,b={...a};delete b.relativeAngle;Object.assign(b,{unusedInnerLayers:[],propagationDelay:0,attrsMap:{}});
  f.plan.serializationTransitions=[{type:'PAD',id:'p1',before:a,after:b}];f.after.docs[1].recs[0].body=b;
  assert.equal(verifyFootprintRevision(f.raw,f.after,f.plan).ok,true);
  assert.throws(()=>validateSerializationTransition({type:'PAD',id:'p1',before:a,after:{...b,width:21}}));
  assert.throws(()=>validateSerializationTransition({type:'PAD',id:'p1',before:{...a,relativeAngle:90},after:b}));
});
test('display serialization cannot carry design fields',()=>{
  assert.equal(validateSerializationTransition({type:'PRIMITIVE',id:'["PRIMITIVE","ALL"]',before:{display:true},after:{display:true,pick:true}}),true);
  assert.throws(()=>validateSerializationTransition({type:'PRIMITIVE',id:'["PRIMITIVE","ALL"]',before:{display:true},after:{display:true,width:20}}));
});
test('other native files accept save headers only, never pin or record changes',()=>{
  const text=(meta,body)=>JSON.stringify({type:'DOCHEAD'})+'||'+JSON.stringify(meta)+'|\n'+JSON.stringify({type:'PIN',id:'p'})+'||'+JSON.stringify(body)+'|\n';
  const a={docType:'SYMBOL',uuid:'s',client:'1234567890abcdef',updateTime:1700000000000,version:'1700000000000'},b={...a,client:'abcdef1234567890',updateTime:1794391043519,version:'1794391043519'};
  assert.equal(verifyHeaderOnlySave(text(a,{x:1,net:'A'}),text(b,{x:1,net:'A'})).ok,true);
  assert.throws(()=>verifyHeaderOnlySave(text(a,{x:1,net:'A'}),text(b,{x:1,net:'B'})));
  assert.throws(()=>verifyHeaderOnlySave(text(a,{x:1}),text({...b,uuid:'other'},{x:1})));
});
test('schematic embedded local footprint must match the exact declared PCB revision',()=>{
  const f=fixture(),text=d=>JSON.stringify({type:'DOCHEAD'})+'||'+JSON.stringify({...d.meta,docType:d.docType})+'|\n'+d.recs.map(r=>JSON.stringify({type:r.type,id:r.id})+'||'+JSON.stringify(r.body)+'|').join('\n');
  assert.equal(verifyHeaderOnlySave(text(f.raw.docs[1]),text(f.after.docs[1]),{plan:f.plan,beforeNative:f.raw}).ok,true);
  f.after.docs[1].recs[0].body.width++;
  assert.throws(()=>verifyHeaderOnlySave(text(f.raw.docs[1]),text(f.after.docs[1]),{plan:f.plan,beforeNative:f.raw}));
});
