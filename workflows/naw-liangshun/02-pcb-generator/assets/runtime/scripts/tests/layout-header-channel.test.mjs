import test from 'node:test';
import assert from 'node:assert/strict';
import { planLayout, predictPlacementGeometry, verifyPlacementIntent } from '../../workflow/lib/layout-only.mjs';

// 双排针（左右两条纵向排针）+ 一个贴片电容 + 两个固定孔
// 注意：COMPONENT 的 body.x/y 必须是该元件焊盘的中心，local 才是相对中心的包围盒
function fixture({ capAt = [10, 0] } = {}) {
  const pads = [];
  const centers = [];
  for (const [ref, x] of [['P2', 120], ['P1', 2880]]) {
    for (let i = 0; i < 20; i++) {
      pads.push({ ref, k: `${ref}:${i + 1}`, num: String(i + 1), x, y: 200 + i * 140, hw: 25, hh: 25, ang: 0, layer: 12, through: true });
    }
    centers.push([ref, x, 1530]);
  }
  const cx = capAt[0] + 40, cy = 1000 + capAt[1];
  pads.push({ ref: 'C1', k: 'C1:1', num: '1', x: capAt[0], y: cy, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  pads.push({ ref: 'C1', k: 'C1:2', num: '2', x: capAt[0] + 80, y: cy, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  centers.push(['C1', cx, cy]);
  for (const [ref, x, y] of [['J3', 60, 60], ['J4', 2940, 60]]) {
    pads.push({ ref, k: `${ref}:1`, num: '1', x, y, hw: 40, hh: 40, ang: 0, layer: 12, through: true });
    centers.push([ref, x, y]);
  }
  const byRef = new Map(centers.map(([r, x, y]) => [r, { x, y }]));
  const components = centers.map(([ref]) => ({ ref, part: 'p', x: byRef.get(ref).x, y: byRef.get(ref).y }));
  const circuit = {
    components,
    nets: [{ name: 'SIG', pins: ['C1.1'] }],
    pcb: {
      outline: [0, 0, 'L', 3000, 0, 3000, 3000, 0, 3000, 0, 0],
      layers: 4,
      positions: { P1: [2880, 1530], P2: [120, 1530], J3: [60, 60], J4: [2940, 60] },
      lockedRefs: ['P1', 'P2', 'J3', 'J4'],
      connectors: [],
      componentGapMil: 20,
      placementGridMil: 40,
      headerChannel: {refs:['P1','P2'],clearanceMil:20},
    },
  };
  const data = {
    pads, lines: [], vias: [], pours: [],
    docs: [{ docType: 'PCB', recs: centers.map(([ref, x, y]) => ({ type: 'COMPONENT', body: { x, y, angle: 0, attrs: { Designator: ref } } })) }],
  };
  return { circuit, data };
}

test('双排针通道：贴片元件不得被摆到排针外侧（C6 反例）', () => {
  const { circuit, data } = fixture({ capAt: [-180, 0] }); // 初始就在左排针外
  const plan = planLayout(data, circuit);
  const p2 = plan.placements.find((p) => p.ref === 'P2');
  const p1 = plan.placements.find((p) => p.ref === 'P1');
  const cap = plan.placements.find((p) => p.ref === 'C1');
  assert.ok(cap, 'C1 必须落位');
  const chanX0 = p2.box.x1, chanX1 = p1.box.x0;
  assert.ok(cap.box.x0 >= chanX0 - 0.5, `C1 左边界 ${cap.box.x0.toFixed(1)} 越出通道 ${chanX0.toFixed(1)}`);
  assert.ok(cap.box.x1 <= chanX1 + 0.5, `C1 右边界 ${cap.box.x1.toFixed(1)} 越出通道 ${chanX1.toFixed(1)}`);
});

test('排针外侧的机械固定孔保持锁定位置，不被通道约束挪走', () => {
  const { circuit, data } = fixture({ capAt: [400, 0] });
  const plan = planLayout(data, circuit);
  const j3 = plan.placements.find((p) => p.ref === 'J3');
  assert.equal(Math.round(j3.x), 60, 'J3 应保持锁定位置');
  assert.equal(Math.round(j3.y), 60, 'J3 应保持锁定位置');
  assert.equal(j3.locked, true);
});
test('非锁定项目位置作为软目标参与布局，仍受通道和碰撞约束',()=>{
 const {circuit,data}=fixture();circuit.pcb.positions.C1=[1520,2000];
 const plan=planLayout(data,circuit),cap=plan.placements.find(p=>p.ref==='C1');
 assert.equal(cap.x,1520);assert.equal(cap.y,2000);assert.equal(cap.locked,false);assert.equal(cap.reason,'project-preference');
 circuit.pcb.positions.C1=[-200,2000];const corrected=planLayout(data,circuit).placements.find(p=>p.ref==='C1');
 assert.ok(corrected.box.x0>=plan.placements.find(p=>p.ref==='P2').box.x1+20);assert.equal(corrected.locked,false);
});

test('通用板型未显式开启通道时不自动施加双排针限制',()=>{
 const {circuit,data}=fixture();delete circuit.pcb.headerChannel;
 const plan=planLayout(data,circuit);assert.equal(plan.placementIntent.headerChannel,null);
 assert.equal(verifyPlacementIntent(predictPlacementGeometry(data,plan.positions),circuit).configured,false);
});

test('实际读回必须阻止功能件部分越过通道，含已有铜的工程',()=>{
 const {circuit,data}=fixture(),plan=planLayout(data,circuit),predicted=predictPlacementGeometry(data,plan.positions);
 assert.equal(verifyPlacementIntent(predicted,circuit).ok,true);
 const altered={...plan.positions,C1:{...plan.positions.C1,x:190}};
 const moved=predictPlacementGeometry(data,altered);moved.lines=[{net:'SIG'}];
 const proof=verifyPlacementIntent(moved,circuit);assert.equal(proof.ok,false);assert.ok(proof.violations.some(v=>v.rule==='HEADER_CHANNEL'&&v.component==='C1'));
});

test('显式通道同样支持上下两条水平排针',()=>{
 const {circuit,data}=fixture();
 for(const r of data.docs[0].recs){const b=r.body;[b.x,b.y]=[b.y,b.x];}
 for(const p of data.pads){[p.x,p.y]=[p.y,p.x];[p.hw,p.hh]=[p.hh,p.hw];}
 for(const p of Object.values(circuit.pcb.positions))[p[0],p[1]]=[p[1],p[0]];
 const plan=planLayout(data,circuit),native=predictPlacementGeometry(data,plan.positions);assert.equal(plan.placementIntent.headerChannel.axis,'y');assert.equal(verifyPlacementIntent(native,circuit).ok,true);
});
