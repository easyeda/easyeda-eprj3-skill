import test from 'node:test';
import assert from 'node:assert/strict';
import { planLayout, predictPlacementGeometry, verifyLayout } from '../../workflow/lib/layout-only.mjs';
import { projectPlan } from '../../workflow/lib/project-plan.mjs';
import { verifyProjectConstraints } from '../../workflow/lib/project-constraints.mjs';

const hit = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
const inflate = (b, d) => ({ x0: b.x0 - d, x1: b.x1 + d, y0: b.y0 - d, y1: b.y1 + d });

// 构造一个 LQFP 风格主控：四边各 4 个贴片焊盘，中心间距 40mil
function fixture({ pinsPerSide = 4, pitch = 40 } = {}) {
  const pads = [];
  const half = ((pinsPerSide - 1) / 2) * pitch;
  let n = 1;
  for (let i = 0; i < pinsPerSide; i++) {
    const t = -half + i * pitch;
    pads.push({ ref: 'U1', k: `U1:${n++}`, num: String(n - 1), x: t, y: half, hw: 8, hh: 18, ang: 0, layer: 1, through: false });
    pads.push({ ref: 'U1', k: `U1:${n++}`, num: String(n - 1), x: t, y: -half, hw: 8, hh: 18, ang: 0, layer: 1, through: false });
    pads.push({ ref: 'U1', k: `U1:${n++}`, num: String(n - 1), x: half, y: t, hw: 18, hh: 8, ang: 0, layer: 1, through: false });
    pads.push({ ref: 'U1', k: `U1:${n++}`, num: String(n - 1), x: -half, y: t, hw: 18, hh: 8, ang: 0, layer: 1, through: false });
  }
  // 去耦电容，挂在 U1.1 上
  pads.push({ ref: 'C1', k: 'C1:1', num: '1', x: 0, y: 0, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  pads.push({ ref: 'C1', k: 'C1:2', num: '2', x: 80, y: 0, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  // 锚点排针
  for (const ref of ['P1', 'P2']) {
    for (let i = 0; i < 10; i++) {
      pads.push({ ref, k: `${ref}:${i + 1}`, num: String(i + 1), x: i * 40, y: 0, hw: 15, hh: 15, ang: 0, layer: 12, through: true });
    }
  }
  const components = [
    { ref: 'U1', part: 'mcu', x: 0, y: 0 },
    { ref: 'C1', part: 'cap', x: 10, y: 0 },
    { ref: 'P1', part: 'hdr', x: 0, y: 0 },
    { ref: 'P2', part: 'hdr', x: 0, y: 0 },
  ];
  const circuit = {
    components,
    nets: [{ name: 'VDD', pins: ['U1.1', 'C1.1'] }],
    pcb: {
      outline: [0, 0, 'L', 900, 0, 900, 900, 0, 900, 0, 0],
      layers: 4,
      positions: { P1: [60, 60], P2: [60, 840] },
      lockedRefs: ['P1', 'P2'],
      connectors: [],
      componentGapMil: 20,
      placementGridMil: 40,
    },
  };
  const data = {
    pads, lines: [], vias: [], pours: [],
    docs: [{ docType: 'PCB', recs: components.map((c) => ({ type: 'COMPONENT', body: { x: 0, y: 0, angle: 0, attrs: { Designator: c.ref } } })) }],
  };
  return { circuit, data };
}

test('显式整圈硬禁区约束所有器件，实际出口预留同时保留', () => {
  const { circuit, data } = fixture();
  circuit.pcb.escapeBandHardMil=160;
  const plan = planLayout(data, circuit);
  const core = plan.placements.find((p) => p.ref === 'U1');
  const cap = plan.placements.find((p) => p.ref === 'C1');
  assert.ok(core && cap, '主控与电容都必须落位');
  // 硬禁区按 4 倍引脚间距（40*4=160），电容不得进入
  assert.equal(hit(cap.box, inflate(core.box, 150)), false, '去耦电容进入了主控逃逸带');
});

test('非去耦器件必须避开更宽的逃逸带', () => {
  const { circuit, data } = fixture();
  circuit.pcb.escapeBandHardMil=100;
  circuit.pcb.escapeBandMil=180;
  data.pads.push({ ref: 'R1', k: 'R1:1', num: '1', x: 0, y: 0, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  data.pads.push({ ref: 'R1', k: 'R1:2', num: '2', x: 80, y: 0, hw: 20, hh: 25, ang: 0, layer: 1, through: false });
  circuit.components.push({ ref: 'R1', part: 'res', x: 5, y: 0 });
  circuit.nets.push({ name: 'VDD', pins: ['U1.2', 'R1.1'] });
  data.docs[0].recs.push({ type: 'COMPONENT', body: { x: 0, y: 0, angle: 0, attrs: { Designator: 'R1' } } });
  const plan = planLayout(data, circuit);
  const core = plan.placements.find((p) => p.ref === 'U1');
  const r = plan.placements.find((p) => p.ref === 'R1');
  assert.ok(core && r, '主控与电阻都必须落位');
  assert.equal(hit(r.box, inflate(core.box, 170)), false, '非去耦器件进入了逃逸带');
});

test('逃逸带可通过 pcb.escapeBandMil / escapeBandHardMil 覆盖', () => {
  const { circuit, data } = fixture();
  circuit.pcb.escapeBandHardMil = 60;
  const plan = planLayout(data, circuit);
  const core = plan.placements.find((p) => p.ref === 'U1');
  const cap = plan.placements.find((p) => p.ref === 'C1');
  // 放宽到 60 后，允许电容比默认更靠近
  assert.equal(hit(cap.box, inflate(core.box, 55)), false, '覆盖值未生效');
  assert.equal(hit(cap.box, inflate(core.box, 150)), true, '60mil 不能仍被默认 160mil 下限覆盖');
  assert.equal(plan.escapeBands.hardMil,60);
});

test('默认按实际铜形预留出口，不把样板的100mil整圈空白固化为全部工程要求',()=>{
  const {circuit,data}=fixture(),plan=planLayout(data,circuit);
  assert.equal(plan.escapeBands.configured,false);
  assert.equal(plan.routingReservations.enabled,true);
});

test('锁定主控也执行逃逸带，读回验证能抓到无碰撞的带内器件',()=>{
  const {circuit,data}=fixture();
  circuit.pcb.escapeBandHardMil=100;
  circuit.pcb.positions.U1=[440,440];circuit.pcb.lockedRefs.push('U1');
  const plan=planLayout(data,circuit),core=plan.placements.find(p=>p.ref==='U1'),cap=plan.placements.find(p=>p.ref==='C1');
  assert.equal(hit(cap.box,inflate(core.box,100)),false);
  assert.equal(verifyLayout(predictPlacementGeometry(data,plan.positions),circuit).ok,true);
  const altered={...plan.positions,C1:{...plan.positions.C1,x:core.box.x1+60,y:core.y}};
  const check=verifyLayout(predictPlacementGeometry(data,altered),circuit);
  assert.deepEqual(check.overlaps,[]);
  assert.equal(check.ok,false);
  assert.ok(check.escapeBandViolations.some(v=>v.core==='U1'&&v.component==='C1'));
  const routed={...predictPlacementGeometry(data,altered),outline:circuit.pcb.outline,lines:[{net:'VDD',layer:1,w:20,x1:10,y1:10,x2:20,y2:10}]};
  const final=verifyProjectConstraints(routed,circuit);
  assert.equal(final.checks.find(c=>c.rule==='ESCAPE_BANDS').status,'FAIL','有铜箔/冷开阶段也须检查占位禁区');
});

test('多颗密集芯片均参与额外禁区，不因先后顺序漏掉第二颗',()=>{
  const {circuit,data}=fixture();
  circuit.pcb.outline=[0,0,'L',1600,0,1600,1600,0,1600,0,0];
  circuit.pcb.positions.P2=[60,1540];circuit.pcb.escapeBandHardMil=100;
  circuit.components.push({ref:'U2',part:'second-control'});
  data.pads.push(...data.pads.filter(p=>p.ref==='U1').map(p=>({...p,ref:'U2',k:p.k.replace('U1','U2')})));
  data.docs[0].recs.push({type:'COMPONENT',body:{x:0,y:0,angle:0,attrs:{Designator:'U2'}}});
  const plan=planLayout(data,circuit);
  assert.deepEqual(plan.escapeBands.cores.sort(),['U1','U2']);
  assert.equal(verifyLayout(predictPlacementGeometry(data,plan.positions),circuit).ok,true);
});

test('底层贴片不因顶层整圈禁区被强制外移，真实通孔预留仍单独执行',()=>{
  const {circuit,data}=fixture();circuit.pcb.escapeBandHardMil=160;
  data.docs[0].recs.find(r=>r.body.attrs.Designator==='C1').body.layerId=2;
  data.pads.filter(p=>p.ref==='C1').forEach(p=>p.layer=2);
  const plan=planLayout(data,circuit),core=plan.placements.find(p=>p.ref==='U1'),cap=plan.placements.find(p=>p.ref==='C1');
  assert.equal(hit(cap.box,inflate(core.box,160)),true);
  assert.equal(verifyLayout(predictPlacementGeometry(data,plan.positions),circuit).ok,true);
});

test('同名C器件需真实电源/地拓扑才视作去耦；未知和非法覆盖不静默回退',()=>{
  const {circuit,data}=fixture();circuit.pcb.escapeBandHardMil=60;circuit.pcb.escapeBandMil=200;
  circuit.nets.push({name:'GND',pins:['U1.2','C1.2']});
  const plan=planLayout(data,circuit),core=plan.placements.find(p=>p.ref==='U1'),cap=plan.placements.find(p=>p.ref==='C1');
  assert.equal(hit(cap.box,inflate(core.box,200)),true);
  circuit.nets[0].name='SENSOR';
  const signal=planLayout(data,circuit),c=signal.placements.find(p=>p.ref==='C1'),u=signal.placements.find(p=>p.ref==='U1');
  assert.equal(hit(c.box,inflate(u.box,200)),false);
  for(const pcb of [{escapeBandHardMil:-1},{escapeBandHardMil:'60'},{escapeBandHardMil:100,escapeBandMil:60}]){
    const invalid={...circuit,pcb:{...circuit.pcb,...pcb}};
    assert.equal(projectPlan(invalid).ok,false);
    assert.throws(()=>planLayout(data,invalid),/escapeBand/);
  }
});
