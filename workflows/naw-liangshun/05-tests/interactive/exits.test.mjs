/**
 * exits.test.mjs —— 引脚出口能力与候选软硬分列（UR-19 / UR-08）
 *
 * 需求原文约束：
 *   「放得下不等于布得通。关键布局候选可进行有预算的局部试布，
 *     报告通道和出口是否真实可用。」
 *   「软评分与硬禁区分开」
 *   「应返回分数构成和关键冲突。例如'距离较短但阻挡四个出口'，
 *     不能只返回一个无法解释的总分。」
 *
 * 因此这里验证三件事：
 *   ① 出口遮挡能被数出来，并指出是谁挡的；
 *   ② 同网焊盘不算阻挡（它本来就是可以接的目标）；
 *   ③ 候选结果里硬约束与软目标分列，且带可读的取舍说明。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  centerOf, exitDirection, evaluateExits, probeExit, probeReachability,
} from '../../02-pcb-generator/assets/runtime/interactive/exits.mjs';
import { placementCandidates, DEFAULT_WEIGHTS } from '../../02-pcb-generator/assets/runtime/interactive/candidates.mjs';

const pad = (padNumber, net, x, y, hw = 6, hh = 6) => ({ padNumber: String(padNumber), net, x, y, hw, hh, padAngle: 0,layerId:1 });

/** 一个四引脚器件，中心在 (0,0)，四个引脚朝四个方向。 */
const quad = (ref, cx, cy) => ({
  componentId: 'id-' + ref, ref, x: cx, y: cy,
  pads: [
    pad(1, 'N' + ref, cx, cy + 40),
    pad(2, 'E' + ref, cx + 40, cy),
    pad(3, 'W' + ref, cx - 40, cy),
    pad(4, 'S' + ref, cx, cy - 40),
  ],
});

test('器件中心由焊盘外框给出，缺几何时回退原点并标注来源', () => {
  const c = centerOf([pad(1, 'A', 10, 10), pad(2, 'B', 30, 30)]);
  assert.equal(c.x, 20);
  assert.equal(c.y, 20);
  assert.equal(c.source, 'pad-bbox');
  const fallback = centerOf([], { x: 7, y: 9 });
  assert.equal(fallback.source, 'origin');
  assert.equal(centerOf([], {}), null, '既无焊盘又无原点时必须返回 null，不伪造中心');
});

test('外法线由中心指向引脚；位于中心的引脚不硬猜方向', () => {
  const c = { x: 0, y: 0 };
  const east = exitDirection(pad(1, 'A', 10, 0), c);
  assert.equal(Math.round(east.dx), 1);
  assert.equal(Math.round(east.dy), 0);
  assert.equal(exitDirection(pad(1, 'A', 0, 0), c), null);
});

test('出口被异网焊盘挡住时能定位到具体器件与距离', () => {
  const target = quad('A', 0, 0);
  /* 在 A 的东侧放一个器件，正好挡住 pad2 的出口 */
  const blocker = quad('B', 60, 0);
  const board = { components: [target, blocker] };
  const ex = evaluateExits(board, target, { x: 0, y: 0 }, { lengthMil: 120 });
  assert.equal(ex.ok, true);
  assert.ok(ex.total >= 1, '有网络的引脚都应参与评估');
  assert.ok(ex.blocked >= 1, '东侧引脚必须被判为被遮挡');
  assert.ok(ex.blockers.some((b) => b.ref === 'B'), '要指出是哪个器件挡的');
  assert.ok(ex.clearRatio !== null && ex.clearRatio < 1);
  /* 出口不足是软指标，不是硬违规 */
  assert.match(ex.scope, /不证明可布通/);
});

test('同网焊盘不算阻挡：它就是本引脚要接的目标', () => {
  const target = quad('A', 0, 0);
  /* 东侧放一个与 pad2 同网的焊盘 => 不应算作遮挡 */
  const sameNet = { componentId: 'id-B', ref: 'B', x: 60, y: 0, pads: [pad(1, 'EA', 60, 0)] };
  const board = { components: [target, sameNet] };
  const ex = evaluateExits(board, target, { x: 0, y: 0 }, { lengthMil: 120 });
  assert.equal(ex.blocked, 0, '同网铜是可接目标，不算阻挡');
  assert.equal(ex.clearRatio, 1);
});
test('same-net terminal does not exempt its native package envelope from launch checks',()=>{
  const target=quad('A',0,0),other={componentId:'id-B',ref:'B',x:100,y:0,layerId:1,nativeEnvelope:{x0:70,x1:130,y0:-15,y1:15},pads:[pad(1,'EA',90,0)]};
  const ex=evaluateExits({components:[target,other]},target);assert.ok(ex.blockers.some(b=>b.ref==='B'));
});

test('无网络的焊盘不参与出口评估，避免把机械脚算成布线约束', () => {
  const target = { componentId: 'id-M', ref: 'M', x: 0, y: 0, pads: [pad(1, '', 0, 40), pad(2, '', 40, 0)] };
  const ex = evaluateExits({ components: [target] }, target, { x: 0, y: 0 });
  assert.equal(ex.total, 0, '没有网络的引脚不评估');
  assert.equal(ex.clearRatio, null);
});

test('probeExit 探测距离有界，且报告探测了多远', () => {
  const target = quad('A', 0, 0);
  const blocker = quad('B', 200, 0);
  const board = { components: [target, blocker] };
  /* 东侧引脚方向 (1,0)，只探 50mil 时远处器件不该被算成阻挡 */
  const near = probeExit(board, target, pad(2, 'EA', 40, 0), { dx: 1, dy: 0 }, { lengthMil: 50 });
  assert.equal(near.clear, true, '50mil 内无遮挡');
  assert.equal(near.probedMil, 50);
  const far = probeExit(board, target, pad(2, 'EA', 40, 0), { dx: 1, dy: 0 }, { lengthMil: 300 });
  assert.equal(far.clear, false, '放远探测就能看到 200mil 外的器件');
});

test('两脚件默认八向候选，任意角度由真实焊盘旋转参与统一检查', () => {
  const u1={componentId:'u1',ref:'U1',x:0,y:0,pads:[pad(1,'3V3',0,0),pad(2,'GND',0,20)]};
  const c1={componentId:'c1',ref:'C1',x:120,y:100,rotationDeg:0,padAngle:0,pads:[
    pad(1,'3V3',110,100,4,6),pad(2,'GND',130,100,4,6),
  ]};
  const board={components:[u1,c1],outline:{bbox:{x0:-500,y0:-500,x1:500,y1:500}}};
  const rules={source:'test',gndByPour:false,clearanceMil:6,edgeClearanceMil:20,componentGapMil:10,signalWidthMil:8,copperLayers:[1,2],groundNets:['GND'],powerNets:['3V3'],lockedRefs:[]};
  const automatic=placementCandidates(board,c1,rules,{count:10,gridMil:20,rings:3});
  const automaticAngles=new Set(automatic.candidates.map(c=>((c.rotationDeg%360)+360)%360));
  assert.ok([...automaticAngles].every(a=>[0,45,90,135,180,225,270,315].includes(a)),'默认候选必须来自八向集合');
  const diagonal=placementCandidates(board,c1,rules,{count:10,gridMil:20,rings:3,orientations:[37.5]});
  assert.ok(diagonal.ok);
  assert.ok(diagonal.candidates.length>0);
  for(const c of diagonal.candidates){
    assert.equal(c.rotationDeg,37.5);
    const expected=c1.pads.map(p=>{
      const a=37.5*Math.PI/180,dx=p.x-c1.x,dy=p.y-c1.y;
      return [c.x+dx*Math.cos(a)-dy*Math.sin(a),c.y+dx*Math.sin(a)+dy*Math.cos(a)];
    });
    const moved=placementCandidates(board,{...c1,pads:c1.pads.map((p,i)=>({...p,x:expected[i][0],y:expected[i][1]}))},rules,{count:1,gridMil:20,rings:1,orientations:[37.5]});
    assert.equal(moved.ok,true);
  }
});
test('角度差必须取绝对值：45度不能冒充90度的当前位置', async () => {
  const {sameComponentAngle}=await import('../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs');
  assert.equal(sameComponentAngle(90,90),true);
  assert.equal(sameComponentAngle(45,90),false,'45° must not claim 90° current');
  assert.equal(sameComponentAngle(450,90),true,'full turns are equivalent');
  assert.equal(sameComponentAngle(-270,90),true,'negative equivalent angles are current');
  assert.equal(sameComponentAngle(89.99,90),true,'tolerance is still allowed');
});
test('候选连接距离只按候选焊盘世界坐标计算，不重复平移', async () => {
  const {moveApiPads}=await import('../../02-pcb-generator/assets/runtime/workflow/lib/placement-geometry.mjs');
  const target={componentId:'r',ref:'R1',x:100,y:100,rotationDeg:0,pads:[
    {padNumber:'1',net:'S',x:80,y:100,w:8,h:10,hw:4,hh:5,layerId:1},
    {padNumber:'2',net:'GND',x:120,y:100,w:8,h:10,hw:4,hh:5,layerId:1},
  ]};
  const partner={componentId:'p',ref:'P1',x:180,y:100,pads:[
    {padNumber:'1',net:'S',x:180,y:100,w:8,h:10,hw:4,hh:5,layerId:1},
  ]};
  const board={components:[target,partner],outline:{bbox:{x0:-1000,y0:-1000,x1:1000,y1:1000}}};
  const rules={source:'test',gndByPour:false,clearanceMil:6,edgeClearanceMil:20,componentGapMil:10,signalWidthMil:8,copperLayers:[1,2],groundNets:['GND'],powerNets:['3V3'],lockedRefs:[]};
  const r=placementCandidates(board,target,rules,{count:10,gridMil:10,rings:2,orientations:[0]});
  assert.ok(r.ok);
  for(const c of r.candidates){
    const moved=moveApiPads(target,{x:c.x,y:c.y,rotationDeg:c.rotationDeg}).filter(p=>p.net==='S');
    const expected=Math.min(...moved.map(p=>Math.hypot(p.x-partner.pads[0].x,p.y-partner.pads[0].y)));
    assert.ok(Math.abs(c.soft.perNetNearestMil.S-expected)<0.02,'candidate distance must equal actual world-pad distance');
  }
});
test('要求可达性时，零开放形态候选不生成执行命令', () => {
  const target={componentId:'r',ref:'R1',x:100,y:100,rotationDeg:0,pads:[
    {padNumber:'1',net:'S',x:80,y:100,w:8,h:10,hw:4,hh:5,layerId:1},
    {padNumber:'2',net:'GND',x:120,y:100,w:8,h:10,hw:4,hh:5,layerId:1},
  ]};
  const blocker={componentId:'b',ref:'B1',x:100,y:100,pads:[
    {padNumber:'1',net:'S',x:100,y:100,w:20,h:20,hw:10,hh:10,layerId:1},
  ]};
  const board={components:[target,blocker],outline:{bbox:{x0:-500,y0:-500,x1:500,y1:500}}};
  const rules={source:'test',gndByPour:false,clearanceMil:6,edgeClearanceMil:20,componentGapMil:10,signalWidthMil:8,copperLayers:[1,2],groundNets:['GND'],powerNets:['3V3'],lockedRefs:[]};
  const r=placementCandidates(board,target,rules,{count:2,gridMil:20,rings:1,orientations:[0],probeTop:2});
  for(const c of r.candidates){
    if(c.reachability&&c.reachability.ratio===0){
      assert.equal(c.reachabilityGate?.ok ?? false,false,'zero reachability must block action');
    }
  }
});
test('缺少统一路径生成器与规则时，可达性必须保留未验证', () => {
  const target = quad('A', 0, 0);
  /* 同网伙伴：东向引脚的目标放在更东侧，中间无阻挡 */
  const partner = { componentId: 'id-P', ref: 'P', x: 150, y: 0, pads: [pad(1, 'EA', 150, 0)] };
  const board = { components: [target, partner] };
  const r = probeReachability(board, target, { x: 0, y: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.complete,false);
  assert.equal(r.status,'NOT_VERIFIED');
  assert.match(r.scope, /不是布线器/);
  assert.ok(r.perNet.every((n) => 'firstOpen' in n), '每个网要说明有没有一条开放的形态');
});

test('placementCandidates 分列硬约束与软目标，并给出可读取舍说明', () => {
  /* 目标电容：一端 3V3、一端 GND，服务对象是 U1 */
  const u1pads = [pad(1, '3V3', 0, 0), pad(2, 'GND', 0, 20)];
  for (let i = 3; i <= 16; i++) u1pads.push(pad(i, 'S' + i, 0, i * 20));
  const u1 = { componentId: 'u1', ref: 'U1', x: 0, y: 0, pads: u1pads };
  const c1 = { componentId: 'c1', ref: 'C1', x: 200, y: 200, pads: [pad(1, '3V3', 200, 200), pad(2, 'GND', 200, 220)] };
  const board = {
    components: [u1, c1],
    outline: { bbox: { x0: -500, y0: -500, x1: 500, y1: 500 } },
  };
  const rules = {
    source: 'test', gndByPour: false, clearanceMil: 6, edgeClearanceMil: 20,
    componentGapMil: 10, signalWidthMil: 8, copperLayers: [1, 2],
    groundNets: ['GND'], powerNets: ['3V3'], lockedRefs: [],
  };
  const r = placementCandidates(board, c1, rules, { count: 3, gridMil: 50, rings: 2 });
  assert.equal(r.ok, true);
  /* 角色识别进入了候选结果，模型可以看到"这是给谁做的去耦" */
  assert.equal(r.target.role, 'decoupling');
  assert.equal(r.target.servedBy.ref, 'U1');
  assert.match(r.seed.basis, /U1/, '种子依据要说明锚到了被服务器件');
  /* 权重必须声明为未调校，禁止伪装成验证过的门槛 */
  assert.deepEqual(r.weights, DEFAULT_WEIGHTS);
  assert.match(r.weightNote, /未经工程基准调校/);

  const c = r.candidates[0];
  assert.equal(c.hardStatus, 'PASS');
  assert.ok(Array.isArray(c.hardChecks), '硬约束检查要单独列出');
  assert.ok(c.soft && Number.isFinite(c.soft.connectionDistanceMil), '软目标要分项可读');
  assert.ok('exitClearRatio' in c.soft, '出口比例要进入软目标');
  assert.ok(Array.isArray(c.notes) && c.notes.length > 0, '必须给出取舍说明，不能只有总分');
  assert.ok(c.notes.some((n) => /出口|连接距离/.test(n)), '取舍说明要点出出口与距离');
});

test('候选请求 probeTop 时附带可达性结果，为 0 时不做探针', () => {
  const u1pads = [pad(1, '3V3', 0, 0), pad(2, 'GND', 0, 20)];
  for (let i = 3; i <= 16; i++) u1pads.push(pad(i, 'S' + i, 0, i * 20));
  const u1 = { componentId: 'u1', ref: 'U1', x: 0, y: 0, pads: u1pads };
  const c1 = { componentId: 'c1', ref: 'C1', x: 200, y: 200, pads: [pad(1, '3V3', 200, 200), pad(2, 'GND', 200, 220)] };
  const board = { components: [u1, c1], outline: { bbox: { x0: -500, y0: -500, x1: 500, y1: 500 } } };
  const rules = {
    source: 'test', gndByPour: false, clearanceMil: 6, edgeClearanceMil: 20,
    componentGapMil: 10, signalWidthMil: 8, copperLayers: [1, 2],
    groundNets: ['GND'], powerNets: ['3V3'], lockedRefs: [],
  };
  const off = placementCandidates(board, c1, rules, { count: 2, gridMil: 50, rings: 1 });
  assert.ok(off.candidates.every((x) => x.reachability === undefined), 'probeTop 未开启时不应有探针结果');
  const on = placementCandidates(board, c1, rules, { count: 2, gridMil: 50, rings: 1, probeTop: 1 });
  assert.ok(on.candidates[0].reachability, 'probeTop=1 时第一条候选必须带可达性');
  assert.ok(on.candidates.slice(1).every((x) => x.reachability === undefined), '只探前 N 条');
});
