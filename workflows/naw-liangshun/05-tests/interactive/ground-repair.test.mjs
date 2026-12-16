import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { groundPlannerGeometry, buildGroundRepairPlan, verifyGroundAccessRepair, verifyGroundApplication, buildGroundPlan as unboundGroundPlan,combineGroundPlans,groundResultCounts } from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {groundBindingFixture} from './ground-binding-fixture.mjs';
import { normalizeDrcReport } from '../../02-pcb-generator/assets/runtime/interactive/journal.mjs';
import {sha256,stableStringify} from '../../02-pcb-generator/assets/runtime/interactive/protocol.mjs';
import {loadGroundPlan} from '../../02-pcb-generator/assets/runtime/interactive/ground.mjs';
import {ensureTaskDirs,writeState,writeJson} from '../../02-pcb-generator/assets/runtime/interactive/task.mjs';
import {verifyOutcome} from '../../02-pcb-generator/assets/runtime/interactive/executor.mjs';
const constraints={pcb:{layers:2,gndByPour:true,groundNets:['RETURN'],signalWidthMil:8,clearanceMil:6,edgeClearanceMil:12,
  outline:[0,0,'L',1000,0,1000,1000,0,1000,0,0],
  groundAccess:{widthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8},
  groundPour:{net:'RETURN',layers:[1,2],insetMil:20,viaDiameterMil:24,viaHoleMil:12.1,accessWidthMil:8,minExtensionMil:24,maxExtensionMil:80,stepMil:8}}};
const polygon=[20,20,'L',20,980,980,980,980,20,20,20];
function fixture(){return {copperLayers:2,components:[{componentId:'part',ref:'part',x:400,y:400,rotationDeg:0,layerId:1,pads:[{padNumber:'1',net:'RETURN',x:400,y:400,w:20,h:10,hw:10,hh:5,rotationDeg:0,layerId:1}]}],
  lines:[{id:'signal',net:'SIGNAL',layerId:2,x1:100,y1:100,x2:200,y2:100,widthMil:8}],vias:[],solidFills:[],
  pours:[1,2].map(layerId=>({id:'pour'+layerId,net:'RETURN',layerId,polygon:[polygon],fillCount:1,preserveSilos:false,fillMethod:'solid'})),
  outline:{bbox:{x0:0,y0:0,x1:1000,y1:1000},path:[0,0,'L',1000,0,1000,1000,0,1000,0,0]},nativeGroundRules:{defaultsOnly:true,copperClearanceMil:10}};}
const make=b=>buildGroundRepairPlan(b,constraints,{taskId:'ground-repair',revision:4,net:'RETURN',padKeys:['part:1']});
const buildGroundPlan=(b,c,o)=>unboundGroundPlan(b,c,{...o,rules:groundBindingFixture(b,c).rules});
test('ground API adapter preserves mil, real layers, widths, via dimensions and linear outline',()=>{
  const b=fixture();b.vias=[{id:'v',net:'SIGNAL',x:120,y:180,diameterMil:24,holeMil:12.1}];
  const g=groundPlannerGeometry(b,constraints,'RETURN');assert.deepEqual(g.bounds,{minX:0,maxX:1000,minY:0,maxY:1000});
  assert.equal(g.outlineSegs.length,4);assert.ok(g.outlineSegs.every(s=>Object.values(s).every(Number.isFinite)));
  assert.equal(g.pads[0].layer,1);assert.equal(g.lines[0].w,8);assert.equal(g.lines[0].layer,2);assert.equal(g.vias[0].diameter,24);assert.equal(g.vias[0].holeDiameter,12.1);
});
test('repair is scoped and deterministic on a board with existing pours, and guards all protected geometry',()=>{
  const before=fixture(),p=make(before);assert.equal(p.repairOnly,true);assert.deepEqual(p.padKeys,['part:1']);assert.equal(make(before).planHash,p.planHash);assert.equal(p.vias[0].diameterMil,24);assert.equal(p.vias[0].holeMil,12.1);
  const after=structuredClone(before);after.vias.push(...p.vias.map((v,i)=>({...v,id:'gvia'+i})));
  assert.equal(p.accessMode,'reservation-only');assert.ok(p.accessLines.length>0);
  const proof=verifyGroundAccessRepair(before,after,p);assert.equal(proof.ok,true);assert.deepEqual(proof.diff.createdLineIds,[]);
  for(const change of [a=>a.lines[0].net='OTHER',a=>a.lines[0].widthMil++,a=>a.lines[0].layerId=1,a=>a.components[0].x++,a=>a.outline.bbox.x0++,a=>a.pours[0].polygon[0][0]++,a=>a.pours[0].net='OTHER',a=>a.pours[0].fillCount=0,
    a=>a.lines.push(...p.accessLines.map((l,i)=>({...l,id:'ground'+i}))),a=>a.lines.push({...a.lines[0],id:'extra'}),a=>a.vias[0].diameterMil++,a=>a.pours[1]=structuredClone(a.pours[0])]){
    const a=structuredClone(after);change(a);assert.equal(verifyGroundAccessRepair(before,a,p).ok,false);
  }
});
test('invalid pad scope, disabled access and unavailable legal space stop before dispatch',()=>{
  const b=fixture();assert.throws(()=>buildGroundRepairPlan(b,constraints,{net:'RETURN',padKeys:['missing:1']}),/范围/);
  const grounded=structuredClone(b);grounded.lines.push({...b.lines[0],net:'RETURN'});assert.throws(()=>make(grounded),/普通地线/);
  const c=structuredClone(constraints);c.pcb.groundAccess=false;assert.throws(()=>buildGroundRepairPlan(b,c,{net:'RETURN',padKeys:['part:1']}),/合法方案/);
  b.lines.push({id:'wall',net:'OTHER',layerId:1,x1:250,y1:400,x2:550,y2:400,widthMil:200});assert.throws(()=>make(b),/合法方案/);
});
test('new ground application rejects a moved component or changed outline even when pours match',()=>{
  const before=fixture();before.pours=[];const p=buildGroundPlan(before,constraints,{taskId:'ground',revision:0,net:'RETURN'}),after=structuredClone(before);
  after.pours=[1,2].map(layerId=>({id:'p'+layerId,net:'RETURN',layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
  after.vias.push(...p.vias.map((v,i)=>({...v,id:'v'+i})));
  assert.equal(verifyGroundApplication(before,after,p).ok,true);
  assert.equal(verifyOutcome(before,after,{action:'apply_pours'},{groundPlan:p}).ok,false);
  assert.equal(verifyOutcome(before,after,{action:'apply_pours'},{groundPlan:p,groundRebuilt:true}).ok,true);
  const groundLines=structuredClone(after);groundLines.lines.push(...p.accessLines.map((l,i)=>({...l,id:'ground'+i})));assert.equal(verifyGroundApplication(before,groundLines,p).ok,false);
  after.components[0].x++;assert.equal(verifyGroundApplication(before,after,p).ok,false);
  after.components[0].x--;after.outline.bbox.x0++;assert.equal(verifyGroundApplication(before,after,p).ok,false);
});

test('empty native pour fill is a concrete failure for application and scoped repair',()=>{
  for(const repairOnly of [false,true]){
    const before=fixture();if(!repairOnly)before.pours=[];
    const plan=repairOnly?make(before):buildGroundPlan(before,constraints,{taskId:'empty-fill',revision:0,net:'RETURN'});
    const after=structuredClone(before);after.vias.push(...plan.vias.map((v,i)=>({...v,id:'new-ground-'+i})));
    if(!repairOnly)after.pours=plan.layers.map(layerId=>({id:'pour'+layerId,net:plan.net,layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[plan.polygon]}));
    after.pours[1].fillCount=0;
    const result=(repairOnly?verifyGroundAccessRepair:verifyGroundApplication)(before,after,plan);
    assert.equal(result.ok,false);assert.deepEqual(result.checks.emptyPourLayers,[2]);assert.equal(result.checks.protectedUnchanged,true);
  }
});

test('ground readback matches each new via once and preserves all existing vias',()=>{
  for(const repairOnly of [false,true]){
    const before=fixture();if(!repairOnly)before.pours=[];
    before.vias=[{id:'signal-via',net:'SIGNAL',x:150,y:150,diameterMil:24,holeMil:12.1}];
    const p=repairOnly?make(before):buildGroundPlan(before,constraints,{taskId:'ground',revision:0,net:'RETURN'});
    const after=structuredClone(before);after.vias.push(...p.vias.map((v,i)=>({...v,id:'ground-via'+i})));
    if(!repairOnly)after.pours=p.layers.map(layerId=>({id:'pour'+layerId,net:p.net,layerId,fillCount:1,preserveSilos:false,fillMethod:'solid',polygon:[p.polygon]}));
    const verify=repairOnly?verifyGroundAccessRepair:verifyGroundApplication;
    assert.equal(verify(before,after,p).ok,true);
    for(const mutate of [a=>a.vias[0].x++,a=>a.vias[1].id=a.vias[0].id,a=>a.vias[1].net='OTHER',a=>a.vias.pop()]){
      const changed=structuredClone(after);mutate(changed);assert.equal(verify(before,changed,p).ok,false);
    }
    const duplicate=structuredClone(p);duplicate.vias.push({...p.vias[0]});
    const extra=structuredClone(after);extra.vias.push({...p.vias[0],id:'unexpected-via',x:850,y:850});
    assert.equal(verify(before,extra,duplicate).ok,false);
  }
});
test('ground totals, model uncertainty and native disconnected object counts stay distinct',()=>{
  const b=fixture();b.components[0].pads=Array.from({length:72},(_,i)=>({...b.components[0].pads[0],padNumber:String(i),x:100+i*10}));
  const drc=normalizeDrcReport([{name:'Connection Error',count:35,list:[{name:'RETURN',count:35,list:Array.from({length:35},()=>({net:'RETURN',errorType:'Connection Error'}))}]}]);
  const counts=groundResultCounts(b,'RETURN',drc,{status:'NOT_VERIFIED'});
  assert.equal(counts.totalPads,72);assert.equal(counts.modelUnprovenPads,72);assert.equal(counts.nativeDrcUnconnectedObjects,35);
  assert.equal(groundResultCounts(b,'RETURN',{checked:false},{}).nativeDrcUnconnectedObjects,null);
});
test('cold ground verification includes the ordered repair chain and rejects forged scopes',()=>{
  const b=fixture(),initial=buildGroundPlan({...b,pours:[]},constraints,{taskId:'ground-repair',revision:1,net:'RETURN'}),repair=make(b);
  // Bind the repair to the exact polygon created by the initial plan.
  repair.protectedPours=repair.protectedPours.map(p=>({...p,polygon:[initial.polygon]}));
  const {planHash,...body}=repair;repair.planHash=sha256(stableStringify(body));
  const combined=combineGroundPlans(initial,[repair]);assert.equal(combined.vias.length,initial.vias.length+repair.vias.length);
  assert.deepEqual(combined.appliedPlanHashes,[initial.planHash,repair.planHash]);
  assert.throws(()=>combineGroundPlans(initial,[{...repair,padKeys:['foreign:1']}]),/计划链/);
  const reverse=structuredClone(repair);
  const points=[];for(let i=0;i<initial.polygon.length;i++)if(typeof initial.polygon[i]==='number')points.push(initial.polygon[i]);
  const vertices=[];for(let i=0;i<points.length-2;i+=2)vertices.push([points[i],points[i+1]]);
  vertices.reverse();const ring=[...vertices[0],'L',...vertices.slice(1).flat(),...vertices[0]];
  reverse.protectedPours=reverse.protectedPours.map(p=>({...p,polygon:ring}));
  const {planHash:oldHash,...reverseBody}=reverse;reverse.planHash=sha256(stableStringify(reverseBody));
  assert.equal(combineGroundPlans(initial,[reverse]).vias.length,combined.vias.length);
  reverse.protectedPours[0].polygon[3]+=.001;
  const {planHash:changedHash,...changedBody}=reverse;reverse.planHash=sha256(stableStringify(changedBody));
  assert.throws(()=>combineGroundPlans(initial,[reverse]),/铺铜边界/);
});
test('repair admission independently recomputes a self-hashed plan and rejects stale geometry',t=>{
  const taskId='test-ground-repair-'+process.pid,d=ensureTaskDirs(taskId),board=fixture();
  t.after(()=>{const target=path.resolve(d.base),root=path.resolve('runtime/interactive')+path.sep;if(!target.startsWith(root))throw Error('unsafe test cleanup');fs.rmSync(target,{recursive:true,force:true});});
  writeState(taskId,{revision:4,status:'READY'});
  const p=buildGroundRepairPlan(board,constraints,{taskId,revision:4,net:'RETURN',padKeys:['part:1']});
  writeJson(path.join(d.candidatesDir,'ground-'+p.planHash+'.json'),p);
  assert.equal(loadGroundPlan(taskId,p.planHash,board,constraints).planHash,p.planHash);
  const forged=structuredClone(p);forged.vias[0].diameterMil++;
  const {planHash,...body}=forged;forged.planHash=sha256(stableStringify(body));writeJson(path.join(d.candidatesDir,'ground-'+forged.planHash+'.json'),forged);
  assert.throws(()=>loadGroundPlan(taskId,forged.planHash,board,constraints),/重算/);
  const legacy=structuredClone(p);delete legacy.accessMode;
  const {planHash:legacyHash,...legacyBody}=legacy;legacy.planHash=sha256(stableStringify(legacyBody));writeJson(path.join(d.candidatesDir,'ground-'+legacy.planHash+'.json'),legacy);
  assert.throws(()=>loadGroundPlan(taskId,legacy.planHash,board,constraints),/预留通道语义/);
  board.components[0].rotationDeg=90;assert.throws(()=>loadGroundPlan(taskId,p.planHash,board,constraints),/过期/);
});
test('injected repair reserves corridors without ground LINE and records completion after rebuild',async()=>{
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor,run=new AsyncFunction('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  for(const rebuildOk of [true,false]){
    const events=[],vias=[],receipts=[],primitive=(id,net='RETURN')=>({getState_PrimitiveId:()=>id,getState_Net:()=>net});
    const signal=primitive('signal','SIGNAL'),lines=[signal];
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[primitive('part')]},
      pcb_PrimitiveLine:{getAll:async()=>lines,create:async()=>{events.push('line');const l=primitive('new-line');lines.push(l);return l;}},
      pcb_PrimitiveVia:{getAll:async()=>vias,create:async()=>{events.push('via');const v=primitive('new-via');vias.push(v);return v;}},
      pcb_PrimitivePour:{getAll:async()=>[1,2].map(i=>({rebuildCopperRegion:async()=>{events.push('rebuild'+i);if(!rebuildOk)throw Error('rebuild failed');return {getState_PourFills:()=>[{}]};}}))},
      sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{events.push('receipt');receipts.push(JSON.parse(await b.text()));return true;}}};
    const p=make(fixture()),out=await run({args:{action:'repair_ground_access',groundPlan:p,execution:{finishedPath:'finished.json'}}},eda,resolve=>resolve());
    assert.equal(out.ok,rebuildOk);assert.equal(receipts[0].groundRebuilt,rebuildOk);assert.equal(receipts[0].finished,true);
    assert.equal(events.includes('line'),false);assert.deepEqual(lines,[signal]);assert.deepEqual(out.removedLineIds??[],[]);
    assert.equal(events.at(-1),'receipt');
    assert.ok(events.indexOf('rebuild1')>events.indexOf('via'));if(rebuildOk)assert.ok(events.includes('rebuild2'));
  }
});

test('injected ground actions reject legacy plans and preexisting ground LINE before mutation',async()=>{
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor,run=new AsyncFunction('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  for(const action of ['apply_pours','repair_ground_access'])for(const reason of ['legacy','ground-line']){
    const b=fixture();if(action==='apply_pours')b.pours=[];
    const p=action==='apply_pours'?buildGroundPlan(b,constraints,{taskId:'ground',revision:0,net:'RETURN'}):make(b);
    if(reason==='legacy')delete p.accessMode;
    const receipts=[],mutations=[],primitive=id=>({getState_PrimitiveId:()=>id,getState_Net:()=>p.net});
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[primitive('part')]},
      pcb_PrimitiveLine:{getAll:async()=>reason==='ground-line'?[primitive('old-ground')]:[],create:async()=>{mutations.push('line');return primitive('line');}},
      pcb_PrimitiveVia:{getAll:async()=>[],create:async()=>{mutations.push('via');return primitive('via');}},
      pcb_PrimitivePour:{getAll:async()=>{mutations.push('pours-read');return [];},create:async()=>{mutations.push('pour');return primitive('pour');}},
      sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{receipts.push(JSON.parse(await b.text()));return true;}}};
    const out=await run({args:{action,groundPlan:p,execution:{finishedPath:'finished.json'}}},eda,resolve=>resolve());
    assert.equal(out.ok,false);assert.match(out.error,reason==='legacy'?/预留通道/:/普通地线/);
    assert.deepEqual(mutations,[]);assert.equal(receipts[0].groundRebuilt,false);assert.equal(receipts[0].finished,true);
  }
});

test('injected initial pour application reserves corridors and never creates a ground LINE',async()=>{
  const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor,run=new AsyncFunction('__CLI__','eda','setTimeout',fs.readFileSync('02-pcb-generator/assets/runtime/interactive/code/agent-act.js','utf8'));
  const b=fixture();b.pours=[];const plan=buildGroundPlan(b,constraints,{taskId:'ground',revision:0,net:'RETURN'});
  assert.ok(plan.accessLines.length>0);
  for(const rebuildOk of [true,false]){
    const events=[],vias=[],pours=[],receipts=[],primitive=(id,net='RETURN')=>({getState_PrimitiveId:()=>id,getState_Net:()=>net});
    const signal=primitive('signal','SIGNAL'),lines=[signal];
    const eda={dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'pcb'}}]})},dmt_EditorControl:{openDocument:async()=>true},
      pcb_PrimitiveComponent:{getAll:async()=>[primitive('part')]},
      pcb_PrimitiveLine:{getAll:async()=>lines,create:async()=>{events.push('line');const l=primitive('new-line');lines.push(l);return l;}},
      pcb_PrimitiveVia:{getAll:async()=>vias,create:async()=>{events.push('via');const v=primitive('new-via');vias.push(v);return v;}},
      pcb_MathPolygon:{createPolygon:polygon=>polygon},
      pcb_PrimitivePour:{getAll:async()=>pours,create:async(net,layer)=>{events.push('pour'+layer);const p={...primitive('pour'+layer),rebuildCopperRegion:async()=>{
        events.push('rebuild'+layer);if(!rebuildOk)throw Error('rebuild failed');return {getState_PourFills:()=>[{}]};}};pours.push(p);return p;}},
      sys_FileSystem:{saveFileToFileSystem:async(p,b)=>{events.push('receipt');receipts.push(JSON.parse(await b.text()));return true;}}};
    const out=await run({args:{action:'apply_pours',groundPlan:plan,execution:{finishedPath:'finished.json'}}},eda,resolve=>resolve());
    assert.equal(events.includes('line'),false);assert.deepEqual(lines,[signal]);
    assert.equal(out.ok,rebuildOk);assert.equal(receipts[0].groundRebuilt,rebuildOk);assert.equal(receipts[0].finished,true);
    assert.ok(events.indexOf('rebuild1')>events.indexOf('via'));assert.equal(events.at(-1),'receipt');
    if(rebuildOk){assert.ok(events.includes('rebuild2'));assert.deepEqual(out.created.map(v=>v.kind),['via','pour','pour']);}
  }
});
