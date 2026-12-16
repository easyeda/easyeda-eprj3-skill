import test from 'node:test';
import assert from 'node:assert/strict';
import {auditLayoutServices,layoutServiceInventory,layoutServiceOptions,assessServicePlacement} from '../../02-pcb-generator/assets/runtime/workflow/lib/layout-services.mjs';
import {escapeCorridorPolicy,escapeCorridorOptions} from '../../02-pcb-generator/assets/runtime/workflow/lib/escape-corridors.mjs';
import {pendingServicePoseConstraints,servicePlanProgress} from '../../02-pcb-generator/assets/runtime/interactive/layout-service-plan.mjs';
const node=(ref,x,y,pads)=>({ref,id:ref,x,y,rotation:0,layer:1,through:false,local:{x0:-5,x1:5,y0:-5,y1:5},pads:pads.map(([num,net,dx,dy])=>({num:String(num),k:ref+':'+num,net,x:x+dx,y:y+dy,hw:3,hh:1,layer:1}))});
const circuit=group=>({pcb:{layoutServices:[{id:'group',anchor:'A',role:'test',reason:'Exact schematic relationships for test',members:['A','B','J','C'],...group}]}});
test('reset and TVS locality use actual pad-net identity, including renamed references',()=>{
  for(const net of ['RESET','renamed-signal']){const ns=[node('A',0,0,[[1,net,0,0]]),node('B',200,0,[[1,net,0,0]])];
    const c={pcb:{layoutServices:[{id:'local',anchor:'A',role:'button',reason:'Exact user service circuit',members:['A','B'],links:[{from:'A.1',to:'B.1',maxDistanceMil:50}]}]}};
    assert.equal(auditLayoutServices(ns,c).ok,false);ns[1].pads[0].x=40;assert.equal(auditLayoutServices(ns,c).ok,true);
    ns[1].pads[0].net='different';assert.equal(auditLayoutServices(ns,c).checks[0].status,'NOT_VERIFIED');}
});
test('series resistor orientation and paired order are independent checks',()=>{
  const ns=[node('A',0,0,[[1,'inside',0,0],[2,'other',20,0]]),node('B',0,50,[[1,'inside',0,-5],[2,'outside',0,5]]),node('J',0,150,[[1,'outside',0,0]]),node('C',20,50,[])];
  const c=circuit({series:[{ref:'B',nearPad:'1',farPad:'2',source:'A.1',target:'J.1',maxSourceDistanceMil:70}],pairs:[{refs:['B','C'],sourcePads:['A.1','A.2']}]});
  assert.equal(auditLayoutServices(ns,c).ok,true);
  ns[1].pads.reverse();[ns[1].pads[0].y,ns[1].pads[1].y]=[ns[1].pads[1].y,ns[1].pads[0].y];assert.ok(auditLayoutServices(ns,c).checks.some(c=>c.rule.startsWith('SERVICE_SERIES')&&c.status==='FAIL'));
  ns[3].x=-20;assert.ok(auditLayoutServices(ns,c).checks.some(c=>c.rule.startsWith('SERVICE_PAIR_ORDER')&&c.status==='FAIL'));
});
test('inventory finds switch support without ref prefixes and refuses rail-only TVS ownership',()=>{
  const c={components:[{ref:'A',part:'tact button'},{ref:'B',footprint:'c0603'},{ref:'T',part:'SMBJ26CA'},{ref:'P',role:'connector'}],nets:[{name:'reset',pins:['A.1','B.1']},{name:'VCC',pins:['T.1','P.1']}],pcb:{netRoles:{VCC:'power'}}};
  const inv=layoutServiceInventory(c);assert.deepEqual(inv.candidates.find(x=>x.ref==='B').owners,['A']);assert.equal(inv.candidates.find(x=>x.ref==='T').confidence,'UNKNOWN');assert.ok(inv.unassigned.includes('A'));
  c.components.push({ref:'Z',part:'tact button'});c.nets[0].pins.push('Z.1');assert.equal(layoutServiceInventory(c).candidates.find(x=>x.ref==='B').confidence,'UNKNOWN');
});
const core=()=>node('A',0,0,Array.from({length:16},(_,i)=>[i+1,'N'+i,i<8?-20:20,(i-7.5)*8]));
test('preferred outer space catches short-clear long-blocked launch, including same-net component',()=>{
  const a=core(),b=node('B',90,4,[[1,'N8',0,0]]),c={nets:Array.from({length:16},(_,i)=>({name:'N'+i,pins:['A.'+(i+1),'B.1']})),pcb:{escapeCorridors:{lengthMil:30,preferredLengthMil:100,mode:'hard',coreRefs:['A']}}};
  const out=escapeCorridorPolicy([a,b],c).audit();assert.equal(out.ok,true);assert.ok(out.preferredViolations.length>0);
  b.x=40;assert.equal(escapeCorridorPolicy([a,b],c).audit().ok,false);
  a.pads.push({num:'17',k:'A:17',net:'N8',x:0,y:0,hw:2,hh:2,layer:1});assert.equal(escapeCorridorPolicy([a,b],c).audit().status,'NOT_VERIFIED');
});
test('group transition permits only old or final poses and finishes without exemption',()=>{
  const n=node('A',0,0,[]),t={poses:[{ref:'A',before:{id:'A',x:0,y:0,rotation:0,layer:1},final:{id:'A',x:20,y:0,rotation:90,layer:1}}]};
  assert.deepEqual(servicePlanProgress([n],t).pending,['A']);n.x=10;assert.equal(servicePlanProgress([n],t).ok,false);n.x=20;n.rotation=90;assert.equal(servicePlanProgress([n],t).complete,true);n.id='changed';assert.equal(servicePlanProgress([n],t).ok,false);
});
test('transition protects every unplanned pose while allowing label-only geometry',()=>{
  const a=node('A',0,0,[]),b=node('B',50,0,[]),t={poses:[{ref:'A',before:{...a},final:{...a,x:20}}],protectedPoses:[{...b}]};
  assert.equal(servicePlanProgress([a,b],t).ok,true);b.x++;assert.deepEqual(servicePlanProgress([a,b],t).invalid,['B']);
});
test('face revisions use the original declarations only for pending exact poses',()=>{
  const a=node('A',0,0,[]),b=node('B',50,0,[]),final={...a,x:25,rotation:180,layer:2};
  const layoutServiceTransition={poseDeclarations:true,poses:[{ref:'A',before:{...a},final}],protectedPoses:[{...b}]};
  const pcb={layoutServiceTransition,rotations:{A:180,B:90},componentLayers:{A:2,B:1}};
  const declarations=nodes=>pendingServicePoseConstraints(pcb,servicePlanProgress(nodes,layoutServiceTransition));
  assert.deepEqual(declarations([a,b]).rotations,{A:0,B:90});
  assert.deepEqual(declarations([a,b]).componentLayers,{A:1,B:1});
  assert.equal(declarations([final,b]),pcb);
  assert.equal(declarations([{...a,layer:2},b]),pcb);
  assert.equal(declarations([a,{...b,x:55}]),pcb);
});
test('inventory cache invalidates on metadata, topology or declared group changes',()=>{
  const c={components:[{ref:'cache-A',part:'button'},{ref:'cache-B',part:'resistor'}],nets:[{name:'reset',pins:['cache-A.1','cache-B.1']}],pcb:{}};
  const a=layoutServiceInventory(c),b=layoutServiceInventory(c);assert.equal(b.cache.status,'HIT');assert.equal(a.cache.key,b.cache.key);
  c.nets[0].pins.pop();const d=layoutServiceInventory(c);assert.equal(d.cache.status,'MISS');assert.notEqual(d.cache.key,b.cache.key);assert.equal(d.candidates.length,0);
  c.components[0].part='sensor';assert.notEqual(layoutServiceInventory(c).cache.key,d.cache.key);
});
test('invalid declarations fail closed',()=>{
  assert.throws(()=>layoutServiceOptions({layoutServices:[{id:'x',anchor:'missing',members:['missing'],role:'test',reason:'evidence'}]},['A']));
  assert.throws(()=>escapeCorridorOptions({escapeCorridors:{lengthMil:50,preferredLengthMil:30}}));
});
test('placement assessment recomputes from moved geometry rather than reusing prior result',()=>{
  const comp=(ref,x)=>({ref,componentId:ref,x,y:0,rotationDeg:0,layerId:1,nativeEnvelope:{x0:x-5,x1:x+5,y0:-5,y1:5},pads:[{padNumber:'1',net:'N',x,y:0,w:2,h:2}]});
  const b={components:[comp('A',0),comp('B',20)]},c={pcb:{layoutServices:[{id:'x',anchor:'A',members:['A','B'],role:'support',reason:'Exact source net',links:[{from:'A.1',to:'B.1',maxDistanceMil:30}]}]}};
  assert.equal(assessServicePlacement(b,b.components[1],{x:20,y:0,rotationDeg:0},c).services.ok,true);
  assert.equal(assessServicePlacement(b,b.components[1],{x:100,y:0,rotationDeg:0},c).services.ok,false);
});
