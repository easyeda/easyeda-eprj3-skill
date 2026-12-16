import test from 'node:test';
import assert from 'node:assert/strict';
import {revisedConnectorRequirements} from '../../02-pcb-generator/assets/runtime/interactive/layout-requirements.mjs';
import {auditLayoutArrangement} from '../../02-pcb-generator/assets/runtime/interactive/layout-arrangement.mjs';
const request=()=>({schema:'pcb-layout-requirements/v1',approved:true,reason:'Regroup the actual user operated connectors along the edge.',authorizationSource:'Current user explicitly requests edge access for these connectors.',connectors:[{ref:'J1',edge:'max-x'},{ref:'H1',edge:'min-x',matingAxis:'z'}]});
const constraints=()=>({pcb:{componentGapMil:6,edgeClearanceMil:20,layers:4,connectors:[{ref:'J1',edge:'max-y',matingAxis:'z',expectedFootprint:'exact'}]}});
test('scoped requirement update preserves electrical, mechanical and existing mating declarations',()=>{
  const c=constraints(),before=structuredClone(c),r=request(),out=revisedConnectorRequirements(c,r,['J1','H1']);
  assert.deepEqual(c,before);assert.equal(out.pcb.connectors[0].expectedFootprint,'exact');assert.equal(out.pcb.connectors[0].edge,'max-x');
  const {connectors,...rest}=out.pcb;const {connectors:old,...expected}=c.pcb;assert.deepEqual(rest,expected);assert.equal(connectors.length,old.length+1);
});
test('scoped request rejects policy changes, unknown refs, duplicates, locked and in-plane connectors',()=>{
  for(const change of [r=>{r.componentGapMil=0;},r=>{r.connectors[0].ref='missing';},r=>{r.connectors.push({...r.connectors[0]});},
    r=>{r.connectors[0].matingAxis='z';},r=>{r.connectors[0].edge='auto';},r=>{r.approved=false;},r=>{r.connectors[1].matingAxis='unknown';}]){const r=request();change(r);assert.throws(()=>revisedConnectorRequirements(constraints(),r,['J1','H1']));}
  for(const change of [c=>{c.pcb.lockedRefs=['J1'];},c=>{c.pcb.connectors[0].matingAxis='in-plane';},c=>{c.pcb.layoutRequirementsTransition=[];}]){const c=constraints();change(c);assert.throws(()=>revisedConnectorRequirements(c,request(),['J1','H1']));}
});
const component=(ref,x,y)=>({ref,componentId:ref,x,y,rotationDeg:0,layerId:1,nativeEnvelope:{x0:x-10,x1:x+10,y0:y-10,y1:y+10},pads:[]});
const board=()=>({components:[component('J1',20,50),component('J2',50,50),component('J3',80,50)]});
const spec=()=>({schema:'pcb-layout-arrangement/v1',boardBounds:{x0:0,y0:0,x1:100,y1:100},services:[{ref:'J1',purpose:'User service port',access:'z',edge:'min-x',maxInsetMil:10}],rows:[{id:'ports',refs:['J1','J2','J3'],axis:'x',toleranceMil:.01,equalPitch:true,centered:true}]});
test('arrangement uses whole envelopes, equal pitch and measured union center',()=>{
  assert.equal(auditLayoutArrangement(board(),spec()).ok,true);
  const b=board();b.components[2].x=85;b.components[2].nativeEnvelope.x0+=5;b.components[2].nativeEnvelope.x1+=5;
  const out=auditLayoutArrangement(b,spec());assert.equal(out.ok,false);assert.ok(out.checks.some(c=>c.rule==='ROW_CENTER:ports'&&c.status==='FAIL'));assert.ok(out.checks.some(c=>c.rule==='ROW_PITCH:ports'&&c.status==='FAIL'));
});
test('arrangement rejects a reversed row, missing service and unknown access',()=>{
  const s=spec();s.rows[0].refs.reverse();assert.equal(auditLayoutArrangement(board(),s).ok,false);
  s.services[0].ref='missing';assert.throws(()=>auditLayoutArrangement(board(),s));
  const unknown=spec();unknown.services[0].access='unknown';assert.equal(auditLayoutArrangement(board(),unknown).ok,false);
});
