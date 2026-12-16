import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCircuit } from '../../workflow/lib/normalize.mjs';
import { projectPlan } from '../../workflow/lib/project-plan.mjs';
import { sameOutline, verifyProjectConstraints } from '../../workflow/lib/project-constraints.mjs';
import { newRunDir } from '../../workflow/lib/lceda.mjs';
import { gate } from '../rules.generated.mjs';

const circuit = (pcb = {}) => ({ name: 'test', project: { slug: 'test', friendlyName: 'test' },
  components: [{ ref: 'R1', part: 'R', lcsc: 'C1', value: '1' }, { ref: 'R2', part: 'R', lcsc: 'C1', value: '1' }],
  nets: [{ name: 'A', pins: ['R1.1', 'R2.1'] }, { name: 'B', pins: ['R1.2', 'R2.2'] }], pcb });

test('单逻辑引脚网络给出完整结构化诊断，保留输入且不猜测并网',()=>{
  const c=circuit(),extras=Array.from({length:16},(_,i)=>({name:'RESERVED_'+i,pins:['R1.'+(i+3)]}));
  c.nets.push(...extras);const original=structuredClone(c),p=projectPlan(c,{geometry:{pads:[{ref:'R1',num:'3',x:10,y:0},{ref:'R1',num:'3',x:20,y:0}]}});
  assert.equal(p.ok,true);assert.equal(p.diagnostics.length,16);
  assert.deepEqual(p.diagnostics.map(d=>({name:d.name,pins:d.pins})),extras);
  assert.ok(p.diagnostics.every(d=>d.code==='SINGLE_PIN_NET'&&d.severity==='warning'&&d.routing==='NO_CONNECTION_TASK'));
  assert.deepEqual(c,original);
  assert.equal(p.layerPlan.metrics.connectedPinCount,4);
});

test('重复引用同一引脚仍拒绝，不能靠逻辑去重诊断掩盖非法输入',()=>{
  const c=circuit();c.nets.push({name:'BAD',pins:['R1.3','R1.3']});
  const p=projectPlan(c);assert.equal(p.ok,false);assert.match(p.errors.join(' '),/重复归属/);
  assert.equal(p.diagnostics.find(d=>d.name==='BAD').pins.length,1);
});

test('仅布局保留铜箔要求为待验项，布线仍失败；机械约束不能被布局模式跳过',()=>{
  const outline=[0,0,'L',200,0,200,200,0,200,0,0],c=circuit({outline,connectors:[],powerNets:[{name:'A',widthMil:20}],layoutOnly:true});
  const data={outline,pads:[{k:'R1:1',ref:'R1',num:'1',net:'A',x:50,y:50,hw:10,hh:10,ang:0,shape:'RECT',layer:1},{k:'R2:1',ref:'R2',num:'1',net:'A',x:150,y:50,hw:10,hh:10,ang:0,shape:'RECT',layer:1}],lines:[],vias:[]};
  const layout=verifyProjectConstraints(data,c);assert.equal(layout.ok,true);assert.ok(layout.pending.some(p=>p.rule==='POWER_WIDTH:A'&&p.status==='NOT_VERIFIED'));
  assert.equal(verifyProjectConstraints(data,{...c,pcb:{...c.pcb,layoutOnly:false}}).ok,false);
  assert.equal(verifyProjectConstraints({...data,outline:[0,0,'L',201,0,201,200,0,200,0,0]},c).ok,false);
});

test('归一化保留固定板框的每个顶点，紧板也不能扩框', () => {
  const c = circuit({ outline: [0, 0, 'L', 20, 0, 20, 20, 0, 20, 0, 0] });
  const before = structuredClone(c.pcb.outline), r = normalizeCircuit(c);
  assert.deepEqual(r.circuit.pcb.outline, before);
  assert.equal(r.circuit.projectPlan.outline.mode, 'fixed');
});
test('默认通用板型；层数按引脚及关键约束建议，显式层数优先', () => {
  assert.equal(projectPlan(circuit()).boardProfile, 'general');
  assert.equal(projectPlan(circuit()).layerPlan.selected, 2);
  assert.equal(projectPlan(circuit({ highSpeed: true })).layerPlan.selected, 4);
  assert.equal(projectPlan(circuit({ highSpeed: true, layers: 2 })).layerPlan.selected, 2);
});
test('large logical pin count alone keeps a two-layer trial and does not prove layer necessity', () => {
  const c=circuit();
  c.nets=[{name:'BUS',pins:Array.from({length:603},(_,i)=>(i%2?'R1.':'R2.')+(i+1))}];
  const p=projectPlan(c);
  assert.equal(p.ok,true);assert.equal(p.layerPlan.selected,2);
  assert.equal(p.layerPlan.congestionReview,true);
  assert.equal(p.layerPlan.necessityVerified,false);assert.equal(p.layerPlan.routingTrial,'NOT_RUN');
  c.pcb={layers:2,highSpeed:true};assert.equal(projectPlan(c).layerPlan.selected,2);
  c.pcb={highSpeed:true};const high=projectPlan(c);
  assert.equal(high.layerPlan.selected,4);assert.equal(high.layerPlan.necessityVerified,false);
});
test('叠层资料存在不代表执行器支持六层；未知机械约束不能静默丢弃', () => {
  assert.match(projectPlan(circuit({ layers: 6 })).errors.join(' '), /仅验证了 2\/4/);
  assert.match(projectPlan(circuit({ keepouts: [{ x: 1 }] })).errors.join(' '), /keepouts/);
});
test('多个独立地网禁止整板重叠铺铜；明确关闭铺铜时允许分网布线', () => {
  const c = circuit(); c.nets[0].name = 'AGND'; c.nets[1].name = 'DGND';
  assert.equal(projectPlan(c).ok, false);
  c.pcb.gndByPour = false;
  assert.equal(projectPlan(c).ok, true);
  assert.deepEqual(projectPlan(c).groundNets, ['AGND', 'DGND']);
});
test('差分配置中的未知网络、重复归属和同名两端被阻断', () => {
  assert.equal(projectPlan(circuit({ differentialNets: ['A', 'MISSING'] })).ok, false);
  assert.equal(projectPlan(circuit({ differentialNets: ['A', 'A'] })).ok, false);
  assert.equal(projectPlan(circuit({ differentialPairs: [['A', 'B'], ['B', 'A']] })).ok, false);
});
test('引脚不能跨网重复，接口和锁定必须引用真实器件', () => {
  const c = circuit(); c.nets[1].pins.push('R1.1');
  assert.equal(projectPlan(c).ok, false);
  assert.equal(projectPlan(circuit({ connectors: [{ ref: 'J9' }] })).ok, false);
  assert.equal(projectPlan(circuit({ lockedRefs: ['R1'] })).ok, false);
});
test('明确器件角色/型号可推导板边接口；不会按两个排针强制改全板形状', () => {
  const c = circuit(); c.components[0].part = 'USB Type-C';
  const p = projectPlan(c);
  assert.equal(p.connectors[0].ref, 'R1');
  assert.equal(p.boardProfile, 'general');
});
test('同秒两跑使用不同报告目录', () => assert.notEqual(newRunDir(), newRunDir()));
test('板框比较允许方向/起点不同，但不能把不同形状当成同一包围盒', () => {
  const a = [0, 0, 'L', 100, 0, 100, 100, 0, 100, 0, 0];
  assert(sameOutline(a, [100, 100, 'L', 100, 0, 0, 0, 0, 100, 100, 100]));
  assert(!sameOutline(a, [0, 0, 'L', 100, 0, 100, 100, 20, 100, 0, 0]));
});

function geometry(lenB = 100) {
  const pads = [['A', 'R1', 1, 0, 0], ['A', 'R2', 1, 100, 0], ['B', 'R1', 2, 0, 50], ['B', 'R2', 2, lenB, 50]]
    .map(([net, ref, num, x, y]) => ({ net, ref, num, k: `${ref}:${num}`, x, y, layer: 1, multi: true, hw: 2, hh: 2, ang: 0, shape: 'RECT' }));
  return { pads, vias: [], lines: [{ net: 'A', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, w: 8 },
    { net: 'B', layer: 1, x1: 0, y1: 50, x2: lenB, y2: 50, w: 8 }] };
}
test('差分终验测实际路径：等长通过，改变铜箔长度失败', () => {
  const c = circuit({ differentialPairs: [{ positive: 'A', negative: 'B', maxSkewMil: 2 }] });
  assert.equal(verifyProjectConstraints(geometry(), c).ok, true);
  const r = verifyProjectConstraints(geometry(110), c);
  assert.equal(r.ok, false);
  assert.equal(r.checks.find(c => c.rule.startsWith('DIFF_SKEW')).skewMil, 10);
});
test('差分容差缺失及未校准阻抗约束不得冒充通过', () => {
  const c = circuit({ differentialNets: ['A', 'B'] });
  assert.equal(verifyProjectConstraints(geometry(), c).ok, false);
  c.pcb.differentialPairs = [{ positive: 'A', negative: 'B', maxSkewMil: 2, impedanceOhm: 90 }];
  assert.equal(verifyProjectConstraints(geometry(), c).checks.find(c => c.rule.startsWith('DIFF_IMPEDANCE')).status, 'NOT_VERIFIED');
});
test('等长容差来自当前工程而非固定10mil；采用端到端路径', () => {
  const paths = [{ name: 'A', segments: [{ net: 'A', source: 'R1:1', target: 'R2:1' }] },
    { name: 'B', segments: [{ net: 'B', source: 'R1:2', target: 'R2:2' }] }];
  const c = circuit({ equalLengthGroups: [{ name: 'BUS', toleranceMil: 2, paths }] });
  assert.equal(verifyProjectConstraints(geometry(105), c).ok, false);
  c.pcb.equalLengthGroups[0].toleranceMil = 6;
  assert.equal(verifyProjectConstraints(geometry(105), c).ok, true);
});
test('明确电源线宽检查实际铜长；不能用加粗计划替代窄线结果', () => {
  const c = circuit({ powerNets: [{ name: 'A', widthMil: 20 }] });
  assert.equal(verifyProjectConstraints(geometry(), c).ok, false);
  const d = geometry(); d.lines[0].w = 20;
  assert.equal(verifyProjectConstraints(d, c).ok, true);
});
test('只提供部分固定位置时补齐其它坐标，原位置不能被覆盖', () => {
  const r = normalizeCircuit(circuit({ positions: { R1: [123, -456] }, lockedRefs: ['R1'] }));
  assert.deepEqual(r.circuit.pcb.positions.R1, [123, -456]);
  assert(r.circuit.pcb.positions.R2);
});
test('错误约束类型与非直线板框必须清楚拒绝，不能静默重估', () => {
  for (const pcb of [{ connectors: {} }, { groundNets: 'GND' }, { differentialPairs: [null] },
    { powerNets: [null] }, { outline: [0, 0, 'CIRCLE', 20] }, { mountingHoles: {} }]) {
    assert.equal(projectPlan(circuit(pcb)).ok, false, JSON.stringify(pcb));
  }
});
test('声明等长却缺容差时必须待验证；输入电流也不等于已验算载流', () => {
  const c = circuit({ equalLengthGroups: [{ name: 'p', segments: [{ net: 'A', source: 'R1:1', target: 'R2:1' }] }], powerNets: [{ name: 'A', currentA: 1 }] });
  const r = verifyProjectConstraints(geometry(), c);
  assert.equal(r.checks.find(x => x.rule.startsWith('EQUAL_LENGTH')).status, 'NOT_VERIFIED');
  assert.equal(r.pending.find(x => x.rule === 'CURRENT_CAPACITY').status, 'NOT_VERIFIED');
});
test('接口验收采用保存的焊盘坐标，自动布局把接口移离板边会失败', () => {
  // This fixture uses a resistor as a coordinate probe; it has no mating geometry.
  const c = circuit({ connectorOrientation:'position-only',connectors: [{ ref: 'R1', edge: 'left' }] });
  const data = geometry(); data.outline = [-22, -20, 'L', 500, -20, 500, 500, -22, 500, -22, -20];
  assert.equal(verifyProjectConstraints(data, c).ok, true);
  data.pads.filter(p => p.ref === 'R1').forEach(p => p.x += 100);
  assert.equal(verifyProjectConstraints(data, c).ok, false);
});
test('接口布局与布线验收使用相同原生壳体边缘，不能切换到后排焊盘',()=>{
 const c=circuit({connectorOrientation:'position-only',connectors:[{ref:'R1',edge:'left'}]}),data=geometry();
 data.outline=[-80,-100,'L',500,-100,500,500,-80,500,-80,-100];
 data.docs=[{docType:'PCB',recs:[{type:'COMPONENT',body:{attrs:{Designator:'R1',Footprint:'shell'},x:0,y:0,angle:0,layerId:1}},{type:'COMPONENT',body:{attrs:{Designator:'R2'},x:100,y:0,angle:0,layerId:1}}]},
  {docType:'FOOTPRINT',meta:{uuid:'shell'},recs:[{type:'POLY',body:{layerId:3,width:0,path:[-60,-20,'L',20,-20,20,60,-60,60,-60,-20]}}]}];
 const edge=layoutOnly=>verifyProjectConstraints(data,{...c,pcb:{...c.pcb,layoutOnly}}).checks.find(x=>x.rule==='CONNECTOR_EDGE:R1');
 assert.equal(edge(true).status,'PASS');assert.equal(edge(false).status,'PASS');assert.equal(edge(false).distanceMil,20);
 data.docs[0].recs[0].body.x+=10;assert.equal(edge(false).status,'FAIL');
});
test('编译规则与必需策略一致：默认GND普通走线为零，不能降为警告', () => {
  const result = gate({ copper: { gndTracePct: 30 } });
  assert.equal(result.verdicts.find(v => v.id === 'P-GND走线占比').verdict, 'FAIL');
});
