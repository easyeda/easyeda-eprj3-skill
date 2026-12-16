import test from 'node:test';
import assert from 'node:assert/strict';
import {placementIntentPolicy,evaluatePlacementIntent,auditPlacementIntent,regionPlacementSamples} from '../../workflow/lib/placement-intent.mjs';
import {planLayout,predictPlacementGeometry,verifyLayout,verifyPlacementIntent} from '../../workflow/lib/layout-only.mjs';
import {verifyProjectConstraints} from '../../workflow/lib/project-constraints.mjs';
import {apiPlacementNode,geometryBox} from '../../workflow/lib/placement-geometry.mjs';
import {autoPlace} from '../pcb-auto-place.mjs';
import {checkPlacement,buildRules} from '../../interactive/guard.mjs';
import {placementCandidates} from '../../interactive/candidates.mjs';
import {nativePlacementView} from '../../interactive/layout.mjs';
import {buildRequiredPcbPolicy} from '../pcb-required-quality.mjs';
import fs from 'node:fs';
import {nativePlacementNodes} from '../../workflow/lib/placement-geometry.mjs';

const region=(refs=['logic_A'],mode='hard')=>({id:'logic-zone',refs,mode,bounds:{x0:600,x1:1000,y0:200,y1:650}});
function fixture(){
  const specs=[['anchor',100,100],['logic_A',350,300],['bypass_A',470,400]],pads=specs.map(([ref,x,y])=>({ref,num:'1',k:ref+':1',net:'DATA',x,y,hw:20,hh:10,ang:0,layer:1,shape:'RECT',through:false}));
  const raw={pads,lines:[],vias:[],pours:[],solidFills:[],docs:[{docType:'PCB',recs:specs.map(([ref,x,y])=>({id:ref,type:'COMPONENT',body:{x,y,angle:0,layerId:1,attrs:{Designator:ref}}}))}]};
  const circuit={name:'portable',components:specs.map(([ref])=>({ref,part:'unknown',role:'testpoint',x:0,y:0})),nets:[{name:'DATA',pins:specs.map(([ref])=>ref+'.1')}],
    pcb:{layers:2,outline:[0,0,'L',1200,0,1200,800,0,800,0,0],componentGapMil:40,edgeClearanceMil:12,placementGridMil:50,connectors:[],positions:{anchor:[100,100]},lockedRefs:['anchor'],placementRegions:[region()],placementKeepouts:[{id:'routing-space',bounds:{x0:200,x1:550,y0:200,y1:600},marginMil:20}]}};
  const view={components:specs.map(([ref,x,y])=>({ref,componentId:ref,x,y,layerId:1,rotationDeg:0,pads:[{padNumber:'1',net:'DATA',x,y,w:40,h:20,hw:20,hh:10,layerId:1,through:false}]})),outline:{bbox:{x0:0,x1:1200,y0:0,y1:800}},lines:[],vias:[],pours:[],solidFills:[]};
  return {raw,circuit,view};
}
test('区域/禁区严格校验：非法边界、拼错字段、未知器件和装配面不能静默忽略',()=>{
  const base={placementRegions:[region()]},bad=[{placementRegions:false},{placementRegions:null},{placementRegions:[{...region(),mode:'maybe'}]},
    {placementRegions:[{...region(),weight:-1}]},{placementRegions:[{...region(),bounds:{x0:0,x1:0,y0:1,y1:2}}]},
    {placementRegions:[{...region(),bounds:{x0:0,x1:Infinity,y0:1,y1:2}}]},
    {placementRegions:[{...region(),unit:'mm'}]},{placementRegions:[region(),region()]},
    {placementRegions:[{...region(),refs:['typo']}]},{placementKeepouts:[{id:'lane',bounds:region().bounds,layers:[15]}]},
    {placementKeepouts:[{id:'lane',bounds:region().bounds,allowRefs:['typo']}]}];
  assert.equal(placementIntentPolicy(base,['logic_A']).configured,true);
  for(const value of bad)assert.throws(()=>placementIntentPolicy(value,['logic_A']));
  const zero=placementIntentPolicy({placementRegions:[{...region(),weight:0}],placementKeepouts:[{id:'lane',bounds:region().bounds,marginMil:0}]});
  assert.equal(zero.regions[0].weight,0);assert.equal(zero.keepouts[0].marginMil,0);
});
test('硬区域检查完整外廓：精确边界通过，真实0.0001mil越界拒绝',()=>{
  const p=placementIntentPolicy({placementRegions:[region()]});
  const node={ref:'logic_A',layer:1,through:false,box:{...region().bounds}};
  assert.equal(evaluatePlacementIntent(p,node).ok,true);
  assert.equal(evaluatePlacementIntent(p,{...node,box:{...node.box,x0:node.box.x0-.0001}}).ok,false);
  assert.equal(evaluatePlacementIntent(p,{...node,box:null}).ok,false);
});
test('软区域仅给可解释代价，偏离不会被当成硬失败或电气通过',()=>{
  const p=placementIntentPolicy({placementRegions:[{...region(['logic_A'],'prefer'),weight:2}]}),r=evaluatePlacementIntent(p,{ref:'logic_A',layer:1,box:{x0:500,x1:550,y0:300,y1:400}});
  assert.equal(r.ok,true);assert.equal(r.preferences[0].outsideDistanceMil,100);assert.equal(r.costMil,200);
  assert.equal(auditPlacementIntent(p,[{ref:'logic_A',layer:1,box:{x0:500,x1:550,y0:300,y1:400}}]).ok,true);
});
test('顶面禁区允许底面贴片，穿孔跨面参与；明确allowRefs才可进入',()=>{
  const p=placementIntentPolicy({placementKeepouts:[{id:'lane',bounds:{x0:0,x1:100,y0:0,y1:100},layers:[1],allowRefs:['hole']}]}),box={x0:20,x1:40,y0:20,y1:40};
  assert.equal(evaluatePlacementIntent(p,{ref:'A',box,layer:1}).ok,false);
  assert.equal(evaluatePlacementIntent(p,{ref:'A',box,layer:2}).ok,true);
  assert.equal(evaluatePlacementIntent(p,{ref:'A',box,layer:2,through:true}).ok,false);
  assert.equal(evaluatePlacementIntent(p,{ref:'hole',box,layer:1,through:true}).ok,true);
});
test('矩形禁区保留矩形边角和显式margin；接触预留边界允许，侵入拒绝',()=>{
  const p=placementIntentPolicy({placementKeepouts:[{id:'lane',bounds:{x0:100,x1:200,y0:100,y1:200},marginMil:20}]});
  assert.equal(evaluatePlacementIntent(p,{ref:'A',layer:1,box:{x0:60,x1:80,y0:110,y1:130}}).ok,true);
  assert.equal(evaluatePlacementIntent(p,{ref:'A',layer:1,box:{x0:60,x1:80.0001,y0:110,y1:130}}).ok,false);
  assert.equal(evaluatePlacementIntent(p,{ref:'A',layer:1,box:{x0:60,x1:85,y0:60,y1:85}}).ok,false);
});
test('整体参考规划保留固定件，避开预留区；逐动作与终验对同一位置同判',()=>{
  const {raw,circuit,view}=fixture(),before=JSON.stringify({raw,circuit}),plan=planLayout(raw,circuit,{reserveEscapes:false}),predicted=predictPlacementGeometry(raw,plan.positions);
  assert.equal(JSON.stringify({raw,circuit}),before);assert.deepEqual([plan.positions.anchor.x,plan.positions.anchor.y],[100,100]);
  assert.equal(verifyLayout(predicted,circuit).ok,true);
  const movedView=nativePlacementView({...view,components:view.components.map(c=>({...c,x:plan.positions[c.ref].x,y:plan.positions[c.ref].y,pads:predicted.pads.filter(p=>p.ref===c.ref).map(p=>({padNumber:p.num,net:p.net,x:p.x,y:p.y,w:40,h:20,hw:20,hh:10,layerId:1}))}))},predicted,circuit);
  const target=movedView.components.find(c=>c.ref==='logic_A'),rules=buildRules(circuit);
  for(const [x,y]of [[800,300],[580,300],[500,400],[1185,700]]){
    const one=checkPlacement(movedView,target,{x,y},rules),whole=verifyLayout(predictPlacementGeometry(predicted,{logic_A:{x,y}}),circuit);
    assert.equal(one.ok,whole.ok,JSON.stringify({x,y,one,whole}));
  }
});
test('候选能够搜索到远离旧种子的显式区域，仍逐项经过自定义动作检查',()=>{
  const f=fixture(),board=nativePlacementView(f.view,f.raw,f.circuit),target=board.components.find(c=>c.ref==='logic_A'),rules=buildRules(f.circuit);
  const result=placementCandidates(board,target,rules,{circuit:f.circuit,gridMil:5,rings:1,count:5});
  assert.equal(result.ok,true);assert.ok(result.candidates.every(c=>c.x>=620&&c.x<=980));
  for(const c of result.candidates)assert.equal(checkPlacement(board,target,c,rules).ok,true);
});
test('声明引用不存在器件时，增量动作不能把无关目标放行',()=>{
  const f=fixture(),rules=buildRules({placementRegions:[region(['typo'])]});
  const r=checkPlacement(f.view,f.view.components[1],{x:800,y:300},rules);
  assert.equal(r.ok,false);assert.equal(r.checks.find(c=>c.rule==='PLACEMENT_INTENT_INPUT').status,'FAIL');
});
test('已有铜箔也必须复核区域/禁区，项目约束不能跳过新声明',()=>{
  const f=fixture(),plan=planLayout(f.raw,f.circuit,{reserveEscapes:false}),raw=predictPlacementGeometry(f.raw,{...plan.positions,logic_A:{x:500,y:400}});
  raw.lines=[{net:'DATA',layer:1,x1:0,y1:0,x2:10,y2:0,w:8}];
  assert.equal(verifyPlacementIntent(raw,f.circuit).ok,false);
  const proof=verifyProjectConstraints(raw,f.circuit);assert.equal(proof.ok,false);
  assert.equal(proof.checks.find(c=>c.rule==='PLACEMENT_INTENT').ok,false);
  for(const bad of [false,null,{},'typo']){
    const invalid=verifyProjectConstraints(f.raw,{...f.circuit,pcb:{...f.circuit.pcb,placementRegions:bad}});
    assert.equal(invalid.ok,false);assert.equal(invalid.checks.find(c=>c.rule==='PLACEMENT_INTENT').status,'NOT_VERIFIED');
  }
});
test('旧初值入口同样修正与硬区域冲突的用户偏好，不输出区域外位置',()=>{
  const f=fixture(),args={comps:f.circuit.components,nets:f.circuit.nets,pcb:f.circuit.pcb,footprints:Object.fromEntries(f.circuit.components.map(c=>[c.ref,{w:40,h:20}])),outline:{minX:0,minY:0,maxX:1200,maxY:800},fixedPositions:{anchor:[100,100]},preferredPositions:{logic_A:[350,300]}};
  const r=autoPlace(args);assert.equal(r.ok,true);assert.ok(r.positions.get('logic_A')[0]>=620);assert.equal(r.diagnostics.placementIntent.ok,true);
  assert.ok(r.diagnostics.adjustments.some(a=>a.ref==='logic_A'));
});
test('区域小于实际封装时明确搜索失败，不偷偷放宽区域或扩固定板框',()=>{
  const f=fixture();f.circuit.pcb.placementRegions[0].bounds={x0:600,x1:610,y0:300,y1:305};
  assert.throws(()=>planLayout(f.raw,f.circuit,{reserveEscapes:false}),/有界布局搜索/);
  assert.deepEqual(regionPlacementSamples(placementIntentPolicy(f.circuit),'logic_A',{x0:-20,x1:20,y0:-10,y1:10}),[]);
});
test('旋转、非中心原点、底面镜像后的真实外廓参与区域检查',()=>{
  const target={ref:'custom',componentId:'custom',x:100,y:100,rotationDeg:0,layerId:1,nativePlacementGeometry:{source:'native-envelope',points:[[0,10],[40,10],[40,20],[0,20]]},pads:[]};
  const b={components:[target],lines:[],vias:[],outline:{bbox:{x0:0,x1:500,y0:0,y1:500}}};
  const rules=buildRules({componentGapMil:0,edgeClearanceMil:0,placementRegions:[{id:'rotated',refs:['custom'],mode:'hard',bounds:{x0:100,x1:125,y0:100,y1:145}}]});
  const moved=checkPlacement(b,target,{x:100,y:100,rotationDeg:90,layerId:2},rules);
  assert.equal(moved.ok,true);const n=apiPlacementNode(target);
  assert.deepEqual(moved.box,geometryBox(n.geometry,{x:100,y:100,rotation:90,layer:2}));
  assert.equal(checkPlacement(b,target,{x:100,y:100,rotationDeg:90,layerId:1},rules).ok,false);
});
test('多电源脚建议围绕实际引脚搜索，不再把去耦种子放到芯片中心',()=>{
  const pad=(padNumber,net,x,y)=>({padNumber,net,x,y,w:20,h:20,hw:10,hh:10,layerId:1});
  const host={ref:'logic_A',componentId:'logic',x:1000,y:1000,layerId:1,pads:[pad('1','SUPPLY_A',500,900),pad('2','SUPPLY_A',1500,900),pad('3','RETURN_A',500,1000),...Array.from({length:13},(_,i)=>pad('s'+i,'IO_'+i,i%2?500:1500,700+i*30))]};
  const cap={ref:'bypass_A',componentId:'bypass',x:200,y:300,layerId:1,pads:[pad('1','SUPPLY_A',180,300),pad('2','RETURN_A',220,300)]};
  const board={components:[host,cap],outline:{bbox:{x0:0,x1:2000,y0:0,y1:2000}},lines:[],vias:[]};
  const circuit={components:[{ref:'logic_A',role:'ic'},{ref:'bypass_A',role:'capacitor',servedBy:{ref:'logic_A',rail:'SUPPLY_A'}}],pcb:{netRoles:{SUPPLY_A:'power',RETURN_A:'ground'}}};
  const r=placementCandidates(board,cap,buildRules(circuit),{circuit,gridMil:100,rings:1});
  assert.equal(r.target.servedBy.ref,'logic_A');assert.equal(r.ok,true);assert.equal(r.seed.points.length,2);
  assert.ok(r.seed.points.every(p=>p.x===500||p.x===1500));assert.notEqual(r.seed.x,1000);
  assert.ok(r.candidates.some(c=>c.x<500||c.x>1500));
});
test('项目声明的clock角色在布局与必需规则中保持一致，改网名不破坏绑定',()=>{
  const circuit={components:[{ref:'clock_a'},{ref:'logic_a'}],nets:[{name:'timing_custom',pins:['clock_a.1','logic_a.1']}],pcb:{layers:2,netRoles:{timing_custom:'clock'}}};
  const p=buildRequiredPcbPolicy(circuit);assert.equal(p.ok,true);assert.equal(p.roles.timing_custom.role,'clock');assert.equal(p.routeWidths.timing_custom,8);
});
test('未声明区域的普通工程保留原行为，换位号不启用样板约束',()=>{
  const f=fixture();delete f.circuit.pcb.placementRegions;delete f.circuit.pcb.placementKeepouts;
  assert.equal(verifyPlacementIntent(f.raw,f.circuit).configured,false);
  assert.equal(placementIntentPolicy({}).configured,false);
});
test('固定接口/孔位已占据板边时，其余接口沿边搜索而非仍在整组中心重叠',()=>{
  const f=fixture();delete f.circuit.pcb.placementRegions;delete f.circuit.pcb.placementKeepouts;
  f.circuit.pcb.connectorOrientation='position-only';f.circuit.pcb.connectors=[{ref:'logic_A',edge:'min-x'}];
  f.circuit.pcb.positions.anchor=[60,400];f.raw.docs[0].recs[0].body.x=60;f.raw.docs[0].recs[0].body.y=400;
  Object.assign(f.raw.pads[0],{x:60,y:400});
  const plan=planLayout(f.raw,f.circuit,{reserveEscapes:false});assert.equal(verifyLayout(predictPlacementGeometry(f.raw,plan.positions),f.circuit).ok,true);
  assert.equal(plan.positions.logic_A.x,40);assert.notEqual(plan.positions.logic_A.y,400);assert.deepEqual([plan.positions.anchor.x,plan.positions.anchor.y],[60,400]);
});
for(const name of ['filter','c51','f407'])test('磁盘真实封装区域回归：'+name,()=>{
  const f=JSON.parse(fs.readFileSync(new URL('../../../../../05-tests/fixtures/placement-native/'+name+'.json',import.meta.url),'utf8'));
  if(name==='c51')f.circuit.pcb.outline=[0,0,'L',5600,0,5600,5600,0,5600,0,0];
  const ns=f.circuit.pcb.outline.filter(Number.isFinite),xs=ns.filter((_,i)=>i%2===0),ys=ns.filter((_,i)=>i%2===1),bb={x0:Math.min(...xs),x1:Math.max(...xs),y0:Math.min(...ys),y1:Math.max(...ys)};
  const n=nativePlacementNodes(f.raw,f.circuit).sort((a,b)=>b.pads.length-a.pads.length)[0],w=n.local.x1-n.local.x0,h=n.local.y1-n.local.y0,cx=(bb.x0+bb.x1)/2,cy=(bb.y0+bb.y1)/2;
  f.circuit.pcb.placementRegions=[{id:'declared-functional-area',refs:[n.ref],mode:'hard',bounds:{x0:cx-w/2-80,x1:cx+w/2+80,y0:cy-h/2-80,y1:cy+h/2+80}}];
  f.circuit.pcb.placementKeepouts=[{id:'corner-space',bounds:{x0:bb.x0+12,x1:bb.x0+35,y0:bb.y0+12,y1:bb.y0+35}}];
  const before=JSON.stringify(f),plan=planLayout(f.raw,f.circuit,{reserveEscapes:false});
  assert.equal(verifyLayout(predictPlacementGeometry(f.raw,plan.positions),f.circuit).ok,true);assert.equal(JSON.stringify(f),before);
});
