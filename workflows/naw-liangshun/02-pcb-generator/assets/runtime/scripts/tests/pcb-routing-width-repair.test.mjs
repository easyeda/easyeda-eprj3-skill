import test from 'node:test';
import assert from 'node:assert/strict';
import {Board,pcbRoute,pcbLocalCheck,finishCopper,bfs} from '../p2-pcbmaze.mjs';
import {routeWithRepair,assessRoute} from '../pcb-route-repair.mjs';
import {buildRequiredPcbPolicy,bindRequiredNetRoles} from '../pcb-required-quality.mjs';

const pad=(k,net,x,y,extra={})=>({k,ref:k.split(':')[0],num:'1',net,x,y,hw:18,hh:18,ang:0,layer:1,shape:'RECT',multi:true,...extra});
function fixture(layers=2){
  const pads=[pad('POWER_A:1','SUPPLY',35,50),pad('POWER_B:1','SUPPLY',205,50),pad('IO_A:1','DATA',35,125),pad('IO_B:1','DATA',205,125)];
  return {pads,nets:['SUPPLY','DATA'].map(name=>({name,pins:pads.filter(p=>p.net===name).map(p=>p.k)})),outlineSegs:[],
    bounds:{minX:0,minY:0,maxX:240,maxY:180},netWidths:{SUPPLY:20,DATA:8},copperLayers:layers,groundNet:'RETURN',groundLayer:15,octilinear:true};
}
const seed=(a,width=5)=>({lines:a.nets.map(n=>{const [p,q]=a.pads.filter(p=>p.net===n.name);return {net:n.name,layer:1,x1:p.x,y1:p.y,x2:q.x,y2:q.y,w:n.name==='SUPPLY'?width:8};}),vias:[],report:{failed:[]}});

test('目标距离搜索保留同优先级连续扩展与绕墙最短路，不会遗漏可达路径',()=>{
  for(const octilinear of [false,true]){
    const b=new Board(0,0,80,40,[],8);b.octilinear=octilinear;b.usableLayers=new Set([0]);
    const key=(x,y)=>b.gy(y)*b.W+b.gx(x),xy=k=>[b.wx(k%b.W),b.wy(Math.floor(k/b.W))];
    const start=key(10,20),target=key(70,20),inside=k=>{const [x,y]=xy(k);return k<b.plane&&x>=0&&x<=80&&y>=0&&y<=40;};
    const straight=bfs(b,new Set([start]),new Set([target]),inside,1);
    assert.ok(straight);assert.equal(straight.length,61);assert.equal(bfs._dist[target],octilinear?600:60);
    if(!octilinear){const detour=k=>{const [x,y]=xy(k);return inside(k)&&!(x===40&&y<=30);};
      const path=bfs(b,new Set([start]),new Set([target]),detour,1);assert.ok(path);assert.ok(path.every(detour));assert.equal(bfs._dist[target],82);}
  }
});

test('2/4层从搜索到盘心收尾均保持独立20/8mil目标，输入几何不被写回',()=>{
  for(const layers of [2,4]){
    const a=fixture(layers),before=JSON.stringify(a),r=routeWithRepair(a);
    assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.acceptance));
    assert.ok(r.lines.every(l=>l.w===a.netWidths[l.net]));assert.equal(JSON.stringify(a),before);
    assert.ok(r.report.order.every(n=>n.widthMil===a.netWidths[n.net]));
    assert.equal(pcbLocalCheck({...a,...r}).clrViolations,0);
  }
});
test('改名/输入顺序/旋转平移不改变按角色线宽；合同绑定EDA自动网络名',()=>{
  const a=fixture(4),c={components:a.pads.map(p=>({ref:p.ref})),nets:a.nets.map(n=>({name:n.name,pins:n.pins.map(k=>k.replace(':','.'))})),pcb:{powerNets:[{name:'SUPPLY',widthMil:20}],netWidths:{DATA:12}}};
  const contract=buildRequiredPcbPolicy(c);assert.equal(contract.routeWidths.DATA,12);
  a.nets[0].name='$1N47';for(const p of a.pads)if(p.net==='SUPPLY')p.net='$1N47';
  const bound=bindRequiredNetRoles(a,c,contract);assert.equal(bound.ok,true);a.netWidths=bound.contract.routeWidths;
  for(const p of a.pads){const x=p.x;p.x=280-p.y;p.y=x+100;p.ang+=90;}a.bounds={minX:100,minY:100,maxX:280,maxY:340};
  a.pads.reverse();a.nets.reverse();const r=routeWithRepair(a);assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.acceptance));
  assert.ok(r.lines.every(l=>l.w===a.netWidths[l.net]));
});
test('窄通道允许5mil而无法容纳20mil时，不能偷偷缩线；所有铜层均被物理障碍约束',()=>{
  const pads=[pad('A:1','N',30,35,{hw:8,hh:8}),pad('B:1','N',170,35,{hw:8,hh:8}),
    pad('W1:1','WALL',100,15,{hw:15,hh:10,through:true,multi:false}),pad('W2:1','WALL',100,55,{hw:15,hh:10,through:true,multi:false})];
  const a={pads,nets:[{name:'N',pins:['A:1','B:1']}],outlineSegs:[],bounds:{minX:0,minY:0,maxX:200,maxY:70},copperLayers:2,maxRepairRounds:0};
  assert.equal(pcbRoute({...a,netWidths:{N:5}}).report.failed.length,0);
  const wide=pcbRoute({...a,netWidths:{N:20}});assert.ok(wide.report.failed.some(f=>f.net==='N'));assert.ok(wide.lines.every(l=>l.w===20));
});
test('宽线的板边和过孔膨胀不能沿用5mil，超宽时paintVia覆盖范围也必须足够',()=>{
  const thin=new Board(0,0,200,200,[],5),wide=new Board(0,0,200,200,[],80),bounds={minX:0,minY:0,maxX:200,maxY:200};
  thin.paintEdge(bounds);wide.paintEdge(bounds);
  const index=(b,x,y)=>b.gy(y)*b.W+b.gx(x);
  assert.equal(thin.blkT[index(thin,100,15)],0);assert.equal(wide.blkT[index(wide,100,15)],1);
  wide.paintVia(100,100,2);assert.equal(wide.zLineOwn[index(wide,145,100)],2);
});
test('20mil宽线跨层的实际过孔尺寸和渐缩泪滴在双层/四层均通过独立检查',()=>{
  for(const copperLayers of [2,4]){
    const pads=[pad('A:1','SUPPLY',50,100),pad('B:1','SUPPLY',250,100)];
    for(let y=0;y<=200;y+=20)pads.push(pad(`W${y}:1`,'WALL',150,y,{hw:6,hh:10,multi:false}));
    const a={pads,nets:[{name:'SUPPLY',pins:['A:1','B:1']}],outlineSegs:[],bounds:{minX:0,minY:0,maxX:300,maxY:200},
      copperLayers,groundNet:'RETURN',groundLayer:15,netWidths:{SUPPLY:20},octilinear:true};
    const r=routeWithRepair(a);assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.acceptance));
    assert.ok(r.vias.length>=2);assert.ok(r.vias.every(v=>v.diameter>=24.01 && v.holeDiameter>=12.01));
    assert.ok(r.lines.every(l=>l.w===20 && l.layer!==15));assert.equal(r.report.acceptance.summary.teardropMissing,0);
    assert.equal(pcbLocalCheck({...a,...r}).ok,true);
  }
});
test('实际窄线故障触发一次局部重布，保留未受影响网络铜箔并不改动原输入',()=>{
  const a=fixture(),initial=seed(a),before=JSON.stringify(initial),keep=initial.lines.filter(l=>l.net==='DATA');
  const r=routeWithRepair(a,{initialRoute:initial});
  assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.repair));assert.equal(r.report.repair.attempts.length,2);
  assert.ok(r.report.repair.attempts[0].assessment.violations.some(v=>v.rule==='TARGET_WIDTH'));
  assert.deepEqual(r.lines.filter(l=>l.net==='DATA'),keep);assert.ok(r.lines.filter(l=>l.net==='SUPPLY').every(l=>l.w===20));
  assert.equal(JSON.stringify(initial),before);
});
test('截止时间到达/尝试次数耗尽/保留网络冲突都明确停止，不能把失败项清空',()=>{
  const a=fixture(),initial=seed(a);
  const timed=routeWithRepair({...a,deadlineMs:Date.now()-1});assert.equal(timed.report.repair.stopReason,'TIME_BUDGET');assert.equal(timed.report.acceptance.ok,false);
  const limited=routeWithRepair(a,{initialRoute:initial,maxAttempts:1});assert.equal(limited.report.repair.stopReason,'ATTEMPT_LIMIT');assert.equal(limited.report.acceptance.ok,false);
  const locked=routeWithRepair({...a,protectedNets:['SUPPLY']},{initialRoute:initial});assert.equal(locked.report.repair.stopReason,'PROTECTED_NET');assert.deepEqual(locked.lines,initial.lines);
  assert.throws(()=>routeWithRepair(a,{maxAttempts:999}),/预算/);
});
test('首轮每网检查点保留实际铜箔；中途超时未尝试网络仍失败且禁止验收',()=>{
  const a=fixture(4),checkpoints=[];
  const r=routeWithRepair(a,{onCheckpoint:c=>{
    checkpoints.push(structuredClone(c));
    const e=new Error('模拟下一网耗尽预算');e.code='ROUTE_TIME_BUDGET';throw e;
  }});
  assert.equal(checkpoints.length,1);assert.ok(r.lines.length>0);
  assert.equal(r.report.repair.stopReason,'TIME_BUDGET');assert.equal(r.report.repair.ok,false);
  assert.equal(r.report.checkpoint.acceptance,'NOT_VERIFIED');
  assert.ok(r.report.failed.some(f=>f.net==='DATA'&&f.reason==='NOT_ATTEMPTED'));
  assert.ok(r.report.acceptance.violations.some(v=>v.rule==='UNCONNECTED'&&v.nets.includes('DATA')));
  assert.deepEqual(r.lines,checkpoints[0].lines);
});
test('真实铜箔净空故障由独立检查触发重布，不采信success计数',()=>{
  const a=fixture(),initial=seed(a,20),data=initial.lines.find(l=>l.net==='DATA');
  initial.lines=initial.lines.filter(l=>l.net!=='DATA').concat([
    {...data,x2:35,y2:30},{...data,x1:35,y1:30,x2:205,y2:30},{...data,x1:205,y1:30,x2:205,y2:125}]);
  const r=routeWithRepair(a,{initialRoute:initial});
  assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.repair));assert.equal(r.report.repair.attempts.length,2);
  assert.ok(r.report.repair.attempts[0].assessment.summary.clearance>0);assert.equal(r.report.acceptance.summary.clearance,0);
});
test('异网障碍使角点出口净空及泪滴失败时，重布并保留未受影响网络',()=>{
  const a=fixture(),initial=seed(a,20),base=initial.lines[0];
  initial.lines=initial.lines.filter(l=>l.net!=='SUPPLY').concat([
    {...base,x1:53,y1:32,x2:187,y2:32},{...base,x1:35,y1:50,x2:53,y2:32},{...base,x1:187,y1:32,x2:205,y2:50}]);
  assert.equal(assessRoute(a,initial).summary.teardropMissing,0);
  a.pads.push(pad('OBSTACLE:1','OTHER',45,20,{hw:1,hh:1,multi:false,through:true}));
  const before=structuredClone(initial),keep=initial.lines.filter(l=>l.net==='DATA');
  const r=routeWithRepair(a,{initialRoute:initial});
  assert.equal(r.report.repair.ok,true,JSON.stringify(r.report.repair));assert.ok(r.report.repair.attempts[0].initialAssessment.summary.teardropMissing>0);
  assert.ok(r.report.repair.attempts[0].initialAssessment.summary.clearance>0);
  assert.ok(r.report.repair.attempts.length>1);
  assert.equal(r.report.acceptance.summary.teardropMissing,0);assert.equal(r.report.acceptance.summary.clearance,0);
  assert.deepEqual(r.lines.filter(l=>l.net==='DATA'),keep);assert.deepEqual(initial,before);
});
test('exact reverse duplicate copper is coalesced before width and topology gates',()=>{
 const a=fixture(),base=seed(a,20),l=base.lines[0],dup={...l,x1:l.x2,y1:l.y2,x2:l.x1,y2:l.y1},out=finishCopper({...a,...base,lines:[...base.lines,dup]});
 assert.equal(out.lines.filter(q=>q.net===l.net&&Math.abs(Math.hypot(q.x2-q.x1,q.y2-q.y1)-Math.hypot(l.x2-l.x1,l.y2-l.y1))<.001).length,1);
});
test('亚mil网格碎线仅在同网铜内冗余时删除，盘心和独立短连接保留',()=>{
  const a=fixture(),r=seed(a,20),l={...r.lines[0],x1:55,x2:55,y1:50,y2:50.3};r.lines.push(l);
  const finished=finishCopper({...a,...r});assert.ok(finished.changes.some(c=>c.type==='remove-redundant-grid-spur'));
  assert.equal(pcbLocalCheck({...a,...r,lines:finished.lines}).ok,true);assert.equal(finished.quality.missingCenters.length,0);
  const isolated={net:'OTHER',layer:2,x1:90,x2:90,y1:90,y2:90.3,w:8};
  const extra=finishCopper({...a,...r,lines:[...r.lines,isolated]});assert.ok(extra.lines.some(q=>q.net==='OTHER'));
});
test('铜宽重叠不能掩盖原生端点断开；收尾交点修正后再验全部泪滴',()=>{
  const pads=[pad('A:1','N',50.3,100),pad('B:1','N',100.6,200)],a={pads,nets:[{name:'N',pins:pads.map(p=>p.k)}],
    outlineSegs:[],bounds:{minX:0,minY:0,maxX:260,maxY:260},copperLayers:2,netWidths:{N:20}};
  const r={lines:[{net:'N',layer:1,x1:50.3,y1:100,x2:50.3,y2:150,w:20},{net:'N',layer:1,x1:50.6,y1:150,x2:100.6,y2:200,w:20}],vias:[],report:{failed:[]}};
  assert.ok(assessRoute(a,r).violations.some(v=>v.rule==='ENDPOINT_CONNECTIVITY'));
  const f=finishCopper({...a,...r});const assessment=assessRoute(a,{...r,lines:f.lines});assert.equal(assessment.ok,true,JSON.stringify(assessment));
});
test('现有窄铜续跑必须按新目标重布；最终检查拒绝伪造成功计数',()=>{
  const a=fixture(),initial=seed(a),r=pcbRoute({...a,initialCopper:{...initial,failed:[]}});
  assert.ok(r.report.widthDisplaced.includes('SUPPLY'));assert.ok(r.lines.filter(l=>l.net==='SUPPLY').every(l=>l.w===20));
  const bad=seed(a);bad.report={failed:[],success:true};assert.equal(assessRoute(a,bad).ok,false);
});
test('无效线宽、角色冲突以及修复预算在执行前被拒绝',()=>{
  const a=fixture();assert.throws(()=>pcbRoute({...a,netWidths:{SUPPLY:0}}),/线宽/);
  assert.throws(()=>pcbRoute({...a,netWidths:{UNKNOWN:20}}),/线宽/);
  const c={components:a.pads.map(p=>({ref:p.ref})),nets:a.nets.map(n=>({name:n.name,pins:n.pins.map(k=>k.replace(':','.'))})),pcb:{powerNets:[{name:'SUPPLY',widthMil:20}],netWidths:{SUPPLY:8}}};
  assert.equal(buildRequiredPcbPolicy(c).ok,false);
});

