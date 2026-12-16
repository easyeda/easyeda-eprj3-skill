import test from 'node:test';
import assert from 'node:assert/strict';
import {adoptedElectricalRevision as revise} from '../../02-pcb-generator/assets/runtime/interactive/adopted-electrical.mjs';
import {buildRequiredPcbPolicy,verifyPowerTargetWidth,verifyRequiredPcbQuality} from '../../02-pcb-generator/assets/runtime/scripts/pcb-required-quality.mjs';
import {bindRequiredRoutingRules} from '../../02-pcb-generator/assets/runtime/interactive/required-routing.mjs';
import {buildRules,checkSegment,targetWidth} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

function fixture(){
 const names=['RAIL_X','DRIVE_X','RETURN_X','RETURN_Y','DATA_X'];
 const source={components:[{ref:'Z83'},{ref:'J62'}],nets:names.map((name,i)=>({name,pins:['Z83.'+(i+1),'J62.'+(i+1)]}))};
 const constraints={pcb:{layers:2,gndByPour:false,groundNets:['RETURN_X','RETURN_Y'],signalWidthMil:9,powerNets:[],
  positions:{Z83:[200,400],J62:[900,400]},rotations:{Z83:90,J62:180},
  signalNeckExceptions:[{net:'DATA_X',exceptions:[{pad:'Z83.5',layer:1,minWidthMil:6,maxDistanceMil:40,maxLengthMil:40,reason:'Existing source-bound data neck'}]}]}};
 const board={copperLayers:2,readIntegrity:{complete:true},components:source.components.map((c,i)=>({...c,componentId:c.ref,
  x:i?900:200,y:400,rotationDeg:i?180:90,layerId:1,pads:names.map((net,j)=>({padNumber:String(j+1),net:'ACTUAL_'+j,
   x:i?900:200,y:200+j*140,w:18,h:42,hw:9,hh:21,rotationDeg:90,layerId:1,through:false}))})),lines:[],vias:[],pours:[],solidFills:[]};
 const evidence=net=>({net,pins:source.nets.find(n=>n.name===net).pins,maxCurrentA:net==='RAIL_X'?.4:.8,
  basis:'Source-pin review identifies the supply and switched load; the design current is a bounded assumption for geometry only.',currentCapacity:'NOT_VERIFIED'});
 const request={schema:'pcb-adopted-electrical-revision/v1',netRoles:{RAIL_X:'power'},powerNets:[{name:'RAIL_X',widthMil:32,currentA:.4,
  neckExceptions:[{pad:'Z83.1',layer:1,minWidthMil:9,maxDistanceMil:45,maxLengthMil:45,reason:'Finite rotated source-pin supply escape'}]}],
  netWidths:{DRIVE_X:28},electricalEvidence:['RAIL_X','DRIVE_X'].map(evidence)};
 return {source,constraints,board,request};
}

test('electrical additions preserve source identities, geometry declarations, old necks and non-ground load role',()=>{
 const f=fixture(),before=structuredClone(f),next=revise(f.constraints,f.source,f.board,f.request);
 assert.deepEqual(f,before);assert.deepEqual(next.pcb.positions,f.constraints.pcb.positions);assert.deepEqual(next.pcb.rotations,f.constraints.pcb.rotations);
 assert.deepEqual(next.pcb.signalNeckExceptions,f.constraints.pcb.signalNeckExceptions);
 const policy=buildRequiredPcbPolicy({...f.source,pcb:next.pcb});assert.deepEqual(policy.ground.nets,['RETURN_X','RETURN_Y']);
 assert.equal(policy.roles.RAIL_X.role,'power');assert.equal(policy.roles.DRIVE_X.role,'signal');assert.equal(policy.routeWidths.DRIVE_X,28);
 const rules=bindRequiredRoutingRules(f.board,buildRules({pcb:next.pcb}),{...f.source,pcb:next.pcb});
 assert.equal(targetWidth('ACTUAL_0',rules).widthMil,32);assert.equal(targetWidth('ACTUAL_1',rules).widthMil,28);
});

test('admission and final width audit agree on a rotated pad finite power neck',()=>{
 const f=fixture(),next=revise(f.constraints,f.source,f.board,f.request),c={...f.source,pcb:next.pcb};
 const rules=bindRequiredRoutingRules(f.board,buildRules(c),c),s={net:'ACTUAL_0',layerId:1,x1:200,y1:200,x2:240,y2:200,widthMil:9};
 assert.equal(checkSegment(f.board,s,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'PASS');
 const data={pads:f.board.components.flatMap(c=>c.pads.map(p=>({...p,ref:c.ref,num:p.padNumber,layer:p.layerId}))),lines:[{...s,id:'new-neck',w:9,layer:1}]};
 const target={name:'ACTUAL_0',widthMil:32,neckExceptions:next.pcb.powerNets[0].neckExceptions};
 assert.equal(verifyPowerTargetWidth(data,target).status,'PASS');
 const out={...s,x1:240,x2:265};
 assert.equal(checkSegment(f.board,out,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'FAIL');
 assert.equal(verifyPowerTargetWidth({...data,lines:[{...out,id:'outside-neck',w:9,layer:1}]},target).status,'FAIL');
});

test('electrical revision refuses weakened rules, foreign pins, false claims, invalid necks and scope expansion',()=>{
 const changes=[
  f=>f.request.netRoles.RETURN_X='signal',f=>f.request.netRoles.DRIVE_X='ground',
  f=>f.request.powerNets[0].widthMil=8,f=>f.request.netWidths.DRIVE_X=8,
  f=>f.request.powerNets.push(structuredClone(f.request.powerNets[0])),
  f=>f.request.electricalEvidence[0].pins=['Z83.1'],f=>f.request.electricalEvidence[0].pins=['Z83.1','Z83.1'],
  f=>f.request.electricalEvidence[0].currentCapacity='PASS',f=>f.request.electricalEvidence[0].maxCurrentA=.3,
  f=>f.request.electricalEvidence.push(structuredClone(f.request.electricalEvidence[0])),
  f=>f.request.powerNets[0].neckExceptions[0].pad='Z83.2',f=>f.request.powerNets[0].neckExceptions[0].layer=2,
  f=>f.request.powerNets[0].neckExceptions[0].minWidthMil=1,
  f=>f.request.powerNets[0].neckExceptions[0].maxLengthMil=0,
  f=>f.request.powerNets[0].neckExceptions[0].skipClearance=true,
  f=>f.request.clearanceMil=3,f=>f.request.positions={Z83:[100,100]},
  f=>f.request.netRoles.RAIL_X='signal',f=>f.board.components[0].pads[0].net='FOREIGN_SPLIT',
 ];
 for(const change of changes){const f=fixture();change(f);assert.throws(()=>revise(f.constraints,f.source,f.board,f.request),change.toString());}
 const f=fixture(),next=revise(f.constraints,f.source,f.board,f.request);assert.throws(()=>revise(next,f.source,f.board,f.request));
});

function neckFixture(){
 const f=fixture();
 f.constraints=revise(f.constraints,f.source,f.board,f.request);
 f.board.components[1].pads[0].through=true;
 f.request={schema:'pcb-adopted-electrical-revision/v1',powerNeckAdditions:[{net:'RAIL_X',exceptions:[
  {pad:'J62.1',layer:2,minWidthMil:10,maxDistanceMil:36,maxLengthMil:36,reason:'Finite escape from the actual through-hole supply contact'}]}],
  electricalEvidence:[{net:'RAIL_X',pins:f.source.nets[0].pins,maxCurrentA:.4,
   basis:'The unchanged supply design envelope needs a bounded contact escape; all trunk geometry keeps its declared width.',currentCapacity:'NOT_VERIFIED'}]};
 return f;
}

test('existing power neck additions preserve old declarations and pass the same admission and final audit',()=>{
 const f=neckFixture(),before=structuredClone(f.constraints),next=revise(f.constraints,f.source,f.board,f.request);
 assert.deepEqual(f.constraints,before);
 assert.deepEqual(next.pcb.powerNets[0],{...before.pcb.powerNets[0],neckExceptions:[
  ...before.pcb.powerNets[0].neckExceptions,...f.request.powerNeckAdditions[0].exceptions]});
 assert.deepEqual(next.pcb.netWidths,before.pcb.netWidths);assert.deepEqual(next.pcb.groundNets,before.pcb.groundNets);
 const circuit={...f.source,pcb:next.pcb},rules=bindRequiredRoutingRules(f.board,buildRules(circuit),circuit);
 const segment={net:'ACTUAL_0',layerId:2,widthMil:10,x1:900,y1:200,x2:930,y2:200};
 const target={...next.pcb.powerNets[0],name:'ACTUAL_0',targetSource:'project'},data={pads:f.board.components.flatMap(c=>c.pads.map(p=>
  ({...p,ref:c.ref,num:p.padNumber,layer:p.layerId}))),lines:[{...segment,id:'contact-neck',w:10,layer:2}]};
 assert.equal(checkSegment(f.board,segment,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'PASS');
 assert.equal(verifyPowerTargetWidth(data,target).status,'PASS');
 const outside={...segment,x2:940};
 assert.equal(checkSegment(f.board,outside,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'FAIL');
 assert.equal(verifyPowerTargetWidth({...data,lines:[{...outside,id:'outside',w:10,layer:2}]},target).status,'FAIL');
 assert.throws(()=>revise(next,f.source,f.board,f.request));
});

test('power neck append rejects replacement, foreign identity, invalid bounds and unsupported layer',()=>{
 for(const change of [
  f=>f.request.powerNeckAdditions[0].exceptions[0].pad='Z83.1',
  f=>{f.request.powerNeckAdditions[0].exceptions[0].pad='Z83.1';f.request.powerNeckAdditions[0].exceptions[0].layer=1;},
  f=>f.request.powerNeckAdditions[0].exceptions[0].pad='J62.2',
  f=>f.request.powerNeckAdditions[0].exceptions[0].layer=15,
  f=>f.request.powerNeckAdditions[0].exceptions[0].minWidthMil=1,
  f=>f.request.powerNeckAdditions[0].exceptions[0].maxLengthMil=0,
  f=>f.request.powerNeckAdditions[0].exceptions[0].skipClearance=true,
  f=>f.request.powerNeckAdditions[0].net='RETURN_X',
  f=>f.request.powerNeckAdditions[0].net='DATA_X',
  f=>f.request.powerNeckAdditions[0].widthMil=20,
  f=>f.request.powerNeckAdditions.push(structuredClone(f.request.powerNeckAdditions[0])),
  f=>f.request.electricalEvidence[0].maxCurrentA=.3,
  f=>f.request.electricalEvidence[0].pins=['Z83.1'],
 ]){const f=neckFixture();change(f);assert.throws(()=>revise(f.constraints,f.source,f.board,f.request),change.toString());}
});

function groundFixture(){
 const f=fixture();f.constraints=revise(f.constraints,f.source,f.board,f.request);
 f.request={schema:'pcb-adopted-electrical-revision/v1',netWidths:{RETURN_X:36},
  groundNeckExceptions:[{net:'RETURN_X',exceptions:[{pad:'Z83.3',layer:1,minWidthMil:9,maxDistanceMil:42,maxLengthMil:42,
   reason:'Finite return contact escape; all remote return copper retains the wider trunk'}]}],
  electricalEvidence:[{net:'RETURN_X',pins:f.source.nets[2].pins,maxCurrentA:.6,
   basis:'The independent source keeps this return separate from the analog return. Only its local contact escape is narrow; the common return uses its declared trunk width.',currentCapacity:'NOT_VERIFIED'}]};
 return f;
}

test('routed ground neck preserves independent returns and admission/final width parity after actual net renaming',()=>{
 const f=groundFixture(),next=revise(f.constraints,f.source,f.board,f.request),circuit={...f.source,pcb:next.pcb};
 const policy=buildRequiredPcbPolicy(circuit);assert.deepEqual(policy.ground,{mode:'route',nets:['RETURN_X','RETURN_Y']});
 const rules=bindRequiredRoutingRules(f.board,buildRules(circuit),circuit),s={net:'ACTUAL_2',layerId:1,widthMil:9,x1:200,y1:480,x2:235,y2:480};
 assert.equal(checkSegment(f.board,s,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'PASS');
 const data={pads:f.board.components.flatMap(c=>c.pads.map(p=>({...p,ref:c.ref,num:p.padNumber,layer:p.layerId,ang:p.rotationDeg}))),
  lines:[{...s,id:'return-contact',w:9,layer:1}],vias:[],tears:[],solidFills:[],pours:[],fills:[],unsupportedCopper:[],copperLayers:[1,2]};
 const finalWidth=raw=>verifyRequiredPcbQuality(raw,circuit,{requireCold:false}).checks.find(c=>c.rule==='ROUTED_TARGET_WIDTHS');
 assert.equal(finalWidth(data).status,'PASS');
 const outside={...s,x2:250};
 assert.equal(checkSegment(f.board,outside,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'FAIL');
 assert.equal(finalWidth({...data,lines:[{...outside,id:'outside-return',w:9,layer:1}]}).status,'FAIL');
 assert.equal(rules.neckExceptions.ACTUAL_3,undefined);
 assert.throws(()=>revise(next,f.source,f.board,f.request));
});

test('ground neck declaration rejects role/strategy changes, foreign contacts and unbounded claims',()=>{
 for(const change of [
  f=>f.constraints.pcb.gndByPour=true,
  f=>f.request.groundNeckExceptions[0].net='RAIL_X',
  f=>f.request.groundNeckExceptions[0].exceptions[0].pad='Z83.4',
  f=>f.request.groundNeckExceptions[0].exceptions[0].layer=2,
  f=>f.request.groundNeckExceptions[0].exceptions[0].minWidthMil=1,
  f=>f.request.groundNeckExceptions[0].exceptions[0].maxLengthMil=0,
  f=>f.request.groundNeckExceptions[0].exceptions.push(structuredClone(f.request.groundNeckExceptions[0].exceptions[0])),
  f=>f.request.groundNeckExceptions[0].exceptions[0].skipClearance=true,
  f=>f.request.netRoles={RETURN_X:'power'},
  f=>f.request.electricalEvidence[0].pins=['Z83.3'],
  f=>f.request.electricalEvidence[0].currentCapacity='PASS',
 ]){const f=groundFixture();change(f);assert.throws(()=>revise(f.constraints,f.source,f.board,f.request),change.toString());}
 const f=groundFixture();f.request.netWidths.RETURN_Y=40;f.request.electricalEvidence.push({...f.request.electricalEvidence[0],net:'RETURN_Y',pins:f.source.nets[3].pins});
 const next=revise(f.constraints,f.source,f.board,f.request),rules=bindRequiredRoutingRules(f.board,buildRules(next),{...f.source,pcb:next.pcb});
 const other={net:'ACTUAL_3',layerId:1,widthMil:9,x1:200,y1:620,x2:230,y2:620};
 assert.equal(checkSegment(f.board,other,rules,{anchor:'none'}).checks.find(c=>c.rule==='TRACE_WIDTH').status,'FAIL');
});
