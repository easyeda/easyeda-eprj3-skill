import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { projectPlan } from '../../workflow/lib/project-plan.mjs';
import { validateDesignCopperLayers } from '../../workflow/lib/design-plan.mjs';
import { planSafeMicroCleanup,planTinyBendRepair } from '../pcb-safe-cleanup.mjs';
import { assessRoute } from '../pcb-route-repair.mjs';

test('自动层数用源合同的连接引脚，未接网和重复物理盘不抬高规模；实际间距单独记录', () => {
  const c = { components: [{ ref: 'X' }, { ref: 'Y' }], nets: [{ name: 'DATA', pins: ['X.1','Y.1'] }], pcb: {} };
  const pads = Array.from({ length: 144 }, (_, i) => ({ ref: 'X', num: String(i), x: i * 100, y: 0, net: '' }));
  const p = projectPlan(c, { geometry: { pads } });
  assert.equal(p.layerPlan.selected, 2);
  assert.equal(p.layerPlan.metrics.connectedPinCount, 2);
  assert.equal(p.layerPlan.metrics.physicalPadCount, 144);
  pads[1].x = 19.685;
  const dense = projectPlan(c, { geometry: { pads } });
  assert.equal(dense.layerPlan.selected, 4);
  assert.equal(dense.layerPlan.metrics.pitchEvidence[0].minCenterSpacingMil, 19.685);
  assert.equal(projectPlan({ ...c, pcb: { layers: 2 } }, { geometry: { pads } }).layerPlan.selected, 2);
  const separate = [{ ref: 'X', num: '1', x: 0, y: 0 }, { ref: 'Y', num: '1', x: 10, y: 0 }];
  assert.equal(projectPlan(c, { geometry: { pads: separate } }).layerPlan.metrics.finePitch, false);
});

test('结构化设计按实际启用铜层验收，双层不再要求四层；关层走线/铺铜仍拒绝', () => {
  const fixture = layers => ({ settings: [1,2,15,16].map(id => ({ type: 'LAYER', properties: { layerId: id, layerType: id === 1 ? 'TOP' : id === 2 ? 'BOTTOM' : 'SIGNAL', use: layers.includes(id) } })),
    zones: layers.map(layerId => ({ properties: { layerId } })), tracks: [{ layer: 1 }] });
  assert.deepEqual(validateDesignCopperLayers(fixture([1,2])), [1,2]);
  assert.deepEqual(validateDesignCopperLayers(fixture([1,2,15,16])), [1,2,15,16]);
  const missing = fixture([1,2,15,16]); missing.zones.pop();
  assert.throws(() => validateDesignCopperLayers(missing), /铺铜定义缺失/);
  const inactive = fixture([1,2]); inactive.tracks.push({ layer: 16 });
  assert.throws(() => validateDesignCopperLayers(inactive), /未启用/);
  const extra = fixture([1,2]); extra.zones.push({ properties: { layerId: 15 } });
  assert.throws(() => validateDesignCopperLayers(extra), /未启用/);
  assert.throws(() => validateDesignCopperLayers({ zones: [], tracks: [] }), /明确启用/);
});

const line = (id, x1, x2, extra = {}) => ({ id, net: 'DATA', layer: 1, x1, y1: 50, x2, y2: 50, w: 8, ...extra });
function routingFixture(lines) {
  const pads = [0,100].map((x,i) => ({ k: 'R'+i+':1', ref: 'R'+i, num: '1', net: 'DATA', x, y: 50, hw: 18, hh: 18, ang: 0, layer: 1, shape: 'RECT', multi: true }));
  const data = { pads, lines, vias: [], nets: [{ name: 'DATA', pins: pads.map(p=>p.k) }], outlineSegs: [],
    bounds:{minX:-100,minY:-100,maxX:300,maxY:300},copperLayers: 2, netWidths: { DATA: 8 } };
  return { data, assess: ls => assessRoute(data, { lines: ls, vias: [], report: { failed: [] } }) };
}
test('短线清理保留唯一的2mil桥；重复桥逐条证明，不能同时删除', () => {
  const a = routingFixture([line('left',0,49),line('bridge',49,51),line('right',51,100)]);
  assert.equal(a.assess(a.data.lines).ok, true);
  const one = planSafeMicroCleanup(a.data, a);
  assert.equal(one.ok, true); assert.equal(one.removed.length, 0);
  const b = routingFixture([...a.data.lines,line('duplicate',49,51)]);
  const two = planSafeMicroCleanup(b.data, b);
  assert.equal(two.ok, true); assert.equal(two.removed.length, 1);
  assert.equal(b.assess(two.lines).ok, true);
  assert.equal(two.lines.filter(l => Math.abs(l.x2-l.x1) <= 2).length, 1);
  assert.equal(b.data.lines.length, 4);
});
test('短线清理保留唯一盘心/孔心锚点；输入未通过或没有验收器时不删铜', () => {
  const a = routingFixture([line('main',0,100),line('anchor',49,50)]);
  a.data.vias.push({ net: 'DATA', x: 50, y: 50, diameter: 24.02, holeDiameter: 12.01 });
  // Keep full assessment bound to actual vias for this fixture.
  a.assess = ls => assessRoute(a.data,{ lines:ls, vias:a.data.vias, report:{failed:[]} });
  const out = planSafeMicroCleanup(a.data, a);
  assert.equal(out.ok, true); assert.ok(out.lines.some(l=>l.id==='anchor'));
  assert.ok(out.rejected.some(r=>r.reason==='UNIQUE_CENTER_ANCHOR'));
  assert.throws(()=>planSafeMicroCleanup(a.data), /验收器/);
  const bad = routingFixture([line('bad',0,100,{w:4})]);
  assert.equal(planSafeMicroCleanup(bad.data,bad).ok,false);
});
test('短线只有实际盘铜或孔铜完整容纳才可删除，跨层、擦边和圆角近似拒绝',()=>{
 for(const kind of ['PAD','VIA']){
  const a=routingFixture([line('main',0,100),line('micro',1,1.001,{y1:53,y2:53})]);
  if(kind==='VIA'){a.data.pads=a.data.pads.filter(p=>p.x!==0);a.data.vias=[{net:'DATA',x:0,y:50,diameter:30,holeDiameter:12}];a.assess=ls=>assessRoute(a.data,{lines:ls,vias:a.data.vias,report:{failed:[]}});}
  const out=planSafeMicroCleanup(a.data,a);assert.equal(out.removed.length,1);assert.equal(out.removed[0].coveredByKind,kind);
 }
 const micro=line('micro',4,4.001,{y1:54,y2:54}),base={lines:[micro],vias:[],pads:[{k:'A:1',net:'DATA',x:0,y:50,layer:1,shape:'RECT',hw:10,hh:10,ang:0}]},assess=()=>({ok:true});
 assert.equal(planSafeMicroCleanup(base,{assess}).removed.length,1);
 for(const patch of [{layer:2},{shape:'ROUNDRECT'},{hw:6}])assert.equal(planSafeMicroCleanup({...base,pads:[{...base.pads[0],...patch}]},{assess}).removed.length,0);
});
test('真实微桥改成两支撑线交点再删除；平行桥、盘心锚点和验收退化都保留',()=>{
 const bend=[line('diagonal',0,49.999,{y1:100,y2:50.001}),line('tiny',49.999,50,{y1:50.001,y2:50.001}),line('vertical',50,50,{y1:50.001,y2:0})],data={lines:bend,pads:[],vias:[]},assess=ls=>({ok:ls.length===3||ls.length===2&&Math.hypot(ls[0].x2-ls[1].x1,ls[0].y2-ls[1].y1)<1e-8});
 const r=planTinyBendRepair(data,{assess});assert.equal(r.repaired.length,1);assert.deepEqual(r.repaired[0].intersection,[50,50]);assert.equal(bend.length,3);
 assert.equal(planTinyBendRepair(data,{assess:ls=>({ok:ls.length===3})}).repaired.length,0);
 assert.equal(planTinyBendRepair({...data,vias:[{net:'DATA',x:50,y:50}]},{assess}).repaired.length,0);
 const parallel=[line('left',0,49),line('bridge',49,51),line('right',51,100)];assert.equal(planTinyBendRepair({...data,lines:parallel},{assess:()=>({ok:true})}).repaired.length,0);
});

async function injected(file, eda, args) {
  const code=fs.readFileSync(new URL('../../workflow/code/'+file,import.meta.url),'utf8');
  return vm.runInNewContext('(async()=>{'+code+'})()', { eda, __CLI__:{args}, setTimeout:f=>f() });
}
test('旧近似删线入口停用，不能绕开宿主证明直接修改',async()=>{
  const r=await injected('pcb-clean-stubs.js',{},{});
  assert.equal(r.ok,false);assert.equal(r.mutated,false);
});
test('替换前核对整个铜箔和元件快照：变化或非法地线在删除前被阻止',async()=>{
  let mutations=0;
  const l=line('live',0,100);
  const obj={getState_Net:()=>l.net,getState_Layer:()=>1,getState_StartX:()=>0,getState_StartY:()=>50,getState_EndX:()=>100,getState_EndY:()=>50,getState_LineWidth:()=>8,getState_PrimitiveId:()=>l.id};
  let replacement=[l];
  const eda={sys_FileSystem:{readFileFromFileSystem:async()=>({text:async()=>JSON.stringify(replacement)})},
    dmt_Project:{getCurrentProjectInfo:async()=>({data:[{pcb:{uuid:'P'}}]})},dmt_EditorControl:{openDocument:async()=>{}},
    pcb_PrimitiveLine:{getAll:async()=>[obj],delete:async()=>{mutations++;},create:async()=>{mutations++;return {}; }},
    pcb_PrimitiveVia:{getAll:async()=>[]},pcb_PrimitiveComponent:{getAll:async()=>[]},pcb_Document:{save:async()=>true}};
  const args={lineFile:'unused',groundNets:['RETURN'],expectedLines:[{...l,w:10}],expectedVias:[],expectedComponents:[]};
  assert.equal((await injected('pcb-replace-lines.js',eda,args)).ok,false); assert.equal(mutations,0);
  replacement=[{...l,net:'RETURN'}];args.expectedLines=[l];
  assert.equal((await injected('pcb-replace-lines.js',eda,args)).ok,false); assert.equal(mutations,0);
  replacement=[l];
  assert.equal((await injected('pcb-replace-lines.js',eda,args)).ok,true); assert.equal(mutations,2);
  eda.pcb_Document.save=async()=>false;
  const unsaved=await injected('pcb-replace-lines.js',eda,args);
  assert.equal(unsaved.ok,false);assert.equal(unsaved.saved,false);
});
