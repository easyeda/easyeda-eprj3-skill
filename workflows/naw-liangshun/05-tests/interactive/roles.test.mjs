/**
 * roles.test.mjs —— 器件角色与服务归属识别（UR-17）
 *
 * 需求原文约束：
 *   「去耦电容不能仅凭 C 位号识别；连接器不能仅凭引脚多就被当作主控」
 *   「归属不明确时返回不确定性和需补充的依据」
 *
 * 所以这些用例的主线是：**同一位号在不同网络关系下必须得到不同结论**，
 * 以及**判不出来时必须说 UNKNOWN 而不是猜一个。**
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyComponent, classifyBoard, netIndexFromBoard, netProfile, refHint, servedByOf,
} from '../../02-pcb-generator/assets/runtime/interactive/roles.mjs';

const pad = (padNumber, net, x = 0, y = 0) => ({ padNumber: String(padNumber), net, x, y, hw: 5, hh: 5, padAngle: 0 });

/** 一块最小板：主控 U1 带电源/地/信号，周边是电容、电阻、晶振、连接器。 */
function board() {
  const u1 = [];
  u1.push(pad(1, '3V3', 0, 0), pad(2, 'GND', 0, 20));
  for (let i = 3; i <= 16; i++) u1.push(pad(i, 'SIG' + i, 0, i * 10));
  return {
    components: [
      { componentId: 'u1', ref: 'U1', x: 1000, y: 1000, pads: u1 },
      /* 真正的去耦电容：一端 3V3、一端 GND */
      { componentId: 'c1', ref: 'C1', x: 900, y: 900, pads: [pad(1, '3V3', 900, 900), pad(2, 'GND', 900, 920)] },
      /* 上拉电阻：一端信号、一端 GND —— 同为两脚接地件，但不是去耦 */
      { componentId: 'r1', ref: 'R1', x: 800, y: 800, pads: [pad(1, 'SIG3', 800, 800), pad(2, 'GND', 800, 820)] },
      /* 晶振：两端挂时钟网络 */
      { componentId: 'x1', ref: 'X1', x: 1200, y: 1000, pads: [pad(1, 'RCC_OSC_IN', 1200, 1000), pad(2, 'RCC_OSC_OUT', 1220, 1000)] },
      /* 连接器：引脚少但属于接口类 */
      { componentId: 'j1', ref: 'J1', x: 200, y: 200, pads: [pad(1, 'VIN', 200, 200), pad(2, 'GND', 200, 220)] },
    ],
    outline: { bbox: { x0: 0, y0: 0, x1: 2000, y1: 2000 } },
  };
}

const withIndex = (b) => {
  const idx = netIndexFromBoard(b);
  return (ref) => {
    const c = b.components.find((x) => x.ref === ref);
    return classifyComponent(ref, c.pads, { netIndex: idx });
  };
};

test('电源去耦服务归属排除大排针，并按实际电源脚数而不是总脚数排序', () => {
  const b = board();
  b.components.push({ref:'P2',pads:Array.from({length:60},(_,i)=>pad(i+1,i===0?'3V3':'HEADER'+i))});
  b.components.push({ref:'U2',pads:[pad(1,'3V3'),pad(2,'3V3'),pad(3,'GND')]});
  const c=withIndex(b)('C1');
  assert.equal(c.servedBy.ref,'U2');
  assert.ok(c.basis.some(x=>x.includes('引脚数 2')&&x.includes('总焊盘数 3')));
  b.components=b.components.filter(x=>!['U1','U2'].includes(x.ref));
  assert.equal(withIndex(b)('C1').servedBy,null,'只有排针时不得伪造服务 IC');
});

test('工程声明的自定义连接器即使位号为U5也不得成为电容服务对象', () => {
  const b=board();
  b.components.push({ref:'U5',pads:[pad(1,'3V3'),pad(2,'3V3'),pad(3,'GND'),pad(4,'DATA')]});
  const r=classifyBoard(b,{pcb:{connectors:[{ref:'U5'}]}});
  assert.equal(r.byRef.get('U5').role,'connector');
  assert.equal(r.byRef.get('C1').servedBy.ref,'U1');
});

test('去耦件由「一端接地 + 一端接电源轨且该轨连到多脚器件」判定，不靠 C 位号', () => {
  const b = board();
  const classify = withIndex(b);

  const c1 = classify('C1');
  assert.equal(c1.role, 'decoupling');
  assert.equal(c1.confidence, 'HIGH');
  assert.ok(c1.servedBy, '去耦件必须给出被服务对象');
  assert.equal(c1.servedBy.ref, 'U1');
  assert.equal(c1.servedBy.rail, '3V3');
  /* 依据必须可读：模型能看出为什么判成去耦 */
  assert.ok(c1.basis.some((s) => s.includes('GND') && s.includes('3V3')), '依据要写明接地与电源轨');
  assert.ok(c1.basis.some((s) => s.includes('U1')), '依据要写明服务对象');
});

test('同为两脚接地件的上拉电阻不能因位号相近被误判成去耦', () => {
  const r1 = withIndex(board())('R1');
  assert.notEqual(r1.role, 'decoupling', 'R1 接的是信号网而不是电源轨，不能算去耦');
  assert.equal(r1.servedBy, null);
  /* 上拉/下拉电阻不是未知件，应能按网络关系归到最接近的角色 */
  assert.notEqual(r1.role, 'UNKNOWN');
});

test('位号是弱证据：把 C 位号换成 R，只要网络关系仍是旁路结构就仍判去耦', () => {
  const b = board();
  /* 复制 C1 的焊盘结构，但改成 R 位号 —— 若实现依赖位号就会漏判 */
  b.components.push({
    componentId: 'r99', ref: 'R99', x: 950, y: 950,
    pads: [pad(1, '3V3', 950, 950), pad(2, 'GND', 950, 970)],
  });
  const r99 = withIndex(b)('R99');
  assert.equal(r99.role, 'decoupling', '网络关系优先于位号（UR-17 明文）');
  assert.equal(r99.servedBy.ref, 'U1');
});

test('晶振按时钟网络识别，且与去耦件区分开', () => {
  const x1 = withIndex(board())('X1');
  assert.equal(x1.role, 'crystal');
  assert.ok(x1.basis.some((s) => s.includes('OSC')), '依据要指出时钟网络');
});

test('时钟负载电容不能被当成晶体：一脚时钟一脚地归为电容，并服务晶体本体', () => {
  /* 真实 F407 网表里 C8/C10 正是这个结构，早期实现把它们误判成 crystal。
     这里把它固化成回归：晶体本体两脚都在时钟网上，负载电容是一脚时钟一脚地。 */
  const b = board();
  b.components.push({
    componentId: 'c8', ref: 'C8', x: 1180, y: 1000,
    pads: [pad(1, 'RCC_OSC_IN', 1180, 1000), pad(2, 'GND', 1180, 1020)],
  });
  b.components.push({
    componentId: 'c10', ref: 'C10', x: 1240, y: 1000,
    pads: [pad(1, 'RCC_OSC_OUT', 1240, 1000), pad(2, 'GND', 1240, 1020)],
  });
  const classify = withIndex(b);
  const c8 = classify('C8');
  assert.equal(c8.role, 'capacitor', '一脚时钟一脚地的两脚件是负载电容，不是晶体');
  assert.equal(c8.servedBy.ref, 'X1', '负载电容要服务晶体本体（UR-17：负载电容贴晶振两侧）');
  assert.ok(c8.basis.some((s) => s.includes('不是晶体本体')), '依据要写明为什么不是晶体');
  /* 同一块板上真正的晶体仍必须是 crystal */
  const x1 = classify('X1');
  assert.equal(x1.role, 'crystal');
  /* 两脚都在时钟网上的才是本体 */
  assert.equal(x1.profile.clockPadCount, 2);
  assert.equal(classify('C10').role, 'capacitor');
});
test('晶体未联网机械盘保留几何与物理盘计数，但不切断负载电容服务关系',()=>{
  const b={components:[{ref:'timing_A',componentId:'clock',pads:[pad('1','OSC_A'),pad('2','OSC_B'),pad('support','')]},
    {ref:'load_A',componentId:'load',pads:[pad('1','OSC_A'),pad('2','RETURN_A')]}]};
  const c={pcb:{netRoles:{OSC_A:'clock',OSC_B:'clock',RETURN_A:'ground'}}},before=JSON.stringify(b),r=classifyBoard(b,c);
  assert.equal(JSON.stringify(b),before);assert.equal(r.byRef.get('timing_A').role,'crystal');
  assert.equal(r.byRef.get('timing_A').profile.padCount,3);assert.equal(r.byRef.get('timing_A').profile.connectedPadCount,2);
  assert.equal(r.byRef.get('load_A').servedBy.ref,'timing_A');
  b.components[0].pads[2].net='RETURN_A';assert.equal(classifyBoard(b,c).byRef.get('load_A').servedBy,null,'新增真实连接不能当成未联网机械盘忽略');
});

test('多脚器件按真实焊盘数判为 ic，连接器不会因引脚多被当成主控', () => {
  const b = board();
  const classify = withIndex(b);
  const u1 = classify('U1');
  assert.equal(u1.role, 'ic');
  assert.equal(u1.confidence, 'HIGH');
  const j1 = classify('J1');
  assert.equal(j1.role, 'connector');
  assert.ok(j1.basis.some((s) => s.includes('不作为主控证据')), '要明确记录引脚数不是主控证据');
});

test('无网络无焊盘时明确返回 UNKNOWN 与原因，不猜角色', () => {
  const empty = classifyComponent('Q7', [], { netIndex: new Map() });
  assert.equal(empty.role, 'UNKNOWN');
  assert.equal(empty.confidence, 'UNKNOWN');
  assert.ok(empty.unknownReason, '必须说明为什么判不出来');
  const blank = classifyComponent('Z9', [pad(1, '', 0, 0)], { netIndex: new Map() });
  assert.equal(blank.role, 'UNKNOWN');
});

test('classifyBoard 汇总角色计数与未知清单，服务归属可查', () => {
  const b = board();
  const roles = classifyBoard(b);
  assert.equal(roles.ok, true);
  assert.equal(roles.byRef.get('C1').role, 'decoupling');
  assert.ok(roles.counts.ic >= 1);
  assert.ok(Array.isArray(roles.unknown));
  assert.deepEqual(servedByOf(roles, 'C1'), { ref: 'U1', rail: '3V3', reason: '共享电源轨且本器件另一端接地' });
  assert.equal(servedByOf(roles, 'U1'), null);
  /* 自我描述边界：不宣称电气性能 */
  assert.match(roles.scope, /不证明/);
});

test('netProfile 区分地/电源/时钟/信号四类网络', () => {
  const p = netProfile('X', [pad(1, 'GND'), pad(2, '3V3'), pad(3, 'RCC_OSC_IN'), pad(4, 'DATA')]);
  assert.deepEqual(p.grounds, ['GND']);
  assert.deepEqual(p.rails, ['3V3']);
  assert.deepEqual(p.clocks, ['RCC_OSC_IN']);
  assert.deepEqual(p.signals, ['DATA']);
  assert.equal(p.hasGround && p.hasRail && p.hasClock, true);
});

test('refHint 只给位号线索，不承担判定', () => {
  assert.equal(refHint('C12').hint, 'capacitor');
  assert.equal(refHint('LED3').hint, 'led');
  assert.equal(refHint('U2').hint, 'ic');
  assert.equal(refHint('X2').hint, 'crystal');
  assert.equal(refHint('ZZ').hint, null);
});
