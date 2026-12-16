import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {buildGroundPlan,buildGroundRepairPlan,groundPlannerGeometry,loadGroundPlan} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {planGroundAccess} from '../../02-pcb-generator/assets/runtime/scripts/pcb-ground-access.mjs';
import {cachedFanoutRules,readCachedFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout-cache.mjs';
import {ensureTaskDirs,writeState,writeJson} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {projectCircuit} from '../../02-pcb-generator/assets/runtime/interactive/layout.mjs';
import {bindFanoutRules} from '../../02-pcb-generator/assets/runtime/interactive/fanout.mjs';
import {planPlacementEscapes} from '../../02-pcb-generator/assets/runtime/scripts/pcb-placement-escapes.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
import {prepareSuggestionRules} from '../../pcb-agent.mjs';
import {buildRules,checkSegment} from '../../02-pcb-generator/assets/runtime/interactive/guard.mjs';

const outline=[0,0,'L',1000,0,1000,1000,0,1000,0,0];
const constraints={pcb:{layers:2,outline,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
  groundAccess:{widthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8},
  groundPour:{net:'RETURN',layers:[1,2],insetMil:20,viaDiameterMil:25.6,viaHoleMil:12.6,
    accessWidthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8}}};
const board=()=>({project:{pcbUuid:'ground-fixture'},copperLayers:2,outline:{path:outline,bbox:{x0:0,y0:0,x1:1000,y1:1000}},
  components:[{componentId:'one',ref:'P',x:400,y:400,rotationDeg:0,layerId:1,pads:[
    {padNumber:'1',net:'RETURN',x:400,y:400,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:1},
    {padNumber:'2',net:'RETURN',x:650,y:650,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:2}]}],
  lines:[],vias:[],pours:[],solidFills:[],readIntegrity:{complete:true},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10},
  nativeHoleRules:{supported:true,holeClearanceMil:0.3/0.0254}});
const plan=(b,c,rules)=>buildGroundPlan(b,c,{taskId:'ground-binding',revision:5,net:'RETURN',rules});

test('initial ground consumes the exact layout-reserved corridors and project-sized vias',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints),reserved=rules.fanoutBinding.groundAccessPlan;
  const original=stableStringify(reserved),p=plan(b,constraints,rules);
  assert.equal(p.reservationBinding.signature,reserved.signature);
  assert.deepEqual(p.vias.map(({net,x,y,diameterMil,holeMil})=>({net,x,y,diameterMil,holeMil})),
    reserved.vias.map(({net,x,y,diameter,holeDiameter})=>({net,x,y,diameterMil:diameter,holeMil:holeDiameter})));
  assert.deepEqual(p.accessLines,reserved.lines.map(l=>({net:l.net,layerId:l.layer,x1:l.x1,y1:l.y1,x2:l.x2,y2:l.y2,widthMil:l.w})));
  assert.equal(stableStringify(reserved),original);
  assert.ok(p.vias.every(v=>v.diameterMil===25.6&&v.holeMil===12.6));
});

test('opposite-layer ground pads reuse one exact reserved via with native hole spacing enabled',()=>{
  const b=board();
  Object.assign(b.components[0].pads[1],{x:400,y:400});
  const {rules}=groundBindingFixture(b,constraints),reserved=rules.fanoutBinding.groundAccessPlan;
  assert.equal(reserved.access.length,2);
  assert.equal(reserved.vias.length,1,'fixture must exercise an intentionally shared landing');
  const p=plan(b,constraints,rules);
  assert.equal(p.vias.length,1);
  assert.equal(p.pads.length,2);
  assert.deepEqual(p.accessLines.map(l=>l.layerId).sort(),[1,2]);
  assert.equal(p.reservationBinding.signature,reserved.signature);
});

test('distinct same-net reserved vias still obey native hole spacing',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints);
  assert.equal(rules.fanoutBinding.groundAccessPlan.vias.length,2);
  b.nativeHoleRules.holeClearanceMil=400;
  assert.throws(()=>plan(b,constraints,rules),/地接入孔未通过/);
});

test('ordinary signal progress changes physical hashes without invalidating layout reservations',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints),before=plan(b,constraints,rules);
  b.lines.push({id:'signal',net:'SIGNAL',layerId:1,x1:100,y1:100,x2:200,y2:100,widthMil:8});
  const after=plan(b,constraints,rules);
  assert.notEqual(after.physicalHash,before.physicalHash);
  assert.deepEqual(after.reservationBinding,before.reservationBinding);
  assert.deepEqual(after.vias,before.vias);assert.deepEqual(after.accessLines,before.accessLines);
});

test('exact native pad geometry remains usable when the verified API center rounds by 0.04 mil',()=>{
  const b=board();b.components[0].pads[0].x+=.04;
  const f=groundBindingFixture(b,constraints);
  b.components[0].pads[0].x=400;
  const rules=bindFanoutRules(b,f.rules,f.raw,f.circuit),p=plan(b,constraints,rules);
  assert.equal(p.accessLines[0].x1,400.04);
  assert.equal(p.reservationBinding.signature,rules.fanoutBinding.groundAccessPlan.signature);
});

test('a signal blocking a reserved through-via fails instead of selecting a different legal landing',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints),v=rules.fanoutBinding.groundAccessPlan.vias[0];
  b.lines.push({id:'wall',net:'SIGNAL',layerId:2,x1:v.x-12,y1:v.y,x2:v.x+12,y2:v.y,widthMil:8});
  const args=groundPlannerGeometry(b,constraints,'RETURN');
  const alternative=planGroundAccess(args,{lines:args.lines,vias:args.vias});
  assert.equal(alternative.unplanned.length,0,'the rejection must not mean that every possible access is impossible');
  assert.notDeepEqual(alternative.vias,rules.fanoutBinding.groundAccessPlan.vias);
  assert.throws(()=>plan(b,constraints,rules),/禁止重规划替换/);
});

test('a signal crossing the reserved same-layer corridor fails even with unchanged pad identities',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints),l=rules.fanoutBinding.groundAccessPlan.lines[0];
  const x=(l.x1+l.x2)/2,y=(l.y1+l.y2)/2;
  b.lines.push({id:'cross',net:'SIGNAL',layerId:l.layer,x1:x,y1:y-5,x2:x,y2:y+5,widthMil:8});
  assert.throws(()=>plan(b,constraints,rules),/阻挡|禁止重规划替换/);
});

test('missing, stale geometry, changed full project parameters, and corrupt ground signatures are refused',()=>{
  const b=board(),{rules}=groundBindingFixture(b,constraints);
  assert.throws(()=>plan(b,constraints,null),/预留计划/);
  const moved=structuredClone(b);moved.components[0].pads[0].x++;
  assert.throws(()=>plan(moved,constraints,rules),/布局绑定/);
  const c=structuredClone(constraints);c.pcb.componentGapMil=30;
  assert.throws(()=>plan(b,c,rules),/参数.*绑定/);
  const tampered=structuredClone(rules);tampered.groundNets=new Set(['RETURN']);
  tampered.fanoutBinding.groundAccessPlan.signature='0'.repeat(64);
  assert.throws(()=>plan(b,constraints,tampered),/签名绑定/);
});

test('accessVias none retains its explicit no-via semantics without an access reservation',()=>{
  const b=board(),c=structuredClone(constraints);c.pcb.groundPour.accessVias='none';
  const p=plan(b,c,null);assert.deepEqual(p.vias,[]);assert.deepEqual(p.accessLines,[]);
  assert.equal(p.reservationBinding,null);assert.equal(p.pads.length,2);
});

test('groundPour fallback is shared by placement planning, while explicit groundAccess false stays disabled',()=>{
  const b=board(),c=structuredClone(constraints);delete c.pcb.groundAccess;
  const f=groundBindingFixture(b,c),direct=planPlacementEscapes(f.raw,f.circuit);
  assert.equal(direct.ok,true);assert.equal(direct.report.groundAccess.enabled,true);
  assert.deepEqual(direct.report.groundAccess,f.rules.fanoutBinding.groundAccessPlan);
  const p=plan(b,c,f.rules);assert.equal(p.vias.length,2);
  c.pcb.groundAccess=false;
  const disabled=groundBindingFixture(b,c);
  assert.equal(disabled.rules.groundAccess,false);
  assert.equal(planPlacementEscapes(disabled.raw,disabled.circuit).report.groundAccess.enabled,false);
  assert.throws(()=>plan(b,c,disabled.rules),/预留计划/);
  c.pcb.groundPour.accessVias='none';assert.equal(plan(b,c,disabled.rules).vias.length,0);
});

test('saved ground admission reuses the native-bound cache and rejects a rehashed alternate via',async t=>{
  const taskId='test-ground-binding-'+process.pid,d=ensureTaskDirs(taskId),b=board(),f=groundBindingFixture(b,constraints);
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;
    if(!target.startsWith(root))throw Error('unsafe fixture cleanup');fs.rmSync(target,{recursive:true,force:true});});
  writeState(taskId,{revision:5,status:'READY'});
  writeJson(path.join(d.evidenceDir,'source-contract.json'),{components:f.circuit.components,nets:f.circuit.nets});
  const circuit=projectCircuit(taskId,constraints),file=path.join(d.candidatesDir,'native-fanout-cache.json');
  const cached=await cachedFanoutRules({taskId,board:b,rules:f.rules,circuit,file,acquireNative:async()=>f.raw});
  assert.ok(readCachedFanoutRules({taskId,board:b,rules:f.rules,circuit,file}));
  const p=buildGroundPlan(b,constraints,{taskId,revision:5,net:'RETURN',rules:cached.rules});
  writeJson(path.join(d.candidatesDir,'ground-'+p.planHash+'.json'),p);
  assert.equal(loadGroundPlan(taskId,p.planHash,b,constraints).planHash,p.planHash);
  const forged=structuredClone(p);forged.vias[0].x++;
  const {planHash,...body}=forged;forged.planHash=sha256(stableStringify(body));
  writeJson(path.join(d.candidatesDir,'ground-'+forged.planHash+'.json'),forged);
  assert.throws(()=>loadGroundPlan(taskId,forged.planHash,b,constraints),/重算/);
  const moved=structuredClone(b);moved.components[0].rotationDeg=90;
  assert.equal(readCachedFanoutRules({taskId,board:moved,rules:f.rules,circuit,file}),null);
  fs.unlinkSync(file);assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints),/原生预留绑定/);
});

test('native ground repair reloads only its current source-only hole cache and refuses missing or stale bindings',async t=>{
  const taskId='test-ground-hole-binding-'+process.pid,d=ensureTaskDirs(taskId),b=board(),f=groundBindingFixture(b,constraints);
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;
    if(!target.startsWith(root))throw Error('unsafe fixture cleanup');fs.rmSync(target,{recursive:true,force:true});});
  const initial=plan(b,constraints,f.rules);
  b.pours=initial.layers.map(layerId=>({id:'pour-'+layerId,net:'RETURN',layerId,fillCount:1,
    preserveSilos:false,fillMethod:'solid',polygon:[initial.polygon]}));
  writeState(taskId,{revision:5,status:'READY'});
  writeJson(path.join(d.evidenceDir,'source-contract.json'),{components:f.circuit.components,nets:f.circuit.nets});
  const circuit=projectCircuit(taskId,constraints),file=path.join(d.candidatesDir,'native-hole-cache.json');
  const sourceRules={...buildRules(constraints),signalFanout:false,groundAccess:false};
  const cached=await cachedFanoutRules({taskId,board:b,rules:sourceRules,circuit,file,acquireNative:async()=>f.raw});
  assert.equal(cached.rules.fanoutBinding.groundAccessPlan,null);
  assert.equal(cached.rules.fanoutBinding.nativeHoleGeometry.supported,true);
  const options={taskId,revision:5,net:'RETURN',padKeys:['P:1']};
  assert.throws(()=>buildGroundRepairPlan(b,constraints,options),/统一规则/);
  const p=buildGroundRepairPlan(b,constraints,{...options,rules:cached.rules});
  writeJson(path.join(d.candidatesDir,'ground-'+p.planHash+'.json'),p);
  assert.equal(loadGroundPlan(taskId,p.planHash,b,constraints).planHash,p.planHash);
  const record=JSON.parse(fs.readFileSync(file,'utf8'));record.key='0'.repeat(64);
  record.sha256=sha256(stableStringify({key:record.key,binding:record.binding}));writeJson(file,record);
  assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints),/原生孔绑定/);
  fs.copyFileSync(file,path.join(d.candidatesDir,'native-fanout-cache.json'));fs.unlinkSync(file);
  assert.throws(()=>loadGroundPlan(taskId,p.planHash,b,constraints),/原生孔绑定/);
});

test('suggestion rules bind groundPour fallback without signal fanout and keep the ground corridor protected',async()=>{
  const b=board(),c=structuredClone(constraints);delete c.pcb.groundAccess;
  const f=groundBindingFixture(b,c),base=buildRules(c);let calls=0;
  assert.equal(base.signalFanout,false);assert.ok(base.groundAccess);assert.equal(base.fanoutBinding,undefined);
  const rules=await prepareSuggestionRules('ground-suggest',b,base,c,async(taskId,actual,input,project)=>{
    calls++;assert.equal(taskId,'ground-suggest');assert.equal(actual,b);assert.equal(input,base);assert.equal(project,c);
    return {rules:bindFanoutRules(actual,input,f.raw,f.circuit)};
  });
  assert.equal(calls,1);assert.equal(rules.fanoutBinding.ok,true);
  const l=rules.fanoutBinding.groundAccessPlan.lines[0],x=(l.x1+l.x2)/2,y=(l.y1+l.y2)/2;
  const blocked=checkSegment(b,{net:'SIGNAL',layerId:l.layer,x1:x,y1:y-5,x2:x,y2:y+5,widthMil:8},rules,
    {requireNetMembership:false,anchor:'none'});
  assert.equal(blocked.checks.find(check=>check.rule==='GROUND_ACCESS_RESERVATION')?.status,'FAIL');
  c.pcb.groundAccess=false;
  const disabled=buildRules(c),same=await prepareSuggestionRules('ground-suggest',b,disabled,c,async(taskId,actual,input)=>
    ({rules:bindFanoutRules(actual,input,f.raw,{...f.circuit,pcb:c.pcb})}));
  assert.equal(same.groundAccess,false);assert.equal(same.fanoutBinding.groundAccessPlan,null);
  assert.equal(same.fanoutBinding.nativeHoleGeometry.supported,true,'native drill boundaries still bind with reservations disabled');
});
